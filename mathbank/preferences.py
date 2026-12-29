"""Per-library UI settings. Browser storage is read once when upgrading an installation."""
import json
import re
from pathlib import Path
from threading import RLock

from fastapi import HTTPException
from mathbank.asset_security import write_private_text_atomic

LIMIT = 32 * 1024 * 1024
LOCK = RLock()
ARRAYS = {"mathbank_paper_cart", "mathbank_local_drafts", "biobank.archive.favorites",
          "mathbank_paper_export_preflights", "mathbank.libraryTransferReceipts.v1"}
OBJECTS = {"biobank.review_layout", "mathbank_paper_meta", "mathbank.libraryTransferTask.v1"}
THEMES = {"obsidian", "emerald", "violet", "amber", "ocean", "crimson"}


def validate(key, value):
    if key not in ARRAYS | OBJECTS | {"theme-color", "dark-mode"}:
        raise ValueError("请刷新页面，核对设置版本")
    if value is None:
        return
    if isinstance(value, str):
        if key == "theme-color" and (value in THEMES or re.fullmatch(r"#[0-9a-fA-F]{6}", value)):
            return
        if key == "dark-mode" and value in {"true", "false"}:
            return
        if key in ARRAYS | OBJECTS and isinstance(json.loads(value), list if key in ARRAYS else dict):
            return
    raise ValueError(f"请检查设置项 {key} 的格式")


def read(path: Path):
    with LOCK:
        if path.is_symlink():
            raise ValueError("请使用常规的 preferences.json 设置文件")
        if not path.exists():
            return {}
        if path.stat().st_size > LIMIT:
            raise ValueError("设置文件已超过 32 MiB，请整理草稿箱")
        values = json.loads(path.read_text(encoding="utf-8-sig"))
        if not isinstance(values, dict):
            raise ValueError("请核对 preferences.json 格式")
        return values


def bootstrap(path, local):
    with LOCK:
        try:
            data = read(path)
            for key, value in data.items():
                validate(key, value)
            return {"values": data, "migrate": local and not path.exists()}
        except (ValueError, OSError, RecursionError):
            return {"values": {}, "error": "读取设置时遇到错误，请核对数据目录里的 preferences.json 后刷新页面"}


def update(path, changes, *, initial=False):
    if not isinstance(changes, dict):
        raise ValueError("请检查设置内容")
    with LOCK:
        values = read(path)
        if initial and path.exists():
            return
        delta = {}
        for key, value in changes.items():
            validate(key, value)
            if (key in values and value is not None and values[key] == value) or (key not in values and value is None):
                continue
            delta[key] = value
            if value is None:
                values.pop(key, None)
            else:
                values[key] = value
        if not delta and path.exists():
            return
        raw = json.dumps(values, ensure_ascii=False, indent=2)
        if len(raw.encode("utf-8")) > LIMIT:
            raise ValueError("设置文件已超过 32 MiB，请整理草稿箱")
        from . import live_sync
        if not live_sync.save_settings(path,delta):
            write_private_text_atomic(path, raw)


def register(app, instance):
    from mathbank import paths

    @app.patch("/api/storage/preferences")
    def save_preferences(payload: dict):
        if payload.get("instance") != instance:
            raise HTTPException(409, "题库服务已重启，请刷新页面后保存设置")
        try:
            update(paths.USER_SETTINGS_FILE, payload.get("changes"), initial=payload.get("initial") is True)
        except (ValueError, OSError, RecursionError) as exc:
            raise HTTPException(409, "写入设置时遇到错误，请核对文件和磁盘空间。 " + str(exc)) from exc
        return {"saved": True}
