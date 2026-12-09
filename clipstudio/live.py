"""Record public live streams in intervals and enqueue each window for editing."""

from dataclasses import dataclass
from pathlib import Path
import json
import os
import shutil
import subprocess
from tempfile import TemporaryFile
from threading import Event, Lock, Thread
import time
from uuid import uuid4

from flask import redirect, request
from imageio_ffmpeg import get_ffmpeg_exe
from yt_dlp import YoutubeDL
from yt_dlp.utils import DownloadError

from sources import PLATFORMS, parse, public_address

LIVE_PLATFORMS = {**PLATFORMS, "twitch.tv": "twitch:stream", "kick.com": "kick:live"}


def live_kind(parsed):
    if parsed.path.lower().endswith(".m3u8"):
        return "hls"
    if parsed.path.lower().endswith(".mpd"):
        return "dash"
    if parsed.hostname in {"1tv.ru", "www.1tv.ru"} and parsed.path.rstrip("/") == "/live":
        return "1tv:live"
    for host, extractor in LIVE_PLATFORMS.items():
        if parsed.hostname == host or parsed.hostname.endswith("." + host):
            return extractor
    raise ValueError("Нужна ссылка на публичный эфир, HLS (.m3u8) или DASH (.mpd).")


@dataclass(frozen=True)
class LiveInput:
    urls: tuple[str, ...]
    user_agent: str = ""


def stream_input(url):
    parsed = parse(url)
    public_address(parsed)
    kind = live_kind(parsed)
    if kind in {"hls", "dash"}:
        return LiveInput((url,)), "Прямой эфир"
    formats_preference = ("bv[height<=1080]+ba/b[height<=1080]/bv+ba/b" if kind == "1tv:live" else
                          "b[protocol^=m3u8][height<=1080]/"
                          "bv[protocol^=m3u8][height<=1080]+ba[protocol^=m3u8]/"
                          "b[protocol^=m3u8]/bv[protocol^=m3u8]+ba[protocol^=m3u8]")
    try:
        with YoutubeDL({"allowed_extractors": [kind], "quiet": True, "no_warnings": True,
                        "noplaylist": True, "socket_timeout": 15, "extractor_retries": 1,
                        "js_runtimes": {"node": {}, "deno": {}},
                        "format": formats_preference}) as downloader:
            info = downloader.extract_info(url, download=False)
    except DownloadError as exc:
        raise ValueError("Не удалось открыть эфир. Попробуйте прямую ссылку HLS (.m3u8) или DASH (.mpd).") from exc
    if not info.get("is_live"):
        raise ValueError("Эфир не идёт. Для завершённого видео используйте вкладку «Сборка».")
    formats = info.get("requested_formats") or []
    if len(formats) == 2:
        master = formats[0].get("manifest_url")
        address = (master if master and master == formats[1].get("manifest_url")
                   else tuple(item.get("url", "") for item in formats))
    else:
        address = (info.get("manifest_url") if kind == "1tv:live" else None) or info.get("url", "")
    urls = address if isinstance(address, tuple) else (address,)
    for url in urls:
        public_address(parse(url))
    user_agent = (info.get("http_headers") or {}).get("User-Agent", "")
    return LiveInput(urls, user_agent), info.get("title") or "Прямой эфир"


def capture_ffmpeg(dash):
    default = get_ffmpeg_exe()
    if not dash:
        return default
    candidates = [default, shutil.which("ffmpeg")]
    if brew := shutil.which("brew"):
        candidates.append(str(Path(brew).parent.parent / "opt" / "ffmpeg-full" / "bin" / "ffmpeg"))
    for candidate in dict.fromkeys(filter(None, candidates)):
        try:
            formats = subprocess.run([candidate, "-hide_banner", "-demuxers"],
                                     capture_output=True, text=True, timeout=20, check=True).stdout
        except (OSError, subprocess.SubprocessError):
            continue
        if any(line.split()[:2] == ["D", "dash"] for line in formats.splitlines()):
            return candidate
    raise ValueError("Для записи DASH нужен FFmpeg с поддержкой DASH. "
                     "Укажите путь к такой сборке в IMAGEIO_FFMPEG_EXE.")


def capture(source, directory, interval, stop, on_window, *, start_index=-1):
    inputs = source.urls
    dash = any(parse(url).path.lower().endswith(".mpd") for url in inputs)
    args = [capture_ffmpeg(dash), "-hide_banner", "-v", "error", "-y"]
    for url in inputs:
        if source.user_agent:
            args.extend(["-user_agent", source.user_agent])
        args.extend(["-protocol_whitelist", "http,https,tcp,tls,crypto", "-rw_timeout", "15000000"])
        if parse(url).path.lower().endswith(".mpd"):
            args.extend(["-re", "-f", "dash", "-i", url])
        else:
            args.extend(["-live_start_index", str(start_index), "-f", "hls", "-i", url])
    if len(inputs) == 2:
        args.extend(["-map", "0:v:0", "-map", "1:a:0"])
    args.extend(["-sn", "-dn", "-vf",
            "scale=-2:trunc(min(ih\\,720)/2)*2,setsar=1",
            "-c:v", "libx264", "-preset", "ultrafast", "-crf", "22",
            "-force_key_frames", f"expr:gte(t,n_forced*{interval})", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "128k", "-f", "segment", "-segment_time", str(interval),
            "-segment_format", "mpegts", "-reset_timestamps", "1", "window-%06d.ts"])
    limit = os.getenv("CLIPSTUDIO_FFMPEG_THREADS")
    if limit:
        args[1:1] = ["-filter_threads", limit]
        args[-1:-1] = ["-threads", limit]
    with TemporaryFile() as diagnostics:
        with subprocess.Popen(args, cwd=directory, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                              stderr=diagnostics) as process:
            shutdown = None
            try:
                while True:
                    ended = process.poll() is not None
                    files = sorted(directory.glob("window-*.ts"))
                    for path in (files if ended else files[:-1]):
                        if path.stat().st_size:
                            on_window(path)
                        else:
                            path.unlink()
                    if ended:
                        if process.returncode and not stop.is_set():
                            diagnostics.seek(max(0, diagnostics.tell() - 8192))
                            failure = diagnostics.read().lower()
                            if b"403 forbidden" in failure:
                                raise ValueError("Сервер трансляции отклонил запрос на видео или звук (HTTP 403).")
                            raise ValueError("Поток прервался или перестал отдавать видео и звук.")
                        break
                    if stop.is_set():
                        if shutdown is None:
                            shutdown = time.monotonic()
                            try:
                                process.stdin.write(b"q\n")
                                process.stdin.flush()
                            except OSError:
                                pass
                        elif time.monotonic() - shutdown > 20:
                            process.terminate()
                    time.sleep(.45)
            finally:
                if process.poll() is None:
                    process.terminate()


def join_window(folder, previous, current, interval):
    from media import ffmpeg, video_stream

    previous_duration, _ = video_stream(previous)
    current_duration, _ = video_stream(current)
    context = min(12, interval / 3, previous_duration)
    name = "source.mp4"
    ffmpeg(folder, "-ss", f"{previous_duration - context:.3f}", "-i", str(previous),
           "-i", str(current), "-filter_complex",
           "[0:v:0]setpts=PTS-STARTPTS[v0];[0:a:0]asetpts=PTS-STARTPTS[a0];"
           "[1:v:0]setpts=PTS-STARTPTS[v1];[1:a:0]asetpts=PTS-STARTPTS[a1];"
           "[v0][a0][v1][a1]concat=n=2:v=1:a=1[v][a]",
           "-map", "[v]", "-map", "[a]", "-t", f"{context + current_duration:.3f}",
           "-c:v", "libx264", "-preset", "ultrafast", "-crf", "22", "-pix_fmt", "yuv420p",
           "-c:a", "aac", "-movflags", "+faststart", name)
    return name, context


def register(app, jobs, worker, process_job, save_job, read_job, provider_key, aspects):
    lock = Lock()
    active = {}

    def load(folder):
        with lock:
            return json.loads((folder / "stream.json").read_text(encoding="utf-8"))

    def persist(folder, state):
        temp = folder / "stream.tmp"
        temp.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")
        with lock:
            temp.replace(folder / "stream.json")

    @app.get("/live")
    def live_page():
        return redirect("/?mode=live")

    def live_status(state):
        with lock:
            handles = active.get(state["id"])
        state["marker_pending"] = bool(handles and handles[1].is_set())
        if state["stage"] in {"connecting", "recording"}:
            if handles is None:
                state.update(stage="failed", message="Запись прервалась при перезапуске студии.")
            elif handles[0].is_set():
                state.update(stage="stopping", message="Завершаем запись текущего интервала…")
        return state

    @app.get("/api/live")
    def live_history():
        history = []
        for file in (jobs() / "streams").glob("*/stream.json"):
            try:
                state = live_status(load(file.parent))
                created = state.get("created") or file.stat().st_mtime
            except FileNotFoundError:
                continue
            history.append({"id": state["id"], "title": state["title"], "stage": state["stage"],
                            "created": created, "windows": len(state["windows"])})
        history.sort(key=lambda item: (item["stage"] not in {"recording", "connecting", "stopping"},
                                       -item["created"]))
        return history, 200, {"Cache-Control": "no-store"}

    @app.post("/api/live")
    def start_live():
        if request.headers.get("X-Clip-Studio") != "1":
            return {"error": "Откройте студию в браузере."}, 403
        form = request.form
        url = form.get("url", "").strip()
        provider, aspect = form.get("provider"), form.get("aspect")
        record_only = provider == "record"
        try:
            live_kind(parse(url))
            interval = int(form.get("interval", "60"))
            limit = int(form.get("limit", "2"))
            if (not 20 <= interval <= 300 or not 0 <= limit <= 12 or aspect not in aspects
                    or provider not in {"openrouter", "ollama", "record"}):
                raise ValueError("Выберите интервал 20–300 секунд и проверьте настройки.")
            key = "" if record_only else provider_key(provider, form.get("key", ""))
        except ValueError as exc:
            return {"error": str(exc)}, 400
        identifier = str(uuid4())
        stop = Event()
        marked = Event()
        with lock:
            if active:
                return {"error": "Уже идёт запись другого эфира. Сначала остановите её."}, 409
            active[identifier] = (stop, marked)
        folder = jobs() / "streams" / identifier
        folder.mkdir(parents=True)
        state = {"id": identifier, "title": "Прямой эфир", "stage": "connecting",
                 "message": "Подключаемся к эфиру…", "windows": [], "interval": interval,
                 "created": time.time()}
        persist(folder, state)
        previous = None

        def analyze(job_folder, job, previous_window, raw):
            name = "source.ts"
            if previous_window is not None:
                try:
                    name, job["context_seconds"] = join_window(job_folder, previous_window, raw, interval)
                except (ValueError, OSError, subprocess.SubprocessError):
                    (job_folder / "source.mp4").unlink(missing_ok=True)
                    shutil.copyfile(raw, job_folder / name)
                    app.logger.warning("Live window context unavailable", exc_info=True)
            process_job(job_folder, job, name, key)

        def add_window(path):
            nonlocal previous
            from media import video_stream

            duration, _ = video_stream(path)
            job_id = str(uuid4())
            job_folder = jobs() / job_id
            job_folder.mkdir()
            raw = job_folder / ("window.ts" if previous is not None and not record_only else "source.ts")
            path.replace(raw)
            index = len(state["windows"]) + 1
            with lock:
                selected = marked.is_set()
                marked.clear()
            job = {"id": job_id, "name": f"{state['title']} · Фрагмент {index}",
                   "stage": "complete" if record_only else "queued",
                   "message": "Интервал записан." if record_only else "Фрагмент эфира в очереди",
                   "clips": [], "limit": limit, "provider": provider, "aspect": aspect,
                   "marked": selected, "record_only": record_only}
            save_job(job_folder, job)
            state["windows"].append(job_id)
            timeline = state.setdefault("timeline", [])
            start = timeline[-1]["end"] if timeline else 0
            timeline.append({"start": start, "end": start + duration})
            persist(folder, state)
            if not record_only:
                worker.submit(analyze, job_folder, job, previous, raw)
            previous = raw

        def run():
            try:
                address, state["title"] = stream_input(url)
                if not stop.is_set():
                    message = ("Идёт запись интервалов." if record_only else
                               "Идёт запись. Готовые интервалы анализируются по очереди.")
                    state.update(stage="recording", message=message)
                    persist(folder, state)
                    capture(address, folder, interval, stop, add_window)
                message = ("Запись завершена." if record_only else
                           "Запись завершена. Поставленные в очередь интервалы продолжат анализироваться.")
                state.update(stage="complete", message=message)
            except Exception as exc:
                state.update(stage="failed", message=str(exc) if isinstance(exc, ValueError) else
                             "Не удалось записать трансляцию.")
                if not isinstance(exc, ValueError):
                    app.logger.exception("Live capture failed")
            finally:
                persist(folder, state)
                with lock:
                    active.pop(identifier, None)

        Thread(target=run, daemon=True).start()
        return {"id": identifier}, 202

    @app.get("/api/live/<uuid:stream_id>")
    def live_state(stream_id):
        try:
            state = live_status(load(jobs() / "streams" / str(stream_id)))
        except FileNotFoundError:
            return {"error": "Эфир не найден."}, 404
        windows = []
        for index, identifier in enumerate(state["windows"]):
            window = read_job(jobs() / identifier)
            item = {key: window.get(key)
                    for key in ("id", "name", "stage", "message", "clips", "marked", "record_only")}
            if index < len(state.get("timeline", [])):
                item.update(state["timeline"][index])
            windows.append(item)
        state["windows"] = windows
        state["can_assemble"] = state["stage"] in {"complete", "failed"} and bool(windows)
        return state, 200, {"Cache-Control": "no-store"}

    @app.post("/api/live/<uuid:stream_id>/recording")
    def assemble_recording(stream_id):
        if request.headers.get("X-Clip-Studio") != "1":
            return {"error": "Откройте студию в браузере."}, 403
        folder = jobs() / "streams" / str(stream_id)
        try:
            state = live_status(load(folder))
        except FileNotFoundError:
            return {"error": "Эфир не найден."}, 404
        if state["stage"] not in {"complete", "failed"} or not state["windows"]:
            return {"error": "Дождитесь завершения записи."}, 409
        with lock:
            pointer = folder / "recording.txt"
            identifier = pointer.read_text(encoding="ascii") if pointer.exists() else str(uuid4())
            target = jobs() / identifier
            if (target / "status.json").exists():
                prior = read_job(target)
                if prior["stage"] != "failed":
                    return {"id": identifier}, 202
            target.mkdir(exist_ok=True)
            project = {"id": identifier, "name": state["title"] + " · Полная запись",
                       "stage": "queued", "message": "Сборка записи в очереди", "clips": [],
                       "record_only": True, "aspect": read_job(jobs() / state["windows"][0])["aspect"]}
            save_job(target, project)
            pointer.write_text(identifier, encoding="ascii")

        def assemble():
            from media import ffmpeg, video_stream

            project.update(stage="rendering", message="Объединяем интервалы без перекодирования…")
            save_job(target, project)
            try:
                paths = []
                for window_id in state["windows"]:
                    raw = jobs() / window_id / "window.ts"
                    if not raw.is_file():
                        raw = jobs() / window_id / "source.ts"
                    if not raw.is_file():
                        raise ValueError("Один из исходных интервалов отсутствует.")
                    paths.append(f"file ../{window_id}/{raw.name}")
                (target / "windows.ffconcat").write_text("\n".join(["ffconcat version 1.0", *paths]) + "\n",
                                                         encoding="ascii")
                ffmpeg(target, "-f", "concat", "-safe", "0", "-i", "windows.ffconcat",
                       "-map", "0:v:0", "-map", "0:a:0", "-c", "copy", "-movflags", "+faststart", "merged.mp4")
                video_stream(target / "merged.mp4")
                (target / "merged.mp4").replace(target / "source.mp4")
                project.update(stage="complete", message="Полная запись готова. Выберите границы клипа.")
            except (ValueError, OSError, subprocess.SubprocessError) as exc:
                app.logger.warning("Live recording assembly failed", exc_info=True)
                project.update(stage="failed", message=f"Не удалось объединить интервалы. {exc}")
            finally:
                (target / "merged.mp4").unlink(missing_ok=True)
                (target / "windows.ffconcat").unlink(missing_ok=True)
                save_job(target, project)

        worker.submit(assemble)
        return {"id": identifier}, 202

    @app.post("/api/live/<uuid:stream_id>/stop")
    def stop_live(stream_id):
        if request.headers.get("X-Clip-Studio") != "1":
            return {"error": "Откройте студию в браузере."}, 403
        with lock:
            handles = active.get(str(stream_id))
            if handles is not None:
                handles[0].set()
        return {}

    @app.post("/api/live/<uuid:stream_id>/mark")
    def mark_live(stream_id):
        if request.headers.get("X-Clip-Studio") != "1":
            return {"error": "Откройте студию в браузере."}, 403
        with lock:
            handles = active.get(str(stream_id))
            if handles is None or handles[0].is_set():
                return {"error": "Запись эфира уже завершена."}, 409
            handles[1].set()
        return {}
