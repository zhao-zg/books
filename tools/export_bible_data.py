# -*- coding: utf-8 -*-
"""
从 bible 项目最新 zh_rcv.db 重建 books 前端的全本圣经三个数据文件：
    src/static/data/bible-text.json   经文（含 {注解序号}/[串珠字母] 锚点）
    src/static/data/bible-notes.json   注解
    src/static/data/bible-xrefs.json   串珠

背景：books 仓库现存的三个 JSON 是旧 CG.db 时代导出的历史快照，相对
最新 zh_rcv.db 实测缺失 135 节经文（含整卷约叁 14 节、尼1:1上/下、
撒下2:4上/下等节拆分）、84 节注解、225 节串珠，另有大量标点/顿号
归一差异（旧库被半角化，如「（人从小时…，）」→「(人…)」）。
CG.db 与 zh_rcv.db 是同一主库的新旧版本（bible 项目 wiki 中 CG 是
历史叫法）。

实现：直接导入 bible 项目的 export_bible_sql_json.py，复用其权威导出
函数（export_global_json + _preload_footnotes/_preload_beads），
保证与 bible 项目自身构建口径完全一致（{N}/[a] 锚点位置由正版
footnote/bead 表的 location 字段驱动）。仅落盘时用紧凑序列化
（无缩进），控制 books 打包体积。

用法：
    python tools/export_bible_data.py                # 默认 ../bible/resource/zh_rcv.db
    python tools/export_bible_data.py --db G:/.../zh_rcv.db
    python tools/export_bible_data.py --out src/static/data
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import sqlite3
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
PROJECT_ROOT = HERE.parent
DEFAULT_DB = PROJECT_ROOT.parent / "bible" / "resource" / "zh_rcv.db"
DEFAULT_OUT = PROJECT_ROOT / "src" / "static" / "data"
DEFAULT_BIBLE_PROJECT = PROJECT_ROOT.parent / "bible"
FILES = ("bible-text.json", "bible-notes.json", "bible-xrefs.json")


def _load_bible_exporter(bible_project_dir: Path):
    """以模块名导入 bible 项目的 export_bible_sql_json.py（避免与 books 侧重名）。"""
    module_path = bible_project_dir / "export_bible_sql_json.py"
    if not module_path.exists():
        raise FileNotFoundError(f"bible 项目导出脚本不存在：{module_path}")
    spec = importlib.util.spec_from_file_location("bible_exporter", module_path)
    module = importlib.util.module_from_spec(spec)
    sys.modules["bible_exporter"] = module   # @dataclass 装饰器要求模块已注册进 sys.modules
    spec.loader.exec_module(module)   # 模块级仅标准库导入与常量定义，无副作用
    return module


def export_all(db_path: Path, out_dir: Path, bible_project_dir: Path) -> dict:
    exporter = _load_bible_exporter(bible_project_dir)

    # 权威引用解析器（与 bible 项目 main 构建同一加载方式；失败则降级为原始串珠文本）
    ref_parser = None
    region_ctx = None
    try:
        sys.path.insert(0, str(bible_project_dir))
        from ref_link_parser import RefParser   # bible 项目同目录模块
        ref_parser = RefParser.from_project_db(str(db_path))
        print(f"  权威解析器已加载：{len(ref_parser.books)} 卷")
    except Exception as exc:
        print(f"  权威解析器加载失败（串珠退化为原文）：{exc}")

    conn = sqlite3.connect(f"file:{db_path.as_posix()}?mode=ro", uri=True)
    try:
        # 与 bible 项目 export_all 相同的预加载链
        book_acronym_map = exporter.load_book_acronym_map(conn)
        token_map = exporter.build_book_token_map(book_acronym_map)
        footnote_by_flag, notes_by_base, _noteid = exporter._preload_footnotes(conn)
        if ref_parser is not None:
            region_ctx = exporter.build_region_context(conn)
        bead_by_flag, xrefs_by_base, bead_refs_by_base = exporter._preload_beads(
            conn, token_map, False, ref_parser, region_ctx,
        )

        # 权威导出到临时目录，再紧凑序列化落盘（内容一致、体积最小）
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            exporter.export_global_json(
                conn, tmp, book_acronym_map, token_map,
                footnote_by_flag, notes_by_base, bead_by_flag, xrefs_by_base,
            )
            stats = {}
            out_dir.mkdir(parents=True, exist_ok=True)

            def _compact(data, dst: Path):
                dst.write_text(
                    json.dumps(data, ensure_ascii=False, separators=(",", ":")),
                    encoding="utf-8",
                )
                return len(data), dst.stat().st_size / 1024.0

            # 经文：export_global_json 产物形状即 books 前端口径（{key: str}）
            stats["bible-text.json"] = _compact(
                json.loads((tmp / "bible-text.json").read_text(encoding="utf-8")),
                out_dir / "bible-text.json")

            # 串珠：用权威解析器解析每条串珠原文（resolve_region，含区间覆盖表
            # 与串珠指针跟随），取其 "r" 引用串（data-refs 同款语法，逗号分隔键，
            # 与 books 旧数据「约1:1,约1:2」同源同形）；解析失败回退原始文本。
            bible_xrefs: dict = {}
            n_resolved = n_fallback = 0
            for base, seq_map in xrefs_by_base.items():
                if not seq_map:
                    continue
                abbr = book_acronym_map.get(base.book_index, str(base.book_index))
                key = f"{abbr}{base.chapter}:{base.section}"
                entry = {}
                for seq, raw_text in seq_map.items():
                    resolved = bead_refs_by_base.get(base, {}).get(seq, {})
                    r = str(resolved.get("r") or "").strip()
                    if r:
                        entry[seq] = r
                        n_resolved += 1
                    else:
                        entry[seq] = raw_text   # 原文兜底（前端 sp-shared 亦可解析）
                        n_fallback += 1
                bible_xrefs[key] = entry
            stats["bible-xrefs.json"] = _compact(bible_xrefs, out_dir / "bible-xrefs.json")
            print(f"  串珠：{n_resolved} 条权威展开 / {n_fallback} 条原文回退")

            # 注解：export_global_json 落盘为 [note, ...] 列表（按 seq 排序的位置索引），
            # 而 books 前端 sp-render.js 按 {seq: note} 字典取值（noteObj[frame.num]）。
            # 这里直接用同一预载 notes_by_base 组装字典形态（键派生与导出函数一致：
            # 简称+章+':'+'节'，上/中/下子节共享基础键）。
            bible_notes = {}
            for base, seq_map in notes_by_base.items():
                if not seq_map:
                    continue
                abbr = book_acronym_map.get(base.book_index, str(base.book_index))
                bible_notes[f"{abbr}{base.chapter}:{base.section}"] = dict(seq_map)
            stats["bible-notes.json"] = _compact(bible_notes, out_dir / "bible-notes.json")
    finally:
        conn.close()
    return stats


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--db", type=Path, default=DEFAULT_DB, help="bible 项目 zh_rcv.db 路径")
    ap.add_argument("--out", type=Path, default=DEFAULT_OUT, help="输出目录（默认 src/static/data）")
    ap.add_argument("--bible-project", type=Path, default=DEFAULT_BIBLE_PROJECT,
                    help="bible 项目根目录（用于导入其导出脚本）")
    args = ap.parse_args()

    if not args.db.exists():
        print(f"✗ 数据库不存在：{args.db}\n"
              f"  请确认 bible 项目位于 {args.bible_project}，或用 --db 指定路径。", file=sys.stderr)
        return 1
    if not args.bible_project.exists():
        print(f"✗ bible 项目不存在：{args.bible_project}", file=sys.stderr)
        return 1

    # 先留档旧文件统计，供输出对比
    old = {}
    for name in FILES:
        p = args.out / name
        if p.exists():
            old[name] = (len(json.loads(p.read_text(encoding="utf-8"))), p.stat().st_size / 1024.0)

    stats = export_all(args.db, args.out, args.bible_project)

    print(f"✓ 已从 {args.db} 重建 {len(FILES)} 个文件到 {args.out}")
    for name in FILES:
        n, kb = stats[name]
        line = f"  {name:17s}: {n:>6} 节  {kb:8.1f} KB"
        if name in old:
            dn = n - old[name][0]
            line += f"   (旧 {old[name][0]} 节，{'+' if dn >= 0 else ''}{dn})"
        print(line)
    return 0


if __name__ == "__main__":
    sys.exit(main())
