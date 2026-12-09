"""Download a public video before normal clip processing."""

from ipaddress import ip_address
import socket
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import unquote, urljoin, urlsplit

from imageio_ffmpeg import get_ffmpeg_exe
import requests
from yt_dlp import YoutubeDL
from yt_dlp.utils import DownloadError

PLATFORMS = {
    "vk.com": "vk.*", "vk.ru": "vk.*", "vkvideo.ru": "vk.*", "vk.video": "vk.*",
    "youtube.com": "youtube.*", "youtu.be": "youtube.*", "rutube.ru": "rutube.*",
}


def parse(url):
    try:
        parsed = urlsplit(url)
        if (parsed.scheme in {"http", "https"} and parsed.hostname and not parsed.username
                and parsed.password is None and parsed.port in {None, 80, 443}
                and "\\" not in url and not any(c.isspace() for c in url)):
            return parsed
    except ValueError:
        pass
    raise ValueError("Укажите публичную ссылку HTTP или HTTPS на видео.")


def classify(url, formats):
    parsed = parse(url)
    for domain, extractor in PLATFORMS.items():
        if parsed.hostname == domain or parsed.hostname.endswith("." + domain):
            return extractor
    if Path(parsed.path).suffix.lower() in formats:
        return "direct"
    raise ValueError("Поддерживаются VK Видео, YouTube, Rutube и прямые ссылки на видеофайлы.")


def public_address(parsed):
    try:
        addresses = socket.getaddrinfo(parsed.hostname, parsed.port or
                                       (443 if parsed.scheme == "https" else 80))
    except OSError as exc:
        raise ValueError("Не удалось найти сервер с видео.") from exc
    if not addresses or any(not ip_address(item[4][0]).is_global for item in addresses):
        raise ValueError("Ссылка должна вести на публичный сервер.")


def direct(url, folder, progress):
    target = folder / "source.media"
    with requests.Session() as client:
        client.trust_env = False
        for _ in range(6):
            parsed = parse(url)
            public_address(parsed)
            with client.get(url, stream=True, allow_redirects=False, timeout=(10, 25)) as response:
                if response.is_redirect:
                    url = urljoin(url, response.headers["Location"])
                    continue
                response.raise_for_status()
                content_type = response.headers.get("Content-Type", "").lower()
                if content_type.startswith("text/"):
                    raise ValueError("По ссылке получена веб-страница. Нужна прямая ссылка на видео.")
                raw_length = response.headers.get("Content-Length", "")
                total = int(raw_length) if raw_length.isdecimal() else 0
                progress(0, total)
                written = 0
                with target.open("wb") as output:
                    for chunk in response.iter_content(256 * 1024):
                        written += len(chunk)
                        progress(written, total)
                        output.write(chunk)
                if not written:
                    raise ValueError("По ссылке получен пустой файл.")
                return target, unquote(Path(parsed.path).name) or "Видео по ссылке"
    raise ValueError("Слишком много перенаправлений при скачивании.")


def download(url, kind, folder, update, *, progress_state=None):
    last = -1

    def progress(written, total):
        nonlocal last
        megabytes = written // 1024**2
        if megabytes != last:
            message = f"Скачиваем видео · {megabytes} МБ"
            if total:
                message += f" из {total / 1024**2:.1f} МБ · {int(written * 100 / total)}%"
            if progress_state is None:
                update(message)
            else:
                progress_state(message, written, total)
            last = megabytes

    with TemporaryDirectory(dir=folder) as temp:
        try:
            if kind == "direct":
                path, title = direct(url, Path(temp), progress)
            else:
                path, title = platform(url, kind, Path(temp), progress)
        except requests.RequestException as exc:
            raise ValueError("Не удалось скачать видео. Проверьте ссылку и публичный доступ.") from exc
        return path.replace(folder / path.name), title


def platform(url, kind, folder, progress):
    public_address(parse(url))
    sizes = {}

    def hook(event):
        sizes[event["filename"]] = event.get("downloaded_bytes") or 0
        progress(sum(sizes.values()), 0)

    def video_only(info, *, incomplete):
        if info.get("_type") in {"playlist", "multi_video"} or info.get("is_live"):
            raise ValueError("Укажите ссылку на отдельное видео с завершённой записью.")

    options = {
        "allowed_extractors": [kind], "noplaylist": True, "playlistend": 1,
        "extract_flat": "in_playlist",
        "match_filter": video_only, "quiet": True, "no_warnings": True,
        "format": "bv[height<=1080]+ba/b[height<=1080]/b",
        "ffmpeg_location": get_ffmpeg_exe(),
        "outtmpl": str(folder / "source.%(ext)s"),
        "socket_timeout": 20, "retries": 2, "fragment_retries": 2,
        "progress_hooks": [hook], "js_runtimes": {"deno": {}, "node": {}},
    }
    try:
        with YoutubeDL(options) as downloader:
            info = downloader.extract_info(url, download=True)
            video_only(info, incomplete=False)
    except DownloadError as exc:
        raise ValueError("Площадка не отдала видео. Проверьте публичный доступ или загрузите файл.") from exc
    files = [path for path in folder.glob("source.*") if path.suffix in
             {".mp4", ".webm", ".mkv", ".mov", ".m4v", ".flv", ".ts"}]
    if len(files) != 1:
        raise ValueError("Не удалось получить видеофайл со звуковой дорожкой.")
    progress(files[0].stat().st_size, 0)
    return files[0], info.get("title") or "Видео по ссылке"
