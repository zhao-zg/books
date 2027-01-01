"""信息拾遗：目录顺序、持久章号、正文补录与清明上河图出处。"""

import json
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from process_ysz_books import (  # noqa: E402
    _lookup_and_extract, assemble_books, build_content_lookup, parse_zo_index,
)
from ysz_to_md import build_all  # noqa: E402


class SyAutoTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.src = Path(tmp.name)
        toc = self.src / 'Zo.txt'
        toc.write_text('''-信息拾遗
--http://sy_auto-first-0.md 原书
--http://sy_auto-first-476.md 圣经电话号码
--滴灌牧养
---1调和的灵
----http://sy_dgmy/11.html 周一
----http://sy_dgmy/12.html 周二
--清明上河图
---旧约鸟瞰
----http://sy_qmsht.1-1.md 壹 引言
----贰 从亚当到挪亚
-----http://sy_qmsht.1-2-1.md 第一篇 创造
-----http://sy_qmsht.1-2-1a.md 第一篇 创造(出处)
-----http://sy_qmsht.1-2-2.md 第二篇 亚当
-----http://sy_qmsht.1-2-2a.md 第二篇 亚当(出处)
--基督徒的婚姻观
---http://sy_auto-first-717.md 01 关于婚姻的经节
---http://sy_auto-first-718.md 02 认识择配
---http://sy_auto-first-719.md 03 认识婚姻
--后续旧书
---http://old.md 旧章
''', encoding='utf-8')
        (self.src / '原稿.txt').write_text('''key=http://sy_auto-first-0.md
# 原书
旧正文
key=http://sy_qmsht.1-1.md
# 引言
引言正文
key=http://sy_qmsht.1-2-1.md
# 第一篇 创造
创造正文
key=http://sy_qmsht.1-2-1a.md
# 第一篇 创造
创造出处原文
key=http://sy_qmsht.1-2-2.md
# 第二篇 亚当
亚当正文
key=http://sy_qmsht.1-2-2a.md
# 第二篇 亚当
亚当出处原文
key=http://old.md
# 旧章
后续正文
''', encoding='utf-8')
        (self.src / '_sy_extra.txt').write_text('''key=http://sy_auto-first-476.md
# 圣经电话号码
第一条
key=http://sy_dgmy/11.html
日题一
周一内容
key=http://sy_dgmy/12.html
日题二
周二内容
key=http://sy_auto-first-717.md
# 关于婚姻的经节
经节正文
key=http://sy_auto-first-719.md
# 认识婚姻
第3篇正文
''', encoding='utf-8')
        self.skeleton = parse_zo_index(toc)
        self.lookup = build_content_lookup(self.src)

    def test_merged_and_promoted_preserve_chapter_numbers(self):
        for promote in (False, True):
            with self.subTest(promote=promote):
                series = assemble_books(self.skeleton, self.lookup, promote=promote)
                books = {b['id']: b for group in series.values() for b in group}
                intro = 'qmsht-intro-1' if promote else 'sy_auto-qmsht-intro-1'
                self.assertEqual(books[intro]['chapters'][0]['content'], '引言正文')
                volume = books['qmsht-001' if promote else 'sy_auto-002']
                self.assertEqual([c['number'] for c in volume['chapters']], [1, 3, 2, 4])
                for main, origin in zip(volume['chapters'][::2], volume['chapters'][1::2]):
                    self.assertEqual(origin['title'], main['title'] + '(出处)')
                    self.assertNotEqual(origin['content'], main['content'])
                self.assertEqual(books['sy_auto-002' if promote else 'sy_auto-003']['title'], '后续旧书')
                self.assertEqual(books['sy_auto-first-476']['title'], '圣经电话号码')
                days = books['sy_auto-dgmy']['chapters']
                self.assertEqual([d['title'] for d in days], ['第1周 调和的灵 · 周一', '第1周 调和的灵 · 周二'])
                self.assertEqual(days[0]['content'], '日题一\n周一内容')

    def test_both_indexes_match_book_and_missing_pages_have_no_placeholders(self):
        out = self.src / 'out'
        build_all(self.src, self.src, out, skip_bundled=True)
        def read(name):
            return json.loads((out / name).read_text(encoding='utf-8'))

        for entries in [read('books-index.json')['books'], read('sy_auto/index.json')]:
            books = {b['id']: b for b in entries}
            self.assertEqual(books['sy_auto-002']['chapter_order'], [1, 3, 2, 4])
            self.assertNotIn('chapter_order', books['sy_auto-dgmy'])
            self.assertNotIn('catalog_chapter_count', books['sy_auto-dgmy'])
            self.assertEqual(books['sy_auto-first-717']['chapter_order'], [1, 3])
            self.assertEqual(books['sy_auto-first-717']['chapter_count'], 2)
            self.assertEqual(books['sy_auto-first-717']['catalog_chapter_count'], 3)
        chapters = read('sy_auto/sy_auto-first-717.json')['chapters']
        self.assertEqual([(c['number'], c['content']) for c in chapters], [(1, '经节正文'), (3, '第3篇正文')])

    def test_filling_a_gap_preserves_routes_and_clears_partial_label(self):
        self.lookup['sy_auto-first-718.md'] = '# 认识择配\n第2篇正文'
        books = assemble_books(self.skeleton, self.lookup, promote=False)['sy_auto']
        book = next(b for b in books if b['id'] == 'sy_auto-first-717')
        self.assertNotIn('catalog_chapter_count', book)
        self.assertEqual([(c['number'], c['content']) for c in book['chapters']],
                         [(1, '经节正文'), (2, '第2篇正文'), (3, '第3篇正文')])

    def test_original_cache_overrides_supplement_and_aliases_require_all_parts(self):
        (self.src / 'A.txt').write_text('key=http://sy_dgmy/11.html\n原版正文', encoding='utf-8')
        self.assertEqual(build_content_lookup(self.src)['sy_dgmy/11.html'], '原版正文')
        key = 'sy_auto-first-706.md'
        pages = {f'mana.stmn1.com/books/1/1044-{n}.html': f'分段{n}\n全文{n}' for n in range(1, 5)}
        self.assertIsNone(_lookup_and_extract(key, pages))
        pages['mana.stmn1.com/books/1/1044-5.html'] = '分段5\n全文5'
        self.assertEqual(_lookup_and_extract(key, pages)['content'].count('全文'), 5)
        pages[key] = '# 原题\n原稿'
        self.assertEqual(_lookup_and_extract(key, pages)['content'], '原稿')

    def test_apk_restoration_preserves_old_routes(self):
        def group(title, numbers):
            return {'name': title, 'items': [
                {'url': f'http://sy_auto-first-{n}.md', 'title': str(n)} for n in numbers]}

        series = {'groups': [{'name': '结晶读经合辑', 'sub_groups': [
            {'name': '2 新约', 'sub_groups': [group('马可', [2710]),
                                            group('腓立比', range(2845, 2858))]}]}]}
        pages = {f'sy_auto-first-{n}.md': f'# 第{n}篇\n正文{n}'
                 for n in [2710, *range(2845, 2858)]}
        books = assemble_books({'series': {'sy_auto': series}}, pages, promote=False)['sy_auto']
        self.assertEqual([b['id'] for b in books], ['sy_auto-first-2710', 'sy_auto-001'])
        self.assertEqual([c['number'] for c in books[1]['chapters']], [*range(2, 14), 1])
        self.assertEqual(books[1]['chapters'][-1]['content'], '正文2857')

    def test_apk_originals_cover_missing_ranges(self):
        src = ROOT / 'resource' / 'ysz'
        for name, numbers in [('IW', range(296, 747)), ('TW', range(2708, 2857))]:
            lines = (src / f'apk_sy_{name}.txt').read_text(encoding='utf-8').splitlines()
            self.assertEqual([s for s in lines if s.startswith('key=')],
                             [f'key=http://sy_auto-first-{n}.md' for n in numbers])
        days = (src / 'apk_sy_HQ.txt').read_text(encoding='utf-8').splitlines()
        self.assertCountEqual([s for s in days if s.startswith('key=')],
                              [f'key=http://sy_dgmy/{w}{d}.html' for w in range(1, 49) for d in range(1, 7)])
