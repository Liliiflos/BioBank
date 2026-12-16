"""Local-only UI fixture. Use with verify_gradebook.cjs; serves synthetic data only."""
from pathlib import Path
import sqlite3
import tempfile
import uvicorn
from fastapi import FastAPI
from fastapi.responses import HTMLResponse, FileResponse

from mathbank import campus, roster, scores
from scripts.verify_scores import sample_bank

if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as folder:
        scores.DB = roster.DB = Path(folder)/"fixture.db"
        scores.DATABASE_FILE = Path(folder)/"test.db"
        sample_bank(scores.DATABASE_FILE)
        students = [dict(id="u"+str(i), name=f"学员{i:02d}", studentNo=f"0{i:02d}",
                         grade="高29届", competitionClass=f"甲{i%2+1}班") for i in range(13)]
        with scores._connect(True) as db:
            scores.ensure_schema(db)
            roster.import_legacy(db, dict(students=students, exams=[
                dict(id=f"e{i}", name="统计练习"+str(i), paperKey="source:abc",
                     totalScore=4, date="2026-12-0"+str(i)) for i in (1, 2)],
                scores=[dict(examId="e"+str(i),studentId="u"+str(j),rawScore=(j%5),
                             marks=[min(2,j%5),max(0,j%5-2),0] if j<6 else [])
                        for i in (1,2) for j in range(12)]))
        app=FastAPI()
        campus.register(app)

        @app.get("/")
        def page():
            return HTMLResponse("""<!doctype html><meta charset="utf-8">
<link rel="stylesheet" href="/assets/campus.css"><link rel="stylesheet" href="/assets/gradebook.css">
<style>:root{--study-panel:white;--study-ink:#182235;--study-accent:#086a66;--study-mark:#06a793;--study-line:#e0e6ec;--study-gentle:#def1ff;--study-muted:#53647b;--study-canvas:#f6f7fa}
.dark{--study-panel:#20293a;--study-ink:#eee;--study-mark:#53dacb;--study-line:#444;--study-muted:#bdc6d8;--study-accent:#85c3db;--study-gentle:#444;--study-canvas:#141d2c}
body{margin:0;background:var(--study-canvas)}*{box-sizing:border-box;font-family:system-ui;margin:0}button{cursor:pointer;background:none;border:none}</style>
<div><div id="resultsView"></div></div><script src="/assets/campus.js"></script>
<script src="/assets/gradebook.js"></script>
<script>Campus.results=(examId,paperKey)=>Gradebook.open({examId,paperKey});ExportCenter={open:()=>{window.ctx=Gradebook.exportContext()}};Gradebook.open();</script>""")

        @app.get("/assets/{file}")
        def asset(file:str):
            if file in {"campus.js","campus.css","gradebook.js","gradebook.css"}:
                return FileResponse(Path("static")/file.split(".")[1]/file)

        uvicorn.run(app, host="127.0.0.1", port=0)

