"""Run with python -B -m scripts.roster_checks. Uses a temporary teaching database."""
import json
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException
from mathbank import roster, scores


def content(response):
    return json.loads(response.body)


class RosterTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        location = Path(directory.name) / "test.db"
        self.addCleanup(patch.stopall)
        patch.object(roster, "DB", location).start()
        with closing(sqlite3.connect(location)) as db:
            roster.ensure_schema(db)
            scores.ensure_schema(db)
            db.commit()
        self.sample = dict(
            students=[dict(id="student1", name="测试甲", grade="初26届", competitionClass="A班",
                           administrativeClass="2", idCard="PRIVATE", phone="", address="", parentPhone="",
                           remarks="", isActive=True, gradeHistory=[],
                           awards=[dict(id="award1", year=2025, name="联赛", level="省一")])],
            exams=[dict(id="exam1", name="单元练习", date="2025-10-10", paperType="sl-1", totalScore=100)],
            scores=[dict(examId="exam1", studentId="student1", rawScore=91.2, rank=1)],
        )

    def test_grade_at_exam_date(self):
        student = self.sample["students"][0]
        evaluate = roster.grade_at
        self.assertEqual(evaluate(student, "2026-08-31"), ("初26届", "inferred"))
        self.assertEqual(evaluate(student, "2026-09-01"), ("高29届", "inferred"))
        self.assertEqual(evaluate(student, "2023-08-31"), ("小23届", "inferred"))
        self.assertEqual(evaluate({"grade": ""}, "2026-03-28"), ("", "empty"))
        self.assertEqual(evaluate({"grade": "高一"}, "2026-03-28"), ("高一", "profile"))
        student["gradeHistory"] = [dict(id="g1", grade="高28届", startDate="2025-09-01", endDate="2026-06-30")]
        self.assertEqual(evaluate(student, "2025-10-10"), ("高28届", "history"))
        self.assertEqual(evaluate(student, "2025-10-10", "初27届"), ("初27届", "record"))
        roster.upload(dict(kind="legacy", data=self.sample, commit=True))
        summary = content(roster.summary())
        self.assertEqual(summary["scores"][0]["grade"], "高28届")
        self.assertEqual(summary["scores"][0]["gradeSource"], "history")
        self.assertEqual(summary["students"][0]["grade"], "初26届")
        self.assertIn("currentGrade", summary["students"][0])
        self.assertEqual(content(roster.export()), self.sample)

    def test_archive(self):
        req = dict(kind="legacy", data=self.sample)
        self.assertEqual(roster.upload(req)["added"], 1)
        self.assertEqual(content(roster.students())["students"], [])
        self.assertEqual(roster.upload(dict(req, commit=True))["added"], 1)
        self.assertEqual(roster.upload(dict(req, commit=True))["same"], 1)
        self.assertEqual(content(roster.export()), self.sample)
        self.assertNotIn("PRIVATE", roster.summary().body.decode())
        self.assertNotIn("PRIVATE", roster.students().body.decode())
        self.assertEqual(content(roster.detail("student1"))["idCard"], "PRIVATE")
        with self.assertRaises(HTTPException):
            roster.batch(dict(ids=["student1"], action="delete", versions={"student1": 1}))
        roster.batch(dict(ids=["student1"], action="update", versions={"student1": 1}, changes={"isActive": False}))
        self.assertFalse(content(roster.detail("student1"))["isActive"])
        self.assertEqual(len(content(roster.export())["scores"]), 1)

    def test_rollback_version_and_number(self):
        self.sample["scores"][0]["rawScore"] = 190
        with self.assertRaises(HTTPException):
            roster.upload(dict(kind="legacy", data=self.sample, commit=True))
        self.assertEqual(content(roster.students())["students"], [])
        key = roster.save(dict(name="测试甲", studentNo="00003"))["id"]
        with self.assertRaises(HTTPException):
            roster.save(dict(name="测试乙", studentNo="00003"))
        entry = content(roster.detail(key))
        roster.save(dict(entry, name="测试乙"))
        with self.assertRaises(HTTPException):
            roster.save(dict(entry, name="测试丙"))
        self.assertEqual(content(roster.detail(key))["name"], "测试乙")

    def test_paste(self):
        req = dict(kind="students", data="姓名\t学号\t竞赛班\n同名\t001\tA班\n同名\t002\tB班", commit=True)
        self.assertEqual(roster.upload(req)["added"], 2)
        self.assertEqual(roster.upload(req)["same"], 2)
        fail = dict(kind="awards", data="同名\t联赛\t2025\t省一", commit=True)
        self.assertTrue(roster.upload(fail)["errors"])
        req = dict(kind="awards",data="学号\t姓名\t年份\t赛事\t奖项\n001\t同名\t2025\t联赛\t省一", commit=True)
        self.assertEqual(roster.upload(req)["added"], 1)
        self.assertEqual(roster.upload(req)["same"], 1)
        roster.upload(dict(kind="students", data="姓名\t学号\t竞赛班\n同名\t001\tC班", commit=True))
        first, second = content(roster.students())["students"]
        self.assertEqual(first["competitionClass"], "C班")
        self.assertEqual([len(s["awards"]) for s in (first,second)], [1,0])


    def test_award_only_deletion_and_contact_opt_in(self):
        roster.upload(dict(kind="legacy", data=self.sample, commit=True))
        masked = content(roster.directory_columns(dict(columns=["parentPhone"])))
        self.assertNotIn("idCard", masked["students"][0])
        explicit = content(roster.directory_columns(dict(columns=["idCard"])))
        self.assertEqual(explicit["students"][0]["idCard"], "PRIVATE")
        payload = dict(items=[["student1", "award1"]], versions={"student1": 2})
        with self.assertRaises(HTTPException):
            roster.delete_awards(payload)
        payload["versions"]["student1"] = 1
        self.assertEqual(roster.delete_awards(payload)["count"], 1)
        archive = content(roster.export())
        self.assertEqual(archive["students"][0]["awards"], [])
        self.assertEqual(archive["scores"], self.sample["scores"])


if __name__ == "__main__":
    unittest.main()

