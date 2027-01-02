"""Shared material groups and recovery of group links from v1 archives."""

import json
import re
import zlib

from .bio_paper import MARKDOWN_IMAGE
from .database import BioQuestionGroup, BioQuestionProfile


def manifest_groups(data):
    materials = {item["id"]: item for item in data.get("materials", [])}
    groups = {}
    for position, question in enumerate(data["questions"], 1):
        mid = question.get("material_id")
        if mid in materials:
            if mid not in groups:
                item = materials[mid]
                groups[mid] = {"title": item.get("title", f"材料题组 {len(groups) + 1}"),
                               "markdown": item["markdown"], "positions": []}
            groups[mid]["positions"].append(position)
    return groups


def material_prefix(original, current):
    """Recover written material with the upload paths used by the stored question."""
    chunks = []
    cursor = 0
    for match in MARKDOWN_IMAGE.finditer(original):
        if match[1].startswith("asset:"):
            chunks.extend((re.escape(original[cursor:match.start(1)]), r"[^)\r\n]+"))
            cursor = match.end(1)
    chunks.append(re.escape(original[cursor:]))
    match = re.match("".join(chunks) + r"(?=\n\n)", current or "")
    return match[0] if match else ""


def recover_groups(connection):
    """Link retained questions to the materials of their original paper during migration."""
    papers = connection.exec_driver_sql("""
        SELECT id, package FROM bio_source_papers AS p
         WHERE NOT EXISTS (SELECT 1 FROM bio_question_groups AS g WHERE g.paper_id = p.id)
    """)
    for paper_id, blob in papers:
        groups = manifest_groups(json.loads(zlib.decompress(blob)))
        if not groups:
            continue
        live = {pos: (qid, content) for pos, qid, content in connection.exec_driver_sql("""
            SELECT o.position, o.question_id, q.content
              FROM bio_question_origins AS o JOIN questions AS q ON q.id = o.question_id
             WHERE o.paper_id = ?
        """, (paper_id,))}
        for material_id, group in groups.items():
            positions = group["positions"]
            current = next((prefix for pos in positions if pos in live
                            if (prefix := material_prefix(group["markdown"], live[pos][1]))), "")
            result = connection.execute(BioQuestionGroup.__table__.insert().values(
                paper_id=paper_id, material_id=material_id, title=group["title"],
                content=current, expected_count=len(positions),
            ))
            group_id = result.inserted_primary_key[0]
            for group_position, pos in enumerate(positions, 1):
                if pos in live:
                    table = BioQuestionProfile.__table__
                    connection.execute(table.update().where(table.c.question_id == live[pos][0])
                                       .values(group_id=group_id, group_position=group_position))


def member_blocks(db, ids=None):
    """Ordered, compact index of live members; deleted or archived-only rows stay out of the cart."""
    from sqlalchemy import bindparam, text
    query = """SELECT p.group_id, p.question_id, o.score, q.question_type
                 FROM bio_question_profiles p JOIN questions q ON q.id=p.question_id
                 LEFT JOIN bio_question_origins o ON o.question_id=q.id
                WHERE p.group_id IS NOT NULL"""
    groups = {}
    params = [{}]
    if ids is not None:
        ids = list(ids)
        query += """ AND p.group_id IN (SELECT group_id FROM bio_question_profiles
                                         WHERE question_id IN :ids)"""
        params = [{"ids": ids[i:i + 500]} for i in range(0, len(ids), 500)]
    statement = text(query + " ORDER BY p.group_id,p.group_position,p.question_id")
    if ids is not None:
        statement = statement.bindparams(bindparam("ids", expanding=True))
    for chunk in params:
        for group, qid, score, kind in db.execute(statement, chunk):
            if score is None:
                score = 12 if kind in ("detailed_answer", "experimental") else 5
            groups.setdefault(group, {})[qid] = score
    return [list(members.items()) for members in groups.values() if len(members) > 1]


def complete_groups(db, rows):
    """Expand validated (payload, id) pairs at first appearance, preserving every explicit layout/score."""
    from .paper_layout import MAX_PAPER_QUESTIONS
    explicit = {qid: item for item, qid in rows}
    groups = {qid: group for group in member_blocks(db, explicit) for qid, _ in group}
    result, seen = [], set()
    for item, qid in rows:
        if qid in seen:
            continue
        if qid not in groups:
            result.append((item, qid))
        else:
            for member, score in groups[qid]:
                seen.add(member)
                result.append((explicit.get(member, {"id": member, "score": score}), member))
        if len(result) > MAX_PAPER_QUESTIONS:
            raise ValueError(f"整组加入后超过 {MAX_PAPER_QUESTIONS} 题，请减少选题。")
    return result


def hydrate_package(data, bank):
    """Overlay verified shared prefixes on an archived paper for reassessment.

    Keep the original package, revision, question IDs and asset names intact.
    Positions refer to the archive, even if its local question set was edited.
    """
    pid = (data.get("paper") or {}).get("id")
    rows = data.get("questions")
    if not pid or not rows:
        return data
    columns = {row[1] for row in bank.execute("PRAGMA table_info(bio_question_groups)")}
    if not {"paper_id","material_id","content","title","expected_count"} <= columns:
        return data
    overlays = bank.execute("""SELECT material_id,content,title,expected_count
        FROM bio_question_groups WHERE paper_id=? AND material_id GLOB 'bb43-*'""", (pid,))
    materials = {m["id"]: m for m in data.get("materials", [])}
    revised = list(rows)
    changed = False
    for mid, prefix, title, expected in overlays:
        marker = re.fullmatch(r"bb43-(?:shared|linked)-(\d{1,6})-(\d{1,6})", mid)
        if not marker or mid in materials or not prefix:
            continue
        start, end = map(int, marker.groups())
        if not 1 <= start < end <= len(rows) or end - start + 1 != expected:
            continue
        updates = []
        original = ""
        linked = mid.startswith("bb43-linked-")
        for item in revised[start-1:end]:
            shared = materials.get(item.get("material_id"), {}).get("markdown", "")
            text = "\n\n".join(filter(None, (shared, item.get("stem"))))
            # Archive and live copies use asset: and /static/uploads/ URLs.
            # Match every other character (including captions) and keep the
            # very same archive figure for every member of this new group.
            candidate = "\n".join(text.split("\n", prefix.count("\n")+1)[:-1])
            body = text[len(candidate):]
            if linked:
                # Some older papers share only a diagram, or refer back to
                # the first member. Keep each stem's distinct prose. The
                # regular layout pass deduplicates repeated image blocks.
                if not updates:
                    image = MARKDOWN_IMAGE.search(text)
                    original = image[0] if image and MARKDOWN_IMAGE.fullmatch(prefix) else candidate
                    if not original or material_prefix(original, prefix+"\n\n") != prefix:
                        break
                tail = text.removeprefix(original)
                stem = tail[2:] if tail.startswith("\n\n") and tail.strip() else text
                updates.append(dict(item, material_id=mid, stem=stem))
                continue
            if (not body.startswith("\n\n") or not body.strip()
                    or (updates and candidate != original)
                    or material_prefix(candidate, prefix+"\n\n") != prefix):
                break
            original = candidate
            updates.append(dict(item, material_id=mid, stem=body[2:]))
        if len(updates) == expected:
            materials[mid] = {"id": mid, "title": title, "markdown": original}
            revised[start-1:end] = updates
            changed = True
    if not changed:
        return data
    used = {r.get("material_id") for r in revised}
    return dict(data, questions=revised, materials=[m for k,m in materials.items() if k in used])
