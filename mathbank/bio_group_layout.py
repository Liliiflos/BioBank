"""Keep material groups together in the editable and typeset paper layouts."""

from dataclasses import dataclass
from pathlib import Path
import re

from mathbank.question_assets import embedded_question_assets, image_reference_spans
from mathbank.paper_layout import format_paper_score, normalize_paper_score
from mathbank.bio_group_text import (clean_title, clean_material, clean_child, clean_standalone,
                                    clean_answer, bind_references, bind_group_answer, local_figure_numbers)
from mathbank.question_types import paper_type_order
from mathbank.paper_figures import number as number_figures


MATERIAL_GROUP_SECTION = "material_group"
MATERIAL_GROUP_LABEL = "材料题组"
FORM_RULES = {
    "single_choice": "每题选择一个符合题意的选项。",
    "multi_choice": "每题选出所有符合题意的选项。",
    "mtf": "逐项判断各陈述的正误，正确填 T，错误填 F。",
    "fill_in_blank": "请将答案填写在相应的空格内。",
    "detailed_answer": "请按题目要求写出答案和推理依据。",
    "experimental": "每项实验计为一道题，请按顺序回答各小问。",
}


def single_paper_form(questions_data):
    """Material membership is independent of each question's answer format."""
    forms = {row["question"].get("question_type") or "single_choice" for row in questions_data}
    return next(iter(forms)) if len(forms) == 1 else None


def paper_instructions(layout, questions_data):
    """Resolve the editable notice at print time so it follows the current selection."""
    form = single_paper_form(questions_data)
    rule = FORM_RULES.get(form, "")
    scores = {normalize_paper_score(row.get("score", 5)) for row in questions_data}
    score = scores.pop() if len(scores) == 1 else 0
    if rule and score > 0:
        rule = f"每题 {format_paper_score(score)} 分。" + rule
    notice = layout["notice_text"]
    if notice == "请填写姓名和考号，按题目要求作答。" and rule:
        notice = "请填写姓名和考号。{rule}"
    return {**layout, "notice_text": notice.replace("{rule}", rule).strip()}


def format_material_title(material, first_number):
    """Use final paper numbers for generic source headings and retain named headings."""
    title = clean_title(material["title"])
    if title:
        return title
    numbers = material.get("display_numbers")
    if numbers:
        if len(numbers) == 1:
            return f"第 {numbers[0]} 题材料"
        if all(n.isdecimal() for n in numbers) and all(
                int(n) == int(numbers[0]) + i for i, n in enumerate(numbers)):
            return f"第 {numbers[0]}–{numbers[-1]} 题共用材料"
        labels = "、".join(numbers)
        return f"第 {labels} 题共用材料" if len(labels) <= 40 else "共用材料"
    last = first_number + material["member_count"] - 1
    if first_number == last:
        return f"第 {first_number} 题材料"
    return f"第 {first_number}–{last} 题共用材料"


@dataclass(frozen=True)
class PaperPlacement:
    index: int
    item: dict
    material: dict | None = None


def _group_key(question):
    group = question.get("bio_group")
    if isinstance(group, dict) and group.get("id"):
        if question.get("question_type") == "experimental" and not str(group["id"]).startswith("bb43-linked-"):
            return None
        return str(group.get("source_paper_id") or ""), str(group["id"])
    return None


def _member_order(row):
    index, item = row
    position = item["question"]["bio_group"].get("position")
    return (position if type(position) is int and position > 0 else float("inf"), index)


def _matching_material(content, prefix):
    if not prefix:
        return ""
    if content.startswith(prefix) and (len(content) == len(prefix) or content[len(prefix)] in "\r\n"):
        return prefix

    references = list(image_reference_spans(prefix))
    if not references:
        return ""
    # Re-import can give a restored member a fresh upload URL for the same
    # material. Preserve every other character, including captions and data.
    cursor = 0
    pattern = []
    for start, end, _ in references:
        pattern.extend((re.escape(prefix[cursor:start]), r"/?static/(?:uploads|test_uploads)/[^\s(){}<>]+"))
        cursor = end
    pattern.append(re.escape(prefix[cursor:]))
    matched = re.match("".join(pattern) + r"(?=\r?\n|$)", content)
    return matched[0] if matched else ""


def split_group_copy(content, material, number):
    """Locate the stored prefix, including edited labels and renewed image URLs."""
    content, material = str(content or "").lstrip(), str(material or "").strip()
    shared = _matching_material(content, material)
    if not shared and material:
        # A question may have been saved after its legacy heading was removed.
        # Only strip a prefix whose entire cleaned text matches the shared copy.
        normalized = clean_material(material, number)
        if normalized:
            shared = _matching_material(content, normalized)
            if not shared:
                prefix = "\n".join(content.split("\n", material.count("\n") + 1)[:material.count("\n") + 1])
                edited = clean_material(prefix, number)
                if edited and _matching_material(edited, normalized) == edited:
                    shared = prefix
    return shared, content[len(shared):].lstrip("\r\n")


def _source_number(question):
    return str((question.get("bio_group") or {}).get("paper_number") or question.get("paper_number")
               or question.get("original_number") or "").strip()


def _standalone_key(question):
    origin = (question.get("source_paper") or {}).get("id")
    return (str(origin), None) if origin and not question.get("bio_group") else None


_FIGURE = re.compile(r"(?m)^[ \t]*!\[[^\]\r\n]*\]\((/?static/(?:uploads|test_uploads)/[^)\s]+)\)[ \t]*(?:\r?\n|$)")
_OPTION = re.compile(r"(?m)^[ \t]*(?:\\begin\{choices\}|\\item\b|\*\*[A-H][.．、）)])")


def _secondary_body(body, group, previous, material):
    """Some subgroups share a second introduction as well as the main one."""
    if not group[1].startswith(("bb43-shared-", "bb43-linked-")):
        return body
    parts = body.split("\n\n")
    lead = (material or "").partition("\n\n")[0]
    if (len(parts) > 1 and len(lead) >= 20 and
            re.sub(r"绘图见Q\d+(?:\.\d+)*。$", "绘图如下。", parts[0]) == lead):
        parts = parts[1:]
    prior = previous.get(group, [])
    previous[group] = parts
    n = 0
    if len(parts[0]) >= 20:
        for first, second in zip(prior[:-1], parts[:-1]):
            if first != second or _OPTION.search(first):
                break
            n += 1
    if n and _OPTION.match(parts[n]) and re.search(r"[？?：:]\s*$", parts[n-1]):
        n -= 1
    return "\n\n".join(parts[n:])


def _once_per_group(body, seen):
    """Share only repeated, standalone stem figures in one selected group.

    Keep every option, answer panel and inline reference. Issuing a fresh paper
    with only a later member starts with an empty set, so it keeps its figures.
    """
    if "![" not in body:
        return body
    option = _OPTION.search(body)
    stem, tail = (body[:option.start()], body[option.start():]) if option else (body, "")
    refs = {m[1] for m in _FIGURE.finditer(stem)}
    repeated = refs & seen
    seen.update(refs)
    if not repeated:
        return body
    stem = _FIGURE.sub(lambda m: "" if m[1] in repeated else m[0], stem)
    if not stem.strip() and not tail:
        return body
    if "![" not in stem:
        stem = stem.replace("根据下图", "根据上图")
    # A copied panel sometimes comes with its own cross-reference caption.
    stem = re.sub(r"(?m)^[ \t]*第\s*\d+\s*题的[^。\n]{1,16}图\s+[a-z][–—-][a-z][ \t]*$", "", stem)
    return re.sub(r"\n{3,}", "\n\n", stem + tail).strip()


def _strip_material(item, material):
    question = item["question"]
    content = str(question.get("content") or "").lstrip()
    prefix = str(question["bio_group"].get("material") or material).strip()
    shared, body = split_group_copy(content, prefix, _source_number(question))
    if not shared:
        return item

    answer = str(question.get("answer_markdown") or "")
    material_names = {Path(path).name for path in embedded_question_assets(shared)}
    retained_names = {Path(path).name for path in embedded_question_assets(body, answer)}
    removed_names = material_names - retained_names
    images = question.get("image_paths")
    copied = {**question, "content": body}
    if isinstance(images, list):
        copied["image_paths"] = [path for path in images if Path(str(path)).name not in removed_names]
    return {**item, "question": copied}


def _material_block(question, member_count):
    group = question["bio_group"]
    content = str(group.get("material") or "").strip()
    active_copy, _ = split_group_copy(question.get("content"), content, _source_number(question))
    return {"title": str(group.get("title") or "").strip(),
            "member_count": member_count,
            "content": active_copy or content,
            "image_layouts": question.get("image_layouts", {}),
            "content_tikz_assets": question.get("content_tikz_assets", [])}


def paper_question_sections(questions_data, paper_type, question_types=None, section_order=None):
    """Build section membership while retaining original per-child question forms."""
    members = {}
    if paper_type in {"exam", "quiz", "exam_19"}:
        for index, item in enumerate(questions_data):
            key = _group_key(item.get("question", {}))
            if key is not None:
                members.setdefault(key, []).append((index, item))

    sections = {}
    group_section = single_paper_form(questions_data) or MATERIAL_GROUP_SECTION
    emitted_groups = set()
    for index, item in enumerate(questions_data):
        question = item.get("question", {})
        key = _group_key(question)
        candidates = members.get(key, [])
        if len(candidates) < 2:
            q_type = question.get("question_type", "single_choice")
            intro = None
            if candidates and question["bio_group"].get("material"):
                intro = _material_block(question, 1)
                item = _strip_material(item, intro["content"])
            sections.setdefault(q_type, []).append(PaperPlacement(index, item, intro))
            continue
        if key in emitted_groups:
            continue

        emitted_groups.add(key)
        ordered = sorted(candidates, key=_member_order)
        shared_question = next((row["question"] for _, row in ordered
                                if row["question"]["bio_group"].get("material")), ordered[0][1]["question"])
        intro = _material_block(shared_question, len(ordered))
        target_type = group_section
        if paper_type == "exam_19":
            target_type = single_paper_form([member for _, member in ordered]) or MATERIAL_GROUP_SECTION
        target = sections.setdefault(target_type, [])
        for offset, (member_index, member) in enumerate(ordered):
            placed_item = _strip_material(member, intro["content"])
            target.append(PaperPlacement(member_index, placed_item, intro if offset == 0 else None))
    order = paper_type_order(sections, paper_type, question_types, section_order)
    if members or (paper_type in {"exam", "quiz", "exam_19"} and any(_standalone_key(item["question"]) for item in questions_data)):
        labels = None
        if paper_type == "exam_19":
            first = 1
            labels = [None] * len(questions_data)
            for key in order:
                if sections.get(key):
                    first = {"single_choice": 1, "multi_choice": 9, "fill_in_blank": 12,
                             "detailed_answer": 15}.get(key, first)
                    for row in sections[key]:
                        labels[row.index] = first
                        first += 1
        _renumber_groups(sections, order, labels)
    _number_paper_figures(sections, order)
    return sections


def fixed_question_sections(questions_data, numbers):
    """Keep the exact order of an already assigned answer sheet, including mixed types."""
    if len(numbers) != len(questions_data):
        raise ValueError("请核对卷面题号和试题数量。")
    placements = []
    labels = [str(n) for n in numbers]
    start = 0
    while start < len(questions_data):
        question = questions_data[start]["question"]
        key = _group_key(question)
        end = start + 1
        while key and end < len(questions_data) and _group_key(questions_data[end]["question"]) == key:
            end += 1
        intro = None
        if key and question["bio_group"].get("material"):
            intro = _material_block(question, end - start)
            intro["display_numbers"] = labels[start:end]
        for i in range(start, end):
            item = questions_data[i]
            if intro:
                item = _strip_material(item, intro["content"])
            placements.append(PaperPlacement(i, item, intro if i == start else None))
        start = end
    sections = {"assigned": placements}
    _renumber_groups(sections, ["assigned"], labels)
    _number_paper_figures(sections, ["assigned"])
    return sections


def _number_paper_figures(sections, order):
    placed = [(key, i, row) for key in order for i, row in enumerate(sections.get(key, []))]
    views = []
    fields = ("content", "answer_markdown", "analysis", "explanation", "_answer_lines")
    for _, _, row in placed:
        q = row.item["question"]
        intro = row.material or {}
        views.append(dict(scope=_group_key(q) or row.index,
                          title=intro.get("title"), material=intro.get("content"),
                          **{name: q[name] for name in fields if name in q}))
    number_figures(views)
    for (key, i, row), view in zip(placed, views):
        q = dict(row.item["question"], **{k: view[k] for k in fields if k in view})
        q.pop("_printed_labels", None)
        if view.get("_printed_labels"):
            q["_printed_labels"] = view["_printed_labels"]
        intro = row.material
        if intro:
            intro = dict(intro, title=view["title"], content=view["material"])
        sections[key][i] = PaperPlacement(row.index, dict(row.item, question=q), intro)


def _renumber_groups(sections, order, labels=None):
    """Work on print-only copies after the final type and member order is known."""
    positions = [(key, i, entry) for key in order for i, entry in enumerate(sections.get(key, []))]
    numbering = {}
    for printed, (_, _, entry) in enumerate(positions, 1):
        q = entry.item["question"]
        key = _group_key(q) or _standalone_key(q)
        if key:
            assigned = numbering.setdefault(key, {})
            number = _source_number(q)
            assigned[number] = None if number in assigned else (labels[entry.index] if labels else printed)
    figures = {}
    previous = {}
    for section, i, entry in positions:
        q = entry.item["question"]
        group = _group_key(q)
        key = group or _standalone_key(q)
        if not key:
            continue
        assigned = numbering[key]
        number = _source_number(q)
        content = q.get("content") or ""
        body = clean_child(content, number) if group else clean_standalone(content, number)
        if group:
            seen = figures.setdefault(key, set())
            if entry.material:
                seen.update(m[1] for m in _FIGURE.finditer(entry.material["content"]))
            body = _once_per_group(_secondary_body(body, group, previous, q["bio_group"].get("material")), seen)
        answer = clean_answer(q.get("answer_markdown"))
        copy = dict(q, content=bind_references(body, assigned, local_figures=None if group else local_figure_numbers(content)),
                    answer_markdown=bind_group_answer(answer, assigned) if group else answer)
        if group and body != content and isinstance(q.get("image_paths"), list):
            # The Word fallback treats unreferenced legacy attachments as new
            # figures. Exclude a suppressed duplicate from that fallback too.
            hidden = {Path(p).name for p in embedded_question_assets(content)}
            hidden.difference_update(Path(p).name for p in embedded_question_assets(body, answer))
            if hidden:
                copy["image_paths"] = [p for p in q["image_paths"] if Path(str(p)).name not in hidden]
        material = entry.material
        if material:
            title = clean_title(material["title"], q.get("original_section"))
            material = dict(material, title=bind_references(title, assigned),
                            content=bind_references(clean_material(material["content"], number), assigned))
        sections[section][i] = PaperPlacement(entry.index, dict(entry.item, question=copy), material)
