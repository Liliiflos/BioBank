"""Scanner key checks with independent source, cart and saved-paper orders."""
from io import BytesIO
import json
from unittest import TestCase
import zlib

from fastapi import HTTPException
from openpyxl import load_workbook
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from mathbank import database as db
from mathbank.mtf_key import export_key
from mathbank.bio_paper import question_parts
from mathbank.question_types import display_answer


def verify():
    check = TestCase()
    engine = create_engine("sqlite://")
    db.Base.metadata.create_all(engine)
    stem = "判断\n\n" + "\n\n".join(f"**{c}．** 陈述" for c in "ABCD")
    def render(answer, kind="mtf", content=stem):
        return display_answer(dict(question_type=kind,content=content,answer_markdown=answer))

    explanation = "\n\nA 项正确，见第 8 题。ATP 与 T、F 的说明。\n![图](/static/uploads/figure.png)"
    labelled = "A T，B T，C F，D F"
    for first in (labelled, "TTFF", "答案：**Ａ Ｔ，Ｂ Ｔ，Ｃ Ｆ，Ｄ Ｆ**。", "t / t / f / f"):
        check.assertEqual(render(first + explanation), "TTFF" + explanation)
    check.assertEqual(render(labelled, "single_choice"), labelled)
    for raw in ("A T，B T，B F，D F", "A T，B F", "A T，C F", "A T，B F。见原题", ""):
        check.assertEqual(render(raw), raw)
    check.assertEqual(render("A F，B T，C F，D F，E F，F T",content="判断"), "FTFFFT")
    source = [
        dict(number="7", question_type="mtf", options=[dict(id=c) for c in "ABCD"],
             answer=dict(D=False, B=True, A=False, C=False)),
        dict(number="23", question_type="mtf", options=[dict(id=c) for c in "ABCDE"],
             answer=dict(A=False, B=True, C=False, D=True, E=False)),
    ]
    for item, expected in zip(source, ("FTFF", "FTFTF")):
        row = dict(item, stem="题面", options=[dict(opt,text="陈述") for opt in item["options"]],
                   analysis="逐项说明")
        for standalone in (True, False):
            check.assertEqual(question_parts(row, standalone=standalone)[1], expected + "\n\n逐项说明")
    with Session(engine) as session:
        session.add_all([
            db.BioSourcePaper(id="orig", title="原卷", source="测试", expected_count=2, digest="test",
                              package=zlib.compress(json.dumps(dict(questions=source)).encode())),
            db.Paper(id=1, title="组卷"),
            db.Question(id=101, content=stem, question_type="mtf", answer_markdown="A T，B F，C F，D F\n\n解析 TTTT"),
            db.Question(id=102, content=stem, question_type="mtf", answer_markdown="答案：f t t f"),
            db.Question(id=103, content=stem, question_type="mtf", answer_markdown="TFT"),
            db.Question(id=104, content=stem, question_type="mtf", answer_markdown="A T B T B F D F"),
            db.Question(id=105, content="选择题", question_type="single_choice", answer_markdown="A"),
            db.Question(id=106, content=stem, question_type="mtf", answer_markdown=""),
        ])
        session.flush()
        session.add_all([db.PaperQuestion(paper_id=1, question_id=101, order_index=2),
                         db.PaperQuestion(paper_id=1, question_id=102, order_index=1)])
        session.commit()

        def compare(payload, answers):
            response = export_key(payload, session)
            check.assertEqual(response.status_code, 200)
            check.assertIn(".xlsx", response.headers["content-disposition"])
            book = load_workbook(BytesIO(response.body))
            check.assertEqual(book.sheetnames, ["Sheet1"])
            sheet = book.active
            check.assertEqual((sheet.max_row, sheet.max_column), (len(answers) + 1, 8))
            check.assertEqual(list(sheet.values), [(None,) * 8] + [
                (n, value, 2, None, 0.2, 1, 2, 0) for n, value in enumerate(answers, 1)])
            check.assertEqual(sheet["B2"].alignment.horizontal, "center")
            check.assertEqual(sheet["A2"].data_type, "n")
            check.assertEqual(sheet["B2"].data_type, "s")

        compare(dict(paperKey="source:orig"), ["FTFF", "FTFTF"])
        compare(dict(paperKey="saved:1"), ["FTTF", "TFFF"])
        compare(dict(questionIds=[101, 102]), ["TFFF", "FTTF"])
        for ids in ([], [101, 101], [True], [103], [104], [101, 105], [106], [999]):
            with check.assertRaises(HTTPException) as err:
                export_key(dict(questionIds=ids), session)
            check.assertIn(err.exception.status_code, {409, 422})
            if ids == [101, 105]:
                check.assertIn("第 2 题", err.exception.detail)
    engine.dispose()
    print("MTF scanner key checks passed.")


if __name__ == "__main__":
    verify()
