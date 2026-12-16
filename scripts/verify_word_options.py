"""Run python -m scripts.verify_word_options to check editable option layout."""

from io import BytesIO
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from unittest import TestCase

from docx import Document
from docx.enum.text import WD_LINE_SPACING
from docx.shared import Cm
import pymupdf

from mathbank.bio_paper import image_ids, question_parts, read_paper_package, replace_images
from mathbank.office_pdf import _convert, _find_writer
from mathbank.word_export_helper import build_word_document, format_original_word


def fixture(year, numbers, folder):
    base = Path(__file__).resolve().parents[2] / "examples" / "chsbo-full"
    package = read_paper_package((base / f"chsbo-{year}-full.biobank.json").read_bytes())
    by_number = {int(q["number"]): q for q in package.questions}
    questions = [by_number[n] for n in numbers]
    for q in questions:
        content = question_parts(q)[0]
        paths = {}
        for key in image_ids(content):
            image = package.images[key]
            paths[key] = key + image.extension
            (folder / paths[key]).write_bytes(image.data)
        q["content"] = replace_images(content, paths)
    return questions


def verify():
    check = TestCase()
    # Real short, medium and long options, plus a long MTF with an equation.
    with TemporaryDirectory(prefix="biobank-word-options-") as path:
        folder = Path(path)
        questions = fixture(2020, [3, 2, 5], folder) + fixture(2026, [45], folder)
        data = [{"question": q} for q in questions]
        raw, diagnostics = build_word_document("联赛选项排版", "", "exam", data,
                                               show_secret=False, uploads_dir=folder)
        graphs = fixture(2025, [53], folder)[0]
        graphs["id"] = 53
        panel, report = build_word_document("联赛图形判断", "", "exam", [{"question": graphs}],
                                            show_secret=False, uploads_dir=folder)
        panel_doc = Document(BytesIO(panel))
        check.assertEqual(len(panel_doc.inline_shapes), 4)
        check.assertEqual(len(panel_doc.tables[0].rows), 2)
        check.assertEqual(len(panel_doc.tables[0].columns), 2)
        widths = list(report["image_widths"]["53"].values())
        check.assertEqual(len(widths), 4)
        check.assertLessEqual(max(widths), 5.5)
    check.assertEqual(diagnostics["failed_formulas"], 0)
    check.assertEqual(diagnostics["missing_images"], 0)
    document = Document(BytesIO(raw))
    check.assertGreaterEqual(len(document.inline_shapes), 1)
    section = document.sections[0]
    check.assertAlmostEqual(section.page_width.cm, 21, places=2)
    check.assertAlmostEqual(section.page_height.cm, 29.7, places=2)
    normal = document.styles["Normal"].paragraph_format
    check.assertEqual(normal.line_spacing_rule, WD_LINE_SPACING.AT_LEAST)
    check.assertEqual(normal.line_spacing.pt, 15.25)
    check.assertIn("NUMPAGES", document._element.xml)
    check.assertEqual([len(table.columns) for table in document.tables], [2, 4])

    def check_indent(p, in_cell=False):
        check.assertRegex(p.text, r"^[A-D]\.\t")
        check.assertFalse(p.runs[0].bold)
        check.assertEqual(p._p.xpath("./w:pPr/w:overflowPunct/@w:val"), ["0"])
        fmt = p.paragraph_format
        check.assertEqual(fmt.first_line_indent.twips, -Cm(.5).twips)
        check.assertEqual(fmt.left_indent.twips, Cm(.5 if in_cell else .75).twips)
        check.assertEqual(fmt.tab_stops[0].position, fmt.left_indent)

    options = [p for p in document.paragraphs if re.match(r"^[A-D]\.", p.text)]
    check.assertEqual(len(options), 8)
    for p in options:
        check_indent(p)
    for table in document.tables:
        for row in table.rows:
            for cell in row.cells:
                check_indent(cell.paragraphs[0], in_cell=True)

    # The archive export uses a separate Pandoc path, which can split the
    # separator into its own run. Preserve question numbers and rich text.
    archive = Document()
    archive.add_paragraph("题号 5")
    for index, option in enumerate(questions[2]["options"]):
        p = archive.add_paragraph()
        p.add_run(option["id"] + "．" + (" " if index % 2 else ""))
        if index % 2 == 0:
            p.add_run(" ")
        p.add_run(option["text"]).italic = True
    buf = BytesIO()
    archive.save(buf)
    restored = Document(BytesIO(format_original_word(buf.getvalue())))
    check.assertEqual(restored.paragraphs[0].text, "题号 5")
    for p, option in zip(restored.paragraphs[1:], questions[2]["options"]):
        check_indent(p)
        check.assertEqual(p.text[3:], option["text"])
        check.assertTrue(p.runs[-1].italic)

    office = _find_writer()
    if office:
        with pymupdf.open(stream=_convert(office, raw), filetype="pdf") as pdf:
            letters = [word[0] * 25.4 / 72 for page in pdf for word in page.get_text("words")
                       if word[4] == "A."]
            check.assertEqual(len(letters), 4)
            for x in letters:
                check.assertAlmostEqual(x, 22.5, delta=.15)
        print("Writer 实测四栏、双栏、单栏和逐项判断首项横坐标均为 22.5 mm")
    print("Word 页幅、动态页数、选项悬挂缩进与原卷富文本校验通过")


if __name__ == "__main__":
    verify()
