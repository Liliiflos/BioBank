"""Verify or explicitly restore a complete MathBank backup."""

from __future__ import annotations

import argparse
from pathlib import Path

from mathbank.data_location import LocationError


def main() -> int:
    parser = argparse.ArgumentParser(description="核验 BioBank 备份，或在当前数据目录恢复题库、配图和自定义元数据")
    parser.add_argument("archive", type=Path, help="mathbank-backup-*.zip 路径")
    parser.add_argument("--apply", action="store_true", help="执行恢复，默认仅核验")
    parser.add_argument("--yes", action="store_true", help="确认已关闭题库服务并允许覆盖")
    args = parser.parse_args()

    try:
        from mathbank.backup import backup_asset_warnings, restore_full_backup, verify_full_backup
        from mathbank.paths import DATA_ROOT, DATA_BACKUP_DIR

        manifest = verify_full_backup(args.archive)
        print(f"备份验证通过，创建时间为 {manifest['created_at']}")
        print(f"各表记录数为 {manifest['database']['row_counts']}")
        for warning in backup_asset_warnings(args.archive):
            print(f"[Backup Warning] {warning['message']}")
        if not args.apply:
            print("已完成只读验证。")
            return 0
        if not args.yes:
            parser.error("请先关闭题库服务，再使用 --apply --yes 执行恢复")
        print(f"将题库、配图和自定义元数据恢复到 {DATA_ROOT}")
        print("保留当前教学数据、偏好设置和文档。")
        safety_backup = restore_full_backup(args.archive)
    except (LocationError, OSError, RuntimeError) as exc:
        parser.error(str(exc))
    print(f"恢复完成，恢复前的备份保存在 {safety_backup}")
    notices = DATA_BACKUP_DIR / "restored_content_sources" / safety_backup.stem
    if notices.is_dir():
        print(f"历史资料来源声明保存在 {notices}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
