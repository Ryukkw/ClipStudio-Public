"""Vertical graphics for the «Итоги года» broadcast preset."""

from functools import lru_cache
from pathlib import Path
from shutil import copyfile

from PIL import Image, ImageDraw, ImageFont

PRESET = "year-review"
ASSETS = Path(__file__).parent / "web" / "local-fonts" / PRESET
WIDTH, HEIGHT = 1080, 1920
VIDEO_WIDTH, VIDEO_HEIGHT = 992, 558
VIDEO_X, VIDEO_Y = 44, 680


@lru_cache(maxsize=1)
def background():
    with Image.open(ASSETS / "template.png") as template:
        image = template.convert("RGBA")
    if image.size != (WIDTH, HEIGHT):
        raise ValueError("Для пресета «Итоги года» нужен макет 1080×1920.")
    # Match the blue panel to the reference without tinting the page background.
    panel = (43, 539, 1037, VIDEO_Y)
    patch = image.crop(panel)
    red, green, blue, opacity = patch.split()
    corrected = Image.merge("RGBA", (red.point(lambda v: min(255, v + 4)), green,
                                      blue.point(lambda v: max(0, v - 3)), opacity))
    mask = Image.new("L", (panel[2] - panel[0], VIDEO_Y - panel[1] + 50))
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, mask.width - 1, mask.height - 1), radius=50, fill=255)
    image.paste(corrected, panel[:2], mask.crop((0, 0, patch.width, patch.height)))
    # Supersample the video cutout to keep its rounded edges smooth.
    mask = Image.new("L", (VIDEO_WIDTH * 3, VIDEO_HEIGHT * 3), 255)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, mask.width - 1, mask.height - 1), radius=150, fill=0)
    alpha = Image.new("L", image.size, 255)
    alpha.paste(mask.resize((VIDEO_WIDTH, VIDEO_HEIGHT), Image.Resampling.LANCZOS), (VIDEO_X, VIDEO_Y))
    image.putalpha(alpha)
    return image


def wrap_text(text, measure, width):
    lines = []
    line = ""
    for word in text.split():
        trial = f"{line} {word}" if line else word
        if line and measure(trial) > width:
            lines.append(line)
            line = word
        else:
            line = trial
    return lines + [line] if line else lines


def artwork(title):
    image = background().copy()
    draw = ImageDraw.Draw(image)
    bold = next(ASSETS.glob("VKSansDisplay-Bold_*.otf"))
    manual_lines = title.split("\n") if "\n" in title else None
    width = 805 if manual_lines else 745
    for size in range(47, 10 if manual_lines else 24, -2):
        font = ImageFont.truetype(str(bold), size)
        lines = manual_lines or wrap_text(title, font.getlength, width)
        if len(lines) <= 2 and all(font.getlength(line) <= width for line in lines):
            break
    lines = lines[:2]
    if lines:
        step = round(font.size * 1.18)
        top = min(font.getbbox(line, anchor="ls")[1] + index * step for index, line in enumerate(lines))
        bottom = max(font.getbbox(line, anchor="ls")[3] + index * step for index, line in enumerate(lines))
        baseline = (1230 - top - bottom) / 2
        for index, line in enumerate(lines):
            draw.text((116, baseline + index * step), line, font=font, fill="white", anchor="ls")
    return image


def prepare(folder, title, cues, stem, *, fixed_lines=False):
    artwork(title).save(folder / f"{stem}.png")
    if not cues:
        return None

    fonts = folder / "subtitle-fonts"
    fonts.mkdir(exist_ok=True)
    medium = next(ASSETS.glob("VKSansDisplay-Medium_*.otf"))
    copyfile(medium, fonts / medium.name)
    size, line_step, top = 47, 53, 1276
    font = ImageFont.truetype(str(medium), size)

    def timestamp(ms):
        seconds, fraction = divmod(round(ms / 10), 100)
        minutes, seconds = divmod(seconds, 60)
        hours, minutes = divmod(minutes, 60)
        return f"{hours}:{minutes:02d}:{seconds:02d}.{fraction:02d}"

    header = f"""[Script Info]
ScriptType: v4.00+
PlayResX: {WIDTH}
PlayResY: {HEIGHT}
WrapStyle: 2

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Review,VKSansDisplay-Medium,{size},&H00C96B33,&H00C96B33,&H00000000,&H00000000,0,0,0,0,108,100,0,0,1,0,0,8,90,90,{top},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""
    entries = []
    for cue in cues:
        text = cue["text"].replace("\\", "／").replace("{", "(").replace("}", ")")
        if not text.strip():
            continue
        lines = text.splitlines()
        if not fixed_lines and len(lines) == 1:
            lines = wrap_text(text, font.getlength, 588)
        for index, line in enumerate(lines):
            y = top + index * line_step
            position = rf"{{\pos({WIDTH // 2},{y})}}"
            entries.append(f"Dialogue: 0,{timestamp(cue['start'])},{timestamp(cue['end'])},Review,,0,0,0,,"
                           f"{position}{line}")
    (folder / f"{stem}.ass").write_text(header + "\n".join(entries), encoding="utf-8")
    return f"{stem}.ass"
