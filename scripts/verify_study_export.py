"""Run python -B -m scripts.verify_study_export; only disposable SQLite files are used."""
from copy import deepcopy
from io import BytesIO
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import zlib
from zipfile import ZipFile

from fastapi import HTTPException
from openpyxl import load_workbook

from mathbank import roster, scores, study_backup as backup, study_exports as exports
from scripts.verify_scores import sample_bank


def dataset():
    return dict(students=[
        dict(id="a", name="同名", grade="高29届", competitionClass="甲组", studentNo="001",
             parentPhone="000", awards=[dict(id="m", year=2026, name="测试", level="一等奖")],
             gradeHistory=[dict(id="g", grade="初26届", startDate="2025-09-01", endDate="2026-06-30")]),
        dict(id="b", name="同名", isActive=False, studentNo="002")],
        exams=[dict(id="legacy", name="历史卷", date="2026-06-30", paperType="sl-2", totalScore=10),
               dict(id="items", name="试卷", date="2026-10-01", paperKey="source:abc", totalScore=4)],
        scores=[dict(studentId="a", examId="legacy", rawScore=3.2345),
                dict(studentId="a", examId="items", marks=[0.2, 2, 0], rawScore=2.2),
                dict(studentId="b", examId="items", marks=[None, 2, 0], rawScore=3)])


class Checkpoints(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        for module, field, target in ((roster, "DB", "teaching.db"), (scores, "DB", "teaching.db"),
                                     (scores, "DATABASE_FILE", "questions.db")):
            override = patch.object(module, field, root/target)
            override.start()
            self.addCleanup(override.stop)
        sample_bank(scores.DATABASE_FILE)
        with roster._connect(True) as db:
            roster.ensure_schema(db)
            scores.ensure_schema(db)
            backup.ensure_schema(db)
            roster.import_legacy(db, dataset())

    def export(self):
        with roster._connect() as db:
            return json.loads(json.dumps(roster.export_legacy(db), ensure_ascii=False))

    def revision(self):
        return backup.overview()["revision"]

    def checkpoint(self):
        with roster._connect() as db:
            return backup._rows(db)

    def assertHttp(self, code, fn, *params):
        with self.assertRaises(HTTPException) as err:
            fn(*params)
        self.assertEqual(err.exception.status_code, code, err.exception.detail)

    def commit(self, data):
        trial = backup.replace(dict(data=data))
        return backup.replace(dict(data=data, revision=trial["revision"], checksum=trial["checksum"], commit=True))

    def test_backup_restore_including_trash_receipts_and_undo(self):
        payload = dict(id="items", version=1, rows=[dict(studentId="a", marks=[1.0, 2, 0])])
        token = json.loads(scores.preview(payload).body)["token"]
        scores.import_results(dict(payload, token=token))
        scores.remove_result("legacy", 1)
        original = self.checkpoint()
        point = backup.save()["id"]
        self.assertEqual(backup.overview()["counts"], (2, 1, 2))
        scores.undo("legacy", dict(version=2))
        scores.undo("items", dict(version=2))
        changed = self.export()
        restored = backup.restore(dict(id=point, revision=self.revision()))
        records = self.checkpoint()
        self.assertEqual(records["result_receipts"], original["result_receipts"])
        self.assertEqual(records["exam_marks"], original["exam_marks"])
        for table in ("students","exam_results"):
            for old, new in zip(original[table], records[table]):
                self.assertGreater(new.pop("version"), old.pop("version"))
                self.assertEqual(new, old)
        self.assertEqual(restored["revision"], self.revision())
        self.assertEqual(len(backup.overview()["snapshots"]), 2)
        self.assertEqual(backup.overview()["checks"]["小题分待核"], [])
        backup.restore(dict(id=restored["snapshotId"], revision=restored["revision"]))
        self.assertEqual(self.export(), changed)

    def test_json_preview_commit_undo_and_versions(self):
        previous = self.export()
        data = deepcopy(previous)
        data["students"][0]["name"] = "新名称"
        data["scores"][0]["rawScore"] = 7.0688
        before = self.checkpoint()
        trial = backup.replace(dict(data=data))
        self.assertEqual(trial["before"], trial["after"])
        self.assertEqual(self.checkpoint(), before)
        self.assertEqual(backup.overview()["snapshots"], [])
        commit = dict(commit=True, data=data, checksum=trial["checksum"], revision=trial["revision"])
        changed = backup.replace(commit)
        self.assertNotEqual(changed["revision"], trial["revision"])
        self.assertEqual(self.export(), data)
        self.assertHttp(409, backup.replace, commit)
        self.assertHttp(409, roster.save, dict(id="a", name="过期", version=1))
        self.assertHttp(409, scores.remove_result, "legacy", 1)
        backup.restore(dict(id=changed["snapshotId"], revision=changed["revision"]))
        self.assertEqual(self.export(), previous)
        self.assertHttp(409, scores.remove_result, "items", 2)

    def test_replacement_removing_and_reintroducing_student(self):
        start = self.export()
        self.commit(dict(students=[dict(id="new", name="新生")], exams=[], scores=[]))
        self.commit(start)
        self.assertGreater(self.checkpoint()["students"][0]["version"], 2)
        self.assertHttp(409, roster.save, dict(id="a", name="旧版本", version=1))
        self.assertEqual(self.export(), start)

    def test_races_and_invalid_import_are_atomic(self):
        point = backup.save()["id"]
        data = self.export()
        trial = backup.replace(dict(data=data))
        commit = dict(commit=True, revision=trial["revision"], checksum=trial["checksum"], data=deepcopy(data))
        commit["data"]["students"][0]["name"] = "修改文件"
        self.assertHttp(409, backup.replace, commit)
        commit["data"] = data
        roster.save(dict(id="a", version=1, name="另一窗口"))
        before = self.checkpoint()
        self.assertHttp(409, backup.replace, commit)
        self.assertHttp(409, backup.restore, dict(id=point, revision=trial["revision"]))
        broken = deepcopy(data)
        broken["scores"][0]["studentId"] = "missing"
        self.assertHttp(422, backup.replace, dict(data=broken))
        self.assertHttp(422, backup.replace, dict(commit=True, data=broken,
                                               revision=self.revision(), checksum=backup._revision(broken)))
        self.assertHttp(400, backup.replace, dict(data=data,commit="false"))
        self.assertEqual(self.checkpoint(), before)
        self.assertEqual(len(backup.overview()["snapshots"]), 1)

    def test_corrupt_snapshots(self):
        original = self.checkpoint()
        point = backup.save()["id"]
        version = self.revision()
        self.assertHttp(404, backup.restore, dict(id=point+1,revision=version))
        self.assertHttp(400, backup.restore, dict(id="?",revision=version))
        for content in (b"bad", zlib.compress(b"{}"), zlib.compress(backup._pack(original))[:-3]):
            with roster._connect(True) as db:
                db.execute("UPDATE teaching_snapshots SET content=? WHERE id=?", (content, point))
            self.assertHttp(409, backup.restore, dict(id=point, revision=version))
        for key, value in (("marks", "[1,1]"), ("raw", 55), ("studentId", "missing"), ("raw", -1)):
            damaged = deepcopy(original)
            damaged["exam_marks"][1][key] = value
            with roster._connect(True) as db:
                db.execute("UPDATE teaching_snapshots SET checksum=?, content=? WHERE id=?",
                           (backup._revision(damaged),zlib.compress(backup._pack(damaged)),point))
            self.assertHttp(409, backup.restore, dict(id=point, revision=version))
            self.assertEqual(self.checkpoint(),original)
        self.assertEqual(len(backup.overview()["snapshots"]), 1)

    def test_upgrade_older_snapshot_columns(self):
        data = self.checkpoint()
        data.pop("result_receipts")
        for row in data["students"]:
            row.pop("studentNo")
            row.pop("version")
        for row in data["exam_results"]:
            row.pop("paperRevision")
            row.pop("version")
        with roster._connect(True) as db:
            point = backup.snapshot(db, "旧版本", data)
        backup.restore(dict(id=point,revision=self.revision()))
        migrated = self.checkpoint()
        self.assertEqual(migrated['exam_marks'],data['exam_marks'])
        self.assertEqual(migrated["students"][0]["studentNo"], "")
        self.assertGreater(migrated["students"][0]["version"], 1)
        self.assertEqual(len(backup.overview()['checks']['卷面版本变化']), 1)

    def test_audit_reads_partial_scores_and_corruption_without_writes(self):
        with roster._connect(True) as db:
            db.execute("UPDATE exam_marks SET marks='[100,0,0]' WHERE examId='items' AND studentId='a'")
            db.execute("UPDATE exam_marks SET marks='broken' WHERE examId='items' AND studentId='b'")
        before = self.checkpoint()
        audit = backup.overview()
        self.assertEqual(len(audit["checks"]["小题分待核"]), 2)
        self.assertEqual(len(audit["checks"]["重名学生"]), 1)
        self.assertEqual(audit["revision"], backup._revision(before))
        self.assertEqual(before, self.checkpoint())


class Workbooks(unittest.TestCase):
    def test_sheets_preserve_text_and_numbers(self):
        strings = ["=1+1", "+123", "-456", "@SUM(A1)", "#DIV/0!", "00123", "=SUM(B2:C2)", " 名字 "]
        tables = [dict(name=" 成绩/明细 ", rows=[["学号","得分率","原分"],["0003", 95.6, 3.2345],
                                                       [123456789012345678, 0, 0]]),
                  dict(name="成绩:明细", rows=[["数据"], *[[v] for v in strings]]),
                  dict(name="测试"*30, rows=[["列"]]), dict(name="🧬"*32,rows=[["列"]]),
                  dict(name="History",rows=[["列"]])]
        response = exports.export_workbook(dict(tables=tables))
        self.assertEqual(response.media_type, exports.XLSX)
        with ZipFile(BytesIO(response.body)) as doc:
            self.assertIsNone(doc.testzip())
            self.assertNotIn(b"<f>", doc.read("xl/worksheets/sheet2.xml"))
        book = load_workbook(BytesIO(response.body), data_only=False)
        try:
            self.assertEqual(len(set(book.sheetnames)),5)
            self.assertTrue(all(len(n.encode("utf-16-le"))<=62 for n in book.sheetnames))
            self.assertNotIn("History",book.sheetnames)
            main, text = book.worksheets[:2]
            self.assertEqual(main["A2"].value,"0003")
            self.assertEqual(main["A3"].value,"123456789012345678")
            self.assertEqual(main["C2"].value,3.2345)
            self.assertEqual(main["B3"].value,0)
            self.assertEqual(main.freeze_panes,"B2")
            self.assertEqual(main.auto_filter.ref,"A1:C3")
            self.assertEqual(len(main.conditional_formatting),1)
            for i,s in enumerate(strings,2):
                self.assertEqual(text.cell(i,1).value,s)
                self.assertEqual(text.cell(i,1).data_type,"s")
        finally:
            book.close()

    def test_invalid_workbooks(self):
        for bad in ([], [None], [{"rows":[[]]}], [{"rows":[[]]*2}], [{"rows":[["x"*32768]]}],
                    [{"rows":[[v]]} for v in (float('inf'),)], [{"rows":[["\u0000"]]}],
                    [{"rows":[["\uffff"]]}], [{"rows":[["\ud800"]]}], [{"rows":[[{}]]}]):
            with self.assertRaises(HTTPException) as exc:
                exports.export_workbook(dict(tables=bad))
            self.assertEqual(exc.exception.status_code, 422)


if __name__ == "__main__":
    unittest.main()

