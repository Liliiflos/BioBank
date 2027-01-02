"""Paper-local figure numbering. Source questions and image URLs remain immutable.

A scope is a standalone item or a whole shared material set. Explicit image
labels and caption lines establish order before prose references are bound.
One bitmap may represent more than one numbered figure. Panel letters and
circled markers belong to the illustration, not to the paper counter.
"""
from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass, field
import re

from .bio_group_text import _PROTECTED
from .printed_figures import registry

_NUM = r"[0-9]{1,6}(?:[.．\-‐‑–—−－][0-9]{1,6})*"
_PREFIX = r"(?:[图圖]|(?<![A-Za-z])fig(?:ure)?s?\.?)[ \t]*"
_END = r"(?![0-9%％]|[ \t]*年|(?:[.．][0-9]+)?[ \t]*分(?=[\s，。；、）),.]|$)|[ \t]*(?:℃|(?:mg|mm|cm|nm|μm|ml|°C)(?![a-z])))"
_LABEL = re.compile(_PREFIX + "(" + _NUM + ")" + _END, re.I)
_MORE = re.compile(r"[ \t]*(?:[、&与及和至到~～]|and\b|to\b)[ \t]*(?:" + _PREFIX + r")?(" + _NUM + ")" + _END, re.I)
_IMAGE = re.compile(r"!\[([^\]\n]*)\]\(([^)\n]+)\)")
_LEAD = re.compile(r"^[ \t*_#【（(\[]*$")
_TAIL = re.compile(r"^(?:$|[ \t\r:：、,，.．·。；;（(）)】\]_*至到~～]|[A-Za-z](?:\s|$|[、：:]))")
_VERB = re.compile(r"^\s*(?:表示|显示|展示|所示|可知|说明|为|是|和|与|及|的|中|上|下|内|分别|给出|描述|所列|所给|所绘)")
_FOREIGN = re.compile(r"(?:文献|论文|原文|原刊|原研究|教材|原卷|原|参见文献)[ \t]*$")
_WIDTH = str.maketrans("０１２３４５６７８９　", "0123456789 ")
_DASH = str.maketrans("‐‑–—−－．", "------.")


def _mask(text):
    # Preserve offsets for the reverse splice. Do not normalize panel ① into 1.
    return _PROTECTED.sub(lambda m: re.sub(r"[^\n]", "\0", m[0]), text.translate(_WIDTH))


def _tokens(value):
    """Yield number spans, including compact lists and abbreviated ranges."""
    # A typographic range such as 图 1–5 differs from the source label 图3-1.
    # Keep offsets fixed; source punctuation survives the span replacement.
    def dash(m):
        a,b = m[1],m[2]
        return m[0][:-len(b)-1] + "~" + b if 0 < int(b)-int(a) <= 100 else m[0]
    # A hyphen is normally part of a hierarchical ID. An explicit sequence
    # instruction in the stem establishes a range instead.
    value = re.sub(r"(?:依次为|顺序为|按顺序)[ \t]*" + _PREFIX + r"([0-9]{1,6})-([0-9]{1,6})(?![0-9])", dash, value, flags=re.I)
    value = re.sub(_PREFIX + r"([0-9]{1,6})-([0-9]{1,6})(?=\s*为按(?:照)?时间顺序)", dash, value, flags=re.I)
    value = re.sub(_PREFIX + r"([0-9]{1,6})[–—]([0-9]{1,6})(?![0-9])", dash, value, flags=re.I)
    last = 0
    for label in _LABEL.finditer(value):
        if label.start() < last or _FOREIGN.search(value[:label.start()]):
            continue
        first = True
        while label:
            start, last = label.span(1)
            yield (label.start(), start, last, label[1].translate(_DASH), first)
            first = False
            label = _MORE.match(value, last)


@dataclass
class Scan:
    spans: list = field(default_factory=list)
    anchors: list = field(default_factory=list)
    captions: set = field(default_factory=set)
    images: list = field(default_factory=list)
    refs: list = field(default_factory=list)
    printed: dict = field(default_factory=dict)


def scan(text):
    result = Scan()
    masked = _mask(text)
    # Link targets were masked above. Inspect each alt separately, excluding
    # code, inline option decorations and table cells from caption generation.
    images = [m for m in _IMAGE.finditer(text) if masked[m.start():m.start()+2] == "!["]
    ordered = []
    for m in images:
        standalone = not text[text.rfind("\n", 0, m.start())+1:m.start()].strip() and not text[m.end():].partition("\n")[0].strip()
        result.images.append((m.start(), m.end(), standalone, []))
        name = m[2].rsplit("/", 1)[-1]
        record = registry().get(name)
        if record and record[1]:
            keys = [row[0] for row in record[1]]
            ordered.append((m.start(), keys))
            result.printed[name] = keys
            result.captions.update(keys)
        elif record and len(record) > 2:
            # Explicitly reviewed links from a solution to a stem image.
            result.images[-1][3].extend(record[2])
            ordered.append((m.start(), record[2]))
    image_index = 0
    ranges = []
    previous = None
    caption_line = None
    for at, start, end, key, first in _tokens(masked):
        while image_index < len(images) and images[image_index].end() <= at:
            image_index += 1
        image = images[image_index] if image_index < len(images) and images[image_index].start() <= at else None
        line_start = masked.rfind("\n", 0, at)+1
        left = masked[image.start()+2 if image else line_start:at]
        right = masked[end:].partition("\n")[0]
        if first:
            follows = bool(image_index and not masked[images[image_index-1].end():line_start].strip()
                           and images[image_index-1].end() <= line_start)
            anchored = bool(image or caption_line == line_start or (_LEAD.fullmatch(left) and
                        (_TAIL.match(right) or follows or re.match(r"[–—]\d",right)) and not _VERB.match(right)))
            if not image and re.match(r"、\s*(?:图|圖)?\s*\d+\s*(?:的|为|中|表示|显示|展示)", right):
                anchored = False
            if anchored:
                caption_line = line_start
        keys = [key]
        if not first and previous and re.search(r"[-–—至到~～]|to\b", masked[previous[0]:start], re.I) and previous[1].isdigit() and key.isdigit():
            lo, hi = int(previous[1]), int(key)
            if 1 < hi-lo <= 100:
                keys = list(map(str, range(lo+1, hi+1)))
                if not image:
                    ranges.append((at, [previous[1], *keys]))
        previous = (end, key)
        result.spans.append((start, end, key))
        if image and anchored:
            result.images[image_index][3].extend(keys)
        if anchored:
            ordered.append((at, keys))
            if not image:
                result.captions.update(keys)
        if not image:
            result.refs.extend(keys)
    if len(images) == 1 and not result.printed and not result.images[0][3]:
        ordered.extend(ranges)
    for _, keys in sorted(ordered, key=lambda entry: entry[0]):
        result.anchors.extend(keys)
    return result


def number(entries):
    """Mutate only temporary print views. Bind solutions after all student figures."""
    maps = defaultdict(dict)
    next_id = 1
    fields = []
    declared = defaultdict(set)
    # A structure in a life cycle and a numbered micrograph panel retain
    # their local identifiers even when their parent figure moves.
    for view in entries:
        if isinstance(view.get("content"), str):
            view["content"] = view["content"].replace("表列为图14结构可能的组成部分", "表列为图中标号14所示结构可能的组成部分").replace(
                "上图 49–50 的发育过程中", "上图中标号 49–50 所示的发育过程中").replace(
                "在阶段 3 出现了花瓣原基", "在图 3 所示阶段出现了花瓣原基").replace(
                "图 6 所处阶段位于 3 和 4 之间", "图 6 所处阶段位于图 3 和图 4 之间").replace(
                "原刊图 2A，右图对应图 3A", "原刊图 2A，右图对应原刊图 3A").replace(
                "图1、2、3、4的参数改变后点击相应Show Chart", "Chart 1、2、3、4 的参数改变后点击相应Show Chart")
    for phase in (("title", "material", "content"), ("answer_markdown", "analysis", "explanation")):
        start = len(fields)
        for view in entries:
            scope = view["scope"]
            for field_name in phase:
                text = view.get(field_name)
                if not isinstance(text, str) or not re.search(r"[图圖]|[Ff][Ii][Gg]|!\[", text):
                    continue
                part = scan(text)
                if not part.spans and not part.images:
                    continue
                fields.append((view, field_name, text, part))
                declared[scope].update(part.anchors)
        if phase[0] == "title":
            # Bind a later child's reference to an otherwise unlabelled
            # shared illustration before allocating any numbers.
            refs = defaultdict(dict)
            possible = defaultdict(list)
            for view, field_name, text, part in fields[start:]:
                scope = view["scope"]
                refs[scope].update(dict.fromkeys(part.refs))
                if part.images:
                    possible[scope].extend([part] * len(part.images))
            for scope, candidates in possible.items():
                if len(candidates) == 1 and not declared[scope] and len(refs[scope]) == 1:
                    candidates[0].refs = list(refs[scope])
        for view, field_name, text, part in fields[start:]:
            scope = view["scope"]
            mapping = maps[scope]
            order = list(part.anchors)
            if not part.spans and re.search(r"!\[(?:图|圖)\s*[A-Za-z①-⑳]", text):
                part.refs.clear()
            if part.images and (field_name in ("content", "material") or not order):
                # A forward reference to another member's caption must not
                # advance the counter ahead of intervening illustrations.
                implicit = [key for key in part.refs if key not in declared[scope] and key not in mapping]
                order.extend(implicit)
                if not part.anchors and len(part.images) == 1 and field_name in ("content", "material"):
                    part.images[0][3].extend(implicit)
            for key in order:
                if key not in mapping:
                    mapping[key] = str(next_id)
                    next_id += 1
    for view, field_name, text, part in fields:
        mapping = maps[view["scope"]]
        if part.printed:
            labels = view.setdefault("_printed_labels", {})
            for name, keys in part.printed.items():
                labels[name] = [mapping[k] for k in keys]
        edits = []
        for i, j, key in part.spans:
            if key in mapping:
                edits.append((i, j, mapping[key]))
            elif text[j:j+1] == "倍" and key.isdigit() and key[:-1] in mapping:
                edits.append((i, j, mapping[key[:-1]] + "　" + key[-1]))
        # A Markdown alt disappears on paper. Supply its number below a
        # standalone illustration when the source has no visible caption.
        answer_lines = view.get("_answer_lines")
        for _, end, standalone, keys in part.images:
            labels = list(dict.fromkeys(mapping[k] for k in keys if k not in part.captions and k in mapping))
            if standalone and labels:
                caption = "图" + "、".join(labels)
                if len(labels)>3 and int(labels[-1])-int(labels[0]) == len(labels)-1:
                    caption = "图" + labels[0] + "～图" + labels[-1]
                edits.append((end,end,"\n\n"+caption))
                if field_name == "answer_markdown" and answer_lines and text[:end].count("\n") < answer_lines:
                    view["_answer_lines"] += 2
        for i,j,label in sorted(edits, reverse=True):
            text = text[:i] + label + text[j:]
        view[field_name] = text
