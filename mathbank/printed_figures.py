"""Apply reviewed bitmap labels on transient paper copies only."""
from __future__ import annotations

from functools import lru_cache
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import re


@lru_cache(maxsize=1)
def registry():
    path = Path(__file__).resolve().parents[1] / "static/js/printed-figures.js"
    if not path.is_file():
        return {}
    return json.loads(path.read_text("utf8").split(" = ", 1)[1].strip().rstrip(";"))


@lru_cache(maxsize=1)
def _names():
    return {record[0]: name for name, record in registry().items()}


def archived_name(data, fallback):
    return _names().get(sha256(data).hexdigest(), fallback)


def replacements(name, values):
    record = registry().get(name)
    if not record or len(record[1]) != len(values):
        return []
    if any(not re.fullmatch(r"[1-9][0-9]{0,5}", v) for v in values):
        return []
    return [(box, new) for (old, *box), new in zip(record[1], values) if old != new]


def render(path, labels):
    """Only the reviewed digit boxes of an exact digest match can change."""
    path = Path(path)
    values = labels.get(path.name)
    if not values:
        return None
    changes = replacements(path.name, values)
    if not changes:
        return None
    data = path.read_bytes()
    if sha256(data).hexdigest() != registry()[path.name][0]:
        return None
    from PIL import Image, ImageDraw, ImageFont
    with Image.open(BytesIO(data)) as src:
        image = src.convert("RGBA")
    try:
        font = ImageFont.truetype("times.ttf", 144)
    except OSError:
        font = ImageFont.load_default(size=144)
    for (x, y, r, b), new in changes:
        # Trim to the numeral's ink. Expand horizontally only within blank
        # paper so a wider serial still leaves panel suffixes and axes intact.
        w, h = r-x, b-y
        extra = max(1, int((h * .62 * len(new) - w) / 2))
        left, right = x, r
        # The ink of a bold “1” can occupy most of a tight box. Estimate
        # the paper colour from its light pixels, including the outer rim.
        patch = image.crop((max(0, x-1), max(0, y-1), min(image.width, r+1), min(image.height, b+1)))
        light_pixels = sorted(patch.getdata(), key=lambda v: sum(v[:3]))
        background = light_pixels[int(.89*len(light_pixels))]
        threshold = min(228, max(120, min(background[:3])-14))
        for _ in range(extra):
            if left > 0 and image.crop((left-1, y, left, b)).convert("L").getextrema()[0] >= threshold:
                left -= 1
            if right < image.width and image.crop((right, y, right+1, b)).convert("L").getextrema()[0] >= threshold:
                right += 1
        mask = Image.new("L", (1024, 240))
        ImageDraw.Draw(mask).text((8, 4), new, font=font, fill=255)
        glyph = mask.crop(mask.getbbox())
        width = min(right-left, max(1, round(glyph.width*h/glyph.height)))
        height = min(h, max(round(.70*h), round(width * glyph.height / glyph.width)))
        dx = max(left, min((x+r-width)//2, right-width))
        ink = glyph.resize((width, height), Image.Resampling.LANCZOS)
        image.paste(background, (x, y, r, b))
        top = y + (h-height)//2
        image.paste("black", (dx, top, dx+width, top+height), ink)
    result = BytesIO()
    image.save(result, format="PNG", compress_level=3)
    return result.getvalue()


def word_source(path, labels):
    data = render(path, labels)
    return BytesIO(data) if data else str(path)


def tex_comments(grouped):
    labels = {}
    for section in grouped.values():
        for row in section:
            labels.update(row.item["question"].get("_printed_labels", {}))
    return ["% BioBank-fig " + name + " " + ",".join(values) for name, values in labels.items()]


def tex_labels(*documents):
    return {name: values.split(",") for text in documents
            for name, values in re.findall(r"^% BioBank-fig ([\w.-]+) ([0-9,]+)$", text or "", re.M)
            if name in registry()}
