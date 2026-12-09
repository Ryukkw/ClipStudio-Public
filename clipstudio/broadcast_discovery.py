"""Find public live playlists and supported embedded players on a page."""

from concurrent.futures import ThreadPoolExecutor
from html import unescape
from html.parser import HTMLParser
import re
from urllib.parse import urldefrag, urljoin

import requests

from live import live_kind, stream_input
from sources import parse, public_address

MAX_CANDIDATES = 12
PLAYLIST_URL = re.compile(r"""["']?((?:https?://|//|/|\./|\.\./)[^\s"'<>]+?\.(?:m3u8|mpd)(?:\?[^\s"'<>]*)?)(?=["'<>\s]|$)""", re.I)
RELATIVE_PLAYLIST = re.compile(r"""["']([\w.-]+(?:/[\w.-]+)*\.(?:m3u8|mpd)(?:\?[^\s"'<>]*)?)["']""", re.I)


def public_text(url, limit):
    for _ in range(4):
        public_address(parse(url))
        with requests.get(url, allow_redirects=False, stream=True, timeout=(3, 6)) as response:
            if response.is_redirect:
                url = urljoin(url, response.headers["Location"])
                continue
            response.raise_for_status()
            chunks = bytearray()
            for chunk in response.iter_content(8192):
                chunks.extend(chunk[:limit - len(chunks)])
                if len(chunks) >= limit:
                    break
            return url, chunks.decode("utf-8-sig", errors="replace")
    raise ValueError("Слишком много перенаправлений.")


class Players(HTMLParser):
    def __init__(self):
        super().__init__()
        self.urls = []
        self.embeds = []

    def handle_starttag(self, tag, attrs):
        if tag in {"iframe", "video", "source", "embed"}:
            urls = [value for name, value in attrs if name in {"src", "data-src"} and value]
            self.urls.extend(urls)
            if tag in {"iframe", "embed"}:
                self.embeds.extend(urls)


def is_live_manifest(url, kind, check_variant=True):
    address, manifest = public_text(url, 512 * 1024)
    if kind == "dash":
        return bool(re.search(r"""<MPD\b[^>]*\btype\s*=\s*["']dynamic["']""", manifest, re.I))
    if not manifest.lstrip().startswith("#EXTM3U") or "#EXT-X-ENDLIST" in manifest:
        return False
    if "#EXT-X-TARGETDURATION:" in manifest:
        return "#EXT-X-PLAYLIST-TYPE:VOD" not in manifest
    if not check_variant or "#EXT-X-STREAM-INF:" not in manifest:
        return False
    variants = [line.strip() for line in manifest.splitlines() if line.strip() and not line.startswith("#")]
    for variant in variants[:2]:
        try:
            if is_live_manifest(urljoin(address, variant), kind, False):
                return True
        except (ValueError, requests.RequestException, OSError):
            continue
    return False


def page_streams(url):
    address, page = public_text(url, 2 * 1024 * 1024)
    players = Players()
    players.feed(page)
    normalized = unescape(page).replace(r"\/", "/").replace(r"\u0026", "&")
    links = players.urls + [match[1] for pattern in (PLAYLIST_URL, RELATIVE_PLAYLIST)
                            for match in pattern.finditer(normalized)]
    return address, [urljoin(address, link) for link in links], [urljoin(address, link) for link in players.embeds]


def inspect_candidate(candidate):
    url, kind = candidate
    try:
        if kind in {"hls", "dash"}:
            if is_live_manifest(url, kind):
                return {"url": url, "title": "", "format": kind.upper()}
        else:
            _, title = stream_input(url)
            return {"url": url, "title": title, "format": "Эфир"}
    except (ValueError, requests.RequestException, OSError):
        pass
    return None


def discover_streams(url):
    public_address(parse(url))
    candidates = {}

    def add(candidate):
        candidate = urldefrag(candidate)[0]
        if len(candidates) >= MAX_CANDIDATES or len(candidate) > 4096:
            return
        try:
            candidates[candidate] = live_kind(parse(candidate))
        except ValueError:
            pass

    add(url)
    if candidates.get(url) == "1tv:live":
        result = inspect_candidate((url, "1tv:live"))
        return [result] if result else []
    if candidates.get(url) not in {"hls", "dash"}:
        try:
            page_url, links, embeds = page_streams(url)
        except (ValueError, requests.RequestException, OSError):
            if not candidates:
                raise ValueError("Не удалось открыть страницу по ссылке.") from None
        else:
            add(page_url)
            for candidate in links:
                add(candidate)
            for embed in list(dict.fromkeys(embeds))[:4]:
                if len(candidates) >= MAX_CANDIDATES or embed in candidates or embed == page_url:
                    continue
                try:
                    embedded_url, embedded_links, _ = page_streams(embed)
                except (ValueError, requests.RequestException, OSError):
                    continue
                add(embedded_url)
                for candidate in embedded_links:
                    add(candidate)

    if not candidates:
        return []
    with ThreadPoolExecutor(max_workers=min(4, len(candidates))) as workers:
        results = [item for item in workers.map(inspect_candidate, candidates.items()) if item]
    for index, item in enumerate(results, 1):
        if not item["title"]:
            item["title"] = f"Поток {index}"
    return results
