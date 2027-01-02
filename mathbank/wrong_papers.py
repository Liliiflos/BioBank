"""Individual review sheets. The same item list drives printing and marking."""
from collections import Counter, defaultdict
from contextlib import closing, contextmanager
from io import BytesIO
import hashlib
import json
from pathlib import Path
import re
import secrets
import shutil
import tempfile
from zipfile import ZipFile, ZIP_DEFLATED
import zlib

from . import paths, scores
from .bio_paper import image_ids, question_parts, read_paper_package, replace_images
from .paper_layout import MAX_PAPER_QUESTIONS


def _paper_code(seed, student_id):
    # A random batch seed keeps the printed order independent of marks and selection order.
    data = (seed + "\0" + student_id).encode("utf-8")
    return "R" + hashlib.blake2s(data, digest_size=7).hexdigest().upper()


def printable_code(paper):
    """Keep existing scanner IDs usable while retiring the old sequential suffix on reprints."""
    code = paper["paperCode"]
    prefix, dash, suffix = code.rpartition("-")
    if dash and prefix and suffix.isdigit():
        return _paper_code(prefix, paper["studentId"])
    return code


def printable_papers(papers):
    """Prepare stable, Windows-safe distinct names using the entire batch, even for a subset."""
    result = [dict(p, paperCode=printable_code(p)) for p in papers]
    used = set()
    for paper in sorted(result, key=lambda p: p["paperCode"]):
        name = paper["name"][:48]
        ticket = paper.get("examNo") or paper.get("studentNo")
        base = " ".join(filter(None, [name, str(ticket or "")[:48]]))
        base = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", base).strip(" .") or "学生"
        label = base
        n = 1
        while label.casefold() in used:
            n += 1
            label = f"{base}（{n}）"
        used.add(label.casefold())
        paper["exportName"] = label
    return result


def _rates(rows, maxima):
    """Pool valid responses by class; use the whole sitting for unclassified students."""
    rates = {}
    classes = defaultdict(list)
    for row in rows:
        group = row.get("competitionClass", "")
        if group:
            classes[group].append(row)
    classes[""] = rows
    for group, people in classes.items():
        earned, counts = [0] * len(maxima), [0] * len(maxima)
        for student in people:
            marks = student.get("marks") or []
            if marks and len(marks) != len(maxima):
                raise ValueError("请核对成绩中的小题分列数。")
            for i, value in enumerate(marks):
                if value is not None and maxima[i]:
                    earned[i] += scores._units(value)
                    counts[i] += 1
        rates[group] = [scores._ratio(earned[i], counts[i] * (m or 0)) for i, m in enumerate(maxima)]
    return rates


def _select(row, items, maxima, rates, limit, priority, numbering, wrong_counts):
    scan = row.get("scan") or {}
    errors = wrong_counts.get(row["studentId"], scan.get("errorsPerItem") or [])
    if errors and len(errors) != len(items):
        raise ValueError("请核对涂卡记录和原卷题量。")
    candidates = []
    for i, mark in enumerate(row.get("marks") or []):
        if mark is None or not maxima[i]:
            continue
        loss = maxima[i] - scores._units(mark)
        if loss <= 0:
            continue
        missed = errors[i] if errors else None
        missed = missed if type(missed) is int and missed > 0 else None
        candidates.append((i, loss, missed))
    effective, warning = priority, ""
    if priority == "errors" and any(missed is None for _, _, missed in candidates):
        # A zero on a four-part MTF can correspond to three or four missed items.
        effective, warning = "loss", "逐项作答记录待补齐，本卷按个人失分优先。"

    def rank(candidate):
        i, loss, missed = candidate
        if effective == "class":
            return rates[i], -loss, i
        if effective == "errors":
            return -missed, -loss, rates[i], i
        return -loss, rates[i], i

    # Rank for selection, then keep the source order for reading and shared figures.
    chosen = sorted(sorted(candidates, key=rank)[:limit])
    selected = []
    for index, (i, loss, missed) in enumerate(chosen, 1):
        item = items[i]
        original = str(item.get("number") or i + 1)
        selected.append(dict(position=i + 1, originalNumber=original,
                             number=original if numbering == "original" else str(index),
                             questionId=item.get("questionId"), questionType=item["questionType"],
                             section=item.get("section", ""), score=item["score"], mark=row["marks"][i],
                             loss=scores._points(loss), rate=rates[i], errors=missed))
    if numbering == "original":
        repeated = Counter(x["number"] for x in selected)
        for x in selected:
            if repeated[x["number"]] > 1:
                section = x["section"] or f"题序 {x['position']}"
                x["number"] = f"{section} · {x['number']}"
    return dict(items=selected, effectivePriority=effective, warning=warning, available=len(candidates),
                count=len(selected), totalScore=scores._points(sum(maxima[i] for i, _, _ in chosen)))


def _source(bank, key, revision):
    data = bank.execute("SELECT digest,package FROM bio_source_papers WHERE id=?", (key,)).fetchone()
    if not data or data[0] != revision:
        raise ValueError("请恢复与成绩对应的原卷版本。")
    try:
        from .bio_groups import hydrate_package
        return hydrate_package(json.loads(zlib.decompress(data[1])), bank)
    except (ValueError, zlib.error, TypeError) as error:
        raise ValueError("请核对原卷存档。") from error


def _archived_question(row, source, materials, item):
    mid = row.get("material_id")
    material = materials.get(mid) or {}
    stem, answer = question_parts(row, material=material.get("markdown", ""))
    q = dict(id=item.get("questionId"), question_type=row["question_type"], content=stem,
             answer_markdown=answer, figure_align="center", source_paper={"id": source},
             paper_number=row["number"], original_section=row.get("section", ""))
    if material:
        q["bio_group"] = dict(id=mid, source_paper_id=source, paper_number=row["number"],
                              title=material.get("title", ""), material=material["markdown"])
    return q


def _saved_questions(bank, ids):
    result = {}
    for start in range(0, len(ids), 500):
        group = ids[start:start + 500]
        sql = """SELECT q.id,q.question_type,q.content,q.answer_markdown,q.figure_align,q.figure_size,
                        q.image_layouts,q.image_paths,q.content_tikz_assets,q.answer_tikz_assets,
                        o.number,o.paper_id,o.section,g.material_id,g.title,g.content AS material
                 FROM questions q
                 LEFT JOIN bio_question_origins o ON o.question_id=q.id
                 LEFT JOIN bio_question_profiles p ON p.question_id=q.id
                 LEFT JOIN bio_question_groups g ON g.id=p.group_id
                 WHERE q.id IN (""" + ",".join("?" for _ in group) + ")"
        for row in bank.execute(sql, group):
            q = dict(row)
            for k in ("image_layouts", "image_paths", "content_tikz_assets", "answer_tikz_assets"):
                q[k] = json.loads(q[k] or ("{}" if k == "image_layouts" else "[]"))
            number, source, mid = q.pop("number"), q.pop("paper_id"), q.pop("material_id")
            material, title = q.pop("material"), q.pop("title")
            if source:
                q.update(paper_number=number, source_paper={"id": source}, original_section=q.pop("section"))
            if mid:
                q["bio_group"] = dict(id=mid, source_paper_id=source, paper_number=number,
                                      title=title, material=material)
            result[q["id"]] = q
    return result


def _snapshots(exam, items, positions, keys, *, package=None):
    from .scanner import question_key
    source = exam["paperKey"].startswith("source:")
    identifier, revision = exam["paperKey"].partition(":")[2], exam["paperRevision"]
    questions = {}
    with closing(scores._bank()) as bank:
        if source:
            if package is None:
                package = _source(bank, identifier, revision)
            rows = package["questions"]
            materials = {m["id"]: m for m in package.get("materials", [])}
            if len(rows) != len(items):
                raise ValueError("请核对原卷题量。")
        else:
            if scores._revision_index(bank).get(exam["paperKey"]) != revision:
                raise ValueError("请重新关联成绩和试卷。")
            saved = _saved_questions(bank, [items[i-1]["questionId"] for i in positions])
        for pos in sorted(positions):
            item = items[pos-1]
            row = rows[pos-1] if source else saved.get(item["questionId"])
            if not row or row["question_type"] != item["questionType"]:
                raise ValueError(f"请核对原卷第 {pos} 题的题型和内容。")
            q = _archived_question(row, identifier, materials, item) if source else row
            try:
                key = question_key(row, original=source)
            except (ValueError, KeyError, TypeError):
                key = ""  # Retain the written solution for manually marked items.
            supplied = keys[pos-1] if keys and pos <= len(keys) else None
            if supplied and key and key != supplied:
                raise ValueError(f"第 {pos} 题标准答案已更新，请核对原成绩。")
            q["key"] = supplied or key
            questions[str(pos)] = q
    return questions


def _material_context(exam, items, rows, rates):
    """Resolve once per sitting. Never change the historical exam or its item positions."""
    expanded = list(items)
    groups = defaultdict(list)
    package = None
    with closing(scores._bank()) as bank:
        if exam["paperKey"].startswith("source:"):
            package = _source(bank, exam["paperKey"][7:], exam["paperRevision"])
            # Keep the verified text for the answer snapshot, release embedded image bytes.
            package.pop("assets", None)
            if len(package["questions"]) != len(items):
                raise ValueError("请核对原卷题量。")
            for pos, row in enumerate(package["questions"], 1):
                if row.get("material_id"):
                    groups[row["material_id"]].append(pos)
        else:
            # Older saved papers may contain just one member. Give extra siblings
            # their own snapshot slots, explicitly distinct from original scan columns.
            index = {item.get("questionId"): pos for pos, item in enumerate(items, 1)}
            ids = list(index)
            for i in range(0, len(ids), 500):
                chunk = ids[i:i+500]
                sql = """SELECT p.group_id, p.question_id, q.question_type, o.number, o.score
                           FROM bio_question_profiles p JOIN questions q ON q.id=p.question_id
                      LEFT JOIN bio_question_origins o ON o.question_id=q.id
                          WHERE p.group_id IN (SELECT group_id FROM bio_question_profiles WHERE question_id
                                  IN (""" + ",".join("?" for _ in chunk) + ")) ORDER BY p.group_id, p.group_position"
                for group, qid, kind, number, score in bank.execute(sql, chunk):
                    if qid not in index:
                        if score is None:
                            score = 12 if kind in ("experimental", "detailed_answer") else 5
                        expanded.append(dict(questionId=qid, questionType=kind, score=score, number=number))
                        index[qid] = len(expanded)
                    if index[qid] not in groups[group]:
                        groups[group].append(index[qid])
    return dict(exam=exam, items=expanded, size=len(items), rates=rates, package=package,
                students={s["studentId"]: s for s in rows},
                members={pos: block for block in groups.values() if len(block) > 1 for pos in block})


def _whole_materials(chosen, contexts, student, numbering):
    """Rank mistakes first. Insert related items in reading order before freezing keys/marks."""
    result, seen = [], set()
    seeds = {(item.get("sourceIndex", 1), item["position"]): item for item in chosen}
    for seed in chosen:
        seq = seed.get("sourceIndex", 1)
        context = contexts[seq-1]
        row = context["students"][student]
        rates = context["rates"][row.get("competitionClass", "")]
        marks = row.get("marks") or []
        errors = (row.get("scan") or {}).get("errorsPerItem") or []
        start = seed["position"]
        origin = context["exam"]
        def identity(pos):
            return context["items"][pos-1].get("questionId") or (origin["paperKey"], origin["paperRevision"], pos)
        if identity(start) in seen:
            continue
        for pos in context["members"].get(start, [start]):
            key = identity(pos)
            if key in seen:
                continue
            seen.add(key)
            original = context["items"][pos-1]
            if (seq, pos) in seeds:
                item = dict(seeds[seq, pos])
            else:
                i = pos - 1
                mark = marks[i] if i < len(marks) else None
                maximum = scores._units(original.get("score"))
                if maximum is None:
                    raise ValueError(f"请补齐「{origin['name']}」第 {pos} 题的满分。")
                item = dict(position=pos, questionId=original.get("questionId"),
                            originalNumber=str(original.get("number") or pos),
                            questionType=original["questionType"], section=original.get("section", ""),
                            score=original["score"], mark=mark, rate=rates[i] if i < len(rates) else None,
                            loss=scores._points(maximum-scores._units(mark)) if mark is not None else None,
                            errors=errors[i] if i < len(errors) else None, groupSupplement=True)
                if pos > context["size"]:
                    item["outsideExam"] = True
                if "sourceIndex" in seed:
                    item.update(sourceIndex=seq, snapshot=f"{seq}:{pos}", examId=seed["examId"])
            result.append(item)
    if len(result) > MAX_PAPER_QUESTIONS:
        raise ValueError(f"整组加入后超过 {MAX_PAPER_QUESTIONS} 题，请调低错题数。")
    repeats = Counter((q.get("sourceIndex"), q["originalNumber"]) for q in result)
    for index, item in enumerate(result, 1):
        seq, n = item.get("sourceIndex"), item["originalNumber"]
        if numbering == "new":
            item["number"] = str(index)
        else:
            if item.get("outsideExam"):
                n = f"补题 {n}"
            elif repeats[seq, n] > 1:
                section = item["section"] or f"题序 {item['position']}"
                n = f"{section} · {n}"
            item["number"] = f"卷{seq}·{n}" if seq else n
    return result


def build_batch(details, student_ids, limit=10, priority="loss", numbering="new", wrong_counts=None, keys=None):
    """Build a JSON-ready batch from a server-side scores.exam_details snapshot."""
    exam, items, rows = details["exam"], details["items"], details["scores"]
    if not items or exam.get("paperState") != "current":
        raise ValueError("请先为成绩关联对应版本的试卷，并导入小题分。")
    if type(limit) is not int or not 1 <= limit <= MAX_PAPER_QUESTIONS:
        raise ValueError(f"每份错题卷题数应在 1 到 {MAX_PAPER_QUESTIONS} 之间。")
    if priority not in ("loss", "errors", "class") or numbering not in ("new", "original"):
        raise ValueError("请选择选题优先级和题号格式。")
    if keys is not None and len(keys) != len(items):
        raise ValueError("请核对标准答案数量。")
    by_id = {row["studentId"]: row for row in rows}
    if (not isinstance(student_ids, list) or not student_ids
            or any(not isinstance(i, str) or i not in by_id for i in student_ids)
            or len(student_ids) != len(set(student_ids))):
        raise ValueError("请选择本场考试中的学生，每名学生勾选一次。")
    maxima = [scores._units(i.get("score")) for i in items]
    rates = _rates(rows, maxima)
    context = _material_context(exam, items, rows, rates)
    papers, skipped = [], []
    prefix = "R" + secrets.token_hex(6).upper()
    for sid in student_ids:
        row = by_id[sid]
        chosen = _select(row, items, maxima, rates[row.get("competitionClass", "")],
                         limit, priority, numbering, wrong_counts or {})
        if not chosen["items"]:
            skipped.append(dict(studentId=sid, name=row["name"], reason="本场可用小题分中失分题为 0 道"
                                if row.get("marks") else "待录入小题分"))
            continue
        result = _whole_materials(chosen["items"], [context], sid, numbering)
        chosen.update(items=result, selectedCount=chosen["count"], count=len(result),
                      totalScore=scores._points(sum(scores._units(q["score"]) for q in result)))
        papers.append(dict(studentId=sid, name=row["name"], studentNo=row.get("studentNo", ""),
                           examNo=row.get("examNo") or (row.get("scan") or {}).get("examNo", ""),
                           paperCode=_paper_code(prefix, sid), **chosen))
    positions = {x["position"] for p in papers for x in p["items"]}
    questions = _snapshots(exam, context["items"], positions, keys, package=context["package"]) if positions else {}
    for paper in papers:
        recorded = (by_id[paper["studentId"]].get("scan") or {}).get("keys") or []
        for item in paper["items"]:
            pos = item["position"]
            key = questions[str(pos)]["key"]
            if len(recorded) >= pos and recorded[pos-1] and key != recorded[pos-1]:
                raise ValueError(f"第 {pos} 题的答案与本次阅卷记录有差异，请核对试卷。")
            item["key"] = key
    return dict(papers=papers, skipped=skipped, questions=questions, priority=priority, limit=limit,
                numbering=numbering, paperKey=exam["paperKey"], paperRevision=exam["paperRevision"],
                examName=exam["name"], examId=exam["id"])


def build_combined(sittings, student_ids, limit=10, priority="loss", numbering="new"):
    """Rank all available mistakes per student before applying the limit once."""
    if type(limit) is not int or not 1 <= limit <= MAX_PAPER_QUESTIONS:
        raise ValueError(f"每份错题卷题数应在 1 到 {MAX_PAPER_QUESTIONS} 之间。")
    if priority not in ("loss", "errors", "class") or numbering not in ("new", "original"):
        raise ValueError("请选择选题优先级和题号格式。")
    pool, participants, sources, contexts = defaultdict(list), {}, [], []
    chosen_ids = set(student_ids)
    for seq, details in enumerate(sittings, 1):
        exam, items, rows = details["exam"], details["items"], details["scores"]
        if not items or exam.get("paperState") != "current" or not exam["hasItems"]:
            raise ValueError(f"请为「{exam['name']}」关联当前版本的试卷并导入小题分。")
        sources.append({k: exam[k] for k in ("id","name","date","paperKey","paperRevision","version")})
        maxima = [scores._units(i.get("score")) for i in items]
        rates = _rates(rows, maxima)
        contexts.append(_material_context(exam, items, rows, rates))
        for row in rows:
            sid = row["studentId"]
            if sid not in chosen_ids:
                continue
            participants.setdefault(sid, row)
            selected = _select(row,items,maxima,rates[row.get("competitionClass", "")],
                               len(items),priority,numbering,{})
            for item in selected["items"]:
                pos = item["position"]
                item.update(sourceIndex=seq, snapshot=f"{seq}:{pos}", examId=exam["id"])
                pool[sid].append(item)
    if chosen_ids != set(participants):
        raise ValueError("请核对选中考试中的学生名单。")
    papers, skipped, positions = [], [], defaultdict(set)
    prefix = "R" + secrets.token_hex(6).upper()
    for sid in student_ids:
        row = participants[sid]
        mistakes = pool[sid]
        if not mistakes:
            skipped.append(dict(studentId=sid,name=row["name"],reason="所选考试的有效小题中失分题为 0 道"))
            continue
        fallback = priority=="errors" and any(q["errors"] is None for q in mistakes)
        effective = "loss" if fallback else priority
        def rank(item):
            loss, rate = -item["loss"], item["rate"]
            if effective == "class":
                return rate,loss
            if effective == "errors":
                return -item["errors"],loss,rate
            return loss,rate

        # The same bank item can be on an original, a saved paper or a second sitting.
        # Retain the highest-priority occurrence with its own score, key and source.
        distinct = {}
        for q in sorted(mistakes, key=rank):
            origin = sources[q["sourceIndex"]-1]
            identity = ("q", q["questionId"]) if q.get("questionId") else (
                origin["paperKey"],origin["paperRevision"],q["position"])
            distinct.setdefault(identity,q)
        seeds = list(distinct.values())[:limit]
        chosen = _whole_materials(seeds, contexts, sid, numbering)
        # Keep blocks contiguous even if an old saved paper interleaved its members.
        chosen.sort(key=lambda q: (q["sourceIndex"], min(contexts[q["sourceIndex"]-1]["members"].get(
            q["position"], [q["position"]]))))
        for n, q in enumerate(chosen, 1):
            if numbering == "new":
                q["number"] = str(n)
            positions[q["sourceIndex"]].add(q["position"])
        papers.append(dict(studentId=sid,name=row["name"],studentNo=row.get("studentNo",""),
            examNo=row.get("studentNo") or row.get("examNo",""),paperCode=_paper_code(prefix, sid),
            items=chosen,available=len(distinct),selectedCount=len(seeds),count=len(chosen),effectivePriority=effective,
            warning="逐项作答记录待补齐，本卷按个人失分优先。" if fallback else "",
            totalScore=scores._points(sum(scores._units(q["score"]) for q in chosen))))
    questions = {}
    recorded = {}
    for seq,indices in positions.items():
        details = sittings[seq-1]
        context = contexts[seq-1]
        snaps = _snapshots(details["exam"], context["items"], indices, None, package=context["package"])
        questions.update({f"{seq}:{pos}":q for pos,q in snaps.items()})
        recorded[seq] = {s["studentId"]:(s.get("scan") or {}).get("keys") or [] for s in details["scores"]}
    for paper in papers:
        for q in paper["items"]:
            seq, pos = q["sourceIndex"], q["position"]
            key = questions[q["snapshot"]]["key"]
            keys = recorded[seq][paper["studentId"]]
            if len(keys)>=pos and keys[pos-1] and keys[pos-1]!=key:
                raise ValueError(f"卷{seq} 第 {pos} 题答案已更新，请核对原成绩。")
            q["key"] = key
    return dict(papers=papers,skipped=skipped,questions=questions,priority=priority,limit=limit,
                numbering=numbering,sources=sources,examName=f"{len(sources)} 场考试",examId=sources[0]["id"])


@contextmanager
def _print_questions(batch, papers):
    """Hydrate only the referenced pictures, once for the entire export."""
    from .asset_security import resolve_upload_asset
    from .paper_answers import annotate_answer_parts
    from .question_assets import embedded_question_assets
    sources = batch.get("sources") or [batch]
    selected = defaultdict(set)
    for paper in papers:
        for item in paper["items"]:
            selected[item.get("sourceIndex",1)].add(str(item.get("snapshot", item["position"])))
    # Each original can legally refer to the same image id. Materialize each
    # selected source with distinct filenames, including figures in shared stems.
    questions = {}
    with tempfile.TemporaryDirectory(prefix="biobank-review-") as folder:
        root = Path(folder)
        for seq, positions in selected.items():
            source = sources[seq-1]
            subset = {}
            for pos in positions:
                q = batch["questions"][pos]
                subset[pos] = dict(q, answer_markdown=q.get("answer_markdown") or q.get("key") or "")
            if source["paperKey"].startswith("saved:"):
                for q in subset.values():
                    refs = embedded_question_assets(q["content"], q["answer_markdown"],
                                                   (q.get("bio_group") or {}).get("material",""))
                    for ref in set(q.get("image_paths") or []) | set(refs):
                        file = resolve_upload_asset(ref, uploads_dir=paths.UPLOADS_DIR, url_prefix="static/uploads")
                        dest = root/file.relative_to(paths.UPLOADS_DIR.resolve())
                        dest.parent.mkdir(parents=True,exist_ok=True)
                        if not dest.exists():
                            shutil.copyfile(file,dest)
                questions.update(subset)
                continue
            ids = set()
            for q in subset.values():
                for text in (q["content"],q["answer_markdown"],(q.get("bio_group") or {}).get("material","")):
                    ids.update(image_ids(text))
            if not ids:
                questions.update(subset)
                continue
            with closing(scores._bank()) as bank:
                assets = _source(bank,source["paperKey"][7:],source["paperRevision"])["assets"]
            if not ids.issubset(assets):
                raise ValueError("请检查原卷的图片资源。")
            package = dict(paper={},assets={key:assets[key] for key in ids})
            images = read_paper_package(json.dumps(package).encode(),validate=False).images
            urls = {}
            from .printed_figures import archived_name
            for n,(key,image) in enumerate(images.items()):
                name = archived_name(image.data, f"review-{seq}-{n}{image.extension}")
                (root/name).write_bytes(image.data)
                urls[key] = "/static/uploads/"+name
            for pos,q in subset.items():
                copy = dict(q,content=replace_images(q["content"],urls),
                            answer_markdown=replace_images(q["answer_markdown"],urls))
                if "bio_group" in q:
                    group=q["bio_group"]
                    copy["bio_group"]=dict(group,material=replace_images(group["material"],urls))
                questions[pos]=copy
        with closing(scores._bank()) as bank:
            def original_package(pid):
                row = bank.execute("SELECT package FROM bio_source_papers WHERE id=?", (pid,)).fetchone()
                return row[0] if row else None
            annotate_answer_parts(questions.values(), original_package)
        yield questions,root


def _spreadsheet(papers, answers=False, sources=None, show_paper_code=False):
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font, PatternFill
    from openpyxl.utils import get_column_letter

    book = Workbook()
    sheet = book.active
    sheet.title = "题序与答案" if answers else "涂卡录入"
    sheet.freeze_panes = "D2"
    sheet.sheet_view.showGridLines = False
    sheet.sheet_format.defaultRowHeight = 22
    sheet.sheet_format.defaultColWidth = 10
    for col, width in enumerate((24, 18, 16), 1):
        sheet.column_dimensions[get_column_letter(col)].width = width
    # Keep the machine-readable identity even for students sharing names and missing tickets.
    sheet.column_dimensions["A"].hidden = not show_paper_code
    largest = max(len(p["items"]) for p in papers)
    columns = ["个人卷号", "考号", "姓名"]
    columns += (["涂卡列", "卷面题号", "原题号", "原题序", "标准答案", "满分"] if answers else
                [f"t{i+1}" for i in range(largest)])
    combined = answers and any("sourceIndex" in q for p in papers for q in p["items"])
    if combined:
        columns.extend(["来源卷序","考试名称"])
        sheet.column_dimensions["K"].width=32
    for col, value in enumerate(columns, 1):
        cell = sheet.cell(1, col, value)
        cell.fill = PatternFill("solid", fgColor="175474")
        cell.font = Font(name="Microsoft YaHei", bold=True, color="FFFFFF")
        cell.alignment = Alignment(horizontal="center", vertical="center")
    if answers:
        for col in (5, 6, 8):
            sheet.column_dimensions[get_column_letter(col)].width = 22
    active = PatternFill("solid", fgColor="EAF6FF")
    inactive = PatternFill("solid", fgColor="D9DFE4")
    center = Alignment(horizontal="center", vertical="center")
    row = 1
    for paper in papers:
        identity = [paper["paperCode"], paper.get("examNo") or paper.get("studentNo") or "", paper["name"]]
        for index, item in enumerate(paper["items"] if answers else [None], 1):
            row += 1
            values = identity
            if answers:
                values = values + [f"t{index}", item["number"], item["originalNumber"],
                                   "同组补题" if item.get("outsideExam") else item["position"],
                                   item["key"] or "人工评阅", item["score"]]
                if combined:
                    seq = item["sourceIndex"]
                    values.extend([seq,sources[seq-1]["name"] if sources else item["examId"]])
            for col, value in enumerate(values, 1):
                cell = sheet.cell(row, col, value)
                if isinstance(value, str):
                    cell.data_type = "s"  # Keep leading zeros and formula-like names literal.
                cell.alignment = center
                if row % 2 == 0:
                    cell.fill = active
            if not answers:
                for n in range(largest):
                    cell = sheet.cell(row, n + 4)
                    cell.fill = active if n < len(paper["items"]) else inactive
                    cell.number_format = "@"
                    cell.alignment = center
    data = BytesIO()
    book.save(data)
    book.close()
    return data.getvalue()


def _options(batch, settings=None):
    from .paper_layout import normalize_paper_layout, normalize_solution_space_cm
    if settings is None:
        settings = {}
    if not isinstance(settings, dict):
        raise ValueError("请核对错题卷导出选项。")
    def flag(key, default=False):
        value = settings.get(key, default)
        if type(value) is not bool:
            raise ValueError("请使用导出选项中的开关。")
        return value
    def text(key, default=""):
        value = settings.get(key, default)
        if not isinstance(value, str) or len(value) > 200 or any(ord(c) < 32 for c in value):
            raise ValueError("请将标题填写为 200 字以内的单行文字。")
        return value.strip()
    paper_type = settings.get("paper_type", "quiz")
    if paper_type not in ("quiz", "exam"):
        raise ValueError("请选择日常小练或常规试卷。")
    defaults = dict(summary_text="本卷共 {count} 题，满分 {score} 分。",
                    notice_text="请按试题顺序从 t1 开始依次填涂。{rule}") if paper_type=="quiz" else None
    layout = normalize_paper_layout(settings.get("layout", defaults), paper_type)
    return dict(title=text("title") or batch.get("title") or batch["examName"] + " · 错题练习",
                subtitle=text("subtitle"), paper_type=paper_type, layout=layout,
                show_secret=flag("show_secret"), show_notice=flag("show_notice", True),
                include_explanations=flag("include_explanations", True), include_key=flag("include_key", True),
                show_paper_code=flag("show_paper_code"),
                solution_space=normalize_solution_space_cm(settings.get("solution_space"),0))


def _render(paper, questions, uploads_dir, options, answers):
    from .word_export_helper import build_word_document
    identity = paper["exportName"]
    if options["show_paper_code"]:
        identity += "　个人卷号 " + paper["paperCode"]
    subtitle = "　".join(filter(None, [options["subtitle"], identity]))
    layout = options["layout"].copy()
    if any(not q["key"] for q in paper["items"]):
        layout["notice_text"] = layout["notice_text"].replace(
            "请按试题顺序从 t1 开始依次填涂。", "请按试题顺序作答。")
    data = []
    for item in paper["items"]:
        question = questions[str(item.get("snapshot", item["position"]))]
        if not question["answer_markdown"].strip() and item.get("key"):
            question = dict(question, answer_markdown=item["key"])
        data.append(dict(question=question, score=item["score"], solution_space=options["solution_space"]))
    title = options["title"]
    if answers:
        title += " · 参考答案与解析" if options["include_explanations"] else " · 参考答案"
    docx, report = build_word_document(
        title,
        subtitle, options["paper_type"], data,
        uploads_dir=uploads_dir, show_notice=options["show_notice"] and not answers,
        show_secret=options["show_secret"], answers_only=answers, layout=layout,
        include_explanations=options["include_explanations"],
        question_numbers=[i["number"] for i in paper["items"]])
    if report["missing_images"] or report["failed_formulas"]:
        raise ValueError(f"请核对 {identity} 的配图和公式。")
    return docx


def _add_documents(archive, documents, fmt):
    from .office_pdf import review_pdfs, PdfRenderError
    files = [raw for _, raw in documents]
    try:
        if fmt == "pdf":
            files = review_pdfs(files)
    except PdfRenderError as error:
        raise ValueError(f"{error}。{error.fix}") from error
    for (name, _), contents in zip(documents, files, strict=True):
        archive.writestr(name, contents)


def export_zip(batch, fmt="word", student_ids=None, settings=None):
    """Return personal papers, solutions and matched teacher/response sheets."""
    if fmt not in ("word", "pdf"):
        raise ValueError("请选择 Word 或 PDF 格式。")
    papers = sorted(printable_papers(batch["papers"]), key=lambda p: p["paperCode"])
    if student_ids is not None:
        if not isinstance(student_ids, list) or any(not isinstance(v, str) for v in student_ids):
            raise ValueError("请选择错题卷对应的学生。")
        selected = set(student_ids)
        papers = [p for p in papers if p["studentId"] in selected]
        if len(papers) != len(student_ids):
            raise ValueError("请核对学生和错题卷批次。")
    if not papers:
        raise ValueError("请选择含失分题的学生。")
    options = _options(batch, settings)
    extension = "docx" if fmt == "word" else "pdf"
    data = BytesIO()
    with _print_questions(batch, papers) as (questions, uploads_dir), ZipFile(data, "w", ZIP_DEFLATED) as z:
        show_code = options["show_paper_code"]
        z.writestr("涂卡录入模板.xlsx", _spreadsheet(papers, show_paper_code=show_code))
        if options["include_key"]:
            z.writestr("答案/题序与答案.xlsx", _spreadsheet(
                papers, answers=True, sources=batch.get("sources"), show_paper_code=show_code))
        pending, pending_size = [], 0
        for paper in papers:
            label = (paper["paperCode"] + " " if show_code else "") + paper["exportName"]
            for folder, answers in (("试卷", False), ("答案", True)):
                name = label + (" 参考答案" if answers else " 试题") + "." + extension
                docx = _render(paper, questions, uploads_dir, options, answers)
                pending.append((folder + "/" + name, docx))
                pending_size += len(docx)
                if fmt == "word" or len(pending) >= 24 or pending_size >= 32 * 1024**2:
                    _add_documents(z, pending, fmt)
                    pending, pending_size = [], 0
        if pending:
            _add_documents(z, pending, fmt)
    return data.getvalue()

def print_preview(batch, student_id, settings):
    """Render one selected file through the batch PDF engine and the existing page viewer."""
    from .office_pdf import review_pdfs, PdfRenderError
    from .print_proof import proof_info
    options = _options(batch, settings)
    paper = next((p for p in printable_papers(batch["papers"]) if p["studentId"]==student_id),None)
    if not paper:
        raise ValueError("请选择本批次中的学生。")
    answers = (settings or {}).get("preview_answers") is True
    with _print_questions(batch, [paper]) as (questions, uploads_dir):
        docx = _render(paper, questions, uploads_dir, options, answers)
    try:
        return proof_info(review_pdfs([docx])[0], "review")
    except PdfRenderError as error:
        raise ValueError(f"{error}。{error.fix}") from error
