"""Local configuration page with write-only API credentials."""

import os
from math import isfinite
from tempfile import NamedTemporaryFile
from pathlib import Path
from threading import Lock

from dotenv import dotenv_values, set_key
from flask import request
from requests import RequestException

DEFAULTS = {
    "CLIPSTUDIO_DOWNLOAD_WORKERS": "3", "CLIPSTUDIO_ANALYSIS_WORKERS": "2",
    "CLIPSTUDIO_FFMPEG_THREADS": "", "CLIPSTUDIO_TRANSCRIPTION": "whisper",
    "CLIPSTUDIO_ENCODE_PRESET": "fast",
}
RESTART = {"CLIPSTUDIO_DOWNLOAD_WORKERS", "CLIPSTUDIO_ANALYSIS_WORKERS"}


def register(app, env_path):
    lock = Lock()

    def public():
        configured = dotenv_values(env_path) if env_path.exists() else {}
        values = {name: configured.get(name, os.getenv(name, default)) or default
                  for name, default in DEFAULTS.items()}
        return {"values": values, "has_key": bool(os.getenv("OPENROUTER_API_KEY")),
                "restart_required": any(values[name] != os.getenv(name, DEFAULTS[name]) for name in RESTART)}

    @app.get("/settings")
    def settings_page():
        return app.send_static_file("settings.html")

    @app.route("/api/settings/broadcast", methods=["GET", "POST"])
    def broadcast_settings():
        from broadcast import chunk_context, chunk_interval

        headers = {"Cache-Control": "no-store"}
        if request.method == "GET":
            return {"interval": chunk_interval(), "context": chunk_context()}, 200, headers
        if request.headers.get("X-Clip-Studio") != "1":
            return {"error": "Недопустимый запрос."}, 403, headers
        data = request.get_json(silent=True)
        interval = data.get("interval") if isinstance(data, dict) else None
        if type(interval) is not int or not 20 <= interval <= 300:
            return {"error": "Укажите интервал от 20 до 300 секунд."}, 400, headers
        values = {"CLIPSTUDIO_LIVE_INTERVAL": str(interval)}
        if "context" in data:
            context = data["context"]
            if type(context) is not int or not 0 <= context <= 300:
                return {"error": "Укажите контекст от 0 до 300 секунд."}, 400, headers
            values["CLIPSTUDIO_LIVE_CONTEXT"] = str(context)
        with lock:
            save(values)
            return {"interval": interval, "context": chunk_context()}, 200, headers

    @app.get("/api/settings/openrouter-usage")
    def openrouter_usage():
        from editor import openrouter_http

        headers = {"Cache-Control": "no-store"}
        key = os.getenv("OPENROUTER_API_KEY")
        if not key:
            return {"has_key": False}, 200, headers
        try:
            response = openrouter_http.get(
                "https://openrouter.ai/api/v1/key",
                headers={"Authorization": f"Bearer {key}"},
                timeout=(3, 6),
                allow_redirects=False,
            )
            if response.status_code in {401, 403}:
                return {"error": "OpenRouter отклонил ключ. Проверьте его в настройках."}, 502, headers
            response.raise_for_status()
            data = response.json()["data"]
            today, total = data["usage_daily"], data["usage"]
            if not all(type(value) in {int, float} and isfinite(value) and value >= 0
                       for value in (today, total)):
                raise ValueError("Invalid usage totals")
        except (RequestException, ValueError, KeyError, TypeError, OverflowError):
            return {"error": "Не удалось получить расходы OpenRouter. Попробуйте обновить."}, 502, headers
        return {"has_key": True, "today_usd": today, "total_usd": total}, 200, headers

    def save(values):
        with NamedTemporaryFile(dir=env_path.parent, prefix=".env.", delete=False) as stream:
            temp = Path(stream.name)
            if env_path.exists():
                stream.write(env_path.read_bytes())
        try:
            for name, value in values.items():
                set_key(temp, name, value, quote_mode="always")
            temp.replace(env_path)
        finally:
            temp.unlink(missing_ok=True)
        os.environ.update({name: value for name, value in values.items() if name not in RESTART})

    @app.route("/api/settings", methods=["GET", "POST", "PATCH"])
    def settings():
        if request.method == "GET":
            with lock:
                return public(), 200, {"Cache-Control": "no-store"}
        if request.headers.get("X-Clip-Studio") != "1":
            return {"error": "Откройте студию в браузере."}, 403
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            return {"error": "Проверьте настройки."}, 400
        api_key = data.get("OPENROUTER_API_KEY", "")
        if not isinstance(api_key, str) or len(api_key) > 256 or any(not c.isprintable() or c.isspace() for c in api_key):
            return {"error": "Проверьте формат ключа OpenRouter."}, 400
        if request.method == "PATCH":
            if not api_key:
                return {"error": "Введите ключ OpenRouter."}, 400
            with lock:
                save({"OPENROUTER_API_KEY": api_key})
                return {"has_key": True}, 200, {"Cache-Control": "no-store"}
        values = {}
        for name in RESTART | {"CLIPSTUDIO_FFMPEG_THREADS"}:
            value = data.get(name)
            if name == "CLIPSTUDIO_FFMPEG_THREADS" and value == "":
                values[name] = ""
                continue
            if type(value) is not int or value < 1:
                return {"error": "Число задач и потоков должно быть положительным целым."}, 400
            values[name] = str(value)
        transcription = data.get("CLIPSTUDIO_TRANSCRIPTION")
        preset = data.get("CLIPSTUDIO_ENCODE_PRESET")
        if transcription not in ("whisper", "openrouter") or preset not in ("fast", "veryfast", "ultrafast"):
            return {"error": "Проверьте модель распознавания и пресет экспорта."}, 400
        values.update(CLIPSTUDIO_TRANSCRIPTION=transcription, CLIPSTUDIO_ENCODE_PRESET=preset)
        if api_key:
            values["OPENROUTER_API_KEY"] = api_key
        with lock:
            save(values)
            return public(), 200, {"Cache-Control": "no-store"}
