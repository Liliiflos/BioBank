"""Local checkpoints for student data. All operations share the teaching transaction."""
import hashlib
import json
import zlib
from contextlib import closing
from datetime import datetime, date
from fastapi import APIRouter, HTTPException
from mathbank import roster, scores

router = APIRouter(prefix="/api/study")
_TABLES = ("students", "exam_results", "exam_marks", "result_receipts")


def ensure_schema(db):
    db.execute("""CREATE TABLE IF NOT EXISTS teaching_snapshots(
        id INTEGER PRIMARY KEY, stamp TEXT, reason TEXT, people INTEGER, exams INTEGER, marks INTEGER,
        checksum TEXT, content BLOB)""")
    # Keep a high-water mark even when a replacement temporarily removes an ID.
    db.execute("""CREATE TABLE IF NOT EXISTS teaching_generation(
        id INTEGER PRIMARY KEY CHECK(id=1), current INTEGER NOT NULL)""")


def _rows(db):
    return {table: scores._rows(db, "SELECT * FROM "+table+" ORDER BY rowid") for table in _TABLES}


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


def snapshot(db, reason, rows=None):
    ensure_schema(db)
    rows = rows or _rows(db)
    raw = _pack(rows)
    now = datetime.now().isoformat(' ', timespec='seconds')
    cur = db.execute("""INSERT INTO teaching_snapshots(stamp,reason,people,exams,marks,checksum,content)
        VALUES(?,?,?,?,?,?,?)""", (now, reason, *_counts(rows), hashlib.sha256(raw).hexdigest(), zlib.compress(raw, 3)))
    return cur.lastrowid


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
        snaps = [dict(r) for r in db.execute("""SELECT id,stamp,reason,people,exams,marks FROM teaching_snapshots
                                               ORDER BY id DESC""")]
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
        return dict(counts=counts, snapshots=snaps, checks=checks, revision=_revision(rows))


@router.post("/snapshot")
def save():
    with roster._connect(True) as db:
        return dict(id=snapshot(db, '手动保存'))


def _checkpoint(db, entry):
    # Validate the complete snapshot before touching the active tables.
    try:
        decoder = zlib.decompressobj()
        raw = decoder.decompress(entry["content"]) + decoder.flush()
        if (not decoder.eof or decoder.unused_data or
                hashlib.sha256(raw).hexdigest() != entry["checksum"]):
            raise ValueError
        data = json.loads(raw)
        if not isinstance(data, dict):
            raise ValueError
        # Older local builds predate the replay-receipt table.
        data.setdefault("result_receipts", [])
        if set(data) != set(_TABLES):
            raise ValueError
        for table in _TABLES:
            records = data[table]
            if not isinstance(records, list):
                raise ValueError
            columns = list(db.execute(f"PRAGMA table_info({table})"))
            allowed = {v[1] for v in columns}
            required = {v[1] for v in columns if v[5] or (v[3] and v[4] is None)}
            for record in records:
                if not isinstance(record, dict) or not required <= record.keys() <= allowed:
                    raise ValueError
                if records[0].keys() != record.keys():
                    raise ValueError
                if 'version' in record and (type(record["version"]) is not int or record["version"] < 1):
                    raise ValueError
        if _counts(data) != (entry["people"], entry["exams"], entry["marks"]):
            raise ValueError
        students = set()
        for row in data["students"]:
            if not row["id"] or row["id"] in students:
                raise ValueError
            students.add(row["id"])
            for key in ("awards", "gradeHistory"):
                if key in row:
                    roster._entries(json.loads(row[key]), key, row["id"])
        exams, positions = {}, {}
        for row in data["exam_results"]:
            if not row["id"] or row["id"] in exams or type(row["total"]) is not int or row["total"] <= 0:
                raise ValueError
            exams[row["id"]] = row
            positions[row["id"]] = scores._restore_items(json.loads(row["items"]))
            if row.get("previous") is not None:
                previous = json.loads(row["previous"])
                if previous["exam"]["id"] != row["id"] or not isinstance(previous["rows"], list):
                    raise ValueError
        seen = set()
        for row in data["exam_marks"]:
            key = (row["studentId"], row["examId"])
            exam = exams[row["examId"]]
            if (row["studentId"] not in students or key in seen or type(row["raw"]) is not int
                    or not 0 <= row["raw"] <= exam["total"] or _invalid_marks(exam, row, positions)):
                raise ValueError
            seen.add(key)
        return data
    except (TypeError, ValueError, KeyError, OverflowError, zlib.error) as exc:
        raise HTTPException(409, "还原点校验异常，请选择其他还原点") from exc


@router.post("/restore")
def restore(payload:dict):
    with roster._connect(True) as db:
        before = _rows(db)
        _check(before, payload.get('revision'))
        if type(payload.get("id")) is not int or not 0 < payload["id"] < 2**63:
            raise HTTPException(400, "请核对还原点编号")
        entry = db.execute("SELECT * FROM teaching_snapshots WHERE id=?", (payload["id"],)).fetchone()
        if not entry:
            raise HTTPException(404, "还原点待刷新")
        data = _checkpoint(db, entry)
        undo = snapshot(db, "恢复历史资料前", before)
        for table in reversed(_TABLES):
            db.execute('DELETE FROM '+table)
        for table in _TABLES:
            if not data[table]:
                continue
            fields = list(data[table][0])
            statement='INSERT INTO '+table+' ('+','.join(fields)+') VALUES ('+','.join('?' for _ in fields)+')'
            db.executemany(statement, ([row[k] for k in fields] for row in data[table]))
        _advance_versions(db, before)
        return dict(counts=_counts(data), snapshotId=undo, revision=_revision(_rows(db)))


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
        undo = None
        if commit:
            _check(current, payload.get('revision'))
            _check(data,payload.get('checksum'))
            undo = snapshot(db,'整库替换前',current)
        for table in reversed(_TABLES):
            db.execute('DELETE FROM '+table)
        roster.import_legacy(db, data)
        if commit:
            _advance_versions(db, current)
        replacement = _rows(db)
        result = dict(before=_counts(current), after=_counts(replacement),
                      revision=_revision(replacement) if commit else rev,
                      checksum=_revision(data), snapshotId=undo)
        if not commit:
            db.rollback()
        return result
