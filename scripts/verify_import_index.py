"""Verify incremental imports against a full, transaction-local duplicate index."""
from pathlib import Path
from tempfile import TemporaryDirectory

from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from mathbank import bio_review as review
from mathbank.database import Base, Question, BioQuestionGroup, BioQuestionProfile, BioSourcePaper


def verify(directory):
    engine = create_engine('sqlite:///' + (directory / 'one.db').as_posix(),
                           connect_args={'check_same_thread': False}, pool_use_lifo=True)
    second = create_engine('sqlite:///' + (directory / 'two.db').as_posix())
    sessions = sessionmaker(bind=engine, autoflush=False)
    for bind in (engine, second):
        Base.metadata.create_all(bind)

    def insert(db, body, group=None):
        db.connection().exec_driver_sql('BEGIN IMMEDIATE')
        review.begin_import_index(db)
        obj = Question(content=body)
        obj.bio_profile = BioQuestionProfile(has_visual=False, group=group)
        db.add(obj)
        db.flush()
        index = review._import_index(db, [obj])
        authoritative = review.bio_recall_index(db)
        assert authoritative.entries == index.entries
        assert authoritative.groups == index.groups
        for item in authoritative.entries.values():
            assert authoritative.matches(item) == index.matches(item)
        review.finish_import_index(db)
        return obj.id, index

    try:
        with sessions() as db:
            db.add(BioSourcePaper(id='test', title='试卷', source='自主命题', year=2025,
                                  digest='x', expected_count=4, package=b'{}'))
            db.commit()
            group = BioQuestionGroup(paper_id='test', title='一', material_id='g', expected_count=2,
                                     content='材料甲')
            first, _ = insert(db, '材料甲选择正确的动物分类依据。', group)
            db.commit()
            # Start with a cold, read-only snapshot. Repeated requests share the build.
            with review._cache_lock:
                review._cached = None
            review.warm_import_index(engine)
            review.warm_import_index(engine)
            worker = review._warming
            if worker:
                worker.join(10)
            assert review._cached
            prepared = review._cached[-1]
            duplicate, index = insert(db, '选择正确的动物分类依据。')
            assert index is prepared
            assert index.matches(index.entries[duplicate], duplicate, previous_only=True) == [first]
            db.commit()
            # Reuse the same group, updating material in this transaction.
            group.content = '材料乙'
            grouped, _ = insert(db, '材料乙选择正确的植物分类依据。', group)
            db.commit()
            with engine.begin() as conn:
                conn.exec_driver_sql("UPDATE questions SET content='改写后的题目' WHERE id=?", (first,))
                conn.exec_driver_sql("DELETE FROM questions WHERE id=?", (duplicate,))
            # A second physical connection can write while the pool retains the first.
            import sqlite3
            other = sqlite3.connect(engine.url.database)
            try:
                other.execute("UPDATE questions SET content='材料乙新的题干' WHERE id=?", (grouped,))
                other.commit()
            finally:
                other.close()
            lost, _ = insert(db, '撤回这道题')
            db.rollback()
            assert review._cached is None
            recycled, index = insert(db, '复用编号的新题')
            assert lost == recycled and duplicate not in index.entries
            assert index.entries[first].stem == '改写后的题目'
            db.commit()
            # Overlapping callers and changes after finish must not publish stale entries.
            last, _ = insert(db, '尚在编辑中的题目')
            db.connection().exec_driver_sql("UPDATE questions SET content='修改了题干' WHERE id=?", (last,))
            db.commit()
            assert review._cached is None
            _, index = insert(db, '更新后继续导入')
            assert index.entries[last].stem == '修改了题干'
            db.commit()
        with sessions(bind=second) as db:
            _, index = insert(db, '另一份题库中的题目')
            assert len(index.entries) == 1
            db.commit()
    finally:
        engine.dispose()
        second.dispose()


if __name__ == '__main__':
    with TemporaryDirectory() as temp:
        verify(Path(temp))
    print('Import index matches fresh scans across edits, shared materials, rollback, ID reuse and database switches.')
