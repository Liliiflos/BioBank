"""Regression checks for the home snapshot and the program resource URLs."""
import json
from pathlib import Path
import tempfile
from unittest.mock import patch

from mathbank import __version__, roster, scores
from mathbank.asset_lifecycle import version_assets


def verify_home(path):
    with patch.object(roster, "DB", path / "scores.db"), patch.object(scores, "_resolve_papers"):
        with roster._connect(write=True) as db:
            roster.ensure_schema(db)
            scores.ensure_schema(db)
        assert json.loads(roster.summary(dashboard=True).body) == dict(students=[], exams=[], scores=[])
        with roster._connect(write=True) as db:
            db.execute("""INSERT INTO students(id,name,gradeHistory,competitionClass)
                VALUES ('s','学生','[{"grade":"高一"}]','甲')""")
            for n in range(15):
                db.execute("""INSERT INTO exam_results
                    (id,name,date,paperType,paperKey,paperTitle,total,items,deleted)
                    VALUES (?,?,?,'saved','','',1000000,'[]',?)""",
                    (str(n), f"考试{n}", f"2025-04-{n // 2 + 1:02d}", int(n == 13)))
                if n < 14:
                    db.execute("INSERT INTO exam_marks(examId,studentId,raw,marks,grade,competitionClass) VALUES (?,'s',?,'[]','','')", (str(n), 12345 * n))
        full = json.loads(roster.summary().body)
        home = json.loads(roster.summary(dashboard=True).body)
        assert home["students"] == [dict(id="s", competitionClass="甲", currentGrade="高一")]
        assert home["exams"] == [{k: e[k] for k in ("id", "name", "date", "totalScore", "count")}
                                 for e in full["exams"]]
        assert home["exams"][-1]["id"] == "14" and home["exams"][-1]["count"] == 0
        assert len(home["exams"]) == 14
        assert [s["examId"] for s in home["scores"]] == [str(i) for i in range(3, 13)]
        assert home["scores"] == [{k: r[k] for k in ("studentId", "examId", "rawScore")}
                                  for r in full["scores"] if int(r["examId"]) >= 3]


def verify_urls(path):
    (path / "js").mkdir()
    asset = path / "js" / "app.js"
    asset.write_text("1")
    template = '"/static/js/app.js" "/static/uploads/example.png" "/api/roster/summary"'
    html = version_assets(template, path)
    assert html.startswith('"/static/js/app.js?v=') and html.split()[1:] == template.split()[1:]
    assert version_assets(html, path) == html
    asset.write_text("200")
    assert version_assets(template, path) != html
    static = Path(__file__).resolve().parents[1] / "static"
    index = (static / "index.html").read_text("utf8")
    assert f'data-ui-version="{__version__}"' in index
    assert "tailwind.min.js" not in index and "/static/css/utilities.css" in index
    styles = (static / "css" / "utilities.css").read_text("utf8")
    assert all(f".grid-cols-{i}" in styles for i in range(1, 7))


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        verify_home(Path(directory))
        verify_urls(Path(directory))
    print("Dashboard and asset checks passed.")
