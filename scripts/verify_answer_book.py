"""Run python -B -m scripts.verify_answer_book [--print] on synthetic questions."""

import argparse
from io import BytesIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from zipfile import ZipFile
import zlib

from docx import Document
from docx.oxml import OxmlElement
from PIL import Image, ImageDraw

from mathbank.paper_answers import annotate_answer_parts, answer_columns, answer_note, quick_answer, split_answer
from mathbank.word_export_helper import build_word_document, create_word_bundle_zip, format_original_word


def _item(number, kind, answer, **kwargs):
    question = dict(id=number, question_type=kind, content=f"试题正文{number}", answer_markdown=answer, **kwargs)
    return dict(question=question, score=2, solution_space=0)


def _text(raw):
    doc = Document(BytesIO(raw))
    return "\n".join(p.text for p in doc.paragraphs)


def _pairs(raw):
    table = Document(BytesIO(raw)).tables[0]
    pairs = []
    for i in range(0, len(table.rows), 2):
        nums, values = ([cell.text for cell in table.rows[r].cells] for r in [i, i + 1])
        if (nums[0], values[0]) != ("题号", "答案"):
            raise AssertionError((nums, values))
        pairs.extend((k, v) for k, v in zip(nums[1:], values[1:]) if k)
    return pairs


def verify(work: Path, print_files=False):
    check = TestCase()
    answer = "第一步记录初始值。\n\n第二步计算相对变化量。"
    note = "按处理组与对照组的差值计算。"
    img = "![变化图](/static/uploads/result.png)"
    drawing = Image.new("RGB", (480, 135), "white")
    pen = ImageDraw.Draw(drawing)
    pen.line([(10, 5), (10, 125), (472, 125)], fill="black", width=3)
    pen.line([(10, 120), (120, 75), (235, 50), (350, 27), (470, 20)], fill="#356079", width=4)
    drawing.save(work / "result.png")
    archived = [
        dict(number="7", section="实验", answer=answer, analysis=note),
        dict(number="9", answer=answer + "\n\n![变化图](asset:graph)", analysis=note),
        dict(number="10", answer=answer),
    ]
    package = zlib.compress(json.dumps(dict(questions=archived)).encode())
    source = dict(id="source")
    items = [
        _item(1, "mtf", "A T，B T，C F，D F\n\n解析：前两项成立。"),
        _item(2, "multi_choice", "**答案：** A、C\n\n【解析】选项 A 与 C 对应两组数据。"),
        _item(3, "detailed_answer", answer + "\n\n" + note, source_paper=source, original_order=1),
        _item(4, "experimental", answer + "\n\n" + img + "\n\n" + note, source_paper=source, paper_number="9"),
        _item(5, "single_choice", "B\n\n" + img, image_paths=["result.png"]),
        _item(6, "fill_in_blank", r"参考答案：$x^2$" + "\n解析：由 $x$ 的平方得到。"),
        _item(7, "experimental", "| 项目 | 结果 |\n| --- | --- |\n| 甲 | 12 |\n| 乙 | 36 |"),
        _item(8, "single_choice", ""),
    ]
    for row in items[3], items[4]:
        row["question"]["image_paths"] = ["result.png"]
    subjects = [r["question"] for r in items]
    edited = dict(subjects[2], answer_markdown=answer + "\n\n解析：教师修订。")
    whole = dict(subjects[2], original_order=3, answer_markdown=answer)
    seen = []
    annotate_answer_parts(subjects + [edited, whole], lambda pid: seen.append(pid) or package)
    check.assertEqual(seen, ["source"])
    check.assertEqual(split_answer(edited), (answer, "教师修订。"))
    check.assertEqual(split_answer(whole), (answer, ""))
    check.assertEqual(split_answer(subjects[0]), ("TTFF", "前两项成立。"))
    check.assertEqual(split_answer(subjects[1])[0], "A、C")
    check.assertEqual(split_answer(subjects[2]), (answer, note))
    check.assertEqual(split_answer(subjects[3]), (answer + "\n\n" + img, note))
    check.assertEqual(split_answer(subjects[4]), ("B", img))
    check.assertEqual(split_answer(subjects[5]), (r"$x^2$", "由 $x$ 的平方得到。"))
    check.assertEqual(split_answer(dict(question_type="mtf", answer={"A": True, "B": False})), ("TF", ""))
    check.assertEqual(split_answer(dict(question_type="mtf", answer_markdown="TTFF\n\n本题考查分类。解析 A 项的依据。")),
                      ("TTFF", "本题考查分类。解析 A 项的依据。"))
    check.assertEqual(quick_answer("TTFF" * 4), "TTFF" * 4)
    official = [
        _item(10, "mtf", "正式标准答案为 A F、B T、C N、D F。N 项任意作答均算正确。"),
        _item(11, "mtf", "原标准答案：A T，B F，C T，D N。N：表示该选项的任何作答都算正确。"),
        _item(12, "single_choice", "标准答案接受任一选项，B 或 D。"),
        _item(13, "single_choice", "配套答案将此题列为删除题，计 0 分。"),
    ]
    official_keys = ["FTNF", "TFTN", "B 或 D", "删除题（0分）"]
    special, _ = build_word_document("参考答案", "", "quiz", official, answers_only=True,
                                    question_numbers=["10", "11", "12", "13"], include_explanations=False)
    check.assertEqual([k for _, k in _pairs(special)], official_keys)
    check.assertIn("N 表示该项任意作答均得分。", _text(special))
    check.assertEqual(answer_note(["TTFF", "A", "细胞核"]), "")
    check.assertEqual(quick_answer(answer), "见下文")
    check.assertEqual(quick_answer(""), "待补充")
    check.assertEqual(answer_columns(list(range(120)), ["TTFF"] * 120), 10)
    nums = ["15", "原 21", "7", "9", "23", "45", "B-11", "103"]
    options = dict(paper_type="quiz", questions_data=items, show_secret=False,
                   subtitle="第 1 组", uploads_dir=work, question_numbers=nums)
    bare, plain_report = build_word_document("生物学练习 · 参考答案", answers_only=True,
                                              include_explanations=False, **options)
    rich, rich_report = build_word_document("生物学练习 · 参考答案与解析", answers_only=True, **options)
    exam, _ = build_word_document("生物学练习", **options)
    for raw in (bare, rich):
        check.assertNotIn("试题正文", _text(raw))
        check.assertIn("第二步计算", _text(raw))
        check.assertEqual(_pairs(raw), list(zip(nums, ["TTFF", "A、C", "见下文", "见下文",
                                                      "B", "见下文", "见下文", "待补充"])))
        check.assertEqual(Document(BytesIO(raw)).tables[1].cell(2, 1).text, "36")
    for report in (plain_report, rich_report):
        check.assertEqual(report["failed_formulas"] + report["missing_images"], 0)
    check.assertEqual(len(Document(BytesIO(exam)).inline_shapes), 0)
    check.assertIn("试题正文", _text(exam))
    check.assertNotIn("答案速查表", _text(exam))
    check.assertNotIn(note, _text(exam))
    check.assertNotIn(note, _text(bare))
    check.assertNotIn("解析", _text(bare))
    check.assertIn(note, _text(rich))
    check.assertIn("15. 答案　TTFF", _text(rich))
    check.assertEqual(sum(". 答案　" in s for s in _text(rich).splitlines()), len(items))
    check.assertEqual(len(Document(BytesIO(bare)).inline_shapes), 1 + plain_report["fallback_formulas"])
    check.assertEqual(len(Document(BytesIO(rich)).inline_shapes), 2 + rich_report["fallback_formulas"])
    with ZipFile(BytesIO(create_word_bundle_zip("练习", exam, rich))) as zip_file:
        check.assertEqual(zip_file.namelist(), ["练习_试题.docx", "练习_答案.docx"])
        check.assertEqual(zip_file.read("练习_试题.docx"), exam)
        check.assertEqual(zip_file.read("练习_答案.docx"), rich)
    mixed = [items[2], items[1], items[0]]
    combined, _ = build_word_document("练习", "", "quiz", mixed, include_answers=True)
    check.assertEqual(_pairs(combined), [("1", "A、C"), ("2", "TTFF"), ("3", "见下文")])
    check.assertLess(_text(combined).index("试题正文"), _text(combined).index("答案速查表"))
    keys = ["TTFF", "FTTT", "FFTF", "TFFT"]
    batch = [_item(i, "mtf", keys[i % 4] + "\n\n逐项说明。") for i in range(265)]
    bulk, _ = build_word_document("逐项判断 · 参考答案", "", "quiz", batch,
                                  answers_only=True, include_explanations=False)
    check.assertEqual(_pairs(bulk), [(str(i + 1), keys[i % 4]) for i in range(len(batch))])
    check.assertNotIn("逐项说明", _text(bulk))
    # Pandoc marks the first row of an archive's Markdown table as a
    # repeating header. It must stay paired with just its own answer row.
    source = Document()
    source.add_heading("答案速查表", 2)
    grid = source.add_table(rows=4, cols=2)
    grid.rows[0]._tr.get_or_add_trPr().append(OxmlElement("w:tblHeader"))
    for row, label in zip(grid.rows, ["题号", "答案"] * 2):
        row.cells[0].text = label
    original = BytesIO()
    source.save(original)
    formatted = Document(BytesIO(format_original_word(original.getvalue()))).tables[0]
    check.assertFalse(formatted._tbl.xpath(".//w:tblHeader"))
    check.assertEqual([r.cells[0].paragraphs[0].paragraph_format.keep_with_next
                       for r in formatted.rows], [True, False] * 2)
    if print_files:
        import pymupdf
        from mathbank.office_pdf import review_pdfs

        for name, doc, pdf in zip(("answers", "analysis", "large"), (bare, rich, bulk),
                                  review_pdfs([bare, rich, bulk]), strict=True):
            (work / (name + ".docx")).write_bytes(doc)
            (work / (name + ".pdf")).write_bytes(pdf)
            with pymupdf.open(stream=pdf, filetype="pdf") as pages:
                if name == "large":
                    check.assertGreater(len(pages), 1)
                for index, page in enumerate(pages):
                    text = "".join(page.get_text().split())
                    if name == "large":
                        check.assertGreater(text.count("题号"), 0)
                        check.assertEqual(text.count("题号"), text.count("答案") - text.count("参考答案")
                                          - text.count("答案速查表"))
                    check.assertTrue(text)
                    page.get_pixmap().save(str(work / f"{name}-{index + 1}.png"))
    print("Answer book checks passed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--print", action="store_true")
    args = parser.parse_args()
    with TemporaryDirectory(prefix="biobank-answer-test-") as tmp:
        verify(Path(tmp), args.print)
