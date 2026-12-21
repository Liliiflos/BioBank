"""Run python -B -m scripts.verify_paper_typography. Uses fixture questions only."""

from io import BytesIO
from pathlib import Path
from unittest import TestCase, main
from uuid import UUID
from zipfile import ZipFile

from docx import Document
from docx.oxml.ns import qn
from docx.text.run import Run
from lxml import etree

from mathbank.paper_layout import normalize_paper_layout
from mathbank.markdown_emphasis import emphasis_runs
from mathbank.paper_helper import _paper_font_commands, _paper_header_lines, build_latex_document
from mathbank.word_export_helper import build_word_document


class PaperTypography(TestCase):
    def test_emphasis_in_biology_questions(self):
        content = r"""**学名**与分类

| 类别 | 名称 |
| --- | --- |
| 植物 | *Rosa chinensis* |
| 组合 | *AbC/abc* |

**A．** 灰狼*Canis lupus*和家犬*Canis lupus familiaris*

**B．** *Eucalyptus citriodora* Hook. ex Baker

**C．** ATG***T***AA，$x_1^2 * y$，2*3*4，\*P\*"""
        items = [{"question": {"id": 21, "question_type": "mtf", "content": content,
                               "answer_markdown": "学名为 *Amanita muscaria*。"}}]
        options = dict(title="测验", subtitle="", paper_type="quiz", questions_data=items,
                       include_answers=True)
        tex = build_latex_document(**options)
        raw, report = build_word_document(**options)
        self.assertEqual(report["failed_formulas"], 0)
        doc = Document(BytesIO(raw))
        runs = [Run(r, doc) for r in doc._element.xpath("//w:r[w:t]")]
        italic = [r.text for r in runs if r.italic]
        for name in ("Canis lupus", "Canis lupus familiaris", "Rosa chinensis",
                     "Eucalyptus citriodora", "AbC/abc", "Amanita muscaria"):
            self.assertIn(name, italic)
            self.assertIn(r"\textit{" + name + "}", tex)
        self.assertIn(r"\textbf{学名}", tex)
        self.assertIn(r"ATG\textbf{\textit{T}}AA", tex)
        self.assertTrue(any(r.text == "T" and r.bold and r.italic for r in runs))
        self.assertTrue(any(r.text == "学名" and r.bold for r in runs))
        self.assertIn("$x_1^2 * y$", tex)
        self.assertTrue(doc._element.xpath("//m:sSubSup"))
        for literal in ("2*3*4", "*P*"):
            self.assertIn(literal, tex)
            self.assertIn(literal, "".join(r.text for r in runs))
        self.assertEqual(items[0]["question"]["content"], content)

    def test_literal_star_boundaries(self):
        source = (r"2*3*4 a*b*c \*a\* *0.05* *** $*x*$ \(*y*\) "
                  r"\verb|*literal*| `*code*` [*link*](dest) ![*image*](img) "
                  r"<sup>*</sup><sub>2</sub> *unpaired")
        self.assertEqual(list(emphasis_runs(source)), [(source, 0)])

    def test_layout(self):
        for kind in ("quiz", "exam", "exam_19"):
            defaults = normalize_paper_layout(None, kind)
            self.assertEqual(defaults["body_font"], "SimSun")
            self.assertEqual(defaults["title_font"], "方正小标宋_GBK")
            self.assertEqual(defaults["latin_font"], "Times New Roman")
            self.assertEqual(defaults["math_font"], "Cambria Math")
            self.assertIs(defaults["title_bold"], False)
        for bad in ({"math_font": "other"}, {"title_bold": "false"}, {"title_bold": 1}):
            with self.assertRaises(ValueError):
                normalize_paper_layout(bad, "exam")

    def test_paper(self):
        content = r"""中英文 Test $x^2 + \frac{\alpha}{2} = \sqrt{y}$

| 孵化温度（℃） | 入孵卵数 | 卵重 | 孵化期 |
| --- | --- | --- | --- |
| 24 | 18 | 27.23 ± 1.47（18.56～36.07） | 74.3 ± 0.54（71～78） |
| 28 | 16 | 28.72 ± 1.11（23.50～37.43） | 48.4 ± 0.58（46～53） |

A. 24
B. 28
C. 30
D. 32"""
        items = [{"question": {"id": 9, "question_type": "single_choice", "content": content}}]
        for bold, family in ((False, "Cambria Math"), (True, "Noto Sans Math")):
            layout = normalize_paper_layout({"title_bold": bold, "math_font": family}, "quiz")
            commands = "\n".join(_paper_font_commands(layout))
            self.assertIn(r"\setmathfont{" + family + "}", commands)
            headers = _paper_header_lines(layout, "模拟试卷", "", 1, 5, False, False)
            self.assertIn(r"\bfseries" if bold else r"\mdseries", headers[0])
            raw, report = build_word_document("模拟试卷", "", "quiz", items, layout=layout)
            self.assertEqual(report["failed_formulas"], 0)
            self.assertGreater(report["native_formulas"], 0)
            self.assertEqual(report["choice_columns"]["9"], 4)
            widths, = report["table_widths"]["9"]
            self.assertAlmostEqual(sum(widths), 1)
            self.assertGreater(widths[2], widths[0])
            self.assertGreater(widths[3], widths[1])
            doc = Document(BytesIO(raw))
            heading = doc.paragraphs[0].runs[0]
            self.assertEqual(heading.bold, bold)
            self.assertEqual(heading.font.size.pt, 18)
            self.assertEqual(heading.font.name, "Times New Roman")
            self.assertEqual(heading._r.rPr.rFonts.get(qn("w:eastAsia")), "方正小标宋_GBK")
            self.assertEqual(doc.settings.element.find(".//" + qn("m:mathFont")).get(qn("m:val")), family)
            self.assertFalse(doc._element.xpath("//m:r/w:rPr/w:rFonts[@w:ascii='Times New Roman']"))
            with ZipFile(BytesIO(raw)) as package:
                face = "word/fonts/NotoSansMath.odttf"
                self.assertEqual(face in package.namelist(), family == "Noto Sans Math")
                if face in package.namelist():
                    table = etree.fromstring(package.read("word/fontTable.xml"))
                    key = UUID(table.find(".//" + qn("w:embedRegular")).get(qn("w:fontKey")))
                    data = bytearray(package.read(face))
                    for i, byte in enumerate(key.bytes[::-1] * 2):
                        data[i] ^= byte
                    source = Path(__file__).resolve().parents[1] / "static/lib/noto-math/NotoSansMath-Regular.ttf"
                    self.assertEqual(bytes(data), source.read_bytes())


if __name__ == "__main__":
    main()
