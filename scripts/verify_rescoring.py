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
