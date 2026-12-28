"""Audit and transactional JSON replacement of teaching records."""
import hashlib
import json
from contextlib import closing
from datetime import date
from fastapi import APIRouter, HTTPException
from mathbank import roster, scores

router = APIRouter(prefix="/api/study")
_TABLES = ("students", "exam_results", "exam_marks", "result_receipts")


def ensure_schema(db):
    # Keep a high-water mark even when a replacement temporarily removes an ID.
    db.execute("""CREATE TABLE IF NOT EXISTS teaching_generation(
        id INTEGER PRIMARY KEY CHECK(id=1), current INTEGER NOT NULL)""")


def _rows(db):
    rows = {table: scores._rows(db, "SELECT * FROM "+table+" ORDER BY rowid") for table in _TABLES}
    rows["review_batches"] = scores._rows(db, "SELECT id,version FROM review_batches ORDER BY rowid")
    return rows


def _pack(rows):
    return json.dumps(rows, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf8")


def _revision(rows):
    return hashlib.sha256(_pack(rows)).hexdigest()


def _advance_versions(db, before):
    db.execute("INSERT OR IGNORE INTO teaching_generation VALUES(1,0)")
    previous = db.execute("SELECT current FROM teaching_generation WHERE id=1").fetchone()[0]
    for table in ("students", "exam_results"):
        previous = max(previous, max((r['version'] for r in before[table]), default=0),
                       db.execute(f"SELECT COALESCE(MAX(version),0) FROM {table}").fetchone()[0])
    generation = previous + 1
    if generation >= 2**53:
        raise HTTPException(409, "档案版本号超出范围")
    db.execute("UPDATE teaching_generation SET current=? WHERE id=1", (generation,))
    db.execute("UPDATE students SET version=?", (generation,))
    db.execute("UPDATE exam_results SET version=?", (generation,))


def _counts(rows):
    live = {r['id'] for r in rows['exam_results'] if not r['deleted']}
    return (len(rows['students']), len(live), sum(r['examId'] in live for r in rows['exam_marks']))


def _check(rows, expected):
    if not expected or expected != _revision(rows):
        raise HTTPException(409, "当前资料已有更新，请刷新后核对")


def _invalid_marks(exam, row, positions):
    """A partial row may carry an external total if it fits the known maximum."""
    try:
        values = json.loads(row['marks'])
        if not isinstance(values, list):
            return True
        if not values:
            return False
        if exam['id'] not in positions:
            positions[exam['id']] = json.loads(exam['items'])
        targets = positions[exam['id']]
        if not isinstance(targets, list) or len(values) != len(targets):
            return True
        subtotal = remaining = 0
        partial = False
        for value, item in zip(values, targets):
            maximum = scores._units(item['score'])
            if value is None:
                partial |= maximum is None
                remaining += maximum or 0
            elif type(value) is not int or value < 0 or (maximum is not None and value > maximum):
                return True
            else:
                subtotal += value
        return row['raw'] < subtotal or (not partial and row['raw'] > subtotal + remaining)
    except (ValueError, TypeError, KeyError):
        return True


@router.get("/overview")
def overview():
    with roster._connect() as db:
        rows = _rows(db)
        counts = _counts(rows)
        exams = [e for e in rows['exam_results'] if not e['deleted']]
        by_id = {e["id"]: e for e in exams}
        seen = set()
        names = {}
        students = {s["id"] for s in rows["students"]}
        known = {e["id"] for e in rows["exam_results"]}
        positions = {}
        for student in rows['students']:
            names[student['name']] = names.get(student['name'], 0) + 1
        checks = {k:[] for k in ('考试日期待核','未来日期','总分越界','关联记录待核','重复成绩','重名学生',
                                   '成绩为空','试卷待关联','卷面版本变化','小题分待核','班组待补')}
        for name, n in names.items():
            if n > 1:
                checks['重名学生'].append({'name':name+' × '+str(n)})
        for s in rows['students']:
            if not s["competitionClass"]:
                checks["班组待补"].append(dict(name=s["name"],studentId=s["id"]))
        for m in rows['exam_marks']:
            eid, sid = m['examId'], m['studentId']
            if eid not in known or sid not in students:
                checks["关联记录待核"].append(dict(name=sid+' · '+eid))
            if eid not in by_id:
                continue
            ex = by_id[eid]
            item = dict(name=ex['name']+' · '+sid, examId=eid)
            if not 0 <= m['raw'] <= ex['total']:
                checks['总分越界'].append(item)
            if _invalid_marks(ex, m, positions):
                checks['小题分待核'].append(item)
            if (eid,sid) in seen:
                checks["重复成绩"].append(item)
            seen.add((eid,sid))
        with_scores = {p[0] for p in seen}
        revisions = {}
        if any(e['paperKey'] for e in exams):
            with closing(scores._bank()) as bank:
                revisions = scores._revision_index(bank)
        for ex in exams:
            item = dict(name=ex['name'],examId=ex['id'])
            try:
                if date.fromisoformat(ex["date"])>date.today():
                    checks["未来日期"].append(item)
            except (ValueError, TypeError):
                checks["考试日期待核"].append(item)
            if ex['id'] not in with_scores:
                checks['成绩为空'].append(item)
            state = scores._paper_state(ex, revisions)
            if state == 'unlinked':
                checks['试卷待关联'].append(item)
            if state in ('missing','changed'):
                checks['卷面版本变化'].append(item)
        return dict(counts=counts, checks=checks, revision=_revision(rows))


@router.post("/replace")
def replace(payload:dict):
    with roster._connect(True) as db:
        data = payload.get('data')
        commit = payload.get("commit", False)
        if type(commit) is not bool:
            raise HTTPException(400, "请核对替换操作")
        if not isinstance(data,dict) or not all(isinstance(data.get(k),list) for k in ('students','scores','exams')) or not data['students']:
            raise ValueError("请选择含名册、考试与成绩的完整 JSON")
        current = _rows(db)
        rev = _revision(current)
        if commit:
            _check(current, payload.get('revision'))
            _check(data,payload.get('checksum'))
        for table in reversed(_TABLES):
            db.execute('DELETE FROM '+table)
        roster.import_legacy(db, data)
        if commit:
            _advance_versions(db, current)
        replacement = _rows(db)
        result = dict(before=_counts(current), after=_counts(replacement),
                      revision=_revision(replacement) if commit else rev,
                      checksum=_revision(data))
        if not commit:
            db.rollback()
        return result
