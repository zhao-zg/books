"""Build the content-addressed data manifest and release pointer.

The generated files are the contract between the static-site builder and the
client update engine:

    zl-data/manifests/<series>.json   one shard per series, hashes raw book JSON
    zl-data/manifest.json             schema 2, includes the legacy `version`
    zl-data/packs/manifest.json       ZIP part hashes (SHA-256 of the ZIP file)
    zl-data/release.json              pointer for data mirrors
    release.json                      pointer at the site root

`dataVersion` is derived from the content tree only (index, shards, pack
parts).  `version` remains a monotonically increasing numeric value for old
clients that only understand the legacy field.
"""

from __future__ import annotations

import hashlib
import json
import os
import time
from datetime import datetime, timezone
from typing import Any


SCHEMA_VERSION = 2
MANIFEST_SCHEMA_VERSION = 1


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _read_json(path: str) -> Any:
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def _dump_json_bytes(data: Any) -> bytes:
    return (json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode("utf-8")


def _write_bytes(path: str, data: bytes) -> None:
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, "wb") as f:
        f.write(data)


def _rel(path: str, root: str) -> str:
    return os.path.relpath(path, root).replace(os.sep, "/")


def _iter_book_files(series_dir: str) -> list[str]:
    files: list[str] = []
    for dirpath, _dirnames, filenames in os.walk(series_dir):
        for name in filenames:
            if not name.endswith(".json"):
                continue
            if name in ("index.json", "categories.json"):
                continue
            files.append(os.path.join(dirpath, name))
    files.sort()
    return files


def _collect_shards(
    zl_data_dir: str,
) -> tuple[list[dict], list[tuple[str, dict]], dict[str, list[dict]], int]:
    """Return (shard descriptors, [(series_id, shard_obj)], books_by_series, chapters)."""
    index = _read_json(os.path.join(zl_data_dir, "books-index.json"))
    series_list = index.get("series") or []
    index_books_by_series: dict[str, set[str]] = {}
    for book in index.get("books") or []:
        series_id = book.get("series")
        book_id = book.get("id")
        if not series_id or not book_id:
            raise ValueError("books-index.json contains an entry without id/series")
        index_books_by_series.setdefault(series_id, set()).add(book_id)
    declared_series = {series.get("id") for series in series_list if series.get("id")}
    unlisted = sorted(set(index_books_by_series) - declared_series)
    if unlisted:
        raise ValueError("books-index.json references undeclared series: " + ", ".join(unlisted))

    shards: list[dict] = []
    payloads: list[tuple[str, dict]] = []
    books_by_series: dict[str, list[dict]] = {}
    total_chapters = 0

    for series in series_list:
        series_id = series.get("id")
        if not series_id:
            continue
        series_dir = os.path.join(zl_data_dir, series_id)
        expected_ids = index_books_by_series.get(series_id, set())
        if not os.path.isdir(series_dir):
            # Bundles may be index-only entries; every other indexed book must
            # have a downloadable file so the client never reports it missing.
            if expected_ids and series.get("type") != "bundle":
                raise ValueError(
                    f"series directory missing for indexed books: {series_id} "
                    f"({', '.join(sorted(expected_ids))})"
                )
            continue
        books: list[dict] = []
        seen_ids: set[str] = set()
        for file_path in _iter_book_files(series_dir):
            with open(file_path, "rb") as f:
                data = f.read()
            try:
                raw = json.loads(data.decode("utf-8"))
            except Exception as exc:  # noqa: BLE001 - make build failures actionable
                raise ValueError(f"invalid book JSON: {file_path}: {exc}") from exc
            book_id = raw.get("id") if isinstance(raw, dict) else None
            if not book_id:
                book_id = os.path.splitext(os.path.basename(file_path))[0]
            chapters = raw.get("chapters") if isinstance(raw, dict) else None
            if isinstance(chapters, list):
                total_chapters += len(chapters)
            if book_id in seen_ids:
                raise ValueError(f"duplicate book id in series {series_id}: {book_id}")
            seen_ids.add(book_id)
            entry = {
                "id": book_id,
                "file": _rel(file_path, zl_data_dir),
                "sha256": _sha256_bytes(data),
                "size": len(data),
            }
            books.append(entry)
        missing = sorted(expected_ids - seen_ids)
        extra = sorted(seen_ids - expected_ids)
        if missing:
            raise ValueError(
                f"books-index entries missing from series files: {series_id}: "
                + ", ".join(missing)
            )
        if extra:
            raise ValueError(
                f"series files missing from books-index.json: {series_id}: "
                + ", ".join(extra)
            )
        if not books:
            continue
        books.sort(key=lambda item: item["id"])
        books_by_series[series_id] = books
        shard_obj = {
            "schema": MANIFEST_SCHEMA_VERSION,
            "series": series_id,
            "books": books,
        }
        payloads.append((series_id, shard_obj))

    for series_id, shard_obj in payloads:
        data = _dump_json_bytes(shard_obj)
        shards.append(
            {
                "series": series_id,
                "file": f"manifests/{series_id}.json",
                "sha256": _sha256_bytes(data),
                "size": len(data),
                "bookCount": len(shard_obj["books"]),
            }
        )
    shards.sort(key=lambda item: item["series"])
    return shards, payloads, books_by_series, total_chapters


def _collect_packs(zl_data_dir: str) -> list[dict]:
    manifest_path = os.path.join(zl_data_dir, "packs", "manifest.json")
    if not os.path.exists(manifest_path):
        return []
    packs_manifest = _read_json(manifest_path)
    result: list[dict] = []
    for pack in packs_manifest.get("packs") or []:
        parts = []
        for part in pack.get("parts") or []:
            zip_path = os.path.join(zl_data_dir, "packs", part.get("file", ""))
            if not part.get("file") or not os.path.exists(zip_path):
                raise ValueError(f"pack part missing: {zip_path}")
            with open(zip_path, "rb") as f:
                data = f.read()
            parts.append(
                {
                    "file": part["file"],
                    "sha256": _sha256_bytes(data),
                    "size": len(data),
                }
            )
        result.append({"id": pack.get("id"), "parts": parts})
    result.sort(key=lambda item: str(item.get("id")))
    return result


def _content_version(index_bytes: bytes, shards: list[dict], shard_payloads: list[tuple[str, dict]],
                     packs: list[dict]) -> str:
    core = {
        "index": {"sha256": _sha256_bytes(index_bytes), "size": len(index_bytes)},
        "shards": [
            {"series": series_id, "sha256": _sha256_bytes(_dump_json_bytes(obj)), "size": len(_dump_json_bytes(obj))}
            for series_id, obj in shard_payloads
        ],
        "shardsMeta": shards,
        "packs": packs,
    }
    canonical = json.dumps(core, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return _sha256_bytes(canonical)[:16]


def _next_version(prev_version: Any, changed: bool) -> int:
    try:
        prev = int(prev_version)
    except (TypeError, ValueError):
        prev = 0
    now = int(time.time())
    if not changed and prev > 0:
        return prev
    return max(now, prev + 1)


def build_release(zl_data_dir: str, site_root: str | None = None) -> dict:
    """Build release pointer, schema-2 manifest, shards and update packs manifest."""
    site_root = site_root or os.path.dirname(os.path.abspath(zl_data_dir))
    manifest_path = os.path.join(zl_data_dir, "manifest.json")
    packs_manifest_path = os.path.join(zl_data_dir, "packs", "manifest.json")
    index_path = os.path.join(zl_data_dir, "books-index.json")
    if not os.path.exists(index_path):
        raise FileNotFoundError(f"books-index.json not found: {index_path}")

    with open(index_path, "rb") as f:
        index_bytes = f.read()
    index_obj = json.loads(index_bytes.decode("utf-8"))
    old_manifest = _read_json(manifest_path) if os.path.exists(manifest_path) else {}
    shards, shard_payloads, _books_by_series, total_chapters = _collect_shards(zl_data_dir)
    packs = _collect_packs(zl_data_dir)
    data_version = _content_version(index_bytes, shards, shard_payloads, packs)
    changed = data_version != old_manifest.get("dataVersion")
    version = _next_version(old_manifest.get("version"), changed)

    # Write shards and the updated packs manifest first.  All hashes in the
    # release manifest are computed from the exact bytes on disk.
    for series_id, shard_obj in shard_payloads:
        shard_path = os.path.join(zl_data_dir, "manifests", f"{series_id}.json")
        _write_bytes(shard_path, _dump_json_bytes(shard_obj))

    packs_descriptor = None
    if os.path.exists(packs_manifest_path):
        packs_manifest = _read_json(packs_manifest_path)
        packs_manifest["version"] = version
        packs_manifest["dataVersion"] = data_version
        packs_bytes = _dump_json_bytes(packs_manifest)
        _write_bytes(packs_manifest_path, packs_bytes)
        packs_descriptor = {
            "manifest": "packs/manifest.json",
            "sha256": _sha256_bytes(packs_bytes),
            "size": len(packs_bytes),
        }

    manifest = {
        "schema": SCHEMA_VERSION,
        "version": version,
        "dataVersion": data_version,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "total_books": len(index_obj.get("books") or []),
        "total_chapters": total_chapters,
        "index": {
            "file": "books-index.json",
            "sha256": _sha256_bytes(index_bytes),
            "size": len(index_bytes),
        },
        "shards": shards,
        "packs": packs_descriptor,
    }
    manifest_bytes = _dump_json_bytes(manifest)
    _write_bytes(manifest_path, manifest_bytes)

    release = {
        "schema": 1,
        "dataVersion": data_version,
        "manifest": {
            "file": "zl-data/manifest.json",
            "sha256": _sha256_bytes(manifest_bytes),
            "size": len(manifest_bytes),
        },
    }
    release_bytes = _dump_json_bytes(release)
    _write_bytes(os.path.join(zl_data_dir, "release.json"), release_bytes)
    _write_bytes(os.path.join(site_root, "release.json"), release_bytes)
    return manifest


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description="Build zl-data release manifest")
    parser.add_argument("zl_data_dir", nargs="?", default="output/zl-data")
    parser.add_argument("--site-root", default=None)
    args = parser.parse_args()
    result = build_release(args.zl_data_dir, args.site_root)
    print(f"dataVersion={result['dataVersion']} version={result['version']} "
          f"books={result['total_books']} shards={len(result['shards'])}")
