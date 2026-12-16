"""Shared source vocabulary for BioBank and the external paper cleaner."""

import re
import unicodedata


LEAGUE_SOURCE = "联赛题目"
SELF_SOURCE = "自主命题"
SOURCE_PRESETS = (LEAGUE_SOURCE, SELF_SOURCE)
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
