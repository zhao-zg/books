"""Tests for Markdown chapter extraction and splitting."""

import os
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from process_ysz_books import (  # noqa: E402
    extract_markdown_chapter,
    split_markdown_into_chapters,
)


OUTLINE_DOC = """第十二篇　以基督为我们的期待
# 纲目
## 壹　神在祂的经纶里渴望…
### 一　祂是那灵
1　神在祂的救恩里，首先来成为肉体。
a　基督是神的具体化身
（一）　父、子、灵三一神
# 听抄
未经讲者审阅，仅供参考
本篇信息讲到神的经纶。
"""


INFO_DOC = """第一篇　雅各书所着重的─基督徒的完全（一）
# 信息
壹　雅各书所着重的─基督徒的完全
一　基督徒的完全
雅各书一章四节说，你们要完全，像你们的天父完全一样。
# 标语
一　基督徒的完全就是像神一样完全
"""


SIMPLE_CHAPTER_DOC = """# 第十篇凭灵祷告执行属灵、托付
## 壹　神渴望得着一班代求的人
一　祷告的职事
"""


MULTI_CHAPTER_DOC = """# 七十三殉道史
## 一、彼得被钉十字架
彼得被钉十字架。
## 二、保罗为主殉道
保罗在罗马殉道。
## 三、其他殉道者
众圣徒为主殉道。
"""


CHAPTER_H1_DOC = """# 第三章　瘸者得医
## 第三章　瘸者得医
一　瘸者得医
## 四章　完全得医治
"""


class ExtractMarkdownTest(unittest.TestCase):
    def test_outline_headings_are_rendered_as_markdown_levels(self):
        result = extract_markdown_chapter(OUTLINE_DOC)
        self.assertIsNotNone(result)
        self.assertEqual(result["title"], "第十二篇　以基督为我们的期待")
        content = result["content"]
        self.assertTrue(content.startswith("## 纲目\n"))
        self.assertIn("### 壹　神在祂的经纶里渴望…", content)
        self.assertIn("#### 一　祂是那灵", content)
        self.assertIn("##### 1　神在祂的救恩里，首先来成为肉体。", content)
        self.assertIn("###### a　基督是神的具体化身", content)
        self.assertIn("###### （一）　父、子、灵三一神", content)
        self.assertIn("## 听抄\n本篇信息讲到神的经纶。", content)
        self.assertNotIn("未经讲者审阅", content)
        self.assertNotIn("# 纲目", content.splitlines())
        self.assertNotIn("## 壹　", content.splitlines())

    def test_info_section_uses_heading_selection_from_plain_title(self):
        result = extract_markdown_chapter(INFO_DOC)
        self.assertIsNotNone(result)
        self.assertEqual(result["title"], "第一篇　雅各书所着重的─基督徒的完全（一）")
        content = result["content"]
        self.assertIn("## 信息\n", content)
        self.assertIn("### 壹　雅各书所着重的─基督徒的完全", content)
        self.assertIn("#### 一　基督徒的完全", content)
        self.assertIn("## 标语\n一　基督徒的完全就是像神一样完全", content)

    def test_h1_chapter_title_wins_and_unknown_sections_fall_back(self):
        result = extract_markdown_chapter(SIMPLE_CHAPTER_DOC)
        self.assertIsNotNone(result)
        self.assertEqual(result["title"], "第十篇凭灵祷告执行属灵、托付")
        content = result["content"]
        self.assertIn("## 壹　神渴望得着一班代求的人", content)
        self.assertNotIn("# 第十篇", content)

    def test_no_markdown_sections_falls_back_to_body_without_title(self):
        result = extract_markdown_chapter("五、说「阿们」\n正文段落。")
        self.assertIsNotNone(result)
        self.assertEqual(result["title"], "五、说「阿们」")
        self.assertEqual(result["content"], "正文段落。")

    def test_plain_numbered_body_is_not_promoted_in_other_sections(self):
        doc = """# 听抄
一　这里其实是正文
# 标语
一　这里也是正文
"""
        result = extract_markdown_chapter(doc)
        self.assertIsNotNone(result)
        self.assertIn("## 听抄\n一　这里其实是正文", result["content"])
        self.assertIn("## 标语\n一　这里也是正文", result["content"])

    def test_h1_article_title_wins_over_numbered_h2_subsections(self):
        doc = """# 操练灵：无愧的良心
## 1.操练有无愧的良心
## 2.要把神的话装进我们里面
"""
        result = extract_markdown_chapter(doc)
        self.assertIsNotNone(result)
        self.assertEqual(result["title"], "操练灵：无愧的良心")

    def test_true_chapter_h2_wins_over_series_h1(self):
        doc = """# 新约圣经导读
## 《马太福音》第一章
正文段落。
"""
        result = extract_markdown_chapter(doc)
        self.assertIsNotNone(result)
        self.assertEqual(result["title"], "《马太福音》第一章")

    def test_no_h1_title_comes_from_first_preamble_line(self):
        doc = """父母的交通：更新教养儿女的观念(上)
刘志雄 十二篮子
## 1、教养儿女不是苦差事
正文段落。
"""
        result = extract_markdown_chapter(doc)
        self.assertIsNotNone(result)
        self.assertEqual(result["title"], "父母的交通：更新教养儿女的观念(上)")

    def test_long_h2_chapter_summary_is_not_used_as_title(self):
        doc = """12 地方召会的意义、实行、与当前的光景
## 第五章论到在主恢复的实际召会生活中，现今的需要。第六章给我们看见神的喜悦。
正文段落。
"""
        result = extract_markdown_chapter(doc)
        self.assertIsNotNone(result)
        self.assertEqual(result["title"], "12 地方召会的意义、实行、与当前的光景")

    def test_titleless_outline_keeps_body_and_does_not_use_long_h2(self):
        doc = """# 读经
经文段落。
纲目
## 壹　“神爱世人，”—神亲自成了肉身，变成人的样式，到世间来与人同住，将神的爱表明出来，传扬出来。
## 贰　远离神的生活—13 节：
### 一　神就是爱。
"""
        result = extract_markdown_chapter(doc)
        self.assertIsNotNone(result)
        self.assertEqual(result["title"], "")
        self.assertIn("经文段落。", result["content"])
        self.assertIn("## 壹　", result["content"])

    def test_single_line_document_is_not_dropped(self):
        doc = "正文段落。第二句。"
        result = extract_markdown_chapter(doc)
        self.assertIsNotNone(result)
        self.assertEqual(result["title"], "")
        self.assertEqual(result["content"], doc)


class SplitMarkdownTest(unittest.TestCase):
    def test_chapter_h2_is_split_only_when_h1_is_a_book_title(self):
        chapters = split_markdown_into_chapters(MULTI_CHAPTER_DOC)
        self.assertEqual([c["title"] for c in chapters], [
            "彼得被钉十字架",
            "保罗为主殉道",
            "其他殉道者",
        ])
        self.assertEqual(chapters[0]["content"], "彼得被钉十字架。")

    def test_h2_chapter_titles_are_not_split_again(self):
        chapters = split_markdown_into_chapters(CHAPTER_H1_DOC)
        self.assertEqual(len(chapters), 1)
        self.assertIn("# 第三章", chapters[0]["content"])

    def test_outline_document_is_not_split_by_its_h2_headings(self):
        chapters = split_markdown_into_chapters(OUTLINE_DOC)
        self.assertEqual(len(chapters), 1)

    def test_plain_title_without_h1_does_not_trigger_h2_split(self):
        doc = "第十二篇　以基督为我们的期待\n## 一、彼得被钉十字架\n彼得被钉十字架。"
        chapters = split_markdown_into_chapters(doc)
        self.assertEqual(len(chapters), 1)

    def test_numbered_h1_is_a_chapter_title_not_a_book_title(self):
        doc = "# 1 神对家庭的旨意\n## 一、基督徒对婚姻的认识\n正文段落。"
        chapters = split_markdown_into_chapters(doc)
        self.assertEqual(len(chapters), 1)


if __name__ == "__main__":
    unittest.main()
