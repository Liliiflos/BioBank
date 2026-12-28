"""Run python -B -m scripts.verify_scanner. All fixtures are synthetic."""
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import tempfile
from unittest import TestCase, main
from unittest.mock import patch
import zlib

from mathbank import campus, scanner, scores


class OpticalReader(TestCase):
    def test_answer_sheet_and_missing_bubbles(self):
        source = ("考号\t姓名\t班级\t总成绩\tt1\tt2\tt3\tt4\tt5\n"
                  "0001\t学员甲\t甲班\t3.200000000000001\tｔｔｆｔ\tTTF.\tTTTF\tFFTT\tFFTF")
        row = campus.decode(source.encode("gb18030"))["rows"][1]
        self.assertEqual(row[0], "0001")
        result = scanner.grade(row[4:], ["TTFT"] * 5, reported_total=row[3])
        self.assertEqual(result["rawScore"], 3.2)
        self.assertEqual(result["marks"], [2, 1, .2, 0, 0])
        self.assertEqual(result["errorsPerItem"], [0, 1, 2, 3, 4])
        self.assertEqual(result["responses"], ["TTFT", "TTF.", "TTTF", "FFTT", "FFTF"])
        self.assertEqual(len(result["warnings"]), 1)
        self.assertIn("第 2 题", result["warnings"][0])
        empty = scanner.grade([None, ""], ["TTFF", "FFTFT"], reported_total=2)
        self.assertEqual(empty["responses"], ["....", "....."])
        self.assertEqual(empty["errorsPerItem"], [4, 5])
        self.assertEqual(empty["rawScore"], 0)
        self.assertEqual(len(empty["warnings"]), 2)

    def test_retest_order_and_exact_precision(self):
        responses = ["TF TF", "F T F T"]
        first = scanner.grade(responses, ["TFTF", "FTFT"], [1.2345, 2])
        second = scanner.grade(responses, ["FTFT", "TFTF"], [2, 1.2345])
        self.assertEqual(first["rawScore"], 3.2345)
        self.assertEqual(second["rawScore"], 0)
        custom = scanner.grade(["TTTF", "TTFF"], ["TTTT"] * 2, [1.2345, 1.2345])
        self.assertEqual(custom["marks"], [0.6173, 0.1235])
        self.assertEqual(custom["rawScore"], .7408)

    def test_choice_sets_and_ambiguities(self):
        results = scanner.grade(["A", "d、b", "A", "BC", "TF"], ["B", "BD", "AC", "AD", "FT"],
                                [1, 1, 1, 1, 1], types=["single_choice"] + ["multi_choice"] * 4)
        self.assertEqual(results["marks"], [0, 1, 0, 0, 1])
        self.assertEqual(results["errorsPerItem"], [1, 0, 1, 4, 0])
        for value in ["TTF", "FT.FT", "F?FF", "0", 2]:
            with self.assertRaisesRegex(ValueError, "第 1 题"):
                scanner.grade([value], ["FFTF"])
        for answers, keys in [(["AB"], ["A"]), (["AA"], ["AB"]), (["T"], [""]), (["A"], ["A", "B"])]:
            with self.assertRaises(ValueError):
                scanner.grade(answers, keys)

    def test_only_unique_exact_section_is_suggested(self):
        keys = ["TTTT"] * 100 + ["TFTF", "FTFT"] + ["TTTT"] * 18
        rows = [["TFTF", "FTFT"], ["TF.F", "FTFT"]]
        totals = ["4", "3"]
        self.assertEqual(scanner.suggest_start(rows, keys, [2] * 120, totals), 101)
        self.assertIsNone(scanner.suggest_start(rows, keys, None, ["", None]))
        self.assertIsNone(scanner.suggest_start(rows, keys, None, ["4", "2"]))
        self.assertIsNone(scanner.suggest_start(rows, keys, None, ["4", "无"]))
        self.assertIsNone(scanner.suggest_start(rows, keys * 2, None, totals))
        self.assertIsNone(scanner.suggest_start(rows, keys, [2], totals))

    def test_archive_and_saved_paper_keys(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(scores, "DATABASE_FILE", Path(temp)/"bank.db"):
            rows = [dict(question_type="mtf", options=[dict(id=c) for c in "ABCD"],
                         answer=dict(C=False, A=True, B=False, D=True)),
                    dict(question_type="multi_choice", options=[dict(id=c) for c in "ABC"], answer=["C", "B"]),
                    dict(question_type="fill_in_blank", answer="术语")]
            with closing(sqlite3.connect(scores.DATABASE_FILE)) as db, db:
                db.executescript("""
                    CREATE TABLE bio_source_papers(id TEXT,package BLOB,expected_count INTEGER);
                    CREATE TABLE bio_question_origins(paper_id TEXT,position INTEGER,question_id INTEGER);
                    INSERT INTO bio_question_origins VALUES('a',2,11),('a',1,12),('a',3,13);
                    CREATE TABLE papers(id INTEGER);
                    CREATE TABLE paper_questions(paper_id INTEGER,question_id INTEGER,order_index INTEGER);
                    CREATE TABLE questions(id INTEGER,question_type TEXT,content TEXT,answer_markdown TEXT);
                    INSERT INTO papers VALUES(7);
                    INSERT INTO paper_questions VALUES(7,12,2),(7,11,1);
                    INSERT INTO questions VALUES(12,'mtf','题目','A F，B F，C T，D T'),
                                                (11,'multi_choice','题目','**答案：** A、B');
                """)
                db.execute("INSERT INTO bio_source_papers VALUES('a',?,3)",
                           (zlib.compress(json.dumps(dict(questions=rows)).encode()),))
            items = [dict(position=n, questionType=r["question_type"], questionId=qid)
                     for n, (qid, r) in enumerate(zip((12, 11, 13), rows), 1)]
            self.assertEqual(scanner.paper_keys("source:a", items), ["TFFT", "BC", ""])
            self.assertEqual(scanner.paper_keys("saved:7"), ["AB", "FFTT"])
            for change in [dict(position=2), dict(questionId=13), dict(questionType="single_choice")]:
                with self.assertRaises(ValueError):
                    scanner.paper_keys("source:a", [dict(items[0], **change)] + items[1:])
            with self.assertRaises(ValueError):
                scanner.paper_keys("saved:7", items[:2])
            with self.assertRaises(ValueError):
                scanner.question_key(dict(question_type="mtf", content="题目", answer_markdown="A T，C F"))


if __name__ == "__main__":
    main()
