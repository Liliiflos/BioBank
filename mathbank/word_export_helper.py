"""Editable Word exam export with native OMML equations.

The application owns the document structure and layout. Pandoc is used only as
an offline LaTeX-math-to-OMML adapter; it never receives the complete exam
document. Formulas that Pandoc cannot translate are rendered as visible PNG
fallbacks instead of being silently dropped.
"""

from __future__ import annotations

from .printed_figures import word_source

import copy
import os
import posixpath
import re
import shutil
import subprocess
import tempfile
import unicodedata
import uuid
import zipfile
from dataclasses import dataclass, field
from io import BytesIO
from pathlib import Path
from typing import Iterable
from lxml import etree

from docx import Document
from docx.enum.section import WD_SECTION
from docx.enum.table import WD_CELL_VERTICAL_ALIGNMENT, WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH, WD_BREAK, WD_LINE_SPACING, WD_TAB_ALIGNMENT
from docx.oxml import OxmlElement, parse_xml
from docx.oxml.ns import nsdecls, qn
from docx.opc.constants import RELATIONSHIP_TYPE as RT
from docx.opc.packuri import PackURI
from docx.opc.part import Part
from docx.shared import Cm, Emu, Inches, Pt, RGBColor
from docx.text.paragraph import Paragraph

from mathbank.runtime_components import find_usable_pandoc
from mathbank.paper_answers import answer_columns, answer_note, quick_answer, split_answer
from mathbank.question_types import (
    PAPER_TYPE_ORDER, custom_type_labels, is_written_question_type, paper_type_order, split_mtf_statements,
)
from mathbank.bio_group_layout import (
    MATERIAL_GROUP_LABEL, MATERIAL_GROUP_SECTION, format_material_title, paper_question_sections,
    FORM_RULES, single_paper_form, paper_instructions, fixed_question_sections,
)
from mathbank.geometry_symbols import normalize_school_math_symbols
from mathbank.markdown_emphasis import emphasis_runs
from mathbank.markdown_tables import find_markdown_tables, normalize_table_cell_math
from mathbank.source_comments import strip_source_attribution_comment
from mathbank.content_sources import content_sources_notice
from mathbank.word_lists import LatexList, find_latex_lists
from mathbank.word_math import (
    STANDALONE_ENVIRONMENTS, iter_word_math_spans, mask_word_math_literals, word_literal_ranges,
)
from mathbank.question_assets import _mask_literals, image_reference_spans
from mathbank.paper_layout import (
    format_paper_score, item_solution_space_cm, normalize_paper_layout, normalize_paper_score, render_paper_summary,
)
from mathbank.processing_timeouts import TIKZ_COMPILE_TIMEOUT_SECONDS, WORD_CONVERSION_TIMEOUT_SECONDS


MATH_NS = "http://schemas.openxmlformats.org/officeDocument/2006/math"
WORD_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
TYPE_LABELS = {
    "single_choice": "单选题",
    "mtf": "MTF（逐项判断）",
    "multi_choice": "多选题",
    "fill_in_blank": "填空题",
    "detailed_answer": "解答题",
    "experimental": "实验题",
}
TYPE_ORDER = PAPER_TYPE_ORDER
EXAM_19_STARTS = {
    "single_choice": 1,
    "multi_choice": 9,
    "fill_in_blank": 12,
    "detailed_answer": 15,
}
from .image_layout import (
    split_image_anchors, image_key, normalize_image_layouts, SIZE_CM,
    DETACHED_FIGURE_SIZE_CM, TABLE_IMAGE_MAX_HEIGHT_CM, COMPACT_CHOICE_IMAGE_SIZE_CM,
)

IMAGE_PATTERN = re.compile(
    r"!\[(?:\\.|[^\]\\])*\]\(\s*(?P<angle><)?"
    r"(?P<path>(?(angle)[^>\n]+|[^\s)]+))(?(angle)>)"
    r"(?:[ \t]+[^)\n]*)?\s*\)"
)
CHOICES_PATTERN = re.compile(
    r"\\begin\{choices\}([\s\S]*?)\\end\{choices\}", re.IGNORECASE
)
TABULAR_PATTERN = re.compile(
    r"\\begin\{tabular\}\s*\{([^}]*)\}([\s\S]*?)\\end\{tabular\}",
    re.IGNORECASE,
)
_TABULAR_TOKEN = re.compile(
    r"\\(?P<edge>begin|end)\s*\{(?P<environment>[^{}\r\n]+)\}"
    r"|(?P<row>\\\\\*?(?:[ \t]*\[[^\]\r\n]*\])?)"
    r"|(?P<rule>\\(?:toprule|midrule|bottomrule|hline)(?![A-Za-z@])"
    r"|\\(?:cline|cmidrule)(?:\([^)]*\))?\s*\{[^{}]*\})"
    r"|\\[^\r\n]|(?P<brace>[{}])|(?P<cell>&)"
)
_WORD_ENV_BLOCK = re.compile(
    r"\\begin\s*\{(?P<name>[A-Za-z]+\*?)\}(?P<body>[\s\S]*)\\end\s*\{(?P=name)\}"
)
_WORD_ALIGNED_ENVIRONMENTS = {"align": "aligned", "alignat": "alignedat", "flalign": "aligned"}
_WORD_DISPLAY_WRAPPERS = {"equation", "displaymath", "math"}
_WORD_ROW_NUMBER_ENVIRONMENTS = {*_WORD_ALIGNED_ENVIRONMENTS, "gather", "eqnarray"}
_WORD_TAG_ARGUMENT = re.compile(r"\s*(?P<star>\*)?\s*\{")
_WORD_PLAIN_TAG = re.compile(r"[^\\{}$%#^_&~\x00-\x1f\x7f]*")
_WORD_COMPARISON_ALIASES = {r"\lt": "<", r"\gt": ">"}
_WORD_TEXT_DOLLAR = re.compile(r"\\\\|\\\$|\\textdollar(?![A-Za-z@])(?:\{\})?")
_PARAGRAPH_BREAK = re.compile(r"\n\s*\n")
_FORMULA_PNG_SCALE = 3
CJK_BODY_FONT = "SimSun"
LATIN_FONT = "Times New Roman"
WORD_FILLIN_BLANK_SPACES = 18
WORD_RIGHT_FIGURE_MAX_WIDTH_INCHES = 1.55
WORD_AUTO_SINGLE_FIGURE_WIDTH_INCHES = 2.35
WORD_AUTO_MULTI_FIGURE_WIDTH_INCHES = 1.85
WORD_FIGURE_SIZE_WIDTHS_INCHES = {
    size: dimensions[0] / 2.54 for size, dimensions in DETACHED_FIGURE_SIZE_CM.items()
}
WORD_FIGURE_SIZE_HEIGHTS_INCHES = {
    size: dimensions[1] / 2.54 for size, dimensions in DETACHED_FIGURE_SIZE_CM.items()
}
WORD_AUTO_FIGURE_MAX_HEIGHT_INCHES = 2.36
BODY_FONT_SIZE = 10.5
BODY_LINE_HEIGHT = 15.25
SMALL_FONT_SIZE = 10.5
SECTION_FONT_SIZE = 11.0
# The league paper places the option letter 2.5 mm inside the question
# margin. A measured tab stop, not spaces, aligns Latin and CJK continuations.
OPTION_INSET = Cm(0.25)
OPTION_HANG = Cm(0.5)


def _format_option(paragraph, *, in_cell=False):
    body_start = Emu(OPTION_HANG + (0 if in_cell else OPTION_INSET))
    fmt = paragraph.paragraph_format
    fmt.left_indent = body_start
    fmt.first_line_indent = Emu(-OPTION_HANG)
    fmt.tab_stops.add_tab_stop(body_start, WD_TAB_ALIGNMENT.LEFT)
    # Word can absorb the tab to squeeze a trailing CJK comma onto a full
    # line. Keep punctuation inside the text area and preserve the label gap.
    overflow = OxmlElement("w:overflowPunct")
    overflow.set(qn("w:val"), "0")
    paragraph._p.get_or_add_pPr().insert_element_before(
        overflow, "w:spacing", "w:ind", "w:jc"
    )
    fmt.space_before = Pt(0)
    fmt.space_after = Pt(0 if in_cell else 2)
    fmt.keep_together = in_cell
    paragraph.alignment = WD_ALIGN_PARAGRAPH.LEFT


class WordExportError(RuntimeError):
    """Raised when a DOCX cannot be generated safely."""


@dataclass
class WordExportDiagnostics:
    native_formulas: int = 0
    fallback_formulas: int = 0
    failed_formulas: int = 0
    missing_images: int = 0
    answer_card_omitted: bool = False
    warnings: list[str] = field(default_factory=list)
    choice_columns: dict = field(default_factory=dict)
    table_widths: dict = field(default_factory=dict)
    image_widths: dict = field(default_factory=dict)

    def to_dict(self) -> dict:
        return {
            "native_formulas": self.native_formulas,
            "fallback_formulas": self.fallback_formulas,
            "failed_formulas": self.failed_formulas,
            "missing_images": self.missing_images,
            "answer_card_omitted": self.answer_card_omitted,
            "warnings": list(self.warnings),
            "choice_columns": self.choice_columns,
            "table_widths": self.table_widths,
            "image_widths": self.image_widths,
        }


@dataclass(frozen=True)
class MathToken:
    latex: str
    display: bool = False


@dataclass(frozen=True)
class MathBoundaryIssue:
    source: str
    reason: str


@dataclass(frozen=True)
class WordEquationTags:
    formula: str
    labels: tuple[str | None, ...]


@dataclass(frozen=True)
class NumberedWordEquation:
    omml: bytes
    label: str


@dataclass(frozen=True)
class BlankToken:
    """A Word-native underlined answer blank, kept outside OMML."""


@dataclass(frozen=True)
class TableCellSpec:
    text: str
    colspan: int = 1
    rowspan: int = 1
    alignment: str | None = None


@dataclass(frozen=True)
class TableCellPlacement:
    cell: TableCellSpec
    start_col: int


@dataclass
class PreparedQuestion:
    question: dict
    score: int | float
    stem: str
    choices: list[str]
    answer: str
    images: list[Path]
    answer_images: list[Path]
    solution_space: float
    mtf_statements: list[tuple[str, str]] = field(default_factory=list)
    explanation: str = ""


def _should_preserve_inline_image_positions(content: str) -> bool:
    text = str(content or "")
    matches = list(IMAGE_PATTERN.finditer(text))
    if not matches:
        return False
    trailing = IMAGE_PATTERN.sub("", text[matches[0].start():]).strip()
    return bool(trailing)


def _split_content_segments(content: str) -> list[tuple[str, str | LatexList, str]]:
    """Locate whole lists/tables before splitting their surrounding prose."""

    source = str(content or "")
    segments: list[tuple[str, str | LatexList, str]] = []

    def add_text(value: str) -> None:
        math_spans = list(iter_word_math_spans(value))
        protected = word_literal_ranges(value) + [(span.start, span.end) for span in math_spans]
        boundaries = [
            match.span() for match in _PARAGRAPH_BREAK.finditer(value)
            if not any(left < match.end() and match.start() < right for left, right in protected)
        ]
        boundaries.extend(
            (position, position) for span in math_spans
            if span.block or (span.display and _has_formula_tag(span.latex))
            for position in (span.start, span.end)
        )
        cursor = 0
        for start, end in sorted(boundaries):
            if start < cursor:
                continue
            if paragraph := value[cursor:start].strip():
                segments.append(("text", paragraph, ""))
            cursor = end
        if paragraph := value[cursor:].strip():
            segments.append(("text", paragraph, ""))

    lists = find_latex_lists(source)
    blocks = [(item.start, item.end, "list", item, "")
              for item in lists]
    tables = [(match.start(), match.end(), "table", match.group(1), match.group(2))
              for match in TABULAR_PATTERN.finditer(source)]
    tables.extend((table.start, table.end, "markdown_table",
                   source[table.start:table.end], "")
                  for table in find_markdown_tables(source))
    # Tables inside an item belong to that item, not the surrounding question.
    blocks.extend(block for block in tables if not any(
        item.start < block[1] and block[0] < item.end for item in lists
    ))
    cursor = 0
    for start, end, kind, first, second in sorted(blocks):
        add_text(source[cursor:start])
        segments.append((kind, first, second))
        cursor = end
    add_text(source[cursor:])
    return segments


def _read_latex_group(source: str, start: int) -> tuple[str, int] | None:
    if start >= len(source) or source[start] != "{":
        return None
    depth = 0
    index = start
    while index < len(source):
        if source[index] == "\\" and index + 1 < len(source):
            index += 2
            continue
        if source[index] == "{":
            depth += 1
        elif source[index] == "}":
            depth -= 1
            if depth == 0:
                return source[start + 1:index], index + 1
        index += 1
    return None


def _parse_leading_table_command(
    source: str,
    command: str,
    group_count: int,
) -> tuple[list[str], str] | None:
    value = source.strip()
    prefix = "\\" + command
    if not value.startswith(prefix):
        return None
    cursor = len(prefix)
    groups: list[str] = []
    for _ in range(group_count):
        while cursor < len(value) and value[cursor].isspace():
            cursor += 1
        group = _read_latex_group(value, cursor)
        if group is None:
            return None
        groups.append(group[0])
        cursor = group[1]
    return groups, value[cursor:].strip()


def _parse_table_cell(value: str) -> TableCellSpec:
    text = value.strip()
    colspan = 1
    rowspan = 1
    alignment = None
    for _ in range(2):
        multicolumn = _parse_leading_table_command(text, "multicolumn", 3)
        if multicolumn is not None:
            groups, remainder = multicolumn
            try:
                colspan = max(1, int(groups[0]))
            except ValueError:
                colspan = 1
            spec = groups[1].lower()
            alignment = "l" if "l" in spec else "r" if "r" in spec else "c"
            text = (groups[2] + remainder).strip()
            continue
        multirow = _parse_leading_table_command(text, "multirow", 3)
        if multirow is not None:
            groups, remainder = multirow
            try:
                parsed_rowspan = int(groups[0])
                rowspan = parsed_rowspan if parsed_rowspan > 0 else 1
            except ValueError:
                rowspan = 1
            text = (groups[2] + remainder).strip()
            continue
        break
    return TableCellSpec(
        text=text,
        colspan=colspan,
        rowspan=rowspan,
        alignment=alignment,
    )


def _find_pandoc() -> str | None:
    resolved = find_usable_pandoc()
    return os.fspath(resolved[0]) if resolved else None


def _normalize_formula(formula: str) -> str:
    value = (formula or "").strip()
    value = re.sub(r"^\$\$?|\$\$?$", "", value).strip()
    if r"\lt" in value or r"\gt" in value:
        value = _WORD_FORMULA_COMMAND.sub(
            lambda match: _WORD_COMPARISON_ALIASES.get(match.group(), match.group()), value,
        )
    value = re.sub(r"\\(?:displaystyle|textstyle|scriptstyle|scriptscriptstyle)\b", "", value)
    return value.strip()


_WORD_EXAMZH_CONSTANTS = {"iu": "i", "upi": "i", "eu": "e", "upe": "e"}
_WORD_FORMULA_COMMAND = re.compile(r"\\(?:[A-Za-z@]+|[^\n])|%")
_WORD_FORMULA_LITERAL_COMMANDS = {
    "string", "detokenize", "unexpanded", "noexpand", "meaning", "verb", "Verb", "lstinline", "texttt",
    "url", "path", "href", "includegraphics", "label", "tikz",
    "def", "gdef", "edef", "xdef", "let", "futurelet", "newcommand",
    "renewcommand", "providecommand", "DeclareRobustCommand", "DeclareMathOperator",
    "NewDocumentCommand", "RenewDocumentCommand", "ProvideDocumentCommand", "DeclareDocumentCommand",
    "newenvironment", "renewenvironment", "catcode", "makeatletter", "makeatother",
    "csname", "endcsname",
}


def _prepare_word_formula(formula: str) -> str:
    r"""Adapt display environments and known zero-argument atoms for conversion.

    Keep the authored formula as the OMML/fallback cache key and diagnostic.
    Full control tokens consume escaped backslash pairs before aliases; braces
    keep each expansion one atom even in ``\frac\iu\eu`` or ``x^\iu``.
    Literal/definition-bearing input stays intact rather than guessing TeX.
    """
    if (block := _WORD_ENV_BLOCK.fullmatch(formula)) and block["name"] in STANDALONE_ENVIRONMENTS:
        if not _has_formula_tag(formula):
            name = block["name"].rstrip("*")
            # Keep row separators and one newline after a TeX comment.
            body = _PARAGRAPH_BREAK.sub("\n", block["body"])
            inner = _WORD_ALIGNED_ENVIRONMENTS.get(name, "gathered" if name == "gather" else block["name"])
            formula = body.strip() if name in _WORD_DISPLAY_WRAPPERS else rf"\begin{{{inner}}}{body}\end{{{inner}}}"
    if not formula or not any("\\" + name in formula for name in _WORD_EXAMZH_CONSTANTS):
        return formula
    if ("`" in formula or re.search(r"https?://|/static/|<\s*(?:code|pre|mathbank-math)\b|\[\[MBM_", formula)
            or re.search(r"\\begin\s*\{(?:verbatim\*?|Verbatim|lstlisting|minted|tikzpicture|pgfpicture|axis)\}", formula)):
        return formula
    commands = list(_WORD_FORMULA_COMMAND.finditer(formula))
    if any(match.group() == "%" or match.group()[1:] in _WORD_FORMULA_LITERAL_COMMANDS
           for match in commands):
        return formula
    return _WORD_FORMULA_COMMAND.sub(
        lambda match: "{\\mathrm{" + _WORD_EXAMZH_CONSTANTS[match.group()[1:]] + "}}"
        if match.group()[1:] in _WORD_EXAMZH_CONSTANTS else match.group(), formula,
    )


def _has_formula_tag(formula: str) -> bool:
    if r"\tag" not in formula:
        return False
    scan = _mask_literals(formula)
    return any(match.group() == r"\tag" for match in _WORD_FORMULA_COMMAND.finditer(scan))


def _extract_word_equation_tags(formula: str) -> WordEquationTags | None:
    """Bind plain explicit tags to a whole display or to its authored rows."""
    scan = _mask_literals(formula)
    commands = list(_WORD_FORMULA_COMMAND.finditer(scan))
    tags = {match.start(): match.end() for match in commands if match.group() == r"\tag"}
    if not tags or any(
        match.group() != r"\label" and match.group()[1:] in _WORD_FORMULA_LITERAL_COMMANDS for match in commands
    ):
        return None

    block = _WORD_ENV_BLOCK.fullmatch(formula)
    environment = block["name"].rstrip("*") if block else ""
    per_row = environment in _WORD_ROW_NUMBER_ENVIRONMENTS
    suppressions = {
        match.start(): match.end() for match in commands if match.group() in (r"\notag", r"\nonumber")
    } if per_row else {}
    # The sole array form also occurs in older imported material.
    at_root = per_row or environment in _WORD_DISPLAY_WRAPPERS | {"array", "multline"}
    start, end = block.span("body") if at_root else (0, len(scan))
    edits: list[tuple[int, int]] = []
    labels: list[str | None] = []
    environments: list[str] = []
    depth = 0
    row_start = start
    cursor = start
    current_label = None
    found_tags = 0
    for token in _TABULAR_TOKEN.finditer(scan, start, end):
        position = token.start()
        if position < cursor:
            continue
        if token["edge"] == "begin":
            environments.append(token["environment"])
        elif token["edge"] == "end":
            if not environments or environments.pop() != token["environment"]:
                return None
        elif token["brace"]:
            depth += 1 if token["brace"] == "{" else -1
            if depth < 0:
                return None
        elif depth or environments:
            continue
        elif token["row"] and per_row:
            labels.append(current_label)
            current_label = None
            row_start = token.end()
        elif position in tags:
            argument = _WORD_TAG_ARGUMENT.match(scan, tags[position], end)
            group = _read_latex_group(formula, argument.end() - 1) if argument else None
            if current_label is not None or group is None or group[1] > end:
                return None
            value = " ".join(group[0].split())
            if not value or not _WORD_PLAIN_TAG.fullmatch(value):
                return None
            current_label = value if argument["star"] else f"({value})"
            cursor = group[1]
            edits.append((position, cursor))
            found_tags += 1
        elif position in suppressions:
            cursor = suppressions[position]
            edits.append((position, cursor))
    if depth or environments or found_tags != len(tags):
        return None
    if not per_row or current_label is not None or scan[row_start:end].strip():
        labels.append(current_label)
    chunks = []
    cursor = 0
    for start, end in edits:
        # Leave a TeX control-word boundary if the tag was between two atoms.
        chunks.extend((formula[cursor:start], " "))
        cursor = end
    chunks.append(formula[cursor:])
    return WordEquationTags("".join(chunks).strip(), tuple(labels))


def tokenize_mixed_content(text: str) -> list[str | MathToken | BlankToken | MathBoundaryIssue]:
    """Split mixed Word content, including formulas that need review."""
    from mathbank.fillin_placeholders import normalize_fillin_placeholder_clusters
    source = normalize_school_math_symbols(normalize_fillin_placeholder_clusters(text or ""), target="word")
    source = source.replace("\r\n", "\n").replace("\r", "\n")
    tokens: list[str | MathToken | BlankToken | MathBoundaryIssue] = []

    def append_parts(value: str, *, display: bool | None = None) -> None:
        parts = value.split(r"\fillin")
        for index, part in enumerate(parts):
            if display is None:
                if part:
                    tokens.append(part)
            elif part.strip():
                tokens.append(MathToken(part.strip(), display))
            if index + 1 < len(parts):
                tokens.append(BlankToken())

    cursor = 0
    for span in iter_word_math_spans(source):
        append_parts(source[cursor:span.start])
        if span.issue:
            tokens.append(MathBoundaryIssue(span.latex, span.issue))
        else:
            append_parts(_normalize_formula(span.latex), display=span.display)
        cursor = span.end
    append_parts(source[cursor:])
    return tokens


def _extract_formulas(texts: Iterable[str]) -> list[str]:
    values: list[str] = []
    seen: set[str] = set()
    for text in texts:
        for token in tokenize_mixed_content(text):
            if isinstance(token, MathToken) and token.latex and token.latex not in seen:
                values.append(token.latex)
                seen.add(token.latex)
    return values


def _word_formula_sources(source: str) -> list[str]:
    """Collect the same nested item/cell math that the document will render."""
    values: list[str] = []
    for kind, first, second in _split_content_segments(source):
        if kind == "list":
            for item in first.items:
                if item.label is not None:
                    values.append(item.label)
                values.extend(_word_formula_sources(item.content))
        elif kind == "markdown_table":
            for table in find_markdown_tables(first):
                values.extend(
                    part for row in (table.header, *table.rows) for cell in row
                    for literal, part in _markdown_cell_parts(normalize_table_cell_math(cell))
                    if not literal
                )
        elif kind == "table":
            values.extend(_parse_table_cell(cell).text for row in _split_tabular_rows(second) for cell in row)
        else:
            values.extend((first, second))
    return values


def _markdown_cell_parts(value: str) -> list[tuple[bool, str]]:
    """Separate literal code from math-bearing text in a Markdown cell."""
    parts: list[tuple[bool, str]] = []
    math_ends = {span.start: span.end for span in iter_word_math_spans(value)}
    cursor = copied = 0
    while cursor < len(value):
        if cursor in math_ends:
            cursor = math_ends[cursor]
            continue
        code = re.match(r"(`+)(.*?)\1", value[cursor:])
        verb = re.match(
            r"\\(?:verb|Verb|lstinline)\*?(?:\[[^]\n]*\])?"
            r"(?P<sep>[^\w\s{])(?P<body>.*?)\1", value[cursor:])
        match = code or verb
        if match:
            if copied < cursor:
                parts.append((False, value[copied:cursor]))
            parts.append((True, code[2] if code else verb["body"]))
            cursor = copied = cursor + match.end()
        else:
            cursor += 1
    if copied < len(value):
        parts.append((False, value[copied:]))
    return parts


def _decode_markdown_cell_pipes(value: str) -> str:
    parts: list[str] = []
    copied = 0
    for span in iter_word_math_spans(value):
        parts.extend((value[copied:span.start].replace(r"\|", "|"), value[span.start:span.end]))
        copied = span.end
    parts.append(value[copied:].replace(r"\|", "|"))
    return "".join(parts)


def _omml_matrix_column(alignment: str):
    column = OxmlElement("m:mc")
    properties = OxmlElement("m:mcPr")
    count = OxmlElement("m:count")
    count.set(qn("m:val"), "1")
    justification = OxmlElement("m:mcJc")
    justification.set(qn("m:val"), alignment)
    properties.extend((count, justification))
    column.append(properties)
    return column


def _set_omml_alignment_columns(omml) -> None:
    """Use explicit native math columns for viewers that center equation-array rows."""
    array = omml.find(qn("m:eqArr"))
    if array is None:
        return

    rows = []
    run_tag, text_tag = qn("m:r"), qn("m:t")
    for row in array.findall(qn("m:e")):
        cells = [[]]
        for child in row:
            # Texmath emits bare ampersand runs for alignment points. Literal
            # \& has run properties and must remain part of its cell.
            if child.tag == run_tag and len(child) == 1 and child[0].tag == text_tag and child[0].text == "&":
                cells.append([])
            else:
                cells[-1].append(child)
        rows.append(cells)
    column_count = max(map(len, rows), default=0)
    if column_count < 2:
        return

    matrix = OxmlElement("m:m")
    properties = OxmlElement("m:mPr")
    matrix.append(properties)
    for name, value in (("plcHide", "1"), ("cGpRule", "3"), ("cGp", "0")):
        prop = OxmlElement(f"m:{name}")
        prop.set(qn("m:val"), value)
        properties.append(prop)
    columns = OxmlElement("m:mcs")
    properties.append(columns)
    for index in range(column_count):
        columns.append(_omml_matrix_column("left" if index % 2 else "right"))
    for cells in rows:
        row = OxmlElement("m:mr")
        for nodes in cells + [[]] * (column_count - len(cells)):
            cell = OxmlElement("m:e")
            if nodes:
                cell.extend(nodes)
            else:
                blank_run = OxmlElement("m:r")
                blank_text = OxmlElement("m:t")
                blank_text.text = "\u00a0"
                blank_run.append(blank_text)
                cell.append(blank_run)
            row.append(cell)
        matrix.append(row)
    omml.replace(array, matrix)


def _append_omml_row_labels(omml, labels: tuple[str | None, ...]) -> bool:
    """Attach each label to its own native equation row after conversion."""
    matrix = omml.find(qn("m:m"))
    if matrix is None or len(omml) != 1:
        return False
    rows = matrix.findall(qn("m:mr"))
    columns = matrix.find(f"{qn('m:mPr')}/{qn('m:mcs')}")
    if columns is None or len(rows) != len(labels):
        return False
    columns.append(_omml_matrix_column("right"))
    for row, label in zip(rows, labels, strict=True):
        cell = OxmlElement("m:e")
        run = OxmlElement("m:r")
        properties = OxmlElement("m:rPr")
        properties.append(OxmlElement("m:nor"))
        style = OxmlElement("m:sty")
        style.set(qn("m:val"), "p")
        properties.append(style)
        text = OxmlElement("m:t")
        text.set(qn("xml:space"), "preserve")
        text.text = "\u2003" + label if label else "\u00a0"
        run.extend((properties, text))
        cell.append(run)
        row.append(cell)
    return True


class PandocOmmlConverter:
    """Batch-convert LaTeX to OMML with editable display or row labels."""

    def __init__(self, pandoc_path: str | None = None):
        self.pandoc_path = pandoc_path or _find_pandoc()

    def convert_many(self, formulas: Iterable[str]) -> dict[str, bytes | NumberedWordEquation]:
        unique = [
            formula for formula in dict.fromkeys(formulas)
            if formula and (not _has_formula_tag(formula) or _extract_word_equation_tags(formula) is not None)
        ]
        if not unique or not self.pandoc_path:
            return {}
        converted: dict[str, bytes | NumberedWordEquation] = {}
        self._convert_chunk(unique, converted)
        return converted

    def _convert_chunk(self, formulas: list[str], output: dict[str, bytes | NumberedWordEquation]) -> None:
        if not formulas:
            return
        result = self._run_pandoc(formulas)
        output.update(result)
        missing = [item for item in formulas if item not in result]
        if not missing or len(formulas) == 1:
            return
        midpoint = max(1, len(missing) // 2)
        self._convert_chunk(missing[:midpoint], output)
        self._convert_chunk(missing[midpoint:], output)

    def _run_pandoc(self, formulas: list[str]) -> dict[str, bytes | NumberedWordEquation]:
        markdown_parts: list[str] = []
        markers: dict[str, tuple[str, WordEquationTags | None]] = {}
        for index, formula in enumerate(formulas):
            numbering = None
            if _has_formula_tag(formula):
                numbering = _extract_word_equation_tags(formula)
                if numbering is None:
                    continue
            convertible = numbering.formula if numbering else formula
            marker = f"MBFORMULA{index:06d}"
            markers[marker] = (formula, numbering)
            markdown_parts.extend((marker, "", f"$${_prepare_word_formula(convertible)}$$", ""))
        if not markers:
            return {}
        with tempfile.TemporaryDirectory(prefix="mathbank_word_math_") as temp_dir:
            temp_path = Path(temp_dir)
            source_path = temp_path / "formulas.md"
            docx_path = temp_path / "formulas.docx"
            source_path.write_text("\n".join(markdown_parts), encoding="utf-8")
            try:
                completed = subprocess.run(
                    [
                        str(self.pandoc_path),
                        "-f",
                        "markdown+tex_math_dollars",
                        "-t",
                        "docx",
                        str(source_path),
                        "-o",
                        str(docx_path),
                    ],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    timeout=WORD_CONVERSION_TIMEOUT_SECONDS,
                    check=False,
                )
            except (OSError, subprocess.TimeoutExpired):
                return {}
            if completed.returncode != 0 or not docx_path.exists():
                return {}
            with zipfile.ZipFile(docx_path, "r") as archive:
                xml_data = archive.read("word/document.xml")

        root = parse_xml(xml_data)
        paragraphs = root.xpath(".//w:body/w:p")
        result: dict[str, bytes | NumberedWordEquation] = {}
        pending: tuple[str, WordEquationTags | None] | None = None
        for paragraph in paragraphs:
            plain_text = "".join(paragraph.xpath(".//w:t/text()"))
            if plain_text in markers:
                pending = markers[plain_text]
                continue
            if pending:
                math_nodes = paragraph.xpath(".//m:oMath")
                if len(math_nodes) == 1 and not plain_text.strip():
                    formula, numbering = pending
                    pending = None
                    omml = math_nodes[0]
                    block = _WORD_ENV_BLOCK.fullmatch(formula)
                    if block and block["name"].rstrip("*") in _WORD_ALIGNED_ENVIRONMENTS:
                        _set_omml_alignment_columns(omml)
                    if numbering and len(numbering.labels) > 1:
                        if not _append_omml_row_labels(omml, numbering.labels):
                            continue
                    xml = etree.tostring(omml)
                    label = numbering.labels[0] if numbering and len(numbering.labels) == 1 else None
                    result[formula] = NumberedWordEquation(xml, label) if label else xml
                elif math_nodes or plain_text.strip():
                    pending = None
        return result


def _set_cell_margins(cell, top=70, start=70, bottom=70, end=70) -> None:
    tc_pr = cell._tc.get_or_add_tcPr()
    tc_mar = tc_pr.first_child_found_in("w:tcMar")
    if tc_mar is None:
        tc_mar = OxmlElement("w:tcMar")
        tc_pr.append(tc_mar)
    for name, value in (("top", top), ("start", start), ("bottom", bottom), ("end", end)):
        node = tc_mar.find(qn(f"w:{name}"))
        if node is None:
            node = OxmlElement(f"w:{name}")
            tc_mar.append(node)
        node.set(qn("w:w"), str(value))
        node.set(qn("w:type"), "dxa")


def _set_table_borders(table, color: str | None = None, size: int = 4) -> None:
    tbl_pr = table._tbl.tblPr
    borders = tbl_pr.first_child_found_in("w:tblBorders")
    if borders is None:
        borders = OxmlElement("w:tblBorders")
        tbl_pr.append(borders)
    for edge in ("top", "left", "bottom", "right", "insideH", "insideV"):
        tag = borders.find(qn(f"w:{edge}"))
        if tag is None:
            tag = OxmlElement(f"w:{edge}")
            borders.append(tag)
        tag.set(qn("w:val"), "nil" if color is None else "single")
        if color:
            tag.set(qn("w:color"), color)
            tag.set(qn("w:sz"), str(size))


def _set_cell_width(cell, width_twips: int) -> None:
    tc_pr = cell._tc.get_or_add_tcPr()
    tc_w = tc_pr.first_child_found_in("w:tcW")
    if tc_w is None:
        tc_w = OxmlElement("w:tcW")
        tc_pr.append(tc_w)
    tc_w.set(qn("w:w"), str(width_twips))
    tc_w.set(qn("w:type"), "dxa")


def _set_table_geometry(table, column_widths: list[int]) -> None:
    """Apply matching fixed DXA geometry to the table, grid, and cells."""

    total_width = sum(column_widths)
    tbl_pr = table._tbl.tblPr
    tbl_w = tbl_pr.first_child_found_in("w:tblW")
    if tbl_w is None:
        tbl_w = OxmlElement("w:tblW")
        tbl_pr.append(tbl_w)
    tbl_w.set(qn("w:w"), str(total_width))
    tbl_w.set(qn("w:type"), "dxa")

    layout = tbl_pr.first_child_found_in("w:tblLayout")
    if layout is None:
        layout = OxmlElement("w:tblLayout")
        tbl_pr.append(layout)
    layout.set(qn("w:type"), "fixed")

    grid = table._tbl.tblGrid
    for child in list(grid):
        grid.remove(child)
    for width in column_widths:
        grid_col = OxmlElement("w:gridCol")
        grid_col.set(qn("w:w"), str(width))
        grid.append(grid_col)

    for row in table.rows:
        for index, cell in enumerate(row.cells):
            _set_cell_width(cell, column_widths[min(index, len(column_widths) - 1)])


def _prevent_row_split(row) -> None:
    tr_pr = row._tr.get_or_add_trPr()
    if tr_pr.find(qn("w:cantSplit")) is None:
        tr_pr.append(OxmlElement("w:cantSplit"))


def _format_answer_grid(table, layout: dict) -> None:
    """Use the same layout in native DOCX and in Pandoc's archived-paper DOCX."""
    columns = len(table.columns) - 1
    table.style = None
    table.alignment = WD_TABLE_ALIGNMENT.CENTER
    table.autofit = False
    label_width = 840
    widths = [label_width] + [(Cm(17).twips - label_width) // columns] * columns
    _set_table_geometry(table, widths)
    _set_table_borders(table, "9CA4AB", 4)
    for i, row in enumerate(table.rows):
        _prevent_row_split(row)
        # Pandoc marks the first question numbers as a repeating table
        # header. Repeating it above another set of keys would be ambiguous.
        for node in row._tr.xpath("./w:trPr/w:tblHeader"):
            node.getparent().remove(node)
        header = i % 2 == 0
        for column, cell in enumerate(row.cells):
            cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
            _set_cell_margins(cell, top=40, start=24, bottom=40, end=24)
            if header:
                shade = OxmlElement("w:shd")
                shade.set(qn("w:fill"), "EDF0F2")
                cell._tc.get_or_add_tcPr().append(shade)
            for p in cell.paragraphs:
                p.alignment = WD_ALIGN_PARAGRAPH.CENTER
                p.paragraph_format.space_after = Pt(0)
                p.paragraph_format.keep_with_next = header
                for run in p.runs:
                    _set_run_font(run, bold=column == 0, cjk_font=layout["body_font"],
                                  latin_font=layout["latin_font"])


def _repeat_table_header(row) -> None:
    tr_pr = row._tr.get_or_add_trPr()
    header = tr_pr.find(qn("w:tblHeader"))
    if header is None:
        header = OxmlElement("w:tblHeader")
        tr_pr.append(header)
    header.set(qn("w:val"), "true")
    # Carry the heading to the next page with the first body row.
    if row._tr.getnext() is not None:
        for cell in row.cells:
            cell.paragraphs[0].paragraph_format.keep_with_next = True


def _set_rfonts(r_pr, cjk_font: str, latin_font: str) -> None:
    r_fonts = r_pr.rFonts
    if r_fonts is None:
        r_fonts = OxmlElement("w:rFonts")
        r_pr.insert(0, r_fonts)
    for attribute in ("asciiTheme", "hAnsiTheme", "eastAsiaTheme", "cstheme"):
        r_fonts.attrib.pop(qn("w:" + attribute), None)
    r_fonts.set(qn("w:ascii"), latin_font)
    r_fonts.set(qn("w:hAnsi"), latin_font)
    r_fonts.set(qn("w:cs"), latin_font)
    r_fonts.set(qn("w:eastAsia"), cjk_font)


def _set_run_font(
    run,
    size: float = BODY_FONT_SIZE,
    bold: bool = False,
    color: RGBColor | None = None,
    cjk_font: str = CJK_BODY_FONT,
    latin_font: str = LATIN_FONT,
) -> None:
    run.font.name = latin_font
    run.font.size = Pt(size)
    run.bold = bold
    if color is not None:
        run.font.color.rgb = color
    r_pr = run._element.get_or_add_rPr()
    _set_rfonts(r_pr, cjk_font, latin_font)


def _clean_plain_text(text: str) -> str:
    value = text or ""
    value = IMAGE_PATTERN.sub("", value)
    value = re.sub(r"\\begin\{tikzpicture\}[\s\S]*?\\end\{tikzpicture\}", "", value)
    value = re.sub(r"\\begin\{(?:center|table|figure)\}", "", value)
    value = re.sub(r"\\end\{(?:center|table|figure)\}", "", value)
    value = re.sub(r"\\centering\b", "", value)
    value = re.sub(r"\\(?:textbf|mathbf|mathrm|operatorname)\{([^{}]*)\}", r"\1", value)
    value = re.sub(r"\\(?:quad|qquad)\b|\\[,;!]", " ", value)
    value = value.replace(r"\%", "%").replace(r"\_", "_").replace(r"\*", "*")
    if r"\$" in value or r"\textdollar" in value:
        pieces = []
        cursor = 0
        for match in _WORD_TEXT_DOLLAR.finditer(mask_word_math_literals(value)):
            if match.group() != r"\\":
                pieces.extend((value[cursor:match.start()], "$"))
                cursor = match.end()
        pieces.append(value[cursor:])
        value = "".join(pieces)
    value = value.replace("\\\\", "\n")
    return value


def _omml_character_style(char: str, previous: str = "p") -> str:
    """Return Word's semantic math style for one visible character."""
    category = unicodedata.category(char)
    if category.startswith("M"):
        return previous
    if category.startswith("L"):
        name = unicodedata.name(char, "")
        if "LATIN" in name or "GREEK" in name or "MATHEMATICAL" in name:
            return "i"
    return "p"


def _set_native_omml_run_styles(omml) -> None:
    """Make Word's plain/italic math semantics explicit without setting fonts.

    Pandoc leaves letters and digits without ``m:sty`` because Microsoft Word
    infers their usual math style.  WPS for Mac instead treats every unmarked
    run as italic, so even numerals appear slanted.  Split mixed runs when
    necessary and mark Latin/Greek variables italic while keeping numerals,
    punctuation, operators and CJK text plain.  Existing Pandoc styles (for
    operators, ``\\mathrm``, functions and special alphabets) are preserved.
    """
    for math_run in list(omml.iter(qn("m:r"))):
        math_r_pr = math_run.find(qn("m:rPr"))
        if math_r_pr is not None and len(math_r_pr):
            continue
        text_node = math_run.find(qn("m:t"))
        if text_node is None or not text_node.text:
            continue

        groups: list[tuple[str, str]] = []
        previous_style = "p"
        for char in text_node.text:
            style = _omml_character_style(char, previous_style)
            previous_style = style
            if groups and groups[-1][0] == style:
                groups[-1] = (style, groups[-1][1] + char)
            else:
                groups.append((style, char))

        parent = math_run.getparent()
        if parent is None:
            continue
        insertion_index = parent.index(math_run)
        for offset, (style, value) in enumerate(groups):
            styled_run = copy.deepcopy(math_run)
            styled_r_pr = styled_run.find(qn("m:rPr"))
            if styled_r_pr is None:
                styled_r_pr = OxmlElement("m:rPr")
                styled_run.insert(0, styled_r_pr)
            style_node = OxmlElement("m:sty")
            style_node.set(qn("m:val"), style)
            styled_r_pr.append(style_node)
            styled_run.find(qn("m:t")).text = value
            parent.insert(insertion_index + offset, styled_run)
        parent.remove(math_run)


def _append_omml(paragraph, xml_bytes: bytes) -> None:
    """Append Pandoc's native OMML without rewriting individual math runs.

    Word for Mac can hide otherwise valid digits and symbols when a converter
    adds direct ``w:rPr`` formatting to every ``m:r``.  Keeping Pandoc's
    minimal OMML lets Word apply the document math font and paragraph size in
    the same way as an equation created through Word's own equation editor.
    """
    omml = copy.deepcopy(parse_xml(xml_bytes))
    _set_native_omml_run_styles(omml)
    paragraph._p.append(omml)


def _formula_fallback_png(formula: str) -> bytes | None:
    xelatex = shutil.which("xelatex")
    if not xelatex:
        return None
    prepared_formula = _prepare_word_formula(formula)
    block = _WORD_ENV_BLOCK.fullmatch(prepared_formula)
    if block and block["name"] in STANDALONE_ENVIRONMENTS:
        display_formula = prepared_formula
    elif _has_formula_tag(formula):
        display_formula = rf"\begin{{equation*}}{prepared_formula}\end{{equation*}}"
    else:
        display_formula = None
    if display_formula:
        math_source = rf"\begin{{minipage}}{{4.8in}}{display_formula}\end{{minipage}}"
    else:
        math_source = rf"$\displaystyle {prepared_formula}$"
    tex = rf"""\documentclass[preview,border=2pt]{{standalone}}
\usepackage{{amsmath,amssymb,mathtools,cancel,extarrows,yhmath}}
\begin{{document}}
{math_source}
\end{{document}}
"""
    with tempfile.TemporaryDirectory(prefix="mathbank_word_fallback_") as temp_dir:
        temp_path = Path(temp_dir)
        tex_path = temp_path / "formula.tex"
        tex_path.write_text(tex, encoding="utf-8")
        try:
            completed = subprocess.run(
                [xelatex, "-interaction=nonstopmode", "-halt-on-error", tex_path.name],
                cwd=temp_path,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                timeout=TIKZ_COMPILE_TIMEOUT_SECONDS,
                check=False,
            )
            pdf_path = temp_path / "formula.pdf"
            if completed.returncode != 0 or not pdf_path.exists() or b"Missing character:" in completed.stdout:
                return None
            import pymupdf as fitz
            from PIL import Image, ImageChops

            with fitz.open(pdf_path) as pdf:
                pixmap = pdf[0].get_pixmap(matrix=fitz.Matrix(_FORMULA_PNG_SCALE, _FORMULA_PNG_SCALE), alpha=False)
                image = Image.open(BytesIO(pixmap.tobytes("png"))).convert("RGB")
            background = Image.new("RGB", image.size, "white")
            bbox = ImageChops.difference(image, background).getbbox()
            if bbox:
                left, top, right, bottom = bbox
                image = image.crop((max(0, left - 8), max(0, top - 6), min(image.width, right + 8), min(image.height, bottom + 6)))
            output = BytesIO()
            image.save(output, format="PNG")
            return output.getvalue()
        except Exception:
            return None


def _configure_math_font(document, font_name):
    settings = document.settings.element
    math_pr = settings.find(qn("m:mathPr"))
    if math_pr is None:
        math_pr = OxmlElement("m:mathPr")
        settings.insert(0, math_pr)
    math_font = math_pr.find(qn("m:mathFont"))
    if math_font is None:
        math_font = OxmlElement("m:mathFont")
        math_pr.insert(0, math_font)
    math_font.set(qn("m:val"), font_name)


def _embed_noto_math(document):
    """Carry the OFL-licensed typeface with editable equations on other PCs."""
    font_path = Path(__file__).resolve().parents[1] / "static/lib/noto-math/NotoSansMath-Regular.ttf"
    font = bytearray(font_path.read_bytes())
    table = document.part.part_related_by(RT.FONT_TABLE)
    fonts = parse_xml(table.blob)
    name = "Noto Sans Math"
    record = next((f for f in fonts.findall(qn("w:font")) if f.get(qn("w:name")) == name), None)
    if record is None:
        record = etree.SubElement(fonts, qn("w:font"), {qn("w:name"): name})
    if record.find(qn("w:embedRegular")) is not None:
        return
    # OOXML obfuscates the first 32 bytes with the reversed 16-byte GUID, twice.
    key = uuid.uuid4()
    for index, mask in enumerate(key.bytes[::-1] * 2):
        font[index] ^= mask
    part = Part(PackURI("/word/fonts/NotoSansMath.odttf"),
                "application/vnd.openxmlformats-officedocument.obfuscatedFont",
                bytes(font), document.part.package)
    embedded = OxmlElement("w:embedRegular")
    embedded.set(qn("r:id"), table.relate_to(part, RT.FONT))
    embedded.set(qn("w:fontKey"), "{" + str(key).upper() + "}")
    embedded.set(qn("w:subsetted"), "0")
    record.append(embedded)
    table._blob = etree.tostring(fonts, encoding="UTF-8", xml_declaration=True, standalone=True)


def _markdown_column_widths(rows, total_width):
    """Allow short labels to yield space to data. Word stores widths in twips."""
    def units(value):
        if IMAGE_PATTERN.search(value):
            return 12
        text = re.sub(r"\\(?:mathrm|text|mathit|mathbf|operatorname)\b", "", value)
        text = re.sub(r"\\[a-zA-Z]+", "x", text)
        width = 0
        for char in text:
            if char in "$_{}^" or unicodedata.combining(char):
                continue
            if char == "℃":
                width += 1.24
            elif unicodedata.east_asian_width(char) in "FW":
                width += 1
            elif char in " .,:;'ilI|":
                width += .28
            elif char in "MW@%":
                width += .9
            else:
                width += .55
        return width

    preferred = [max(2, max(map(units, column))) * SMALL_FONT_SIZE * 20 + 160
                 for column in zip(*rows)]
    count = len(preferred)
    available = total_width - sum(preferred)
    if available >= 0:
        widths = [int(w + available / count) for w in preferred]
    else:
        # Reserve at least a couple of glyphs for the shortest columns, then
        # distribute room by the amount of content that will wrap.
        minimum = min(560, total_width * .72 / count)
        weights = [min(7200, w) - minimum for w in preferred]
        factor = (total_width - minimum * count) / sum(weights)
        widths = [int(minimum + factor * w) for w in weights]
    widths[-1] += total_width - sum(widths)
    return widths


class WordExamBuilder:
    def __init__(self, omml_map: dict[str, bytes | NumberedWordEquation], diagnostics: WordExportDiagnostics,
                 layout: dict | None = None):
        self.layout = normalize_paper_layout(layout, "exam")
        self.body_font = self.layout["body_font"]
        self.title_font = self.layout["title_font"]
        self.latin_font = self.layout["latin_font"]
        self.omml_map = omml_map
        self.diagnostics = diagnostics
        self.current_question_id = None
        self.printed_labels = {}
        self.math_font = self.layout["math_font"]
        self.fallback_cache: dict[str, bytes | None] = {}
        self.doc = Document()
        self._list_abstract_ids: dict[tuple[str, int], int] = {}
        self._configure_document()

    def _style_run(self, run, size, *, bold=False, color=None, title=False):
        _set_run_font(run, size, bold=bold, color=color,
                      cjk_font=self.title_font if title else self.body_font, latin_font=self.latin_font)

    def _configure_document(self) -> None:
        section = self.doc.sections[0]
        section.page_width = Cm(21)
        section.page_height = Cm(29.7)
        section.top_margin = Cm(2)
        section.bottom_margin = Cm(2)
        section.left_margin = Cm(2)
        section.right_margin = Cm(2)
        section.header_distance = Cm(1.0)
        section.footer_distance = Cm(1.0)

        normal = self.doc.styles["Normal"]
        normal.font.name = self.latin_font
        normal.font.size = Pt(BODY_FONT_SIZE)
        _set_rfonts(normal._element.get_or_add_rPr(), self.body_font, self.latin_font)
        # Writer uses a 15.25 pt natural line box for the 10.5 pt Chinese
        # text. Give Word the same minimum and let tall OMML and art expand it.
        normal.paragraph_format.line_spacing_rule = WD_LINE_SPACING.AT_LEAST
        normal.paragraph_format.line_spacing = Pt(BODY_LINE_HEIGHT)
        normal.paragraph_format.space_after = Pt(0)
        # Let the next printed line fill the space above the footer. Stand-alone
        # headings and labels are tied only to their first line of content.
        normal.paragraph_format.widow_control = False

        for style_name in ("Title", "Subtitle", "Heading 1", "Heading 2"):
            style = self.doc.styles[style_name]
            style.font.name = self.latin_font
            _set_rfonts(style._element.get_or_add_rPr(), self.title_font, self.latin_font)

        footer = section.footer.paragraphs[0]
        footer.alignment = WD_ALIGN_PARAGRAPH.CENTER
        run = footer.add_run("第 ")
        self._style_run(run, 9)
        self._append_field(footer, "PAGE")
        run = footer.add_run(" 页")
        self._style_run(run, 9)

        settings = self.doc.settings.element
        settings.append(OxmlElement("w:doNotAutoCompressPictures"))
        theme_font_lang = settings.find(qn("w:themeFontLang"))
        if theme_font_lang is None:
            theme_font_lang = OxmlElement("w:themeFontLang")
            settings.append(theme_font_lang)
        theme_font_lang.set(qn("w:val"), "zh-CN")
        theme_font_lang.set(qn("w:eastAsia"), "zh-CN")

        _configure_math_font(self.doc, self.math_font)

        update_fields = OxmlElement("w:updateFields")
        update_fields.set(qn("w:val"), "true")
        settings.append(update_fields)

    @staticmethod
    def _append_field(paragraph, field_name: str) -> None:
        begin = OxmlElement("w:fldChar")
        begin.set(qn("w:fldCharType"), "begin")
        instruction = OxmlElement("w:instrText")
        instruction.set(qn("xml:space"), "preserve")
        instruction.text = f" {field_name} "
        separate = OxmlElement("w:fldChar")
        separate.set(qn("w:fldCharType"), "separate")
        text_node = OxmlElement("w:t")
        text_node.text = "1"
        end = OxmlElement("w:fldChar")
        end.set(qn("w:fldCharType"), "end")
        for node in (begin, instruction, separate, text_node, end):
            run = OxmlElement("w:r")
            run.append(node)
            paragraph._p.append(run)

    def _mark_formula_failure(self, paragraph, size: float, detail: str) -> None:
        run = paragraph.add_run(f"[公式待核对：{detail}]")
        self._style_run(run, size, color=RGBColor(192, 0, 0))
        self.diagnostics.failed_formulas += 1

    def _append_numbered_equation(self, paragraph, equation: NumberedWordEquation, size: float, display: bool) -> None:
        separator = "\u2003"
        if (
            display and paragraph._p.getparent().tag == qn("w:body")
            and re.fullmatch(r"(?:\d+\.)?", paragraph.text.strip())
            and not paragraph._p.xpath("./m:oMath | ./w:r/w:drawing")
        ):
            section = self.doc.sections[-1]
            formatting = paragraph.paragraph_format
            width = (
                section.page_width - section.left_margin - section.right_margin
                - (formatting.left_indent or 0) - (formatting.right_indent or 0)
            )
            if width > 0:
                paragraph.alignment = WD_ALIGN_PARAGRAPH.LEFT
                formatting.tab_stops.add_tab_stop(Emu(width // 2), WD_TAB_ALIGNMENT.CENTER)
                formatting.tab_stops.add_tab_stop(Emu(width), WD_TAB_ALIGNMENT.RIGHT)
                paragraph.add_run().add_tab()
                separator = "\t"
        _append_omml(paragraph, equation.omml)
        self._style_run(paragraph.add_run(separator + equation.label), size)

    def add_mixed(
        self,
        paragraph,
        text: str,
        size: float = BODY_FONT_SIZE,
        *,
        images: list[Path] | None = None,
        max_image_width: float = 4.8,
        max_image_height: float | None = None,
        image_layouts: dict | None = None,
    ) -> None:
        image_by_name = {path.name: path for path in (images or []) if path.exists()}

        def add_prose(value: str) -> None:
            for part, width in emphasis_runs(value):
                # Preserve soft line breaks before numbered subquestions.
                plain = re.sub(r"\n(?!\s*(?:[\(\（][0-9a-zA-Z一二三四五六七八九十]+\s*[\)\）]|[①-⑩]))",
                               " ", _clean_plain_text(part))
                for index, chunk in enumerate(plain.split("\n")):
                    if index:
                        paragraph.add_run().add_break()
                    if chunk:
                        run = paragraph.add_run(chunk)
                        self._style_run(run, size, bold=bool(width & 2))
                        if width & 1:
                            run.italic = True

        def add_text(value: str) -> None:
            for token in tokenize_mixed_content(value):
                if isinstance(token, MathBoundaryIssue):
                    self._mark_formula_failure(paragraph, size, f"{token.reason}，原文 {token.source}")
                    continue
                if isinstance(token, BlankToken):
                    run = paragraph.add_run("\u00a0" * WORD_FILLIN_BLANK_SPACES)
                    self._style_run(run, size)
                    run.underline = True
                    continue
                if isinstance(token, str):
                    add_prose(token)
                    continue
                formula = token.latex
                native = self.omml_map.get(formula)
                if native:
                    if isinstance(native, NumberedWordEquation):
                        self._append_numbered_equation(paragraph, native, size, token.display)
                    else:
                        _append_omml(paragraph, native)
                    self.diagnostics.native_formulas += 1
                    continue
                if formula not in self.fallback_cache:
                    self.fallback_cache[formula] = _formula_fallback_png(formula)
                image_bytes = self.fallback_cache[formula]
                if image_bytes:
                    run = paragraph.add_run()
                    try:
                        from PIL import Image

                        image = Image.open(BytesIO(image_bytes))
                        if token.display or _has_formula_tag(formula):
                            width = min(max_image_width, image.width / (72 * _FORMULA_PNG_SCALE))
                            if max_image_height is not None:
                                width = min(width, max_image_height * image.width / max(image.height, 1))
                            run.add_picture(BytesIO(image_bytes), width=Inches(width))
                        else:
                            ratio = image.width / max(image.height, 1)
                            height = 0.24 if not token.display else 0.34
                            width = min(6.1, max(0.3, ratio * height))
                            run.add_picture(BytesIO(image_bytes), width=Inches(width), height=Inches(height))
                        self.diagnostics.fallback_formulas += 1
                        continue
                    except Exception:
                        pass
                self._mark_formula_failure(paragraph, size, formula)

        cursor = 0
        original_alignment = paragraph.alignment
        for match in IMAGE_PATTERN.finditer(text or ""):
            add_text((text or "")[cursor:match.start()])
            image_path = image_by_name.get(Path(match.group("path")).name)
            layout = (image_layouts or {}).get(image_key(match.group("path")))
            width, height = max_image_width, 2.8 if max_image_height is None else max_image_height
            if layout:
                if paragraph.runs:
                    next_paragraph = paragraph._parent.add_paragraph()
                    paragraph._p.addnext(next_paragraph._p)
                    paragraph = next_paragraph
                paragraph.alignment = {'left': WD_ALIGN_PARAGRAPH.LEFT, 'center': WD_ALIGN_PARAGRAPH.CENTER, 'right': WD_ALIGN_PARAGRAPH.RIGHT}[layout['align']]
                if "width_cm" in layout:
                    available = self._usable_page_width_inches() if max_image_height is None else max_image_width
                    width = min(available, layout["width_cm"] / 2.54)
                    height = min(self._usable_page_height_inches(), 24 / 2.54)
                elif layout['size'] in SIZE_CM:
                    cm_width, cm_height = SIZE_CM[layout['size']]
                    width = min(width, cm_width / 2.54)
                    # The compatibility auto height must not truncate an authored
                    # large body image. Explicit cell limits remain authoritative.
                    height = cm_height / 2.54 if max_image_height is None else min(height, cm_height / 2.54)
            if image_path is not None:
                self._add_image(
                    paragraph,
                    image_path,
                    max_width=width,
                    max_height=height,
                )
            else:
                self.diagnostics.missing_images += 1
                self.diagnostics.warnings.append(
                    f"插图无法写入：{Path(match.group('path')).name}"
                )
            cursor = match.end()
            if layout and (text or "")[cursor:].strip():
                next_paragraph = paragraph._parent.add_paragraph()
                paragraph._p.addnext(next_paragraph._p)
                paragraph = next_paragraph
                paragraph.alignment = original_alignment
        add_text((text or "")[cursor:])

    def add_title_block(
        self,
        title: str,
        subtitle: str,
        total_count: int,
        total_score: int | float,
        paper_type: str,
        show_secret: bool,
        show_notice: bool,
    ) -> None:
        layout = self.layout
        if show_secret and layout["secret_text"]:
            marking = self.doc.add_paragraph()
            marking.paragraph_format.space_after = Pt(2)
            self._style_run(marking.add_run(layout["secret_text"]), 10.5, bold=True)

        for text, size in ((title or "生物竞赛练习卷", 18), (layout["subject_text"], 15), (subtitle, 12)):
            if text:
                heading = self.doc.add_paragraph()
                heading.alignment = WD_ALIGN_PARAGRAPH.CENTER
                heading.paragraph_format.keep_with_next = True
                heading.paragraph_format.space_after = Pt(3)
                self._style_run(heading.add_run(text), size, bold=layout["title_bold"], title=True)

        summary = render_paper_summary(layout, total_count, total_score)
        if summary:
            meta = self.doc.add_paragraph()
            meta.alignment = WD_ALIGN_PARAGRAPH.CENTER
            meta.paragraph_format.space_after = Pt(3)
            for index, part in enumerate(summary.split("{pages}")):
                if index:
                    self._append_field(meta, "NUMPAGES")
                self._style_run(meta.add_run(part), 10.5)

        if show_notice and layout["notice_text"]:
            notice = self.doc.add_paragraph()
            notice.paragraph_format.space_after = Pt(3)
            self._style_run(notice.add_run(layout["notice_text"]), 10.5)

    def add_section_heading(self, q_type: str, items: list[PreparedQuestion], paper_type: str, chinese_index: int, custom_labels: dict[str, str] | None = None) -> None:
        count = len(items)
        section_score = format_paper_score(sum(item.score for item in items))
        scores = {item.score for item in items}
        unit_text = f"每小题 {next(iter(scores))} 分，" if len(scores) == 1 else ""
        label = (MATERIAL_GROUP_LABEL if q_type == MATERIAL_GROUP_SECTION else
                 TYPE_LABELS.get(q_type, (custom_labels or {}).get(q_type, q_type)))
        if paper_type == "quiz":
            heading = label
        else:
            numerals = "一二三四五六七八九十"
            prefix = numerals[chinese_index - 1] if 0 < chinese_index <= len(numerals) else str(chinese_index)
            if q_type == "experimental":
                heading = f"{prefix}、{label}：共 {count} 项实验，合计 {section_score} 分。"
            else:
                heading = f"{prefix}、{label}：本题共 {count} 小题，{unit_text}共 {section_score} 分。"
        p = self.doc.add_paragraph()
        p.paragraph_format.keep_with_next = True
        details = {
            "single_choice": "每题选择一项。",
            "multi_choice": "每题选出所有符合题意的选项。",
            "mtf": "按顺序为各陈述填写 T 或 F。",
            "detailed_answer": "解答应写出文字说明、证明过程或演算步骤。",
            "experimental": FORM_RULES["experimental"],
            MATERIAL_GROUP_SECTION: "阅读材料后完成各小题。",
        }
        if paper_type != "quiz" and q_type in details:
            heading = f"{heading} {details[q_type]}"

        p.paragraph_format.space_before = Pt(4)
        p.paragraph_format.space_after = Pt(2)
        run = p.add_run(heading)
        self._style_run(run, SECTION_FONT_SIZE, bold=True, title=True)

    def add_shared_material(self, material: dict, uploads_dir: str | Path | None, first_number: int) -> None:
        heading = self.doc.add_paragraph()
        heading.paragraph_format.space_before = Pt(6)
        heading.paragraph_format.space_after = Pt(3)
        heading.paragraph_format.keep_with_next = True
        title = format_material_title(material, first_number)
        self._style_run(heading.add_run(title), BODY_FONT_SIZE, bold=True)
        content = material["content"]
        if content:
            paths = _resolve_image_paths((path for _, _, path in image_reference_spans(content)), uploads_dir)
            body = self.doc.add_paragraph()
            self._add_content_blocks(body, content, images=paths,
                                     image_layouts=normalize_image_layouts(material["image_layouts"], content))

    @staticmethod
    def _attach_bare_label(paragraph, label):
        """A separate label before a figure/table belongs with the following block."""
        if (paragraph.text.strip() == label
                and not paragraph._p.xpath(".//w:drawing | .//m:oMath | .//w:object")):
            paragraph.paragraph_format.keep_with_next = True

    def _usable_page_width_inches(self) -> float:
        section = self.doc.sections[0]
        usable_width = (
            section.page_width - section.left_margin - section.right_margin
        )
        return max(0.1, float(usable_width) / float(Inches(1)))

    def _usable_page_height_inches(self) -> float:
        section = self.doc.sections[0]
        usable_height = (
            section.page_height - section.top_margin - section.bottom_margin
        )
        return max(0.1, float(usable_height) / float(Inches(1)))

    def _detached_figure_width(
        self,
        question: dict,
        *,
        align: str,
        image_count: int,
    ) -> float:
        available_width = self._usable_page_width_inches()
        if align == "right":
            return min(WORD_RIGHT_FIGURE_MAX_WIDTH_INCHES, available_width)

        figure_size = str(question.get("figure_size") or "auto").strip()
        if figure_size == "auto":
            requested_width = (
                WORD_AUTO_SINGLE_FIGURE_WIDTH_INCHES
                if image_count == 1
                else WORD_AUTO_MULTI_FIGURE_WIDTH_INCHES
            )
        else:
            requested_width = WORD_FIGURE_SIZE_WIDTHS_INCHES.get(
                figure_size,
                WORD_AUTO_SINGLE_FIGURE_WIDTH_INCHES
                if image_count == 1
                else WORD_AUTO_MULTI_FIGURE_WIDTH_INCHES,
            )
        return min(requested_width, available_width)

    def _detached_figure_height(self, question: dict) -> float:
        figure_size = str(question.get("figure_size") or "auto").strip()
        requested_height = WORD_FIGURE_SIZE_HEIGHTS_INCHES.get(
            figure_size,
            WORD_AUTO_FIGURE_MAX_HEIGHT_INCHES,
        )
        return min(requested_height, self._usable_page_height_inches())

    @staticmethod
    def _fit_image_dimensions(
        path: Path,
        *,
        max_width: float,
        max_height: float,
    ) -> tuple[float, float]:
        from PIL import Image

        with Image.open(path) as image:
            ratio = image.width / max(image.height, 1)
        width = min(max_width, max_height * ratio)
        return width, width / max(ratio, 0.01)

    def _detached_figure_block_height(
        self,
        paths: list[Path],
        *,
        max_width: float,
        max_height: float,
    ) -> float:
        """Estimate the inline image rows added below a question, in inches."""

        available_width = self._usable_page_width_inches()
        total_height = 0.0
        row_width = 0.0
        row_height = 0.0
        for path in paths:
            width, height = self._fit_image_dimensions(
                path,
                max_width=max_width,
                max_height=max_height,
            )
            if row_width > 0 and row_width + width > available_width:
                total_height += row_height
                row_width = 0.0
                row_height = 0.0
            row_width += width
            row_height = max(row_height, height)
        return total_height + row_height

    def _add_floating_right_image(
        self,
        paragraph,
        path: Path,
        max_width: float = WORD_RIGHT_FIGURE_MAX_WIDTH_INCHES,
        max_height: float = WORD_AUTO_FIGURE_MAX_HEIGHT_INCHES,
    ) -> bool:
        """
        在 Word 题干段落首行插入原生【四周型右侧文字环绕】插图 (Square Text Wrap)。
        文字可享受 75%+ 的完整宽度空间并于插图左侧自然环绕下流，完全避免无边框表格容器截断。
        """
        try:
            width, height = self._fit_image_dimensions(
                path,
                max_width=max_width,
                max_height=max_height,
            )
            run = paragraph.add_run()
            shape = run.add_picture(
                word_source(path, self.printed_labels),
                width=Inches(width),
                height=Inches(height),
            )
            self._record_image_width(path, width)
            inline = shape._inline
            cx = inline.extent.cx
            cy = inline.extent.cy
            doc_pr = inline.docPr
            doc_id = doc_pr.id
            name = doc_pr.name
            graphic_xml = inline.graphic.xml

            anchor_xml = f'''<wp:anchor {nsdecls('wp', 'r', 'a', 'pic', 'c')}
                distT="36000" distB="36000" distL="144000" distR="36000" simplePos="0" relativeHeight="251658240"
                behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">
                <wp:simplePos x="0" y="0"/>
                <wp:positionH relativeFrom="margin">
                    <wp:align>right</wp:align>
                </wp:positionH>
                <wp:positionV relativeFrom="paragraph">
                    <wp:align>top</wp:align>
                </wp:positionV>
                <wp:extent cx="{cx}" cy="{cy}"/>
                <wp:effectExtent l="0" t="0" r="0" b="0"/>
                <wp:wrapSquare wrapText="both"/>
                <wp:docPr id="{doc_id}" name="{name}"/>
                <wp:cNvGraphicFramePr>
                    <a:graphicFrameLocks {nsdecls('a')} noChangeAspect="1"/>
                </wp:cNvGraphicFramePr>
                {graphic_xml}
            </wp:anchor>'''

            anchor_node = parse_xml(anchor_xml)
            inline.getparent().replace(inline, anchor_node)
            return True
        except Exception:
            return False

    def add_question(self, item: PreparedQuestion, number: int) -> None:
        experimental = item.question.get("question_type") == "experimental"
        align = item.question.get("figure_align") or "right"
        usable_images = [path for path in item.images if path.exists()]
        image_layouts = normalize_image_layouts(item.question.get("image_layouts", {}), item.question.get("content", ""))
        preserve_inline_images = bool(IMAGE_PATTERN.search(item.stem))
        stem_image_names = {
            Path(match.group("path")).name
            for match in IMAGE_PATTERN.finditer(item.stem)
        }
        choice_image_names = {
            Path(match.group("path")).name
            for choice in [*item.choices, *(body for _, body in item.mtf_statements)]
            for match in IMAGE_PATTERN.finditer(choice)
        }
        anchored_names = stem_image_names | choice_image_names
        inline_images = [path for path in usable_images if path.name in stem_image_names]
        tail_names = set()
        if not item.mtf_statements and not experimental:
            _, tail = split_image_anchors(item.question.get('content', ''))
            if not _tail_has_explicit_width(tail, image_layouts):
                tail_names = {Path(m.group("path")).name for m in IMAGE_PATTERN.finditer(tail)}
        detached_images = [path for path in usable_images if path.name not in anchored_names or path.name in tail_names]
        if len(detached_images) > 1 and align == "right":
            align = "center"
        detached_width = self._detached_figure_width(
            item.question,
            align=align,
            image_count=len(detached_images),
        )
        detached_height = self._detached_figure_height(item.question)
        detached_block_height = 0.0
        if detached_images and align in {"bottom_left", "center", "bottom_right"}:
            try:
                detached_block_height = self._detached_figure_block_height(
                    detached_images,
                    max_width=detached_width,
                    max_height=detached_height,
                )
            except Exception:
                detached_block_height = detached_height
        if detached_images and align == "right" and len(detached_images) == 1:
            p = self.doc.add_paragraph()
            self._format_question_paragraph(p, number)
            # 在题干段落首行嵌入四周型右侧文字环绕插图，彻底取消表格容器
            self._add_floating_right_image(
                p,
                detached_images[0],
                max_width=detached_width,
                max_height=detached_height,
            )
            # single_paragraph=True 确保全文在同一个 Word 段落中，使文字平滑紧贴图片四周型环绕！
            self._add_content_blocks(p, item.stem, single_paragraph=not preserve_inline_images, images=inline_images, image_layouts=image_layouts)
        else:
            p = self.doc.add_paragraph()
            self._format_question_paragraph(p, number)
            self._add_content_blocks(p, item.stem, images=inline_images, image_layouts=image_layouts)
            if detached_images:
                fig_p = self.doc.add_paragraph()
                fig_p.alignment = {
                    "bottom_left": WD_ALIGN_PARAGRAPH.LEFT,
                    "bottom_right": WD_ALIGN_PARAGRAPH.RIGHT,
                }.get(align, WD_ALIGN_PARAGRAPH.CENTER)
                for path in detached_images:
                    self._add_image(
                        fig_p,
                        path,
                        max_width=detached_width,
                        max_height=detached_height,
                    )

        if item.choices:
            self.add_choices(item.choices, images=usable_images, image_layouts=image_layouts)
        statements = [text for _, text in item.mtf_statements]
        if len(statements) == 4 and all(IMAGE_PATTERN.fullmatch(text.strip()) for text in statements):
            # Four graph judgements share a two-by-two figure panel. Labels stay beside the graphs.
            self.add_choices(statements, images=usable_images, image_layouts=image_layouts, graph_panel=True)
        else:
            if statements and self.current_question_id is not None:
                self.diagnostics.choice_columns[str(self.current_question_id)] = 1
            for index, (label, statement) in enumerate(item.mtf_statements):
                self._add_option(label[0], statement, usable_images, image_layouts, statements, index)
        self._attach_bare_label(p, f"{number}.")

        if is_written_question_type(item.question.get("question_type", "single_choice")) and item.solution_space > 0:
            figure_height_cm = detached_block_height * 2.54
            remaining = max(0.0, item.solution_space - figure_height_cm)
            # Exact-height blank paragraphs can flow across pages. Paragraph
            # spacing after one empty paragraph may be discarded or overflow.
            while remaining > 0.001:
                # Match the quarter-centimetre breakpoints used in TeX.
                chunk = min(0.25, remaining)
                spacer = self.doc.add_paragraph()
                spacer.paragraph_format.space_before = Pt(0)
                spacer.paragraph_format.space_after = Pt(0)
                spacer.paragraph_format.line_spacing_rule = WD_LINE_SPACING.EXACTLY
                spacer.paragraph_format.line_spacing = Cm(chunk)
                spacer.paragraph_format.keep_together = False
                spacer.paragraph_format.keep_with_next = False
                spacer.paragraph_format.widow_control = False
                remaining -= chunk

    def _format_question_paragraph(self, paragraph, number: int) -> None:
        paragraph.paragraph_format.left_indent = Cm(0)
        paragraph.paragraph_format.first_line_indent = Cm(0)
        paragraph.paragraph_format.space_before = Pt(3)
        paragraph.paragraph_format.space_after = Pt(1)
        paragraph.paragraph_format.keep_together = False
        run = paragraph.add_run(f"{number}. ")
        self._style_run(run, BODY_FONT_SIZE)

    def _add_content_blocks(
        self,
        first_paragraph,
        content: str,
        parent=None,
        single_paragraph: bool = False,
        images: list[Path] | None = None,
        image_layouts: dict | None = None,
        list_depth: int = 0,
        list_kind_depths: tuple[int, int] = (0, 0),
    ) -> None:
        segments = _split_content_segments(content)
        paragraph = first_paragraph
        has_output = False
        figure_paragraph = None
        for kind, first_value, second_value in segments:
            if kind != "text":
                figure_paragraph = None
            if kind == "list":
                self._add_latex_list(
                    first_value, parent=parent, depth=list_depth,
                    images=images, image_layouts=image_layouts,
                    kind_depths=list_kind_depths,
                )
                # A block has introduced sibling paragraphs. Subsequent prose
                # must follow them, including with a floating question image.
                single_paragraph = False
                has_output = True
                continue
            if kind == "markdown_table":
                self.add_markdown_table(
                    first_value, parent=parent, images=images,
                    image_layouts=image_layouts,
                )
                single_paragraph = False
                has_output = True
                continue
            if kind == "table":
                self.add_tabular(
                    first_value,
                    second_value,
                    parent=parent,
                    images=images,
                    image_layouts=image_layouts,
                )
                single_paragraph = False
                has_output = True
                continue

            part = first_value
            if has_output:
                if single_paragraph:
                    paragraph.add_run().add_break()
                else:
                    paragraph = parent.add_paragraph() if parent is not None else self.doc.add_paragraph()
                    if list_depth:
                        paragraph.paragraph_format.left_indent = Cm(0.635 * list_depth)
                        paragraph.paragraph_format.first_line_indent = Cm(0)
                    else:
                        paragraph.paragraph_format.first_line_indent = Cm(0.74)
                    paragraph.paragraph_format.space_after = Pt(2)
            if IMAGE_PATTERN.fullmatch(part.strip()):
                paragraph.paragraph_format.first_line_indent = Cm(0)
                paragraph.alignment = WD_ALIGN_PARAGRAPH.CENTER
                figure_paragraph = paragraph
            elif figure_paragraph is not None and re.match(
                r"^[\s*_#【（(\[]*(?:[图圖]|fig(?:ure)?s?\.?)\s*\d", part, re.I
            ):
                # One bitmap can carry several numbered or bilingual captions.
                if figure_paragraph is not paragraph:
                    figure_paragraph.paragraph_format.keep_with_next = True
                paragraph.paragraph_format.keep_together = True
                figure_paragraph = paragraph
            else:
                figure_paragraph = None
            self.add_mixed(paragraph, part, images=images, image_layouts=image_layouts)
            has_output = True

    def _new_list_numbering(self, environment: str, depth: int, kind_depth: int) -> int:
        """Create a fresh native sequence; Word templates otherwise continue it."""
        numbering = self.doc.part.numbering_part.element
        # LaTeX's enumerate and itemize counters nest independently. An
        # enumerate inside itemize still starts with decimal markers.
        shift = (kind_depth - depth) % 4
        key = (environment, shift)
        abstract_id = self._list_abstract_ids.get(key)
        if abstract_id is None:
            abstract_id = max((int(node.get(qn("w:abstractNumId")))
                               for node in numbering.findall(qn("w:abstractNum"))), default=-1) + 1
            abstract = OxmlElement("w:abstractNum")
            abstract.set(qn("w:abstractNumId"), str(abstract_id))
            multilevel = OxmlElement("w:multiLevelType")
            multilevel.set(qn("w:val"), "multilevel")
            abstract.append(multilevel)
            formats = ("decimal", "lowerLetter", "lowerRoman", "upperLetter")
            bullets = ("•", "–", "∗", "·")
            for level in range(9):
                node = OxmlElement("w:lvl")
                node.set(qn("w:ilvl"), str(level))
                placeholder = f"%{level + 1}"
                format_index = (level + shift) % 4
                label = f"({placeholder})" if format_index == 1 else placeholder + "."
                for tag, value in (
                    ("start", "1"),
                    ("numFmt", "bullet" if environment == "itemize" else formats[format_index]),
                    ("lvlText", bullets[format_index] if environment == "itemize" else label),
                    ("suff", "tab"), ("lvlJc", "left"),
                ):
                    child = OxmlElement("w:" + tag)
                    child.set(qn("w:val"), value)
                    node.append(child)
                p_pr = OxmlElement("w:pPr")
                tabs = OxmlElement("w:tabs")
                tab = OxmlElement("w:tab")
                tab.set(qn("w:val"), "num")
                tab.set(qn("w:pos"), str((level + 1) * 360))
                tabs.append(tab)
                p_pr.append(tabs)
                indent = OxmlElement("w:ind")
                indent.set(qn("w:left"), str((level + 1) * 360))
                indent.set(qn("w:hanging"), "360")
                p_pr.append(indent)
                node.append(p_pr)
                abstract.append(node)
            first_num = numbering.find(qn("w:num"))
            if first_num is None:
                numbering.append(abstract)
            else:
                first_num.addprevious(abstract)
            self._list_abstract_ids[key] = abstract_id
        num = numbering.add_num(abstract_id)
        num.add_lvlOverride(ilvl=depth).add_startOverride(1)
        return num.numId

    def _add_latex_list(
        self, block: LatexList, *, parent=None, depth: int = 0,
        images: list[Path] | None = None, image_layouts: dict | None = None,
        kind_depths: tuple[int, int] = (0, 0),
    ) -> None:
        if depth > 8:
            raise WordExportError("Word 列表嵌套超过 9 层，无法保留原生编号。")
        kind_index = 0 if block.environment == "enumerate" else 1
        num_id = self._new_list_numbering(block.environment, depth, kind_depths[kind_index])
        nested_depths = tuple(value + (index == kind_index)
                              for index, value in enumerate(kind_depths))
        target = parent if parent is not None else self.doc
        for item in block.items:
            paragraph = target.add_paragraph()
            paragraph.paragraph_format.space_after = Pt(2)
            if item.label is None:
                num_pr = paragraph._p.get_or_add_pPr().get_or_add_numPr()
                num_pr.get_or_add_ilvl().val = depth
                num_pr.get_or_add_numId().val = num_id
            else:
                # Explicit TeX labels replace the marker without advancing
                # enumerate's counter, so these items have no automatic numPr.
                paragraph.paragraph_format.left_indent = Cm(0.635 * (depth + 1))
                paragraph.paragraph_format.first_line_indent = Cm(-0.635)
                self.add_mixed(paragraph, item.label)
                paragraph.add_run("\t")
            self._add_content_blocks(
                paragraph, item.content, parent=parent, images=images,
                image_layouts=image_layouts, list_depth=depth + 1,
                list_kind_depths=nested_depths,
            )

    def _record_table_widths(self, widths):
        if self.current_question_id is not None:
            total = sum(widths)
            columns = [width / total for width in widths]
            self.diagnostics.table_widths.setdefault(str(self.current_question_id), []).append(columns)

    def _record_image_width(self, path, width):
        if self.current_question_id is not None:
            self.diagnostics.image_widths.setdefault(str(self.current_question_id), {})[path.name] = round(width * 2.54, 3)

    def _add_image(
        self,
        paragraph,
        path: Path,
        max_width: float,
        max_height: float | None = None,
    ) -> None:
        try:
            run = paragraph.add_run()
            width = max_width
            height = None
            if max_height is not None:
                width, height = self._fit_image_dimensions(
                    path,
                    max_width=max_width,
                    max_height=max_height,
                )
            if height is None:
                run.add_picture(word_source(path, self.printed_labels), width=Inches(width))
            else:
                run.add_picture(word_source(path, self.printed_labels), width=Inches(width), height=Inches(height))
            self._record_image_width(path, width)
        except Exception:
            self.diagnostics.missing_images += 1
            self.diagnostics.warnings.append(f"插图无法写入：{path.name}")

    def _add_option(self, letter, text, images, image_layouts, options, index):
        paragraph = self.doc.add_paragraph()
        self._style_run(paragraph.add_run(f"{letter}.\t"), BODY_FONT_SIZE)
        self._add_content_blocks(paragraph, text, images=images, image_layouts=image_layouts)
        _format_option(paragraph)
        self._attach_bare_label(paragraph, f"{letter}.")
        # Keep short prose choices in pairs, so a page break can fall between B and C.
        # Long answers, tables and illustrated choices retain their normal flow.
        def short_choice(value):
            return len(value) <= 150 and all(token not in value for token in ("![", "\n", "|", r"\begin{"))
        if short_choice(text):
            paragraph.paragraph_format.keep_together = True
            if len(options) == 4 and index in (0, 2) and short_choice(options[index + 1]):
                paragraph.paragraph_format.keep_with_next = True
        # An option may contain several paragraphs, a figure, or a native
        # table. Only indent prose directly following its label.
        for node in paragraph._p.itersiblings():
            if node.tag != qn("w:p") or node.xpath("./w:pPr/w:numPr | .//w:drawing"):
                continue
            continuation = Paragraph(node, self.doc).paragraph_format
            continuation.left_indent = Emu(OPTION_INSET + OPTION_HANG)
            continuation.first_line_indent = Pt(0)

    def add_choices(self, choices: list[str], *, images: list[Path] | None = None,
                    image_layouts: dict | None = None, graph_panel=False) -> None:
        plain_lengths = [len(re.sub(r"\\[A-Za-z]+|[{}$\\]", "", IMAGE_PATTERN.sub("", value))) for value in choices]
        max_length = max(plain_lengths, default=0)
        columns = 4 if len(choices) <= 4 and max_length <= 10 else 2 if max_length <= 24 else 1
        compact_images = len(choices) == 4 and all(
            IMAGE_PATTERN.fullmatch(value.strip()) for value in choices
        ) and not any(
            (image_layouts or {}).get(image_key(match.group("path")))
            for value in choices for match in IMAGE_PATTERN.finditer(value)
        )
        widest = max(((image_layouts or {}).get(image_key(image.group("path")), {}).get("width_cm", 0)
                      for choice in choices for image in IMAGE_PATTERN.finditer(choice)), default=0)
        if widest:
            columns = min(columns, 4 if widest <= 3.3 else 2 if widest <= 7.5 else 1)
        if graph_panel:
            columns = min(columns, 2)
        limits = (5.5, 5.5) if graph_panel else COMPACT_CHOICE_IMAGE_SIZE_CM if compact_images else None
        if any(find_markdown_tables(text) or r"\begin{tabular}" in text for text in choices):
            columns = 1
        if self.current_question_id is not None:
            self.diagnostics.choice_columns[str(self.current_question_id)] = columns
        if columns == 1 and not any(IMAGE_PATTERN.fullmatch(text.strip()) for text in choices):
            for index, text in enumerate(choices):
                self._add_option(chr(ord("A") + index), text, images, image_layouts, choices, index)
            return
        rows = (len(choices) + columns - 1) // columns
        table = self.doc.add_table(rows=rows, cols=columns)
        table.alignment = WD_TABLE_ALIGNMENT.CENTER
        table.autofit = False
        _set_table_borders(table)
        total_twips = round(self._usable_page_width_inches() * 1440) - 2 * OPTION_INSET.twips
        width = total_twips // columns
        image_width = width - OPTION_HANG.twips
        _set_table_geometry(table, [width] * columns)
        for row_index, row in enumerate(table.rows):
            _prevent_row_split(row)
            for col_index, cell in enumerate(row.cells):
                _set_cell_width(cell, width)
                _set_cell_margins(cell, 0, 0, 40, 0)
                choice_index = row_index * columns + col_index
                p = cell.paragraphs[0]
                p.paragraph_format.space_after = Pt(0)
                if choice_index >= len(choices):
                    continue
                label = chr(ord("A") + choice_index)
                label_paragraph = p
                if IMAGE_PATTERN.fullmatch(choices[choice_index].strip()):
                    # Inline pictures sit on the text baseline, leaving A/B/C/D
                    # at their bottom. Separate cells give Word/WPS real vertical
                    # centering without a font- or image-height-dependent offset.
                    pair = cell.add_table(rows=1, cols=2)
                    pair.autofit = False
                    _set_table_borders(pair)
                    _set_table_geometry(pair, [OPTION_HANG.twips, max(1, image_width)])
                    _prevent_row_split(pair.rows[0])
                    for part in pair.rows[0].cells:
                        _set_cell_margins(part, 0, 0, 0, 0)
                        part.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
                        part.paragraphs[0].paragraph_format.space_before = Pt(0)
                        part.paragraphs[0].paragraph_format.space_after = Pt(0)
                    cell._tc.remove(p._p)
                    # Word requires a paragraph after a nested table; keep that
                    # structural paragraph from adding a blank line below images.
                    tail = cell.paragraphs[-1]
                    tail.paragraph_format.space_before = Pt(0)
                    tail.paragraph_format.space_after = Pt(0)
                    tail.paragraph_format.line_spacing = Pt(1)
                    label_paragraph = pair.cell(0, 0).paragraphs[0]
                    p = pair.cell(0, 1).paragraphs[0]
                if label_paragraph is p:
                    _format_option(p, in_cell=True)
                run = label_paragraph.add_run(f"{label}." + ("\t" if label_paragraph is p else ""))
                self._style_run(run, BODY_FONT_SIZE)
                self.add_mixed(
                    p, choices[choice_index], BODY_FONT_SIZE,
                    images=images, image_layouts=image_layouts,
                    max_image_width=min(max(0.4, image_width / 1440), limits[0] / 2.54) if limits and not widest else max(0.4, image_width / 1440),
                    max_image_height=limits[1] / 2.54 if limits else WORD_AUTO_FIGURE_MAX_HEIGHT_INCHES,
                )

    def add_markdown_table(
        self,
        source: str,
        parent=None,
        images: list[Path] | None = None,
        image_layouts: dict | None = None,
    ) -> None:
        """Write explicit cells directly, preserving editable formulas and images."""
        parsed = find_markdown_tables(source)
        if len(parsed) != 1:
            return
        spec = parsed[0]
        rows = (spec.header, *spec.rows)
        count = len(spec.header)
        total_width = (max(1, int(parent.width) // 635 - 120)
                       if parent is not None and parent.width is not None else 9000)
        widths = _markdown_column_widths(rows, total_width)
        self._record_table_widths(widths)
        table = (parent.add_table(rows=len(rows), cols=count, width=Inches(total_width / 1440))
                 if parent is not None else self.doc.add_table(rows=len(rows), cols=count))
        table.alignment = WD_TABLE_ALIGNMENT.CENTER
        table.autofit = False
        _set_table_borders(table, "7F7F7F", 5)
        _set_table_geometry(table, widths)
        _repeat_table_header(table.rows[0])
        for row_index, values in enumerate(rows):
            row = table.rows[row_index]
            _prevent_row_split(row)
            for column_index, value in enumerate(values):
                cell = row.cells[column_index]
                cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
                _set_cell_margins(cell, 65, 40, 65, 40)
                paragraph = cell.paragraphs[0]
                paragraph.paragraph_format.space_after = Pt(0)
                paragraph.alignment = {"l": WD_ALIGN_PARAGRAPH.LEFT,
                                       "c": WD_ALIGN_PARAGRAPH.CENTER,
                                       "r": WD_ALIGN_PARAGRAPH.RIGHT}[spec.alignments[column_index]]
                for literal, part in _markdown_cell_parts(normalize_table_cell_math(value)):
                    if literal:
                        self._style_run(paragraph.add_run(part), SMALL_FONT_SIZE)
                    else:
                        self.add_mixed(
                            paragraph, _decode_markdown_cell_pipes(part), SMALL_FONT_SIZE,
                            images=images, image_layouts=image_layouts,
                            max_image_width=max(0.05, (widths[column_index] - 80) / 1440),
                            max_image_height=TABLE_IMAGE_MAX_HEIGHT_CM / 2.54,
                        )
        self._separate_table(parent)

    def _separate_table(self, parent):
        # Consecutive native tables need a separating paragraph. Limit that
        # structural line to 3 points so the next item can use the page.
        spacer = (parent if parent is not None else self.doc).add_paragraph()
        spacer.paragraph_format.space_after = Pt(0)
        spacer.paragraph_format.line_spacing = Pt(3)

    def add_tabular(
        self,
        column_spec: str,
        body: str,
        parent=None,
        images: list[Path] | None = None,
        image_layouts: dict | None = None,
    ) -> None:
        alignments = [char for char in column_spec if char in "lcr"] or ["c"]
        source_rows = [
            [_parse_table_cell(value) for value in row]
            for row in _split_tabular_rows(body)
        ]
        if not source_rows:
            return
        column_count = min(max(1, len(alignments)), 32)
        parsed_rows: list[list[TableCellPlacement]] = []
        for row_index, source_row in enumerate(source_rows):
            placements: list[TableCellPlacement] = []
            start_col = 0
            for source_cell in source_row:
                if start_col >= column_count:
                    if source_cell.text:
                        self.diagnostics.warnings.append(
                            f"表格第 {row_index + 1} 行超出声明列数，末尾内容未写入。"
                        )
                    continue
                colspan = min(source_cell.colspan, column_count - start_col)
                rowspan = min(source_cell.rowspan, len(source_rows) - row_index)
                if colspan != source_cell.colspan or rowspan != source_cell.rowspan:
                    self.diagnostics.warnings.append(
                        f"表格第 {row_index + 1} 行合并范围超界，已限制在表格内。"
                    )
                safe_cell = TableCellSpec(
                    text=source_cell.text,
                    colspan=max(1, colspan),
                    rowspan=max(1, rowspan),
                    alignment=source_cell.alignment,
                )
                placements.append(TableCellPlacement(safe_cell, start_col))
                start_col += safe_cell.colspan
            parsed_rows.append(placements)
        table = (
            parent.add_table(rows=len(parsed_rows), cols=column_count, width=Inches(4.5))
            if parent is not None
            else self.doc.add_table(rows=len(parsed_rows), cols=column_count)
        )
        table.alignment = WD_TABLE_ALIGNMENT.CENTER
        table.autofit = False
        _set_table_borders(table, "7F7F7F", 5)
        if column_count == 3:
            first_column_lengths = [
                len(_clean_plain_text(placement.cell.text))
                for row in parsed_rows
                for placement in row
                if placement.start_col == 0 and placement.cell.colspan == 1
            ]
            later_column_lengths = [
                len(_clean_plain_text(placement.cell.text))
                for row in parsed_rows
                for placement in row
                if placement.start_col > 0
            ]
            use_narrow_first = (
                max(first_column_lengths, default=0) <= 8
                and max(later_column_lengths, default=0) > 8
            )
        else:
            use_narrow_first = False
        column_widths = (
            [1080, 3960, 3960]
            if use_narrow_first
            else [9000 // column_count] * column_count
        )
        self._record_table_widths(column_widths)
        _set_table_geometry(table, column_widths)
        if all(placement.cell.rowspan == 1 for placement in parsed_rows[0]):
            _repeat_table_header(table.rows[0])
        covered: dict[tuple[int, int], tuple[int, int]] = {}
        for row_index, values in enumerate(parsed_rows):
            row = table.rows[row_index]
            _prevent_row_split(row)
            for cell in row.cells:
                cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
                _set_cell_margins(cell, 65, 85, 65, 85)

            for placement in values:
                value = placement.cell
                start_col = placement.start_col
                end_col = start_col + value.colspan - 1
                end_row = row_index + value.rowspan - 1
                rectangle = {
                    (target_row, target_col)
                    for target_row in range(row_index, end_row + 1)
                    for target_col in range(start_col, end_col + 1)
                }
                conflicts = rectangle.intersection(covered)
                if conflicts:
                    if not value.text and rectangle.issubset(covered):
                        continue
                    anchor = covered[next(iter(conflicts))]
                    conflict_cell = table.cell(*anchor)
                    conflict_paragraph = conflict_cell.paragraphs[0]
                    if value.text:
                        conflict_paragraph.add_run().add_break()
                        self.add_mixed(
                            conflict_paragraph,
                            value.text,
                            SMALL_FONT_SIZE,
                            images=images,
                            image_layouts=image_layouts,
                            max_image_width=max(
                                0.5,
                                sum(column_widths[start_col:end_col + 1]) / 1440 - 0.2,
                            ),
                            max_image_height=TABLE_IMAGE_MAX_HEIGHT_CM / 2.54,
                        )
                        self.diagnostics.warnings.append(
                            f"表格第 {row_index + 1} 行合并区域冲突，内容已保留在相邻合并格。"
                        )
                    continue
                cell = table.cell(row_index, start_col)
                if end_col > start_col or end_row > row_index:
                    cell = cell.merge(table.cell(end_row, end_col))
                    for coordinate in rectangle:
                        if coordinate != (row_index, start_col):
                            covered[coordinate] = (row_index, start_col)

                cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
                _set_cell_margins(cell, 65, 85, 65, 85)
                p = cell.paragraphs[0]
                alignment = value.alignment or alignments[min(start_col, len(alignments) - 1)]
                p.alignment = {"l": WD_ALIGN_PARAGRAPH.LEFT, "c": WD_ALIGN_PARAGRAPH.CENTER, "r": WD_ALIGN_PARAGRAPH.RIGHT}[alignment]
                self.add_mixed(
                    p,
                    value.text,
                    SMALL_FONT_SIZE,
                    images=images,
                    image_layouts=image_layouts,
                    max_image_width=max(
                        0.5,
                        sum(column_widths[start_col:end_col + 1]) / 1440 - 0.2,
                    ),
                    max_image_height=TABLE_IMAGE_MAX_HEIGHT_CM / 2.54,
                )
        self._separate_table(parent)

    def _answer_heading(self, text: str) -> None:
        p = self.doc.add_paragraph()
        p.paragraph_format.space_before = Pt(9)
        p.paragraph_format.space_after = Pt(5)
        p.paragraph_format.keep_with_next = True
        self._style_run(p.add_run(text), 12, bold=True)

    def _answer_table(self, numbers: list[int | str], keys: list[str]) -> None:
        self._answer_heading("答案速查表")
        columns = answer_columns(numbers, keys)
        count = (len(keys) + columns - 1) // columns
        table = self.doc.add_table(rows=2 * count, cols=columns + 1)
        for index, row in enumerate(table.rows):
            start = index // 2 * columns
            header = index % 2 == 0
            values = (numbers if header else keys)[start:start + columns]
            for cell, text in zip(row.cells, ["题号" if header else "答案", *values]):
                cell.paragraphs[0].add_run(str(text))
        _format_answer_grid(table, self.layout)
        if note := answer_note(keys):
            p = self.doc.add_paragraph()
            p.paragraph_format.space_before = Pt(4)
            self._style_run(p.add_run(note), BODY_FONT_SIZE)

    def _answer_part(self, item: PreparedQuestion, label: str, text: str, *, keep_next: bool = False) -> None:
        p = self.doc.add_paragraph()
        p.paragraph_format.space_before = Pt(5 if label.endswith("答案") else 1)
        p.paragraph_format.space_after = Pt(1)
        self._style_run(p.add_run(label + "　"), BODY_FONT_SIZE, bold=True)
        first = text.split("\n\n", 1)[0].strip()
        block = first.startswith(("|", "\\begin{")) or IMAGE_PATTERN.fullmatch(first)
        p.paragraph_format.keep_with_next = keep_next or bool(block)
        if IMAGE_PATTERN.fullmatch(first):
            p = self.doc.add_paragraph()
        self._add_content_blocks(
            p, text, images=item.answer_images,
            image_layouts=item.question.get("image_layouts"),
        )

    def add_answers(self, questions: list[PreparedQuestion], numbers: list[int | str], title: str | None,
                    *, include_explanations: bool = True) -> None:
        if not questions:
            return
        if title is not None:
            p = self.doc.add_paragraph()
            p.paragraph_format.page_break_before = True
            p.alignment = WD_ALIGN_PARAGRAPH.CENTER
            p.paragraph_format.space_before = Pt(12)
            p.paragraph_format.space_after = Pt(5)
            p.paragraph_format.keep_with_next = True
            suffix = "参考答案与解析" if include_explanations else "参考答案"
            self._style_run(p.add_run(f"{title} {suffix}"), 16, bold=self.layout["title_bold"], title=True)
        keys = [quick_answer(item.answer) for item in questions]
        self._answer_table(numbers, keys)
        if include_explanations or "见下文" in keys:
            self._answer_heading("答案与解析" if include_explanations else "详细答案")
        for item, number, key in zip(questions, numbers, keys):
            if not include_explanations and key != "见下文":
                continue
            self.current_question_id = item.question.get("id")
            self.printed_labels = item.question.get("_printed_labels", {})
            has_explanation = include_explanations and bool(item.explanation)
            self._answer_part(item, f"{number}. 答案", item.answer or key, keep_next=has_explanation)
            if has_explanation:
                self._answer_part(item, "解析", item.explanation)
        self.current_question_id = None

    def save_bytes(self) -> bytes:
        properties = self.doc.core_properties
        properties.title = "生物竞赛试卷"
        properties.subject = "生物竞赛试卷"
        properties.author = "BioBank"
        properties.keywords = "生物竞赛, 试卷, OMML, 可编辑公式"
        output = BytesIO()
        if self.math_font == "Noto Sans Math" and self.diagnostics.native_formulas:
            _embed_noto_math(self.doc)
        self.doc.save(output)
        return output.getvalue()


def format_original_word(data: bytes) -> bytes:
    """Style Pandoc's editable source-paper output while retaining its native runs and media."""
    document = Document(BytesIO(data))
    layout = normalize_paper_layout({}, "exam")
    for section in document.sections:
        section.page_width, section.page_height = Cm(21), Cm(29.7)
        section.top_margin = section.bottom_margin = Cm(2)
        section.left_margin = section.right_margin = Cm(2)
    for style_name in ("Normal", "Body Text", "First Paragraph", "Compact", "Caption",
                       "Title", "Heading 1", "Heading 2", "Heading 3"):
        if style_name not in document.styles:
            continue
        style = document.styles[style_name]
        heading = style_name in {"Title", "Heading 1", "Heading 2", "Heading 3"}
        cjk = layout["title_font"] if heading else layout["body_font"]
        _set_rfonts(style._element.get_or_add_rPr(), cjk, layout["latin_font"])
        size = {"Title": 18, "Heading 1": 18, "Heading 2": 13, "Heading 3": 11}.get(style_name, BODY_FONT_SIZE)
        if style_name in ("Title", "Heading 1"):
            style.font.bold = layout["title_bold"]
        style.font.size = Pt(size)
        style.font.color.rgb = RGBColor(0, 0, 0)
        style.paragraph_format.space_before = Pt(4 if heading else 0)
        style.paragraph_format.space_after = Pt(3 if heading else 1)
        style.paragraph_format.line_spacing = Pt(max(BODY_LINE_HEIGHT, size + 4))
        style.paragraph_format.line_spacing_rule = WD_LINE_SPACING.AT_LEAST
        if not heading:
            style.paragraph_format.widow_control = False
            style.paragraph_format.keep_together = False
            style.paragraph_format.keep_with_next = False
    if document.paragraphs:
        document.paragraphs[0].alignment = WD_ALIGN_PARAGRAPH.CENTER
        for run in document.paragraphs[0].runs:
            run.bold = layout["title_bold"]
    if any(p.text == "答案速查表" for p in document.paragraphs):
        for table in document.tables:
            if (len(table.columns) >= 2 and len(table.rows) >= 2 and len(table.rows) % 2 == 0 and
                    all(row.cells[0].text == ("题号" if i % 2 == 0 else "答案")
                        for i, row in enumerate(table.rows))):
                _format_answer_grid(table, layout)
    for paragraph in document.paragraphs:
        if paragraph.text == "参考答案与解析":
            break
        if paragraph.text.startswith("题号 ") or paragraph.text in ("答案", "解析"):
            paragraph.paragraph_format.keep_with_next = True
            continue
        # Pandoc often splits the separator from "A．" into the next run.
        # Edit the text nodes in place so drawings and OMML in the run survive.
        if re.match(r"^[A-Z]． ", paragraph.text):
            nodes = paragraph._p.xpath("./w:r/w:t")
            if not nodes or not re.match(r"^[A-Z]．", nodes[0].text or ""):
                continue
            prefix = nodes[0]
            tail = prefix.text[2:]
            prefix.text = prefix.text[0] + "."
            tab = OxmlElement("w:tab")
            prefix.addnext(tab)
            if tail:
                if tail[1:]:
                    remaining = OxmlElement("w:t")
                    remaining.set(qn("xml:space"), "preserve")
                    remaining.text = tail[1:]
                    tab.addnext(remaining)
            elif len(nodes) > 1:
                nodes[1].text = (nodes[1].text or "").removeprefix(" ")
            paragraph.runs[0].bold = False
            _format_option(paragraph)
    _configure_math_font(document, layout["math_font"])
    document.settings.element.append(OxmlElement("w:doNotAutoCompressPictures"))
    output = BytesIO()
    document.save(output)
    return output.getvalue()


def create_word_bundle_zip(title: str, main_docx_bytes: bytes, ans_docx_bytes: bytes) -> bytes:
    """Create an in-memory ZIP package containing the clean exam DOCX and the answers DOCX."""
    safe_title = re.sub(r'[/\\?%*:|"<>]', "_", title.strip()) or "试卷"
    zip_buffer = BytesIO()
    with zipfile.ZipFile(zip_buffer, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(f"{safe_title}_试题.docx", main_docx_bytes)
        zf.writestr(f"{safe_title}_答案.docx", ans_docx_bytes)
    return zip_buffer.getvalue()


def _with_content_sources_docx_property(data: bytes, notice: str) -> bytes:
    """Set one scoped custom property without resaving Word content or styles."""
    custom_ns = "http://schemas.openxmlformats.org/officeDocument/2006/custom-properties"
    values_ns = "http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"
    rels_ns = "http://schemas.openxmlformats.org/package/2006/relationships"
    types_ns = "http://schemas.openxmlformats.org/package/2006/content-types"
    relationship_type = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/custom-properties"
    content_type = "application/vnd.openxmlformats-officedocument.custom-properties+xml"
    fmtid = "{D5CDD505-2E9C-101B-9397-08002B2CF9AE}"
    property_name = "MathBankContentSources"
    with zipfile.ZipFile(BytesIO(data)) as source:
        relationships = etree.fromstring(source.read("_rels/.rels"))
        candidates = [node for node in relationships if node.get("Type") == relationship_type]
        if len(candidates) > 1:
            raise WordExportError("Word 自定义属性关系不唯一，不能安全附加来源说明。")
        updates = {}
        if candidates:
            relation = candidates[0]
            target = relation.get("Target", "")
            part = posixpath.normpath(target.lstrip("/"))
            if relation.get("TargetMode") == "External" or "\\" in target or ":" in target or part in {".", ".."} or part.startswith("../"):
                raise WordExportError("Word 自定义属性路径无效。")
        else:
            part = "docProps/custom.xml"
            ids = {node.get("Id") for node in relationships}
            number = 1
            while f"rId{number}" in ids:
                number += 1
            etree.SubElement(relationships, f"{{{rels_ns}}}Relationship", Id=f"rId{number}", Type=relationship_type, Target=part)
            updates["_rels/.rels"] = etree.tostring(relationships, encoding="UTF-8", xml_declaration=True, standalone=True)

        if part in source.namelist():
            properties = etree.fromstring(source.read(part))
            if properties.tag != f"{{{custom_ns}}}Properties":
                raise WordExportError("Word 自定义属性结构无效。")
        else:
            properties = etree.Element(f"{{{custom_ns}}}Properties", nsmap={None: custom_ns, "vt": values_ns})
        owned = [node for node in properties if node.get("name") == property_name]
        current = owned[0] if owned else None
        exact = (len(owned) == 1 and len(current) == 1 and current[0].tag == f"{{{values_ns}}}lpwstr"
                 and current[0].text == notice and current.get("fmtid") == fmtid)
        if not exact:
            ids = {node.get("pid") for node in properties if node not in owned}
            pid = current.get("pid") if current is not None else None
            if not pid or not pid.isdigit() or int(pid) < 2 or pid in ids:
                pid = str(max([1, *(int(value) for value in ids if value and value.isdigit())]) + 1)
            if current is None:
                current = etree.SubElement(properties, f"{{{custom_ns}}}property")
            for duplicate in owned[1:]:
                properties.remove(duplicate)
            for child in list(current):
                current.remove(child)
            current.set("fmtid", fmtid)
            current.set("pid", pid)
            current.set("name", property_name)
            etree.SubElement(current, f"{{{values_ns}}}lpwstr").text = notice
            updates[part] = etree.tostring(properties, encoding="UTF-8", xml_declaration=True, standalone=True)

        types = etree.fromstring(source.read("[Content_Types].xml"))
        overrides = [node for node in types if node.get("PartName") == "/" + part]
        if not overrides:
            etree.SubElement(types, f"{{{types_ns}}}Override", PartName="/" + part, ContentType=content_type)
            updates["[Content_Types].xml"] = etree.tostring(types, encoding="UTF-8", xml_declaration=True, standalone=True)
        elif overrides[0].get("ContentType") != content_type:
            overrides[0].set("ContentType", content_type)
            updates["[Content_Types].xml"] = etree.tostring(types, encoding="UTF-8", xml_declaration=True, standalone=True)
        if not updates:
            return data
        result = BytesIO()
        with zipfile.ZipFile(result, "w", zipfile.ZIP_DEFLATED) as output:
            output.comment = source.comment
            for info in source.infolist():
                payload = updates.pop(info.filename) if info.filename in updates else source.read(info)
                output.writestr(info, payload, compress_type=zipfile.ZIP_STORED
                                if info.filename.startswith("word/media/") else info.compress_type)
            for name, payload in updates.items():
                output.writestr(name, payload)
        return result.getvalue()


def _split_tabular_rows(body: str) -> list[list[str]]:
    """Split outer table separators while preserving nested TeX and literal source."""
    scan = _mask_literals(body, tex_comments=False)
    rows: list[list[str]] = []
    row: list[str] = []
    cell_parts: list[str] = []
    environments: list[str] = []
    depth = 0
    start = 0
    for token in _TABULAR_TOKEN.finditer(scan):
        edge, environment, brace = token["edge"], token["environment"], token["brace"]
        if edge == "begin":
            environments.append(environment)
        elif edge == "end" and environments and environments[-1] == environment:
            environments.pop()
        elif brace == "{":
            depth += 1
        elif brace == "}":
            depth = max(0, depth - 1)
        elif not (depth or environments) and token.lastgroup in {"row", "cell", "rule"}:
            cell_parts.append(body[start:token.start()])
            start = token.end()
            if token["rule"]:
                continue
            row.append("".join(cell_parts).strip())
            cell_parts.clear()
            if token["row"]:
                if len(row) > 1 or row[0]:
                    rows.append(row)
                row = []
    cell_parts.append(body[start:])
    row.append("".join(cell_parts).strip())
    if len(row) > 1 or row[0]:
        rows.append(row)
    return rows


def _resolve_image_paths(values: Iterable[str], uploads_dir: str | Path | None) -> list[Path]:
    root = Path(uploads_dir) if uploads_dir else None
    paths: list[Path] = []
    seen: set[str] = set()
    for value in values:
        basename = Path(value).name
        if not basename or basename in seen:
            continue
        seen.add(basename)
        candidate = root / basename if root else Path(value)
        if root:
            from mathbank.tiered_storage import hydrate
            hydrate(candidate)
        if candidate.exists():
            paths.append(candidate)
    return paths


def _tail_has_explicit_width(tail, layouts):
    return any("width_cm" in layouts.get(image_key(match.group("path")), {})
               for match in IMAGE_PATTERN.finditer(tail))


def _prepare_question(item: dict, uploads_dir: str | Path | None, *, answers_only: bool = False,
                      include_answers: bool = True, include_explanations: bool = True) -> PreparedQuestion:
    question = dict(item.get("question", {}) or {})
    experimental = question.get("question_type") == "experimental"
    question["content"] = strip_source_attribution_comment(question.get("content", "") or "")
    content = question["content"]
    mtf_statements = []
    if question.get("question_type") == "mtf":
        content, mtf_statements = split_mtf_statements(content)
    choices: list[str] = []
    if not mtf_statements and not experimental:
        anchored, tail = split_image_anchors(content)
        layouts = normalize_image_layouts(question.get("image_layouts", {}), content)
        if not _tail_has_explicit_width(tail, layouts):
            content = anchored
    match = CHOICES_PATTERN.search(content)
    if experimental:
        # Lettered tasks and internal choice blocks stay at their original
        # positions, surrounded by the other parts of the same experiment.
        def inline_choices(match):
            parts = re.split(r"\\item\b", match[1])
            if len(parts) < 2 or len(parts) > 27 or parts[0].strip():
                return match[0]
            return "\n\n".join(f"{chr(65 + i)}． {part.strip()}" for i, part in enumerate(parts[1:]))
        stem = CHOICES_PATTERN.sub(inline_choices, content)
    elif mtf_statements:
        stem = content
    elif match:
        stem = (content[: match.start()] + content[match.end() :]).strip()
        choices = [part.strip() for part in re.split(r"\\item\b", match.group(1)) if part.strip()]
    else:
        stem_lines: list[str] = []
        for line in content.splitlines():
            option = re.match(r"^\s*[-*]?\s*[A-D][\.、]\s*(.*)$", line)
            if option:
                choices.append(option.group(1).strip())
            else:
                stem_lines.append(line)
        stem = "\n".join(stem_lines).strip()
    stem = re.sub(r"\\begin\{tikzpicture\}[\s\S]*?\\end\{tikzpicture\}", "", stem).strip()
    standard, explanation = split_answer(question) if include_answers or answers_only else ("", "")
    answer = question.get("answer_markdown") or "\n\n".join((standard, explanation))
    tikz = r"\\begin\{tikzpicture\}[\s\S]*?\\end\{tikzpicture\}"
    answer_clean = re.sub(tikz, "", standard).strip()
    explanation = re.sub(tikz, "", explanation).strip() if include_explanations else ""
    content_images = [match.group("path") for match in IMAGE_PATTERN.finditer(question["content"])]
    answer_images = [match.group("path") for match in IMAGE_PATTERN.finditer(answer_clean + "\n" + explanation)]
    # image_paths also contains answer assets. Only unreferenced legacy assets
    # may fall back to detached question figures; answer-only assets must not.
    content_image_names = {Path(path).name for _, _, path in image_reference_spans(
        question["content"], local_only=False)}
    answer_image_names = {Path(path).name for _, _, path in image_reference_spans(
        answer, local_only=False)}
    answer_assets = question.get("answer_tikz_assets", [])
    if isinstance(answer_assets, list):
        answer_image_names.update(
            Path(str(asset["image_path"])).name for asset in answer_assets
            if isinstance(asset, dict) and asset.get("image_path")
        )
    answer_only_names = answer_image_names - content_image_names
    stored = question.get("image_paths", [])
    question_images = []
    if isinstance(stored, list):
        question_images.extend(str(value) for value in stored
                               if Path(str(value)).name not in answer_only_names)
    question_images.extend(content_images)
    solution_space = item_solution_space_cm(item, question)
    return PreparedQuestion(
        question=question,
        score=normalize_paper_score(item.get("score", 5)),
        stem=stem,
        choices=choices,
        answer=answer_clean,
        explanation=explanation,
        images=[] if answers_only else _resolve_image_paths(question_images, uploads_dir),
        answer_images=_resolve_image_paths(answer_images, uploads_dir),
        solution_space=solution_space,
        mtf_statements=mtf_statements,
    )


def build_word_document(
    title: str,
    subtitle: str,
    paper_type: str,
    questions_data: list,
    *,
    include_answers: bool = False,
    show_secret: bool = True,
    show_notice: bool = True,
    uploads_dir: str | Path | None = None,
    question_types: list | None = None,
    section_order: list | None = None,
    layout: dict | None = None,
    question_numbers: list[str] | None = None,
    answers_only: bool = False,
    include_explanations: bool = True,
) -> tuple[bytes, dict]:
    """Build an A4 editable DOCX and return bytes plus conversion diagnostics."""
    grouped = (fixed_question_sections(questions_data, question_numbers) if question_numbers is not None
               else paper_question_sections(questions_data, paper_type, question_types, section_order))
    prepared_by_index = {
        placement.index: _prepare_question(
            placement.item, uploads_dir, answers_only=answers_only,
            include_answers=include_answers, include_explanations=include_explanations,
        )
        for section in grouped.values() for placement in section
    }
    prepared = [prepared_by_index[index] for index in range(len(questions_data))]
    diagnostics = WordExportDiagnostics(answer_card_omitted=(paper_type == "exam_19"))
    if diagnostics.answer_card_omitted:
        diagnostics.warnings.append("Word 版本仅导出试卷正文，不包含答题卡。")

    formula_sources: list[str] = []
    for item in prepared:
        if not answers_only:
            formula_sources.extend((item.stem, *item.choices))
            formula_sources.extend(body for _, body in item.mtf_statements)
        if include_answers or answers_only:
            formula_sources.append(item.answer)
            if include_explanations:
                formula_sources.append(item.explanation)
    if not answers_only:
        formula_sources.extend(placement.material["content"] for section in grouped.values()
                               for placement in section if placement.material is not None)
    table_formula_sources: list[str] = []
    for source in formula_sources:
        table_formula_sources.extend(_word_formula_sources(source))
    formulas = _extract_formulas(table_formula_sources)
    converter = PandocOmmlConverter() if formulas else None
    omml_map = converter.convert_many(formulas) if converter else {}
    if formulas and not converter.pandoc_path:
        diagnostics.warnings.append("未检测到 Pandoc，公式将尝试转为清晰图片。")
    elif len(omml_map) < len(formulas):
        diagnostics.warnings.append("少数公式无法转为 Word 原生公式，已尝试清晰图片兜底。")

    single_form = single_paper_form(questions_data)
    builder = WordExamBuilder(omml_map, diagnostics, normalize_paper_layout(layout, paper_type))
    builder.layout = paper_instructions(builder.layout, questions_data)
    if answers_only:
        builder.layout["summary_text"] = ""
    total_score = sum(item.score for item in prepared)
    builder.add_title_block(
        title,
        subtitle,
        len(prepared),
        total_score,
        paper_type,
        show_secret,
        show_notice and not answers_only,
    )

    number_by_object: dict[int, int | str] = {}
    ordered_items: list[PreparedQuestion] = []
    next_number = 1
    section_index = 0
    labels = custom_type_labels(question_types)
    for q_type in paper_type_order(grouped, paper_type, question_types, section_order):
        placements = grouped.get(q_type, [])
        if not placements:
            continue
        items = [prepared_by_index[placement.index] for placement in placements]
        ordered_items.extend(items)
        section_index += 1
        if not single_form and question_numbers is None and not answers_only:
            builder.add_section_heading(q_type, items, paper_type, section_index, labels)
        current = EXAM_19_STARTS.get(q_type, next_number) if paper_type == "exam_19" else next_number
        for placement, item in zip(placements, items):
            number = current if question_numbers is None else question_numbers[placement.index]
            number_by_object[id(item)] = number
            if not answers_only:
                builder.current_question_id = item.question.get("id")
                builder.printed_labels = item.question.get("_printed_labels", {})
                if placement.material is not None:
                    builder.add_shared_material(placement.material, uploads_dir, number)
                builder.add_question(item, number)
            current += 1
        next_number = max(next_number, current)

    if include_answers or answers_only:
        builder.current_question_id = None
        ordered_numbers = [number_by_object[id(item)] for item in ordered_items]
        builder.add_answers(ordered_items, ordered_numbers, None if answers_only else title,
                            include_explanations=include_explanations)

    output = _with_content_sources_docx_property(builder.save_bytes(), content_sources_notice())
    if diagnostics.fallback_formulas:
        diagnostics.warnings.append(f"{diagnostics.fallback_formulas} 处公式以图片保真，不能在 Word 中直接编辑。")
    if diagnostics.failed_formulas:
        diagnostics.warnings.append(f"{diagnostics.failed_formulas} 处公式未能转换，文档中已用红字标出。")
    return output, diagnostics.to_dict()
