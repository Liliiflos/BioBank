"""Student records and the original 3.0 exchange format. Kept separate from shared question packs."""
from collections import defaultdict
from contextlib import contextmanager
from datetime import date, datetime, timedelta, timezone
import csv
import io
import json
import re
import sqlite3
import uuid

from fastapi import APIRouter, HTTPException
from fastapi.responses import JSONResponse

from mathbank.paths import TEACHING_FILE

router = APIRouter(prefix="/api/roster")
DB = TEACHING_FILE
BASIC = ("name", "grade", "competitionClass", "administrativeClass", "studentNo")
PRIVATE = ("idCard", "phone", "parentPhone", "address", "remarks")
LISTS = ("gradeHistory", "awards")
FIELDS = ("id", *BASIC, *PRIVATE, "isActive", *LISTS)
PUBLIC = ("id", *BASIC, "isActive", *LISTS, "version")


def ensure_schema(db):
    db.execute("""CREATE TABLE IF NOT EXISTS students (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, grade TEXT NOT NULL DEFAULT '',
        competitionClass TEXT NOT NULL DEFAULT '', administrativeClass TEXT NOT NULL DEFAULT '',
        studentNo TEXT NOT NULL DEFAULT '', isActive INTEGER NOT NULL DEFAULT 1 CHECK (isActive IN (0,1)),
        idCard TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '', parentPhone TEXT NOT NULL DEFAULT '',
        address TEXT NOT NULL DEFAULT '', remarks TEXT NOT NULL DEFAULT '',
        gradeHistory TEXT NOT NULL DEFAULT '[]', awards TEXT NOT NULL DEFAULT '[]',
        version INTEGER NOT NULL DEFAULT 1
    )""")
    db.execute("CREATE UNIQUE INDEX IF NOT EXISTS student_num ON students(studentNo) WHERE studentNo <> ''")
    db.execute("CREATE INDEX IF NOT EXISTS student_name ON students(name)")


@contextmanager
def _connect(write=False):
    db = sqlite3.connect(DB, timeout=15)
    db.row_factory = sqlite3.Row
    try:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
        yield db
        db.commit()
    except (ValueError, TypeError, KeyError) as exc:
        raise HTTPException(422, str(exc)) from exc
    except sqlite3.IntegrityError as exc:
        message = "请核对学号，当前学号已有对应学生" if "studentNo" in str(exc) else "已有成绩关联，请将学生状态设为退赛"
        raise HTTPException(409, message) from exc
    finally:
        db.close()


def _decode(values):
    data = dict(values)
    data["isActive"] = bool(data["isActive"])
    for key in LISTS:
        data[key] = json.loads(data[key])
    return data


def _all(db, fields=PUBLIC):
    cur = db.execute("SELECT " + ",".join(fields) + " FROM students ORDER BY rowid")
    return [_decode(zip(fields, row)) for row in cur]


def _get(db, key):
    cols = (*FIELDS, "version")
    row = db.execute("SELECT " + ",".join(cols) + " FROM students WHERE id=?", (key,)).fetchone()
    return _decode(zip(cols, row)) if row else None


def _text(value, size=160):
    if isinstance(value, (dict, list, bool)):
        raise ValueError("请核对字段类型")
    value = ("" if value is None else str(value)).strip()
    if len(value) > size:
        raise ValueError(f"字段长度上限为 {size} 字符")
    return value


def _id(value):
    result = _text(value)
    if re.search(r"[/\\?#\x00-\x1f]", result) or result in {".", ".."}:
        raise ValueError("请核对编号格式")
    return result


def _entries(raw, key, student_id):
    if not isinstance(raw, list):
        raise ValueError("请核对年级记录或获奖记录格式")
    rows = {}
    for item in raw:
        if not isinstance(item, dict):
            raise ValueError("请核对年级记录或获奖记录格式")
        if key == "awards":
            year = _text(item.get("year"))
            if year and not re.fullmatch(r"[1-9]\d{3}", year):
                raise ValueError("年份应为四位数字")
            clean = dict(name=_text(item.get("name")), year=int(year) if year else None, level=_text(item.get("level")))
            if not (clean["name"] or clean["level"]):
                raise ValueError("请填写赛事或奖项等级")
        else:
            clean = {k: _text(item.get(k)) for k in ("grade", "startDate", "endDate")}
            if not clean["grade"]:
                raise ValueError("请填写历史年级")
            for field in ("startDate", "endDate"):
                if clean[field]:
                    date.fromisoformat(clean[field])
            if clean["startDate"] and clean["endDate"] and clean["startDate"] > clean["endDate"]:
                raise ValueError("年级起始日期应早于结束日期")
        entry_id = _id(item.get("id")) or uuid.uuid5(uuid.NAMESPACE_OID, student_id + repr(clean)).hex
        if entry_id in rows:
            raise ValueError("每条年级或奖项记录需有独立编号")
        rows[entry_id] = dict(id=entry_id, **clean)
    return list(rows.values())


def _save(db, raw, *, merge=False):
    if not isinstance(raw, dict):
        raise ValueError("请核对学生记录格式")
    sid = _id(raw.get("id"))
    old = _get(db, sid) if sid else None
    if old and not merge and old["version"] != raw.get("version"):
        raise HTTPException(409, "档案已更新，请刷新后编辑")
    if sid and not old and raw.get("version") and not merge:
        raise HTTPException(409, "档案已移除，请刷新名册")
    sid = sid or uuid.uuid4().hex
    item = dict(old or {}, id=sid)
    for k in BASIC + PRIVATE:
        value = _text(raw.get(k), 6000 if k == "remarks" else 300)
        if not old or (k in raw and (not merge or value)):
            item[k] = value
    if not item["name"]:
        raise ValueError("请填写学生姓名")
    active = raw.get("isActive", item.get("isActive", True))
    if active not in (True, False, 0, 1):
        raise ValueError("请核对学生在读状态")
    item["isActive"] = bool(active)
    for k in LISTS:
        rows = _entries(raw.get(k, []), k, sid)
        if merge and old:
            index = {v["id"]: v for v in old[k]}
            index.update({v["id"]: v for v in rows})
            rows = list(index.values())
        if not old or k in raw:
            item[k] = rows
    if old == item:
        return sid, "same"
    values = [json.dumps(item[k], ensure_ascii=False) if k in LISTS else item[k] for k in FIELDS]
    if old:
        db.execute("UPDATE students SET " + ", ".join(f"{k}=?" for k in FIELDS[1:]) + ",version=version+1 WHERE id=?",
                   [*values[1:], sid])
    else:
        db.execute("INSERT INTO students(" + ",".join(FIELDS) + ") VALUES(" + ",".join("?" for _ in FIELDS) + ")", values)
    return sid, "changed" if old else "added"


def import_legacy(db, payload):
    """Call inside a transaction to merge by stable record IDs, keeping omitted fields."""
    from mathbank import scores
    ensure_schema(db)
    if not isinstance(payload, dict) or not isinstance(payload.get("students"), list):
        raise ValueError("请选择含学生名册的 3.0 JSON 文件")
    for key in ("exams", "scores"):
        items = payload.get(key, [])
        if not isinstance(items, list) or not all(isinstance(r, dict) for r in items):
            raise ValueError("请核对考试及成绩记录格式")
    summary = dict(added=0, changed=0, same=0, exams=len(payload.get("exams", [])), scores=len(payload.get("scores", [])))
    seen = set()
    for i, raw in enumerate(payload["students"], 1):
        if not isinstance(raw, dict) or not _id(raw.get("id")):
            raise ValueError(f"学生第 {i} 行需提供原始编号")
        if _id(raw["id"]) in seen:
            raise ValueError(f"学生第 {i} 行编号重复")
        sid, status = _save(db, raw, merge=True)
        summary[status] += 1
        seen.add(sid)
    if summary["exams"] or summary["scores"]:
        scores.import_legacy(db, payload)
    return summary


def export_legacy(db):
    from mathbank import scores
    students = _all(db, FIELDS)
    for student in students:
        if not student["studentNo"]:
            del student["studentNo"]
    return {"students": students, **scores.export_legacy(db)}


def _reply(**data):
    return JSONResponse(data, headers={"Cache-Control": "no-store"})


def _today():
    return datetime.now(timezone(timedelta(hours=8))).date()


def grade_at(student, day, recorded=""):
    """Return effective grade and provenance without overwriting dates or stored snapshots."""
    if recorded and str(recorded).strip():
        return str(recorded).strip(), "record"
    fallback = str(student.get("grade") or "").strip()
    try:
        when = date.fromisoformat(str(day))
    except (TypeError, ValueError):
        return fallback, "profile" if fallback else "empty"
    stamp = when.isoformat()
    history = student.get("gradeHistory") or []
    if isinstance(history, str):
        history = json.loads(history)
    eligible = [row for row in history if row.get("grade") and
                (not row.get("startDate") or row["startDate"] <= stamp) and
                (not row.get("endDate") or row["endDate"] >= stamp)]
    if eligible:
        return max(eligible, key=lambda row: row.get("startDate") or "")["grade"], "history"
    match = re.fullmatch(r"([高初小])\s*(\d{2}|\d{4})\s*届", fallback)
    if not match:
        return fallback, "profile" if fallback else "empty"
    stage, text = match.groups()
    year = int(text)
    if len(text) == 2:
        now = _today().year
        year += now // 100 * 100
        if year > now + 50:
            year -= 100
        elif year < now - 50:
            year += 100
    high = year + {"高": 0, "初": 3, "小": 6}[stage]
    first = when.year - int(when.month < 9)
    if first < high - 6:
        stage, year = "小", high - 6
    elif first < high - 3:
        stage, year = "初", high - 3
    else:
        stage, year = "高", high
    return f"{stage}{year % 100:02d}届", "inferred"


def _directory(db):
    students = _all(db)
    day = _today()
    for student in students:
        student["currentGrade"], student["currentGradeSource"] = grade_at(student, day)
    return students


@router.get("/students")
def students():
    with _connect() as db:
        return _reply(students=_directory(db))


def _dashboard(db):
    """One snapshot for the two home charts and the four latest exam links."""
    from mathbank.scores import _points
    today = _today()
    students = [dict(id=row["id"], currentGrade=grade_at(dict(row), today)[0],
                     competitionClass=row["competitionClass"])
                for row in db.execute("SELECT id, grade, gradeHistory, competitionClass FROM students ORDER BY rowid")]
    # The heat map uses the last ten scored exams. The recent list also
    # includes empty exams, with the same tie-break as scores._list_exams.
    fields = """SELECT id, name, date, total,
                (SELECT count(*) FROM exam_marks WHERE examId=e.id) AS n
                FROM exam_results e WHERE deleted=0"""
    exams = [dict(id=eid, name=name, date=day, totalScore=_points(total), count=n)
             for eid, name, day, total, n in db.execute(fields+" ORDER BY date,rowid")]
    latest = [e["id"] for e in exams if e["count"] and e["totalScore"] > 0][-10:]
    rows = []
    if latest:
        slots = ",".join("?" for _ in latest)
        rows = [dict(studentId=sid, examId=eid, rawScore=_points(raw))
                for sid, eid, raw in db.execute(
                    f"SELECT studentId, examId, raw FROM exam_marks WHERE examId IN ({slots}) ORDER BY rowid", latest)]
    return dict(students=students, exams=exams, scores=rows)


@router.get("/summary")
def summary(dashboard: bool = False):
    from mathbank import scores
    with _connect() as db:
        if dashboard:
            return _reply(**_dashboard(db))
        # Keep revisions consistent with the results page, without loading question snapshots.
        exams = list(reversed(scores._list_exams(db)))
        rows = [dict(studentId=sid, examId=eid, rawScore=scores._points(raw), grade=grade, competitionClass=group)
                for sid, eid, raw, grade, group in db.execute("""
                    SELECT m.studentId, m.examId, m.raw, m.grade, m.competitionClass
                    FROM exam_marks m JOIN exam_results e ON e.id=m.examId WHERE e.deleted=0""")]
        students = _directory(db)
        by_student = {s["id"]: s for s in students}
        days = {e["id"]: e["date"] for e in exams}
        for row in rows:
            row["grade"], row["gradeSource"] = grade_at(
                by_student.get(row["studentId"], {}), days.get(row["examId"]), row["grade"])
        return _reply(students=students, exams=exams, scores=rows)


@router.get("/students/{sid}")
def detail(sid: str):
    with _connect() as db:
        item = _get(db, sid)
        if not item:
            raise HTTPException(404, "该档案已移除")
        return _reply(**item)


@router.post("/students")
def save(payload: dict):
    with _connect(True) as db:
        sid, status = _save(db, payload)
        return {"id": sid, "status": status}


@router.post("/batch")
def batch(payload: dict):
    ids = payload.get("ids")
    if not ids or not isinstance(ids, list):
        raise HTTPException(422, "请选择学生")
    with _connect(True) as db:
        for key in ids:
            item = _get(db, _id(key))
            if not item or item["version"] != payload.get("versions", {}).get(key):
                raise HTTPException(409, "名册已更新，请刷新后编辑")
            if payload.get("action") == "delete":
                db.execute("DELETE FROM students WHERE id=?", (key,))
            elif payload.get("action") == "update":
                changes = payload.get("changes", {})
                _save(db, {**item, **{k: changes[k] for k in ("isActive", "grade", "competitionClass", "administrativeClass") if k in changes}})
            else:
                raise ValueError("请选择批量操作")
    return {"count": len(ids)}


@router.get("/export")
def export():
    with _connect() as db:
        return _reply(**export_legacy(db))

def _paste(db, kind, source):
    """Resolve imported rows using a student number or an unambiguous identity."""
    rows = csv.reader(io.StringIO(source.lstrip("\ufeff")), delimiter="\t" if "\t" in source else ",")
    index = _all(db)
    by_name = defaultdict(list)
    by_num = {}
    for student in index:
        by_name[student["name"]].append(student)
        if student["studentNo"]:
            by_num[student["studentNo"]] = student
    report = dict(added=0, same=0, changed=0, errors=[])
    names = {"姓名": "name", "学生姓名": "name", "学生": "name", "学号": "studentNo",
             "年级": "grade", "届别": "grade", "行政班": "administrativeClass", "行政班级": "administrativeClass",
             "竞赛班": "competitionClass", "竞赛班级": "competitionClass", "赛事": "event", "年份": "year",
             "奖项": "level", "奖项等级": "level", "学生电话": "phone", "家长电话": "parentPhone",
             "身份证号": "idCard", "家庭住址": "address", "备注": "remarks", "状态": "status"}
    keys = (["name", "grade", "competitionClass", "administrativeClass", "phone", "parentPhone", "idCard",
             "address", "remarks", "studentNo"] if kind == "students" else ["name", "event", "year", "level"])
    header = True
    for number, row in enumerate(rows, 1):
        row = [cell.strip() for cell in row]
        if not any(row):
            continue
        if header:
            header = False
            if any(names.get(x) == "name" for x in row):
                keys = [names.get(col, "") for col in row]
                continue
        values = {k: v for k, v in zip(keys, row) if k and v}
        tag = values.get("name")
        code = values.get("studentNo")
        if not tag:
            report["errors"].append(f"第 {number} 行 · 姓名待填")
            continue
        match = by_num.get(code)
        if match and match["name"] != tag:
            report["errors"].append(f"第 {number} 行 · 学号与姓名冲突")
            continue
        if not match:
            candidates = [t for t in by_name[tag] if not code or not t["studentNo"]]
            if values.get("grade"):
                candidates = [t for t in candidates if not t["grade"] or t["grade"] == values["grade"]]
            if len(candidates) > 1:
                report["errors"].append(f"第 {number} 行 · 同名学生需提供学号")
                continue
            match = candidates[0] if candidates else None
        if kind == "students":
            if "status" in values:
                if values["status"] not in ("在读", "退赛"):
                    report["errors"].append(f"第 {number} 行 · 状态应为在读或退赛")
                    continue
                values["isActive"] = values["status"] == "在读"
            if match:
                if not code:
                    # Name alone may identify a namesake, so only numbered records can update fields.
                    if any(match.get(k) and match[k] != val for k, val in values.items() if k in BASIC):
                        report["errors"].append(f"第 {number} 行 · 同名学生需提供学号")
                    else:
                        report["same"] += 1
                    continue
                values["id"] = match["id"]
            sid, status = _save(db, values, merge=True)
            saved = _get(db, sid)
            if match:
                by_name[tag].remove(match)
            by_name[tag].append(saved)
            if code:
                by_num[code] = saved
            report[status] += 1
        else:
            if not match or (code and match.get("studentNo") != code):
                report["errors"].append(f"第 {number} 行 · 学生待关联")
                continue
            item = _entries([dict(name=values.get("event"), year=values.get("year"), level=values.get("level"))],
                            "awards", match["id"])[0]
            if any(all(a[k] == item[k] for k in ("name", "year", "level")) for a in match["awards"]):
                report["same"] += 1
                continue
            _save(db, dict(id=match["id"], awards=[item]), merge=True)
            match["awards"].append(item)
            report["added"] += 1
    if not sum(report[k] for k in ("added", "same", "changed")) and not report["errors"]:
        raise ValueError("请提供表格记录")
    return report


@router.post("/import")
def upload(payload: dict):
    kind = payload.get("kind")
    with _connect(True) as db:
        if kind == "legacy":
            summary = import_legacy(db, payload.get("data"))
        elif kind in ("students", "awards"):
            summary = _paste(db, kind, _text(payload.get("data"), 6_000_000))
        else:
            raise ValueError("请选择导入类型")
        if not payload.get("commit") or summary.get("errors"):
            db.rollback()
        return summary


@router.post("/awards/delete")
def delete_awards(payload: dict):
    """Delete just the chosen awards and verify every affected student version first."""
    picks = payload.get("items")
    if not isinstance(picks, list) or not picks:
        raise HTTPException(422, "请选择获奖记录")
    grouped = defaultdict(set)
    for pick in picks:
        if not isinstance(pick, list) or len(pick) != 2 or not all(isinstance(x, str) for x in pick):
            raise HTTPException(422, "请核对学生和获奖编号")
        grouped[pick[0]].add(pick[1])
    with _connect(True) as db:
        for key, ids in grouped.items():
            item = _get(db, key)
            if not item or item["version"] != payload.get("versions", {}).get(key):
                raise HTTPException(409, "档案已更新，请刷新后编辑")
            keep = [a for a in item["awards"] if a["id"] not in ids]
            if len(keep) + len(ids) != len(item["awards"]):
                raise HTTPException(409, "获奖记录已更新，请刷新后编辑")
            _save(db, dict(id=key, version=item["version"], awards=keep))
    return {"count": sum(map(len, grouped.values()))}


@router.post("/columns")
def directory_columns(payload: dict):
    requested = payload.get("columns", [])
    if not isinstance(requested, list):
        raise HTTPException(422, "请选择显示字段")
    names = [col for col in PRIVATE if col in requested]
    with _connect() as db:
        data = [dict(r) for r in db.execute("SELECT " + ",".join(["id", *names]) + " FROM students")]
        return _reply(students=data)

