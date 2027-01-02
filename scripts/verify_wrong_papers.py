"""Isolated review-paper, cross-student and re-marking regression tests."""
from contextlib import closing
from io import BytesIO
import json
from pathlib import Path
import sqlite3
import tempfile
from unittest import main, TestCase
from unittest.mock import patch
from zipfile import ZipFile
import zlib

from docx import Document
from openpyxl import load_workbook

from mathbank import campus, scanner, scores, wrong_papers
from scripts.verify_scores import sample_bank


def _question(number, key):
    row = dict(number=str(number), stem=f"第 {number} 项内容", score=2,
               options=[dict(id=c, text=c + " 项") for c in "ABCD"],
               analysis=f"解析核对 {number}")
    if len(key) == 4:
        row.update(question_type="mtf", answer={c: v == "T" for c, v in zip("ABCD", key)})
    else:
        row.update(question_type="single_choice", answer=list(key))
    if number in (11, 13):
        row["material_id"] = "shared"
    return row


class WrongPapers(TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        path = Path(folder.name) / "fixture.db"
        sample_bank(path)
        self.keys = ["TFFF", "FTTT", "A", "B"]
        rows = [_question(n, k) for n, k in zip((11, 13, 17, 18), self.keys)]
        blob = dict(paper={"id": "abc"}, questions=rows,
                    materials=[{"id": "shared", "markdown": "阅读共享信息。"}])
        with closing(sqlite3.connect(path)) as db, db:
            db.execute("UPDATE bio_source_papers SET expected_count=4,package=?",
                       (zlib.compress(json.dumps(blob).encode()),))
        swap = patch.object(scores, "DATABASE_FILE", path)
        swap.start()
        self.addCleanup(swap.stop)
        items = [dict(questionType=q["question_type"], questionId=i+10, position=i,
                      number=q["number"], score=2) for i, q in enumerate(rows, 1)]
        students = [
            dict(studentId="one", name="同名", competitionClass="一班", marks=[0, 0, 1, 2],
                 studentNo="001", scan=dict(errorsPerItem=[3, 4, 1, 0], examNo="009", keys=self.keys)),
            dict(studentId="two", name="同名", competitionClass="一班", marks=[2, 2, 0, 2], studentNo="002"),
            dict(studentId="other", name="外班", competitionClass="二班", marks=[0, 2, 2, 2]),
            dict(studentId="full", name="全对", competitionClass="二班", marks=[2, 2, 2, 2]),
            dict(studentId="partial", name="部分", competitionClass="一班", marks=[None, None, 0, None]),
        ]
        exam = dict(id="exam", name="模拟", paperKey="source:abc", paperRevision="first", paperState="current")
        self.details = dict(exam=exam, items=items, scores=students)

    def test_priorities_and_partial_results(self):
        def select(kind):
            return wrong_papers.build_batch(self.details, ["one"], limit=1, priority=kind)["papers"][0]
        errors = select("errors")
        self.assertEqual([item["position"] for item in errors["items"]], [1, 2])
        self.assertTrue(errors["items"][0]["groupSupplement"])
        self.assertFalse(errors["items"][1].get("groupSupplement"))
        loss = select("loss")
        self.assertFalse(loss["items"][0].get("groupSupplement"))
        self.assertTrue(loss["items"][1]["groupSupplement"])
        item = select("class")["items"][0]
        self.assertEqual((item["position"], item["rate"]), (3, 16.6667))
        self.details["scores"][0]["scan"]["errorsPerItem"][0] = None
        fallback = select("errors")
        self.assertEqual(fallback["effectivePriority"], "loss")
        self.assertTrue(fallback["warning"])
        self.assertIsNone(fallback["items"][0]["errors"])
        part = wrong_papers.build_batch(self.details, ["full", "partial"])
        self.assertEqual(part["skipped"][0]["studentId"], "full")
        self.assertEqual(part["papers"][0]["count"], 1)
        self.assertEqual(part["papers"][0]["items"][0]["position"], 3)

    def test_group_completion_before_grading(self):
        self.details["exam"].update(hasItems=True, date="2026-01-01", version=1)
        # Deliberately answered correctly on the second member. It must still
        # have its own answer, full mark and original column on the retest.
        person = wrong_papers.build_batch(self.details, ["other"], limit=1)["papers"][0]
        self.assertEqual((person["count"], person["available"], person["totalScore"]), (2, 1, 4))
        self.assertEqual([q["mark"] for q in person["items"]], [0, 2])
        self.assertEqual([q["key"] for q in person["items"]], self.keys[:2])
        second = dict(self.details, exam=dict(self.details["exam"], id="other"))
        combined = wrong_papers.build_combined([self.details, second], ["other"], limit=1, numbering="original")
        result = combined["papers"][0]
        self.assertEqual([q["number"] for q in result["items"]], ["卷1·11", "卷1·13"])
        self.assertEqual([q["snapshot"] for q in result["items"]], ["1:1", "1:2"])
        self.assertEqual([q["key"] for q in result["items"]], self.keys[:2])
        self.assertEqual(result["totalScore"], 4)

    def test_numbering_and_snapshot(self):
        first = wrong_papers.build_batch(self.details, ["one", "two"], numbering="original", keys=self.keys)
        second = wrong_papers.build_batch(self.details, ["one"])
        paper = second["papers"][0]
        self.assertEqual([i["number"] for i in paper["items"]], ["1", "2", "3"])
        self.assertEqual([i["key"] for i in paper["items"]], self.keys[:3])
        self.assertEqual(len({p["paperCode"] for p in first["papers"] + second["papers"]}), 3)
        self.assertEqual(first["papers"][0]["examNo"], "009")
        stored = json.loads(json.dumps(first))
        self.details["scores"][0]["marks"][0] = 2
        ordered = sorted(first["papers"], key=lambda p: p["paperCode"])
        settings = dict(show_paper_code=True, include_explanations=True)
        with ZipFile(BytesIO(wrong_papers.export_zip(stored, settings=settings))) as files:
            self.assertEqual(len(files.namelist()), 6)
            response = campus.decode(files.read("涂卡录入模板.xlsx"))["rows"]
            self.assertEqual(response[0], ["个人卷号", "考号", "姓名", "t1", "t2", "t3"])
            self.assertEqual(response[1:], [[p["paperCode"], p["examNo"] or p["studentNo"], "同名"]
                                             for p in ordered])
            workbook = load_workbook(BytesIO(files.read("答案/题序与答案.xlsx")))
            self.assertFalse(workbook.active.column_dimensions["A"].hidden)
            self.assertEqual([workbook.active.cell(i, 8).value for i in range(2, 6)],
                             [q["key"] for p in ordered for q in p["items"]])
            workbook.close()
            for n in files.namelist():
                if not n.endswith(".docx"):
                    continue
                doc = Document(BytesIO(files.read(n)))
                text = "\n".join(p.text for p in doc.paragraphs)
                person = next(p for p in first["papers"] if p["paperCode"] in n)
                self.assertIn(person["paperCode"], text)
                labels = [x["number"] + ". " for x in person["items"]]
                self.assertEqual([p.text[:4] for p in doc.paragraphs if p.text[:4] in labels], labels)
                self.assertEqual("解析核对" in text, n.startswith("答案/"))
                if n.startswith("试卷/") and person["studentId"] == "one":
                    self.assertIn("第 11、13 题共用材料", text)
                    self.assertEqual(text.count("阅读共享信息"), 1)
                self.assertNotIn("解析核对 18", text)
        with ZipFile(BytesIO(wrong_papers.export_zip(first, student_ids=["two"]))) as files:
            self.assertEqual(len(files.namelist()), 4)
            self.assertTrue(all(first["papers"][0]["paperCode"] not in n for n in files.namelist()))
        for p in first["papers"]:
            keys = [i["key"] for i in p["items"]]
            result = scanner.grade(keys, keys, [i["score"] for i in p["items"]],
                                   types=[i["questionType"] for i in p["items"]])
            self.assertEqual(result["rawScore"], p["totalScore"])

    def test_same_seed_is_independent_of_marks_and_selection_order(self):
        with patch.object(wrong_papers.secrets, "token_hex", return_value="abc123def456"):
            first = wrong_papers.build_batch(self.details, ["one", "two"])
            self.details["scores"][0]["marks"] = [2, 2, 2, 1]
            second = wrong_papers.build_batch(self.details, ["two", "one"])
        codes = {p["studentId"]:p["paperCode"] for p in first["papers"]}
        self.assertEqual(codes, {p["studentId"]:p["paperCode"] for p in second["papers"]})
        for code in codes.values():
            self.assertRegex(code, r"^R[0-9A-F]{14}$")
        for p in first["papers"]:
            p.update(studentNo="", examNo="")
        labels = wrong_papers.printable_papers(first["papers"])
        self.assertEqual(len({p["exportName"] for p in labels}),2)
        self.assertEqual(labels, list(reversed(wrong_papers.printable_papers(first["papers"][::-1]))))

    def test_checks(self):
        for ids in [[], ["one", "one"], ["missing"]]:
            with self.assertRaises(ValueError):
                wrong_papers.build_batch(self.details, ids)
        for opts in [dict(priority="random"), dict(limit=0), dict(limit=1.2), dict(numbering="x"),
                     dict(keys=["TFFF", "TTTT", "A", "B"])]:
            with self.assertRaises(ValueError):
                wrong_papers.build_batch(self.details, ["one"], **opts)
        self.details["exam"]["paperRevision"] = "changed"
        with self.assertRaises(ValueError):
            wrong_papers.build_batch(self.details, ["one"])


if __name__ == "__main__":
    main()
