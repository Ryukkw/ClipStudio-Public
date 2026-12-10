"""Local intake for video processing tasks."""

import os
from ipaddress import IPv4Address, IPv4Network
import logging
import shutil
import socket
import sqlite3
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path, PurePosixPath
from threading import Lock, Thread
from urllib.parse import urlsplit
from uuid import UUID, uuid4

from flask import Flask, jsonify, request, send_from_directory
from waitress import create_server, serve, wasyncore

HERE = Path(__file__).resolve().parent
FORMATS = {".mp4", ".mov", ".mkv", ".webm", ".m4v", ".avi", ".mpeg", ".mpg", ".ts"}
sys.path.insert(0, str(HERE.parent / "clipstudio"))
import server as studio


PRIVATE_NETWORKS = tuple(map(IPv4Network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")))


def local_network_address():
    if sys.platform == "darwin":
        ports = subprocess.run(["/usr/sbin/networksetup", "-listallhardwareports"],
                               capture_output=True, text=True, timeout=3).stdout
        for port in ports.split("\n\n"):
            lines = port.splitlines()
            if "Hardware Port: Wi-Fi" in lines:
                device = next((line.removeprefix("Device: ") for line in lines if line.startswith("Device: ")), "")
                if device:
                    address = subprocess.run(["/usr/sbin/ipconfig", "getifaddr", device],
                                             capture_output=True, text=True, timeout=3).stdout.strip()
                    if address:
                        return address
        route = subprocess.run(["/sbin/route", "-n", "get", "default"],
                               capture_output=True, text=True, timeout=3).stdout
        device = next((line.strip().removeprefix("interface: ") for line in route.splitlines()
                       if line.strip().startswith("interface: ")), "")
        if device and not device.startswith("utun"):
            return subprocess.run(["/usr/sbin/ipconfig", "getifaddr", device],
                                  capture_output=True, text=True, timeout=3).stdout.strip()
        return ""
    # A UDP connect selects the outgoing interface without sending a packet.
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
        probe.connect(("192.0.2.1", 9))
        return probe.getsockname()[0]


class LanAccess:
    def __init__(self, port):
        self.port = port
        self.address = None
        self.server = None
        self.sockets = {}
        self.lock = Lock()

    def status(self):
        return {"address": f"http://{self.address}:{self.port}/" if self.address else None}

    def start(self, app, address=None):
        if self.server:
            return
        if not address:
            try:
                address = local_network_address()
            except (OSError, subprocess.SubprocessError) as exc:
                raise ValueError("Подключите компьютер к локальной сети.") from exc
        try:
            ip = IPv4Address(address)
        except ValueError:
            raise ValueError("Укажите локальный IPv4-адрес компьютера.") from None
        if not any(ip in network for network in PRIVATE_NETWORKS):
            raise ValueError("Не найден локальный IPv4-адрес компьютера.")
        trusted_hosts = ["localhost", "127.0.0.1", address]
        app.config["TRUSTED_HOSTS"] = studio.app.config["TRUSTED_HOSTS"] = trusted_hosts
        try:
            server = create_server(app, host=address, port=self.port, map=self.sockets,
                                   max_request_body_size=sys.maxsize, asyncore_loop_timeout=0.25)
        except OSError as exc:
            app.config["TRUSTED_HOSTS"] = studio.app.config["TRUSTED_HOSTS"] = trusted_hosts[:2]
            raise ValueError("Не удалось открыть доступ по этому адресу. Проверьте подключение и порт.") from exc
        self.server, self.address = server, address
        Thread(target=server.run, name="clipstudio-lan", daemon=True).start()

    def stop(self, app):
        if self.server:
            server = self.server
            self.server = self.address = None
            sockets, self.sockets = self.sockets, {}
            server.close()
            wasyncore.close_all(sockets, ignore_all=True)
            server.task_dispatcher.shutdown(timeout=1)
        app.config["TRUSTED_HOSTS"] = studio.app.config["TRUSTED_HOSTS"] = ["localhost", "127.0.0.1"]


def create_app(data_dir, *, lan=None):
    uploads = data_dir / "videos"
    uploads.mkdir(parents=True, exist_ok=True)
    database = data_dir / "intake.sqlite3"
    with closing(sqlite3.connect(database)) as db, db:
        db.execute("""CREATE TABLE IF NOT EXISTS tasks (
            id TEXT PRIMARY KEY, kind TEXT NOT NULL, source TEXT NOT NULL,
            size INTEGER, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        )""")

    app = Flask(__name__, static_folder=HERE / "web", static_url_path="/assets")
    trusted_hosts = ["localhost", "127.0.0.1"]
    app.config["TRUSTED_HOSTS"] = trusted_hosts
    studio.app.config["TRUSTED_HOSTS"] = trusted_hosts
    studio.JOBS = data_dir / "projects"
    studio.app.config["ISOLATE_VIDEO_JOBS"] = True
    dispatcher = ThreadPoolExecutor(max_workers=1, thread_name_prefix="intake")
    previews = ThreadPoolExecutor(max_workers=1, thread_name_prefix="preview")
    preview_lock = Lock()
    requested_previews = set()

    def make_preview(task_id, source):
        from media import ffmpeg

        target = uploads / f"{task_id}.jpg"
        temporary = uploads / f"{task_id}.tmp.jpg"
        try:
            ffmpeg(uploads, "-i", str(source), "-map", "0:v:0", "-an",
                   "-vf", "thumbnail=24,scale=640:360:force_original_aspect_ratio=decrease,"
                   "pad=640:360:(ow-iw)/2:(oh-ih)/2", "-frames:v", "1", "-q:v", "3", temporary.name)
            temporary.replace(target)
        except (ValueError, OSError):
            temporary.unlink(missing_ok=True)
            app.logger.info("Could not extract preview for task %s", task_id)

    def schedule_preview(task_id, source):
        with preview_lock:
            if task_id not in requested_previews and not (uploads / f"{task_id}.jpg").exists():
                requested_previews.add(task_id)
                previews.submit(make_preview, task_id, source)

    def dispatch(task_id, kind, source):
        identifier = str(UUID(task_id))
        folder = studio.JOBS / identifier
        suffix = Path(source).suffix.lower() if kind == "file" else ""
        uploaded = uploads / (task_id + suffix)
        if kind == "file" and uploaded.is_file():
            schedule_preview(task_id, uploaded)
        try:
            previous = studio.status(folder)
        except FileNotFoundError:
            previous = None
        if previous and (previous["stage"] in {"complete", "failed"}
                         or any(item["stage"] in {"queued", "rendering"} for item in previous.get("clip_queue", []))):
            return
        try:
            provider = "openrouter" if os.getenv("OPENROUTER_API_KEY") else "ollama"
            key = studio.provider_key(provider, "")
            url = source if kind == "link" else ""
            source_kind = ""
            if url:
                from sources import classify

                source_kind = classify(url, FORMATS)

            def copy_video(destination):
                if destination.exists() and os.path.samefile(uploaded, destination):
                    return
                destination.unlink(missing_ok=True)
                try:
                    os.link(uploaded, destination)
                except OSError:
                    temp = destination.with_suffix(".upload")
                    try:
                        shutil.copyfile(uploaded, temp)
                        temp.replace(destination)
                    finally:
                        temp.unlink(missing_ok=True)

            studio.enqueue_video(identifier, source, suffix, copy_video, url, source_kind,
                                 key, provider, 5, "vertical")
        except (ValueError, OSError) as exc:
            folder.mkdir(parents=True, exist_ok=True)
            studio.save(folder, {"id": identifier, "name": source, "stage": "failed",
                                 "message": str(exc), "clips": []})

    intake_wsgi = app.wsgi_app

    def route(environ, start_response):
        path = environ["PATH_INFO"]
        if path in {"/", "/api/clips", "/api/settings/lan"} or path.startswith(("/api/tasks", "/assets/intake.")):
            return intake_wsgi(environ, start_response)
        if path == "/studio":
            environ = {**environ, "PATH_INFO": "/"}
        return studio.app.wsgi_app(environ, start_response)

    app.wsgi_app = route
    studio.resume_clip_queues()
    studio.warm_existing_editor_previews()

    with closing(sqlite3.connect(database)) as db:
        for row in db.execute("SELECT id, kind, source FROM tasks ORDER BY rowid"):
            dispatcher.submit(dispatch, *row)

    @app.route("/api/settings/lan", methods=["GET", "POST"])
    def lan_settings():
        if lan is None:
            return {"error": "Управление сетью недоступно."}, 404
        if request.remote_addr not in ("127.0.0.1", "::1"):
            return {"error": "Управляйте доступом на компьютере, где запущен ClipStudio."}, 403
        with lan.lock:
            if request.method == "POST":
                data = request.get_json(silent=True)
                if (request.headers.get("X-Clip-Studio") != "1" or not isinstance(data, dict)
                        or type(data.get("enabled")) is not bool):
                    return {"error": "Проверьте настройки доступа."}, 400
                try:
                    if data["enabled"]:
                        lan.start(app, os.getenv("CLIPSTUDIO_LAN_IP", "").strip() or None)
                    else:
                        lan.stop(app)
                except ValueError as exc:
                    return {"error": str(exc)}, 409
            return lan.status(), 200, {"Cache-Control": "no-store"}

    @app.get("/")
    def index():
        return app.send_static_file("index.html")

    @app.get("/api/clips")
    def all_clips():
        clips = []
        for status_path in studio.JOBS.glob("*/status.json"):
            folder = status_path.parent
            try:
                state = studio.status(folder)
            except FileNotFoundError:
                continue
            project = state["id"]
            for number, clip in enumerate(state["clips"], 1):
                try:
                    modified_at = (folder / clip["video"]).stat().st_mtime_ns
                except FileNotFoundError:
                    continue
                timestamp = clip.get("created_at_ns", modified_at)
                cover_url = None
                editor_folder = folder / f"edit-{number:02d}"
                for cover_file in ("cover.json", "cover.jpg"):
                    try:
                        revision = (editor_folder / cover_file).stat().st_mtime_ns
                    except FileNotFoundError:
                        continue
                    cover_url = f"/api/jobs/{project}/clips/{number}/cover?preview=1&v={revision}"
                    break
                clips.append((timestamp, {
                    "id": f"{project}/{number}", "project": project,
                    "project_name": state["name"], "title": clip["title"],
                    "video": f"/api/jobs/{project}/files/{clip['video']}",
                    "cover": cover_url,
                    "created_at": timestamp // 1_000_000,
                }))
        clips.sort(key=lambda item: (item[0], item[1]["id"]), reverse=True)
        return jsonify([clip for _, clip in clips])

    @app.get("/api/tasks")
    def tasks():
        with closing(sqlite3.connect(database)) as db:
            db.row_factory = sqlite3.Row
            rows = db.execute("SELECT * FROM tasks ORDER BY rowid DESC LIMIT 50").fetchall()
        result = []
        for row in rows:
            task = dict(row)
            task_id = task["id"]
            identifier = str(UUID(task_id))
            folder = studio.JOBS / identifier
            try:
                state = studio.status(folder)
            except FileNotFoundError:
                state = {}
            stage = state.get("stage", "queued")
            task.update(stage=stage, message=state.get("message", "Видео в очереди"),
                        name=state.get("name", task["source"]),
                        project=identifier if state else None,
                        preview=f"/api/tasks/{identifier}/preview" if (uploads / f"{task_id}.jpg").is_file() else None)
            if task["kind"] == "link" and state and stage != "downloading" and not task["preview"]:
                source = next((path for path in folder.glob("source.*")
                               if path.suffix in FORMATS | {".media"} and path.is_file()), None)
                if source:
                    schedule_preview(task_id, source)
            result.append(task)
        return jsonify(result)

    @app.get("/api/tasks/<uuid:task_id>/preview")
    def preview(task_id):
        return send_from_directory(uploads, f"{task_id.hex}.jpg", mimetype="image/jpeg")

    @app.post("/api/tasks")
    def add_task():
        task_id = uuid4().hex
        video = request.files.get("video")
        url = request.form.get("url", "").strip()
        if bool(video) == bool(url):
            return jsonify(error="Выберите видеофайл или укажите ссылку."), 400

        saved = None
        size = None
        if video:
            kind = "file"
            source = PurePosixPath(video.filename.replace("\\", "/")).name
            suffix = Path(source).suffix.lower()
            if suffix not in FORMATS:
                return jsonify(error="Выберите видео в поддерживаемом формате."), 400
            saved = uploads / (task_id + suffix)
        else:
            kind = "link"
            source = url
            try:
                parsed = urlsplit(url)
                valid = (
                    len(url) <= 4096 and not any(char.isspace() for char in url)
                    and parsed.scheme in {"http", "https"} and parsed.hostname
                    and parsed.username is None and parsed.password is None
                )
                parsed.port
            except ValueError:
                valid = False
            if not valid:
                return jsonify(error="Укажите корректную ссылку HTTP или HTTPS."), 400

        try:
            if saved:
                video.save(saved)
                size = saved.stat().st_size
                if size == 0:
                    saved.unlink()
                    return jsonify(error="Видеофайл пуст."), 400
            with closing(sqlite3.connect(database)) as db, db:
                db.execute(
                    "INSERT INTO tasks (id, kind, source, size) VALUES (?, ?, ?, ?)",
                    (task_id, kind, source, size),
                )
        except (OSError, sqlite3.Error):
            if saved:
                saved.unlink(missing_ok=True)
            app.logger.exception("Could not save intake task")
            return jsonify(error="Не удалось сохранить задачу. Попробуйте ещё раз."), 500
        dispatcher.submit(dispatch, task_id, kind, source)
        return jsonify(id=task_id), 201

    return app


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    port = int(os.getenv("CLIPSTUDIO_INTAKE_PORT", "8766"))
    lan = LanAccess(port)
    app = create_app(HERE / "workdir", lan=lan)
    lan_ip = os.getenv("CLIPSTUDIO_LAN_IP", "").strip()
    if lan_ip:
        try:
            lan.start(app, lan_ip)
        except ValueError as exc:
            logging.warning("%s", exc)
        else:
            print(f"ClipStudio по Wi-Fi — {lan.status()['address']}", flush=True)
    print(f"ClipStudio — http://127.0.0.1:{port}", flush=True)
    serve(app, host="127.0.0.1", port=port, max_request_body_size=sys.maxsize)
