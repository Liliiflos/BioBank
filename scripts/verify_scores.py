"""Isolated regression for the paper identity and imported score pipeline.

Run using python -B -m scripts.verify_scores from the project root.
No local question bank, roster or student sample is required.
"""
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
import zlib

from fastapi import HTTPException
from mathbank import roster, scores


def result(response):
    return json.loads(response.body)


def sample_bank(path):
    with closing(sqlite3.connect(path)) as db:
        db.executescript("""
        CREATE TABLE bio_source_papers(id TEXT,title TEXT,year INTEGER,source TEXT,expected_count INTEGER, package BLOB);
        CREATE TABLE bio_question_origins(question_id INTEGER,paper_id TEXT,position INTEGER,number TEXT,section TEXT,score REAL);
        CREATE TABLE bio_question_topics(question_id INTEGER,topic_id TEXT,role TEXT);
        CREATE TABLE questions(id INTEGER,question_type TEXT,difficulty TEXT);
        CREATE TABLE papers(id INTEGER,title TEXT,total_score REAL,created_at TEXT);
        CREATE TABLE paper_questions(id INTEGER,paper_id INTEGER,question_id INTEGER,score REAL,order_index INTEGER);
        INSERT INTO bio_source_papers VALUES ('abc','试卷',2026,'联赛题目',3,NULL);
        INSERT INTO questions VALUES (5,'mtf','medium'),(3,'mtf','easy'),(7,'mtf','hard');
        INSERT INTO bio_question_origins VALUES (5,'abc',1,'1','甲',2),(3,'abc',2,'1','乙',2),(7,'abc',3,'2','乙',0);
        INSERT INTO bio_question_topics VALUES (5,'1.1.1','primary'),(5,'2.1.1','secondary'),
            (3,'1.1.1','primary'),(7,'1.1.2','primary');
        INSERT INTO papers VALUES (9,'自组卷',3,'2026-01-01');
        INSERT INTO paper_questions VALUES (11,9,3,1,1),(12,9,5,2,2);
        ALTER TABLE questions ADD COLUMN created_at TEXT DEFAULT '2026-01-01';
        ALTER TABLE bio_source_papers ADD COLUMN digest TEXT DEFAULT 'first';
        """)
        data = dict(questions=[dict(number=str(i), score=2, topics=[dict(id="1.1.1", role="primary")])
                               for i in (1, 1, 2)])
        db.execute("UPDATE bio_source_papers SET package=?", (zlib.compress(json.dumps(data).encode()),))
        db.commit()


class Scores(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.bank, self.teaching = [Path(folder.name)/n for n in ("question.db", "teaching.db")]
        sample_bank(self.bank)
        for name, path in (("DATABASE_FILE", self.bank), ("DB", self.teaching)):
            override = patch.object(scores, name, path)
            override.start()
            self.addCleanup(override.stop)
        self.students = [dict(id=f"student{i}", studentNo=f"0{i}", name=name, competitionClass=f"班{i}")
                         for i, name in enumerate(("同名", "同名", "独名", "空分"))]
        with scores._connect(True) as db:
            scores.ensure_schema(db)
            roster.import_legacy(db, dict(students=self.students))
        self.payload = dict(name="测试", paperKey="source:abc", totalScore=4, date="2026-12-11", rows=[
            dict(studentNo="00", marks=["0.2", 1, 0]), dict(name="同名", competitionClass="班1", marks=[1, 2, 0]),
            dict(name="独名", rawScore=3), dict(studentId="student3", rawScore=0)])

    def add(self, data=None):
        payload = self.payload if data is None else data
        preview = result(scores.preview(payload))
        self.assertTrue(preview["ok"], preview["errors"])
        return result(scores.import_results(dict(payload, token=preview["token"])))

    def test_reverse_lookup_and_partial_correction(self):
        saved = self.add()
        key = saved["examId"]
        records = result(scores.question_results(5))["records"]
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0]["id"], key)
        self.assertEqual(records[0]["count"], 2)
        self.assertAlmostEqual(records[0]["mean"], .6)
        patch_score = dict(self.payload, id=key, version=1, rows=[
            dict(studentId="student0", marks=[1, None, None])])
        self.add(patch_score)
        details = result(scores.exam_details(key))
        row = next(s for s in details["scores"] if s["studentId"] == "student0")
        self.assertEqual(row["marks"], [1, 1, 0])
        self.assertEqual(row["rawScore"], 2)
        scores.remove_result(key, 2)
        self.assertEqual(result(scores.question_results(5))["records"], [])

    def test_positions_and_scores(self):
        self.assertEqual(len(result(scores.list_results())["papers"]), 2)
        saved = result(scores.get_paper("saved:9"))
        self.assertEqual([v["questionId"] for v in saved["items"]], [3, 5])
        batch = self.add()
        key = batch["examId"]
        detail = result(scores.exam_details(key))
        self.assertEqual(detail["exam"]["mean"], 1.8)
        self.assertEqual(detail["exam"]["median"], 2.1)
        self.assertEqual([s["rank"] for s in detail["scores"]], [1, 1, 3, 4])
        self.assertEqual([s["number"] for s in detail["items"]], ["1", "1", "2"])
        self.assertEqual([s["rate"] for s in detail["items"]], [30, 75, None])
        self.assertEqual([s["rate"] for s in detail["topics"]], [52.5])
        self.assertEqual(result(scores.student_details("student0"))["topics"][0]["rate"], 30)
        self.assertEqual(result(scores.student_details("student2"))["topics"], [])
        with self.assertRaises(HTTPException):
            scores.link_result(key, {"version": 1, "paperKey": ""})
        with closing(sqlite3.connect(self.bank)) as db:
            db.execute("DELETE FROM bio_question_origins WHERE position=2")
            db.execute("DELETE FROM bio_question_topics")
            db.commit()
        removed = result(scores.exam_details(key))
        self.assertIsNone(removed["items"][1]["questionId"])
        self.assertEqual(detail["topics"], removed["topics"])
        self.assertEqual(detail["scores"], removed["scores"])
        self.assertEqual(detail["exam"], removed["exam"])
        self.assertIsNone(result(scores.get_paper("source:abc"))["items"][1]["questionId"])

    def test_replacement_id_and_stale_links(self):
        source = self.add()["examId"]
        saved = self.add(dict(self.payload, paperKey="saved:9", totalScore=3,
                              rows=[dict(studentNo="00", marks=[1, 2])]))["examId"]
        before = {key: result(scores.exam_details(key)) for key in (source, saved)}
        self.assertTrue(all(x["paperState"] == "current" for x in result(scores.list_results())["exams"]))
        with closing(sqlite3.connect(self.bank)) as db:
            db.execute("UPDATE bio_source_papers SET digest='second'")
            db.execute("UPDATE questions SET created_at='2026-10-30' WHERE id=3")
            db.commit()
        for key in (source, saved):
            detail = result(scores.exam_details(key))
            self.assertEqual(detail["exam"]["paperState"], "changed")
            self.assertTrue(all(i["questionId"] is None for i in detail["items"]))
            self.assertEqual(detail["topics"], before[key]["topics"])
            self.assertEqual(detail["scores"], before[key]["scores"])
        with closing(sqlite3.connect(self.bank)) as db:
            db.execute("DELETE FROM papers")
            db.execute("DELETE FROM bio_source_papers")
            db.commit()
        self.assertTrue(all(s["paperState"] == "missing" for s in result(scores.list_results())["exams"]))
        self.assertTrue(all(s["paperState"] == "missing" for s in result(scores.student_details("student0"))["exams"]))

    def test_invalid_rows_never_write(self):
        for override in (dict(name="同名"), dict(studentNo="00", name="独名"),
                         dict(rawScore="NaN"), dict(rawScore="0.00001"), dict(rawScore=-1),
                         dict(rawScore=5), dict(marks=[1, 1, 1]), dict(marks=[0, 2]),
                         dict(marks=[0, 2, 0], rawScore=3), dict(marks=[None, 2, 0], rawScore=1)):
            row = dict(studentNo="00", rawScore=1)
            if "name" in override and "studentNo" not in override:
                row.pop("studentNo")
            row.update(override)
            response = result(scores.preview(dict(self.payload, rows=[row])))
            self.assertFalse(response["ok"], override)
        same = self.payload["rows"][0]
        self.assertFalse(result(scores.preview(dict(self.payload, rows=[same, same])))["ok"])
        self.assertEqual(result(scores.list_results())["exams"], [])

    def test_scanner_student_matching_and_totals(self):
        with scores._connect(True) as db:
            db.execute("UPDATE students SET studentNo='' WHERE id IN ('student2','student3')")
        row = dict(examNo='001200', name='独名', rawScore='2.2', marks=['0.2','2','0'])
        for wrong in (dict(row, name='同名'), dict(row, examNo='01'), dict(row, rawScore='2.3'),
                      dict(row, studentNo='001200'), dict(row, name='同名', classHint='班0')):
            self.assertFalse(result(scores.preview(dict(self.payload, rows=[wrong])))["ok"])
        duplicate = dict(self.payload, rows=[row, dict(row, name='空分')])
        self.assertFalse(result(scores.preview(duplicate))["ok"])
        saved = self.add(dict(self.payload, rows=[row, dict(examNo='01', name='同名', rawScore=1),
                                                 dict(name='同名', classHint='班0', rawScore=3)]))
        self.assertEqual([r['studentId'] for r in saved['rows']], ['student2','student1','student0'])
        self.assertFalse(saved['rows'][0]['ticketMatched'])
        self.assertTrue(saved['rows'][1]['ticketMatched'])
        self.assertEqual(saved['rows'][0]['examNo'], '001200')
        details = result(scores.exam_details(saved['examId']))
        one = next(s for s in details['scores'] if s['studentId'] == 'student2')
        self.assertEqual(one['studentNo'], '')
        self.assertEqual(one['marks'], [.2, 2, 0])

    def test_sheet_precision_and_preserved_identifiers(self):
        from io import BytesIO
        from openpyxl import Workbook
        from mathbank import campus
        self.assertEqual(campus._cell(106.00000000000007), '106')
        self.assertEqual(campus._cell(182.59999999999997), '182.6')
        self.assertEqual(campus._cell(120.00000000000004, '000000'), '000120')
        self.assertEqual(campus._cell('000120'), '000120')
        self.assertEqual(campus._cell(1.12345), '1.12345')
        self.assertEqual(campus._cell(1234567890.123456), '1234567890.123456')
        wb = Workbook()
        ws = wb.active
        ws.append(['学号', '总成绩', 't1', 't2', 't3'])
        ws.append([0, 2.200000000000001, 0.2000000000000001, 2, 0])
        ws['A2'].number_format = '00'
        ws['B2'].number_format = '0'
        stream = BytesIO()
        wb.save(stream)
        wb.close()
        cells = campus.decode(stream.getvalue())['rows'][1]
        self.assertEqual(cells, ['00', '2.2', '0.2', '2', '0'])
        csv = '学号,总成绩,t1,t2,t3\n01,1.2345000000000002,0.2345,1,0\n'
        text = campus.decode(csv.encode())['rows'][1]
        rows = [dict(studentNo=r[0], rawScore=r[1], marks=r[2:]) for r in (cells, text)]
        saved = self.add(dict(self.payload, rows=rows))
        self.assertEqual([s['rawScore'] for s in saved['rows']], [2.2, 1.2345])
        self.assertEqual(saved['rows'][1]['marks'], [.2345, 1, 0])

    def test_binary_drift_and_precision_limits(self):
        self.assertEqual(scores._units('120.00000000000004'), 1200000)
        self.assertEqual(scores._units('115.80000000000007'), 1158000)
        self.assertEqual(scores._units(0.1 + 0.2), 3000)
        self.assertEqual(scores._units('23.999999999999947'), 240000)
        self.assertEqual(scores._units('1.23450000'), 12345)
        self.assertEqual(scores._units('0.0001'), 1)
        self.assertEqual(scores._units('10000000'), 100000000000)
        self.assertEqual(scores._point_label(1200001), '120.0001')
        self.assertEqual(scores._point_label(1200000), '120')
        for value in ('1.23456', '0.00000000000000001', '9999999.99999',
                      '120.0000001', '10000000.000000001', '-0.00001'):
            with self.assertRaises(ValueError, msg=value):
                scores._units(value)
        from mathbank import campus
        sheet = campus.decode('成绩表\n学号,总分,t1,t2,t3\n\n00,2.2001000000000004,2,0.2,0'.encode())
        self.assertEqual(sheet['rowNumbers'], [1, 2, 4])
        cells = sheet['rows'][-1]
        row = dict(studentNo=cells[0], rawScore=cells[1], marks=cells[2:], sheetRow=sheet['rowNumbers'][-1])
        report = result(scores.preview(dict(self.payload, rows=[row])))
        self.assertFalse(report['ok'])
        self.assertIn('第 4 行', report['errors'][0])

    def test_scanner_legacy_encoding(self):
        from mathbank import campus
        base = ['考号', '姓名', '班级', '总成绩', 't1', 't2']
        corrupt = [x.encode('gb18030').decode('latin1') for x in base]
        western = ['name', 'score', 't1']
        with patch.object(campus, '_xls_sheet', side_effect=[
                (['page'], [corrupt], [1], True), (['page'], [base], [1], True)]):
            self.assertEqual(campus._xls(b'file', 0)[1], [base])
        with patch.object(campus, '_xls_sheet', side_effect=[
                (['page'], [western], [1], True), UnicodeError()]):
            self.assertEqual(campus._xls(b'file', 0)[1], [western])

    def test_preview_conflict_update_undo_and_recover(self):
        token = result(scores.preview(self.payload))["token"]
        with self.assertRaises(HTTPException):
            scores.import_results(dict(self.payload, token=token, date="2026-12-12"))
        key = self.add()["examId"]
        with self.assertRaises(HTTPException):
            scores.import_results(dict(self.payload, token=token))
        payload = dict(id=key, version=1, rows=[dict(studentNo="00", marks=[1, 2, 0])])
        updated = self.add(payload)
        self.assertEqual((updated["updated"], updated["rows"][0]["previous"]), (1, 1.2))
        with self.assertRaises(HTTPException):
            scores.preview(payload)
        scores.undo(key, dict(version=2))
        self.assertEqual(result(scores.exam_details(key))["exam"]["mean"], 1.8)
        scores.remove_result(key, 3)
        self.assertEqual(result(scores.list_results())["exams"], [])
        self.assertEqual(len(result(scores.list_results(True))["exams"]), 1)
        scores.undo(key, dict(version=4))
        self.assertEqual(result(scores.exam_details(key))["exam"]["count"], 4)

    def test_remove_row_recalculates_and_restores(self):
        key = self.add()["examId"]
        before = result(scores.exam_details(key))
        self.assertEqual(before["scores"][2]["rank"], 3)
        with self.assertRaises(HTTPException):
            scores.remove_student_result(key, "other", 1)
        outcome = result(scores.remove_student_result(key, "student1", 1))
        self.assertEqual(outcome, dict(ok=True, version=2, count=3, deleted=False))
        self.assertEqual(result(scores.student_details("student1"))["exams"], [])
        after = result(scores.exam_details(key))
        self.assertEqual(after["scores"][1]["rank"], 2)
        self.assertEqual(after["items"][0]["rate"], 10)
        with self.assertRaises(HTTPException):
            scores.remove_student_result(key, "student2", 1)
        scores.undo(key, dict(version=2))
        restored = result(scores.exam_details(key))
        for field in ("scores", "items", "topics"):
            self.assertEqual(restored[field], before[field])
        key = self.add(dict(self.payload, name="单人成绩", rows=self.payload["rows"][:1]))["examId"]
        self.assertTrue(result(scores.remove_student_result(key, "student0", 1))["deleted"])
        self.assertEqual(len(result(scores.list_results())["exams"]), 1)
        self.assertEqual(len(result(scores.list_results(True))["exams"]), 1)
        scores.undo(key, dict(version=2))
        self.assertEqual(result(scores.exam_details(key))["exam"]["count"], 1)

    def test_grade_index_and_batch_export(self):
        legacy = dict(students=[dict(self.students[0], grade="高29届", gradeHistory=[
                dict(id="one", grade="初26届", startDate="2025-09-01", endDate="2026-06-30")])],
            exams=[dict(id="old", name="历史成绩", date="2026-06-28", totalScore=4)],
            scores=[dict(studentId="student0", examId="old", rawScore=3)])
        with scores._connect(True) as db:
            roster.import_legacy(db, legacy)
        key = self.add()["examId"]
        exams = result(scores.list_results())["exams"]
        self.assertEqual(exams[1]["groups"], [["初26届","班0"]])
        self.assertIn(["高29届","班0"], exams[0]["groups"])
        batches = result(scores.export_batch(dict(ids=["old",key])))["details"]
        old = batches[0]["scores"][0]
        self.assertEqual((old["grade"],old["rank"],old["percentile"],old["t"]),("初26届",1,50,50))
        self.assertEqual(batches[1]["scores"],result(scores.exam_details(key))["scores"])
        edit = self.add(dict(id="old", version=1, rows=[dict(old,rawScore=3.2)]))
        self.assertEqual(edit["updated"],1)

    def test_atomic_batch_and_student_operations(self):
        keys=[self.add(dict(self.payload,name=n))["examId"] for n in ("第一份","第二份")]
        entries=[dict(id=k,version=1,name="更新"+str(i)) for i,k in enumerate(keys)]
        with self.assertRaises(HTTPException):
            scores.manage_batch(dict(action="edit",entries=[entries[0],dict(entries[1],totalScore=1)]))
        self.assertEqual(result(scores.exam_details(keys[0]))["exam"]["version"],1)
        scores.manage_batch(dict(action="edit",entries=entries))
        self.assertEqual(result(scores.exam_details(keys[0]))["exam"]["name"], "更新0")
        scores.manage_batch(dict(action="remove",entries=[dict(v,version=2) for v in entries]))
        self.assertEqual(result(scores.list_results())["exams"],[])
        self.assertEqual(len(result(scores.list_results(True))["exams"]),2)
        scores.manage_batch(dict(action="restore",entries=[dict(v,version=3) for v in entries]))
        self.assertEqual(len(result(scores.list_results())["exams"]),2)
        scores.manage_batch(dict(action="removeStudents",entries=[
            dict(id=keys[0],version=4,studentIds=["student0","student2"])]))
        self.assertEqual(result(scores.exam_details(keys[0]))["exam"]["count"],2)
        scores.undo(keys[0],dict(version=5))
        self.assertEqual(result(scores.exam_details(keys[0]))["exam"]["count"],4)

    def test_external_total_and_partial_marks(self):
        payload = dict(self.payload, paperKey="", rows=[dict(name="独名", rawScore=0)])
        key = self.add(payload)["examId"]
        scores.link_result(key, dict(version=1, paperKey="source:abc"))
        self.assertEqual(result(scores.exam_details(key))["exam"]["itemCount"], 3)
        scores.link_result(key, dict(version=2, paperKey=""))
        self.assertFalse(result(scores.exam_details(key))["items"])
        data = dict(id=key, version=3, paperKey="saved:9", maxScores=[2, 2],
                    rows=[dict(name="独名", rawScore=3, marks=[None, 2])])
        self.add(data)
        details = result(scores.exam_details(key))
        self.assertEqual([i["count"] for i in details["items"]], [0, 1])
        self.assertEqual(details["scores"][0]["t"], 50)
        self.assertEqual(details["scores"][0]["percentile"], 50)

    def test_legacy_idempotence_snapshot_roundtrip(self):
        legacy = dict(students=self.students, exams=[
            dict(id=f"x{i}", name="旧试卷", paperType="sl-2", date="2026-12-10", totalScore=total)
            for i, total in enumerate((230, 245))], scores=[
            dict(studentId="student0", examId=f"x{i}", rawScore=10.2, rank=1) for i in range(2)])
        with scores._connect(True) as db:
            roster.import_legacy(db, legacy)
            roster.import_legacy(db, legacy)
            exported = scores.export_legacy(db)
            self.assertEqual(legacy["exams"], exported["exams"])
            self.assertEqual(legacy["scores"], exported["scores"])
        self.add()
        with scores._connect() as db:
            snapshot = roster.export_legacy(db)
        with closing(sqlite3.connect(":memory:")) as db:
            roster.import_legacy(db, snapshot)
            self.assertEqual(snapshot, roster.export_legacy(db))


if __name__ == "__main__":
    unittest.main()

