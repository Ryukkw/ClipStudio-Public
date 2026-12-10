"""Local web interface and background video processing."""

from concurrent.futures import ThreadPoolExecutor
from bisect import bisect_left
import json
import logging
import os
from pathlib import Path
import subprocess
import sys
from threading import Lock
from time import sleep
from uuid import uuid4

from dotenv import load_dotenv
from flask import Flask, jsonify, request, send_from_directory
import requests
from waitress import serve
from clip_edit import mp4_download_name, register

HERE = Path(__file__).resolve().parent
load_dotenv(HERE.parent / ".env")
load_dotenv(HERE.parent / "timecoder" / ".env")
JOBS = HERE / "workdir"
FORMATS = {".mp4", ".mov", ".mkv", ".webm", ".m4v", ".avi", ".mpeg", ".mpg", ".ts"}
ASPECTS = {"vertical", "tall", "landscape", "square", "original"}

app = Flask(__name__, static_folder=str(HERE / "web"), static_url_path="/assets")
app.config.update(TRUSTED_HOSTS=["127.0.0.1", "localhost"])
worker = ThreadPoolExecutor(max_workers=int(os.getenv("CLIPSTUDIO_ANALYSIS_WORKERS", "2")),
                            thread_name_prefix="video")
download_worker = ThreadPoolExecutor(max_workers=int(os.getenv("CLIPSTUDIO_DOWNLOAD_WORKERS", "3")),
                                     thread_name_prefix="download")
editorial_worker = ThreadPoolExecutor(max_workers=2, thread_name_prefix="editorial")
editorial_progress = {}
status_lock = Lock()
manual_lock = Lock()
clip_workers = set()
transcript_audio_lock = Lock()


def save(folder, state):
    temp = folder / "status.tmp"
    temp.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")
    with status_lock:
        for attempt in range(5):
            try:
                temp.replace(folder / "status.json")
                break
            except PermissionError:
                if attempt == 4:
                    raise
                sleep(.025)


def status(folder):
    with status_lock:
        state = json.loads((folder / "status.json").read_text(encoding="utf-8"))
        try:
            state["name"] = (folder / "title.txt").read_text(encoding="utf-8")
        except FileNotFoundError:
            pass
        for number, clip in enumerate(state.get("clips", []), 1):
            try:
                clip["title"] = (folder / f"edit-{number:02d}" / "title.txt").read_text(encoding="utf-8")
            except FileNotFoundError:
                pass
        return state


def transcript(folder):
    with status_lock:
        return json.loads((folder / "transcript.json").read_text(encoding="utf-8"))


def record_transcript(folder, source, parts, words, duration, video_map):
    data = {"source": source, "parts": parts, "words": words, "duration": duration,
            "video_map": video_map, "topics": []}
    save_transcript(folder, data)
    return data


def save_transcript(folder, data):
    temp = folder / "transcript.tmp"
    temp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    with status_lock:
        temp.replace(folder / "transcript.json")


def download_and_queue(folder, state, url, kind, key):
    from sources import download

    def progress(message, written=0, total=0):
        state.update(stage="downloading", message=message, download_bytes=written, download_total=total)
        save(folder, state)

    try:
        progress("Подключаемся к источнику видео.")
        path, state["name"] = download(url, kind, folder, progress,
                                      progress_state=progress)
    except Exception as exc:
        if not isinstance(exc, (ValueError, OSError)):
            app.logger.exception("Video download failed")
        message = str(exc) if isinstance(exc, (ValueError, OSError)) else "Не удалось скачать видео."
        state.update(stage="failed", message=message)
        save(folder, state)
        return
    state.update(stage="queued", message="Видео скачано. Ожидает анализа.")
    save(folder, state)
    worker.submit(run_video_job, folder, state, path.name, key)


def analyze_topics(data, state, key, excluded, progress):
    import editor

    state.pop("topics_error", None)
    try:
        limit = min(8, max(3, round(data["duration"] / 90)))
        data["topics"] = editor.rank(data["parts"], data["duration"], limit, key,
                                     state["provider"], progress, excluded=excluded) if data["parts"] else []
        data["topics_analyzed"] = True
    except (requests.RequestException, ValueError) as exc:
        app.logger.warning("Editorial topic analysis failed: %s", type(exc).__name__)
        state["topics_error"] = "ИИ не смог проанализировать темы. Повторите анализ."


def run_video_job(folder, state, source, key, saved_transcript=None):
    if not app.config.get("ISOLATE_VIDEO_JOBS"):
        process(folder, state, source, key, saved_transcript)
        warm_editor_previews(folder, status(folder).get("clips", []))
        return
    payload = json.dumps({"folder": str(folder), "state": state, "source": source, "key": key,
                          "reuse_transcript": saved_transcript is not None}, ensure_ascii=False).encode("utf-8")
    try:
        subprocess.run([sys.executable, str(HERE / "job_worker.py")], input=payload, check=True)
    except (OSError, subprocess.SubprocessError):
        app.logger.exception("Video process failed")
        current = status(folder)
        if current["stage"] not in {"complete", "failed"}:
            current.update(stage="failed", message="Процесс обработки видео остановился.")
            save(folder, current)
    else:
        warm_editor_previews(folder, status(folder).get("clips", []))


def process(folder, state, source, key, saved_transcript=None):
    def update(stage, message):
        state.update(stage=stage, message=message)
        save(folder, state)

    try:
        import editor
        import media

        if saved_transcript is not None:
            data = saved_transcript
        else:
            cloud = os.getenv("CLIPSTUDIO_TRANSCRIPTION") == "openrouter"
            update("transcribing", "Распознаём звук через OpenRouter." if cloud else
                   "Распознаём речь. При первом запуске загружается модель Whisper.")
            report = lambda message: update("transcribing", message)
            if cloud:
                parts, words, duration, video_map = media.transcribe_cloud(folder, source, report, key)
            else:
                parts, words, duration, video_map = media.transcribe(folder, source, report)
            data = record_transcript(folder, source, parts, words, duration, video_map)
        parts, words, duration = data["parts"], data["words"], data["duration"]
        state["has_transcript"] = True
        if not parts:
            update("complete", "Речь в видео не распознана.")
            return
        update("selecting", "Ищем законченные истории, сильные тезисы и яркие ответы.")
        options = {"minimum_end": state["context_seconds"]} if state.get("context_seconds") else {}
        seen = [{"start": clip["start"], "end": clip["end"]} for clip in state["clips"]]
        if seen:
            options["seen"] = seen
        clips = editor.select(parts, duration, state["limit"] or 12, key, state["provider"],
                              lambda message: update("selecting", message), **options)
        excluded = seen + [{"start": clip["start"], "end": clip["end"]} for clip in clips]
        analyze_topics(data, state, key, excluded, lambda message: update("topics", message))
        save_transcript(folder, data)
        for index, clip in enumerate(clips, 1):
            update("rendering", f"Нарезаем и добавляем субтитры. Клип {index} из {len(clips)}.")
            state["clips"].append(media.render(folder, data["source"], data["video_map"],
                                                len(state["clips"]) + 1, clip, words,
                                                state["aspect"]))
        empty = "Новых фрагментов не найдено." if saved_transcript is not None else "Подходящих фрагментов не найдено."
        update("complete", "Клипы готовы." if clips else empty)
    except requests.RequestException:
        message = ("Не удалось связаться с Ollama. Проверьте, что Ollama запущена."
                   if state["provider"] == "ollama" else "Не удалось связаться с OpenRouter.")
        update("failed", message)
    except (ValueError, OSError) as exc:
        update("failed", str(exc))
    except Exception:
        app.logger.exception("Clip job failed")
        update("failed", "Обработка остановилась из-за ошибки. Подробности в консоли сервера.")


@app.get("/")
def index():
    return app.send_static_file("index.html")


@app.get("/queue")
def queue_page():
    return app.send_static_file("queue.html")


@app.get("/api/config")
def config():
    return {"has_key": bool(os.getenv("OPENROUTER_API_KEY")),
            "cloud_transcription": os.getenv("CLIPSTUDIO_TRANSCRIPTION") == "openrouter"}


@app.get("/api/projects")
def projects():
    statuses = sorted(JOBS.glob("*/status.json"), key=lambda path: path.stat().st_mtime, reverse=True)
    if request.args.get("all") != "1":
        statuses = statuses[:30]
    return [{"id": entry["id"], "name": entry.get("name") or "Видео", "stage": entry["stage"],
             "message": entry.get("message", ""), "clips": len(entry["clips"]),
             "download_bytes": entry.get("download_bytes"), "download_total": entry.get("download_total")}
            for entry in (status(path.parent) for path in statuses)]


def provider_key(provider, key, *, needs_transcription=True):
    key = key.strip() or os.getenv("OPENROUTER_API_KEY", "")
    cloud = needs_transcription and os.getenv("CLIPSTUDIO_TRANSCRIPTION") == "openrouter"
    if (provider == "openrouter" or cloud) and not key:
        raise ValueError("Введите API-ключ OpenRouter или выберите Ollama.")
    if provider == "ollama":
        try:
            response = requests.get("http://127.0.0.1:11434/api/tags", timeout=3)
            response.raise_for_status()
            models = response.json()["models"]
        except (requests.RequestException, ValueError, KeyError) as exc:
            raise ValueError("Ollama недоступна. Запустите Ollama и повторите попытку.") from exc
        model = os.getenv("CLIPSTUDIO_OLLAMA_MODEL", "qwen2.5:7b")
        wanted = model if ":" in model else f"{model}:latest"
        if not any(item["name"] == wanted for item in models):
            raise ValueError(f"Загрузите модель командой ollama pull {model}.")
    return key


@app.post("/api/jobs")
def create():
    if request.headers.get("X-Clip-Studio") != "1":
        return {"error": "Откройте студию в браузере."}, 403
    upload = request.files.get("video")
    url = request.form.get("video_url", "").strip()
    suffix = Path(upload.filename or "").suffix.lower() if upload is not None else ""
    if url and upload and upload.filename:
        return {"error": "Выберите один источник: файл или ссылку."}, 400
    kind = ""
    if url:
        from sources import classify

        try:
            kind = classify(url, FORMATS)
        except ValueError as exc:
            return {"error": str(exc)}, 400
    elif suffix not in FORMATS:
        return {"error": "Выберите видеофайл или вставьте ссылку."}, 400
    try:
        limit = int(request.form.get("limit", "5"))
    except ValueError:
        limit = -1
    provider = request.form.get("provider")
    aspect = request.form.get("aspect")
    if not 0 <= limit <= 12 or provider not in {"openrouter", "ollama"} or aspect not in ASPECTS:
        return {"error": "Проверьте настройки нарезки."}, 400
    try:
        key = provider_key(provider, request.form.get("key", ""))
    except ValueError as exc:
        return {"error": str(exc)}, 400
    identifier = str(uuid4())
    enqueue_video(identifier, "Видео по ссылке" if url else upload.filename,
                  suffix, upload.save if not url else None, url, kind, key, provider, limit, aspect)
    return {"id": identifier}, 202


def enqueue_video(identifier, name, suffix, save_source, url, kind, key, provider, limit, aspect):
    folder = JOBS / identifier
    folder.mkdir(parents=True, exist_ok=True)
    source = ""
    if not url:
        source = f"source{suffix}"
        save_source(folder / source)
    state = {"id": identifier, "name": name, "stage": "downloading" if url else "queued",
             "message": "Видео в очереди", "clips": [], "limit": limit,
             "provider": provider, "aspect": aspect}
    save(folder, state)
    if url:
        download_worker.submit(download_and_queue, folder, state, url, kind, key)
    else:
        worker.submit(run_video_job, folder, state, source, key)


@app.get("/api/jobs/<uuid:job_id>")
def job(job_id):
    try:
        folder = JOBS / str(job_id)
        with manual_lock:
            state = status(folder)
            state["editorial_progress"] = editorial_progress.get(folder)
        response = jsonify(state)
    except FileNotFoundError:
        return {"error": "Задача не найдена."}, 404
    response.headers["Cache-Control"] = "no-store"
    return response


@app.get("/api/jobs/<uuid:job_id>/files/<name>")
def download(job_id, name):
    folder = JOBS / str(job_id)
    try:
        clip = next((item for item in status(folder)["clips"]
                     if name in (item["video"], item["subtitles"])), None)
    except FileNotFoundError:
        clip = None
    if clip is None:
        return {"error": "Файл не найден."}, 404
    attachment = request.args.get("download") == "1"
    if attachment and name == clip["video"] and name.lower().endswith(".mp4"):
        response = send_from_directory(folder, name, as_attachment=True, download_name=mp4_download_name(clip["title"]))
        response.cache_control.no_store = True
        return response
    return send_from_directory(folder, name, as_attachment=attachment)


@app.post("/api/jobs/<uuid:job_id>/title", defaults={"number": None})
@app.post("/api/jobs/<uuid:job_id>/clips/<int:number>/edit/title")
def rename_title(job_id, number):
    if request.headers.get("X-Clip-Studio") != "1":
        return {"error": "Недопустимый запрос."}, 403
    data = request.get_json(silent=True)
    title = data.get("title") if isinstance(data, dict) else None
    maximum = 300 if number is None else 120
    if not isinstance(title, str) or not 1 <= len(title.strip()) <= maximum:
        return {"error": f"Введите название длиной до {maximum} символов."}, 400
    folder = JOBS / str(job_id)
    try:
        state = status(folder)
    except FileNotFoundError:
        return {"error": "Проект не найден."}, 404
    if number is not None and not 1 <= number <= len(state["clips"]):
        return {"error": "Клип не найден."}, 404
    title = title.strip()
    if number is not None and (data.get("preset") in ("year-review", "year-review-2026")
                               or state["clips"][number - 1].get("preset") in ("year-review", "year-review-2026")):
        lines = [line.strip() for line in title.replace("\r\n", "\n").split("\n")]
        if len(lines) > 2 or any(not line.isprintable() for line in lines):
            return {"error": "Введите заголовок в одну или две строки."}, 400
        title = "\n".join(lines)
    elif not title.isprintable():
        return {"error": f"Введите название длиной до {maximum} символов."}, 400
    title_folder = folder if number is None else folder / f"edit-{number:02d}"
    title_folder.mkdir(exist_ok=True)
    temp = title_folder / f"title-{uuid4().hex}.tmp"
    try:
        temp.write_text(title, encoding="utf-8")
        with status_lock:
            temp.replace(title_folder / "title.txt")
    finally:
        temp.unlink(missing_ok=True)
    return {"title": title}


@app.get("/api/jobs/<uuid:job_id>/source")
def preview_source(job_id):
    folder = JOBS / str(job_id)
    source = next((path for path in folder.glob("source.*") if path.is_file()), None)
    if source is None or not (folder / "status.json").exists():
        return {"error": "Исходное видео недоступно."}, 404
    if source.suffix == ".ts":
        from media import ffmpeg

        with manual_lock:
            monitor = folder / "source-monitor.mp4"
            if not monitor.exists():
                try:
                    ffmpeg(folder, "-i", source.name, "-map", "0:v:0", "-map", "0:a:0",
                           "-c", "copy", "-movflags", "+faststart", "monitor-temp.mp4")
                    (folder / "monitor-temp.mp4").replace(monitor)
                except (OSError, ValueError):
                    (folder / "monitor-temp.mp4").unlink(missing_ok=True)
                    return {"error": "Предпросмотр этого интервала недоступен."}, 422
            source = monitor
    mime = {".mp4": "video/mp4", ".m4v": "video/mp4", ".media": "video/mp4",
            ".webm": "video/webm", ".mov": "video/quicktime"}.get(source.suffix)
    return send_from_directory(folder, source.name, mimetype=mime)


def part_word_indexes(part, starts):
    first = bisect_left(starts, part["start"] - .00051)
    end = bisect_left(starts, part["end"] - .00051)
    return range(first, end)


@app.get("/api/jobs/<uuid:job_id>/transcript")
def get_transcript(job_id):
    folder = JOBS / str(job_id)
    try:
        data = transcript(folder)
    except FileNotFoundError:
        try:
            data = recorded_media(folder, status(folder))
        except (FileNotFoundError, ValueError):
            return {"error": "Стенограмма ещё не подготовлена."}, 404
    search = request.args.get("q", "").strip().casefold()
    offset = max(0, request.args.get("offset", 0, type=int))
    parts = [part for part in data["parts"] if search in part["text"].casefold()]
    words = data["words"]
    starts = [word[0] for word in words]
    page = [{**part, "words": [{"id": i, "start": words[i][0], "end": words[i][1], "text": words[i][2]}
                              for i in part_word_indexes(part, starts)]}
            for part in parts[offset:offset + 70]]
    topics = [topic for topic in data["topics"] if topic.get("reason") != "Фрагмент стенограммы"]
    return {"parts": page, "count": len(parts), "duration": data["duration"],
            "topics": topics, "topics_analyzed": data.get("topics_analyzed", bool(topics))}


@app.post("/api/jobs/<uuid:job_id>/clips/title")
def generate_clip_title(job_id):
    if request.headers.get("X-Clip-Studio") != "1":
        return {"error": "Недопустимый запрос."}, 403
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return {"error": "Укажите границы фрагмента."}, 400
    try:
        data = transcript(JOBS / str(job_id))
    except FileNotFoundError:
        return {"error": "Сначала подготовьте стенограмму."}, 404
    start, end = payload.get("start"), payload.get("end")
    if (type(start) not in (int, float) or type(end) not in (int, float)
            or not 0 <= start < end <= data["duration"] or end - start > 600):
        return {"error": "Укажите границы фрагмента длительностью до 10 минут."}, 400
    from media import join_words
    from editor import clip_title

    words = [word for word in data["words"] if word[0] < end and word[1] > start]
    excerpt = join_words(words) if data["words"] else " ".join(
        part["text"] for part in data["parts"] if part["start"] < end and part["end"] > start
    )
    if not excerpt.strip():
        return {"error": "В этом фрагменте нет текста стенограммы."}, 400
    try:
        key = provider_key("openrouter", "", needs_transcription=False)
        return {"title": clip_title(excerpt, key)}
    except ValueError as exc:
        return {"error": str(exc)}, 400


@app.post("/api/jobs/<uuid:job_id>/transcript/words/<int:number>")
def edit_transcript_word(job_id, number):
    if request.headers.get("X-Clip-Studio") != "1":
        return {"error": "Откройте студию в браузере."}, 403
    payload = request.get_json(silent=True)
    text = payload.get("text") if isinstance(payload, dict) else None
    if not isinstance(text, str) or not text.strip() or len(text.strip()) > 120 or not text.isprintable():
        return {"error": "Введите текст слова, до 120 символов."}, 400
    folder = JOBS / str(job_id)
    with manual_lock:
        try:
            state, data = status(folder), transcript(folder)
        except FileNotFoundError:
            return {"error": "Стенограмма не найдена."}, 404
        if state["stage"] not in {"complete", "failed"}:
            return {"error": "Дождитесь окончания обработки проекта."}, 409
        words = data["words"]
        if not 0 <= number < len(words):
            return {"error": "Слово не найдено."}, 404
        if payload.get("previous") != words[number][2]:
            return {"error": "Слово уже изменилось. Обновите стенограмму."}, 409
        words[number][2] = text.strip()
        starts = [word[0] for word in words]
        from media import join_words

        for part in data["parts"]:
            indexes = part_word_indexes(part, starts)
            if number in indexes:
                part["text"] = join_words([words[i] for i in indexes])
        save_transcript(folder, data)
        return {"text": words[number][2]}


@app.get("/api/jobs/<uuid:job_id>/transcript/audio")
def transcript_audio(job_id):
    from media import ffmpeg

    folder = JOBS / str(job_id)
    source = next((path for path in folder.glob("source.*") if path.is_file()), None)
    if source is None or not (folder / "status.json").is_file():
        return {"error": "Исходное видео недоступно."}, 404
    with transcript_audio_lock:
        if not (folder / "transcript-monitor.m4a").is_file():
            temp = folder / "transcript-monitor-temp.m4a"
            try:
                ffmpeg(folder, "-i", source.name, "-map", "0:a:0", "-af", "aresample=async=1:first_pts=0",
                       "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart", temp.name)
                temp.replace(folder / "transcript-monitor.m4a")
            except (OSError, ValueError, subprocess.SubprocessError):
                return {"error": "Не удалось подготовить звук."}, 422
            finally:
                temp.unlink(missing_ok=True)
    return send_from_directory(folder, "transcript-monitor.m4a", mimetype="audio/mp4")


def recorded_media(folder, state):
    from media import video_stream

    source = next(folder.glob("source.*"), None) if state.get("record_only") else None
    if source is None or not source.is_file():
        raise FileNotFoundError(folder)
    duration, video_map = video_stream(source)
    return {"source": source.name, "video_map": video_map, "duration": duration,
            "words": [], "parts": [], "topics": []}


def clip_source(folder, state):
    try:
        return transcript(folder)
    except FileNotFoundError:
        return recorded_media(folder, state)


def enqueue_clip_worker(folder):
    if folder in clip_workers:
        return
    clip_workers.add(folder)
    worker.submit(render_clip_queue, folder)


def render_clip_queue(folder):
    import media

    while True:
        with manual_lock:
            state = status(folder)
            pending = next((item for item in state["clip_queue"] if item["stage"] == "queued"), None)
            if pending is None:
                clip_workers.discard(folder)
                state.update(stage="complete", message="Клипы подготовлены.")
                save(folder, state)
                return
            pending["stage"] = "rendering"
            save(folder, state)
        try:
            data = clip_source(folder, state)
            clip = {key: pending[key] for key in ("start", "end", "title", "reason", "preset") if key in pending}
            result = media.render(folder, data["source"], data["video_map"], len(state["clips"]) + 1,
                                  clip, data["words"], state["aspect"])
        except Exception:
            app.logger.exception("Manual clip rendering failed")
            result = None
        with manual_lock:
            state = status(folder)
            pending = next(item for item in state["clip_queue"] if item["id"] == pending["id"])
            if result:
                state["clips"].append(result)
                state["clip_queue"].remove(pending)
            else:
                pending["stage"] = "failed"
                pending["error"] = "Не удалось подготовить клип."
            save(folder, state)
        if result:
            warm_editor_previews(folder, state["clips"])


def resume_clip_queues():
    with manual_lock:
        for path in JOBS.glob("*/status.json"):
            state = status(path.parent)
            pending = [item for item in state.get("clip_queue", []) if item["stage"] in {"queued", "rendering"}]
            if not pending:
                continue
            for item in pending:
                item["stage"] = "queued"
            state.update(stage="rendering", message="")
            save(path.parent, state)
            enqueue_clip_worker(path.parent)


@app.post("/api/jobs/<uuid:job_id>/clips")
def create_manual_clip(job_id):
    if request.headers.get("X-Clip-Studio") != "1":
        return {"error": "Недопустимый запрос."}, 403
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return {"error": "Проверьте параметры клипа."}, 400
    lo, hi, title = payload.get("start"), payload.get("end"), payload.get("title")
    folder = JOBS / str(job_id)
    with manual_lock:
        try:
            state = status(folder)
        except FileNotFoundError:
            return {"error": "Задача не найдена."}, 404
        if state["stage"] not in {"complete", "failed"} and folder not in clip_workers:
            return {"error": "Дождитесь окончания обработки."}, 409
        try:
            data = clip_source(folder, state)
        except (FileNotFoundError, ValueError):
            return {"error": "Сначала подготовьте стенограмму."}, 409
        if (type(lo) not in (int, float) or type(hi) not in (int, float)
                or not 0 <= lo < hi <= data["duration"] or not 0.1 <= hi - lo <= 600
                or not isinstance(title, str) or len(title.strip()) > 120):
            return {"error": "Укажите границы от 0,1 секунды до 10 минут и название до 120 символов."}, 400
        pending = {"id": uuid4().hex, "start": lo, "end": hi,
                   "title": title.strip() or "Фрагмент по стенограмме", "reason": "Выбран вручную",
                   "stage": "queued"}
        preset = payload.get("preset")
        if preset in ("year-review", "year-review-2026") and state.get("broadcast"):
            pending["preset"] = preset
        elif preset:
            return {"error": "Этот пресет доступен для трансляций."}, 400
        state.setdefault("clip_queue", []).append(pending)
        state.update(stage="rendering", message="")
        save(folder, state)
        enqueue_clip_worker(folder)
    return {"pending": pending}, 202


@app.post("/api/jobs/<uuid:job_id>/transcript")
def manual_work(job_id):
    if request.headers.get("X-Clip-Studio") != "1":
        return {"error": "Откройте студию в браузере."}, 403
    folder = JOBS / str(job_id)
    cloud = os.getenv("CLIPSTUDIO_TRANSCRIPTION") == "openrouter"
    transcription_key = ""
    with manual_lock:
        try:
            state = status(folder)
        except FileNotFoundError:
            return {"error": "Задача не найдена."}, 404
        if state["stage"] not in {"complete", "failed"}:
            return {"error": "Дождитесь окончания обработки."}, 409
        if (folder / "transcript.json").exists():
            return {}, 200
        elif not any(folder.glob("source.*")):
            return {"error": "Исходный видеофайл отсутствует."}, 404
        elif cloud:
            payload = request.get_json(silent=True)
            supplied = payload.get("key", "") if isinstance(payload, dict) else ""
            try:
                transcription_key = provider_key("openrouter", supplied if isinstance(supplied, str) else "")
            except ValueError as exc:
                return {"error": str(exc)}, 400
        state.update(stage="transcribing", message="Готовим стенограмму…")
        save(folder, state)

    def run():
        import media

        try:
            source = next(folder.glob("source.*")).name
            if cloud:
                parts, words, duration, video_map = media.transcribe_cloud(
                    folder, source, lambda _: None, transcription_key)
            else:
                parts, words, duration, video_map = media.transcribe(folder, source, lambda _: None)
            prepared = record_transcript(folder, source, parts, words, duration, video_map)
            state["has_transcript"] = True
            state["provider"] = "ollama" if state.get("provider") == "ollama" else "openrouter"
            topic_key = transcription_key if cloud else os.getenv("OPENROUTER_API_KEY", "")
            if not state.get("broadcast") and (topic_key or state["provider"] == "ollama"):
                analyze_topics(prepared, state, topic_key, state["clips"], lambda _: None)
                save_transcript(folder, prepared)
            state.update(stage="complete", message="Стенограмма готова.")
        except Exception:
            app.logger.exception("Manual clip work failed")
            state.update(stage="failed", message="Не удалось обработать выбранный фрагмент.")
        save(folder, state)

    worker.submit(run)
    return {}, 202


def run_editorial(folder, data, state, key, *, select_clips):
    import editor

    def progress(message):
        with manual_lock:
            editorial_progress[folder] = message

    clips = []
    error = None
    try:
        try:
            seen = state["clips"] + state.get("clip_queue", [])
            if select_clips:
                clips = editor.select(data["parts"], data["duration"], state["limit"] or 12,
                                      key, state["provider"], progress, seen=seen,
                                      minimum_end=state.get("context_seconds") or 0)
            analyze_topics(data, state, key, seen + clips, progress)
            error = state.get("topics_error")
        except Exception:
            app.logger.exception("Editorial analysis failed")
            error = "Не удалось завершить анализ. Повторите попытку."

        with manual_lock:
            current = status(folder)
            if not error:
                latest = transcript(folder)
                latest.update(topics=data["topics"], topics_analyzed=data["topics_analyzed"])
                save_transcript(folder, latest)
            current.pop("topics_error", None)
            if error:
                current["topics_error"] = error
            queue = current.setdefault("clip_queue", [])
            blocked = current["clips"] + [item for item in queue if item["stage"] != "failed"]
            for clip in clips:
                if any(clip["start"] < item["end"] and clip["end"] > item["start"] for item in blocked):
                    continue
                queue.append({**clip, "id": uuid4().hex, "stage": "queued"})
                current.update(stage="rendering", message="")
            save(folder, current)
            if any(item["stage"] == "queued" for item in queue):
                enqueue_clip_worker(folder)
    finally:
        with manual_lock:
            editorial_progress.pop(folder, None)


@app.post("/api/jobs/<uuid:job_id>/topics")
def regenerate_topics(job_id):
    if request.headers.get("X-Clip-Studio") != "1":
        return {"error": "Откройте студию в браузере."}, 403
    folder = JOBS / str(job_id)
    with manual_lock:
        try:
            state = status(folder)
            data = transcript(folder)
        except FileNotFoundError:
            return {"error": "Сначала подготовьте стенограмму."}, 409
        if folder in editorial_progress:
            return {"error": "ИИ уже анализирует стенограмму."}, 409
        if state["stage"] not in {"complete", "failed"} and folder not in clip_workers:
            return {"error": "Дождитесь окончания обработки."}, 409
        provider = "ollama" if state.get("provider") == "ollama" else "openrouter"
        payload = request.get_json(silent=True) or {}
        supplied = payload.get("key", "") if isinstance(payload, dict) else ""
        try:
            key = provider_key(provider, supplied if isinstance(supplied, str) else "", needs_transcription=False)
        except ValueError as exc:
            return {"error": str(exc)}, 400
        state["provider"] = provider
        save(folder, state)
        editorial_progress[folder] = "ИИ анализирует дополнительные темы…"
        editorial_worker.submit(run_editorial, folder, data, state, key, select_clips=False)
    return {}, 202


@app.post("/api/jobs/<uuid:job_id>/reselect")
def reselect(job_id):
    if request.headers.get("X-Clip-Studio") != "1":
        return {"error": "Откройте студию в браузере."}, 403
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return {"error": "Проверьте параметры отбора."}, 400
    provider, limit, supplied = payload.get("provider"), payload.get("limit"), payload.get("key", "")
    if (provider not in ("openrouter", "ollama") or type(limit) is not int or not 0 <= limit <= 12
            or not isinstance(supplied, str)):
        return {"error": "Проверьте модель и количество клипов."}, 400
    try:
        key = provider_key(provider, supplied, needs_transcription=False)
    except ValueError as exc:
        return {"error": str(exc)}, 400
    folder = JOBS / str(job_id)
    with manual_lock:
        try:
            state = status(folder)
            data = transcript(folder)
        except FileNotFoundError:
            return {"error": "Сначала подготовьте стенограмму."}, 409
        if folder in editorial_progress:
            return {"error": "ИИ уже анализирует стенограмму."}, 409
        if state["stage"] not in {"complete", "failed"} and folder not in clip_workers:
            return {"error": "Дождитесь окончания обработки."}, 409
        state.update(provider=provider, limit=limit)
        save(folder, state)
        editorial_progress[folder] = "ИИ ищет новые фрагменты…"
        editorial_worker.submit(run_editorial, folder, data, state, key, select_clips=True)
    return {}, 202


warm_editor_previews = register(app, lambda: JOBS, status, worker)


def warm_existing_editor_previews():
    for path in sorted(JOBS.glob("*/status.json"), key=lambda item: item.stat().st_mtime, reverse=True):
        try:
            state = status(path.parent)
            warm_editor_previews(path.parent, state.get("clips", []))
        except (OSError, ValueError):
            app.logger.exception("Could not schedule editor preview preparation")
from live import register as register_live

register_live(app, lambda: JOBS, worker, run_video_job, save, status, provider_key, ASPECTS)
from settings import register as register_settings

register_settings(app, HERE.parent / ".env")
from broadcast import register as register_broadcast

register_broadcast(app, lambda: JOBS, save, transcript, save_transcript, manual_lock)


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    app.config["ISOLATE_VIDEO_JOBS"] = True
    for path in JOBS.glob("*/status.json"):
        state = status(path.parent)
        if state["stage"] not in {"complete", "failed"} and not any(
            item["stage"] in {"queued", "rendering"} for item in state.get("clip_queue", [])
        ):
            state.update(stage="failed", message="Сервер перезапущен. Загрузите видео повторно.")
            save(path.parent, state)
    resume_clip_queues()
    warm_existing_editor_previews()
    serve(app, host="127.0.0.1", port=int(os.getenv("CLIPSTUDIO_PORT", "8765")),
          max_request_body_size=sys.maxsize, threads=6)
