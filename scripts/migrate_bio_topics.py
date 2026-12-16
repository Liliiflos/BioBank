"""Apply reviewed paper classifications to the matching local question records."""

import argparse
import hashlib
import json
from pathlib import Path
import sqlite3
import zlib

from mathbank.bio_paper import MAX_PACKAGE_BYTES, read_paper_package
from mathbank.bio_taxonomy import normalize_bio_topics


def archive_bytes(data):
    return json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")


def paper_content(data):
    return {
        **{key: value for key, value in data.items() if key not in {"taxonomy_version", "questions"}},
        "questions": [{key: value for key, value in item.items() if key != "topics"}
                      for item in data["questions"]],
    }


def read_packages(paths):
    reviewed = {}
    for path in paths:
        with path.open("rb") as source:
            raw = source.read(MAX_PACKAGE_BYTES + 1)
        if len(raw) > MAX_PACKAGE_BYTES:
            raise ValueError(f"{path.name} 超过试卷包大小上限。")
        package = read_paper_package(raw)
        paper_id = package.paper["id"]
        if paper_id in reviewed:
            raise ValueError(f"每次升级中试卷 {paper_id} 应出现一次。")
        reviewed[paper_id] = package.data
    return reviewed


def prepare_migration(db, reviewed):
    archives, question_topics = [], {}
    for paper_id, new in reviewed.items():
        stored = db.execute("SELECT digest, package FROM bio_source_papers WHERE id = ?", (paper_id,)).fetchone()
        if stored is None:
            raise ValueError(f"请为试卷 {paper_id} 提供对应的本地原卷档案。")
        digest, blob = stored
        original = zlib.decompress(blob)
        old = json.loads(original)
        if hashlib.sha256(original).hexdigest() != digest or paper_content(old) != paper_content(new):
            raise ValueError(f"试卷 {paper_id} 的题文、附件及原卷结构需与本地档案一致。")
        origins = db.execute(
            "SELECT position, number, section, question_id FROM bio_question_origins WHERE paper_id = ? ORDER BY position",
            (paper_id,),
        ).fetchall()
        questions = new["questions"]
        if len(origins) != len(questions):
            raise ValueError(f"试卷 {paper_id} 的题量需与本地原卷一致。")
        for position, (origin, before, after) in enumerate(zip(origins, old["questions"], questions), start=1):
            stored_position, number, section, question_id = origin
            if (stored_position, number, section) != (position, after["number"], after.get("section", "")):
                raise ValueError(f"试卷 {paper_id} 的原题号和分节需与本地档案一致。")
            old_topics = {(item["id"], item["role"]) for item in before.get("topics", [])}
            current = set(db.execute(
                "SELECT topic_id, role FROM bio_question_topics WHERE question_id = ?", (question_id,),
            ))
            if current != old_topics:
                raise ValueError(f"试卷 {paper_id} 第 {number} 题已有独立修订，请先核对当前标注。")
            question_topics[question_id] = normalize_bio_topics(after["topics"])
        raw = archive_bytes(new)
        archives.append((hashlib.sha256(raw).hexdigest(), zlib.compress(raw), paper_id))
    return archives, question_topics


def migrate(database, reviewed, backup=None):
    connection_url = database.resolve().as_uri() + "?mode=" + ("rw" if backup else "ro")
    with sqlite3.connect(connection_url, uri=True) as db:
        db.execute("PRAGMA foreign_keys = ON")
        db.execute("BEGIN IMMEDIATE" if backup else "BEGIN")
        archives, question_topics = prepare_migration(db, reviewed)
        if backup:
            if backup.exists() or not backup.parent.is_dir():
                raise ValueError("请为数据库快照选择现有目录下的一个新文件名。")
            # The immediate transaction excludes edits while the read connection
            # takes a snapshot of the database before this transaction.
            with sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True) as source:
                with sqlite3.connect(backup) as destination:
                    source.backup(destination)
                    if destination.execute("PRAGMA quick_check").fetchone() != ("ok",):
                        raise ValueError("升级快照完整性校验需通过。")
            db.executemany("DELETE FROM bio_question_topics WHERE question_id = ?",
                           ((question_id,) for question_id in question_topics))
            db.executemany(
                "INSERT INTO bio_question_topics (question_id, topic_id, role, position) VALUES (?, ?, ?, ?)",
                ((question_id, label["topic_id"], label["role"], label["position"])
                 for question_id, labels in question_topics.items() for label in labels),
            )
            db.executemany("UPDATE bio_source_papers SET digest = ?, package = ? WHERE id = ?", archives)
            if db.execute("PRAGMA foreign_key_check").fetchone():
                raise ValueError("升级后的数据库外键校验需通过。")
    return len(question_topics), sum(map(len, question_topics.values()))


def main():
    parser = argparse.ArgumentParser(description="用复核后的 BioBank 试卷包更新题库标注与原卷档案")
    parser.add_argument("database", type=Path)
    parser.add_argument("packages", nargs="+", type=Path)
    parser.add_argument("--backup", type=Path, help="提供新快照路径后写入，默认仅校验")
    args = parser.parse_args()
    try:
        reviewed = read_packages(args.packages)
        question_count, topic_count = migrate(args.database, reviewed, args.backup)
    except (OSError, ValueError, sqlite3.Error, zlib.error) as exc:
        parser.exit(1, f"{exc}\n")
    result = "已更新" if args.backup else "校验通过"
    print(f"{result} · {len(reviewed)} 卷 · {question_count} 题 · {topic_count} 条知识点标注")


if __name__ == "__main__":
    main()
