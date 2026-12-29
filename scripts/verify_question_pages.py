"""Compare list pages against uncached SQL across real SQLite transactions."""
from datetime import datetime
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
from unittest import TestCase


def verify(work):
    from mathbank import paths
    paths.DATABASE_FILE = paths.DATABASE_PATH = work / "pages.db"
    from mathbank import database as db
    from mathbank.question_queries import QuestionReadSnapshot, page_questions
    from mathbank.question_search import apply_question_search, searchable_question_text

    test = TestCase()
    test.assertNotIn("示例", searchable_question_text(r"\INCLUDEGRAPHICS{示例.png}"))
    test.assertEqual(Path(db.engine.url.database), paths.DATABASE_FILE)
    db.Base.metadata.create_all(db.engine)
    try:
        with db.SessionLocal() as session:
            for qid, text in [
                (1, "命中 ![题图](图像.png)"),
                (4, "![插图](命中.png)"),
                (5, "![命中](插图.png)"),
                (11, "![题图](图像.png) 命中"),
                (20, '<img src="a.png" srcset="命中.png 1x">'),
                (30, r"\includegraphics{命中.png}"),
                (32, "代码 \x60![题图](命中.png)\x60"),
                (500, "100% a_b ![题图](图像.png)"),
            ]:
                session.add(db.Question(id=qid, content=text, created_at=datetime(2026, 1, 1)))
            session.commit()

            def run(keyword="命中", number=1, size=2, desc=True, *, uncached=False, focus=None):
                view = QuestionReadSnapshot(session)
                try:
                    base = session.query(db.Question)
                    query = apply_question_search(base, keyword, order_plan=view.order_plan)
                    page = page_questions(query, view, page=number, page_size=size, descending=desc,
                                          single_scan=True, summary_query=None if uncached else base, focus_id=focus)
                    ids = [r.id for r in page.items]
                    return page.total, page.page, ids, view.sequences(ids)
                finally:
                    view.close()
                    session.rollback()

            test.assertEqual(run(), (4, 1, [32, 11], {32: 7, 11: 4}))
            test.assertEqual(run(number=999), (4, 2, [5, 1], {5: 3, 1: 1}))
            test.assertEqual(run(number=2, size=3), (4, 2, [1], {1: 1}))
            test.assertEqual(run(desc=False)[2], [1, 5])
            test.assertEqual(run("%")[2], [500])
            test.assertEqual(run("_")[2], [500])
            test.assertEqual(run("从未出现"), (0, 1, [], {}))
            test.assertEqual(run("#4")[2], [11])
            test.assertEqual(run(size=20), run(size=20, uncached=True))
            test.assertEqual(run(focus=1)[1:3], (2, [5, 1]))
            test.assertEqual(run(focus=32, desc=False)[1:3], (2, [11, 32]))
            test.assertEqual(run(focus=500), run())  # Outside current criteria.
            test.assertEqual(run("", focus=11)[1:3], (3, [11, 5]))
            test.assertEqual(run("", desc=False, focus=11)[1:3], (2, [5, 11]))
            test.assertEqual(run("", focus=1 << 64), run(""))
            session.query(db.Question).filter_by(id=1).update({"created_at": datetime(2026, 2, 1)})
            session.commit()
            test.assertEqual(run("", focus=1)[1:3], (1, [1, 500]))
            test.assertEqual(run("", desc=False, focus=1)[1:3], (4, [500, 1]))
            session.query(db.Question).filter_by(id=1).update({"created_at": datetime(2026, 1, 1)})
            session.commit()
            # Another connection commits while the reader is idle.
            with sqlite3.connect(paths.DATABASE_FILE) as writer:
                writer.execute("UPDATE questions SET content='测试' WHERE id=11")
            writer.close()
            test.assertEqual(run(size=20)[2], [32, 5, 1])
            # An open local transaction can see its own edits, then rolls back.
            session.query(db.Question).filter_by(id=32).update({"content": "测试"})
            test.assertEqual(run(size=20)[2], [5, 1])
            test.assertEqual(run(size=20)[2], [32, 5, 1])
            session.query(db.Question).filter_by(id=1).update({"display_order": 900})
            session.commit()
            test.assertEqual(run(size=20), (3, 1, [1, 32, 5], {1: 8, 32: 6, 5: 2}))
            test.assertEqual(run("", focus=1)[1:3], (1, [1, 500]))
            test.assertEqual(run("", desc=False, focus=32)[1:3], (3, [30, 32]))
            test.assertEqual(run(size=20), run(size=20, uncached=True))
    finally:
        db.engine.dispose()


if __name__ == "__main__":
    with TemporaryDirectory(prefix="biobank-pages-") as folder:
        verify(Path(folder))
    print("关键词、图像链接、分页、重排与跨连接变更测试通过")
