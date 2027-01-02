"""Run with python -m scripts.verify_paper_figures on the packaged runtime."""
from __future__ import annotations

from copy import deepcopy
from io import BytesIO
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
import json
import subprocess

from PIL import Image, ImageDraw

from mathbank.paper_figures import number
from mathbank.printed_figures import registry, render, archived_name, _names


def check_sequences():
    views = [
        dict(scope=1, content="先看图5。\n\n![图5](a)", answer_markdown="参考图5。"),
        dict(scope=2, material="![共同观察材料](b)", content="见图14"),
        dict(scope=2, content="比较图14与原始数据。"),
        dict(scope=3, content="图2、图3的结果如下。\n\n![操作图1–3](c)"),
        dict(scope=4, content="从左到右依次为图 1-6\n\n![样本](d)\n\n对照图4与图5。"),
        dict(scope=5, content="图 1-5 为按照时间顺序排布的切片，图 6 为手工切片。\n\n![切片](e)"),
        dict(scope=6, content="每图 3 分，每次作图 5 分，绘图25分。图 1–4展示结果。\n\n![结果](f)\n\n图 3 标注"),
        dict(scope=7, material="![图8～图11](g)", content="图11与图87倍\n图8与图106倍"),
        dict(scope=8, content="图5-1和图5-2。\n\n![图5-1](h)\n\n![图5-2](i)"),
    ]
    pristine = deepcopy(views)
    number(views)
    assert views[0]["answer_markdown"] == "参考图1。"
    assert views[1]["material"].endswith("\n\n图2") and "图2" in views[2]["content"]
    assert "图4、图5" in views[3]["content"] and "操作图3–5" in views[3]["content"]
    assert "图 6-11" in views[4]["content"] and "图9与图10" in views[4]["content"]
    assert "图 12-16" in views[5]["content"] and "图 17" in views[5]["content"]
    assert views[6]["content"].startswith("每图 3 分，每次作图 5 分，绘图25分。图 18–21")
    assert "图 20 标注" in views[6]["content"]
    assert views[7]["content"] == "图25与图22　7倍\n图22与图24　6倍"
    assert views[8]["content"].startswith("图26和图27")
    for obj in pristine + views:
        obj.pop("answer_markdown", None)
    program = """const v=JSON.parse(require('fs').readFileSync(0,'utf8'));
    require('./static/js/paper-figures.js').number(v);process.stdout.write(JSON.stringify(v));"""
    actual = subprocess.check_output(["node", "-e", program], input=json.dumps(pristine).encode())
    assert json.loads(actual) == views


def check_image():
    with TemporaryDirectory() as folder:
        path = Path(folder)/"test-reviewed-caption.png"
        img = Image.new("RGB", (200, 100), "white")
        ImageDraw.Draw(img).text((85, 60), "5", fill="black")
        img.save(path)
        raw = path.read_bytes()
        registry()[path.name] = [sha256(raw).hexdigest(), [["5", 82, 57, 100, 78]]]
        try:
            assert archived_name(raw, "old.png") == path.name
            view = dict(scope=1, content="图5的结果。\n\n![图5](/static/uploads/" + path.name + ")")
            number([view])
            assert view["content"].startswith("图1") and view["content"].endswith(".png)")
            assert view["_printed_labels"] == {path.name: ["1"]}
            updated = render(path, view["_printed_labels"])
            assert Image.open(BytesIO(updated)).convert("RGB").tobytes() != img.tobytes()
            assert path.read_bytes() == raw
            assert render(path, {path.name:["5"]}) is None
            path.write_bytes(b"changed")
            assert render(path, view["_printed_labels"]) is None
        finally:
            del registry()[path.name]
            _names.cache_clear()


if __name__ == "__main__":
    check_sequences()
    check_image()
    print("图号顺序、跨题回指、计分、倍数、图片与编辑器核对通过。")
