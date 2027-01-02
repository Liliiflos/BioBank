"""Offline BioBank catalogue updates. The caller authenticates the release first.

preview() only reads the live library. apply() runs in a fresh, stopped-server
process and repeats all comparisons under the ordinary restore locks.
"""

from __future__ import annotations

from contextlib import closing
import hashlib
import json
from pathlib import Path
import shutil
import sqlite3
import tempfile
from zipfile import ZipFile

from . import backup, data_location as loc, paths
from .db_migrations import LATEST_SCHEMA_VERSION, REQUIRED_TABLES


_LOCAL = ("papers", "paper_questions", "document_import_receipts", "library_import_receipts")


def _schema(db, *, live=False):
    version = db.execute("PRAGMA user_version").fetchone()[0]
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")
              if not r[0].startswith("sqlite_")}
    if live:
        tables -= {"_bb_dirty","_bb_preferences"}
    if version != LATEST_SCHEMA_VERSION or tables - {"campus_counter"} != REQUIRED_TABLES:
        raise RuntimeError(f"请使用与当前软件匹配的 BioBank 题库（数据库版本 {LATEST_SCHEMA_VERSION}）")
    return tables


def _clear_private(db):
    for table in reversed(_LOCAL):
        db.execute(f"DELETE FROM {table}")
    # Generated lazily on first paper save. Its high-water mark belongs to this user.
    db.execute("DROP TABLE IF EXISTS campus_counter")
    db.execute("UPDATE questions SET usage_count=0 WHERE usage_count IS NOT 0")


def create_release(output_dir: Path) -> Path:
    """Export from a disposable copy, excluding personal papers and import logs."""
    output_dir = Path(output_dir).resolve()
    if output_dir.is_relative_to(paths.DATA_ROOT):
        raise ValueError("请选择数据目录外的发布文件夹")
    output_dir.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output_dir, prefix=".release-") as tmp:
        copy = Path(tmp) / "BioBank.db"
        loc._snapshot(paths.DATABASE_FILE, copy)
        with closing(sqlite3.connect(copy)) as db:
            # Remove the local change log and preference mirror before publication.
            if loc.is_live(paths.DATA_ROOT):
                for row in db.execute("SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB '_bb_*'").fetchall():
                    db.execute('DROP TRIGGER "'+row[0].replace('"','""')+'"')
                db.execute("DROP TABLE IF EXISTS _bb_dirty")
                db.execute("DROP TABLE IF EXISTS _bb_preferences")
            _schema(db)
            db.execute("PRAGMA foreign_keys=ON")
            db.execute("PRAGMA secure_delete=ON")
            _clear_private(db)
            db.commit()
            # Rebuild all pages to remove deleted records from the distributed file.
            db.execute("VACUUM")
        return backup.create_full_backup(
            output_dir=output_dir, database_path=copy, metadata_path=paths.METADATA_FILE,
            uploads_dir=paths.UPLOADS_DIR, retention=None, fast=True,
        )


def _settings():
    if not paths.USER_SETTINGS_FILE.exists():
        return set(), set(), 0
    data = json.loads(paths.USER_SETTINGS_FILE.read_text(encoding="utf-8-sig"))

    def entries(key):
        raw = data.get(key, [])
        value = json.loads(raw) if isinstance(raw, str) else raw
        if not isinstance(value, list):
            raise ValueError("请核对试题篮和草稿的设置格式")
        return value

    cart = {int(q["id"]) for q in entries("mathbank_paper_cart")}
    drafts = entries("mathbank_local_drafts")
    editing = {int(q["saved_question_id"]) for q in drafts if q.get("saved_question_id")}
    return cart, editing, len(drafts)


def _score_sources(teach):
    # Include archived exams and the undo record, both of which can become active.
    ids = set()
    for key, previous in teach.execute("SELECT paperKey,previous FROM exam_results"):
        prior = json.loads(previous)["exam"].get("paperKey") if previous else ""
        for value in (key, prior):
            if value and value.startswith("source:"):
                ids.add(value[7:])
    return ids


def _source_index(db):
    return dict(db.execute("SELECT id,digest FROM bio_source_papers"))


def _score_questions(db, ids):
    return {qid for qid, paper in db.execute("SELECT question_id,paper_id FROM bio_question_origins")
            if paper in ids}


def _migration_rows(db, ids):
    rows = {}
    for start in range(0, len(ids), 400):
        chunk = ids[start:start + 400]
        sql = """SELECT q.id,q.question_type,q.content,q.answer_markdown,q.image_paths,q.tikz_code,
                    q.tikz_reference_image_path,q.content_tikz_assets,q.answer_tikz_assets,
                    o.paper_id,o.position,o.number,o.section,o.score,s.digest,
                    g.paper_id,g.material_id,g.title,g.content,g.expected_count,p.group_position
                 FROM questions q JOIN bio_question_origins o ON o.question_id=q.id
                 JOIN bio_source_papers s ON s.id=o.paper_id
                 JOIN bio_question_profiles p ON p.question_id=q.id
                 LEFT JOIN bio_question_groups g ON g.id=p.group_id
                 WHERE q.id IN (""" + ",".join("?" for _ in chunk) + ")"
        for row in db.execute(sql, chunk):
            rows[row[0]] = tuple(row)
    return rows


def _reviewed_blocks(old, new, protected):
    """Accept only exact, one-way transitions at the complete block level.

    A matching name alone is never an approval. The digest includes both
    versions of each member, its source revision, marks, text, image paths
    and old/new shared material. Image bytes are compared independently.
    """
    from .reviewed_groups import REVIEWED
    blocks = {}
    for gid, qid in new.execute("""
        SELECT g.id, p.question_id FROM bio_question_groups g
        JOIN bio_question_profiles p ON p.group_id=g.id
        WHERE g.material_id GLOB 'bb43-*' ORDER BY g.id,p.group_position,p.question_id"""):
        blocks.setdefault(gid, []).append(qid)
    blocks = [ids for ids in blocks.values() if protected.intersection(ids)]
    ids = [qid for block in blocks for qid in block]
    before, after = _migration_rows(old, ids), _migration_rows(new, ids)
    for block in blocks:
        if any(qid not in before or qid not in after or before[qid][:15] != after[qid][:15]
               for qid in block):
            continue
        pairs = [(before[qid], after[qid]) for qid in block]
        token = hashlib.sha256(repr(pairs).encode("utf-8")).hexdigest()
        if token in REVIEWED:
            yield set(block)


def _fingerprints(db, protected, files, *, local, regrouped=()):
    """Compare stable ids together with the actual task, shared materials and origin."""
    all_items, linked, images = {}, {}, {}
    topics = {}
    for qid, topic, role in db.execute(
            "SELECT question_id,topic_id,role FROM bio_question_topics ORDER BY question_id,position"):
        topics.setdefault(qid, []).append((topic, role))
    rows = db.execute("""
        SELECT q.id,q.question_type,q.content,q.answer_markdown,q.image_paths,q.tikz_code,
               q.tikz_reference_image_path,q.content_tikz_assets,q.answer_tikz_assets,
               o.paper_id,o.position,o.number,o.section,o.score,g.material_id,g.content,
               q.difficulty,q.source,q.tags,q.review,c.year,c.number
          FROM questions q LEFT JOIN bio_question_origins o ON o.question_id=q.id
          LEFT JOIN bio_question_profiles p ON p.question_id=q.id
          LEFT JOIN bio_question_groups g ON g.id=p.group_id
          LEFT JOIN bio_question_citations c ON c.question_id=q.id""")
    for row in rows:
        qid = row[0]
        all_items[qid] = hashlib.sha256(repr((row, topics.get(qid))).encode()).digest()
        if qid not in protected:
            continue
        # The full before/after transition already authenticated shared material
        # for this block. Compare original task bytes and every member's images.
        task = repr(row[:14] if qid in regrouped else row[:16])
        digest = hashlib.sha256(task.encode())
        # Equal paths can point at different image bytes in two releases.
        for ref in sorted(set(backup._UPLOAD_URL_PATTERN.findall(task))):
            member = "uploads/" + ref[len("/static/uploads/"):]
            if member not in files:
                continue
            if member not in images:
                image = paths.UPLOADS_DIR / member[len("uploads/"):]
                if local:
                    loc._check_path(paths.UPLOADS_DIR, image)
                images[member] = loc._digest(image) if local else files[member]["sha256"]
            digest.update(images[member].encode())
        linked[qid] = digest.digest()
    return all_items, linked


def _local_images(db, files, blockers, work):
    """Preserve images outside the old catalogue, including files used by drafts."""
    refs = backup._database_upload_references(db)
    names = loc.draft_images(paths.DATA_ROOT)
    for f in loc._walk(paths.UPLOADS_DIR, uploads=True):
        rel = f.relative_to(paths.UPLOADS_DIR).as_posix()
        if f.suffix.lower() in backup.SAFE_IMAGE_EXTENSIONS and "uploads/" + rel not in refs:
            names.add(rel)
    conflicts = 0
    for name in names:
        src = paths.UPLOADS_DIR / name
        loc._check_path(paths.UPLOADS_DIR, src)
        incoming = files.get("uploads/" + name)
        if not src.is_file() or (incoming and loc._digest(src) != incoming["sha256"]):
            conflicts += 1
        elif work and not incoming:
            target = work / "images" / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, target)
    if conflicts:
        blockers.append(f"请先核对 {conflicts} 张草稿或本机图片的文件内容及同名冲突")
    return len(names)


def _assess(archive: Path, tmp: Path, *, installing=False):
    manifest = backup.verify_full_backup(archive)
    if manifest.get("assets_complete") is False or manifest["database"].get("missing_uploads"):
        raise RuntimeError("请选择包含全部题图的完整题库更新包")
    member = backup.database_member(manifest["files"])
    with ZipFile(archive) as zip_file:
        backup._safe_extract(zip_file, tmp / "snapshot", manifest["files"], {member})
    blockers, warnings = [], []
    live=loc.is_live(paths.DATA_ROOT)
    bank, school = paths.DATABASE_FILE, paths.TEACHING_FILE
    if not installing:
        # Assess fingerprints and images on private snapshots. The running UI
        # can keep writing. Installation rechecks the actual locked library.
        loc._snapshot(bank, tmp/"current.db")
        loc._snapshot(school, tmp/"grades.db")
        bank, school = tmp/"current.db", tmp/"grades.db"
    with closing(loc._read(bank)) as old, \
            closing(loc._read(tmp / "snapshot" / member)) as new, \
            closing(loc._read(school)) as teach:
        for db in (old, new, teach):
            db.execute("BEGIN")
        old_tables = _schema(old,live=live)
        _schema(new)
        if loc.local_state(paths.PROJECT_ROOT).get("pending"):
            blockers.append("请先重启完成数据目录切换，再更新题库")
        cart, editing, drafts = _settings()
        before, after = _source_index(old), _source_index(new)
        scores = _score_sources(teach)
        old_ids = _score_questions(old, scores)
        new_ids = _score_questions(new, scores)
        changed_sources = sum(before.get(k) != after.get(k) for k in scores)
        if changed_sources or old_ids != new_ids:
            blockers.append("成绩关联的原卷版本或题目编号发生变化，请先核对关联试卷")
        saved = {q[0] for q in old.execute("SELECT question_id FROM paper_questions")}
        receipts = {q[0] for q in old.execute(
            "SELECT question_id FROM document_import_receipts WHERE question_id IS NOT NULL")}
        protected = saved | cart | editing | receipts | old_ids
        reviewed = list(_reviewed_blocks(old, new, protected))
        regrouped = set().union(*reviewed)
        checked = protected | regrouped
        current, a = _fingerprints(old, checked, manifest["files"], local=True, regrouped=regrouped)
        incoming, b = _fingerprints(new, checked, manifest["files"], local=False, regrouped=regrouped)
        if not incoming:
            blockers.append("请选择含有试题的完整题库更新包")
        conflict = {i for i in checked if a.get(i) != b.get(i)}
        for block in reviewed:
            if conflict.intersection(block):
                conflict.update(block)
        for label, ids in (("个人组卷", saved), ("试题篮", cart), ("编辑草稿", editing),
                           ("文档导入记录", receipts), ("考试成绩", old_ids)):
            hits = ids & conflict
            if hits:
                examples = "、".join(str(i) for i in sorted(hits)[:5])
                blockers.append(f"{label}关联的 {len(hits)} 题发生变更，请核对题目编号 {examples}")
        counts = loc._connection_counts(old, teach)
        counts.update(drafts=drafts, cart=len(cart), linked_sources=len(scores))
        counts["local_images"] = _local_images(old, manifest["files"], blockers, tmp if installing else None)
        changes = dict(added=len(incoming.keys() - current.keys()),
                       removed=len(current.keys() - incoming.keys()),
                       changed=sum(current[i] != incoming[i] for i in current.keys() & incoming.keys()))
        if changes["removed"] or changes["changed"]:
            warnings.append("完整替换会覆盖本机的题目编辑及独有试题，请按需先导出全部数据。")
        saved_count = new.execute("SELECT count(*) FROM papers").fetchone()[0]
        if saved_count:
            warnings.append("个人组卷以本机记录为准。")
        if live and installing:
            private=dict(member=member,files=manifest["files"])
        elif installing:
            # Small local-only tables plus creation dates used by scores._revision_index.
            private = {}
            for table in _LOCAL:
                source = {r[1] for r in old.execute(f"PRAGMA table_info({table})")}
                target = [r[1] for r in new.execute(f"PRAGMA table_info({table})")]
                if source != set(target):
                    raise RuntimeError("请核对本机与更新包的个人组卷和导入记录结构")
                names = ", ".join('"' + name.replace('"', '""') + '"' for name in target)
                private[table] = old.execute(f"SELECT {names} FROM {table}").fetchall()
            if "campus_counter" in old_tables:
                private["counter"] = old.execute("SELECT name,value FROM campus_counter").fetchall()
            private["dates"] = old.execute(
                "SELECT created_at,id FROM questions WHERE id IN (SELECT question_id FROM paper_questions)"
            ).fetchall()
        else:
            private = None
    report = dict(can_apply=not blockers, blockers=blockers, warnings=warnings,
                  current=counts, incoming=dict(questions=len(incoming), papers=len(after), saved=saved_count),
                  changes=changes, scope=["题目、原卷、考点与配图", "题库自定义元数据"],
                  preserved=["个人组卷、试题篮和草稿", "学生档案、考试成绩", "偏好设置、文档和本机图片"])
    return report, private


def preview(archive: Path) -> dict:
    """Read-only impact assessment, safe to call from the running server."""
    with tempfile.TemporaryDirectory(prefix="biobank-preview-") as tmp:
        return _assess(Path(archive), Path(tmp))[0]


def _merge_private(private, work):
    with closing(sqlite3.connect(paths.DATABASE_FILE)) as db:
        db.execute("PRAGMA foreign_keys=ON")
        _clear_private(db)
        for table in _LOCAL:
            rows = private[table]
            if rows:
                params = ",".join("?" for _ in rows[0])
                db.executemany(f"INSERT INTO {table} VALUES ({params})", rows)
        if "counter" in private:
            db.execute("CREATE TABLE campus_counter (name TEXT PRIMARY KEY, value INTEGER NOT NULL)")
            db.executemany("INSERT INTO campus_counter VALUES (?,?)", private["counter"])
        db.executemany("UPDATE questions SET created_at=? WHERE id=?", private["dates"])
        db.execute("""UPDATE questions SET usage_count=(
            SELECT count(*) FROM paper_questions pq WHERE pq.question_id=questions.id)
            WHERE id IN (SELECT question_id FROM paper_questions)""")
        if db.execute("PRAGMA foreign_key_check").fetchone():
            raise RuntimeError("个人组卷与题库的关联校验出现冲突，已启动回滚")
        db.commit()
    if (work / "images").is_dir():
        shutil.copytree(work / "images", paths.UPLOADS_DIR, dirs_exist_ok=True)


def _merge_catalog(db,sync,source):
    """Only catalogue rows enter the existing sync log, with stable links to local work."""
    db.execute("ATTACH DATABASE ? AS incoming",(str(source),))
    for name in sorted(REQUIRED_TABLES-set(_LOCAL)):
        tab=sync.tables[name]
        fields=tab.fields
        cols=",".join(f'"{k}"' for k in fields)
        if {r[1] for r in db.execute(f'PRAGMA incoming.table_info("{name}")')}!=set(fields):
            raise RuntimeError("请核对题库字段 "+name)
        match=" AND ".join(f'd."{k}"=s."{k}"' for k in tab.pk)
        full=f'incoming."{name}"'
        # First release old unique values. A matching primary key keeps its
        # local creation date and usage count when a paper references it.
        if name=="questions":
            db.execute(f'DELETE FROM {tab.full} AS d WHERE NOT EXISTS (SELECT 1 FROM {full} s WHERE {match})')
            edit=[k for k in fields if k not in tab.pk+["usage_count","created_at"]]
            sets=",".join(f'"{k}"=excluded."{k}"' for k in edit)
            changed=" OR ".join(f'"{name}"."{k}" IS NOT excluded."{k}"' for k in edit)
            db.execute(f'INSERT INTO {tab.full}({cols}) SELECT {cols} FROM {full} WHERE 1 '
                       f'ON CONFLICT(id) DO UPDATE SET {sets} WHERE {changed}')
        else:
            same=" AND ".join([match]+[f'd."{k}" IS s."{k}"' for k in fields if k not in tab.pk])
            db.execute(f'DELETE FROM {tab.full} AS d WHERE NOT EXISTS (SELECT 1 FROM {full} s WHERE {same})')
            db.execute(f'INSERT INTO {tab.full}({cols}) SELECT {cols} FROM {full} s WHERE NOT EXISTS '
                       f'(SELECT 1 FROM {tab.full} d WHERE {match})')
    if db.execute("PRAGMA main.foreign_key_check").fetchone():
        raise RuntimeError("原卷和本机记录关联异常，已回滚更新")


def _live_install(archive,version,work):
    from . import live_sync
    from .github_updates import numeric
    root=paths.DATA_ROOT
    pointer=loc.local_state(paths.PROJECT_ROOT)
    if pointer.get("pending") or loc.active_path(paths.PROJECT_ROOT)!=root:
        raise RuntimeError("请先完成数据目录切换")
    mark=loc._check_clean(root,pointer["identity"])
    sync=live_sync.LiveSync(root,mark)
    sync.tick()
    if sync.pending or sync.count:
        raise RuntimeError("请先同步完整并处理冲突")
    installed=loc.catalog_version(root)
    if installed and numeric("data",installed)>=numeric("data",version):
        raise RuntimeError("当前目录已同步至 "+installed)
    report,assets=_assess(archive,work,installing=True)
    if not report["can_apply"]:
        raise RuntimeError("。".join(report["blockers"]))
    files=assets["files"]
    staging=work/"assets"
    needed=set()
    meta="metadata/custom_metadata.json"
    if meta in files:
        needed.add(meta)
    for member,info in files.items():
        if not member.startswith("uploads/"):
            continue
        path=paths.UPLOADS_DIR/member[8:]
        loc._check_path(root,path)
        if not path.exists():
            needed.add(member)
        elif loc._digest(path)!=info["sha256"]:
            raise RuntimeError("题图同名且内容有变化，请核对文件 "+path.name)
    if needed:
        with ZipFile(archive) as z:
            backup._safe_extract(z,staging,files,needed)
    old=paths.METADATA_FILE.read_bytes() if paths.METADATA_FILE.exists() else None
    wrote=False
    try:
        with sync.transaction() as db:
            _merge_catalog(db,sync,work/"snapshot"/assets["member"])
            sync._collect(db,release=version)
            if loc._marker(root)!=mark:
                raise RuntimeError("数据目录已切换，请重新检查更新")
            for member in sorted(needed-{meta}):
                target=paths.UPLOADS_DIR/member[8:]
                loc._check_path(root,target)
                target.parent.mkdir(parents=True,exist_ok=True)
                # Exclusive creation preserves a file delivered concurrently.
                try:
                    with target.open("xb") as output:
                        try:
                            with (staging/member).open("rb") as source:
                                shutil.copyfileobj(source,output)
                        except BaseException:
                            output.close()
                            target.unlink(missing_ok=True)
                            raise
                except FileExistsError:
                    if loc._digest(target)!=files[member]["sha256"]:
                        raise RuntimeError("题图发生变化，请重新核对")
            if meta in needed:
                raw=(staging/meta).read_bytes()
                if old!=raw:
                    loc.blocks.atomic(paths.METADATA_FILE,raw)
                    wrote=True
    except Exception:
        if wrote:
            if old is None:
                paths.METADATA_FILE.unlink(missing_ok=True)
            else:
                loc.blocks.atomic(paths.METADATA_FILE,old)
        raise
    # Outbox delivery also resumes at server startup after a provider delay.
    try:
        sync._drain()
    except OSError:
        pass
    return report


def apply(archive: Path, *, version="") -> dict:
    """Apply one verified snapshot before server startup, with restore's rollback."""
    if loc.is_live(paths.DATA_ROOT):
        with loc._machine_lock(paths.PROJECT_ROOT), loc._machine_lock(paths.DATA_ROOT), \
                backup.acquire_runtime_lock(), tempfile.TemporaryDirectory(prefix="BioBank-catalog-") as tmp:
            return _live_install(archive,version,Path(tmp))
    with backup._restore_profile() as guard, backup.acquire_runtime_lock(), \
            tempfile.TemporaryDirectory(prefix="biobank-update-") as tmp:
        work = Path(tmp)
        package = work / "release.zip"
        shutil.copyfile(archive, package)
        report, private = _assess(package, work, installing=True)
        if not report["can_apply"]:
            raise RuntimeError("。".join(report["blockers"]))

        def on_commit(*, publish=False):
            if guard:
                guard()
            if publish:
                # The ordinary restore still holds the originals for rollback here.
                _merge_private(private, work)
                if guard:
                    guard(publish=True, data_version=version)

        backup._restore_full_backup_unlocked(package, check_writer=on_commit, temporary_update=True,
                                             safety_backup_dir=work/"apply",content_sources_dir=work/"sources")
        return report
