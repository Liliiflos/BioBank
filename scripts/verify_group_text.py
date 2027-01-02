"""Run python -B -m scripts.verify_group_text [--library] in the application root."""
from collections import Counter
from contextlib import closing
from copy import deepcopy
import json
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
from types import SimpleNamespace

from mathbank.bio_group_layout import format_material_title, paper_question_sections
from mathbank.bio_group_text import bind_references, clean_answer, clean_child, clean_draft_groups, clean_material, clean_title
from mathbank.bio_review import question_review_fields
from mathbank.paths import DATABASE_PATH, PROJECT_ROOT
from mathbank.question_types import paper_type_order


def check_cleanup():
    from mathbank.bio_group_text import bind_group_answer, clean_standalone
    aliases = {"84": 3, "85": 4, "3": 8}
    assert bind_group_answer("第 84、85 题与第3题", aliases) == "第3、4题与第8题"
    assert bind_group_answer("第 84、85 题采用", {"84": 3}) == "原卷同组的相关试题采用"
    assert bind_group_answer("$第84、85题$", aliases) == "$第84、85题$"
    assert bind_group_answer("从本题到101 题是一组文献题", {}) == "本题取自一组文献题"
    assert bind_group_answer("本题组和64题选自一篇文献", {}) == "本题组选自一篇文献"
    assert bind_group_answer("与 76 题 Goldman 方程计算的结果", {"76": 2}) == "与第2题 Goldman 方程计算的结果"
    assert bind_group_answer("与 76 题 Goldman 方程计算的结果", {}) == "与 Goldman 方程计算的结果"
    assert bind_group_answer("与2020年联赛31、32题相同的文献", {"31": 4}) == "与2020年联赛相关试题相同的文献"
    assert clean_standalone("设问\n\n**同号题说明**　原卷两道第 60 题任选一道。\n\n选项", "60甲") == "设问\n\n选项"
    for title in ("第 25–27 题共用材料", "35—36题共用材料", "题干 12-13", "材料题组 1", "29–30"):
        assert clean_title(title) == ""
    assert clean_title("第56–59题：环毛蚓") == "环毛蚓"
    assert clean_title("16–18 °C 下的光合作用") == "16–18 °C 下的光合作用"
    assert clean_title("调研考试 · 第 76～79 题") == ""
    assert clean_title("模块过关 · 第83、84、85题") == ""
    assert clean_title("动物生理学 · 第7～10题", "第四部分 动物生理学") == ""
    assert clean_title("王锦蛇的孵化 · 第76～79题", "第十八部分 调研考试") == "王锦蛇的孵化"
    assert clean_title("孵化期（71～78）") == "孵化期（71～78）"
    assert clean_material("条件。回答第80题和第81题") == "条件。请回答下列问题"
    assert bind_references("9题的正确选项", {"9": 2}) == "第2题的正确选项"
    assert clean_material("56-59．参状环毛蚓", "57") == "参状环毛蚓"
    assert clean_material("71-72、草履虫", "72") == "草履虫"
    assert clean_material("组题题干：以下材料") == "以下材料"
    assert clean_child("**76.** 图 12", "76") == "图 12"
    assert clean_child("第71题条件", "72") == "第71题条件"
    for value in ("2.5 mol/L", "2：1", "2、3、4号", "2.5–3.2 μm", "2-5.5 h", "图34", "5′–3′",
                  "56-59．参状环毛蚓", "2021–2024 年", r"$\text{第77题}$", r"\(第3题\)", "§第3题§".replace("§", chr(96))):
        assert clean_material(value, "2") == value
        assert clean_child(value, "2") == value
        assert bind_references(value, {"3": 1, "77": 2}) == value
    assert clean_material("![第77-79题图A](asset:fig-77)") == "![图A](asset:fig-77)"
    assert clean_material("![第87题图](asset:fig-87)") == "![图](asset:fig-87)"
    assert clean_answer("PDF 第 14 页，第 71 题。\n![第71题解析](asset:a71)") == "PDF 第 14 页。\n![解析](asset:a71)"
    assert clean_answer("原卷核对记录　实验于 37 °C 保温 2–3 小时。") == "实验于 37 °C 保温 2–3 小时。"
    assert clean_answer(r"$\text{原卷第2页}$") == r"$\text{原卷第2页}$"
    assert clean_material("第14-17号染色体，3–5 nM，回答下列3题。") == "第14-17号染色体，3–5 nM，回答下列问题。"
    assert clean_material("（阅读下列资料，回答84-87 四个小题） 1977 年观测。") == "1977 年观测。"
    assert clean_child("根据第 1-2 题图中的 WB 图判断。","2") == "根据材料图中的 WB 图判断。"
    assert bind_references("若认可86 题所描述的结果", {"86":5}) == "若认可第5题所描述的结果"
    assert bind_references("若认可86 题所描述的结果", {}) == "若认可本组材料所描述的结果"
    assert clean_material("![第51(2)题心电图（原卷第2页）](asset:ecg)") == "![心电图](asset:ecg)"
    draft = dict(materials=[dict(id="g", title="题干 71-72", markdown="71–72题：条件")], questions=[
        dict(number="71", material_id="g", stem="71–72题：条件\n\n第71题：正文", question_type="single_choice"),
        dict(number="72", material_id="g", stem="72. 按第71题条件", question_type="single_choice"),
        dict(number="1", stem="1. 整项实验", question_type="experimental"),
    ])
    clean_draft_groups(draft)
    assert draft["materials"] == [{"id":"g", "markdown":"条件"}]
    assert [q["stem"] for q in draft["questions"]] == ["正文", "按第71题条件", "1. 整项实验"]
    assert [q["number"] for q in draft["questions"]] == ["71", "72", "1"]
    before = deepcopy(draft)
    clean_draft_groups(draft)
    assert before == draft


def question(qid, number, kind, stem, group=None, position=1, answer="", section=""):
    profile = SimpleNamespace(group=group, difficulty_estimate=None, group_position=position,
                              has_visual=True, duplicate_scan_version=0)
    q = SimpleNamespace(bio_profile=profile, content=stem, bio_origin=SimpleNamespace(number=number, section=section),
                        possible_duplicate_count=0)
    return dict(id=qid, original_number=number, original_section=section, question_type=kind, content=stem,
                answer_markdown=answer, **question_review_fields(q))


def render(questions, order=()):
    items = [{"question":q} for q in questions]
    sections = paper_question_sections(items, "exam", section_order=list(order))
    placed = [p for kind in paper_type_order(sections, "exam", section_order=list(order))
              for p in sections.get(kind, [])]
    output = []
    for n, placement in enumerate(placed, 1):
        q = placement.item["question"]
        mat = placement.material
        output.append([q["id"], q["content"], format_material_title(mat, n) if mat else "",
                       mat["content"] if mat else "", q["answer_markdown"]])
    return output


def editor_check(cases):
    # Execute the real editable-view functions without opening an application tab.
    program = r"""
    const fs = require('node:fs'), assert = require('node:assert/strict');
    const src = fs.readFileSync('static/js/paper.js','utf8'), bio = fs.readFileSync('static/js/bio.js','utf8');
    const cut = (text,start,end) => text.slice(text.indexOf(start),text.indexOf(end,text.indexOf(start)));
    const window = {BioBank:{}};
    window.BioPaperFigures = require('./static/js/paper-figures.js');
    eval(cut(bio,'function withoutGroupMaterial(', 'function difficultyText(')
        + 'window.BioBank.withoutGroupMaterial = withoutGroupMaterial;'
        + cut(src,'function singlePaperForm(', 'function paperInstructions(')
        + cut(src,'function buildPaperDraftSections(', 'function renderMtfOptions(')
        + cut(src,'function normalizeSectionOrder(', 'function getQuestionTypeCn(')
        + 'window.helpers={buildPaperDraftSections,getPaperTypeOrder,paperGroupAssignments,paperGroupView,paperGroupTitle}');
    const h=window.helpers;
    for (const [qs, order, expected] of JSON.parse(fs.readFileSync(0,'utf8'))) {
        const byId=Object.fromEntries(qs.map(q => [q.id,q]));
        const sections=h.buildPaperDraftSections(qs.map(q=>({id:q.id})),byId,'exam');
        const types=h.getPaperTypeOrder([...sections.keys()],'exam',order);
        const assigned=h.paperGroupAssignments(sections,types,byId);
        const seq=types.flatMap(k => sections.get(k)||[]);
        const views=seq.map(item=>{
            const view=h.paperGroupView(byId[item.id],assigned.get(item.id));
            if (!item.firstInGroup) { delete view.title; delete view.material; }
            const group=byId[item.id].bio_group;
            return {...view,scope:group ? JSON.stringify([group.source_paper_id, group.id]) : item.id};
        });
        window.BioPaperFigures.number(views);
        const actual=seq.map((item,i)=>{
            const view=views[i];
            return [item.id,view.content,item.firstInGroup ? h.paperGroupTitle(view.title,i+1,item.groupSize) : '',
                    item.firstInGroup ? view.material : ''];
        });
        assert.deepEqual(actual,expected.map(row=>row.slice(0,4)));
    }
    """
    payload = [[q, order, render(q, order)] for q, order in cases]
    subprocess.run(["node", "-e", program], input=json.dumps(payload, ensure_ascii=False).encode(),
                   cwd=PROJECT_ROOT, check=True)


def check_layout():
    shared = "71—72题：条件\n\n![第71题图A](/static/uploads/figure71.png)"
    def group(paper):
        return SimpleNamespace(material_id="m", title="第71—72题共用材料", paper_id=paper,
                               expected_count=2, content=shared)
    first = question(1,"71","single_choice",shared + "\n\n71. 甲",group("left"))
    second = question(2,"72","mtf",shared + "\n\n按第71题条件，$2.5$，图34",group("left"),2,"详见第71题。")
    other = question(3,"72","single_choice",shared + "\n\n将第71题所说的植株自交",group("right"),2)
    isolated = question(4,"88","fill_in_blank","独立题")
    first["original_number"] = "编辑后的题签"
    items = [second,other,isolated,first]
    old = deepcopy(items)
    order = ["fill_in_blank","material_group","single_choice"]
    result = render(items,order)
    assert [r[0] for r in result] == [4,1,2,3]
    assert result[1][1:4] == ["甲","第 2–3 题共用材料","条件\n\n![图A](/static/uploads/figure71.png)"]
    assert result[2][1:] == ["按第2题条件，$2.5$，图34","","","详见第2题。"]
    assert result[3][1:3] == ["将植株自交","第 4 题材料"]
    assert render([second])[0][1] == "按本组材料条件，$2.5$，图34"
    assert items == old
    edited = question(5,"71","single_choice",shared.replace("71—72题：","").replace("figure71","new71")
                      + "\n\n第71题：编辑题干",group("left"))
    assert render([edited])[0][1:4] == ["编辑题干","第 1 题材料","条件\n\n![图A](/static/uploads/new71.png)"]
    # Imported captions combine a section name and a range, even for a
    # selection containing only the last question in the source group.
    table = "| 孵化期 |\n| --- |\n| 74.3 ± 0.54（71～78） |\n\n![图1](/static/uploads/curve.png)"
    data = SimpleNamespace(material_id="g", title="调研考试 · 第76～79题", paper_id="quiz",
                           expected_count=4, content=table)
    a = question(6, "76", "multi_choice", table + "\n\n甲", data, 1, section="第十八部分 调研考试")
    b = question(7, "79", "single_choice", table + "\n\n乙", data, 4, "见第76题。", "第十八部分 调研考试")
    before = deepcopy([a, b])
    # Captions in alt text now survive printing as editable labels.
    assert render([b])[0][2:4] == ["第 1 题材料", table + "\n\n图1"]
    reordered = [b, isolated, a]
    printed = render(reordered, order)
    assert printed[1][2:4] == ["第 2–3 题共用材料", table + "\n\n图1"]
    assert printed[2][2:] == ["", "", "见第2题。"]
    assert [a, b] == before
    # An image required by either single child appears once when both are selected.
    figure = "/static/uploads/panel.png"
    stem = "根据下图，判断。\n\n![原卷第 5 页图表](" + figure + ")"
    panel = SimpleNamespace(material_id="z", title="第43、44题", paper_id="quiz",
                            expected_count=2, content="实验材料。")
    x = question(10,"43","mtf","实验材料。\n\n"+stem,panel)
    y = question(11,"44","mtf","实验材料。\n\n"+stem,panel,2,
                 "A、B 都减少交换膜厚度。\n\n原卷核对记录　C、D 项续于原卷第 6 页。第 43、44 题共同使用第 5 页同一张鳃图。")
    x["image_paths"] = y["image_paths"] = [figure]
    old = deepcopy([x,y])
    paired = paper_question_sections([dict(question=y),dict(question=x)],"exam")["mtf"]
    assert paired[0].item["question"]["image_paths"] == [figure]
    assert paired[1].item["question"]["image_paths"] == []
    assert render([x,y])[1][1:] == ["根据上图，判断。","","","A、B 都减少交换膜厚度。"]
    assert render([y])[0][1] == "根据下图，判断。\n\n![图表]("+figure+")"
    assert [x,y] == old
    # Cross-references in standalone source items follow the actual print order.
    solo = question(12,"62","single_choice","图示状态。")
    other = question(13,"63","single_choice","对第62题的矩阵进行分析。\n\n![第62题图]("+figure+")",
                     answer="C\n\n**核对记录**　临界值为 $5.991$。")
    solo["source_paper"] = other["source_paper"] = {"id":"solo"}
    assert "第1题的矩阵" in render([solo,other])[1][1]
    assert "第62题" not in render([other])[0][1]
    assert render([other])[0][4] == "C\n\n临界值为 $5.991$。"
    dependent = question(14,"64","single_choice","接上两题，临界值表见原第62题。")
    dependent["source_paper"] = {"id":"solo"}
    assert render([dependent])[0][1] == "接原卷第62题和原卷第63题，临界值表见原卷第62题。"
    assert render([other,solo,dependent])[2][1] == "接第2题和第1题，临界值表见第2题。"
    repeated = dict(solo,id=15)
    assert "原卷第62题" in render([solo,repeated,dependent])[2][1]
    foreign = dict(solo,id=16,source_paper={"id":"foreign"})
    assert "原卷第62题" in render([foreign,dependent])[1][1]
    return [(items,order),(items,[]),([second],[]),([edited],[]),([b],[]),(reordered, order),
            ([x,y],[]),([y],[]),([solo,other],[]),([other],[]),
            ([dependent],[]),([other,solo,dependent],[]),([solo,repeated,dependent],[]),([foreign,dependent],[])]


def check_library():
    query = """SELECT q.id, q.content, q.answer_markdown, q.question_type, o.number, o.section,
                      g.id AS gid, g.title, g.material_id, g.content AS material, g.expected_count,
                      g.paper_id, p.group_position
               FROM questions q JOIN bio_question_profiles p ON p.question_id=q.id
               JOIN bio_question_groups g ON p.group_id=g.id
               JOIN bio_question_origins o ON o.question_id=q.id
               ORDER BY g.id, p.group_position"""
    with closing(sqlite3.connect(DATABASE_PATH.resolve().as_uri() + "?mode=ro", uri=True)) as conn:
        conn.execute("PRAGMA query_only=ON")
        conn.row_factory = sqlite3.Row
        rows = list(conn.execute(query))
        standalone = list(conn.execute("""SELECT q.id,q.content,q.answer_markdown,q.question_type,
                       o.number,o.paper_id FROM questions q
                LEFT JOIN bio_question_profiles p ON q.id=p.question_id
                LEFT JOIN bio_question_origins o ON q.id=o.question_id
                WHERE p.group_id IS NULL ORDER BY q.id"""))
        assert len(rows)+len(standalone)==conn.execute("SELECT count(*) FROM questions").fetchone()[0]
        counts = Counter((r[0],r[1]) for r in conn.execute("SELECT paper_id,number FROM bio_question_origins"))
    qs = []
    for row in rows:
        g = SimpleNamespace(material_id=row["material_id"],title=row["title"],paper_id=row["paper_id"],
                            expected_count=row["expected_count"],content=row["material"])
        qs.append(question(row["id"],row["number"],row["question_type"],row["content"],g,
                           row["group_position"],row["answer_markdown"],row["section"]))
    output = render(qs)
    groups = {r["gid"] for r in rows}
    assert len(output) == len(qs) and sum(bool(o[2]) for o in output) == len(groups)
    def links(text):
        return sorted(re.findall(r"\]\(([^)\n]+)\)",text))
    def figures(text):
        # Option images are structural and can legitimately recur across choices.
        stem = re.split(r"(?m)^[ \t]*(?:\\begin\{choices\}|\\item\b|\*\*[A-H][.．、）)])", text, 1)[0]
        return set(re.findall(r"(?m)^[ \t]*!\[[^\]\n]*\]\((/?static/(?:uploads|test_uploads)/[^)\s]+)\)[ \t]*$", stem))
    seen, original = {}, {}
    group_ids = {r["id"]:r["gid"] for r in rows}
    for qid, stem, _, material, _ in output:
        previous = seen.setdefault(group_ids[qid],set())
        paths = figures(stem) | figures(material)
        assert not previous.intersection(paths), qid
        previous.update(paths)
    for q in qs:
        placed = render([q])[0]
        original.setdefault(group_ids[q["id"]],set()).update(figures(placed[1]) | figures(placed[3]))
        assert not re.search(r"·\s*第|调研考试|模块过关", placed[2]), q["id"]
        body = "\n".join([placed[1],placed[3],placed[4]])
        # A valid reference to this selected question is printed as 第1题.
        # Verify the original contains a self-reference before allowing it.
        if "第1题" in body:
            archived = q["content"] + "\n" + q["answer_markdown"]
            assert re.search(r"第\s*"+re.escape(q["original_number"])+r"\s*题", archived), q["id"]
        remaining = body.replace("第1题", "")
        assert not re.search(r"(?:第\s*)?\d{1,3}\s*(?:[-~～–—至]\s*\d+)?\s*题|组题题干|^\d+[-–—]\d+[.．、]|核对记录|原卷第\s*\d", remaining, re.M), q["id"]
        assert links(body) == links(q["content"] + "\n" + q["answer_markdown"]), q["id"]
    assert seen == original
    print(f"只读核验 {len(groups)} 组共 {len(qs)} 题，每组一次材料、单题抽取、原图地址和解析题号通过。")
    solo_cases, prerequisites = [], 0
    for row in standalone:
        raw, answer = row["content"] or "", row["answer_markdown"] or ""
        if not row["paper_id"]:
            continue
        q = question(row["id"],row["number"],row["question_type"],raw,answer=answer)
        q["source_paper"] = {"id":row["paper_id"]}
        _, stem, _, material, result = render([q])[0]
        assert not material and (not answer.strip() or result.strip()), row["id"]
        assert links(raw) == links(stem) and links(answer) == links(result), row["id"]
        assert not re.search(r"原卷第\s*\d|原[稿卷]核对|核对记录|原题号", result), row["id"]
        assert not re.search(r"!\[[^\]\n]*(?:原卷第|第\s*\d+\s*题)",stem), row["id"]
        external = re.findall(r"原卷第(\d+)题",stem)
        if external:
            # Missing standalone prerequisites keep precise, verifiable source
            # numbers. They are independent of page stamps or figure captions.
            assert all(counts[row["paper_id"],n] == 1 for n in external), row["id"]
            assert re.search(r"上(?:两)?题|第\s*\d+\s*题",raw), row["id"]
            prerequisites += 1
        assert q["content"]==raw and q["answer_markdown"]==answer
        if stem!=raw:
            solo_cases.append(q)
    print(f"独立题 {len(standalone)} 道，{prerequisites} 道前题引用均有唯一出处，原卷注记、题干、配图及解析链接检查通过。")
    return [(qs,[]),(qs[::-1],["mtf","material_group","single_choice"]),(solo_cases,[])]


if __name__ == "__main__":
    check_cleanup()
    cases = check_layout()
    if "--library" in sys.argv:
        cases.extend(check_library())
    editor_check(cases)
    print("组题清洗、选题换号、跨卷隔离、编排与导出顺序一致性通过。")
