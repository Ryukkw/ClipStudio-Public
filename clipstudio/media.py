"""Transcribe, cut and subtitle local video files."""

from functools import lru_cache
from math import ceil
import os
from pathlib import Path
import re
from shutil import copyfile
import subprocess
import textwrap
from time import time_ns

import av
from imageio_ffmpeg import get_ffmpeg_exe

INPUT_FORMATS = "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpeg,mpegts,flv"
OUTPUT_SIZES = {"vertical": (720, 1280), "tall": (720, 1520), "square": (720, 720),
                "landscape": (1280, 720)}
SUBTITLE_FONT = Path(__file__).resolve().parent / "web" / "local-fonts" / "vk-sans-display-bold.ttf"


def subtitle_font_name():
    return "VK Sans Display" if SUBTITLE_FONT.is_file() else "Arial"


def ffmpeg(folder, *args):
    limit = os.getenv("CLIPSTUDIO_FFMPEG_THREADS")
    if limit:
        args = ("-filter_threads", limit, "-filter_complex_threads", limit,
                *args[:-1], "-threads", limit, args[-1])
    result = subprocess.run(
        [get_ffmpeg_exe(), "-hide_banner", "-nostdin", "-y", "-v", "error", *args],
        cwd=folder, capture_output=True, timeout=7200,
    )
    if result.returncode:
        raise ValueError("FFmpeg: " + result.stderr.decode("utf-8", "replace").strip()[-700:])


@lru_cache(maxsize=1)
def recognizer():
    from faster_whisper import WhisperModel

    return WhisperModel(os.getenv("CLIPSTUDIO_WHISPER_MODEL", "small"),
                        device="cpu", compute_type="int8")


def video_stream(source):
    try:
        with av.open(str(source), options={"format_whitelist": INPUT_FORMATS}) as container:
            video = next((s for s in container.streams.video
                          if not (s.disposition & type(s.disposition).attached_pic)), None)
            if video is None or not container.streams.audio:
                raise ValueError("Нужно видео со звуковой дорожкой.")
            duration = (float(video.duration * video.time_base) if video.duration
                        else (container.duration or 0) / av.time_base)
            video_map = f"0:{video.index}"
    except av.error.FFmpegError as exc:
        raise ValueError("Не удалось открыть видеофайл.") from exc
    if duration <= 0:
        raise ValueError("Не удалось определить длительность видео.")
    return duration, video_map


def transcribe(folder, source, update, *, recover_gaps=False, start_at=0):
    import numpy as np

    duration, video_map = video_stream(folder / source)
    duration -= start_at
    audio = folder / "audio.pcm"
    parts, words = [], []
    try:
        ffmpeg(folder, "-format_whitelist", INPUT_FORMATS, "-ss", str(start_at), "-i", source,
               "-map", "0:a:0", "-af", "aresample=async=1:first_pts=0",
               "-ac", "1", "-ar", "16000", "-f", "s16le", audio.name)
        samples = np.fromfile(audio, dtype="<i2").astype(np.float32)
        if not samples.size:
            return parts, words, duration, video_map
        samples /= 32768
        model = recognizer()
        segments, info = model.transcribe(samples, vad_filter=True, word_timestamps=True)

        def collect(segment, offset=0, limit=duration):
            phrase = []
            timed = []
            for word in segment.words or []:
                start, end = max(offset, offset + word.start), min(limit, offset + word.end)
                if end > start and word.word.strip():
                    timed.append((start, end, word.word.strip()))
            for token in merge_hyphenated_words(timed):
                if recover_gaps and phrase and token[0] - phrase[-1][1] >= 12:
                    add_part(parts, phrase)
                    phrase.clear()
                words.append(token)
                phrase.append(token)
                if len(phrase) >= 24 or (len(phrase) >= 5 and re.search(r'[.!?…]["»)]?$', token[2])):
                    add_part(parts, phrase)
                    phrase.clear()
            if phrase:
                add_part(parts, phrase)

        reported = -10
        for segment in segments:
            collect(segment)
            if segment.end >= reported + 10:
                update(f"Распознано {min(99, int(segment.end / duration * 100))}% видео")
                reported = segment.end

        if recover_gaps:
            # A long gap can contain speech over music that the first pass skipped.
            starts = [0, *(part["end"] for part in parts)]
            stops = [*(part["start"] for part in parts), min(duration, len(samples) / 16000)]
            for start, stop in zip(starts, stops):
                if stop - start < 12:
                    continue
                for index in range(ceil(start * 16000), int(stop * 16000), 24 * 16000):
                    end = min(index + 24 * 16000, int(stop * 16000))
                    excerpt = samples[index:end + 5 * 16000]
                    if not excerpt.size or np.sqrt(np.mean(excerpt ** 2)) < 0.005:
                        continue
                    offset = index / 16000
                    retry, _ = model.transcribe(excerpt, language=info.language, vad_filter=False,
                                                word_timestamps=True, condition_on_previous_text=False)
                    for segment in retry:
                        collect(segment, offset, end / 16000)
            words.sort(key=lambda word: word[0])
            parts.sort(key=lambda part: part["start"])
            for index, part in enumerate(parts):
                part["id"] = index
    finally:
        audio.unlink(missing_ok=True)
    return parts, words, duration, video_map


HYPHENATED_WORD = re.compile(
    r"""^([«“"(']*(?:кто|что|кого|чего|кому|чему|кем|чем|ком|где|куда|откуда|когда|как|зачем|почему|сколько|"""
    r"""как(?:ой|ая|ое|ие|ого|ому|им|ую|ом|их|ими)|чей|чья|чьё|чьи|чьего))"""
    r"""\s*[-‐‑]\s*(то|либо|нибудь)([^\w\s-]*)$""", re.IGNORECASE)
TAKI_WORD = re.compile(r"""^([«“"(']*(?:вс[её]|так|опять))\s*[-‐‑]\s*(таки)([^\w\s-]*)$""", re.IGNORECASE)


def merge_hyphenated_words(words):
    result = []
    index = 0
    while index < len(words):
        start, end, text = words[index]
        for count in range(min(3, len(words) - index), 0, -1):
            sequence = words[index:index + count]
            if any(right[0] - left[1] > .45 for left, right in zip(sequence, sequence[1:])):
                continue
            phrase = " ".join(word[2] for word in sequence)
            match = HYPHENATED_WORD.fullmatch(phrase) or TAKI_WORD.fullmatch(phrase)
            if match:
                text = f"{match[1]}-{match[2]}{match[3]}"
                end = max(word[1] for word in sequence)
                break
        result.append((start, end, text))
        index += count
    return result


def join_words(words):
    return re.sub(r"\s+([,.!?;:%…])", r"\1", " ".join(word[2] for word in words))


def audio_start_offset(source):
    with av.open(str(source), options={"format_whitelist": INPUT_FORMATS}) as container:
        audio = container.streams.audio[0]
        if audio.start_time is None or container.start_time is None:
            return 0.0
        return max(0.0, float(audio.start_time * audio.time_base) - container.start_time / av.time_base)


def add_part(parts, words):
    parts.append({"id": len(parts), "start": round(words[0][0], 3),
                  "end": round(words[-1][1], 3), "text": join_words(words)})


def transcribe_cloud(folder, source, update, key, *, start_at=0):
    from editor import openrouter_http
    import requests

    if not key:
        raise ValueError("Для облачного распознавания нужен API-ключ OpenRouter.")
    duration, video_map = video_stream(folder / source)
    first_audio = audio_start_offset(folder / source)
    audio = folder / "scribe-audio.mp3"
    words = []
    step = 180
    try:
        for elapsed in range(0, ceil(duration - start_at), step):
            offset = start_at + elapsed
            start, stop = max(start_at, offset - 2), min(duration, offset + step + 2)
            base = max(start, first_audio)
            ffmpeg(folder, "-format_whitelist", INPUT_FORMATS, "-ss", str(start), "-i", source,
                   "-map", "0:a:0", "-t", f"{stop-start:.3f}", "-ac", "1", "-ar", "16000",
                   "-c:a", "libmp3lame", "-b:a", "48k", audio.name)
            try:
                with audio.open("rb") as stream:
                    response = openrouter_http.post(
                        "https://openrouter.ai/api/v1/audio/transcriptions",
                        headers={"Authorization": f"Bearer {key}", "X-OpenRouter-Title": "VK Clips Studio"},
                        data={"model": "elevenlabs/scribe-v2", "response_format": "verbose_json",
                              "timestamp_granularities[]": "word"},
                        files={"file": (audio.name, stream, "audio/mpeg")}, timeout=(15, 180),
                    )
                if not response.ok:
                    raise ValueError(f"Распознавание OpenRouter вернуло HTTP {response.status_code}.")
                timed = response.json()["words"]
                if not isinstance(timed, list):
                    raise TypeError()
                for word in timed:
                    lo = max(0, base + float(word["start"]))
                    hi = min(duration, base + float(word["end"]))
                    text = word["word"].strip()
                    if lo < hi and text and offset <= (lo + hi) / 2 < min(duration, offset + step):
                        words.append((lo, hi, text))
            except (TypeError, AttributeError, KeyError, requests.RequestException) as exc:
                raise ValueError("OpenRouter не вернул расшифровку с таймкодами слов.") from exc
            update(f"Распознано {min(99, int(stop / duration * 100))}% видео")
    finally:
        audio.unlink(missing_ok=True)

    words.sort(key=lambda word: word[0])
    words = merge_hyphenated_words(words)
    parts, phrase = [], []
    for word in words:
        if phrase and word[0] - phrase[-1][1] > 1:
            add_part(parts, phrase)
            phrase.clear()
        phrase.append(word)
        if len(phrase) >= 24 or (len(phrase) >= 5 and re.search(r'[.!?…]["»)]?$', word[2])):
            add_part(parts, phrase)
            phrase.clear()
    if phrase:
        add_part(parts, phrase)
    return parts, words, duration, video_map


def timestamp(seconds):
    total = round(seconds * 1000)
    return f"{total // 3600000:02}:{total // 60000 % 60:02}:{total // 1000 % 60:02},{total % 1000:03}"


SUBTITLE_GLUE = set("в во на к ко с со за по о об обо от до из изо у для над под при про "
                    "без перед через между после около вокруг против ради и а но или не ни".split())


def subtitles(words, start, end):
    groups, group = [], []
    selected = [word for word in words if word[0] < end and word[1] > start]
    for word in merge_hyphenated_words(selected):
        if group:
            previous = group[-1][2].rstrip('»”"\')')
            sentence_end = re.search(r"[.!?…]$", previous) and not re.fullmatch(r"(?:[^\W\d_]\.){1,3}", previous)
            pause = word[0] - group[-1][1] > 0.65
            full = word[1] - group[0][0] > 3 or len(join_words([*group, word])) > 57
            if sentence_end or pause or full:
                carry = []
                if full and not sentence_end and not pause:
                    while len(group) > 1 and group[-1][2].casefold() in SUBTITLE_GLUE:
                        carry.append(group.pop())
                groups.append(group)
                group = carry[::-1]
        group.append(word)
    if group:
        groups.append(group)

    entries = []
    for index, cue in enumerate(groups):
        lo = max(start, cue[0][0])
        next_start = groups[index + 1][0][0] if index + 1 < len(groups) else end
        hi = min(end, next_start, max(cue[-1][1] + 0.12, lo + 0.7))
        if hi <= lo:
            continue
        text = join_words(cue).replace("<", "‹").replace(">", "›").replace("{", "(").replace("}", ")")
        tokens = text.split()
        bound = "".join(word + ("\u00a0" if word.casefold() in SUBTITLE_GLUE else " ")
                        for word in tokens).rstrip()
        line = textwrap.fill(bound, width=31, break_long_words=False, break_on_hyphens=False).replace("\u00a0", " ")
        entries.append(f"{len(entries) + 1}\n{timestamp(lo-start)} --> {timestamp(hi-start)}\n{line}\n")
    return "\n".join(entries)


def render(folder, source, video_map, number, clip, words, aspect):
    stem = f"clip-{number:02d}"
    subtitle, output = f"{stem}.srt", f"{stem}.mp4"
    start, end = clip["start"], clip["end"]
    captions = subtitles(words, start, end)
    (folder / subtitle).write_text(captions, encoding="utf-8")
    caption_file = None
    layout = None
    preset = clip.get("preset")
    if preset in ("year-review", "year-review-2026"):
        from clip_edit import parse_cues
        from year_review import prepare

        asset = f"{stem}-year-review"
        caption_file = prepare(folder, clip["title"], parse_cues(captions), asset, preset=preset)
        layout = f"{asset}.png"
    elif captions:
        from clip_edit import parse_srt, relative_words, write_ass

        duration = round((end - start) * 1000)
        caption_file = f"{stem}.ass"
        write_ass(folder / caption_file, {
            "start": 0, "end": duration, "ranges": [[0, duration]],
            "cues": parse_srt(folder / subtitle), "style": "white", "highlight": True,
            "highlight_color": "#ffe700",
        }, relative_words(words, start, end))
    encode(folder, source, video_map, start, end, aspect, output, caption_file, layout=layout, layout_preset=preset)
    return dict(clip, video=output, subtitles=subtitle, created_at_ns=time_ns())


def encode(folder, source, video_map, start, end, aspect, output, subtitle=None, *,
           framing="fit", volume=100, caption_style="white", ranges=None,
           pan_x=0, pan_y=0, zoom=100, camera_points=(), preview=False, layout=None,
           layout_preset="year-review"):
    sizes = OUTPUT_SIZES
    moving_camera = bool(not layout and camera_points and aspect in sizes and framing == "fill")
    if layout:
        from year_review import HEIGHT, VIDEO_BOXES, WIDTH

        x, y, video_width, video_height = VIDEO_BOXES[layout_preset]

        transform = (
            f"scale={video_width}:{video_height}:force_original_aspect_ratio=increase:"
            f"force_divisible_by=2:reset_sar=1,crop={video_width}:{video_height},"
            f"pad={WIDTH}:{HEIGHT}:{x}:{y}[footage];"
            f"movie={layout},format=rgba[graphics];[footage][graphics]overlay=format=auto,format=yuv420p"
        )
    elif aspect in sizes:
        width, height = sizes[aspect]
        if framing == "fill":
            def camera_value(initial, get_value):
                value = initial
                points = [(max(0, time), get_value(x, y, scale))
                          for time, x, y, scale in camera_points]
                changes = []
                for time, target in points:
                    if time == 0:
                        value = target
                    elif target != (changes[-1][1] if changes else value):
                        changes.append((time, target))
                if not changes:
                    return str(value)
                expr = str(changes[-1][1])
                for index in range(len(changes) - 1, -1, -1):
                    time, _ = changes[index]
                    previous = changes[index - 1][1] if index else value
                    expr = f"if(lt(t,{time - .0005:.6f}),{previous},{expr})"
                return expr

            def scaled(size, scale):
                return (size * scale + 199) // 200 * 2

            sw = camera_value(scaled(width, zoom), lambda x, y, z: scaled(width, z))
            sh = camera_value(scaled(height, zoom), lambda x, y, z: scaled(height, z))
            x = camera_value((100 - pan_x) / 200, lambda x, y, z: (100 - x) / 200)
            y = camera_value((100 - pan_y) / 200, lambda x, y, z: (100 - y) / 200)
            transform = (f"scale=w='{sw}':h='{sh}':eval=frame:force_original_aspect_ratio=increase:"
                         f"force_divisible_by=2:reset_sar=1,"
                         f"crop={width}:{height}:x='(iw-ow)*({x})':y='(ih-oh)*({y})',setsar=1")
        else:
            transform = (f"scale={width}:{height}:force_original_aspect_ratio=decrease:"
                         f"force_divisible_by=2:reset_sar=1,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2")
    else:
        transform = "scale=ceil(iw*sar/2)*2:ceil(ih/2)*2,setsar=1"
    color = "&H0000E7FF" if caption_style == "yellow" else "&H00FFFFFF"
    size = 20 if caption_style == "large" else 16
    style = (f"FontName={subtitle_font_name()},FontSize={size},PrimaryColour={color},"
             "Bold=1,Outline=2,Shadow=1,Alignment=2,MarginV=27")
    captions = ""
    if subtitle:
        fonts_option = ""
        if SUBTITLE_FONT.is_file():
            fonts = folder / "subtitle-fonts"
            fonts.mkdir(exist_ok=True)
            copyfile(SUBTITLE_FONT, fonts / SUBTITLE_FONT.name)
            fonts_option = ":fontsdir=subtitle-fonts"
        captions = (f",ass={subtitle}{fonts_option}" if subtitle.endswith(".ass")
                      else f",subtitles={subtitle}{fonts_option}:force_style='{style}'")
    options = ["-t", f"{end-start:.3f}", "-map", video_map, "-map", "0:a:0",
               "-vf", transform + captions, "-af", f"volume={volume / 100}"]
    if ranges:
        count = len(ranges)
        video_labels = "".join(f"[vi{i}]" for i in range(count))
        audio_labels = "".join(f"[ai{i}]" for i in range(count))
        source_video = f"[{video_map}]"
        filters = []
        if moving_camera:
            # Match the preview's frame grid, including the offset after the input seek.
            filters.append(f"{source_video}fps=fps=source_fps:start_time=0,{transform}[camera]")
            source_video = "[camera]"
        filters.extend([f"{source_video}split={count}{video_labels}", f"[0:a:0]asplit={count}{audio_labels}"])
        for index, (lo, hi) in enumerate(ranges):
            filters.extend([
                f"[vi{index}]trim={lo:.3f}:{hi:.3f},setpts=PTS-STARTPTS[v{index}]",
                f"[ai{index}]atrim={lo:.3f}:{hi:.3f},asetpts=PTS-STARTPTS[a{index}]",
            ])
        inputs = "".join(f"[v{i}][a{i}]" for i in range(count))
        final_video = (captions.removeprefix(",") or "null") if moving_camera else transform + captions
        filters.extend([f"{inputs}concat=n={count}:v=1:a=1[v][a]", f"[v]{final_video}[outv]",
                        f"[a]volume={volume / 100}[outa]"])
        options = ["-filter_complex", ";".join(filters), "-map", "[outv]", "-map", "[outa]"]
    if moving_camera:
        options.extend(["-fps_mode", "vfr"])
    ffmpeg(folder, "-format_whitelist", INPUT_FORMATS, "-ss", f"{start:.3f}",
           "-i", source, *options, "-sn", "-dn",
           "-c:v", "libx264", "-preset", "superfast" if preview else os.getenv("CLIPSTUDIO_ENCODE_PRESET", "fast"),
           "-crf", "24" if preview else "20", "-pix_fmt", "yuv420p",
           "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", output)
