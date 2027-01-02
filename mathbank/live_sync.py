"""Offline-capable replication over an existing file sync directory.

The two published block indexes form a read-only baseline. Each local SQLite
image keeps a transactionally maintained change log. Only complete, immutable
batches travel through the user's file provider. No remote SQL is executed.
"""
from __future__ import annotations

from contextlib import closing, contextmanager
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import sqlite3
import threading
import time
import uuid
import zlib

from . import blocks, data_location as loc

FOLDER = "changes"
VERSION = 1
LIMIT = 256 * 1024 * 1024
# An indivisible original can contain a 266 MB package, represented as
# two hex characters/byte in protocol v1. Keep normal packets at their old cap.
ORIGINAL_LIMIT = 544 * 1024 * 1024
PART_TARGET = 24 * 1024 * 1024
NAME = re.compile(r"([a-f0-9]{32})-(\d{12})-([a-f0-9]{64})\.bbx")
# Database names and columns always come from a trusted local schema.
BANK = set("""knowledge_points knowledge_point_curriculums library_import_receipts bio_source_papers questions papers
 document_import_receipts bio_question_origins bio_question_topics
 question_knowledge_points question_source_labels question_references
 question_fingerprints question_sub_knowledge question_curriculums
 paper_questions bio_question_groups bio_question_profiles bio_duplicate_pairs
 bio_question_citations _bb_preferences""".split())
TEACHING = set("students exam_results exam_marks result_receipts teaching_generation review_batches".split())
LABELS = dict(students="学生档案", exam_results="考试", exam_marks="学生成绩", questions="试题",
              bio_source_papers="原卷", papers="试卷", review_batches="复测", _bb_preferences="偏好设置",
              paper_questions="试卷题序", bio_question_topics="知识点", bio_question_profiles="试题属性",
              bio_question_citations="试题来源", question_fingerprints="试题索引")
_active = None
_id_lock = threading.Lock()
_last_id = 0


def new_id():
    """Monotonic within this writer. Fits exactly in browser Number values."""
    global _last_id
    with _id_lock:
        # A per-process random lane keeps inserts from simultaneous writers apart.
        tick = (time.time_ns() // 1_000_000 - 1735689600000) * 32768 + _lane
        _last_id = max(_last_id + 32768, tick)
        if not 0 < _last_id < 2**53:
            # Also support machines whose local clock is outside our epoch window.
            _last_id = secrets.randbelow(2**52) + 2**52
        return _last_id


_lane = secrets.randbelow(32768)


def enabled():
    return _active is not None


def _json(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def _check(test, message="同步文件校验失败，请核对同步目录"):
    if not test:
        raise loc.LocationError(message)


def _path(root, mark):
    epoch = mark.get("replica", "")
    _check(isinstance(epoch, str) and re.fullmatch("[0-9a-f]{32}", epoch))
    path = root / FOLDER / epoch
    loc._check_path(root, path)
    return path


def cache(root, mark):
    return blocks.cache(root, mark["identity"])


def installed_version(root,mark):
    baseline=mark.get("dataVersion","")
    _path(root,mark)
    file=cache(root,mark)/("sync-"+mark["replica"]+".db")
    if file.is_file():
        with closing(loc._read(file)) as db:
            if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='catalog'").fetchone():
                row=db.execute("SELECT version FROM catalog WHERE id=1").fetchone()
                if row:
                    return row[0]
    return baseline


def local_settings(root, mark):
    _path(root,mark)
    return cache(root, mark)/("preferences-"+mark["replica"]+".json")


def validate(root, mark):
    """Validate only the frozen indexes. Live images may arrive independently."""
    _path(root, mark)
    for store in blocks.STORES:
        key = store + "/" + blocks.INDEX
        _check(mark["files"].get(key) == loc._digest(root/key), "正在等待同步目录的初始索引")
    if loc.SETTINGS in mark["files"]:
        _check(mark["files"][loc.SETTINGS] == loc._digest(root/loc.SETTINGS), "正在等待初始设置文件")


def prepare(root, mark):
    validate(root, mark)
    home = cache(root, mark)
    tag = home / "live.json"
    if tag.is_file() and loc._json(tag).get("replica") == mark["replica"]:
        for store in blocks.STORES:
            path = blocks.dbfile(root, mark["identity"], store)
            _check(path.is_file() and path.stat().st_size > 0, "本机协作缓存待恢复，请核对本机磁盘")
        return
    blocks.materialize(root, mark["identity"])


def snapshot(root, folder):
    """Make a normal, independently editable package from current live rows."""
    mark = loc._marker(root)
    for key, store in ((loc.BANK, "questions"), (loc.TEACHING, "teaching")):
        file = folder/(store+".db")
        loc._snapshot(loc.database(root, key), file)
        with closing(sqlite3.connect(file)) as db:
            for row in db.execute("SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB '_bb_*'").fetchall():
                db.execute('DROP TRIGGER "'+row[0].replace('"','""')+'"')
            for name in ("_bb_dirty","_bb_preferences","_bb_epoch"):
                db.execute("DROP TABLE IF EXISTS "+name)
            db.commit()
        blocks.write(folder, store, file)
        file.unlink()
    return mark


def _encode(value):
    return {"hex":value.hex().upper()} if isinstance(value, bytes) else value


def _decode(value):
    if isinstance(value, dict) and set(value)=={"hex"}:
        return bytes.fromhex(value["hex"])
    _check(value is None or type(value) in (int,float,str))
    return value


def _encoded(column):
    x = 'OLD."'+column+'"'
    return f"CASE WHEN typeof({x})='blob' THEN json_object('hex',hex({x})) ELSE {x} END"


@dataclass
class Table:
    schema: str
    name: str
    fields: list
    pk: list

    @property
    def full(self):
        return self.schema+'."'+self.name+'"'

    def install(self, db):
        # Capture the first before-image once, including across a delete/reinsert.
        # Table, keys and before image roll back together with the user's write.
        for op, alias in (("INSERT","NEW"),("DELETE","OLD"),("UPDATE","OLD")):
            key = 'json_array('+','.join(alias+'."'+f+'"' for f in self.pk)+')'
            old = "NULL" if op=="INSERT" else 'json_array('+','.join(map(_encoded,self.fields))+')'
            when = ""
            if op=="UPDATE":
                when = ' WHEN ' + ' OR '.join(f'OLD."{f}" IS NOT NEW."{f}"' for f in self.fields)
            db.execute(f"""CREATE TRIGGER IF NOT EXISTS {self.schema}._bb_{self.name}_{op}
                AFTER {op} ON "{self.name}"{when} BEGIN
                INSERT INTO _bb_dirty (t,k,original)
                SELECT '{self.name}',{key},{old}
                WHERE NOT EXISTS(SELECT 1 FROM _bb_dirty WHERE t='{self.name}' AND k={key});
                END""")

    def where(self):
        return ' AND '.join('"'+f+'"=?' for f in self.pk)

    def read(self, db, key):
        row = db.execute("SELECT * FROM "+self.full+" WHERE "+self.where(),key).fetchone()
        return None if row is None else dict(zip(self.fields, map(_encode,row)))

    def put(self, db, key, row):
        if row is None:
            db.execute("DELETE FROM "+self.full+" WHERE "+self.where(),key)
        else:
            cols = ','.join('"'+f+'"' for f in self.fields)
            sets = ','.join(f'"{f}"=excluded."{f}"' for f in self.fields if f not in self.pk)
            target = ','.join('"'+f+'"' for f in self.pk)
            update = 'UPDATE SET '+sets if sets else 'NOTHING'
            db.execute(f'INSERT INTO {self.full}({cols}) VALUES({",".join("?" for _ in self.fields)}) '
                       f'ON CONFLICT({target}) DO '+update, [_decode(row[f]) for f in self.fields])

    def check(self, key, item):
        _check(isinstance(key,list) and len(key)==len(self.pk) and all(type(v) in (int,str) for v in key))
        if item is None:
            return
        _check(isinstance(item,dict) and set(item)==set(self.fields) and [item[f] for f in self.pk]==key)
        for value in item.values():
            _decode(value)
        if self.name=="_bb_preferences":
            from .preferences import validate as check_setting
            check_setting(key[0],item["value"])


def _merge(name, base, here, there):
    """Three-way merge only disjoint edits. A deletion conflicts with an edit."""
    if here==there or there==base:
        return here, []
    if here==base:
        return there, []
    if not all((base,here,there)):
        return here, ["记录"]
    # A retest score belongs to a specific sheet. Concurrent grading and
    # sheet removal must resolve together, even when they touch separate columns.
    if name == "review_batches" and here["papers"] != there["papers"] and here["results"] != there["results"]:
        return here, ["记录"]
    merged, overlap = dict(here), []
    for f,v in there.items():
        if v==base[f] or v==here[f]:
            continue
        if here[f]==base[f]:
            merged[f]=v
        elif f in ("version","updated_at","current") and name in (
                "students","exam_results","review_batches","question_fingerprints","teaching_generation"):
            merged[f]=max(here[f],v)
        elif name=="exam_results" and f=="previous":
            merged[f]=None
        elif name=="questions" and f=="usage_count":
            merged[f]=max(v,here[f])
        else:
            overlap.append(f)
    if name in ("students","exam_results","review_batches") and not overlap:
        merged["version"]=max(here["version"],there["version"])+1
    return merged, overlap


def _packet_size(obj, size):
    if size <= LIMIT:
        return
    rows = obj.get("rows") if isinstance(obj, dict) else None
    _check(size <= ORIGINAL_LIMIT and isinstance(rows, list) and len(rows) == 1
           and isinstance(rows[0], list) and len(rows[0]) == 4 and rows[0][0] == "bio_source_papers",
           "同步文件超过容量，请按试卷分批导入")


def _compress(obj):
    raw = _json(obj).encode()
    _packet_size(obj, len(raw))
    return zlib.compress(raw,3)


def _unpack(data):
    d = zlib.decompressobj()
    raw = d.decompress(data, ORIGINAL_LIMIT + 1)
    _check(d.eof and not d.unused_data and len(raw) <= ORIGINAL_LIMIT)
    packet = json.loads(raw)
    _packet_size(packet, len(raw))
    return packet


class LiveSync:
    def __init__(self, root, mark):
        from . import roster, scores, study_backup, preferences
        self.root, self.mark = root, mark
        self.folder = _path(root, mark)
        self.folder.mkdir(parents=True,exist_ok=True)
        self.epoch = mark["replica"]
        self.bank, self.school = (blocks.dbfile(root,mark["identity"],k) for k in ("questions","teaching"))
        self.state = cache(root,mark)/("sync-"+self.epoch+".db")
        self.settings = local_settings(root,mark)
        self.tables = {}
        self.remote = self.pending = self.count = self.last = 0
        self.conflicts = []
        with closing(sqlite3.connect(self.school)) as db:
            for mod in (roster,scores,study_backup):
                mod.ensure_schema(db)
            db.commit()
        with self.transaction() as db:
            db.execute("CREATE TABLE IF NOT EXISTS state.meta(actor TEXT PRIMARY KEY)")
            db.execute("CREATE TABLE IF NOT EXISTS state.catalog(id INTEGER PRIMARY KEY, version TEXT)")
            db.execute("CREATE TABLE IF NOT EXISTS state.seen(actor TEXT PRIMARY KEY, n INTEGER NOT NULL)")
            db.execute("CREATE TABLE IF NOT EXISTS state.outbox(name TEXT PRIMARY KEY, data BLOB NOT NULL)")
            db.execute("""CREATE TABLE IF NOT EXISTS state.issues(
                        id TEXT PRIMARY KEY,t TEXT,k TEXT,cols TEXT,mine TEXT,theirs TEXT)""")
            if "origin" not in [r[1] for r in db.execute("PRAGMA state.table_info(issues)")]:
                db.execute("ALTER TABLE state.issues ADD COLUMN origin TEXT")
                db.execute("ALTER TABLE state.issues ADD COLUMN seq INTEGER")
            row = db.execute("SELECT actor FROM state.meta").fetchone()
            self.actor = row[0] if row else uuid.uuid4().hex
            if not row:
                db.execute("INSERT INTO state.meta VALUES(?)",(self.actor,))
                db.execute("CREATE TABLE IF NOT EXISTS _bb_preferences(key TEXT PRIMARY KEY,value TEXT NOT NULL)")
                initial = preferences.read(root/loc.SETTINGS)
                db.executemany("INSERT INTO _bb_preferences VALUES(?,?)",initial.items())
            for schema, names in (("main", BANK), ("teaching", TEACHING)):
                db.execute(f"CREATE TABLE IF NOT EXISTS {schema}._bb_dirty(t TEXT,k TEXT,original TEXT,PRIMARY KEY(t,k))")
                for name in sorted(names):
                    info=db.execute(f'PRAGMA {schema}.table_info("{name}")').fetchall()
                    if info:
                        pk = [r[1] for r in sorted(info,key=lambda r:r[5]) if r[5]]
                        _check(pk, "请检查本机表结构 "+name)
                        tab=Table(schema,name,[r[1] for r in info],pk)
                        tab.install(db)
                        self.tables[name]=tab
        loc._replace(cache(root,mark)/"live.json", {"replica":self.epoch})
        self._mirror()

    @contextmanager
    def transaction(self, write=True, *, timeout=12):
        with closing(sqlite3.connect(self.bank,timeout=timeout,isolation_level=None)) as db:
            db.execute("ATTACH DATABASE ? AS teaching",(str(self.school),))
            db.execute("ATTACH DATABASE ? AS state",(str(self.state),))
            db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            try:
                yield db
                db.commit()
            except BaseException:
                db.rollback()
                raise

    def _mirror(self):
        with self.transaction(False) as db:
            values=dict(db.execute("SELECT key,value FROM _bb_preferences"))
        loc._replace(self.settings,values)

    def _short_write(self, operation):
        # In rollback-journal mode a waiting COMMIT blocks incoming readers.
        # Roll back the entire attempt to release PENDING before backing off.
        # The callback must perform repeatable SQL only, with no external effects.
        deadline = time.monotonic() + 12
        delay = .04
        while True:
            try:
                with self.transaction(timeout=.085) as db:
                    result = operation(db)
                return result
            except sqlite3.OperationalError as exc:
                code = getattr(exc, "sqlite_errorcode", None)
                busy = (code & 255 in (5,6) if code is not None else
                        str(exc) in ("database is locked","database table is locked"))
                if not busy:
                    raise
                if time.monotonic() >= deadline:
                    raise OSError("数据库正在处理其他操作，请稍后重试") from exc
                time.sleep(delay)
                delay = min(.24,delay*1.6)

    def settings_update(self, changes):
        def apply(db):
            tab = self.tables["_bb_preferences"]
            for k,v in changes.items():
                value = None if v is None else dict(key=k,value=v)
                if tab.read(db,[k]) != value:
                    tab.put(db,[k],value)
        self._short_write(apply)
        self._mirror()

    def _drain(self):
        # Keep at most one compressed part in RAM during large catalogue updates.
        while True:
            with self.transaction(False) as db:
                part=db.execute("SELECT name,data FROM state.outbox ORDER BY name LIMIT 1").fetchone()
            if part is None:
                break
            name,data=part
            file=self.folder/name
            _check(NAME.fullmatch(name))
            loc._check_path(self.root,file)
            if file.exists():
                _check(file.read_bytes()==data)
            else:
                blocks.atomic(file,data)
            with self.transaction() as db:
                db.execute("DELETE FROM state.outbox WHERE name=?",(name,))

    @staticmethod
    def _seen(db):
        return dict(db.execute("SELECT actor,n FROM state.seen"))

    @staticmethod
    def _ack(db,actor,n):
        db.execute("INSERT OR REPLACE INTO state.seen VALUES(?,?)",(actor,n))

    def _queue(self, db, rows, decision=False, *, group=None, more=False, release=""):
        if not rows and not release:
            return
        deps=self._seen(db)
        n=deps.get(self.actor,0)+1
        data=_compress(dict(version=VERSION,library=self.epoch,actor=self.actor,n=n,
                            deps=deps,rows=rows,decision=decision,group=group,more=more,release=release))
        name=f"{self.actor}-{n:012d}-{blocks.sha(data)}.bbx"
        db.execute("INSERT INTO state.outbox VALUES(?,?)",(name,data))
        self._ack(db,self.actor,n)

    @staticmethod
    def _version(db,version):
        if version:
            from .github_updates import numeric
            current=db.execute("SELECT version FROM state.catalog WHERE id=1").fetchone()
            if not current or numeric("data",version)>numeric("data",current[0]):
                numeric("data",version)
                db.execute("INSERT OR REPLACE INTO state.catalog VALUES(1,?)",(version,))

    def _collect(self, db, *, release=""):
        rows=[]
        size=total=0
        group=None
        for schema in ("main","teaching"):
            for name,k,original in db.execute("SELECT t,k,original FROM "+schema+"._bb_dirty"):
                tab=self.tables[name]
                key=json.loads(k)
                # A browser download task can only be resumed on its originating
                # server. Its temporary job ID has no meaning on a second PC.
                if name=="_bb_preferences" and key==["mathbank.libraryTransferTask.v1"]:
                    continue
                base=None if original is None else dict(zip(tab.fields,json.loads(original)))
                end=tab.read(db,key)
                if end!=base:
                    item=[name,key,base,end]
                    cost=len(_json(item).encode("utf8"))
                    if rows and size+cost>PART_TARGET:
                        group=group or uuid.uuid4().hex
                        self._queue(db,rows,group=group,more=True)
                        rows=[]
                        size=0
                    rows.append(item)
                    size+=cost
                    total+=1
            db.execute("DELETE FROM "+schema+"._bb_dirty")
        self._queue(db,rows,group=group,release=release)
        self._version(db,release)
        return total

    def _incoming(self, known):
        waiting=[]
        _path(self.root,self.mark)
        for file in self.folder.glob("*.bbx"):
            match=NAME.fullmatch(file.name)
            if not match:
                continue
            actor,n,digest=match.groups()
            n=int(n)
            if n<=known.get(actor,0):
                continue
            loc._check_path(self.root,file)
            _check(file.stat().st_size<=ORIGINAL_LIMIT+1024*1024)
            data=file.read_bytes()
            _check(blocks.sha(data)==digest,"正在等待完整的同步文件 "+file.name[:12])
            packet=_unpack(data)
            _check(packet["version"]==VERSION and packet["library"]==self.epoch
                   and packet["actor"]==actor and packet["n"]==n and actor!=self.actor)
            deps=packet["deps"]
            _check(isinstance(deps,dict) and all(re.fullmatch("[a-f0-9]{32}",k)
                   and type(v) is int and v>=0 for k,v in deps.items()) and deps.get(actor,0)==n-1)
            packet.pop("rows")
            packet["file"]=file
            packet["digest"]=digest
            waiting.append(packet)
        waiting.sort(key=lambda p:(sum(p["deps"].values()),p["actor"]))
        return waiting

    @staticmethod
    def _check_rows(db, touched):
        for tab in touched:
            bad=db.execute(f'PRAGMA {tab.schema}.foreign_key_check("{tab.name}")').fetchone()
            _check(not bad,"关联数据正在同步，请核对关联记录")

    def _packet_rows(self, part):
        loc._check_path(self.root,part["file"])
        data=part["file"].read_bytes()
        _check(blocks.sha(data)==part["digest"])
        return _unpack(data)["rows"]

    def _apply(self, db, packet):
        prefs=False
        touched=set()
        recount=set()
        for name,key,base,there in packet["rows"]:
            _check(name in self.tables)
            tab=self.tables[name]
            tab.check(key,base)
            tab.check(key,there)
            if name=="_bb_preferences" and key==["mathbank.libraryTransferTask.v1"]:
                continue
            here=tab.read(db,key)
            merged,cols=_merge(name,base,here,there)
            k=_json(key)
            if cols:
                other=None if there is None else (dict(merged,**{f:there[f] for f in cols})
                         if merged is not None and "记录" not in cols else there)
                db.execute("INSERT INTO state.issues VALUES(?,?,?,?,?,?,?,?)",
                           (uuid.uuid4().hex,name,k,_json(cols),_json(merged),_json(other),
                            packet["actor"],packet["n"]))
            elif packet.get("decision"):
                # Keep cases from independent writers not yet known to the resolver.
                for ident,origin,seq in db.execute("SELECT id,origin,seq FROM state.issues WHERE t=? AND k=?",
                                                   (name,k)).fetchall():
                    if origin is None or packet["deps"].get(origin,0)>=seq:
                        db.execute("DELETE FROM state.issues WHERE id=?",(ident,))
            if name=="paper_questions":
                for entry in (here,merged):
                    if entry:
                        recount.add(entry["question_id"])
            if here!=merged:
                tab.put(db,key,merged)
                prefs |= name=="_bb_preferences"
                touched.add(name)
                if merged is None:
                    # Also check children referencing a removed parent.
                    for t in self.tables.values():
                        if t.schema==tab.schema and any(r[2]==name for r in db.execute(
                                f'PRAGMA {t.schema}.foreign_key_list("{t.name}")')):
                            touched.add(t.name)
        if recount and "usage_count" in self.tables["questions"].fields:
            db.executemany("""UPDATE questions SET usage_count=(
                       SELECT count(*) FROM paper_questions WHERE question_id=questions.id)
                       WHERE id=?""", [(k,) for k in recount])
        self._check_rows(db,[self.tables[n] for n in touched])
        for schema in ("main","teaching"):
            db.execute("DELETE FROM "+schema+"._bb_dirty")
        self._version(db,packet.get("release"))
        self._ack(db,packet["actor"],packet["n"])
        return prefs

    def _status(self):
        labels={"name":"姓名","remarks":"备注","grade":"年级","competitionClass":"竞赛班",
                "administrativeClass":"行政班","studentNo":"学号","phone":"电话",
                "idCard":"证件号","address":"地址","marks":"小题分","raw":"总分","scan":"涂卡",
                "content":"题干","answer":"答案","title":"标题","value":"设置值",
                "theme-color":"主题色","dark-mode":"夜间模式","mathbank_paper_cart":"试题篮",
                "mathbank_paper_meta":"试卷设置","mathbank_local_drafts":"草稿"}
        def describe(t,k,m):
            row=json.loads(m) or {}
            if t=="students":
                return row.get("studentNo") or row.get("name") or ""
            if t=="_bb_preferences":
                key=json.loads(k)[0]
                return labels.get(key,"个人设置")
            return str(row.get("title") or row.get("name") or " · ".join(
                str(s) for s in json.loads(k) if len(str(s))<=18))[:72]
        def display(value,cols):
            obj=json.loads(value)
            if obj is None:
                return "已删除"
            if "papers" in obj and "results" in obj and ("记录" in cols or "papers" in cols):
                # A conflict dialog should identify the affected group, not render
                # several megabytes of encoded sheet content.
                text = f'{obj.get("title","")} · 第 {obj.get("version","")} 版'
                try:
                    return text + f' · {len(json.loads(obj["results"]))} 份复测成绩'
                except (TypeError, ValueError):
                    return text
            if "记录" in cols:
                cols=[c for c in obj if c not in ("version","id","updated_at")]
            return " · ".join(str(obj.get(c,""))[:160] for c in cols)[:320]
        with self.transaction(False) as db:
            self.count=db.execute("SELECT count(*) FROM state.issues").fetchone()[0]
            self.conflicts=[dict(id=i,label=LABELS.get(t,t),key=describe(t,k,m),fields="、".join(labels.get(c,c) for c in json.loads(f)),
                                 local=display(m,json.loads(f)),remote=display(o,json.loads(f)))
                            for i,t,k,f,m,o in db.execute("SELECT id,t,k,cols,mine,theirs FROM state.issues ORDER BY rowid LIMIT 20")]
        self.last=int(time.time())

    def tick(self):
        from . import preferences
        with blocks.lock,preferences.LOCK:
            self._drain()
            with self.transaction(False) as db:
                known=self._seen(db)
                changed=db.execute("SELECT 1 FROM main._bb_dirty UNION ALL SELECT 1 FROM teaching._bb_dirty LIMIT 1").fetchone()
            if changed:
                def collect(db):
                    self._collect(db)
                    return self._seen(db)
                known=self._short_write(collect)
                self._drain()
            packets=self._incoming(known)
            self.pending=len(packets)
            indexed={(p["actor"],p["n"]):p for p in packets}
            for packet in packets:
                actor=packet["actor"]
                if known.get(actor,0)>=packet["n"]:
                    continue
                if any(known.get(a,0)<n for a,n in packet["deps"].items()):
                    continue
                _check(known.get(actor,0)+1==packet["n"])
                # All parts of a logical write are committed together. Later files can
                # arrive first, and a partial group remains invisible to readers.
                parts=[packet]
                while parts[-1].get("more"):
                    nxt=indexed.get((actor,parts[-1]["n"]+1))
                    if not nxt:
                        break
                    _check(packet.get("group") and nxt.get("group")==packet["group"])
                    _check(all(a==actor or known.get(a,0)>=n for a,n in nxt["deps"].items()))
                    parts.append(nxt)
                if parts[-1].get("more"):
                    continue
                def receive(db):
                    # Each retry reads the complete group again, including rows
                    # consumed before an earlier commit had to roll back.
                    batch=dict(parts[-1],rows=(row for p in parts for row in self._packet_rows(p)))
                    self._collect(db)
                    return self._apply(db,batch)
                prefs=self._short_write(receive)
                known[actor]=parts[-1]["n"]
                self.pending-=len(parts)
                self.remote+=1
                if prefs:
                    self._mirror()
            self._drain()
            self._status()

    def resolve(self, issue, choice):
        from . import preferences
        _check(choice in ("local","remote"))
        with blocks.lock,preferences.LOCK:
            self.tick()
            with self.transaction() as db:
                self._collect(db)
                row=db.execute("SELECT t,k,cols,mine,theirs FROM state.issues WHERE id=?",(issue,)).fetchone()
                _check(row,"记录已更新，请刷新列表")
                name,k,cols,m,o=row
                tab=self.tables[name]
                key=json.loads(k)
                here=tab.read(db,key)
                old,other=json.loads(m),json.loads(o)
                _check(here==old or choice=="local","本机记录已更新，请核对最新内容后保留本机版本")
                base,end=(other,here) if choice=="local" else (here,other)
                if here!=end:
                    tab.put(db,key,end)
                    self._check_rows(db,[t for t in self.tables.values() if t.schema==tab.schema] if end is None else [tab])
                    db.execute("DELETE FROM "+tab.schema+"._bb_dirty")
                self._queue(db,[[name,key,base,end]],decision=True)
                db.execute("DELETE FROM state.issues WHERE id=?",(issue,))
            self._drain()
            if name=="_bb_preferences":
                self._mirror()
            self.remote+=1
            self._status()


def activate(sync):
    global _active
    _active=sync
    from . import paths
    paths.USER_SETTINGS_FILE=sync.settings


def save_settings(path,changes):
    if _active and path==_active.settings:
        _active.settings_update(changes)
        return True
    return False
