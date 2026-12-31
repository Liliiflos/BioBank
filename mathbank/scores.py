"""Post-exam score records. Machine scores are inputs, never inferred from answers.

The question-bank connection is read-only. Persist the paper order and topic labels
once so that later edits to the live question bank cannot reclassify old results.
Scores are stored in ten-thousandths. No arithmetic is done on rounded display values.
"""
from bisect import bisect_left, bisect_right
from collections import defaultdict
from contextlib import closing, contextmanager
from datetime import date
from decimal import Decimal, InvalidOperation
from functools import lru_cache
import hashlib
import hmac
import json
import math
import re
import secrets
import sqlite3
import statistics
import unicodedata
import uuid
import zlib

from fastapi import APIRouter, HTTPException
from fastapi.responses import JSONResponse
from .bio_sources import source_fields

from mathbank.paths import DATABASE_FILE, PROJECT_ROOT, TEACHING_FILE

router = APIRouter(prefix="/api/results")
DB = TEACHING_FILE
SCALE = 10_000
_SCORE_STEP = Decimal("0.0001")
_MAX_SCORE = 10_000_000
_PREVIEW_KEY = secrets.token_bytes(32)


def ensure_schema(db):
    # Use execute, not executescript: migration and legacy imports share caller transaction.
    db.execute("""CREATE TABLE IF NOT EXISTS exam_results(
        id TEXT PRIMARY KEY, name TEXT NOT NULL, date TEXT NOT NULL,
        paperType TEXT NOT NULL, paperKey TEXT NOT NULL, paperTitle TEXT NOT NULL,
        total INTEGER NOT NULL CHECK(total>0), items TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1, deleted INTEGER NOT NULL DEFAULT 0,
        previous TEXT, paperRevision TEXT NOT NULL DEFAULT '')""")
    if "paperRevision" not in {col[1] for col in db.execute("PRAGMA table_info(exam_results)")}:
        db.execute("ALTER TABLE exam_results ADD COLUMN paperRevision TEXT NOT NULL DEFAULT ''")
    db.execute("""CREATE TABLE IF NOT EXISTS exam_marks(
        examId TEXT NOT NULL REFERENCES exam_results(id) ON DELETE CASCADE,
        studentId TEXT NOT NULL REFERENCES students(id) ON DELETE RESTRICT,
        raw INTEGER NOT NULL CHECK(raw>=0), marks TEXT NOT NULL,
        grade TEXT NOT NULL, competitionClass TEXT NOT NULL,
        PRIMARY KEY(examId, studentId))""")
    db.execute("CREATE INDEX IF NOT EXISTS student_marks ON exam_marks(studentId)")
    if "scan" not in {col[1] for col in db.execute("PRAGMA table_info(exam_marks)")}:
        db.execute("ALTER TABLE exam_marks ADD COLUMN scan TEXT NOT NULL DEFAULT '{}'")
    db.execute("""CREATE TABLE IF NOT EXISTS review_batches(
        id TEXT PRIMARY KEY, examId TEXT NOT NULL REFERENCES exam_results(id) ON DELETE CASCADE,
        created TEXT NOT NULL, title TEXT NOT NULL, version INTEGER NOT NULL,
        papers BLOB NOT NULL, results TEXT NOT NULL DEFAULT '{}')""")
    db.execute("CREATE INDEX IF NOT EXISTS review_exam ON review_batches(examId)")
    db.execute("CREATE INDEX IF NOT EXISTS paper_results ON exam_results(paperKey, date)")
    db.execute("CREATE TABLE IF NOT EXISTS result_receipts(token TEXT PRIMARY KEY, examId TEXT NOT NULL)")


@contextmanager
def _connect(write=False):
    with closing(sqlite3.connect(DB, timeout=15)) as db:
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
        try:
            yield db
            db.commit()
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        except sqlite3.IntegrityError as exc:
            raise HTTPException(409, "成绩或学生记录已有变更，请刷新后重试") from exc


def _rows(db, sql, args=()):
    cur = db.execute(sql, args)
    names = [c[0] for c in cur.description]
    return [dict(zip(names, row)) for row in cur]


def _dump(data):
    return json.dumps(data, ensure_ascii=False, separators=(",", ":"), sort_keys=True, allow_nan=False)


def _json(**data):
    return JSONResponse(content=data, headers={"Cache-Control": "no-store"})


def _text(value, maxlen=220):
    if isinstance(value, (list, dict, bool)):
        raise ValueError("请核对字段类型")
    value = "" if value is None else str(value).strip()
    if len(value) > maxlen or re.search(r"[\x00-\x1f\ud800-\udfff]", value):
        raise ValueError(f"字段应为单行文字，长度上限 {maxlen}")
    return value


def _id(value):
    s = _text(value)
    if s in (".", "..") or re.search(r"[/\\?#]", s):
        raise ValueError("请核对编号")
    return s


def clean_score_decimal(num):
    """Remove the few binary64 steps of drift from a spreadsheet sum."""
    if not num.is_finite() or num.as_tuple().exponent >= -4 or not 0 < num <= _MAX_SCORE:
        return num
    nearest = num.quantize(_SCORE_STEP)
    # Allow accumulated roundoff from long sums of fractional marks and
    # up to eight binary64 steps for larger scores (at most 1.5e-8 points).
    tolerance = max(Decimal('1e-12'), Decimal.from_float(8 * math.ulp(float(num))))
    if nearest and abs(num - nearest) <= tolerance:
        return nearest
    return num


def _units(value, label="分数"):
    if value is None or isinstance(value, str) and not value.strip():
        return None
    try:
        text = unicodedata.normalize("NFKC", _text(value, 48))
        if not re.fullmatch(r"[+]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)", text):
            raise ValueError
        num = clean_score_decimal(Decimal(text))
        if not 0 <= num <= _MAX_SCORE or num != num.quantize(_SCORE_STEP):
            raise ValueError
        return int(num * SCALE)
    except (InvalidOperation, ValueError) as exc:
        raise ValueError(f"{label}应为 0 至 10000000 的数字，保留至多四位小数") from exc


def _points(num):
    return None if num is None else num / SCALE


def _point_label(units):
    return format(Decimal(units) / SCALE, 'f')


def _ratio(x, y):
    return round(100 * x / y, 4) if y else None


def _metadata(row):
    name = _text(row.get("name"))
    if not name:
        raise ValueError("请填写成绩名称")
    try:
        day = date.fromisoformat(_text(row.get("date"))).isoformat()
    except ValueError as exc:
        raise ValueError("请填写有效日期") from exc
    total = _units(row.get("totalScore"), "满分")
    if not total:
        raise ValueError("满分应为正数")
    return dict(name=name, date=day, paperType=_text(row.get("paperType")), total=total)


@lru_cache(maxsize=1)
def _topics():
    result = {}
    book = json.loads((PROJECT_ROOT / "bio_taxonomy.json").read_text(encoding="utf-8-sig"))
    for branch in book["disciplines"]:
        sections = {i["id"]: i["title"] for i in branch["sections"]}
        for t in branch["topics"]:
            result[t["id"]] = dict(topic=t["title"], subject=branch["title"],
                                   module=sections[t["section"]])
    return result


def _bank():
    db = sqlite3.connect(DATABASE_FILE.resolve().as_uri() + "?mode=ro", uri=True, timeout=15)
    db.row_factory = sqlite3.Row
    db.execute("BEGIN")
    return db


def _revision_index(bank):
    """Read all identities in two queries, without fetching paper packages or question text."""
    values = {"source:" + key: revision for key, revision in
              bank.execute("SELECT id,digest FROM bio_source_papers")}
    fingerprints = {}
    for key, created, position, qid, score, birth in bank.execute("""
            SELECT p.id,p.created_at,pq.order_index,pq.question_id,pq.score,q.created_at
              FROM papers p LEFT JOIN paper_questions pq ON pq.paper_id=p.id
              LEFT JOIN questions q ON q.id=pq.question_id ORDER BY p.id,pq.order_index"""):
        if key not in fingerprints:
            fingerprints[key] = hashlib.sha256(str(created).encode())
        fingerprints[key].update(_dump([position, qid, score, birth]).encode())
    values.update({"saved:" + str(k): v.hexdigest() for k, v in fingerprints.items()})
    return values


def _paper_state(exam, revisions):
    key = exam["paperKey"]
    if not key:
        return "unlinked"
    if key not in revisions:
        return "missing"
    if not exam.get("paperRevision") or revisions[key] != exam["paperRevision"]:
        return "changed"
    return "current"


def _resolve_papers(exams, details=None, revisions=None):
    if revisions is not None:
        for exam in exams:
            exam["paperState"] = _paper_state(exam, revisions)
        return
    if not any(e["paperKey"] for e in exams):
        for exam in exams:
            exam["paperState"] = "unlinked"
        return
    with closing(_bank()) as bank:
        revisions = _revision_index(bank)
        for exam in exams:
            exam["paperState"] = _paper_state(exam, revisions)
        if details:
            exam = exams[0]
            positions = None
            if exam["paperKey"].startswith("source:"):
                positions = dict(bank.execute("""SELECT position,question_id FROM bio_question_origins
                                      WHERE paper_id=?""", (exam["paperKey"][7:],)))
            for row in details:
                if exam["paperState"] != "current" or (positions is not None and
                        positions.get(row["position"]) != row["questionId"]):
                    row["questionId"] = None


def _source_columns(bank):
    # This read-only connection also serves v19 packages before the next launch.
    columns = {row[1] for row in bank.execute("PRAGMA table_info(bio_source_papers)")}
    return ("p.source_category,p.institution" if {"source_category", "institution"} <= columns
            else "NULL source_category,NULL institution")


def _paper_list():
    with closing(_bank()) as bank:
        # Older read-only archives may predate the catalog index.
        indexes = bank.execute("PRAGMA index_list(bio_source_papers)")
        indexed = "INDEXED BY ix_bio_paper_catalog" if any(r[1] == "ix_bio_paper_catalog" for r in indexes) else ""
        rows = _rows(bank, f"""
            SELECT 'source:'||p.id paperKey,p.title,p.year,p.source,p.expected_count count,
                   {_source_columns(bank)},
                   CASE WHEN count(q.score)=p.expected_count THEN round(sum(q.score),4) END totalScore
              FROM bio_source_papers p {indexed} LEFT JOIN bio_question_origins q ON q.paper_id=p.id
             GROUP BY p.id ORDER BY year DESC,p.title""")
        for row in rows:
            row.update(source_fields(row["source"], row["source_category"], row["institution"]))
        rows += _rows(bank, """
            SELECT 'saved:'||p.id paperKey,p.title,substr(p.created_at,1,4) year,
                   '我的试卷' source,count(q.id) count,p.total_score totalScore
              FROM papers p LEFT JOIN paper_questions q ON q.paper_id=p.id
             GROUP BY p.id ORDER BY p.id DESC""")
        revisions = _revision_index(bank)
        for row in rows:
            row["paperRevision"] = revisions[row["paperKey"]]
        return rows


def _paper(key):
    kind, _, search = key.partition(":")
    with closing(_bank()) as bank:
        if kind == "source":
            paper = bank.execute(f"""SELECT title,year,source,expected_count count,digest paperRevision,
                                   {_source_columns(bank)} FROM bio_source_papers p
                                   WHERE id=?""", (search,)).fetchone()
            if not paper:
                raise ValueError("请重新选择原卷")
            paper = dict(paper, **source_fields(paper["source"], paper["source_category"], paper["institution"]))
            fields = """o.position,o.number,o.section,o.score,o.question_id questionId,
                        q.question_type questionType,q.difficulty,t.topic_id topicId"""
            rows = _rows(bank, f"""SELECT {fields}
                       FROM bio_question_origins o JOIN questions q ON q.id=o.question_id
                  LEFT JOIN bio_question_topics t ON t.question_id=q.id AND t.role='primary'
                      WHERE o.paper_id=? ORDER BY o.position""", (search,))
            # An original can survive removal of individual questions from the library.
            if len(rows) < paper["count"]:
                packed = bank.execute("SELECT package FROM bio_source_papers WHERE id=?", (search,)).fetchone()[0]
                try:
                    package = json.loads(zlib.decompress(packed))
                    current = {r["position"]: r for r in rows}
                    rows = [current.get(i) or dict(
                        position=i, number=str(q["number"]), section=q.get("section", ""),
                        score=q.get("score"), questionId=None, questionType=q.get("question_type", ""),
                        difficulty=q.get("difficulty", ""),
                        topicId=next((v["id"] for v in q["topics"] if v["role"] == "primary"), ""))
                            for i, q in enumerate(package["questions"], 1)]
                except (ValueError, TypeError, KeyError, zlib.error) as exc:
                    raise ValueError("原卷题位待核对") from exc
            if len(rows) != paper["count"]:
                raise ValueError("原卷题量待核对")
        elif kind == "saved" and re.fullmatch(r"[1-9][0-9]*", search):
            paper = bank.execute("""SELECT title,substr(created_at,1,4) year,'我的试卷' source
                                    FROM papers WHERE id=?""", (search,)).fetchone()
            if not paper:
                raise ValueError("请重新选择已保存试卷")
            rows = _rows(bank, """SELECT p.order_index position, p.score,p.question_id questionId,
                        o.number originalNumber,o.paper_id sourceId,q.question_type questionType,
                        q.difficulty,t.topic_id topicId
                   FROM paper_questions p JOIN questions q ON q.id=p.question_id
              LEFT JOIN bio_question_origins o ON o.question_id=q.id
              LEFT JOIN bio_question_topics t ON t.question_id=q.id AND t.role='primary'
                  WHERE p.paper_id=? ORDER BY p.order_index""", (search,))
            for i, row in enumerate(rows, 1):
                row.update(position=i, number=str(i), section="")
        else:
            raise ValueError("请核对试卷编号")
        revision = paper["paperRevision"] if kind == "source" else _revision_index(bank)[key]
    scores = []
    for i, row in enumerate(rows, 1):
        if row["position"] != i:
            raise ValueError("试卷中的题位顺序待核对")
        row.update(_topics().get(row["topicId"], dict(topic="待归类", subject="待归类", module="待归类")))
        scores.append(_units(row["score"], f"第 {i} 题满分"))
    total = _points(sum(scores)) if scores and None not in scores else None
    return dict(dict(paper), paperKey=key, paperRevision=revision, totalScore=total, count=len(rows), items=rows)


def _existing(db, key, *, deleted=False):
    sql = """SELECT id,name,date,paperType,paperKey,paperTitle,paperRevision,total,items,version,deleted,
                    previous IS NOT NULL canUndo FROM exam_results WHERE id=?"""
    entries = _rows(db, sql, (key,))
    if not entries or entries[0]["deleted"] and not deleted:
        raise HTTPException(404, "请刷新成绩列表")
    result = entries[0]
    result["items"] = json.loads(result["items"])
    return result


def _check_version(record, version):
    if type(version) is not int or version != record["version"]:
        raise HTTPException(409, "该批次已有变更，请刷新后核对")


def _marks(db, key):
    data = _rows(db, """SELECT studentId,raw,marks,grade,competitionClass,scan
                       FROM exam_marks WHERE examId=? ORDER BY studentId""", (key,))
    for entry in data:
        entry["marks"] = json.loads(entry["marks"])
        entry["scan"] = json.loads(entry["scan"])
    return {e["studentId"]: e for e in data}


def _new_record():
    return dict(id="", paperKey="", paperTitle="", paperRevision="", items=[], version=0, deleted=0)


def _save(db, record, rows, *, previous=None):
    params = dict(record, items=_dump(record["items"]), version=record["version"] + 1,
                  previous=_dump(previous) if previous else None)
    params.setdefault("paperRevision", "")
    db.execute("""INSERT INTO exam_results(id,name,date,paperType,paperKey,paperTitle,total,
                                           items,version,deleted,previous,paperRevision)
               VALUES (:id,:name,:date,:paperType,:paperKey,:paperTitle,:total,
                       :items,:version,:deleted,:previous,:paperRevision)
               ON CONFLICT(id) DO UPDATE SET name=:name,date=:date,paperType=:paperType,
                  paperKey=:paperKey,paperTitle=:paperTitle,total=:total,items=:items,
                  version=:version,deleted=:deleted,previous=:previous,paperRevision=:paperRevision""", params)
    db.executemany("""INSERT INTO exam_marks(examId,studentId,raw,marks,grade,competitionClass,scan)
                      VALUES (:examId,:studentId,:raw,:marks,:grade,:competitionClass,:scan)
                      ON CONFLICT(examId,studentId) DO UPDATE SET raw=:raw,marks=:marks,
                          grade=:grade,competitionClass=:competitionClass,scan=:scan""",
                   (dict(row, examId=record["id"], marks=_dump(row["marks"]),scan=_dump(row.get("scan",{}))) for row in rows))


def _paper_link(record, key, has_items):
    if record["paperKey"] == key:
        return
    if has_items:
        raise ValueError("该批次的小题分已绑定卷面，请保留当前试卷编号")
    info = _paper(key) if key else {"title": "", "items": []}
    record.update(paperKey=key, paperTitle=info["title"], paperRevision=info.get("paperRevision", ""),
                  items=info["items"])


def _summary(record, nums, has_items):
    fields = ("id", "name", "date", "paperType", "paperKey", "paperTitle", "paperRevision", "version")
    exam = {k: record[k] for k in fields}
    exam.update(totalScore=_points(record["total"]), hasItems=has_items, count=len(nums),
                canUndo=bool(record["canUndo"]), deleted=bool(record["deleted"]),
                itemCount=record.get("itemCount", len(record.get("items", []))))
    exam.update(mean=round(_points(statistics.mean(nums)), 6) if nums else None,
                median=_points(statistics.median(nums)) if nums else None,
                min=_points(min(nums, default=None)), max=_points(max(nums, default=None)))
    return exam


def _grade_at(student, day):
    """Use the same academic-year boundaries as student growth reports."""
    from mathbank.roster import grade_at
    return grade_at(student, day)[0]


def _grade_index(db):
    people = _rows(db, "SELECT id,name,studentNo,grade,competitionClass,administrativeClass,gradeHistory FROM students")
    for person in people:
        person["gradeHistory"] = json.loads(person["gradeHistory"])
    return {s["id"]: s for s in people}


def _decorate(entry, person, day):
    entry.update(name=person["name"], studentNo=person["studentNo"],
                 grade=entry["grade"] or _grade_at(person, day),
                 competitionClass=entry["competitionClass"] or person["competitionClass"])
    return entry


def _list_exams(db, deleted=False, revisions=None):
    exams = _rows(db, """SELECT id,name,date,paperType,paperKey,paperTitle,paperRevision,total,version,deleted,
                       previous IS NOT NULL canUndo,json_array_length(items) itemCount
                       FROM exam_results WHERE deleted=? ORDER BY date DESC,rowid DESC""", (int(deleted),))
    scores = defaultdict(list)
    marked = set()
    people = _grade_index(db)
    groups = defaultdict(set)
    for exam_id, raw, has, sid, day, grade, klass in db.execute("""
                          SELECT m.examId,m.raw,m.marks<>'[]',m.studentId,e.date,m.grade,m.competitionClass
                          FROM exam_marks m JOIN exam_results e ON e.id=m.examId
                          WHERE e.deleted=?""", (int(deleted),)):
        scores[exam_id].append(raw)
        s = people[sid]
        groups[exam_id].add((grade or _grade_at(s, day), klass or s["competitionClass"]))
        if has:
            marked.add(exam_id)
    data = [_summary(e, scores[e["id"]], e["id"] in marked) for e in exams]
    for exam in data:
        exam["groups"] = sorted(groups[exam["id"]])
    _resolve_papers(data, revisions=revisions)
    return data


def _score_rows(entries):
    raw_scores = sorted(s["raw"] for s in entries)
    if not raw_scores:
        return []
    avg = statistics.mean(raw_scores)
    sd = statistics.pstdev(raw_scores)
    out = []
    for e in entries:
        raw = e["raw"]
        left, right = bisect_left(raw_scores, raw), bisect_right(raw_scores, raw)
        out.append(dict(studentId=e["studentId"], name=e.get("name", ""),
                        grade=e["grade"], competitionClass=e["competitionClass"],
                        studentNo=e.get("studentNo", ""), rawScore=_points(raw),
                        marks=[_points(v) for v in e["marks"]],
                        rank=len(raw_scores)-right+1, percentile=round(50*(left+right)/len(raw_scores), 6),
                        t=round(50 + 10*(raw-avg)/sd, 6) if sd else 50.0))
    return sorted(out, key=lambda s: (s["rank"], s["name"], s["studentId"]))


def _analyze(items, records, aggregate):
    columns = [r["marks"] for r in records if r["marks"]]
    data = []
    for n, item in enumerate(items):
        marks = [row[n] for row in columns if row[n] is not None]
        count = len(marks)
        earned = sum(marks)
        possible = (_units(item["score"]) or 0)*count
        data.append(dict(item, count=count, mean=_points(earned/count) if count else None,
                         earned=_points(earned), possible=_points(possible) if item["score"] is not None else None,
                         rate=_ratio(earned, possible)))
        if possible > 0:
            key = tuple(item.get(k) or "" for k in ("subject", "module", "topic", "topicId"))
            cell = aggregate.setdefault(key, dict(zip(("subject", "module", "topic", "topicId"), key),
                                                  earned=0, possible=0, count=0, responses=0))
            cell["earned"] += earned
            cell["possible"] += possible
            cell["count"] += 1
            cell["responses"] += count
    return data


def _topic_results(aggregate):
    out = [dict(v, earned=_points(v["earned"]), possible=_points(v["possible"]),
                rate=_ratio(v["earned"], v["possible"])) for v in aggregate.values()]
    return sorted(out, key=lambda s: (s["rate"], -s["possible"]))


@router.get("")
def list_results(deleted: bool = False):
    with _connect() as db:
        papers = _paper_list()
        revisions = {p["paperKey"]: p["paperRevision"] for p in papers}
        return _json(exams=_list_exams(db, deleted, revisions), papers=papers)


@router.get("/paper")
def get_paper(paperKey: str):
    try:
        return _json(**_paper(paperKey))
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.get("/exam/{exam_id}")
def exam_details(exam_id: str):
    with _connect() as db:
        exam = _existing(db, exam_id)
        marks = _marks(db, exam_id)
        people = _grade_index(db)
        for sid, entry in marks.items():
            _decorate(entry, people[sid], exam["date"])
        entries = list(marks.values())
        summary = _summary(exam, [r["raw"] for r in entries], any(r["marks"] for r in entries))
        aggregate = {}
        items = _analyze(exam["items"], entries, aggregate)
        _resolve_papers([summary], items)
        results = _score_rows(entries)
        for row in results:
            scan = marks[row["studentId"]]["scan"]
            if scan:
                row.update(scan=scan, examNo=scan.get("examNo", ""))
        return _json(exam=summary, scores=results, items=items,
                     topics=_topic_results(aggregate))


@router.get("/student/{student_id}")
def student_details(student_id: str):
    with _connect() as db:
        if not db.execute("SELECT 1 FROM students WHERE id=?", (student_id,)).fetchone():
            raise HTTPException(404, "请核对学生编号")
        exams, aggregate = [], {}
        records = _rows(db, """SELECT e.*,e.previous IS NOT NULL canUndo FROM exam_results e
                  JOIN exam_marks m ON m.examId=e.id WHERE m.studentId=? AND e.deleted=0
                  ORDER BY e.date DESC,e.rowid DESC""", (student_id,))
        for exam in records:
            exam["items"] = json.loads(exam["items"])
            by_id = _marks(db, exam["id"])
            student = by_id[student_id]
            entries = list(by_id.values())
            result = _summary(exam, [r["raw"] for r in entries], any(r["marks"] for r in entries))
            row = next(s for s in _score_rows(entries) if s["studentId"] == student_id)
            result.update({k: row[k] for k in ("rank", "rawScore", "t", "percentile", "marks")})
            exams.append(result)
            if student["marks"]:
                _analyze(exam["items"], [student], aggregate)
        _resolve_papers(exams)
        return _json(exams=exams, topics=_topic_results(aggregate))


def _students(db):
    return {s["id"]: s for s in _rows(db, "SELECT id,name,grade,competitionClass,studentNo FROM students")}


def _student(raw, students, old_rows, day):
    key = _id(raw.get("studentId"))
    number = _text(raw.get("studentNo"))
    exam_no = _text(raw.get("examNo"))
    name = _text(raw.get("name"))
    if not (key or number or exam_no or name):
        raise ValueError("请填写学生编号、学号或姓名")
    if key:
        candidates = [students[key]] if key in students else []
    elif number:
        candidates = [s for s in students.values() if s["studentNo"] == number]
    else:
        candidates = list(students.values())
    if exam_no:
        # An exam ticket can differ from the permanent school identifier.
        # Keep exact matches authoritative, including when names disagree.
        owner = next((s for s in students.values() if s["studentNo"] == exam_no), None)
        if owner:
            candidates = [s for s in candidates if s["id"] == owner["id"]]
        elif not (name or key or number):
            raise ValueError("请补充姓名或档案学号以匹配考号")
    for k in ("name", "studentNo", "grade", "competitionClass"):
        expected = _text(raw.get(k))
        if expected:
            candidates = [s for s in candidates if s[k] == expected or
                          (k in ("grade", "competitionClass") and
                           old_rows.get(s["id"], {}).get(k) == expected) or
                          (k == "grade" and _grade_at(s, day) == expected)]
    group = _text(raw.get("classHint"))
    if len(candidates) > 1 and group:
        candidates = [s for s in candidates if group in (
            s["administrativeClass"], s["competitionClass"], old_rows.get(s["id"], {}).get("competitionClass"))]
    if len(candidates) > 1:
        raise ValueError("重名学生，请填写学号或班组")
    if not candidates:
        raise ValueError("学生档案待匹配，请核对学号、姓名及班组")
    candidate = candidates[0]
    if exam_no and not (key or number) and candidate["studentNo"] and candidate["studentNo"] != exam_no:
        raise ValueError("考号与档案学号有差异，请核实考号，按姓名导入时可将考号列设为忽略")
    return candidate


def _scored(raw, exam, student, old=None):
    raw_score = _units(raw.get("rawScore"), "总分")
    marks = raw.get("marks")
    if marks is None:
        marks = []
    if not isinstance(marks, list):
        raise ValueError("小题分应为按卷面顺序排列的数组")
    if marks and all(m is None or isinstance(m, str) and not m.strip() for m in marks):
        marks = []
    if marks:
        if not exam["items"]:
            raise ValueError("导入小题分需先关联试卷")
        if len(marks) != len(exam["items"]):
            raise ValueError(f"小题分应有 {len(exam['items'])} 列，当前 {len(marks)} 列")
        marks = [_units(v, f"第 {i} 题") for i, v in enumerate(marks, 1)]
        # A correction file may contain just the changed positions. Empty cells keep the old mark.
        if old and old["marks"]:
            marks = [prior if value is None else value for prior, value in zip(old["marks"], marks)]
    elif old and old["marks"]:
        # Updating only the supplied total must not erase previously imported item marks.
        marks = old["marks"]
    if marks:
        missing = False
        capacity = 0
        unknown_max = False
        for item, value in zip(exam["items"], marks):
            maximum = _units(item["score"])
            if value is None:
                missing |= maximum != 0
                capacity += maximum or 0
                unknown_max |= maximum is None
            elif maximum is not None and value > maximum:
                raise ValueError(f"第 {item['position']} 题超过满分 {item['score']}")
        subtotal = sum(v for v in marks if v is not None)
        if missing and raw_score is None:
            raise ValueError("小题分含空格，请补齐小题分或提供总分")
        if raw_score is None:
            raw_score = subtotal
        if raw_score < subtotal or not unknown_max and raw_score > subtotal + capacity:
            raise ValueError(f"总分 {_point_label(raw_score)} 与小题合计 {_point_label(subtotal)} 冲突")
    if raw_score is None:
        raise ValueError("请填写总分或小题分")
    if raw_score > exam["total"]:
        raise ValueError(f"超过满分 {_point_label(exam['total'])}")
    group = old or student
    scan = dict(old.get("scan", {})) if old else {}
    if scan and old["marks"] != marks:
        for name in ("responses","keys","errorsPerItem"):
            scan[name] = [v if a == b else None for v,a,b in zip(scan[name],old["marks"],marks)]
    return dict(studentId=student["id"], raw=raw_score, marks=marks,
                grade=group["grade"], competitionClass=group["competitionClass"],scan=scan)


def _configure_scores(record, maxima, locked):
    if maxima is None or maxima == []:
        return
    if not isinstance(maxima, list) or len(maxima) != len(record["items"]):
        raise ValueError("每题满分列数须与试卷题量相同")
    for i, (item, value) in enumerate(zip(record["items"], maxima), 1):
        maximum = _units(value, f"第 {i} 题满分")
        if maximum is not None:
            if locked and _units(item["score"]) != maximum:
                raise ValueError("该批次已保留小题分，请沿用已确认的各题满分")
            item["score"] = _points(maximum)


def _preview(db, payload):
    key = _id(payload.get("id"))
    record = _existing(db, key) if key else _new_record()
    if key:
        _check_version(record, payload.get("version"))
    before = _marks(db, key) if key else {}
    prior = dict(exam=json.loads(_dump(record)), rows=list(before.values())) if key else None
    meta = _metadata({**record, "totalScore": _points(record.get("total")), **payload})
    record.update(meta)
    if any(m["raw"] > record["total"] for m in before.values()):
        raise ValueError("已有学生总分超过本次满分，请核对")
    has_items = any(m["marks"] for m in before.values())
    _paper_link(record, _text(payload.get("paperKey", record["paperKey"])), has_items)
    _configure_scores(record, payload.get("maxScores"), has_items)
    data = payload.get("rows")
    if not isinstance(data, list) or not data:
        raise ValueError("请提供成绩数据")
    errors, warnings, reports, changes = [], [], [], []
    students = _grade_index(db)
    seen = set()
    tickets = set()
    added = updated = 0
    if not key:
        duplicate = db.execute("""SELECT id FROM exam_results WHERE date=? AND name=?
                             AND paperKey=? AND deleted=0""",
                               (record["date"], record["name"], record["paperKey"])).fetchone()
        if duplicate:
            raise ValueError("同日同卷已有同名成绩，请选择已有批次追加或更改批次名称")
    scan_plan = None
    if payload.get("scanPositions") is not None:
        from . import rescoring
        scan_plan = rescoring.plan(record, data, payload["scanPositions"], payload.get("autoStart"))
        warnings.append(scan_plan["message"])
    if record["items"]:
        maxes = [_units(i["score"]) for i in record["items"]]
        inferred_total = False
        if scan_plan and payload.get("autoScanTotal") is True:
            # A scanner file may represent just one section. Extend an inferred
            # denominator on later scans; preserve explicit totals and scores.
            old = {i for m in before.values() for i,v in enumerate(m["marks"]) if v is not None}
            covered = old.union(scan_plan["index"])
            inferred = (all(m["scan"] and m["raw"] == sum(v or 0 for v in m["marks"])
                            for m in before.values()) and
                        record["total"] == sum(maxes[i] or 0 for i in old))
            if (not before or inferred) and all(maxes[i] is not None for i in covered):
                points = sum(maxes[i] for i in covered)
                if 0 < points <= _MAX_SCORE * SCALE:
                    inferred_total = True
                    record["total"] = points
                    warnings.append(f"已计 {len(covered)} 题 · 本次满分 {_point_label(points)} 分")
        if any(x is None for x in maxes):
            warnings.append("部分小题满分待补，得分率按满分已知的题位统计")
        elif sum(maxes) != record["total"] and not inferred_total:
            warnings.append(f"卷面分值合计 {_point_label(sum(maxes))}，本次满分 {_point_label(record['total'])}")
    partial = 0
    for number, raw in enumerate(data, 1):
        try:
            if not isinstance(raw, dict):
                raise ValueError("成绩行格式待核对")
            sheet_row = raw.get("sheetRow")
            if type(sheet_row) is int and sheet_row > 0:
                number = sheet_row
            student = _student(raw, students, before, record["date"])
            sid = student["id"]
            ticket = _text(raw.get("examNo"))
            if ticket:
                if ticket in tickets:
                    raise ValueError("同一考号出现多次，请核对机读表")
                tickets.add(ticket)
            if sid in seen:
                raise ValueError("同一学生出现多次")
            seen.add(sid)
            previous = before.get(sid)
            if scan_plan:
                values, scan, alerts = rescoring.calculate(scan_plan, raw, previous, len(record["items"]))
                entry = _scored(values, record, student, previous)
                entry["scan"] = scan
                warnings.extend(f"第 {number} 行 · {a}" for a in alerts)
            else:
                entry = _scored(raw, record, student, previous)
            if not previous:
                entry["grade"] = _grade_at(student, record["date"])
            if entry["marks"] and None in entry["marks"]:
                partial += 1
            change = "added" if previous is None else "same" if entry == previous else "updated"
            if change != "same":
                changes.append(entry)
                added += int(change == "added")
                updated += int(change == "updated")
            reports.append(dict(studentId=sid, name=student["name"], studentNo=student["studentNo"],
                                rawScore=_points(entry["raw"]), marks=list(map(_points, entry["marks"])),
                                previous=_points(previous["raw"]) if previous else None, change=change))
            if ticket:
                reports[-1].update(examNo=ticket, ticketMatched=ticket == student["studentNo"])
            if scan_plan:
                reports[-1]["scan"] = entry["scan"]
                reports[-1]["reported"] = raw.get("rawScore")
        except ValueError as exc:
            errors.append(f"第 {number} 行 · {exc}")
    if partial:
        warnings.append(f"{partial} 人的小题分有空值，各题按有效人数统计")
    fallback = sum(r.get("ticketMatched") is False for r in reports)
    if fallback:
        warnings.append(f"{fallback} 人通过姓名或档案编号匹配，请核对考号与姓名。档案学号保持原值。")
    changed = bool(changes) or prior is not None and record != prior["exam"]
    digest = _dump([record, reports, warnings, changes]).encode("utf-8")
    token = hmac.new(_PREVIEW_KEY, digest, hashlib.sha256).hexdigest()
    result = dict(ok=not errors, errors=errors, warnings=warnings, added=added, updated=updated,
                  count=len(reports), examId=key, rows=reports, token=token if not errors else "")
    if scan_plan:
        result["scanTotalScore"] = _points(record["total"])
        result["scanPositions"] = [i + 1 for i in scan_plan["index"]]
    return result, record, changes, prior, changed


@router.post("/preview")
def preview(payload: dict):
    with _connect() as db:
        try:
            result = _preview(db, payload)[0]
        except ValueError as exc:
            result = dict(ok=False, errors=[str(exc)], warnings=[], added=0, updated=0,
                          count=0, examId="", rows=[], token="")
        return _json(**result)


@router.post("/import")
def import_results(payload: dict):
    with _connect(write=True) as db:
        token = _text(payload.get("token"))
        if not re.fullmatch(r"[0-9a-f]{64}", token):
            raise ValueError("请先预检成绩")
        if db.execute("SELECT 1 FROM result_receipts WHERE token=?", (token,)).fetchone():
            raise HTTPException(409, "这批成绩已导入")
        result, record, changes, prior, changed = _preview(db, payload)
        if result["errors"]:
            raise ValueError(result["errors"][0])
        if not hmac.compare_digest(token, result["token"]):
            raise HTTPException(409, "成绩或档案有变动，请重新预检")
        if not record["id"]:
            record["id"] = uuid.uuid4().hex
        if changed:
            _save(db, record, changes, previous=prior)
            db.execute("INSERT INTO result_receipts VALUES (?,?)", (token, record["id"]))
        result.update(examId=record["id"], version=record["version"] + int(bool(changed)))
        return _json(**result)


@router.post("/exam/{exam_id}/link")
def link_result(exam_id: str, payload: dict):
    with _connect(write=True) as db:
        exam = _existing(db, exam_id)
        _check_version(exam, payload.get("version"))
        rows = list(_marks(db, exam_id).values())
        prior = dict(exam=dict(exam), rows=rows)
        if "paperKey" not in payload:
            raise ValueError("请提供试卷编号")
        _paper_link(exam, _text(payload["paperKey"]), any(r["marks"] for r in rows))
        changed = exam != prior["exam"]
        if changed:
            _save(db, exam, [], previous=prior)
        return _json(ok=True, version=exam["version"] + int(changed), paperKey=exam["paperKey"])


@router.delete("/exam/{exam_id}/student/{student_id}")
def remove_student_result(exam_id: str, student_id: str, version: int):
    with _connect(write=True) as db:
        exam = _existing(db, exam_id)
        _check_version(exam, version)
        entries = _marks(db, exam_id)
        if student_id not in entries:
            raise HTTPException(404, "请核对该生的成绩记录")
        prior = dict(exam=dict(exam), rows=list(entries.values()))
        if len(entries) == 1:
            exam["deleted"] = 1
        else:
            db.execute("DELETE FROM exam_marks WHERE examId=? AND studentId=?", (exam_id, student_id))
        _save(db, exam, [], previous=prior)
        return _json(ok=True, version=exam["version"] + 1, deleted=bool(exam["deleted"]),
                     count=len(entries) - 1)


@router.delete("/exam/{exam_id}")
def remove_result(exam_id: str, version: int):
    with _connect(write=True) as db:
        exam = _existing(db, exam_id)
        _check_version(exam, version)
        prior = dict(exam=dict(exam), rows=list(_marks(db, exam_id).values()))
        exam["deleted"] = 1
        _save(db, exam, [], previous=prior)
        return _json(ok=True, version=exam["version"] + 1)


@router.post("/exam/{exam_id}/undo")
def undo(exam_id: str, payload: dict):
    with _connect(write=True) as db:
        exam = _existing(db, exam_id, deleted=True)
        _check_version(exam, payload.get("version"))
        if not exam["canUndo"]:
            raise ValueError("当前批次为初始版本")
        prior = json.loads(db.execute("SELECT previous FROM exam_results WHERE id=?", (exam_id,)).fetchone()[0])
        db.execute("DELETE FROM exam_marks WHERE examId=?", (exam_id,))
        prior["exam"]["version"] = exam["version"]
        _save(db, prior["exam"], prior["rows"])
        return _json(ok=True, version=exam["version"] + 1)


def _restore_items(items):
    if not isinstance(items, list):
        raise ValueError("请核对原卷题位表")
    out = []
    for position, row in enumerate(items, 1):
        if not isinstance(row, dict) or row.get("position") != position:
            raise ValueError("原卷题位需按顺序排列")
        item = {k: _text(row[k]) if row[k] is not None else None
                for k in ("number", "section", "topicId", "subject", "module", "topic",
                          "difficulty", "questionType", "originalNumber", "sourceId") if k in row}
        if any(not item.get(k) for k in ("number", "subject", "module", "topic")):
            raise ValueError("请核对卷面考点快照")
        question_id = row.get("questionId")
        if question_id is not None and (type(question_id) is not int or question_id <= 0):
            raise ValueError("请核对题目编号")
        item.update(position=position, questionId=question_id, score=_points(_units(row.get("score"))))
        out.append(item)
    return out


def import_legacy(db, payload):
    """Merge unambiguous IDs, preserve annotations and require UI review for conflicts."""
    ensure_schema(db)
    exams, scores = payload.get("exams", []), payload.get("scores", [])
    if not isinstance(exams, list) or not isinstance(scores, list):
        raise ValueError("请核对考试列表及成绩列表")
    students = _students(db)
    grouped, known = defaultdict(dict), set()
    for r in scores:
        if not isinstance(r, dict):
            raise ValueError("请核对历史成绩格式")
        key, sid = _id(r.get("examId")), _id(r.get("studentId"))
        if sid not in students:
            raise ValueError("历史成绩中的学生编号待匹配")
        if sid in grouped[key]:
            raise ValueError("同一考试中存在重复学生编号")
        grouped[key][sid] = r
    for r in exams:
        if not isinstance(r, dict):
            raise ValueError("请核对历史考试格式")
        key = _id(r.get("id"))
        if not key or key in known:
            raise ValueError("每次考试应有独立编号")
        known.add(key)
        meta = _metadata(r)
        paper_key = _text(r.get("paperKey"))
        before = {}
        prior = None
        if db.execute("SELECT 1 FROM exam_results WHERE id=?", (key,)).fetchone():
            exam = _existing(db, key, deleted=True)
            if exam["deleted"]:
                raise ValueError(f"成绩 {key} 已移入回收站，请恢复后再导入")
            if any(exam[k] != v for k, v in meta.items()) or paper_key and exam["paperKey"] != paper_key:
                raise ValueError(f"考试 {key} 已有其他版本，请在成绩分析中核对")
            if r.get("items") and _restore_items(r["items"]) != exam["items"]:
                raise ValueError(f"考试 {key} 的卷面题位与当前版本冲突")
            before = _marks(db, key)
            prior = dict(exam=exam, rows=list(before.values()))
        else:
            exam = _new_record()
            exam.update(meta, id=key)
            if paper_key:
                if not re.fullmatch(r"(source:[A-Za-z0-9_-]+|saved:[1-9][0-9]*)", paper_key):
                    raise ValueError("请核对历史试卷编号")
                if "items" in r:
                    exam.update(paperKey=paper_key, paperTitle=_text(r.get("paperTitle")),
                                paperRevision=_text(r.get("paperRevision")),
                                items=_restore_items(r["items"]))
                else:
                    _paper_link(exam, paper_key, False)
        new = []
        for sid, data in grouped.get(key, {}).items():
            old = before.get(sid)
            entry = _scored(data, exam, students[sid], old)
            if data.get("scan"):
                from .rescoring import validate_scan
                entry["scan"] = validate_scan(data["scan"], entry["marks"])
            # Legacy 3.0 stores only current group membership, not historical attendance.
            if old:
                if entry != old:
                    raise ValueError(f"考试 {key} 已有其他成绩，请在成绩分析中核对")
            else:
                entry.update(grade=_text(data.get("grade")), competitionClass=_text(data.get("competitionClass")))
                new.append(entry)
        if new or not prior:
            _save(db, exam, new, previous=prior)
    if grouped.keys() - known:
        raise ValueError("历史成绩存在待匹配的考试编号")


def export_legacy(db):
    """Export current non-deleted results; extra optional fields preserve detail on reimport."""
    records = _rows(db, """SELECT id,name,date,paperType,paperKey,paperTitle,paperRevision,total,items
                          FROM exam_results WHERE deleted=0 ORDER BY rowid""")
    scores = []
    for exam in records:
        exam["totalScore"] = _points(exam.pop("total"))
        if exam["paperKey"]:
            exam["items"] = json.loads(exam["items"])
        else:
            for field in ("paperKey", "paperTitle", "paperRevision", "items"):
                exam.pop(field)
        rows = _marks(db, exam["id"])
        nums = sorted(row["raw"] for row in rows.values())
        for sid, row in rows.items():
            result = dict(examId=exam["id"], studentId=sid, rawScore=_points(row["raw"]),
                          rank=len(nums) - bisect_right(nums, row["raw"]) + 1)
            if row["marks"]:
                result["marks"] = list(map(_points, row["marks"]))
            if row.get("scan"):
                result["scan"] = row["scan"]
            for k in ("grade", "competitionClass"):
                if row[k]:
                    result[k] = row[k]
            scores.append(result)
    return dict(exams=records, scores=scores)


@router.get("/question/{question_id}")
def question_results(question_id: int):
    """Only link scores from live, identity-checked question positions."""
    with _connect() as db, closing(_bank()) as bank:
        revisions = _revision_index(bank)
        origins = {tuple(row) for row in bank.execute(
            "SELECT paper_id, position FROM bio_question_origins WHERE question_id=?", (question_id,))}
        matches = _rows(db, """
            SELECT e.id,e.name,e.date,e.paperKey,e.paperRevision,CAST(j.key AS INTEGER) idx,
                   json_extract(j.value,'$.position') position,json_extract(j.value,'$.score') score
            FROM exam_results e, json_each(e.items) j
            WHERE e.deleted=0 AND json_extract(j.value,'$.questionId')=?
            ORDER BY e.date DESC,e.rowid DESC""", (question_id,))
        out = []
        for e in matches:
            if _paper_state(e, revisions) != 'current':
                continue
            if e['paperKey'].startswith('source:') and (e['paperKey'][7:], e['position']) not in origins:
                continue
            path = '$['+str(e.pop('idx'))+']'
            count, points = db.execute("""SELECT COUNT(mark), SUM(mark)
                FROM (SELECT json_extract(marks,?) AS mark FROM exam_marks WHERE examId=?)""",
                (path, e['id'])).fetchone()
            maximum = _units(e['score']) or 0
            e.update(count=count, mean=_points(points/count) if count else None,
                     rate=_ratio(points, count*maximum))
            out.append(e)
        return _json(records=out)


def _batch_ids(values):
    if not isinstance(values, list) or not values:
        raise ValueError("请选择记录")
    keys = [_id(v) for v in values]
    if not all(keys) or len(set(keys)) != len(keys):
        raise ValueError("每条记录应有独立编号")
    return keys


@router.post("/batch")
def manage_batch(payload: dict):
    """Atomic edits, recycle-bin operations and safe multi-record changes."""
    action = payload.get("action")
    entries = payload.get("entries")
    if action not in ("remove", "restore", "edit", "removeStudents") or not isinstance(entries, list):
        raise HTTPException(400, "请核对批量操作")
    with _connect(write=True) as db:
        if any(not isinstance(r, dict) for r in entries):
            raise ValueError("请核对成绩记录")
        ids = _batch_ids([r.get("id") for r in entries])
        removed = []
        for key, row in zip(ids, entries):
            record = _existing(db, key, deleted=action == "restore")
            _check_version(record, row.get("version"))
            before = _marks(db, key)
            prior = dict(exam=dict(record), rows=list(before.values()))
            if action == "edit":
                meta = _metadata({**record, "totalScore": _points(record["total"]), **row})
                if any(v["raw"] > meta["total"] for v in before.values()):
                    raise ValueError(record["name"] + " 的最高分超过新满分")
                record.update(meta)
                if record == prior["exam"]:
                    continue
            elif action == "restore":
                if not record["deleted"]:
                    raise ValueError("请选择回收站中的成绩")
                record["deleted"] = 0
                prior = None
            elif action == "removeStudents":
                students = set(_batch_ids(row.get("studentIds")))
                if students - before.keys():
                    raise ValueError("请刷新成绩记录")
                if students == before.keys():
                    record["deleted"] = 1
                else:
                    db.executemany("DELETE FROM exam_marks WHERE examId=? AND studentId=?",
                                   ((key, sid) for sid in students))
            else:
                record["deleted"] = 1
            if record["deleted"]:
                removed.append(key)
            _save(db, record, [], previous=prior)
        return _json(ok=True, removed=removed, ids=ids)


@router.post("/export")
def export_batch(payload: dict):
    """Return rows and their full-class ranks from a single read snapshot."""
    with _connect() as db:
        ids = _batch_ids(payload.get("ids"))
        people = _grade_index(db)
        details = []
        rows = defaultdict(list)
        exams = {}
        for start in range(0, len(ids), 500):
            chunk = ids[start:start+500]
            fields = ",".join("?" for _ in chunk)
            for e in _rows(db, f"""SELECT id,name,date,paperType,paperKey,paperTitle,paperRevision,
                         version,total,deleted,previous IS NOT NULL canUndo,json_array_length(items) itemCount
                         FROM exam_results WHERE deleted=0 AND id IN ({fields})""",chunk):
                exams[e["id"]] = e
            for entry in _rows(db, f"""SELECT m.examId,m.studentId,m.raw,m.grade,m.competitionClass,m.marks,e.date
                            FROM exam_marks m JOIN exam_results e ON e.id=m.examId
                            WHERE e.deleted=0 AND m.examId IN ({fields})""", chunk):
                entry["marks"] = json.loads(entry["marks"])
                _decorate(entry, people[entry["studentId"]], entry["date"])
                rows[entry["examId"]].append(entry)
        for key in ids:
            if key not in exams:
                raise HTTPException(409, "请刷新成绩列表后重试")
            entries = rows[key]
            exam = _summary(exams[key], [r["raw"] for r in entries], any(r["marks"] for r in entries))
            details.append(dict(exam=exam, scores=_score_rows(entries)))
        return _json(details=details)

