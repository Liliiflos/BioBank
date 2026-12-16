"""Review regression using real league items. --library opens the local database read-only."""
from pathlib import Path
import json
import sqlite3
import sys

from mathbank.bio_similarity import BioIndex
from mathbank.question_duplicates import build_question_fingerprint, compare_question_fingerprints, find_batch_duplicate_groups


def fp(text):
    return build_question_fingerprint({"content": text})


def choice(text, items):
    return text + "\n\\begin{choices}\n" + "".join("\\item " + s + "\n" for s in items) + "\\end{choices}"


def verify():
    items = ["肾上腺素", "甲状腺素", "胰岛素", "生长激素"]
    body = "促进机体产热效应最强的激素是"
    first = fp(choice(body, items))
    moved = fp(choice(body, items[1:]+items[:1]))
    similar = compare_question_fingerprints(first, moved)
    assert similar.classification == "probable" and "OPTION_ORDER_CHANGED" in similar.reasons
    other = fp(choice("你如果发怒，哪种激素分泌量会加强", items))
    assert compare_question_fingerprints(first, other).classification == "none"
    scan = find_batch_duplicate_groups([first, moved, other])
    assert len(scan.groups) == 1 and len(scan.groups[0].comparisons) == 1
    tokens = lambda options: fp(body + "\n" + "\n".join("**"+chr(i+65)+".** "+v for i,v in enumerate(options)))
    assert "OPTION_ORDER_CHANGED" in compare_question_fingerprints(tokens(items), tokens(items[::-1])).reasons
    assert compare_question_fingerprints(tokens(items), tokens(["甲", "乙", "丙", "丁"])).classification == "none"
    common = "共用材料" * 100
    grouped = BioIndex([(1, common + choice(body, items), 1, common),
                        (2, common + choice(body+"（选错误项）", items), 1, common)])
    assert grouped.matches(grouped.entries[2], 2) == []
    print("选项换序、MTF、共用材料、相同选项与独立设问通过。")


def verify_library(check_links):
    from mathbank.paths import DATABASE_PATH
    conn = sqlite3.connect(DATABASE_PATH.resolve().as_uri()+"?mode=ro", uri=True)
    try:
        rows = list(conn.execute("""SELECT q.id,q.content,p.group_id,g.content FROM questions q
                            LEFT JOIN bio_question_profiles p ON p.question_id=q.id
                            LEFT JOIN bio_question_groups g ON p.group_id=g.id"""))
        index = BioIndex(rows)
        text = {r[0]:r[1] for r in rows}
        sources = {(paper,pos,num):qid for qid,paper,pos,num in conn.execute(
            "SELECT question_id,paper_id,position,number FROM bio_question_origins")}
        links = set(conn.execute("SELECT left_id,right_id FROM bio_duplicate_pairs"))
    finally:
        conn.close()
    checked = positives = 0
    pairs = json.loads(Path(__file__).with_name("league_duplicate_pairs.json").read_bytes())
    for pair in pairs:
        qids = [sources.get(tuple(pair[k])) for k in ("left","right")]
        if None in qids:
            continue
        i, j = sorted(qids)
        for a, b in ((i,j), (j,i)):
            found = b in index.matches(index.entries[a], a) and (
                compare_question_fingerprints(fp(text[a]), fp(text[b])).classification != "none")
            assert found == pair["match"], (qids, pair["reason"])
        if check_links:
            assert ((i, j) in links) == pair["match"], (qids, pair["reason"])
        positives += int(pair["match"])
        checked += 1
    print(f"参考题对覆盖 {checked} / {len(pairs)}，候选 {positives} 对，判为独立题 {checked-positives} 对。")


if __name__ == "__main__":
    verify()
    if "--library" in sys.argv:
        verify_library("--check-links" in sys.argv)

