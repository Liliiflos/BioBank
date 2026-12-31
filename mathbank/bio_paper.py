"""Validate and render the interchange file produced by the external cleaner."""

import base64
import binascii
from dataclasses import dataclass
import json
import math
import re

from .asset_security import MAX_SINGLE_IMAGE_BYTES, NormalizedImage, normalize_raster_image
from .bio_taxonomy import normalize_bio_topics, taxonomy
from .bio_sources import validate_source_metadata
from .bio_visual import package_has_visual
from .processing_limits import LIMITS, MIB
from .question_types import PAPER_TYPE_ORDER


MAX_PACKAGE_BYTES = LIMITS.bio_package_bytes
MAX_ASSET_BYTES = MAX_SINGLE_IMAGE_BYTES
ID_PATTERN = re.compile(r"[a-z0-9][a-z0-9_-]{0,95}", re.ASCII)
BASE64_PATTERN = re.compile(r"[A-Za-z0-9+/]+={0,2}", re.ASCII)
MARKDOWN_IMAGE = re.compile(r"!\[[^\]\r\n]*\]\(([^)\r\n]*)\)")
INVALID_UNICODE = re.compile(r"[\x00\ud800-\udfff]")
DIFFICULTIES = {"easy", "medium", "hard", "expert"}


@dataclass
class PaperPackage:
    data: dict
    images: dict[str, NormalizedImage]

    @property
    def paper(self):
        return self.data["paper"]

    @property
    def questions(self):
        return self.data["questions"]

    @property
    def materials(self):
        return {item["id"]: item["markdown"] for item in self.data.get("materials", [])}


def estimate_for_item(question):
    if question.get("difficulty_assessment") is None:
        return None
    from .bio_difficulty import estimate_difficulty

    return estimate_difficulty(question["difficulty_assessment"])


def strict_object(pairs):
    result = {}
    for key, value in pairs:
        if INVALID_UNICODE.search(key):
            raise ValueError("JSON 字段名应使用有效的 Unicode 字符。")
        if key in result:
            raise ValueError(f"JSON 对象内的字段应唯一（{key[:100]}）。")
        result[key] = value
    return result


def invalid_json_constant(value):
    raise ValueError(f"JSON 数字应为有限值（{value}）。")


def object_fields(value, required, optional=()):
    if not isinstance(value, dict):
        raise ValueError("此处应为 JSON 对象。")
    missing = set(required) - value.keys()
    extra = value.keys() - set(required) - set(optional)
    if missing:
        raise ValueError(f"请填写字段 {', '.join(sorted(missing))}。")
    if extra:
        raise ValueError(f"请使用规范字段（发现 {', '.join(sorted(extra))[:120]}）。")


def list_items(value, maximum, *, minimum=0):
    if not isinstance(value, list) or not minimum <= len(value) <= maximum:
        raise ValueError(f"此处应为含 {minimum}–{maximum} 项的数组。")
    return value


def identifier(value):
    if not isinstance(value, str) or not ID_PATTERN.fullmatch(value):
        raise ValueError("ID 应由小写英文字母、数字、短横线或下划线组成，首字符为字母或数字，长度 1–96。")
    return value


def label(value, maximum, *, required=True):
    if (not isinstance(value, str) or len(value) > maximum or (required and not value.strip())
            or INVALID_UNICODE.search(value) or any(ord(char) < 32 for char in value)):
        raise ValueError(f"此字段应为单行文字，上限为 {maximum} 字符。")


def image_ids(text):
    return {match[1][6:] for match in MARKDOWN_IMAGE.finditer(text) if match[1].startswith("asset:")}


def markdown(text, assets, used_assets, *, required=False):
    if not isinstance(text, str) or len(text) > 200_000 or INVALID_UNICODE.search(text) or (required and not text.strip()):
        raise ValueError("此字段应为 Markdown 文本，上限为 200000 字符。")
    if re.search(r"<\s*(?:img|svg|object|iframe|embed|picture|source)\b|\\includegraphics\b", text, re.I):
        raise ValueError("插图请使用 ![说明](asset:图资源ID)。")
    for match in MARKDOWN_IMAGE.finditer(text):
        path = match[1]
        aid = path[6:] if path.startswith("asset:") else ""
        if aid not in assets:
            raise ValueError(f"请为图片引用填写已附带的 asset ID（{path[:100]}）。")
        used_assets.add(aid)


def validate_question(question, assets, used_assets, materials, *, version):
    required = ("number", "question_type", "stem", "answer", "topics")
    if version == 2:
        required += ("has_visual", "difficulty_assessment")
    object_fields(question, required,
                  ("section", "material_id", "options", "analysis", "score", "difficulty",
                   "has_visual", "difficulty_assessment"))
    label(question["number"], 100)
    label(question.get("section", ""), 200, required=False)
    if "material_id" in question and identifier(question["material_id"]) not in materials:
        raise ValueError("material_id 应指向已附带的共享材料。")
    kind = question["question_type"]
    if kind not in PAPER_TYPE_ORDER:
        raise ValueError("题型应为单选题、多选题、MTF、填空题、解答题或实验题。")
    if kind == "experimental" and "material_id" in question:
        raise ValueError("每项实验计为一道独立试题。请将材料、图表和全部小问写入同一个 stem。")
    markdown(question["stem"], assets, used_assets, required=True)
    markdown(question.get("analysis", ""), assets, used_assets)
    difficulty = question.get("difficulty", "medium")
    if not isinstance(difficulty, str) or difficulty not in DIFFICULTIES:
        raise ValueError("难度应为 easy、medium、hard 或 expert。")
    score = question.get("score")
    if score is not None and (type(score) not in (int, float) or not 0 <= score <= 1000 or not math.isfinite(score)):
        raise ValueError("分值应为 0–1000 之间的数值或 null。")
    answer = question["answer"]
    options = question.get("options", [])
    if kind in {"single_choice", "multi_choice", "mtf"}:
        for index, option in enumerate(list_items(options, 26, minimum=2)):
            object_fields(option, ("id", "text"))
            if option["id"] != chr(ord("A") + index):
                raise ValueError("选项 ID 应从 A 开始按字母顺序连续排列。")
            markdown(option["text"], assets, used_assets, required=True)
        ids = {item["id"] for item in options}
        if answer is not None:
            if kind == "mtf":
                if not isinstance(answer, dict) or set(answer) != ids or any(type(v) is not bool for v in answer.values()):
                    raise ValueError("MTF 答案应逐项记录 true 或 false，每个陈述对应一个判定。")
            else:
                minimum = 1 if kind == "single_choice" else 2
                list_items(answer, 1 if kind == "single_choice" else len(ids), minimum=minimum)
                if any(not isinstance(item, str) or item not in ids for item in answer) or len(set(answer)) != len(answer):
                    raise ValueError("选择题答案数组应填写有效且唯一的选项 ID。")
    else:
        list_items(options, 0)
        if answer is not None:
            markdown(answer, assets, used_assets, required=True)
    if "has_visual" in question and (type(question["has_visual"]) is not bool or question["has_visual"] != package_has_visual(
            question, materials.get(question.get("material_id"), ""))):
        raise ValueError("has_visual 应与题干、选项及共享材料中的图表一致。")
    estimate = estimate_for_item(question)
    if estimate is None:
        raise ValueError("请在清洗时为本题填写四维难度等级和判定依据。")
    if estimate and "difficulty" in question and difficulty != estimate["level"]:
        raise ValueError("difficulty 应采用难度评估得到的等级。")
    normalize_bio_topics(question["topics"])


def read_paper_package(raw, *, validate=True, decode_images=True):
    """Read a paper, optionally deferring raster work until after an archive lookup.

    A deferred result retains its encoded assets. Call decode_package_images
    before importing new content or restoring missing questions.
    """
    try:
        data = json.loads(raw.decode("utf-8-sig"), object_pairs_hook=strict_object,
                          parse_constant=invalid_json_constant)
    except (UnicodeError, json.JSONDecodeError, RecursionError) as exc:
        raise ValueError("请选择插件生成的 UTF-8 JSON 文件。") from exc

    if validate:
        object_fields(data, ("schema", "version", "paper", "questions", "taxonomy_version"), ("materials", "assets"))
        if data["schema"] != "biobank.paper" or type(data["version"]) is not int or data["version"] not in (1, 2):
            raise ValueError("导入文件应使用 biobank.paper v1 或 v2 格式。")
    assets = data.get("assets", {})
    if not isinstance(assets, dict):
        raise ValueError("assets 应为以图资源 ID 为键的对象。")
    paper = data["paper"]
    materials = {}
    used_assets = set()
    if validate:
        object_fields(paper, ("id", "title", "source", "year"), ("instructions", "source_category", "institution"))
        identifier(paper["id"])
        label(paper["title"], 200)
        label(paper["source"], 200)
        paper.update(validate_source_metadata(paper))
        if paper["year"] is not None and (type(paper["year"]) is not int or not 1 <= paper["year"] <= 9999):
            raise ValueError("年份应为 1–9999 的整数或 null。")
        if type(data["taxonomy_version"]) is int and data["taxonomy_version"] in (4, 5):
            from .bio_catalog_upgrade import upgrade_package
            upgrade_package(data)
        catalog_version = taxonomy()["version"]
        if type(data["taxonomy_version"]) is not int or data["taxonomy_version"] != catalog_version:
            raise ValueError(f"请使用考查范围修订版知识点目录（版本 {catalog_version}）为试卷标注后再导入。")
        markdown(paper.get("instructions", ""), assets, used_assets)
        for item in list_items(data.get("materials", []), 2000):
            object_fields(item, ("id", "markdown"), ("title",))
            mid = identifier(item["id"])
            if mid in materials:
                raise ValueError(f"共享材料 ID {mid} 应在整卷中出现一次。")
            markdown(item["markdown"], assets, used_assets, required=True)
            if "title" in item:
                label(item["title"], 200)
            materials[mid] = item["markdown"]
        seen = set()
        used_materials = set()
        for index, question in enumerate(list_items(data["questions"], 2000, minimum=1), 1):
            try:
                validate_question(question, assets, used_assets, materials, version=data["version"])
                position = (question.get("section", "").strip(), question["number"].strip())
                if position in seen:
                    raise ValueError("同一分节内的原题号应唯一。")
                seen.add(position)
                if "material_id" in question:
                    used_materials.add(question["material_id"])
            except ValueError as exc:
                raise ValueError(f"文件中的第 {index} 题 · {exc}") from exc
        if used_materials != materials.keys():
            raise ValueError("请用题目的 material_id 关联每项共享材料。")
        if used_assets != assets.keys():
            raise ValueError("请在正文、材料或答案中引用每项图资源。")

    package = PaperPackage(data, {})
    if not decode_images:
        for aid, encoded in assets.items():
            _check_encoded_asset(aid, encoded)
            # A cache lookup bypasses b64decode(validate=True). Check syntax and
            # the exact byte count here without allocating a decoded copy.
            padding = 2 if encoded.endswith("==") else int(encoded.endswith("="))
            if (len(encoded) % 4 or len(encoded) // 4 * 3 - padding > MAX_ASSET_BYTES
                    or not BASE64_PATTERN.fullmatch(encoded)):
                raise ValueError(f"图资源 {aid} 应为 {MAX_ASSET_BYTES // MIB} MiB 以内的 Base64 图片。")
        return package
    return decode_package_images(package)


def _check_encoded_asset(aid, encoded):
    identifier(aid)
    if (not isinstance(encoded, str) or not encoded or not encoded.isascii()
            or len(encoded) > 4 * ((MAX_ASSET_BYTES + 2) // 3)):
        raise ValueError(f"图资源 {aid} 应为 {MAX_ASSET_BYTES // MIB} MiB 以内的 Base64 图片。")


def decode_package_images(package: PaperPackage) -> PaperPackage:
    """Decode and sanitize all assets, retaining the parsed JSON on success."""
    assets = package.data.get("assets", {})
    images = {}
    # Reuse identical attachments within this package, counting every reference
    # against the output budget because each ID can become a separate file.
    normalized = {}
    normalized_total = 0
    for aid, encoded in assets.items():
        _check_encoded_asset(aid, encoded)
        try:
            if encoded not in normalized:
                image = base64.b64decode(encoded, validate=True)
                if len(image) > MAX_ASSET_BYTES:
                    raise ValueError(f"单张图片上限为 {MAX_ASSET_BYTES // MIB} MiB。")
                normalized[encoded] = normalize_raster_image(image, optimize_output=False)
                del image
            images[aid] = normalized[encoded]
            normalized_total += len(images[aid].data)
            if normalized_total > MAX_PACKAGE_BYTES:
                raise ValueError(f"图片解码后的合计大小上限为 {MAX_PACKAGE_BYTES // MIB} MiB。")
        except (binascii.Error, ValueError) as exc:
            raise ValueError(f"图资源 {aid} · {exc}") from exc
    return PaperPackage(package.data, images)


def replace_images(text, paths):
    def replace(match):
        target = match[1]
        if not target.startswith("asset:"):
            return match[0]
        return match[0][:match.start(1) - match.start()] + paths[target[6:]] + ")"
    return MARKDOWN_IMAGE.sub(replace, text)


def question_parts(question, *, material="", standalone=False):
    stem = "\n\n".join(filter(None, (material, question["stem"])))
    options = question.get("options", [])
    kind = question["question_type"]
    if options:
        if standalone:
            choices = "\n\n".join(f"{item['id']}． {item['text']}" for item in options)
        elif kind == "mtf":
            choices = "\n\n".join(f"**{item['id']}．** {item['text']}" for item in options)
        else:
            choices = "\\begin{choices}\n" + "\n".join(f"\\item {item['text']}" for item in options) + "\n\\end{choices}"
        stem += "\n\n" + choices
    answer = question.get("answer")
    if isinstance(answer, list):
        answer = "、".join(answer)
    elif isinstance(answer, dict):
        answer = "".join("T" if answer[item["id"]] else "F" for item in options)
    analysis = question.get("analysis", "")
    return stem, "\n\n".join(part for part in (answer or "", analysis) if part)
