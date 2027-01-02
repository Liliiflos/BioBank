"""Exercise independent caches and delayed provider replication entirely under a temp dir."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import threading
import time
from pathlib import Path
import json
import os
import shutil
import sqlite3
import tempfile
from unittest.mock import patch
import uuid
from zipfile import ZipFile

from mathbank import blocks, data_location as loc, live_sync as ls, portable, roster, scores, study_backup


def sample(root):
    root.mkdir()
    (root/loc.IMAGES).mkdir()
    (root/loc.IMAGES/"keep.png").write_bytes(b"fixture")
    loc._replace(root/loc.SETTINGS, {"theme-color":"ocean"})
    for store in blocks.STORES:
        source=root/(store+".sqlite")
        with closing(sqlite3.connect(source)) as db:
            if store=="questions":
                db.executescript("""
                    CREATE TABLE questions(id INTEGER PRIMARY KEY,content TEXT,usage_count INTEGER);
                    CREATE TABLE papers(id INTEGER PRIMARY KEY,title TEXT);
                    CREATE TABLE paper_questions(id INTEGER PRIMARY KEY,question_id INTEGER REFERENCES questions(id),
                          paper_id INTEGER REFERENCES papers(id));
                    CREATE TABLE bio_source_papers(id TEXT PRIMARY KEY);
                    INSERT INTO questions VALUES(1,'题目',0);
                """)
            else:
                for mod in (roster,scores,study_backup):
                    mod.ensure_schema(db)
                db.execute("INSERT INTO students(id,name) VALUES('s','甲')")
            db.commit()
        blocks.write(root,store,source)
        source.unlink()
    mark=dict(format=blocks.FORMAT,identity=uuid.uuid4().hex,status="live",replica=uuid.uuid4().hex,
              files=loc._stamp(root,current=True,segmented=True))
    loc._replace(root/loc.MARKER,mark)
    return mark


def connect(root):
    loc._validate_attachment(root)
    sync=ls.LiveSync(root,loc._check_clean(root))
    sync.tick()
    return sync


def write(sync, sql, args=()):
    with sync.transaction() as db:
        db.execute(sql,args)


def row(sync,sql):
    with sync.transaction(False) as db:
        return db.execute(sql).fetchone()


def send(a,b):
    for path in a.folder.glob("*.bbx"):
        if not (b.folder/path.name).exists():
            shutil.copy2(path,b.folder/path.name)
    b.tick()


def exchange(a,b):
    a.tick()
    b.tick()
    send(a,b)
    send(b,a)


def busy_reader(a,b):
    # Hold a stable snapshot while an unrelated page reads and preferences commit.
    first_write = threading.Event()
    put = a.tables["_bb_preferences"].put
    def signal(*args):
        put(*args)
        first_write.set()
    with ThreadPoolExecutor(max_workers=1) as pool, closing(sqlite3.connect(a.bank)) as reader:
        reader.execute("BEGIN")
        reader.execute("SELECT count(*) FROM questions").fetchone()
        with patch.object(a.tables["_bb_preferences"],"put",side_effect=signal):
            task=pool.submit(a.settings_update,{"theme-color":"emerald","dark-mode":"true"})
            try:
                assert first_write.wait(2)
                time.sleep(.04)
                with closing(sqlite3.connect(a.bank,timeout=1)) as fresh:
                    assert fresh.execute("SELECT count(*) FROM questions").fetchone()[0]==1
                    assert dict(fresh.execute("SELECT * FROM _bb_preferences"))=={"theme-color":"ocean"}
                assert not task.done()
            finally:
                reader.rollback()
            task.result(timeout=4)
    a.tick()
    attempts = []
    apply = b._apply
    first_write.clear()
    def receive(db,packet):
        result = apply(db,packet)
        attempts.append(result)
        first_write.set()
        return result
    remote_before = b.remote
    with ThreadPoolExecutor(max_workers=1) as pool, closing(sqlite3.connect(b.bank)) as reader:
        reader.execute("BEGIN")
        reader.execute("SELECT count(*) FROM questions").fetchone()
        with patch.object(b,"_apply",side_effect=receive):
            task = pool.submit(send,a,b)
            try:
                assert first_write.wait(3)
                time.sleep(.25)
            finally:
                reader.rollback()
            task.result(timeout=5)
    assert len(attempts)>1 and all(attempts) and b.remote==remote_before+1
    assert loc._json(a.settings)==loc._json(b.settings)=={"theme-color":"emerald","dark-mode":"true"}
    count=len(list(a.folder.glob("*.bbx")))
    a.settings_update({"theme-color":"emerald"})
    a.tick()
    assert len(list(a.folder.glob("*.bbx")))==count
    a.settings_update({"theme-color":"ocean","dark-mode":None})
    exchange(a,b)
    assert loc._json(a.settings)==loc._json(b.settings)=={"theme-color":"ocean"}
    print("持有读快照时并发读取、偏好重试、两端一致和重复保存通过")


def exercise(tmp):
    ra,rb,rc=[tmp/name for name in ("办公室","家中","新设备")]
    mark=sample(ra)
    shutil.copytree(ra,rb)
    a,b=connect(ra),connect(rb)
    sql="SELECT name,remarks,grade,version FROM students WHERE id='s'"
    assert row(a,sql)==row(b,sql)==("甲","","",1)
    assert a.actor!=b.actor and not list(a.folder.glob("*.bbx"))
    try:
        with a.transaction() as db:
            db.execute("UPDATE students SET name='回滚'")
            raise ValueError()
    except ValueError:
        pass
    a.tick()
    assert not list(a.folder.glob("*.bbx"))
    write(a,"UPDATE students SET remarks='备注',version=2")
    a.tick()
    write(a,"UPDATE students SET grade='年级',version=3")
    a.tick()
    one,two=sorted(a.folder.glob("*.bbx"))
    shutil.copy2(two,b.folder/two.name)
    b.tick()
    assert b.pending==1 and row(b,sql)[1]==""
    (b.folder/one.name).write_bytes(b"partial")
    try:
        b.tick()
        raise AssertionError("accepted incomplete batch")
    except loc.LocationError:
        assert row(b,sql)[1]==""
    shutil.copy2(one,b.folder/one.name)
    b.tick()
    b.tick()
    assert row(b,sql)==row(a,sql)==("甲","备注","年级",3) and not b.pending
    print("回滚、乱序、文件截断、恢复、重复投递通过")
    write(a,"UPDATE students SET remarks='一',version=4")
    write(b,"UPDATE students SET grade='二',version=4")
    exchange(a,b)
    assert row(a,sql)==row(b,sql)==("甲","一","二",5)
    write(a,"UPDATE students SET name='张甲',version=6")
    write(b,"UPDATE students SET name='李甲',version=6")
    exchange(a,b)
    assert a.count==b.count==1
    a=connect(ra)
    a.resolve(a.conflicts[0]["id"],"remote")
    send(a,b)
    assert row(a,sql)==row(b,sql) and row(a,sql)[0]=="李甲" and a.count==b.count==0
    print("断线编辑、字段合并、冲突重启与处理通过")
    write(a,"UPDATE questions SET content='同一道题' WHERE id=1")
    with patch.object(blocks,"atomic",side_effect=OSError("offline")):
        try:
            a.tick()
            raise AssertionError("outbox lost")
        except OSError:
            assert row(a,"SELECT count(*) FROM state.outbox")[0]==1
    a=connect(ra)
    send(a,b)
    assert row(b,"SELECT content FROM questions")==("同一道题",)
    for s in (a,b):
        key=ls.new_id()
        assert 0<key<2**53
        with s.transaction() as db:
            db.execute("INSERT INTO papers VALUES(?,'组卷')",(key,))
            db.execute("INSERT INTO paper_questions VALUES(?,1,?)",(ls.new_id(),key))
            db.execute("UPDATE questions SET usage_count=1")
    exchange(a,b)
    for s in (a,b):
        assert row(s,"SELECT usage_count FROM questions")[0]==2
        assert row(s,"SELECT count(*) FROM papers")[0]==2
    print("发件重试、并行组卷与引用计数通过")
    busy_reader(a,b)
    a.settings_update({"theme-color":"violet"})
    b.settings_update({"dark-mode":"true"})
    exchange(a,b)
    assert loc._json(a.settings)==loc._json(b.settings)=={"theme-color":"violet","dark-mode":"true"}
    assert loc._json(ra/loc.SETTINGS)=={"theme-color":"ocean"}
    write(a,"INSERT INTO exam_results VALUES('e','测验','2026-01-10','none','','',20,'[]',1,0,NULL,'')")
    write(a,"INSERT INTO exam_marks VALUES('e','s',12,'[]','grade','class','{}')")
    write(a,"INSERT INTO review_batches VALUES('r','e','2026','复测',1,?,'{}')",(b"\xff\x00\x81",))
    exchange(a,b)
    write(b,"UPDATE review_batches SET version=2,results='{}',papers=?",(b"\x01\x80",))
    exchange(a,b)
    assert row(a,"SELECT papers FROM review_batches")[0]==b"\x01\x80" and a.count==b.count==0
    print("偏好、考试、小题分与复测二进制数据通过")
    write(b,"UPDATE students SET remarks='待发送'")
    b=connect(rb)
    send(b,a)
    assert row(a,sql)[1]=="待发送"
    shutil.copytree(ra,rc)
    c=connect(rc)
    for query in [sql,"SELECT * FROM questions","SELECT count(*) FROM papers",
                  "SELECT * FROM exam_results","SELECT * FROM exam_marks","SELECT * FROM review_batches"]:
        assert row(a,query)==row(b,query)==row(c,query), query
    assert c.count==c.pending==0 and loc._json(c.settings)==loc._json(a.settings)
    for folder in (ra,rb,rc):
        assert loc._marker(folder)==mark
        ls.validate(folder,mark)
    print("重启补发、三端从基线重放、原始索引校验通过")
    class Session:
        def flush(self,force):
            assert force
            c.tick()
    archive=tmp/"all.zip"
    portable.build(rc,archive,Session())
    dest=tmp/"独立导出"
    with ZipFile(archive) as z:
        assert not any(n.startswith("changes/") for n in z.namelist())
        z.extractall(dest)
    assert loc._check_clean(dest)["status"]=="ready"
    assert loc._json(dest/loc.SETTINGS)==loc._json(a.settings)
    assert loc._counts(dest,verify=True)["saved"]==2
    for key in (loc.BANK,loc.TEACHING):
        with closing(sqlite3.connect(loc.database(dest,key))) as db:
            assert not db.execute("SELECT name FROM sqlite_master WHERE name GLOB '_bb_*'").fetchall()
            if key==loc.TEACHING:
                assert db.execute(sql).fetchone()==row(c,sql)
    print("独立完整导出、重开、协作元数据剥离通过")
    write(a,"UPDATE questions SET content='改题'")
    write(b,"DELETE FROM paper_questions")
    write(b,"DELETE FROM questions")
    exchange(a,b)
    assert a.count==b.count==1
    a.resolve(a.conflicts[0]["id"],"local")
    send(a,b)
    assert a.count==b.count==0 and row(b,"SELECT content FROM questions")==("改题",)
    print("删除与编辑冲突保留本机通过")


def large_original():
    import zlib
    from unittest import TestCase
    check = TestCase()
    sample = {"rows":[["bio_source_papers",["p"],None,{"package":{"hex":"A0"*200}}]]}
    ls._packet_size(sample, 2*266377483 + 4096)
    with patch.object(ls, "LIMIT", 256), patch.object(ls, "ORIGINAL_LIMIT", 600):
        assert ls._unpack(ls._compress(sample)) == sample
        with check.assertRaises(loc.LocationError):
            ls._unpack(zlib.compress(b"x"*601))
        sample["rows"][0][0] = "questions"
        with check.assertRaises(loc.LocationError):
            ls._compress(sample)
        with check.assertRaises(loc.LocationError):
            ls._unpack(zlib.compress(json.dumps(sample).encode()))
    print("单份大原卷同步与普通记录容量校验通过")


if __name__=="__main__":
    large_original()
    with tempfile.TemporaryDirectory() as folder,patch.dict(os.environ,LOCALAPPDATA=folder):
        exercise(Path(folder))
