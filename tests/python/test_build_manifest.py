"""Contract tests for the content-addressed release manifest builder."""

import hashlib
import json
import os
import shutil
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from src.build_manifest import build_release  # noqa: E402


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _write_json(path: str, data) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)


class BuildManifestTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.site = self.tmp.name
        self.zl = os.path.join(self.site, "zl-data")
        _write_json(
            os.path.join(self.zl, "books-index.json"),
            {
                "version": 1,
                "series": [{"id": "s1", "name": "系列一"}],
                "books": [
                    {"id": "b1", "series": "s1", "title": "书1"},
                    {"id": "b2", "series": "s1", "title": "书2"},
                ],
            },
        )
        _write_json(
            os.path.join(self.zl, "s1", "b1.json"),
            {"id": "b1", "chapters": [{"title": "章一"}, {"title": "章二"}]},
        )
        _write_json(os.path.join(self.zl, "s1", "b2.json"), {"id": "b2", "chapters": []})
        os.makedirs(os.path.join(self.zl, "packs"), exist_ok=True)
        with open(os.path.join(self.zl, "packs", "s1-1.zip"), "wb") as f:
            f.write(b"fake-zip-part")
        _write_json(
            os.path.join(self.zl, "packs", "manifest.json"),
            {"packs": [{"id": "s1", "parts": [{"file": "s1-1.zip"}]}]},
        )
        self.b1_path = os.path.join(self.zl, "s1", "b1.json")
        self.b2_path = os.path.join(self.zl, "s1", "b2.json")

    def _read(self, rel: str):
        with open(os.path.join(self.zl, rel), "r", encoding="utf-8") as f:
            return json.load(f)

    def _read_bytes(self, rel: str) -> bytes:
        with open(os.path.join(self.zl, rel), "rb") as f:
            return f.read()

    def test_manifest_hash_chain_and_release_pointer(self):
        manifest = build_release(self.zl, self.site)

        self.assertEqual(manifest["schema"], 2)
        self.assertEqual(manifest["total_books"], 2)
        self.assertEqual(manifest["total_chapters"], 2)
        self.assertTrue(manifest["dataVersion"])
        index_bytes = self._read_bytes("books-index.json")
        self.assertEqual(manifest["index"]["sha256"], _sha(index_bytes))

        self.assertEqual(len(manifest["shards"]), 1)
        shard_desc = manifest["shards"][0]
        shard_path = os.path.join(self.zl, shard_desc["file"])
        shard_bytes = self._read_bytes(os.path.relpath(shard_path, self.zl).replace(os.sep, "/"))
        self.assertEqual(shard_desc["sha256"], _sha(shard_bytes))
        self.assertEqual(shard_desc["size"], len(shard_bytes))

        shard = self._read(shard_desc["file"])
        by_id = {book["id"]: book for book in shard["books"]}
        self.assertEqual(by_id["b1"]["sha256"], _sha(self._read_bytes("s1/b1.json")))
        self.assertEqual(by_id["b2"]["size"], os.path.getsize(self.b2_path))

        manifest_bytes = self._read_bytes("manifest.json")
        with open(os.path.join(self.site, "release.json"), "r", encoding="utf-8") as f:
            release = json.load(f)
        data_release = self._read("release.json")
        self.assertEqual(release, data_release)
        self.assertEqual(release["dataVersion"], manifest["dataVersion"])
        self.assertEqual(release["manifest"]["sha256"], _sha(manifest_bytes))

        packs_manifest = self._read("packs/manifest.json")
        self.assertEqual(packs_manifest["dataVersion"], manifest["dataVersion"])
        packs_desc = manifest["packs"]
        packs_bytes = self._read_bytes(packs_desc["manifest"])
        self.assertEqual(packs_desc["sha256"], _sha(packs_bytes))

    def test_data_version_changes_and_legacy_version_is_monotonic(self):
        first = build_release(self.zl, self.site)
        second = build_release(self.zl, self.site)
        self.assertEqual(first["dataVersion"], second["dataVersion"], "内容未变时版本必须稳定")
        self.assertEqual(first["version"], second["version"], "内容未变时旧客户端版本号保持稳定")

        with open(self.b2_path, "w", encoding="utf-8") as f:
            json.dump({"id": "b2", "chapters": [{"title": "新章节"}]}, f, ensure_ascii=False)
        third = build_release(self.zl, self.site)
        self.assertNotEqual(second["dataVersion"], third["dataVersion"])
        self.assertGreater(third["version"], second["version"], "旧客户端版本号必须单调递增")

    def test_pack_part_byte_change_invalidates_content_version(self):
        first = build_release(self.zl, self.site)
        with open(os.path.join(self.zl, "packs", "s1-1.zip"), "wb") as f:
            f.write(b"different-zip-part")
        second = build_release(self.zl, self.site)
        self.assertNotEqual(first["dataVersion"], second["dataVersion"])
        manifest = self._read("manifest.json")
        part = manifest["packs"]  # descriptor only; part hashes come from packs manifest
        self.assertIsNotNone(part)

    def test_missing_index_book_file_fails(self):
        os.remove(self.b2_path)
        with self.assertRaisesRegex(ValueError, "missing from series files"):
            build_release(self.zl, self.site)

    def test_extra_series_file_not_in_index_fails(self):
        _write_json(os.path.join(self.zl, "s1", "ghost.json"), {"id": "ghost"})
        with self.assertRaisesRegex(ValueError, "missing from books-index"):
            build_release(self.zl, self.site)

    def test_missing_downloadable_series_directory_fails(self):
        shutil.rmtree(os.path.join(self.zl, "s1"))
        with self.assertRaisesRegex(ValueError, "series directory missing for indexed books"):
            build_release(self.zl, self.site)

    def test_bundle_without_directory_is_allowed(self):
        index = self._read("books-index.json")
        index["series"].append({"id": "bundle", "name": "合集", "type": "bundle"})
        index["books"].append({"id": "bb1", "series": "bundle", "title": "合集书"})
        _write_json(os.path.join(self.zl, "books-index.json"), index)

        manifest = build_release(self.zl, self.site)
        self.assertEqual([s["series"] for s in manifest["shards"]], ["s1"])


if __name__ == "__main__":
    unittest.main()
