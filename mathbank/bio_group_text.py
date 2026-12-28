"""Portable group cleanup. Keep source numbering in paper metadata."""
import re

_JOIN = r"\s*(?:[—―−－‐‑–~～\-至到、,，和及]|\.{2,})\s*(?:第\s*)?"
_RANGE = rf"(?:第\s*)?\d{{1,4}}(?:{_JOIN}\d{{1,4}})+"
_BLOCK = r"(?:组题题干|试?题组|题干|(?:共用|共享|公用|阅读)?材料|共用题干|共用题图|小题|题目)"
_LABEL = rf"(?:原卷?\s*)?(?:{_RANGE}\s*(?:小?题)?|第\s*\d+\s*题)"
_GENERIC = re.compile(rf"^(?:{_BLOCK}\s*)?{_LABEL}(?:\s*{_BLOCK})?$|^(?:材料题组|题组|共用材料|材料|共用题干|题干)\s*[\d一二三四五六七八九十]*$")
_SECTION_NUMBER = re.compile(r"^第\s*[〇零一二三四五六七八九十百\d]+\s*(?:部分|单元|章|节)\s*[：:、·.．—-]*\s*")
_NUMBERED_TITLE = rf"(?:原卷?\s*)?(?:{_RANGE}|第\s*\d{{1,4}})\s*小?题(?:\s*{_BLOCK})?"
_SOURCE_SUFFIX = re.compile(
    rf"\s*(?:[·•|｜:：]\s*{_NUMBERED_TITLE}|[（(【\[]\s*{_NUMBERED_TITLE}\s*[）)】\]])\s*$"
)
_SOURCE_LABEL = re.compile(r"(?:调研考试|模块过关|综合测试|模拟考试|原卷|试卷|试题|试题组|(?:共用|共享)?材料)")
_RANGE_TEXT = rf"(?<![\d.]){_RANGE}\s*(?:小?题|题目)(?!\d)"
_REF = re.compile(r"(?:(?:原卷?)?第\s*|(?=^\d{1,4}\s*题[的中所])|(?<=认可)(?=\d{1,4}\s*题所))(\d{1,4}(?:[（(]\d+[）)])?)\s*题(所说的|所述的|中提到的)?", re.M)
_BARE_RANGE = re.compile(r"^\s*(?:\*\*)?(\d{1,3})\s*[-–—－~～至]\s*(\d{1,3})\s*[．.、](?!\s*\d)(?:\*\*)?[ \t]*")
_PROTECTED = re.compile(r"\x60{3}[\s\S]*?\x60{3}|\x60[^\x60\n]+\x60|\$\$[\s\S]*?\$\$|\$[^$\n]+\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]|\]\([^\n)]*\)|https?://\S+")


def _prose(value, transform):
    pieces, start = [], 0
    for match in _PROTECTED.finditer(value):
        pieces.extend((transform(value[start:match.start()]), match[0]))
        start = match.end()
    return "".join(pieces) + transform(value[start:])


def clean_title(title, section=""):
    value = (title or "").strip().strip("*# ")
    # A source-generated caption can contain the section name as well as the
    # number range. Use the archived section to distinguish it from a real title.
    suffix = _SOURCE_SUFFIX.search(value)
    if suffix:
        value = value[:suffix.start()].strip()
        section_name = _SECTION_NUMBER.sub("", str(section or "").strip())
        label = _SECTION_NUMBER.sub("", value)
        if label == section_name or _SOURCE_LABEL.fullmatch(label):
            return ""
    if _GENERIC.fullmatch(value.strip("【】[]（）() ：:")):
        return ""
    # Keep descriptive headings beginning with a quantitative range.
    value = re.sub(rf"^[【\[（(]?\s*(?:{_BLOCK}\s*)?(?:原卷?\s*)?{_RANGE}\s*小?题(?:\s*{_BLOCK})?\s*[】\]）)]?\s*[：:、·\-—]?\s*", "", value)
    return value.strip()


def _caption(value):
    # Operate on alt text alone; the destination remains byte-for-byte intact.
    def replace(match):
        alt = re.sub(r"[（(]?\s*原卷第\s*\d+\s*页[）)]?", "", match[1])
        alt = re.sub(rf"{_RANGE_TEXT}|第\s*\d{{1,4}}(?:[（(]\d+[）)])?\s*题", "", alt).strip()
        alt = re.sub(r"^(?:教师原卷|教师版|年度详解|原卷)(?=解析|图|共用|选项)", "", alt).strip()
        return "![" + (alt or "图")
    # _prose protects the closing bracket together with the link destination.
    return re.sub(r"!\[([^\]\n]*)$", replace, value)


def clean_standalone(text, number=""):
    """Expand explicit continuation cues before the selected paper is numbered."""
    if "![" not in text and "上题" not in text and "上两题" not in text and "同号题说明" not in text:
        return text
    label = str(number or "").strip()
    n = int(label) if re.fullmatch(r"[1-9]\d{0,3}", label) else 0
    def rewrite(value):
        value = _caption(value)
        # On an assembled paper the source's two alternatives are independent items.
        if "同号题说明" in value:
            value = re.sub(r"(?m)^[ \t]*\*\*同号题说明\*\*\s*原卷两道第\s*\d+\s*题任选一道。[ \t]*(?:\r?\n){0,2}", "", value)
        if n > 1:
            value = re.sub(r"(?<=[接承])上题|(?<!以)上题(?=中)", f"第{n-1}题", value)
        if n > 2:
            value = re.sub(r"(?<=[接承])上两题", f"第{n-2}题和第{n-1}题", value)
        return value
    return _prose(text, rewrite)


def local_figure_numbers(text):
    """An independently copied panel supplies the reference even in isolation."""
    return set(re.findall(r"!\[[^\]\n]*?第\s*(\d+)\s*题[^\]\n]*\]\(", text))


def clean_material(text, number=""):
    # A bare range is ambiguous. Require a known member inside it; this also
    # works when only one of the original children is in the new paper.
    bare = _BARE_RANGE.match(text)
    if bare and re.fullmatch(r"\d{1,3}", str(number)):
        if int(bare[1]) <= int(number) <= int(bare[2]) and int(bare[1]) < int(bare[2]):
            text = text[bare.end():]
    text = re.sub(r"^\s*(?:\*\*)?(?:组题题干|共用题干|共用材料)(?:\*\*)?[：:](?:\*\*)?\s*", "", text)
    def rewrite(value):
        value = _caption(value)
        value = re.sub(rf"[（(](?:阅读下列资料，回答|原)?{_RANGE}\s*(?:[一二三四五六七八九十\d]+个小题|题共用)[）)]\s*", "", value)
        value = re.sub(rf"[（(]\d{{2,4}}\s*年全国联赛{_RANGE_TEXT}共用材料[）)]", "", value)
        value = re.sub(rf"原(?:卷)?{_RANGE_TEXT}共用的?", "", value)
        value = re.sub(rf"原(?={_RANGE_TEXT})", "", value)
        value = re.sub(rf"{_RANGE}\s*各题", "各题", value)
        value = re.sub(r"回答下列\s*\d+\s*题", "回答下列问题", value)
        value = re.sub(r"(?:请)?(完成|解答|回答|作答)\s*第\s*\d{1,4}\s*题(?:\s*[和及、，,]\s*第\s*\d{1,4}\s*题)+", r"请\1下列问题", value)
        value = re.sub(rf"(?m)^[ \t]*(?:[#>*]{{1,5}}[ \t]*)?[【（\[(]?(?:题干\s*)?{_RANGE}\s*小?题\s*(?:共用材料|共用题干|共享材料)?[】）\])]?(?:\*{{2}})?[：:、.．]?[ \t]*", "", value)
        value = re.sub(rf"(?:请)?(完成|解答|回答|作答)\s*{_RANGE_TEXT}[ \t]*(?:的问题|问题)?", r"请\1下列问题", value)
        value = re.sub(rf"(?:以下|下面|下列)?{_RANGE_TEXT}", "本组试题", value)
        return value
    return _prose(text, rewrite).strip()


def clean_child(text, number):
    """Only a leading label matching this child's own source number."""
    num = str(number or "").strip()
    if not num:
        return text
    token = re.escape(num)
    label = rf"(?:第\s*{token}\s*题(?!所|中|的|图|表)[：:.．、]?|{token}\s*(?:[、：:](?![ \t]*\d)|[.．](?!\d)))"
    cleaned = re.sub(rf"^\s*(?:\*\*)?(?:【第\s*{token}\s*题】[：:]?|{label})(?:\*\*)?[ \t]*", "", text, count=1)
    def rewrite(value):
        value = _caption(value)
        return re.sub(rf"{_RANGE_TEXT}图", "材料图", value)
    return _prose(cleaned if cleaned.strip() else text, rewrite)


_REVIEW_HEADING = re.compile(r"(?m)^[ \t]*(?:\*\*)?(?:原[卷稿]核对(?:记录)?|核对记录)(?:\*\*)?[ \t　：:]*")
# Only remove administrative sentences. A review paragraph can contain a
# second answer, a scientific qualification, a formula, or a cited reference.
_PRODUCTION_NOTE = re.compile(
    r"(?:[A-H、和及]+\s*项(?:续于|接|位于)原卷第\s*\d+\s*页(?:，[^。\n]{1,16}位于第\s*\d+\s*页)?"
    r"|第[\s\d、，–—-]+题共同使用第\s*\d+\s*页同一张[^。\n]{1,14}图"
    r"|学生稿将[^。\n]+?排在第\s*\d+\s*题与第\s*\d+\s*题之间"
    r"|按\s*\d{4}\s*年[^。\n]*?原卷第[\d\s–—~-]+题，将其恢复为第[\d\s–—~-]+题的共用材料"
    r"|共用材料从原卷的[\d\s–—~-]+题前恢复，原稿误写的题号[\d\s–—~-]+按当页题号校正"
    r"|原卷正文将前一题误写成“\d+\s*题”，对应本卷第\s*\d+\s*题的[^。\n]{1,16}图"
    r"|第[\d\s–—~-]+题沿用原分类矩阵，保留跨列分类表头和[^。\n]{1,15}"
    r"|原答解误用第\s*\d+\s*题号，按解析文字和设问对应关系归回第\s*\d+\s*题"
    r"|原卷第\s*\d+\s*页印第\s*\d+\s*题，配套图位于第\s*\d+\s*页"
    r"|原第\s*\d+\s*题引用前方的[^。\n]{1,14}|核对页同时提供[^。\n]*?第\s*\d+\s*题选项组"
    r"|第\s*\d+\s*题沿用印在第[\d\s–—~-]+题上方的[^。\n]+?，核对页在本题上方同时显示其来源"
    r"|教师详解中原第[\d\s、]+题在同一段标为[\s\d、]+，按学生题号及双份答表对应\s*[A-H、]+"
    r"|学生版的第\s*\d+\s*题直接从[^。\n]*?问起，现按同卷教师第\s*\d+\s*页恢复[^。\n]{1,18}"
    r"|恢复上一页紧随第\s*\d+\s*题选项后的实验引入语|配对第\d+小问\s*[A-H、]+"
    r"|原卷第\s*\d+\s*题同一题面再(?:次)?出现(?:，[^。\n]{0,22})?"
    r"|原题组引导语残留底稿题号[^。\n]+|共用材料题号已据本卷修正"
    r"|原题号后省略点(?:，按第\s*\d+\s*题原编号编排)?|两道均(?:按|保留)原题号(?:归档)?"
    r"|原卷第\s*\d+\s*页题首只印一个点号；[^。\n]*?复原原题号\s*\d+"
    r"|(?:与)?(?:同卷|原卷)?第\s*\d+\s*题[^。\n；]{0,32}(?:保留|保存|照录)(?:两处|两个)?原题号(?:和作答位置分别保留)?"
    r"|同卷第\s*\d+\s*题为近重复，原题号和作答位置分别保留"
    r"|原卷第\s*\d+\s*页缺所述配图|题号连续重组)。(?:[ \t]*)"
)


def _clean_notes(value):
    value = _REVIEW_HEADING.sub("", value)
    value = _PRODUCTION_NOTE.sub("", value)
    value = re.sub(r"独立本题号印作\s*\d+，位置在[\s\d、]+之?间，汇编[及和]答表(?:作|定位)\s*\d+[，。]", "", value)
    value = re.sub(r"与\s*\d+\s*为同考点且同键\s*[A-H]+，两个原题号均照录；|，原版用字可在核对记录保留", "", value)
    value = re.sub(r"，分别按原题号和原键\s*([A-H、]+)\s*保存", r"，原键为\1", value)
    value = re.sub(r"原卷第\s*\d+\s*页", "原卷", value)
    value = re.sub(r"原卷第\s*\d+(?:[（(]\d+[）)])?\s*题", "原卷", value)
    value = re.sub(r"；分离配图到第\s*\d+\s*题，保留[^。\n]{1,15}。", "。", value)
    value = re.sub(r"(?m)^[^。\n]{0,8}与第\s*\d+\s*题共用(?:可编辑反应途径|完整材料)[；，][^。\n]{1,22}。", "", value)
    return value


def clean_answer(text):
    if not text or not any(token in text for token in ("题", "核对", "原卷", "![", ";", "；")):
        return text or ""
    def rewrite(value):
        value = _caption(value)
        if "核对" in value or "题" in value or "原卷" in value:
            value = _clean_notes(value)
        value = re.sub(rf"{_RANGE_TEXT}\s*共用解析", "共用解析", value)
        value = re.sub(r"如\s*(?:第\s*)?\d{1,4}\s*题解析所述[，,]\s*", "", value)
        value = re.sub(r"((?:PDF\s*)?第\s*\d+(?:\s*[-–—]\s*\d+)?\s*页)\s*[，,]\s*第\s*\d+\s*题", r"\1", value)
        value = re.sub(r"(!\[[^\]\n]{0,40}?)第\s*\d+\s*题(?=解析|图)", r"\1", value)
        return re.sub(r"(?m)^[ \t]*\d+[.．]\s*[A-H]+(?:\s*[;；]\s*\d+[.．]\s*[A-H]+)+[;；。 \t]*$", "", value)
    return _prose(text, lambda s: re.sub(r"\n{3,}", "\n\n", rewrite(s))).strip()


_ANSWER_LIST = re.compile(r"第\s*(\d{1,4}(?:\s*、\s*\d{1,4})+)\s*题")


def bind_group_answer(text, assigned):
    """Resolve enumerated references to sibling items in the answer copy only."""
    def normalise(value):
        # Some printed solutions cite a range from the current item, an
        # unprefixed sibling or a paper from a different year. Keep the
        # attribution in the latter case, outside this paper's numbering.
        value = re.sub(r"从本题(?:到|至)\s*(?:第\s*)?\d{1,4}\s*题是一组", "本题取自一组", value)
        value = re.sub(r"本题组(?:和|与)\s*(?:第\s*)?\d{1,4}\s*题(?=选自)", "本题组", value)
        value = re.sub(r"(\d{4}\s*年\s*联赛)\s*(?:第\s*)?\d{1,4}(?:\s*、\s*\d{1,4})*\s*题(?=相同的文献)",
                       r"\1相关试题", value)
        def compare(match):
            old = match[1]
            return f"与第{old}题" if old in assigned else "与"
        return re.sub(r"与\s*(\d{1,4})\s*题(?=\s*[^。；，\n]{1,24}(?:计算|测量|得到|测得))", compare, value)

    if "题" in text:
        text = _prose(text, normalise)

    def replace_list(match):
        printed = [assigned.get(part.strip()) for part in match[1].split("、")]
        if all(printed):
            return "第" + "、".join(map(str, printed)) + "题"
        return "原卷同组的相关试题"

    def rewrite(value):
        # Bind individual numbers on the original spans only. A newly assigned
        # number may itself coincide with a different original item number.
        result, start = [], 0
        for match in _ANSWER_LIST.finditer(value):
            result.extend((bind_references(value[start:match.start()], assigned), replace_list(match)))
            start = match.end()
        result.append(bind_references(value[start:], assigned))
        return "".join(result)

    if "、" not in text or "题" not in text:
        return bind_references(text, assigned)
    return _prose(text, rewrite)


def bind_references(text, assigned, *, local_figures=None):
    """Resolve references within this source material in final print order."""
    def resolve(m):
        num = assigned.get(m[1])
        if num is not None:
            return f"第{num}题" + (m[2] or "")
        if local_figures is not None:
            if m[1] in local_figures:
                return "题中所给" + (m[2] or "")
            # A missing standalone prerequisite cannot be replaced by generic
            # group material. Explicitly distinguish its archived number.
            return f"原卷第{m[1]}题" + (m[2] or "")
        # With only a subset selected, retain the self-contained noun phrase
        # following the attribution and avoid pointing to an absent question.
        return "" if m[2] else "本组材料"
    return _prose(text, lambda value: _REF.sub(resolve, value))


def clean_draft_groups(data, *, clean_explanations=True):
    """Normalize the output draft only. Original numbers remain in metadata."""
    by_id = {v["id"]: v for v in data.get("materials", [])}
    numbers = {q["material_id"]: q["number"] for q in data["questions"] if q.get("material_id")}
    sections = {q["material_id"]: q["section"] for q in data["questions"] if q.get("material_id") and q.get("section")}
    original = {mid: m["markdown"] for mid, m in by_id.items()}
    for material in by_id.values():
        title = clean_title(material.get("title"), sections.get(material["id"], ""))
        if title:
            material["title"] = title
        else:
            material.pop("title", None)
        material["markdown"] = clean_material(material["markdown"], numbers.get(material["id"], "")) or material["markdown"]
    for q in data["questions"]:
        if q.get("material_id") in by_id and q["question_type"] != "experimental":
            shared = original[q["material_id"]].strip()
            stem = q["stem"].lstrip()
            if stem.startswith(shared) and stem[len(shared):].startswith(("\r\n", "\n")):
                stem = stem[len(shared):].lstrip() or stem
            q["stem"] = clean_child(stem, q["number"])
            if clean_explanations and q.get("analysis"):
                q["analysis"] = clean_answer(q["analysis"])

