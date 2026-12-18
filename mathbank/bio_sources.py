"""Shared source vocabulary for BioBank and the external paper cleaner."""

import re
import unicodedata
from functools import lru_cache


LEAGUE_SOURCE = "联赛题目"
SELF_SOURCE = "自主命题"
SOURCE_PRESETS = (LEAGUE_SOURCE, SELF_SOURCE)
SOURCE_CATEGORIES = ("联赛真题", SELF_SOURCE, "学校考试", "培训机构", "国际竞赛", "其他")
# Only an alias dictionary for historical citations. New papers supply the name.
LEGACY_BRANDS = ("猿辅导", "质心", "万邦", "宇生社", "北斗学友", "金石为开", "汇智起航",
                 "愿程", "学大伟业", "恒博教育")
YEAR = re.compile(r"(?<!\d)((?:19|20|21)\d{2})(?!\d)\s*(?:年度?)?")
SECTION = re.compile(r"\s*第\s*[一二三四五六七八九十百零〇0-9]+\s*部分.*$")
LEAGUE_NAME = re.compile(
    r"^(?:(?:全国)?(?:中学生|高中生|高中)?(?:生物学?|生物学科)?联赛|CHSBO)"
    r"(?:试卷|题目|试题|真题|题)?(?:[AB]卷?)?$", re.I,
)


def source_and_year(source, year=None):
    """A single explicit year takes precedence over a year in a historical source label."""
    text = unicodedata.normalize("NFKC", source or "").strip()
    years = set(YEAR.findall(text))
    if year is None and len(years) == 1:
        year = int(next(iter(years)))
    cleaned = SECTION.sub("", YEAR.sub(" ", text))
    cleaned = re.sub(r"\(\s*\)|\[\s*\]|【\s*】", " ", cleaned)
    cleaned = " ".join(cleaned.split()).strip(" -–—_·、:/")
    compact = re.sub(r"[\s·_()【】\[\]—-]", "", cleaned)
    if LEAGUE_NAME.fullmatch(compact):
        cleaned = LEAGUE_SOURCE
    return cleaned, year


def normalize_citation(source, year, number):
    if year is not None and (type(year) is not int or not 1 <= year <= 9999):
        raise ValueError("年份应为 1 至 9999 的整数。")
    if number is not None:
        if not isinstance(number, str) or len(number) > 100 or any(ord(char) < 32 for char in number):
            raise ValueError("原题号请填写 100 字以内的单行文字。")
        number = number.strip() or None
    name, year = source_and_year(source, year)
    return name or "手工录入", year, number


def normalize_institution(value):
    """Validate a supplied short name without limiting the set of institutions."""
    if (not isinstance(value, str) or len(value) > 100
            or any(unicodedata.category(c) in ("Cc", "Cs", "Zl", "Zp") for c in value)):
        raise ValueError("paper.institution 请填写 1–100 字的单行机构简称。")
    name = " ".join(unicodedata.normalize("NFKC", value).split())
    if not name or len(name) > 100 or name in SOURCE_CATEGORIES:
        raise ValueError("paper.institution 请填写具体的机构简称，例如「愿程」。")
    if re.fullmatch(r"[愿远]程(?:教育|根基计划|生物|竞赛|培训)?", name):
        return "愿程"
    return {"北斗": "北斗学友", "质心教育": "质心", "恒博": "恒博教育"}.get(name, name)


def validate_source_metadata(paper):
    """Accept old files unchanged. Explicit labels have priority over free text."""
    if "source_category" not in paper and "institution" not in paper:
        return {}
    category = paper.get("source_category")
    if category not in SOURCE_CATEGORIES:
        raise ValueError("paper.source_category 请选择" + "、".join(SOURCE_CATEGORIES) + "。")
    if category == "培训机构":
        return dict(source_category=category, institution=normalize_institution(paper.get("institution")))
    if "institution" in paper:
        raise ValueError("paper.institution 对应「培训机构」类别。其余类别请仅填写来源类别。")
    return dict(source_category=category)


@lru_cache(maxsize=4096)
def classify_source(source, source_category=None, institution=None):
    """Return (category, institution) for display and filtering, also on legacy data."""
    if source_category in SOURCE_CATEGORIES:
        return source_category, normalize_institution(institution) if source_category == "培训机构" and institution else ""
    name = re.sub(r"\s+", "", unicodedata.normalize("NFKC", source or ""))
    if name in SOURCE_CATEGORIES:
        return name, ""
    if "北斗" in name:
        return "培训机构", "北斗学友"
    if "愿程" in name or "远程" in name:
        return "培训机构", "愿程"
    if "恒博" in name:
        return "培训机构", "恒博教育"
    for brand in LEGACY_BRANDS:
        if brand in name:
            return "培训机构", brand
    if re.search(r"IBO|USABO|BBO|iGEM|UKBiology|国际竞赛|国际生物|国际中学生生物|美国生物|英国生物|"
                 r"[台臺][湾灣]|香港|澳门|澳門|新加坡|加拿大生物|澳大利亚生物|澳洲生物", name, re.I):
        return "国际竞赛", ""
    if re.search(r"自主命题|原创|自命题|自编", name):
        return SELF_SOURCE, ""
    if re.search(r"培训机构|培训班|辅导机构", name):
        return "培训机构", ""
    if source_and_year(name)[0] == LEAGUE_SOURCE:
        return "联赛真题", ""
    if re.search(r"中学|学校|校内|校本|联盟校|附中|高中|高[一二三0-9届]|初[一二三0-9]|一轮复习|"
                 r"学堂班|月考|期中|期末|联考|校考", name):
        return "学校考试", ""
    return "其他", ""


def source_fields(source, source_category=None, institution=None):
    category, name = classify_source(source, source_category, institution)
    return {"source_category": category, "institution": name}
