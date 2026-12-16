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
