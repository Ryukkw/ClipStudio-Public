"""Persist a raster cover and optionally process its background with OpenRouter."""

import base64
import binascii
import json
import os
import re


def decode_image(value, *, jpeg_only=False):
    if not isinstance(value, str) or len(value) > 11_000_000:
        raise ValueError("Изображение должно быть меньше 8 МБ.")
    match = re.fullmatch(r"data:image/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)", value)
    if not match or (jpeg_only and match[1] != "jpeg"):
        raise ValueError("Проверьте формат изображения.")
    try:
        image = base64.b64decode(match[2], validate=True)
    except binascii.Error as exc:
        raise ValueError("Повреждённое изображение.") from exc
    signatures = {"jpeg": image.startswith(b"\xff\xd8\xff"), "png": image.startswith(b"\x89PNG\r\n\x1a\n"),
                  "webp": image.startswith(b"RIFF") and image[8:12] == b"WEBP"}
    if not signatures[match[1]] or len(image) > 8 * 1024**2:
        raise ValueError("Проверьте формат и размер изображения.")
    return image


def improve(image, instruction, key, *, title=None, ratio=None):
    import editor
    import requests

    decode_image(image)
    if not key:
        raise ValueError("Для обработки обложки нужен API-ключ OpenRouter.")
    if not isinstance(instruction, str) or len(instruction) > 600:
        raise ValueError("Описание обработки должно содержать до 600 символов.")
    prompt = ("Обработай этот кадр как фон обложки видео. Сохрани узнаваемость людей и содержание кадра. "
              "Не добавляй надписей, логотипов и водяных знаков. " + (instruction.strip() or
              "Улучшай свет, контраст и читаемость основного объекта."))
    if title is not None:
        if ratio not in ("9:16", "9:19", "16:9", "1:1"):
            raise ValueError("Проверьте пропорции обложки.")
        headline = cover_headline(title, key)
        prompt = (
            f"Создай готовую обложку для короткого видео в пропорциях {ratio}. "
            "Используй исходный кадр как фотореференс. Сохрани реальные лица и смысл сцены. "
            "Не добавляй людей, предметы или события, которых нет в исходном кадре. "
            "Полностью удали исходные логотипы и названия каналов, водяные знаки, плашки, "
            "бегущие строки, субтитры, титры и посторонние надписи. Восстанови фон на их месте. "
            "Перестрой композицию вокруг главного героя, упрости фон и сделай ясный визуальный акцент. "
            "Встрой заголовок крупной контрастной типографикой в свободную область, не перекрывай лица. "
            "Оставь поля безопасности вокруг букв и проверь читаемость в миниатюре. "
            f"Единственный текст на готовой обложке: {json.dumps(headline, ensure_ascii=False)}. "
            "Передай этот текст дословно, с правильными буквами, без кавычек и дополнительных слов. "
            f"Дополнительные пожелания к стилю: {instruction.strip() or 'нет'}."
        )
        return {"image": render_cover(image, prompt, ratio, key)}
    try:
        response = editor.openrouter_http.post(
            "https://openrouter.ai/api/v1/chat/completions",
            headers={"Authorization": f"Bearer {key}", "X-OpenRouter-Title": "VK Clips Studio"},
            json={"model": os.getenv("CLIPSTUDIO_COVER_MODEL", "google/gemini-2.5-flash-image"),
                  "modalities": ["image", "text"], "messages": [
                      {"role": "user", "content": [{"type": "text", "text": prompt},
                       {"type": "image_url", "image_url": {"url": image}}]}]},
            timeout=(15, 150),
        )
        if not response.ok:
            raise ValueError(f"OpenRouter вернул ошибку HTTP {response.status_code}.")
        message = response.json()["choices"][0]["message"]
        result = message["images"][0]["image_url"]["url"]
        decode_image(result)
        return result
    except (requests.RequestException, KeyError, IndexError, TypeError) as exc:
        raise ValueError("Модель не вернула изображение. Повторите попытку или выберите другой кадр.") from exc


def render_cover(image, prompt, ratio, key):
    import editor
    import requests

    sizes = {"9:16": "720x1280", "9:19": "720x1520", "16:9": "1280x720", "1:1": "1024x1024"}
    try:
        response = editor.openrouter_http.post(
            "https://openrouter.ai/api/v1/images",
            headers={"Authorization": f"Bearer {key}", "X-OpenRouter-Title": "VK Clips Studio"},
            json={"model": "openai/gpt-image-2.6-sunburst", "prompt": prompt,
                  "size": sizes[ratio], "quality": "high", "output_format": "jpeg",
                  "input_references": [{"type": "image_url", "image_url": {"url": image}}]},
            timeout=(15, 180),
        )
        if not response.ok:
            raise ValueError(f"GPT Image вернул ошибку HTTP {response.status_code}.")
        item = response.json()["data"][0]
        result = f"data:{item.get('media_type') or 'image/jpeg'};base64,{item['b64_json']}"
        decode_image(result)
        return result
    except (requests.RequestException, KeyError, IndexError, TypeError) as exc:
        raise ValueError("GPT Image не вернул обложку. Повторите попытку.") from exc


def cover_headline(title, key):
    import editor
    import requests

    try:
        response = editor.openrouter_http.post(
            "https://openrouter.ai/api/v1/chat/completions",
            headers={"Authorization": f"Bearer {key}", "X-OpenRouter-Title": "VK Clips Studio"},
            json={"model": "openai/gpt-6.2-sol",
                  "messages": [
                      {"role": "system", "content": "Напиши конкретный заголовок обложки в 2–6 слов на языке "
                       "названия клипа. Передай главную мысль без домыслов, кликбейта и брендинга источника. "
                       "Верни только заголовок одной строкой."},
                      {"role": "user", "content": title},
                  ], "max_tokens": 512},
            timeout=(10, 35),
        )
        if not response.ok:
            raise ValueError(f"GPT‑6.2 вернул ошибку HTTP {response.status_code}.")
        text = response.json()["choices"][0]["message"]["content"]
        if isinstance(text, str):
            headline = " ".join(text.split()).strip('“”"«»')
            if 2 <= len(headline.split()) <= 6 and len(headline) <= 65:
                return headline
    except (requests.RequestException, KeyError, IndexError, TypeError) as exc:
        raise ValueError("GPT‑6.2 не вернул заголовок. Повторите попытку.") from exc
    raise ValueError("GPT‑6.2 не смог подобрать короткий заголовок. Повторите попытку.")
