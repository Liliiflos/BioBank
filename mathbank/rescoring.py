"""Score scanner rows and keep independent, per-student retest snapshots."""
from datetime import datetime
from contextlib import closing
import hashlib
import hmac
import json
import re
import unicodedata
import uuid
import zlib

from fastapi import APIRouter, HTTPException, Response
from . import scanner, scores

router = APIRouter(prefix="/api/results")
_ARRAYS = ("responses", "keys", "errorsPerItem")


def validate_scan(scan, marks):
    if (not isinstance(scan, dict) or not marks or
            any(not isinstance(scan.get(k), list) or len(scan[k]) != len(marks) for k in _ARRAYS)):
        raise ValueError("请核对涂卡记录的题数")
    for a, key, n in zip(*(scan[k] for k in _ARRAYS)):
        if a is None and key is None and n is None:
            continue
        if not (isinstance(a,str) and isinstance(key,str) and re.fullmatch(r"[A-Z.]{1,26}",a)
                and re.fullmatch(r"[A-Z]{1,26}",key) and type(n) is int and 0 <= n <= 26):
            raise ValueError("请核对作答、标准答案和错项数")
    return dict({k:scan[k] for k in _ARRAYS},examNo=scores._text(scan.get("examNo")))


def plan(record, rows, positions, auto):
    items = record["items"]
    if (not items or not isinstance(positions,list) or not positions or
            any(type(i) is not int or not 1 <= i <= len(items) for i in positions)
            or len(set(positions)) != len(positions)):
        raise ValueError("请选择试卷，逐一对应涂卡列和卷面题序")
    if any(not isinstance(r,dict) or not isinstance(r.get("answers"),list) or
           len(r["answers"]) != len(positions) for r in rows):
        raise ValueError("请核对每行的涂卡列数")
    if scores._paper(record["paperKey"])["paperRevision"] != record["paperRevision"]:
        raise ValueError("卷面版本已变更，请选择当前试卷重新建档")
    keys = scanner.paper_keys(record["paperKey"], items)
    kinds = [i["questionType"] for i in items]
    maximum = [i["score"] for i in items]
    if auto and len(positions) < len(items):
        start = scanner.suggest_start([r['answers'] for r in rows], keys, maximum,
                                      [r.get('rawScore') for r in rows], kinds)
        if not start:
            raise ValueError("请在「起始题序」填写 t1 对应的卷面题序。自动匹配需要表内总分与唯一题段逐行吻合。")
        positions = list(range(start,start+len(positions)))
    index = [i-1 for i in positions]
    labels = f"{min(positions)} 至 {max(positions)}" if positions == list(range(min(positions),max(positions)+1)) else "、".join(map(str,positions))
    message = f"涂卡对应卷面第 {labels} 题，按标准答案计算 {len(index)} 题。"
    for n in index:
        if not keys[n]:
            raise ValueError(f"卷面第 {n+1} 题请补齐客观题标准答案或使用小题分导入")
    if any(maximum[n] is None for n in index):
        message += "空白满分按每题 2 分计算。"
        for n in index:
            if maximum[n] is None:
                maximum[n] = items[n]["score"] = 2
    if len(index)<len(items):
        message += "本次按已录题目合计，其他题位可通过补录成绩合并。"
    return dict(index=index, keys=[keys[i] for i in index], maxima=[maximum[i] for i in index],
                types=[kinds[i] for i in index],message=message)


def calculate(plan, raw, previous, size):
    if not any(_norm(v) for v in raw["answers"]):
        raise ValueError("整行作答为空，请核对学生出席情况或用英文句点标明漏涂")
    graded = scanner.grade(raw["answers"],plan["keys"],plan["maxima"],raw.get("rawScore"),plan["types"])
    old = previous or {}
    saved = old.get("scan") or {}
    scan = {k:list(saved.get(k) or [None]*size) for k in _ARRAYS}
    scan["examNo"] = scores._text(raw.get("examNo")) or saved.get("examNo","")
    marks = list(old.get("marks") or [None]*size)
    for n,i in enumerate(plan["index"]):
        marks[i] = scores._units(graded["marks"][n])
        scan["responses"][i] = graded["responses"][n]
        scan["keys"][i] = plan["keys"][n]
        scan["errorsPerItem"][i] = graded["errorsPerItem"][n]
    if old and None in marks and old["raw"] != sum(x or 0 for x in old["marks"]):
        raise ValueError("原总分还包括其他题位，请补齐这名学生的全部涂卡后再合并")
    return dict(rawScore=scores._points(sum(x or 0 for x in marks)),marks=list(map(scores._points,marks))),scan,graded["warnings"]


def _batch(db, bid):
    row = db.execute("SELECT * FROM review_batches WHERE id=?", (bid,)).fetchone()
    if not row:
        raise HTTPException(404,"请重新选择错题卷批次")
    info = dict(row)
    batch = json.loads(zlib.decompress(info.pop("papers")))
    info["results"] = json.loads(info["results"])
    return info,batch


def _sources(batch):
    # 3.5 snapshots have only the single origin in their top-level fields.
    return batch.get("sources") or [dict(id=batch["examId"],name=batch["examName"],
        paperKey=batch["paperKey"],paperRevision=batch["paperRevision"])]


def _view(info, batch):
    from .wrong_papers import printable_papers
    papers = printable_papers(batch["papers"])
    codes = {p["studentId"]:p["paperCode"] for p in papers}
    results = {sid:dict(row, paperCode=codes[sid]) for sid,row in info["results"].items() if sid in codes}
    return {**info, "sources":_sources(batch), "papers":papers, "results":results,
            **{k:batch[k] for k in ("skipped","limit","priority","numbering")}}


def _groups(db, eid=None):
    groups=[]
    for row in db.execute("SELECT * FROM review_batches ORDER BY created DESC,rowid DESC"):
        batch = json.loads(zlib.decompress(row["papers"]))
        sources = _sources(batch)
        if eid is not None and not any(s["id"]==eid for s in sources):
            continue
        counts=[p["count"] for p in batch["papers"]]
        groups.append(dict(id=row["id"],created=row["created"],title=row["title"],version=row["version"],
            sources=sources,total=len(counts),marked=len(json.loads(row["results"])),
            minItems=min(counts,default=0),maxItems=max(counts,default=0),
            names=[p["name"] for p in batch["papers"]]))
    return groups


@router.get("/reviews")
def review_groups():
    with scores._connect() as db:
        return scores._json(groups=_groups(db))


@router.post("/reviews/delete")
def delete_reviews(payload: dict):
    """Delete only the checked snapshots and their own retest scores, atomically."""
    groups = payload.get("groups")
    if (not isinstance(groups, list) or not groups
            or any(not isinstance(g, dict) or not isinstance(g.get("id"), str)
                   or not g["id"] or type(g.get("version")) is not int for g in groups)
            or len({g["id"] for g in groups}) != len(groups)):
        raise HTTPException(422, "请重新选择要删除的错题卷组合")
    with scores._connect(True) as db:
        for group in groups:
            result = db.execute("DELETE FROM review_batches WHERE id=? AND version=?",
                                (group["id"], group["version"]))
            if result.rowcount != 1:
                raise HTTPException(409, "错题卷组合已有变更，请刷新列表后重新选择")
    return dict(deleted=len(groups))


@router.post("/reviews/{bid}/delete-papers")
def delete_personal_papers(bid: str, payload: dict):
    """Retain the other students' original sheet codes, keys and graded results."""
    students = payload.get("studentIds")
    if (not isinstance(students, list) or not students
            or any(not isinstance(sid, str) or not sid for sid in students)
            or len(set(students)) != len(students)):
        raise HTTPException(422, "请重新选择要删除的个人错题卷")
    with scores._connect(True) as db:
        info, batch = _batch(db, bid)
        scores._check_version(info, payload.get("version"))
        selected = set(students)
        papers = [p for p in batch["papers"] if p["studentId"] not in selected]
        if len(papers) + len(selected) != len(batch["papers"]):
            raise HTTPException(409, "个人错题卷已有变更，请重新选择")
        if not papers:
            if payload.get("deleteGroup") is not True:
                raise HTTPException(409, "已选全部个人卷，请确认删除整个组合")
            db.execute("DELETE FROM review_batches WHERE id=?", (bid,))
            return dict(deleted=len(selected), groupRemoved=True)
        for sid in selected:
            info["results"].pop(sid, None)
        batch["papers"] = papers
        keys = {str(q.get("snapshot", q["position"])) for paper in papers for q in paper["items"]}
        batch["questions"] = {key: batch["questions"][key] for key in keys}
        info["version"] += 1
        db.execute("UPDATE review_batches SET version=?,papers=?,results=? WHERE id=?",
                   (info["version"], zlib.compress(scores._dump(batch).encode(), 3),
                    scores._dump(info["results"]), bid))
        return dict(deleted=len(selected), groupRemoved=False, group=_view(info, batch))


@router.get("/exam/{eid}/reviews")
def list_reviews(eid: str):
    with scores._connect() as db:
        scores._existing(db,eid)
        return _groups(db,eid)


def _selected(payload, first=None):
    selected=payload.get("sources", [dict(id=first,version=payload.get("version"))])
    if (not isinstance(selected,list) or not selected
            or any(not isinstance(r,dict) or not isinstance(r.get("id"),str) or not r["id"] for r in selected)
            or len(set(r["id"] for r in selected))!=len(selected)
            or first and selected[0]["id"]!=first):
        raise HTTPException(400,"请核对选中考试，每场勾选一次")
    return selected


@router.post("/reviews/students")
def review_students(payload:dict):
    """Return only the roster and coverage, without transmitting raw assessments."""
    with scores._connect() as db:
        selected=_selected(payload)
        people={}
        with closing(scores._bank()) as bank:
            revisions=scores._revision_index(bank)
        for source in selected:
            eid=source["id"]
            exam=scores._existing(db,eid)
            scores._check_version(exam,source.get("version"))
            if scores._paper_state(exam,revisions)!="current" or not exam["items"]:
                raise ValueError(f"请为「{exam['name']}」关联当前试卷并导入小题分")
            count=0
            for sid,name,number,group in db.execute("""
                    SELECT s.id,s.name,s.studentNo,COALESCE(NULLIF(m.competitionClass,''),s.competitionClass)
                      FROM exam_marks m JOIN students s ON m.studentId=s.id
                     WHERE m.examId=? AND m.marks<>'[]'""",(eid,)):
                person=people.setdefault(sid,dict(studentId=sid,name=name,studentNo=number,groups=[],count=0))
                if group and group not in person["groups"]:
                    person["groups"].append(group)
                person["count"]+=1
                count+=1
            if not count:
                raise ValueError(f"请先为「{exam['name']}」导入小题分")
        return scores._json(students=list(people.values()))


@router.post("/exam/{eid}/reviews")
def create_review(eid: str, payload:dict):
    from . import wrong_papers
    selected=_selected(payload,eid)
    sittings=[]
    for source in selected:
        details=json.loads(scores.exam_details(source["id"]).body)
        scores._check_version(details["exam"],source.get("version"))
        sittings.append(details)
    with scores._connect() as db:
        ids=payload.get("studentIds")
        if not isinstance(ids,list) or not ids or not all(isinstance(v,str) for v in ids) or len(set(ids))!=len(ids):
            raise ValueError("请勾选本次组卷的学生")
        args=dict(limit=payload.get("limit",10),priority=payload.get("priority","loss"),
                  numbering=payload.get("numbering","new"))
        if len(sittings)>1:
            batch=wrong_papers.build_combined(sittings,ids,**args)
        else:
            batch=wrong_papers.build_batch(sittings[0],ids,**args)
        if not batch["papers"]:
            raise ValueError("所选学生的有效小题均已满分或小题分待补录")
        info = dict(id=uuid.uuid4().hex,examId=eid,created=datetime.now().isoformat(timespec="seconds"),
                    title=scores._text(payload.get("title"),120) or f"错题复测 · {len(batch['papers'])} 人",
                    version=1,results={})
        packed=zlib.compress(scores._dump(batch).encode(),3)
    with scores._connect(True) as db:
        for source in selected:
            scores._check_version(scores._existing(db,source["id"]),source["version"])
        db.execute("INSERT INTO review_batches(id,examId,created,title,version,papers) "
                   "VALUES(:id,:examId,:created,:title,:version,:papers)",dict(info,papers=packed))
    return _view(info,batch)


@router.get("/reviews/{bid}")
def review(bid:str):
    with scores._connect() as db:
        return _view(*_batch(db,bid))


@router.post("/reviews/{bid}/print-preview")
def review_print_preview(bid:str, payload:dict):
    from . import wrong_papers
    with scores._connect() as db:
        info,batch = _batch(db,bid)
    try:
        batch["title"] = info["title"]
        return wrong_papers.print_preview(batch,payload.get("studentId"),payload)
    except (RuntimeError,ValueError) as exc:
        raise HTTPException(400,str(exc)) from exc


@router.post("/reviews/{bid}/download")
def download(bid:str, payload:dict):
    from . import wrong_papers
    with scores._connect() as db:
        info,batch = _batch(db,bid)
    try:
        batch["title"] = info["title"]
        data = wrong_papers.export_zip(batch,fmt=payload.get("format","word"),
                                      student_ids=payload.get("studentIds"),settings=payload)
    except (RuntimeError,ValueError) as exc:
        raise HTTPException(400,str(exc)) from exc
    return Response(data,media_type="application/zip",headers={"Content-Disposition":f'attachment; filename="retest-{info["id"]}.zip"'})


def _norm(value):
    return unicodedata.normalize("NFKC",scores._text(value)).strip()


def _review_index(papers):
    from .wrong_papers import printable_code
    by_code, by_number, by_name = {}, {}, {}
    for paper in papers:
        for code in {paper["paperCode"], printable_code(paper)}:
            by_code.setdefault(code, []).append(paper)
        for number in _numbers(paper):
            by_number.setdefault(number, []).append(paper)
        by_name.setdefault(_norm(paper["name"]), []).append(paper)
    return by_code, by_number, by_name


def _numbers(paper):
    return {_norm(paper.get(k)) for k in ("studentNo","examNo")} - {""}


def _match(row, index):
    by_code, by_number, by_name = index
    code,ticket,name = [_norm(row.get(k)) for k in ("paperCode","examNo","name")]
    if not (code or ticket or name):
        raise ValueError("请填写个人卷号、考号或姓名")
    if code:
        possible = by_code.get(code, [])
    elif ticket in by_number:
        possible = by_number[ticket]
    else:
        possible = by_name.get(name, [])
    if ticket:
        # A scanner may use a temporary ticket for a student without any saved ticket.
        if ticket in by_number:
            possible = [p for p in possible if ticket in _numbers(p)]
        elif name or code:
            possible = [p for p in possible if not _numbers(p)]
        else:
            possible = []
    if name:
        possible = [p for p in possible if _norm(p["name"])==name]
    if len(possible)!=1:
        raise ValueError("请核对本批次个人卷号、考号和姓名，同名学生请加填卷号")
    return possible[0]


def _import_review_points(kind, row, entries):
    maximum = [scores._units(q["score"]) for q in entries]
    total = scores._units(row.get("rawScore"),"复测总分")
    marks = [None]*len(entries)
    if kind=="marks":
        values=row.get("answers")
        if not isinstance(values,list) or len(values)<len(entries) or any(_norm(v) for v in values[len(entries):]):
            raise ValueError(f"请按个人卷填写 {len(entries)} 道题的小题分")
        marks=[scores._units(v,f"第 {i} 题") for i,v in enumerate(values[:len(entries)],1)]
        for i,(value,full) in enumerate(zip(marks,maximum),1):
            if value is None or value>full:
                raise ValueError(f"第 {i} 题应填写 0 至 {scores._point_label(full)} 分")
        if total is not None and total!=sum(marks):
            raise ValueError(f"请核对复测总分与小题合计 {scores._point_label(sum(marks))} 分")
        total=sum(marks)
    if total is None or total>sum(maximum):
        raise ValueError(f"复测总分应填写 0 至 {scores._point_label(sum(maximum))} 分")
    return dict(rawScore=scores._points(total),marks=list(map(scores._points,marks)),
                responses=[""]*len(entries),errorsPerItem=[None]*len(entries),warnings=[],kind=kind)


def _grade_review(info,batch,payload):
    scores._check_version(info,payload.get("version"))
    rows = payload.get("rows")
    if not isinstance(rows,list) or not rows or len(rows)>30000:
        raise ValueError("请选择含个人卷号或学生身份及 t 题序列的涂卡表")
    kind=payload.get("kind","scan")
    if kind not in ("scan","marks","total"):
        raise ValueError("请选择涂卡作答、小题分或总分")
    results,errors,warnings = {},[],[]
    from .wrong_papers import printable_code
    identity_index = _review_index(batch["papers"])
    tickets = set()
    for index,row in enumerate(rows,1):
        if not isinstance(row,dict):
            raise ValueError("请核对涂卡记录")
        line = row.get("sheetRow",index)
        try:
            paper = _match(row,identity_index)
            sid = paper["studentId"]
            ticket = _norm(row.get("examNo"))
            if sid in results or ticket and ticket in tickets:
                raise ValueError("同一份个人卷或考号出现多行")
            entries = paper["items"]
            if sid in info["results"] and payload.get("replace") is not True:
                raise ValueError("已有复测成绩，勾选「更新已有成绩」后可重新判分")
            if kind=="scan":
                raw = row.get("answers")
                if not isinstance(raw,list) or len(raw)<len(entries) or any(_norm(v) for v in raw[len(entries):]):
                    raise ValueError(f"请按个人卷依次填写 {len(entries)} 道题的作答")
                raw = raw[:len(entries)]
                if not any(_norm(v) for v in raw):
                    raise ValueError("该生涂卡为空，请填写作答或用句点标记漏涂")
                graded = scanner.grade(raw,[i['key'] for i in entries],[i['score'] for i in entries],
                                       row.get("rawScore"),[i['questionType'] for i in entries])
            else:
                graded = _import_review_points(kind,row,entries)
            warnings.extend(f"第 {line} 行 · {w}" for w in graded.pop("warnings"))
            results[sid] = dict(graded,paperCode=printable_code(paper),examNo=ticket)
            if ticket:
                tickets.add(ticket)
        except ValueError as exc:
            errors.append(f"第 {line} 行 · {exc}")
    digest = scores._dump([info["id"], info["version"],results,warnings]).encode()
    token = hmac.new(scores._PREVIEW_KEY,digest,hashlib.sha256).hexdigest() if not errors else ""
    return dict(results=results,warnings=warnings,errors=errors,token=token)


@router.post("/reviews/{bid}/preview")
def preview(bid:str,payload:dict):
    with scores._connect() as db:
        return _grade_review(*_batch(db,bid),payload)


@router.post("/reviews/{bid}/save")
def save(bid:str,payload:dict):
    with scores._connect(True) as db:
        info,batch = _batch(db,bid)
        report = _grade_review(info,batch,payload)
        if not report["token"] or report["token"] != payload.get("token"):
            raise ValueError("请重新预检本批涂卡成绩")
        info["results"].update(report["results"])
        info["version"] += 1
        db.execute("UPDATE review_batches SET version=?,results=? WHERE id=?",
                   (info["version"],scores._dump(info["results"]),bid))
        return _view(info,batch)
