"""Continuous broadcast capture with per-chunk transcription and manual clipping."""

from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
from shutil import copyfile
from tempfile import TemporaryDirectory
from threading import Event, Lock, Thread
from time import sleep, time
from uuid import uuid4

from flask import request, send_from_directory

from live import capture, live_kind, stream_input
from sources import parse


def chunk_interval():
    try:
        return min(300, max(20, int(os.getenv("CLIPSTUDIO_LIVE_INTERVAL", "120"))))
    except ValueError:
        return 120


def chunk_context():
    try:
        return min(300, max(0, int(os.getenv("CLIPSTUDIO_LIVE_CONTEXT", "30"))))
    except ValueError:
        return 30


def transcribe_chunk(path, ffmpeg, transcribe):
    # Use the same MP4 timeline as the preview. FFmpeg can drop the initial
    # audio delay when it extracts PCM directly from a transport stream.
    with TemporaryDirectory(dir=path.parent) as directory:
        folder = Path(directory)
        name = "chunk.mp4"
        ffmpeg(folder, "-i", str(path.resolve()), "-map", "0:v:0", "-map", "0:a:0",
               "-c", "copy", name)
        return transcribe(folder, name, lambda _: None, recover_gaps=True)


def new_transcript_words(parts, words, boundary):
    from media import add_part

    new_parts = []
    first = 0
    for part in parts:
        while first < len(words) and words[first][0] < max(boundary, part["start"] - .00051):
            first += 1
        end = first
        while end < len(words) and words[end][0] < part["end"] - .00051:
            end += 1
        if end > first:
            add_part(new_parts, words[first:end])
        first = end
    return new_parts, [word for word in words if word[0] >= boundary]


def register(app, jobs, save_job, read_transcript, save_transcript, transcript_lock):
    from media import ffmpeg, transcribe, transcribe_cloud, video_stream

    lock = Lock()
    recordings = {}
    analysis = ThreadPoolExecutor(max_workers=1, thread_name_prefix="broadcast-transcription")

    def load(folder):
        with lock:
            state = json.loads((folder / "broadcast.json").read_text(encoding="utf-8"))
            if state["stage"] in {"connecting", "recording", "stopping"}:
                stop = recordings.get(state["id"])
                if stop is None:
                    state.update(stage="failed", message="Запись прервалась при перезапуске приложения.")
                elif stop.is_set():
                    state.update(stage="stopping", message="Завершаем запись текущего интервала…")
            try:
                state["title"] = (folder / "title.txt").read_text(encoding="utf-8")
            except FileNotFoundError:
                pass
        return state

    @app.get("/api/broadcasts")
    def list_broadcasts():
        result = []
        for path in jobs().glob("*/broadcast.json"):
            try:
                result.append(load(path.parent))
            except FileNotFoundError:
                continue
        return sorted(result, key=lambda item: item["created"], reverse=True), 200, {"Cache-Control": "no-store"}

    @app.get("/api/broadcasts/<uuid:identifier>")
    def broadcast_status(identifier):
        try:
            return load(jobs() / str(identifier)), 200, {"Cache-Control": "no-store"}
        except FileNotFoundError:
            return {"error": "Трансляция не найдена."}, 404

    @app.get("/api/broadcasts/<uuid:identifier>/preview")
    def broadcast_preview(identifier):
        return send_from_directory(jobs() / str(identifier), "broadcast.jpg", mimetype="image/jpeg")

    @app.get("/api/broadcasts/<uuid:identifier>/media/<int:revision>")
    def broadcast_media(identifier, revision):
        return send_from_directory(jobs() / str(identifier), f"broadcast-media-{revision}.mp4",
                                   mimetype="video/mp4")

    @app.post("/api/broadcasts")
    def start_broadcast():
        if request.headers.get("X-Clip-Studio") != "1":
            return {"error": "Недопустимый запрос."}, 403
        url = request.form.get("url", "").strip()
        title_hint = request.form.get("title", "").strip()
        if len(title_hint) > 300 or not title_hint.isprintable():
            title_hint = ""
        try:
            live_kind(parse(url))
        except ValueError as exc:
            return {"error": str(exc)}, 400
        cloud = os.getenv("CLIPSTUDIO_TRANSCRIPTION") == "openrouter"
        key = os.getenv("OPENROUTER_API_KEY", "")
        if cloud and not key:
            return {"error": "Сохраните API-ключ OpenRouter в настройках."}, 400

        identifier = str(uuid4())
        folder = jobs() / identifier
        raw = folder / "broadcast-chunks"
        stop = Event()
        interval = chunk_interval()
        context = chunk_context()
        state = {"id": identifier, "title": "Прямой эфир", "stage": "connecting",
                 "message": "Подключаемся к трансляции…", "created": time(), "interval": interval,
                 "chunks": 0, "transcribed": 0, "transcription_failed": 0, "revision": 0}
        project = {"id": identifier, "name": state["title"], "stage": "complete", "message": "",
                   "broadcast": True, "record_only": True, "has_transcript": True,
                   "clips": [], "aspect": "vertical"}

        def update(**changes):
            with lock:
                state.update(changes)
                temp = folder / "broadcast.tmp"
                temp.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")
                temp.replace(folder / "broadcast.json")

        with lock:
            if recordings:
                return {"error": "Сначала остановите текущую трансляцию."}, 409
            recordings[identifier] = stop
        try:
            raw.mkdir(parents=True)
            save_job(folder, project)
            update()
        except OSError:
            with lock:
                recordings.pop(identifier, None)
            raise

        segments = []
        data = {"source": "source.mp4", "parts": [], "words": [], "topics": [],
                "duration": 0, "video_map": "0:0"}

        def update_transcript(parts=(), words=(), offset=0, metadata=None):
            with transcript_lock:
                if (folder / "transcript.json").is_file():
                    data.update(read_transcript(folder))
                if metadata:
                    data["duration"], data["video_map"] = metadata
                data["parts"].extend({**part, "start": part["start"] + offset, "end": part["end"] + offset}
                                     for part in parts)
                data["words"].extend([lo + offset, hi + offset, word] for lo, hi, word in words)
                if data["duration"]:
                    save_transcript(folder, data)

        def publish_chunk(path, offset, manifest_entries):
            number = len(manifest_entries)
            manifest = folder / "broadcast.ffconcat"
            manifest.write_text("ffconcat version 1.0\n" + "".join(
                f"file broadcast-chunks/{name}\nduration {duration:.6f}\n" for name, duration in manifest_entries
            ), encoding="ascii")
            temp = folder / "broadcast-preview.mp4"
            published = None
            try:
                ffmpeg(folder, "-f", "concat", "-safe", "1", "-i", manifest.name, "-map", "0:v:0",
                       "-map", "0:a:0", "-c", "copy", "-movflags", "+faststart", temp.name)
                measured = video_stream(temp)
                for attempt in range(40):
                    try:
                        temp.replace(folder / data["source"])
                        break
                    except PermissionError:
                        if attempt == 39:
                            raise
                        sleep(0.1)
                update_transcript(metadata=measured)
                snapshot = folder / f"broadcast-media-{number}.mp4"
                try:
                    os.link(folder / data["source"], snapshot)
                except OSError:
                    copyfile(folder / data["source"], snapshot)
                update(revision=number)
                published = snapshot
                for older in folder.glob("broadcast-media-*.mp4"):
                    if int(older.stem.rsplit("-", 1)[1]) < number - 1:
                        try:
                            older.unlink(missing_ok=True)
                        except PermissionError:
                            pass
            except Exception:
                app.logger.exception("Broadcast preview update failed")
                update(preview_error="Не удалось обновить видео. Следующий интервал повторит сборку.")
            else:
                update(preview_error="")
                if not (folder / "broadcast.jpg").is_file():
                    try:
                        ffmpeg(folder, "-i", data["source"], "-frames:v", "1",
                               "-vf", "scale=480:-2", "-q:v", "4", "broadcast.jpg")
                        update(preview=True)
                    except (ValueError, OSError):
                        (folder / "broadcast.jpg").unlink(missing_ok=True)
            finally:
                temp.unlink(missing_ok=True)

            try:
                transcript_offset = offset
                if published is not None and number > 1:
                    start_at = max(0, offset - min(context, manifest_entries[-2][1]))
                    with TemporaryDirectory(dir=raw) as directory:
                        scratch = Path(directory)
                        source = str(published.resolve())
                        if cloud:
                            parts, words, _, _ = transcribe_cloud(scratch, source, lambda _: None, key,
                                                                 start_at=start_at)
                            transcript_offset = 0
                        else:
                            parts, words, _, _ = transcribe(scratch, source, lambda _: None,
                                                           recover_gaps=True, start_at=start_at)
                            transcript_offset = start_at
                    parts, words = new_transcript_words(parts, words, offset - transcript_offset)
                elif cloud:
                    parts, words, _, _ = transcribe_cloud(raw, path.name, lambda _: None, key)
                else:
                    parts, words, _, _ = transcribe_chunk(path, ffmpeg, transcribe)
                update_transcript(parts, words, transcript_offset)
                with lock:
                    done = state["transcribed"] + 1
                update(transcribed=done)
            except Exception:
                app.logger.exception("Broadcast transcription failed")
                with lock:
                    failed = state["transcription_failed"] + 1
                update(transcription_failed=failed)

        def add_window(path):
            try:
                duration, _ = video_stream(path)
            except ValueError:
                path.replace(raw / f"incomplete-{path.name}")
                return
            offset = segments[-1][2] + segments[-1][1] if segments else 0
            destination = raw / path.name
            path.replace(destination)
            segments.append((path.name, duration, offset))
            update(chunks=len(segments))
            analysis.submit(publish_chunk, destination, offset, [(name, length) for name, length, _ in segments])

        def run():
            try:
                address, title = stream_input(url)
                if title == "Прямой эфир" and title_hint:
                    title = title_hint
                project["name"] = title
                save_job(folder, project)
                if not stop.is_set():
                    update(stage="recording", title=title, message="Идёт запись трансляции.")
                    capture(address, folder, interval, stop, add_window, start_index=0)
                update(stage="complete", message="Запись остановлена." if stop.is_set() else "Запись завершена.")
            except Exception as exc:
                if not isinstance(exc, ValueError):
                    app.logger.exception("Broadcast recording failed")
                update(stage="failed", message=str(exc) if isinstance(exc, ValueError) else "Не удалось записать трансляцию.")
            finally:
                with lock:
                    recordings.pop(identifier, None)

        Thread(target=run, daemon=True, name="broadcast-capture").start()
        return {"id": identifier}, 202

    @app.post("/api/broadcasts/discover")
    def discover_broadcast():
        from broadcast_discovery import discover_streams

        if request.headers.get("X-Clip-Studio") != "1":
            return {"error": "Недопустимый запрос."}, 403
        data = request.get_json(silent=True)
        url = data.get("url", "") if isinstance(data, dict) else ""
        if not isinstance(url, str) or not 1 <= len(url.strip()) <= 4096:
            return {"error": "Укажите публичную ссылку на эфир или страницу с плеером."}, 400
        try:
            results = discover_streams(url.strip())
        except ValueError as exc:
            return {"error": str(exc)}, 400
        return {"streams": results}, 200, {"Cache-Control": "no-store"}

    @app.post("/api/broadcasts/<uuid:identifier>/stop")
    def stop_broadcast(identifier):
        if request.headers.get("X-Clip-Studio") != "1":
            return {"error": "Недопустимый запрос."}, 403
        folder = jobs() / str(identifier)
        with lock:
            stop = recordings.get(str(identifier))
            if stop:
                stop.set()
            elif not (folder / "broadcast.json").is_file():
                return {"error": "Трансляция не найдена."}, 404
        return {}
