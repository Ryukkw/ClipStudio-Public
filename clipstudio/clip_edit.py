"""Non-destructive trim and caption editing for an exported clip."""

from io import BytesIO
import json
from bisect import bisect_left
from concurrent.futures import ThreadPoolExecutor
import os
import re
from pathlib import Path
from tempfile import SpooledTemporaryFile
from threading import Lock
from uuid import uuid4
from zipfile import ZipFile

from flask import abort, current_app, redirect, request, send_file, send_from_directory, url_for


def mp4_download_name(title):
    stem = re.sub(r'[<>:"/\\|?*\x00-\x1f\x7f]', " ", title or "")
    stem = " ".join(stem.split()).strip(" .")
    stem = re.sub(r"\.mp4$", "", stem, flags=re.IGNORECASE).rstrip(" .")
    stem = stem.encode("utf-8")[:240].decode("utf-8", errors="ignore").rstrip(" .")
    if re.fullmatch(r"CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9]", stem.split(".", 1)[0], re.IGNORECASE):
        stem = "_" + stem
    return f"{stem or 'Клип'}.mp4"


def parse_srt(path):
    return parse_cues(path.read_text(encoding="utf-8-sig"))


def parse_cues(text):
    def ms(value):
        hours, minutes, seconds, millis = map(int, re.split("[:,]", value))
        return ((hours * 60 + minutes) * 60 + seconds) * 1000 + millis

    cues = []
    for block in re.split(r"\n\s*\n", text.strip()):
        lines = block.splitlines()
        if len(lines) >= 3 and " --> " in lines[1]:
            start, end = lines[1].split(" --> ", 1)
            cues.append({"start": ms(start), "end": ms(end), "text": "\n".join(lines[2:])})
    return cues


def validate_cues(cues, duration):
    if not isinstance(cues, list) or len(cues) > 500:
        raise ValueError("Проверьте список субтитров.")
    result = []
    for cue in cues:
        if not isinstance(cue, dict):
            raise ValueError("Проверьте список субтитров.")
        lo, hi, text = cue.get("start"), cue.get("end"), cue.get("text")
        if (type(lo) is not int or type(hi) is not int or not 0 <= lo < hi <= duration
                or not isinstance(text, str) or len(text) > 1000 or "\0" in text):
            raise ValueError("Проверьте время и текст реплик.")
        text = "\n".join(line.strip() for line in text.splitlines() if line.strip())
        if text:
            updated = {"start": lo, "end": hi, "text": text}
            timing = cue.get("word_ranges")
            if timing is not None:
                if (not isinstance(timing, list) or len(timing) != len(text.split())
                        or any(value is not None and (not isinstance(value, list) or len(value) != 2
                               or not all(type(t) is int for t in value)
                               or not lo <= value[0] < value[1] <= hi) for value in timing)):
                    raise ValueError("Проверьте таймкоды слов.")
                updated["word_ranges"] = timing
            result.append(updated)
    result.sort(key=lambda cue: cue["start"])
    if any(left["end"] > right["start"] for left, right in zip(result, result[1:])):
        raise ValueError("Таймкоды реплик пересекаются.")
    return result


def validate(data, duration, default_preset=None):
    if not isinstance(data, dict):
        raise ValueError("Некорректные настройки экспорта.")
    start, end = data.get("start"), data.get("end")
    if type(start) is not int or type(end) is not int or not 0 <= start < end <= duration:
        raise ValueError("Проверьте начало и конец клипа.")
    if end - start < min(100, duration):
        raise ValueError("Оставьте хотя бы 0,1 секунды видео.")
    result = validate_cues(data.get("cues"), duration)
    removed_cues = validate_cues(data.get("removed_cues", []), duration)
    ranges = data.get("ranges", [[0, duration]])
    if (not isinstance(ranges, list) or not 1 <= len(ranges) <= 30
            or any(not isinstance(pair, list) or len(pair) != 2
                   or any(type(point) is not int for point in pair)
                   or not 0 <= pair[0] < pair[1] <= duration for pair in ranges)
            or any(a[1] > b[0] for a, b in zip(ranges, ranges[1:]))):
        raise ValueError("Проверьте монтажные отрезки.")
    kept = kept_ranges(start, end, ranges)
    if not kept or any(hi - lo < min(100, duration) for lo, hi in kept):
        raise ValueError("Каждый оставленный отрезок должен длиться хотя бы 0,1 секунды.")
    if any(cue["start"] < hi and lo < cue["end"]
           for cue in removed_cues for lo, hi in ranges):
        raise ValueError("Удалённые реплики пересекаются с отрезками монтажа.")
    preset = data.get("preset", default_preset or "standard")
    if preset not in ("standard", "year-review", "year-review-2026"):
        raise ValueError("Выберите шаблон оформления.")
    aspect = data.get("aspect", "source")
    framing, style, volume = data.get("framing", "fit"), data.get("style", "white"), data.get("volume", 100)
    if (aspect not in ("source", "vertical", "tall", "landscape", "square", "original") or framing not in ("fit", "fill")
            or style not in ("white", "yellow", "large") or type(volume) is not int or not 0 <= volume <= 100):
        raise ValueError("Проверьте настройки кадра, субтитров и звука.")
    pan_x, pan_y, zoom = data.get("pan_x", 0), data.get("pan_y", 0), data.get("zoom", 100)
    if (any(type(value) is not int or not -100 <= value <= 100 for value in (pan_x, pan_y))
            or type(zoom) is not int or not 100 <= zoom <= 250):
        raise ValueError("Проверьте позицию и масштаб видео.")
    camera_points = data.get("camera_points", [])
    if (not isinstance(camera_points, list) or len(camera_points) > 60
            or any(not isinstance(point, list) or len(point) != 4
                   or any(type(value) is not int for value in point)
                   or not (0 <= point[0] < duration and -100 <= point[1] <= 100
                           and -100 <= point[2] <= 100 and 100 <= point[3] <= 250)
                   for point in camera_points)
            or any(left[0] >= right[0] for left, right in zip(camera_points, camera_points[1:]))):
        raise ValueError("Проверьте точки кадрирования.")
    highlight, highlight_color = data.get("highlight", False), data.get("highlight_color", "#ffe700")
    if (type(highlight) is not bool or not isinstance(highlight_color, str)
            or not re.fullmatch(r"#[0-9a-fA-F]{6}", highlight_color)):
        raise ValueError("Выберите цвет подсветки слов.")
    return {"start": start, "end": end, "cues": result, "removed_cues": removed_cues,
            "ranges": ranges, "aspect": aspect, "preset": preset,
            "window_coordinates": True,
            "framing": framing, "style": style, "volume": volume, "pan_x": pan_x, "pan_y": pan_y,
            "zoom": zoom, "highlight": highlight, "highlight_color": highlight_color,
            **({"camera_points": camera_points} if camera_points else {})}


def kept_ranges(start, end, ranges):
    result = []
    for lo, hi in ranges:
        lo, hi = max(start, lo), min(end, hi)
        if lo >= hi:
            continue
        if result and result[-1][1] == lo:
            result[-1] = (result[-1][0], hi)
        else:
            result.append((lo, hi))
    return result


def output_cues(edit):
    offset = 0
    for start, end in kept_ranges(edit["start"], edit["end"], edit["ranges"]):
        for cue in edit["cues"]:
            lo, hi = max(start, cue["start"]), min(end, cue["end"])
            if hi <= lo:
                continue
            yield cue, lo, hi, offset - start
        offset += end - start


def write_srt(path, edit):
    from media import timestamp

    entries = []
    for cue, lo, hi, shift in output_cues(edit):
        text = cue["text"].replace("<", "‹").replace(">", "›").replace("{", "(").replace("}", ")")
        entries.append(f"{len(entries)+1}\n{timestamp((shift+lo)/1000)} --> "
                       f"{timestamp((shift+hi)/1000)}\n{text}\n")
    path.write_text("\n".join(entries), encoding="utf-8", newline="\n")
    return bool(entries)


def transcript_words(folder):
    try:
        return json.loads((folder / "transcript.json").read_text(encoding="utf-8"))["words"]
    except FileNotFoundError:
        return []


def relative_words(words, start, end):
    return [[max(0, round((lo-start)*1000)), min(round((end-start)*1000), round((hi-start)*1000))]
            for lo, hi, _ in words if hi > start and lo < end]


def editor_words(folder, window, root):
    cached = root / "window-words.json"
    if cached.exists():
        return json.loads(cached.read_text(encoding="utf-8"))
    return relative_words(transcript_words(folder), *window)


def editor_window(folder, clip):
    from media import video_stream

    source = next(iter(folder.glob("source.*")), None)
    if source is None:
        return clip["start"], clip["end"]
    duration, _ = video_stream(source)
    return max(0, clip["start"] - 10), max(clip["end"], min(duration, clip["end"] + 10))


def original_edit(folder, clip, window):
    from media import subtitles

    origin, stop = window
    start = round((clip["start"] - origin) * 1000)
    end = start + round((clip["end"] - clip["start"]) * 1000)
    cues = parse_srt(folder / clip["subtitles"])
    for cue in cues:
        cue["start"] += start
        cue["end"] += start
    words = transcript_words(folder)
    before = parse_cues(subtitles(words, origin, clip["start"])) if start else []
    after = parse_cues(subtitles(words, clip["end"], stop)) if stop > clip["end"] else []
    for cue in after:
        cue["start"] += end
        cue["end"] += end
    return {"start": start, "end": end, "cues": before + cues + after}


def rebase_edit(edit, original, duration):
    if edit is None or edit.get("window_coordinates"):
        return edit
    start, end = original["start"], original["end"]
    old_duration = end - start
    ranges = edit.get("ranges", [[0, old_duration]])
    edit["ranges"] = [[0 if lo == 0 else lo + start,
                       duration if hi == old_duration else hi + start] for lo, hi in ranges]
    edit["start"] += start
    edit["end"] += start
    for cue in edit["cues"]:
        cue["start"] += start
        cue["end"] += start
        if "word_ranges" in cue:
            cue["word_ranges"] = [[point + start for point in timing] if timing else None
                                  for timing in cue["word_ranges"]]
    before = [cue for cue in original["cues"] if cue["end"] <= start]
    after = [cue for cue in original["cues"] if cue["start"] >= end]
    edit["cues"] = before + edit["cues"] + after
    edit["window_coordinates"] = True
    return edit


def write_ass(path, edit, words, *, frame_size=None):
    from media import subtitle_font_name

    def stamp(ms):
        cs = round(ms / 10)
        return f"{cs//360000}:{cs//6000%60:02}:{cs//100%60:02}.{cs%100:02}"

    rgb = edit["highlight_color"][1:]
    color = rgb[4:6] + rgb[2:4] + rgb[:2]
    base = "0000E7FF" if edit["style"] == "yellow" and not edit["highlight"] else "00FFFFFF"
    width, height = frame_size or (384, 288)
    size = round(width * (.06 if edit["style"] == "large" else .05), 2) if frame_size else (
        20 if edit["style"] == "large" else 16)
    side, bottom = (round(width * .03), round(height * .09)) if frame_size else (10, 27)
    outline = round(width * .003, 2) if frame_size else 2
    lines = [
        "[Script Info]", "ScriptType: v4.00+", f"PlayResX: {width}", f"PlayResY: {height}", f"WrapStyle: {2 if edit.get('fixed_caption_lines') else 0}",
        "[V4+ Styles]",
        ("Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, "
         "BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, "
         "BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding"),
        f"Style: Default,{subtitle_font_name()},{size},&H{base},&H{base},&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,{outline},1,2,{side},{side},{bottom},1",
        "[Events]", "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ]
    starts = [word[0] for word in words]
    for cue, lo, hi, shift in output_cues(edit):
        text = cue["text"].replace("\\", "⧵").replace("{", "(").replace("}", ")")
        tokens = re.split(r"(\s+)", text)
        positions = [i for i, token in enumerate(tokens) if token.strip()]
        first = max(0, bisect_left(starts, cue["start"]) - 1)
        timed = [word for word in words[first:bisect_left(starts, cue["end"])] if word[1] > cue["start"]]
        cursor = lo

        def add(start, end, active=None):
            if stamp(end + shift) == stamp(start + shift):
                return
            fragments = tokens.copy()
            if active is not None:
                index = positions[active]
                fragments[index] = r"{\1c&H" + color + "&}" + fragments[index] + r"{\r}"
            body = "".join(fragments).replace("\n", r"\N")
            lines.append(f"Dialogue: 0,{stamp(start+shift)},{stamp(end+shift)},Default,,0,0,0,,{body}")

        timing = cue.get("word_ranges")
        if timing is None:
            count = len(positions)
            timing = [None] * count
            for index in range(count):
                first = (index * len(timed) + count - 1) // count
                after = ((index + 1) * len(timed) + count - 1) // count
                if first < after:
                    timing[index] = (timed[first][0], timed[after - 1][1])
        intervals = [(pair[0], pair[1], i) for i, pair in enumerate(timing)
                     if pair is not None] if edit["highlight"] else []
        for word_lo, word_hi, token_index in intervals:
            a, b = max(lo, cursor, word_lo), min(hi, word_hi)
            if a >= b:
                continue
            if a > cursor:
                add(cursor, a)
            add(a, b, token_index)
            cursor = b
        if cursor < hi:
            add(cursor, hi)
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def layout_captions(edit, lines):
    if lines is None:
        return edit
    if not isinstance(lines, list) or len(lines) != len(edit["cues"]):
        raise ValueError("Проверьте разметку строк субтитров.")
    captions = []
    for cue, breaks in zip(edit["cues"], lines):
        text = cue["text"]
        words = list(re.finditer(r"\S+", text))
        if (not isinstance(breaks, list) or any(type(index) is not int or not 0 < index < len(words)
                                               for index in breaks)
                or any(a >= b for a, b in zip(breaks, breaks[1:]))):
            raise ValueError("Проверьте разметку строк субтитров.")
        for index in reversed(breaks):
            text = text[:words[index - 1].end()] + "\n" + text[words[index].start():]
        captions.append({**cue, "text": text})
    return {**edit, "cues": captions, "fixed_caption_lines": True}


def register(app, jobs, read_job, worker):
    lock = Lock()
    active = {}
    errors = {}
    preview_worker = ThreadPoolExecutor(max_workers=1, thread_name_prefix="editor-preview")
    background_previews = ThreadPoolExecutor(max_workers=1, thread_name_prefix="editor-preview-warmup")

    def find(job_id, number):
        folder = jobs() / str(job_id)
        try:
            job = read_job(folder)
        except FileNotFoundError:
            abort(404)
        if not 1 <= number <= len(job["clips"]):
            abort(404)
        return folder, job, job["clips"][number - 1], folder / f"edit-{number:02d}"

    def save_draft(root, edit):
        temp = root / "draft.tmp"
        temp.write_text(json.dumps(edit, ensure_ascii=False), encoding="utf-8")
        temp.replace(root / "draft.json")

    def launch(root, stage, task, draft=None, *, inline=False):
        with lock:
            if root in active or (stage == "preview" and (root / "window-preview.mp4").is_file()):
                return False
            if draft is not None:
                save_draft(root, draft)
            active[root] = stage
            errors.pop(root, None)
        logger = app.logger

        def run():
            try:
                task()
            except Exception as exc:
                logger.exception("Clip editing failed")
                with lock:
                    errors[root] = str(exc) if isinstance(exc, ValueError) else "Не удалось обработать клип."
            finally:
                with lock:
                    active.pop(root, None)

        if inline:
            run()
        else:
            executor = preview_worker if stage == "preview" else worker
            executor.submit(run)
        return True

    def encode_original(folder, origin, root, ranges, aspect, output, subtitle=None, **settings):
        from media import OUTPUT_SIZES, encode, video_stream

        source = next(iter(folder.glob("source.*")), None)
        if source is None:
            raise ValueError("Исходный видеофайл отсутствует.")
        _, video_map = video_stream(source)
        points = settings.pop("camera_points", [])
        moving_camera = (points and not settings.get("layout") and aspect in OUTPUT_SIZES
                         and settings.get("framing") == "fill")
        first = 0 if moving_camera else ranges[0][0]
        relative = [((lo-first)/1000, (hi-first)/1000) for lo, hi in ranges]
        relative_points = [(time / 1000, x, y, zoom) for time, x, y, zoom in points] if moving_camera else []
        encode(root, str(source), video_map, origin + first / 1000,
               origin + ranges[-1][1] / 1000, aspect, output, subtitle,
               ranges=relative if moving_camera or len(ranges) > 1 else None,
               camera_points=relative_points, **settings)

    def prepare_preview(folder, clip, root, *, inline=False):
        if (root / "window-preview.mp4").is_file():
            return

        def prepare():
            origin, stop = editor_window(folder, clip)
            duration = round((stop - origin) * 1000)
            root.mkdir(exist_ok=True)
            temp = root / f"preview-{uuid4().hex}.tmp.mp4"
            try:
                encode_original(folder, origin, root, [(0, duration)], "original", temp.name, preview=True)
                temp.replace(root / "window-preview.mp4")
            finally:
                temp.unlink(missing_ok=True)

        launch(root, "preview", prepare, inline=inline)

    def warm_previews(folder, clips):
        def prepare():
            for number, clip in enumerate(clips, 1):
                prepare_preview(folder, clip, folder / f"edit-{number:02d}", inline=True)

        if any(not (folder / f"edit-{number:02d}" / "window-preview.mp4").is_file()
               for number in range(1, len(clips) + 1)):
            background_previews.submit(prepare)

    @app.get("/editor/<uuid:job_id>/<int:number>")
    def editor_page(job_id, number):
        find(job_id, number)
        response = app.send_static_file("editor.html")
        response.cache_control.no_cache = True
        return response

    @app.post("/api/jobs/<uuid:job_id>/clips/<int:number>/edit/title-suggestions")
    def suggest_editor_titles(job_id, number):
        from editor import clip_titles

        if request.headers.get("X-Clip-Studio") != "1":
            abort(403)
        folder, _, clip, _ = find(job_id, number)
        window = editor_window(folder, clip)
        try:
            edit = validate(request.get_json(silent=True), round((window[1] - window[0]) * 1000))
            ranges = kept_ranges(edit["start"], edit["end"], edit["ranges"])
            if sum(hi - lo for lo, hi in ranges) > 600_000:
                raise ValueError("Для генерации названия оставьте до 10 минут видео.")
            if not edit["cues"]:
                edit["cues"] = original_edit(folder, clip, window)["cues"]
            excerpt = "\n".join(dict.fromkeys(cue["text"] for cue, *_ in output_cues(edit)))
            if not excerpt.strip():
                raise ValueError("В текущем монтаже нет текста для генерации названия.")
            key = os.getenv("OPENROUTER_API_KEY", "")
            if not key:
                raise ValueError("Сохраните API-ключ OpenRouter в настройках.")
            return {"titles": clip_titles(excerpt, key)}
        except ValueError as exc:
            return {"error": str(exc)}, 400

    @app.post("/api/jobs/<uuid:job_id>/clips/<int:number>/edit/draft")
    def editor_draft(job_id, number):
        if request.headers.get("X-Clip-Studio") != "1":
            abort(403)
        folder, _, clip, root = find(job_id, number)
        origin, stop = editor_window(folder, clip)
        duration = round((stop - origin) * 1000)
        try:
            edit = validate(request.get_json(silent=True), duration, clip.get("preset"))
        except ValueError as exc:
            return {"error": str(exc)}, 400
        root.mkdir(exist_ok=True)
        with lock:
            save_draft(root, edit)
        return {}

    @app.post("/api/jobs/<uuid:job_id>/clips/<int:number>/edit/words")
    def recognize_words(job_id, number):
        if request.headers.get("X-Clip-Studio") != "1":
            abort(403)
        folder, _, clip, root = find(job_id, number)
        if editor_words(folder, editor_window(folder, clip), root):
            return {}, 200
        if not (root / "window-preview.mp4").exists():
            return {"error": "Сначала дождитесь подготовки предпросмотра."}, 409
        cloud = os.getenv("CLIPSTUDIO_TRANSCRIPTION") == "openrouter"
        key = os.getenv("OPENROUTER_API_KEY", "")
        if cloud and not key:
            return {"error": "Для распознавания настройте ключ OpenRouter."}, 400

        def transcribe_preview():
            from media import transcribe, transcribe_cloud

            if cloud:
                _, words, _, _ = transcribe_cloud(root, "window-preview.mp4", lambda _: None, key)
            else:
                _, words, _, _ = transcribe(root, "window-preview.mp4", lambda _: None)
            if not words:
                raise ValueError("В клипе не удалось распознать речь для подсветки.")
            temp = root / "words.tmp"
            temp.write_text(json.dumps([[round(a * 1000), round(b * 1000)] for a, b, _ in words]),
                            encoding="utf-8")
            with lock:
                temp.replace(root / "window-words.json")

        if not launch(root, "words", transcribe_preview):
            return {"error": "Клип уже обрабатывается. Дождитесь завершения."}, 409
        return {}, 202

    @app.route("/api/jobs/<uuid:job_id>/clips/<int:number>/edit", methods=["GET", "POST"])
    def editor_state(job_id, number):
        folder, job, clip, root = find(job_id, number)
        window = editor_window(folder, clip)
        origin, stop = window
        duration = round((stop - origin) * 1000)
        preview = root / "window-preview.mp4"
        if request.method == "POST":
            if request.headers.get("X-Clip-Studio") != "1":
                abort(403)
            root.mkdir(exist_ok=True)
            data = request.get_json(silent=True)
            if data is None:
                prepare_preview(folder, clip, root)
            else:
                try:
                    edit = validate(data, duration, clip.get("preset"))
                    rendered_edit = layout_captions(edit, data.get("caption_lines"))
                    filmcraft = data.get("filmcraft", False)
                    if type(filmcraft) is not bool:
                        raise ValueError("Проверьте настройку архива FilmCraft.")
                    needs_highlight = edit["highlight"] and edit["preset"] == "standard"
                    timed_words = editor_words(folder, window, root) if needs_highlight else []
                    if needs_highlight and edit["cues"] and not timed_words:
                        return {"error": "Для подсветки сначала получите таймкоды слов."}, 409
                except ValueError as exc:
                    return {"error": str(exc)}, 400

                def export():
                    revision = uuid4().hex
                    output = root / revision
                    output.mkdir()
                    has_subtitles = write_srt(output / "captions.srt", rendered_edit)
                    ranges = kept_ranges(edit["start"], edit["end"], edit["ranges"])
                    aspect = job["aspect"] if edit["aspect"] == "source" else edit["aspect"]
                    settings = {"framing": edit["framing"], "volume": edit["volume"],
                                "caption_style": edit["style"], "pan_x": edit["pan_x"],
                                "pan_y": edit["pan_y"], "zoom": edit["zoom"],
                                "camera_points": edit.get("camera_points", [])}
                    preset_captions = None
                    if edit["preset"] != "standard":
                        from year_review import prepare

                        preset_captions = prepare(output, clip["title"], parse_srt(output / "captions.srt"),
                                                  "year-review",
                                                  fixed_lines=rendered_edit.get("fixed_caption_lines", False),
                                                  preset=edit["preset"])
                        settings.update(layout="year-review.png", layout_preset=edit["preset"])
                    if filmcraft or not has_subtitles:
                        encode_original(folder, origin, output, ranges, aspect, "clean.mp4", **settings)
                    if has_subtitles and preset_captions:
                        encode_original(folder, origin, output, ranges, aspect, "clip.mp4",
                                        preset_captions, **settings)
                    elif has_subtitles:
                        from media import OUTPUT_SIZES
                        frame_size = OUTPUT_SIZES.get(aspect)
                        if frame_size is None:
                            import av

                            source = next(iter(folder.glob("source.*")), None)
                            if source is None:
                                raise ValueError("Исходный видеофайл отсутствует.")
                            with av.open(str(source)) as container:
                                stream = next(s for s in container.streams.video
                                              if not (s.disposition & type(s.disposition).attached_pic))
                                from math import ceil
                                sar = stream.sample_aspect_ratio or 1
                                frame_size = (ceil(stream.width * sar / 2) * 2, ceil(stream.height / 2) * 2)
                        caption_file = "captions.ass"
                        write_ass(output / caption_file, rendered_edit, timed_words, frame_size=frame_size)
                        encode_original(folder, origin, output, ranges, aspect, "clip.mp4",
                                        caption_file, **settings)
                    if filmcraft:
                        with ZipFile(output / "filmcraft.zip", "w") as bundle:
                            bundle.write(output / "clean.mp4", "video.mp4")
                            bundle.write(output / "captions.srt", "captions.srt")
                    temp = root / "latest.tmp"
                    temp.write_text(json.dumps({"revision": revision, "edit": edit,
                                                "video": "clip.mp4" if has_subtitles else "clean.mp4",
                                                "filmcraft": filmcraft, "caption_layout": 1, "camera_timing": 2,
                                                "preset_title": clip["title"] if edit["preset"] != "standard" else None,
                                                "preset_layout": 7 if edit["preset"] != "standard" else None}),
                                    encoding="utf-8")
                    with lock:
                        temp.replace(root / "latest.json")

                if not launch(root, "export", export, draft=edit):
                    return {"error": "Дождитесь окончания обработки."}, 409
            return {}, 202

        with lock:
            latest = (json.loads((root / "latest.json").read_text(encoding="utf-8"))
                      if (root / "latest.json").exists() else None)
            draft = (json.loads((root / "draft.json").read_text(encoding="utf-8"))
                     if (root / "draft.json").exists() else None)
            stage, error = active.get(root), errors.get(root)
        original = original_edit(folder, clip, window)
        draft = rebase_edit(draft, original, duration)
        if latest:
            latest["edit"] = rebase_edit(latest["edit"], original, duration)
        clips = [{"title": item["title"], "number": index}
                 for index, item in enumerate(job["clips"], 1)]
        return ({"title": clip["title"], "duration": duration, "original": original,
                 "source_aspect": job["aspect"], "preset": clip.get("preset"), "clips": clips,
                 "words": editor_words(folder, window, root),
                 "latest": latest, "draft": draft, "preview": preview.exists(), "stage": stage, "error": error},
                200, {"Cache-Control": "no-store"})

    @app.get("/api/jobs/<uuid:job_id>/clips/<int:number>/edit/files/<name>")
    def editor_file(job_id, number, name):
        folder, _, clip, root = find(job_id, number)
        if name == "preview.mp4":
            return send_from_directory(root, "window-preview.mp4", max_age=0)
        if name in ("year-review.png", "year-review-2026.png"):
            from year_review import artwork

            graphic = BytesIO()
            artwork(clip["title"], Path(name).stem).save(graphic, format="PNG")
            graphic.seek(0)
            return send_file(graphic, mimetype="image/png", max_age=0)
        if name == "frames.json":
            import av

            preview = root / "window-preview.mp4"
            if not preview.exists():
                abort(404)
            with av.open(str(preview)) as container:
                video = container.streams.video[0]
                times = sorted({float(packet.pts * video.time_base)
                                for packet in container.demux(video) if packet.pts is not None})
            return {"times": times}
        if name != "storyboard.jpg":
            abort(404)
        from media import ffmpeg

        preview = root / "window-preview.mp4"
        if not preview.exists():
            abort(404)
        target = root / name
        if not target.exists():
            temp = root / f"{uuid4().hex}-{name}"
            try:
                origin, stop = editor_window(folder, clip)
                step = 16 / (stop - origin)
                ffmpeg(root, "-i", preview.name, "-an", "-vf",
                       f"fps={step:.9f}:start_time=0,scale=120:68:force_original_aspect_ratio=increase,"
                       "crop=120:68,tile=16x1", "-frames:v", "1", temp.name)
                temp.replace(target)
            except (OSError, ValueError):
                current_app.logger.exception("Timeline visual could not be generated")
                abort(404)
            finally:
                temp.unlink(missing_ok=True)
        return send_from_directory(root, name)

    @app.get("/api/jobs/<uuid:job_id>/clips/<int:number>/edit/files/<revision>/<name>")
    def editor_export(job_id, number, revision, name):
        folder, _, clip, root = find(job_id, number)
        if name in {"cover.jpg", "clip.zip"}:
            from media import ffmpeg

            if revision == "original":
                output = folder
                video, subtitles = clip["video"], clip["subtitles"]
            elif re.fullmatch(r"[0-9a-f]{32}", revision):
                output = root / revision
                video = "clip.mp4" if (output / "clip.mp4").is_file() else "clean.mp4"
                subtitles = "captions.srt"
            else:
                abort(404)
            if not (output / video).is_file() or not (output / subtitles).is_file():
                abort(404)
            with lock:
                project_file = root / "cover.json"
                project = json.loads(project_file.read_text(encoding="utf-8")) if project_file.exists() else {}
            cover_path = root / project.get("file", "cover.jpg")
            if not cover_path.is_file():
                root.mkdir(exist_ok=True)
                cover_path = root / f"export-cover-{revision}.jpg"
                if not cover_path.is_file():
                    temp = root / f"export-cover-{uuid4().hex}.jpg"
                    try:
                        ffmpeg(output, "-i", video, "-map", "0:v:0", "-frames:v", "1", "-q:v", "3", str(temp))
                        temp.replace(cover_path)
                    finally:
                        temp.unlink(missing_ok=True)
            if name == "cover.jpg":
                return send_file(cover_path, as_attachment=True, download_name="cover.jpg", max_age=0)
            archive = SpooledTemporaryFile(max_size=8 * 1024**2)
            try:
                with ZipFile(archive, "w") as bundle:
                    bundle.write(output / video, "clip.mp4")
                    bundle.write(output / subtitles, "captions.srt")
                    bundle.write(cover_path, "cover.jpg")
                archive.seek(0)
                return send_file(archive, mimetype="application/zip", as_attachment=True,
                                 download_name=(f"clip-{number:02d}.zip" if revision == "original"
                                                else f"clip-{number:02d}-montage-{revision[:8]}.zip"), max_age=0)
            except Exception:
                archive.close()
                raise
        if revision == "original" and name in {"clip.mp4", "captions.srt"}:
            draft_path = root / "draft.json"
            latest_path = root / "latest.json"
            with lock:
                draft = json.loads(draft_path.read_text(encoding="utf-8")) if draft_path.exists() else None
                latest = json.loads(latest_path.read_text(encoding="utf-8")) if latest_path.exists() else None
            if (latest and latest.get("caption_layout") == 1 and latest["edit"] == draft
                    and (not draft.get("camera_points") or latest.get("camera_timing") == 2)
                    and (draft.get("preset", clip.get("preset")) not in ("year-review", "year-review-2026")
                         or (latest.get("preset_layout") == 7 and latest.get("preset_title") == clip["title"]))):
                result = latest["video"] if name == "clip.mp4" else name
                response = redirect(url_for("editor_export", job_id=job_id, number=number,
                                            revision=latest["revision"], name=result))
                response.cache_control.no_store = True
                return response
            if draft is not None:
                return {"error": "Обновите редактор и скачайте текущий монтаж заново."}, 409, {"Cache-Control": "no-store"}
            response = send_from_directory(folder, clip["video" if name == "clip.mp4" else "subtitles"],
                                           as_attachment=True, download_name=mp4_download_name(clip["title"])
                                           if name == "clip.mp4" else name, max_age=0)
            response.cache_control.no_store = True
            return response
        if not re.fullmatch(r"[0-9a-f]{32}", revision) or name not in {
            "clip.mp4", "clean.mp4", "captions.srt", "filmcraft.zip"
        }:
            abort(404)
        suffix = Path(name).suffix
        download_name = (mp4_download_name(clip["title"]) if suffix == ".mp4"
                         else f"clip-{number:02d}-montage-{revision[:8]}.srt" if suffix == ".srt" else name)
        response = send_from_directory(root / revision, name, as_attachment=True, download_name=download_name)
        if suffix == ".mp4":
            response.cache_control.no_store = True
        return response

    @app.route("/api/jobs/<uuid:job_id>/clips/<int:number>/cover", methods=["GET", "POST"])
    def cover(job_id, number):
        from covers import decode_image, improve

        _, _, clip, root = find(job_id, number)
        if request.method == "GET":
            with lock:
                project_file = root / "cover.json"
                project = json.loads(project_file.read_text(encoding="utf-8")) if project_file.exists() else {}
            return send_from_directory(root, project.get("file", "cover.jpg"),
                                       as_attachment=request.args.get("preview") != "1",
                                       download_name="cover.jpg", max_age=0)
        if request.headers.get("X-Clip-Studio") != "1":
            abort(403)
        if request.content_length and request.content_length > 11_500_000:
            return {"error": "Изображение должно быть меньше 8 МБ."}, 413
        payload = request.get_json(silent=True)
        if not isinstance(payload, dict):
            return {"error": "Проверьте данные обложки."}, 400
        try:
            image = payload.get("image")
            action = payload.get("action")
            if action in ("ai", "ai-design"):
                key = payload.get("key")
                key = (key.strip() if isinstance(key, str) else "") or os.getenv("OPENROUTER_API_KEY", "")
                if action == "ai-design":
                    return improve(image, payload.get("instruction", ""), key,
                                   title=clip["title"], ratio=payload.get("ratio"))
                return {"image": improve(image, payload.get("instruction", ""), key)}
            contents = decode_image(image, jpeg_only=True)
            inputs = payload.get("project", {})
            if not isinstance(inputs, dict):
                raise ValueError("Проверьте настройки обложки.")
            background = inputs.get("background")
            if background is not None:
                decode_image(background, jpeg_only=True)
            fields = inputs.get("fields", {})
            if (not isinstance(fields, dict) or len(fields) > 13
                    or any(not isinstance(value, str) or len(value) > 200 for value in fields.values())):
                raise ValueError("Проверьте настройки обложки.")
            root.mkdir(exist_ok=True)
            with lock:
                filename = f"cover-{uuid4().hex}.jpg"
                (root / filename).write_bytes(contents)
                temp = root / "cover.tmp"
                temp.write_text(json.dumps({"file": filename, "background": background, "fields": fields}),
                                encoding="utf-8")
                temp.replace(root / "cover.json")
            return {}
        except ValueError as exc:
            return {"error": str(exc)}, 400

    @app.get("/api/jobs/<uuid:job_id>/clips/<int:number>/cover/project")
    def cover_project(job_id, number):
        _, _, _, root = find(job_id, number)
        try:
            with lock:
                project = json.loads((root / "cover.json").read_text(encoding="utf-8"))
        except FileNotFoundError:
            return {}, 404
        return {"background": project["background"], "fields": project["fields"]}, 200, {"Cache-Control": "no-store"}

    return warm_previews
