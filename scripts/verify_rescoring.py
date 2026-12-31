"""End-to-end grade/merge/undo and individualized retests on synthetic papers."""
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import tempfile
from unittest import TestCase, main
from unittest.mock import patch
import zlib

from fastapi import HTTPException
from mathbank import roster, scores, rescoring
from scripts.verify_scores import sample_bank, result
from scripts.verify_wrong_papers import _question


class Retest(TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        bank = Path(folder.name)/"fixture.db"
        sample_bank(bank)
        for key,value in (("DATABASE_FILE",bank),("DB",Path(folder.name)/"scores.db")):
            mock=patch.object(scores,key,value)
            mock.start()
            self.addCleanup(mock.stop)
        questions = [_question(i+1,key) for i,key in enumerate(["TFFF","FTTT","TTTT"])]
        with closing(sqlite3.connect(bank)) as db,db:
            db.execute("UPDATE bio_source_papers SET package=?",
                       (zlib.compress(json.dumps(dict(questions=questions)).encode()),))
            db.execute("UPDATE bio_question_origins SET score=2,number=position")
        with scores._connect(True) as db:
            scores.ensure_schema(db)
            roster.import_legacy(db,dict(students=[dict(id="a",studentNo="001",name="同名"),
                                                   dict(id="b",studentNo="002",name="同名")]))
        self.payload=dict(name="测试",paperKey="source:abc",totalScore=6,date="2026-01-01",
                          scanPositions=[1,2],autoStart=True,rows=[
                              dict(examNo="001",name="同名",answers=["FTTT","FFFF"],rawScore="2"),
                              dict(examNo="002",name="同名",answers=["TFFF","TTTT"],rawScore="2")])

    def commit(self, payload):
        report=result(scores.preview(payload))
        self.assertTrue(report['ok'],report['errors'])
        return result(scores.import_results(dict(payload,token=report['token'])))

    def test_retest(self):
        original=self.commit(self.payload)
        eid=original["examId"]
        self.assertEqual(original['scanPositions'],[2,3])
        self.assertEqual(original['rows'][0]['marks'],[None,2,0])
        self.assertEqual(original['rows'][1]['scan']['errorsPerItem'],[None,4,0])
        more=dict(id=eid,version=1,scanPositions=[1],rows=[
                  dict(examNo="001",answers=["TFFF"]),dict(examNo="002",answers=["TTFF"])])
        merged=self.commit(more)
        self.assertEqual(merged['rows'][0]['marks'],[2,2,0])
        self.assertEqual(merged['rows'][1]['marks'],[1,0,2])
        updated=self.commit(dict(id=eid,version=2,rows=[dict(studentId='a',marks=[1,2,0])]))
        scores.undo(eid,dict(version=updated['version']))
        exam=result(scores.exam_details(eid))
        self.assertEqual(next(x['scan']['responses'] for x in exam['scores'] if x['studentId']=='a'),
                         ['TFFF','FTTT','FFFF'])
        args=dict(version=exam['exam']['version'],studentIds=['a','b'],limit=1,priority='errors',numbering='original')
        batch=rescoring.create_review(eid,args)
        self.assertEqual([p['items'][0]['number'] for p in batch['papers']],['3','2'])
        bid=batch["id"]
        rows=[dict(name=p['name'],examNo=p['studentNo'],paperCode=p['paperCode'],answers=['TTTT'])
              for p in reversed(batch['papers'])]
        payload=dict(version=1,rows=rows)
        report=rescoring.preview(bid,payload)
        self.assertFalse(report['errors'])
        self.assertEqual(report['results']['a']['rawScore'],2)
        self.assertEqual(report['results']['b']['rawScore'],1)
        for invalid in ([dict(rows[0],paperCode=rows[1]['paperCode'])],
                        [dict(answers=['TTTT'],name='同名')],[rows[0]]*2):
            bad=rescoring.preview(bid,dict(payload,rows=invalid))
            self.assertTrue(bad['errors'])
            self.assertFalse(bad['token'])
        with self.assertRaises(HTTPException):
            rescoring.save(bid,dict(payload,token=report['token'],rows=rows[:1]))
        self.assertEqual(rescoring.review(bid)['results'],{})
        saved=rescoring.save(bid,dict(payload,token=report['token']))
        self.assertEqual(saved['results'],report['results'])
        with self.assertRaises(HTTPException):
            rescoring.save(bid,dict(payload,token=report['token']))
        self.assertTrue(rescoring.preview(bid,dict(payload,version=2))['errors'])
        self.assertEqual(result(scores.exam_details(eid)),exam)
        self.assertEqual(rescoring.review(bid)['version'],2)
        self.assertEqual(len(rescoring.list_reviews(eid)),1)

    def test_legacy_codes_and_printable_codes_are_interchangeable(self):
        eid = self.commit(self.payload)["examId"]
        batch = rescoring.create_review(eid, dict(version=1, studentIds=["a", "b"], limit=1))
        bid = batch["id"]
        old = {"a":"RABC123DEF456-001", "b":"RABC123DEF456-002"}
        with scores._connect(True) as db:
            _, snapshot = rescoring._batch(db, bid)
            for paper in snapshot["papers"]:
                paper["paperCode"] = old[paper["studentId"]]
            db.execute("UPDATE review_batches SET papers=? WHERE id=?",
                       (zlib.compress(json.dumps(snapshot).encode()), bid))
        public = rescoring.review(bid)
        new = {p["studentId"]:p["paperCode"] for p in public["papers"]}
        self.assertEqual(len(set(new.values())), 2)
        self.assertTrue(set(new.values()).isdisjoint(old.values()))
        self.assertEqual(public, rescoring.review(bid))
        def check(codes):
            payload = dict(version=1, kind="total", rows=[
                dict(paperCode=codes["b"], rawScore=2), dict(paperCode=codes["a"], rawScore=1)])
            report = rescoring.preview(bid, payload)
            self.assertFalse(report["errors"])
            self.assertEqual({k:r["paperCode"] for k,r in report["results"].items()},new)
            return report, payload
        by_new, payload = check(new)
        by_old, legacy = check(old)
        self.assertEqual(by_new["results"], by_old["results"])
        conflict = rescoring.preview(bid,dict(version=1,kind="total",rows=[
            dict(paperCode=new["a"],rawScore=2),dict(paperCode=old["a"],rawScore=1)]))
        self.assertTrue(conflict["errors"])
        saved = rescoring.save(bid,dict(legacy,token=by_old["token"]))
        self.assertEqual(saved["results"],by_new["results"])
        kept = rescoring.delete_personal_papers(bid,dict(version=2,studentIds=["b"]))["group"]
        self.assertEqual(kept["papers"][0]["paperCode"],new["a"])
        self.assertFalse(rescoring.preview(bid,dict(version=3,replace=True,kind="total",
            rows=[dict(paperCode=old["a"],rawScore=2)]))["errors"])

    def test_combined_groups_and_grades(self):
        with closing(sqlite3.connect(scores.DATABASE_FILE)) as db, db:
            package=dict(questions=[_question(i+1,key) for i,key in enumerate(["FFTT","FTFT","TTFF"])])
            db.execute("INSERT INTO bio_source_papers VALUES ('two','第二卷',2026,'学校考试',3,?,'rev2')",
                       (zlib.compress(json.dumps(package).encode()),))
            db.execute("INSERT INTO questions SELECT id+100,question_type,difficulty,created_at FROM questions")
            db.execute("""INSERT INTO bio_question_origins
                        SELECT question_id+100,'two',position,number,section,score FROM bio_question_origins""")
        dates=("01","02","03")
        def create(key, date, rows):
            return self.commit(dict(name="复测"+date,paperKey="source:"+key,totalScore=6,
                              date="2026-01-"+date,rows=[dict(studentId=s,marks=m) for s,m in rows]))["examId"]
        a=create("abc",dates[0],[("a",[1,2,2]),("b",[0,2,2])])
        b=create("two",dates[1],[("a",[0,2,0])])
        c=create("abc",dates[2],[("a",[0,2,2])])
        args=dict(sources=[dict(id=i,version=1) for i in (a,b,c)],studentIds=["a","b"],
                  numbering="original",priority="loss",limit=3)
        people=result(rescoring.review_students(args))["students"]
        self.assertEqual({p["studentId"]:p["count"] for p in people},{"a":3,"b":1})
        batch=rescoring.create_review(a,args)
        left,right=batch["papers"]
        self.assertEqual([q["number"] for q in left["items"]],["卷2·1","卷2·3","卷3·1"])
        self.assertEqual([q["key"] for q in left["items"]],["FFTT","TTFF","TFFF"])
        self.assertEqual((left["available"],right["count"]),(3,1))
        self.assertEqual(rescoring.list_reviews(b)[0]["id"],batch["id"])
        self.assertEqual(result(rescoring.review_groups())["groups"][0]["total"],2)
        report=rescoring.preview(batch["id"],dict(version=1,kind="marks",
             rows=[dict(paperCode=right["paperCode"],answers=["2","",""]),
                   dict(paperCode=left["paperCode"],answers=["1","0.2","2"])]))
        self.assertEqual(report["results"]["a"]["rawScore"],3.2)
        self.assertTrue(report["token"])
        raw=dict(version=1,kind="total",rows=[dict(paperCode=left["paperCode"],rawScore="5.5")])
        check=rescoring.preview(batch["id"],raw)
        saved=rescoring.save(batch["id"],dict(raw,token=check["token"]))
        self.assertEqual(saved["results"]["a"]["rawScore"],5.5)
        self.assertEqual(result(rescoring.review_groups())["groups"][0]["marked"],1)
        for kind,extra in [("total",dict(rawScore="7")),("marks",dict(answers=["1","2","3"])),
                           ("marks",dict(answers=["1","0","2"],rawScore=4))]:
            invalid=rescoring.preview(batch["id"],dict(version=2,kind=kind,replace=True,
                    rows=[dict(paperCode=left["paperCode"],**extra)]))
            self.assertTrue(invalid["errors"])
            self.assertFalse(invalid["token"])
        with self.assertRaises(HTTPException):
            rescoring.create_review(a,dict(args,sources=[dict(id=a,version=1),dict(id=b,version=2)]))
        with self.assertRaises(HTTPException):
            rescoring.create_review(a,dict(args,sources=[dict(id=a,version=1)]*2))

    def test_partial_scan_total(self):
        first = self.commit(dict(self.payload,autoScanTotal=True))
        self.assertEqual(first['scanTotalScore'],4)
        eid = first['examId']
        self.assertEqual(result(scores.exam_details(eid))['exam']['totalScore'],4)
        more = dict(id=eid,version=1,autoScanTotal=True,scanPositions=[1],rows=[
            dict(examNo="001",answers=["TFFF"]),dict(examNo="002",answers=["TTFF"])])
        self.assertEqual(self.commit(more)['scanTotalScore'],6)
        self.assertEqual(self.commit(dict(more,version=2))['scanTotalScore'],6)

    def test_partial_manual_total(self):
        first = self.commit(dict(self.payload,totalScore=5,autoScanTotal=False))
        self.assertEqual(first['scanTotalScore'],5)
        more = dict(id=first['examId'],version=1,autoScanTotal=True,scanPositions=[1],
                    rows=[dict(examNo="001",answers=["TFFF"])])
        self.assertEqual(self.commit(more)['scanTotalScore'],5)
        ordinary = self.commit(dict(self.payload,name="分数表",scanPositions=None,
                                    rows=[dict(examNo="001",rawScore=2,marks=[None,2,0])]))
        self.assertEqual(result(scores.exam_details(ordinary['examId']))['exam']['totalScore'],6)

    def test_wrong_range_and_blanks(self):
        for bad in (dict(scanPositions=[1,1]),dict(scanPositions=[1,4]),dict(rows=[
                    dict(examNo="001",answers=["",""])]),dict(rows=[
                    dict(examNo="001",answers=["X","TTTT"])])):
            self.assertFalse(result(scores.preview(dict(self.payload,**bad)))['ok'])
        self.assertFalse(result(scores.list_results())['exams'])


if __name__=="__main__":
    main()
