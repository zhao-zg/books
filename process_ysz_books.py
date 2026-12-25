#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
YSZ 书籍批量处理脚本
处理 resource/ysz/ 下 122 个 txt 文件缓存，
提取纯文本内容，输出结构化 JSON 到 resource/zl-ysz/。
"""

import hashlib
import os
import re
import json
import logging
import argparse
import shutil
from datetime import datetime, timezone, timedelta
from pathlib import Path
from typing import List, Dict, Optional, Tuple
from bs4 import BeautifulSoup, NavigableString

# ---------------------------------------------------------------------------
# 常量
# ---------------------------------------------------------------------------
BASE_DIR = Path(__file__).parent
DEFAULT_INPUT_DIR = BASE_DIR / 'resource' / 'ysz'
DEFAULT_OUTPUT_DIR = BASE_DIR / 'resource' / 'zl-ysz'

# 跳过的文件（圣经 + 目录索引）
SKIP_FILES = {'Zo.txt', 'CJ.txt', 'Y11.txt', 'DE.txt'}

# 敏感词替换规则
SENSITIVE_REPLACEMENTS = [
    ("李常受文集", "李文集"),
]

# 系列标题映射
SERIES_TITLE_MAP = {
    'books': '职事书报',
    'smdj8': '生命读经',
    'nee': '倪柝声文集',
    'lee8': '李文集',
    'sy_auto': '信息拾遗',
    'qmsht': '清明上河图',
    'zlt': '真理专題',
    'sjdy': '圣经导读',
    'zmxx': '姊妹们的学习课程',
    'hlpxl': '活力排训练',
    'qnqc': '青年成全',
    'qdzys': '全备真理福音系列',
    'dfnc': '对付主恢复中的难处',
    'sjzzz': '神建造中的柱子',
    'gjczl': '管家成全训练',
    'cddf': '姊妹成全-才德的妇人',
    'xpwy': '小排喂养',
    'smddz': '神命定之路',
    'sldx': '属灵短信',
    'bbjh': '擘饼聚会',
    'jksc': '健康生活操练',
    'hfqc': '恢复对主起初的爱',
    'wypl': '为主培育属灵后代',
    'cjxl': '成为系列',
    'smddsf': '生命读经示范',
    'xysl': '新耶路撒冷',
    'qcxl': '成全训练',
    'jczz': '基础造就',
    'slz': '十二篮子',
    'sldd': '属灵书报及导读',
    'hzjr': '这孩子将来如何',
    'jjzd': '结晶读经合辑',
    'xlxl': '新路实行成全训练',
    'sjrx': '神今日的行动',
    'jzjj': '极重要的经节',
    'qfsw': '区服事实务手册',
    'xlcl': '新路成全系列',
}

# 系列输出顺序（sy_auto 拆分后的新系列追加在后）
SERIES_ORDER = [
    'books', 'smdj8', 'nee', 'lee8',
    'zlt', 'sjdy', 'zmxx', 'hlpxl', 'qnqc', 'qdzys',
    'dfnc', 'sjzzz', 'gjczl', 'cddf', 'xpwy', 'smddz',
    'sldx', 'bbjh', 'jksc', 'hfqc', 'wypl', 'cjxl',
    'smddsf', 'xysl',
    'hzjr', 'xlxl', 'sjrx',
    'sy_auto',
]

# sy_auto 分组 → 独立系列 提升映射
# key: Zo.txt 中 "信息拾遗" 下的分组名称
# value: 提升后的 series_id（多个分组可映射到同一 series_id 以实现合并）
SY_AUTO_PROMOTE = {
    '真理专題': 'zlt',
    '圣经导读': 'sjdy',
    '新约圣经导读': 'sjdy',
    '姊妹们的学习课程': 'zmxx',
    '活力排的训练与实行': 'hlpxl',
    '活力排手册 约翰福音': 'hlpxl',
    '青年人的福音与成全': 'qnqc',
    '青少年的三件事': 'qnqc',
    '全备真理的鸟瞰─福音系列': 'qdzys',
    '对付主恢复中工作的各种难处': 'dfnc',
    '神建造中的柱子': 'sjzzz',
    '管家成全训练': 'gjczl',
    '姊妹成全聚会-才德的妇人': 'cddf',
    '小排喂养系列': 'xpwy',
    '神命定之路的实质（问答题）': 'smddz',
    '属灵短信': 'sldx',
    '擘饼聚会': 'bbjh',
    '健康生活操练': 'jksc',
    '恢复对主起初的爱': 'hfqc',
    '为主培育属灵后代': 'wypl',
    '成为系列': 'cjxl',
    '生命读经示范': 'smddsf',
    '新耶路撒冷的解释应用于寻求的信徒': 'xysl',
    # 合并小系列
    '牧养成全': 'qcxl',
    '牧养生活的建立': 'qcxl',
    '如何成全人': 'qcxl',
    '父母成全信息': 'qcxl',
    '家主成全及操练与课程': 'qcxl',
    '基础造就': 'jczz',
    '基督徒生活的基本要素': 'jczz',
    # 第二批提升
    '十二篮子': 'slz',
    '属灵书报及导读': 'sldd',
    '这孩子将来如何': 'hzjr',
    '结晶读经合辑': 'jjzd',
    '新路实行成全训练系列': 'xlxl',
    '神今日的行动': 'sjrx',
    '给寻求信徒之1000处极重要的经节': 'jzjj',
    '区服事实务手册': 'qfsw',
    '新路成全系列': 'xlcl',
    '清明上河图': 'qmsht',
}

# 需要拆分的 sy_auto 分组（每个 sub_group 独立成书，每个 item 独立成章）
# key: Zo.txt 中的分组名称
# value: dict with:
#   filter_origin: 是否过滤 (出处) 篇（仅清明上河图需要）
#   reserve_id: 是否在 sy_auto 中预留 id 位置（保持旧索引 id 不偏移）
#     清明上河图 = False：旧代码 qmsht 特判时未递增 book_num
#     其他 = True：旧代码中这些 group 走正常流程分配了 id
SPLIT_GROUPS = {
    '清明上河图': {'filter_origin': True, 'reserve_id': False},
    '结晶读经合辑': {'filter_origin': False, 'reserve_id': True},
    '属灵书报及导读': {'filter_origin': False, 'reserve_id': True},
    '十二篮子': {'filter_origin': False, 'reserve_id': True},
    '基础造就': {'filter_origin': False, 'reserve_id': True},
    '区服事实务手册': {'filter_origin': False, 'reserve_id': True},
    '给寻求信徒之1000处极重要的经节': {'filter_origin': False, 'reserve_id': True},
    '父母成全信息': {'filter_origin': False, 'reserve_id': True},
    '牧养成全': {'filter_origin': False, 'reserve_id': True},
    '管家成全训练': {'filter_origin': False, 'reserve_id': True},
    '新路成全系列': {'filter_origin': False, 'reserve_id': True},
}

# 系列名 → Zo.txt 中的名称
SERIES_ZO_NAMES = {
    '书报合辑': 'books',
    '生命读经': 'smdj8',
    '倪柝声文集': 'nee',
    '李文集': 'lee8',
    '信息拾遗': 'sy_auto',
}

logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s [%(levelname)s] %(message)s',
    datefmt='%H:%M:%S',
)
log = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# 工具函数
# ---------------------------------------------------------------------------

def sanitize_text(text: str) -> str:
    """替换敏感词汇"""
    for old, new in SENSITIVE_REPLACEMENTS:
        text = text.replace(old, new)
    return text


def clean_chapter_title(title: str) -> str:
    """清洗章节标题（仅针对标题字段，不影响正文 content）：
    1. 去掉 '读经' 前缀（保留经文内容，如 '读经："她寻找羊绒和麻…"' → '"她寻找羊绒和麻…"'）
    2. 去掉 '（注：…）' / '（来源：…）' / '（编者：…）' 等编者注括号片段
    3. 归一化中文顿号序号后的空白：如 '十九、 操练灵' → '十九、操练灵'；
       仅顿号分支——'第X篇/章/课' 与 '1.' 式数字序号后的空格保留原样
    """
    if not title:
        return title
    t = title.strip()
    # 去掉 '读经' 前缀（兼容 '读经：' '读经:' '读经 ' 等）
    t = re.sub(r'^读经\s*[:：]?\s*', '', t).strip()
    # 若清洗后为空（如原标题就是 '读经'），保留原文，避免产生空标题
    if not t:
        t = title.strip()
    # 去掉编者注括号（中文/英文括号包裹的 注/来源/编者 说明）
    t = re.sub(r'[（(](?:注|来源|编者)[：:][^（）()]*[）)]', '', t).strip()
    # 归一化序号标点后的空白（仅中文顿号分支）：
    # 如 '十九、 操练灵' → '十九、操练灵'，使构建产物标题与源目录（无多余空格）一致。
    # 注意：'第X篇/章/课' 与 '1.' 式数字序号后的空格不压缩——src 手工基准中
    # '第X篇 标题' 绝大多数带空格/全角空格（如 '第一篇　回到十字架罢'），保留原样
    # 避免 16892 条标题被统一压成紧凑格式（与现网风格不一致）。
    t = re.sub(r'^([一二三四五六七八九十百]+、)\s+', lambda m: m.group(1), t)
    return t


def natural_sort_key(s: str):
    """自然排序 key，使 '2' 排在 '10' 前面"""
    return [int(c) if c.isdigit() else c.lower()
            for c in re.split(r'(\d+)', str(s))]


def normalize_url(url: str) -> str:
    """归一化 URL：去除协议前缀，用于查找表匹配"""
    url = url.strip()
    for prefix in ('https://', 'http://'):
        if url.startswith(prefix):
            return url[len(prefix):]
    return url


def read_file(file_path: str) -> Optional[str]:
    """安全读取文件"""
    try:
        with open(file_path, 'r', encoding='utf-8', errors='replace') as f:
            return f.read()
    except Exception as e:
        log.warning(f"无法读取文件 {file_path}: {e}")
        return None


# ---------------------------------------------------------------------------
# Zo.txt 解析 — 构建主目录骨架
# ---------------------------------------------------------------------------

def parse_zo_line(line: str) -> Tuple[int, str]:
    """解析一行 Zo.txt，返回 (dash_count, content)"""
    m = re.match(r'^(-+)(.*)', line)
    if not m:
        return (0, '')
    dashes = len(m.group(1))
    content = m.group(2).strip()
    return (dashes, content)


def extract_books_category(line: str) -> Optional[Tuple[str, str]]:
    """从 books 系列分类行提取 (prefix, name)，如 '1000 福音类' → ('1', '福音类')"""
    m = re.match(r'^(\d+)\s+(.+)$', line)
    if m:
        num = m.group(1)
        name = m.group(2).strip()
        prefix = num[0]  # 首位数字即为 prefix
        return (prefix, name)
    return None


def make_book_url(url: str) -> str:
    """构建用于内容查找的 URL key（归一化）"""
    return normalize_url(url)


def parse_zo_index(zo_path: Path) -> Dict:
    """
    解析 Zo.txt，构建主目录骨架。
    返回结构:
    {
      'series': {
        'books': {
          'categories': [
            {
              'prefix': '1', 'name': '福音类',
              'books': [
                {
                  'title': '1001 到底有没有神',
                  'category': '福音类', 'category_prefix': '1',
                  'chapters': [{'url': '...', 'title': '...'}],
                  'links': [{'book_id': '2263', 'title': '...'}],
                }
              ]
            }
          ]
        },
        'smdj8': {
          'groups': [
            {
              'name': '创',
              'chapters': [{'url': '...', 'title': '...'}]
            }
          ]
        },
        'nee': {
          'groups': [
            {
              'name': '第一辑',
              'books': [
                {
                  'title': '第01册 灵修指微',
                  'chapters': [{'url': '...', 'title': '...'}]
                }
              ]
            }
          ]
        },
        ...
      }
    }
    """
    text = read_file(str(zo_path))
    if not text:
        log.error(f"无法读取 Zo.txt: {zo_path}")
        return {'series': {}}

    lines = text.split('\n')
    result = {'series': {}}

    current_series = None
    current_series_id = None
    # 对于 books: current_category
    current_category = None
    # 对于 nee/lee8: current_group (辑/年代)
    current_group = None
    # 当前书籍
    current_book = None

    for line_no, raw_line in enumerate(lines, 1):
        line = raw_line.rstrip()
        if not line:
            continue

        dash_count, content = parse_zo_line(line)
        if dash_count == 0:
            continue  # 首页 或空行

        # ----- Level 1: 系列 -----
        if dash_count == 1:
            series_id = SERIES_ZO_NAMES.get(content)
            if series_id:
                current_series_id = series_id
                if series_id == 'books':
                    result['series'][series_id] = {'categories': []}
                elif series_id in ('nee', 'lee8'):
                    result['series'][series_id] = {'groups': []}
                elif series_id == 'smdj8':
                    result['series'][series_id] = {'groups': []}
                elif series_id == 'sy_auto':
                    result['series'][series_id] = {'items': [], 'groups': []}
            else:
                current_series_id = None
            current_category = None
            current_group = None
            current_book = None
            continue

        if not current_series_id:
            continue

        # ----- Level 2: 分类 / 子组 -----
        if dash_count == 2:
            if current_series_id == 'books':
                cat_info = extract_books_category(content)
                if cat_info:
                    prefix, name = cat_info
                    current_category = {
                        'prefix': prefix,
                        'name': name,
                        'books': [],
                    }
                    result['series']['books']['categories'].append(current_category)
                else:
                    current_category = None
            elif current_series_id == 'sy_auto':
                # 可能是 http://title (说明文字), 独立条目 URL, 或子分组名
                if content.startswith('http://title'):
                    pass  # 说明文字，跳过
                elif re.match(r'https?://', content):
                    # 独立条目（如 sy_auto-first-N.md）
                    parts = content.split(' ', 1)
                    url = parts[0]
                    title = parts[1] if len(parts) > 1 else ''
                    result['series']['sy_auto']['items'].append({
                        'url': url,
                        'title': title,
                    })
                else:
                    # 子分组
                    current_group = {
                        'name': content,
                        'items': [],
                        'sub_groups': [],
                    }
                    result['series']['sy_auto']['groups'].append(current_group)
            elif current_series_id in ('nee', 'lee8', 'smdj8'):
                current_group = {
                    'name': content,
                    'books': [] if current_series_id == 'nee' else None,
                    'chapters': [] if current_series_id in ('smdj8',) else None,
                    'entries': [] if current_series_id == 'lee8' else None,
                }
                result['series'][current_series_id]['groups'].append(current_group)
            current_book = None
            continue

        # ----- Level 3: 书籍 / 条目 -----
        if dash_count == 3:
            if current_series_id == 'books':
                _parse_books_level3(content, current_category)
            elif current_series_id == 'smdj8':
                _parse_smdj8_level3(content, current_group)
            elif current_series_id == 'nee':
                _parse_nee_level3(content, current_group)
            elif current_series_id == 'lee8':
                _parse_lee8_level3(content, current_group)
            elif current_series_id == 'sy_auto':
                _parse_sy_auto_level3(content, current_group)
            current_book = None
            continue

        # ----- Level 4: 章节 URL / 子分组 -----
        if dash_count == 4:
            if current_series_id == 'books':
                _parse_books_level4(content, current_category)
            elif current_series_id == 'nee':
                _parse_nee_level4(content, current_group)
            elif current_series_id == 'sy_auto':
                _parse_sy_auto_level4(content, current_group)
            elif current_series_id == 'lee8':
                # 新版结构：level 4 可能是「册」/链接书/单页书/独立书名
                current_book = _parse_lee8_level4(content, current_group)
            continue

        # ----- Level 5: 子章节 URL -----
        if dash_count == 5:
            if current_series_id == 'books':
                _parse_books_level5(content, current_category)
            elif current_series_id == 'sy_auto':
                _parse_sy_auto_level5(content, current_group)
            elif current_series_id == 'lee8':
                current_book = _parse_lee8_level5(content, current_group, current_book)
            continue

        # ----- Level 6: 独立书的章节（lee8 新版结构）/ books 三级分组 -----
        if dash_count == 6:
            if current_series_id == 'lee8':
                _parse_lee8_level6(content, current_book)
            elif current_series_id == 'books':
                _parse_books_level6(content, current_category)
            continue

    # Debug: 打印骨架摘要
    for sid, sdata in result['series'].items():
        if sid == 'books':
            total_b = sum(len(c.get('books', [])) for c in sdata.get('categories', []))
            log.info(f"  {sid}: {len(sdata.get('categories', []))} 个分类, {total_b} 本书")
        elif sid in ('smdj8', 'nee'):
            total_b = 0
            for g in sdata.get('groups', []):
                if sid == 'nee':
                    total_b += len(g.get('books', []))
                else:
                    total_b += 1 if g.get('chapters') else 0
            log.info(f"  {sid}: {len(sdata.get('groups', []))} 个分组, {total_b} 本书")
        elif sid == 'lee8':
            total_e = sum(len(g.get('entries', [])) for g in sdata.get('groups', []))
            log.info(f"  {sid}: {len(sdata.get('groups', []))} 个分组, {total_e} 个条目")
        elif sid == 'sy_auto':
            promoted_groups = []
            remaining_groups = []
            for g in sdata.get('groups', []):
                if g['name'] in SY_AUTO_PROMOTE:
                    promoted_groups.append(g)
                else:
                    remaining_groups.append(g)
            promote_sids = set()
            for g in promoted_groups:
                promote_sids.add(SY_AUTO_PROMOTE[g['name']])
            log.info(f"  {sid}: {len(sdata.get('items', []))} 个独立条目, "
                     f"{len(sdata.get('groups', []))} 个分组 "
                     f"(提升 {len(promoted_groups)} 组 → {len(promote_sids)} 个新系列, "
                     f"保留 {len(remaining_groups)} 组)")

    return result


def _is_url(s: str) -> bool:
    return bool(re.match(r'https?://', s))


def _is_page_ref(s: str) -> bool:
    """页面引用：http(s) URL 或本地缓存页（如 local.3177.001.html）。

    3177 在神行动中的移民 的章节就是本地缓存页，旧逻辑只认 http:// 前缀，
    把这些行当成「卷名」丢掉了，整本书 0 章。
    """
    return _is_url(s) or bool(re.match(r'^local\.[^\s]+\.html?$', s, re.I))


def _split_url_title(content: str) -> Tuple[str, str]:
    """分割 'URL 标题' 格式"""
    parts = content.split(' ', 1)
    url = parts[0]
    title = parts[1].strip() if len(parts) > 1 else ''
    return url, title


def _parse_books_level3(content: str, category: Optional[dict]):
    """解析 books 系列 level 3（书籍条目）"""
    if not category:
        return
    if _is_url(content):
        # 单页书籍: ---http://mana.stmn1.com/books/1/1004.html 1004 有神
        url, title_part = _split_url_title(content)
        # title_part 格式: "1004 有神"
        m = re.match(r'^(\d+)\s+(.*)', title_part)
        if m:
            book_num = m.group(1)
            book_title = m.group(2)
        else:
            book_num = ''
            book_title = title_part
        book = {
            'book_num': book_num,
            'title': title_part or book_num,
            'category': category['name'],
            'category_prefix': category['prefix'],
            'chapters': [{'url': url, 'title': book_title or book_num}],
            'is_single_page': True,
        }
        category['books'].append(book)
    else:
        # 多章书籍: ---1001 到底有没有神
        m = re.match(r'^(\d+)\s+(.*)', content)
        if m:
            book_num = m.group(1)
            book_title = m.group(2)
        else:
            book_num = ''
            book_title = content
        book = {
            'book_num': book_num,
            'title': content,
            'category': category['name'],
            'category_prefix': category['prefix'],
            'chapters': [],
            'is_single_page': False,
        }
        category['books'].append(book)


def _parse_books_level4(content: str, category: Optional[dict]):
    """解析 books 系列 level 4（章节 URL 或书籍内子分组/卷名）"""
    if not category or not category['books']:
        return
    current_book = category['books'][-1]
    if content.startswith('http://title'):
        # 「http://title 耶利米书生命读经选读」是分组说明行，不是章节
        current_book['current_volume'] = content[len('http://title'):].strip()
        return
    if _is_page_ref(content.split(' ', 1)[0]):
        url, title = _split_url_title(content)
        current_book['chapters'].append({'url': url, 'title': title,
                                         'volume': current_book.get('current_volume')})
    else:
        # 书籍内子分组（如 "卷一 灵魂体的总论"），记录卷名，
        # 后续 level 5 的 URL 携带该卷名加入当前书
        current_book['current_volume'] = content


def _parse_books_level5(content: str, category: Optional[dict]):
    """解析 books 系列 level 5（子分组名 / 子分组下的章节 URL）"""
    if not category or not category['books']:
        return
    current_book = category['books'][-1]
    if content.startswith('http://title'):
        # 「http://title 耶利米书生命读经选读」是分组说明行，不是章节
        current_book['current_volume'] = content[len('http://title'):].strip()
        return
    if _is_page_ref(content.split(' ', 1)[0]):
        url, title = _split_url_title(content)
        current_book['chapters'].append({'url': url, 'title': title,
                                         'volume': current_book.get('current_volume')})
    else:
        # 更深一层的分组名（如「姊妹们在神经纶中的地位」），
        # 作为后续章节的卷/分组名（2293 正确的姊妹 就是这种结构）
        current_book['current_volume'] = content


def _parse_books_level6(content: str, category: Optional[dict]):
    """解析 books 系列 level 6（书 → 分组 → 分组 → 章节 URL）。

    目前只有「2293 正确的姊妹」用到：「---书名 / ----书名 / -----分组 / ------章节」，
    旧逻辑只处理到 level 5，导致整本书 0 章被丢弃。
    """
    if not category or not category['books']:
        return
    current_book = category['books'][-1]
    if content.startswith('http://title'):
        # 「http://title 耶利米书生命读经选读」是分组说明行，不是章节
        current_book['current_volume'] = content[len('http://title'):].strip()
        return
    if _is_page_ref(content.split(' ', 1)[0]):
        url, title = _split_url_title(content)
        current_book['chapters'].append({'url': url, 'title': title,
                                         'volume': current_book.get('current_volume')})


def _parse_smdj8_level3(content: str, group: Optional[dict]):
    """解析 smdj8 系列 level 3（章节 URL）"""
    if not group:
        return
    if group.get('chapters') is None:
        return
    if _is_url(content):
        url, title = _split_url_title(content)
        # 跳过导读 URL (four.soqimp.com)
        if 'four.soqimp.com' in url or 'soqimp.com' in url:
            return
        group['chapters'].append({'url': url, 'title': title})


def _parse_nee_level3(content: str, group: Optional[dict]):
    """解析 nee 系列 level 3（册/书籍）"""
    if not group:
        return
    if group.get('books') is None:
        return
    if _is_url(content):
        # 不太常见，但处理直接 URL
        pass
    else:
        # 书籍: ---第01册 灵修指微
        book = {
            'title': content,
            'chapters': [],
        }
        group['books'].append(book)


def _parse_nee_level4(content: str, group: Optional[dict]):
    """解析 nee 系列 level 4（章节 URL）"""
    if not group or not group.get('books'):
        return
    current_book = group['books'][-1]
    if _is_url(content):
        url, title = _split_url_title(content)
        current_book['chapters'].append({'url': url, 'title': title})


def _parse_lee8_level3(content: str, group: Optional[dict]):
    """解析 lee8 系列 level 3（条目）"""
    if not group:
        return
    if group.get('entries') is None:
        return
    if content.startswith('http://title'):
        # 年份分隔符: ---http://title 1950年
        parts = content.split(' ', 1)
        year = parts[1] if len(parts) > 1 else ''
        group['entries'].append({
            'type': 'year',
            'year': year,
        })
    elif content.startswith('link '):
        # 引用: ---link 2263 在乎灵不在乎仪文
        parts = content.split(' ', 2)
        book_id = parts[1] if len(parts) > 1 else ''
        title = parts[2] if len(parts) > 2 else ''
        group['entries'].append({
            'type': 'link',
            'book_id': book_id,
            'title': title.strip(),
        })
    elif _is_url(content):
        url, title = _split_url_title(content)
        group['entries'].append({
            'type': 'url',
            'url': url,
            'title': title,
        })


def _parse_lee8_level4(content: str, group: Optional[dict]) -> Optional[dict]:
    """解析 lee8 新版结构 level 4，同时可能是「册」、链接书、单页书或独立书名。

      ----第一册                        ← 册名
      ----link 2272 基督在信徒里面长大…  ← 链接到 books 系列
      ----http://lee-70-1-2 关于移民的交通 ← 单页书
      ----几项真理的陈明                 ← 独立书（章节在 level 5）
    """
    if not group or group.get('entries') is None:
        return None
    if content.startswith('http://title'):
        return None
    if re.match(r'^第[一二三四五六七八九十百]+册', content):
        return None                      # 册名：下一层的 level 5 才是书
    if content.startswith('link '):
        parts = content.split(' ', 2)
        group['entries'].append({
            'type': 'link5',             # 追加到末尾，保持既有 id 稳定
            'book_id': parts[1] if len(parts) > 1 else '',
            'title': (parts[2] if len(parts) > 2 else '').strip(),
        })
        return None
    if _is_url(content):
        url, title = _split_url_title(content)
        if title.strip() == '说明':
            return None
        entry = {
            'type': 'book', 'level': 4, 'title': title.strip(),
            'chapters': [{'url': url, 'title': title.strip()}],
        }
        group['entries'].append(entry)
        return entry
    if not content:
        return None
    entry = {'type': 'book', 'level': 4, 'title': content.strip(), 'chapters': []}
    group['entries'].append(entry)
    return entry


def _parse_lee8_level5(content: str, group: Optional[dict],
                       current_book: Optional[dict]) -> Optional[dict]:
    """解析 lee8 新版结构 level 5。

    两种上下文：
      - 父级是「册」：本层是书（链接书 / 单页书 / 独立书名），章节在 level 6；
      - 父级是书：本层是章节 URL（如 1970 年后结构）。
    返回新的「当前书」。
    """
    if not group or group.get('entries') is None:
        return current_book
    if content.startswith('http://title'):
        return current_book
    if content.startswith('link '):
        parts = content.split(' ', 2)
        group['entries'].append({
            'type': 'link5',
            'book_id': parts[1] if len(parts) > 1 else '',
            'title': (parts[2] if len(parts) > 2 else '').strip(),
        })
        return None
    if _is_url(content):
        url, title = _split_url_title(content)
        # 父级是书（level 4 建的书）→ 本页是该书的章节
        if current_book and current_book.get('level') == 4:
            if title.strip() != '说明':
                current_book.setdefault('chapters', []).append(
                    {'url': url, 'title': title.strip()})
            return current_book
        if title.strip() == '说明':
            return None
        entry = {
            'type': 'book', 'level': 5, 'title': title.strip(),
            'chapters': [{'url': url, 'title': title.strip()}],
        }
        group['entries'].append(entry)
        return entry
    if not content:
        return current_book
    entry = {'type': 'book', 'level': 5, 'title': content.strip(), 'chapters': []}
    group['entries'].append(entry)
    return entry


def _parse_lee8_level6(content: str, book: Optional[dict]) -> None:
    """解析 lee8 新版结构 level 6（独立书的章节 URL）。"""
    if not book or book.get('type') != 'book':
        return
    if content.startswith('http://title'):
        return  # 段首来源说明，非正文
    if not _is_url(content):
        return
    url, title = _split_url_title(content)
    book.setdefault('chapters', []).append({'url': url, 'title': title.strip()})


def _parse_sy_auto_level3(content: str, group: Optional[dict]):
    """解析 sy_auto 系列 level 3（子分组内的条目）"""
    if not group:
        return
    if _is_url(content):
        if content.startswith('http://title'):
            return  # 标题行，跳过
        url, title = _split_url_title(content)
        group['items'].append({'url': url, 'title': title})
    else:
        # 子子分组
        sub_group = {'name': content, 'items': []}
        group['sub_groups'].append(sub_group)


def _parse_sy_auto_level4(content: str, group: Optional[dict]):
    """解析 sy_auto 系列 level 4（子子分组内的条目）"""
    if not group:
        return
    if _is_url(content):
        if content.startswith('http://title'):
            return  # 标题行，跳过
        url, title = _split_url_title(content)
        # 添加到最近的子子分组
        if group['sub_groups']:
            group['sub_groups'][-1]['items'].append({'url': url, 'title': title})
        else:
            group['items'].append({'url': url, 'title': title})
    else:
        # 更深层的子分组（如结晶读经合辑的"01 创世纪结晶读经"）
        if group['sub_groups']:
            sub_group = {'name': content, 'items': []}
            group['sub_groups'][-1].setdefault('sub_groups', []).append(sub_group)


def _parse_sy_auto_level5(content: str, group: Optional[dict]):
    """解析 sy_auto 系列 level 5（深层嵌套条目）"""
    if not group:
        return
    if _is_url(content):
        if content.startswith('http://title'):
            return
        url, title = _split_url_title(content)
        # 添加到最近的子子分组的最近子分组
        if group['sub_groups']:
            last_sub = group['sub_groups'][-1]
            sub_subs = last_sub.get('sub_groups', [])
            if sub_subs:
                sub_subs[-1]['items'].append({'url': url, 'title': title})
            else:
                last_sub['items'].append({'url': url, 'title': title})
        else:
            group['items'].append({'url': url, 'title': title})


# ---------------------------------------------------------------------------
# 内容查找表 — 扫描 ysz 文件构建 URL→内容 映射
# ---------------------------------------------------------------------------

def build_content_lookup(input_dir: Path) -> Dict[str, str]:
    """
    扫描所有 ysz txt 文件（跳过 Zo.txt 和圣经文件），
    构建 URL → 原始内容（HTML/Markdown）查找表。
    key= 行分隔不同文档。
    """
    lookup = {}
    txt_files = sorted(input_dir.glob('*.txt'))
    skipped = 0

    for txt_file in txt_files:
        if txt_file.name in SKIP_FILES:
            skipped += 1
            continue

        text = read_file(str(txt_file))
        if not text:
            continue

        # 按 key= 行分割文档
        current_url = None
        current_lines = []

        for line in text.split('\n'):
            if line.startswith('key='):
                # 保存上一个文档
                if current_url and current_lines:
                    lookup[current_url] = '\n'.join(current_lines)
                # 开始新文档
                url = line[4:].strip()
                current_url = normalize_url(url)
                current_lines = []
            else:
                current_lines.append(line)

        # 保存最后一个文档
        if current_url and current_lines:
            lookup[current_url] = '\n'.join(current_lines)

    log.info(f"内容查找表: {len(lookup)} 个文档 (跳过 {skipped} 个文件)")
    return lookup


# ---------------------------------------------------------------------------
# HTML 内容提取 — 自动检测 DOM 结构
# ---------------------------------------------------------------------------

# epub 转换页段落类名（A0/A1/A2 标题，A3/A4/A7/A8 正文）
_EPUB_P_CLASS_RE = re.compile(r'^A\d$')

# 站点导航图标（不是正文插图）
_NAV_IMG_NAMES = {'home.png', 'prev.png', 'next.png', 'top.png', 'up.png', 'logo.png'}


def extract_html_chapter(html_text: str) -> Optional[dict]:
    """
    从 ysz HTML 文档提取章节信息。
    自动检测四种 DOM 结构并分发到对应提取器：
      1. smdj8 系列: <div id="tabcontent"> + <p class="AA/BB/...">
      2. nee 系列:   <header class="title"> + <section class="about">
      3. epub 转换页: <p class="A0/A1/A2/A3...">（李文集 lee-* 等）
      4. books 系列:  <header> + 嵌套 <div>
    如果内容不是 HTML（纯文本），则直接使用原始文本。
    返回 {'title': str, 'content': str} 或 None。
    """
    # 快速检测是否为纯文本（无 HTML 标签）
    if not re.search(r'<[a-zA-Z][^>]*>', html_text):
        # 纯文本内容，直接使用
        content = html_text.strip()
        if not content:
            return None
        # 提取第一行作为标题
        lines = content.split('\n')
        title = lines[0].strip() if lines else ''
        content = sanitize_text(content)
        return {'title': sanitize_text(title), 'content': content}

    try:
        soup = BeautifulSoup(html_text, 'html.parser')
    except Exception:
        return None

    # <br> 是源站的分段符（全库约 18 万个）：先转成换行，
    # 否则只含 <br> 分段的正文 div 会被 get_text() 压成一行（整卷一屏）。
    for br in soup.find_all('br'):
        br.replace_with(NavigableString('\n'))

    # 检测 smdj8: 有 <div id="tabcontent">
    if soup.find('div', id='tabcontent'):
        result = _extract_smdj8_chapter(soup)
        if result:
            return result

    # 检测 nee: 有 <header class="title">
    header_title = soup.find('header', class_='title')
    if header_title:
        result = _extract_nee_chapter(soup)
        if result:
            return result

    # 检测 epub 转 XHTML 的页面（李文集 lee-* 等）: <p class="A0/A1/A2/A3…">
    if soup.find('p', class_=_EPUB_P_CLASS_RE):
        result = _extract_epub_chapter(soup)
        if result:
            return result

    # 默认: books 系列
    result = _extract_books_chapter(soup)
    if result:
        return result

    # 回退: 块级页面（<h2> 小节 + <p> 正文，calibre / Word 导出）
    result = _extract_block_chapter(soup)
    if result:
        return result

    # 最后回退: 全文取文本（会带上 <title>，正常情况下不应走到这里）
    text = soup.get_text(separator='\n', strip=True)
    if text and len(text) > 5:
        lines = text.split('\n')
        title = lines[0].strip() if lines else ''
        content = sanitize_text(text)
        return {'title': sanitize_text(title), 'content': content}

    return None


# ---- 通用块级页面提取器（calibre / Word 导出）----

# 页面元信息与翻页导航行（不是正文）
_PAGE_META_RE = re.compile(
    r'^(?:书号|书名)\s*[：:]|^(?:回目录|返回目录|上一篇|下一篇|上一章|下一章|目录)$')


def _extract_block_chapter(soup) -> Optional[dict]:
    """通用块级页面：<h1~h6> 小节 + <p> 正文。

    典型来源（2293 正确的姊妹、3177 在神行动中的移民）：calibre / Word 导出的
    XHTML，没有 <div> 结构也没有 <header>，books 提取器拿不到内容，旧逻辑退化成
    soup.get_text()，于是 <title>、『书号：xxx』『回目录/上一篇』都混进正文，
    章节标题还变成『书名——分组丨分组』。
    """
    body = soup.find('body') or soup
    BLOCK_TAGS = {'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'li', 'pre'}

    blocks = []
    for el in body.find_all(lambda t: getattr(t, 'name', None) in BLOCK_TAGS):
        # 只取最内层块，避免容器重复输出
        if el.find(lambda t: getattr(t, 'name', None) in BLOCK_TAGS):
            continue
        text = re.sub(r'[ \t\r\f\v]+', ' ', el.get_text('', strip=False)).strip()
        if not text:
            continue
        cls = el.get('class') or []
        if any(c in ('Z0', 'B0') for c in cls):
            continue
        if _PAGE_META_RE.match(text):
            continue
        blocks.append((el.name, text))

    if not blocks:
        return None

    # 篇名：优先用页首连续两个标题里的第二个（第一个通常是分组名）；
    # 否则用 <title>（Word 导出的 <p> 篇名行后面会按重复剔除）
    title = ''
    skip_first_title = -1
    if len(blocks) >= 2 and blocks[0][0].startswith('h') and blocks[1][0].startswith('h'):
        title = blocks[1][1]
        skip_first_title = 1
    else:
        t = soup.find('title')
        if t:
            title = re.sub(r'\s+', ' ', t.get_text('', strip=False)).strip()
    # 「书名——分组丨篇名」只取篇名
    if '丨' in title:
        title = title.rsplit('丨', 1)[-1].strip()

    parts = []
    _norm = lambda s: re.sub(r'\s+', '', s)  # noqa: E731
    for idx, (name, text) in enumerate(blocks):
        if idx == skip_first_title:
            continue
        if name.startswith('h'):
            # 与篇名重复的标题不再重复输出
            if title and _norm(text) == _norm(title):
                continue
            parts.append(f"\n## {text}\n")
            continue
        # 正文首行与篇名重复（Word 导出的「第一章　xxx」行）
        if title and not parts and _norm(text) == _norm(title):
            continue
        _flush_text(text, parts)

    content = '\n'.join(parts).strip()
    if not content:
        return None
    return {
        'title': sanitize_text(title),
        'content': sanitize_text(content),
    }


# ---- books 系列提取器 ----

_QA_TITLE_RE = re.compile(r'^(第[一二三四五六七八九十百〇\d]+[问课篇章])\s+(.{20,})$')


def _split_header_title(header) -> Tuple[str, List[str]]:
    """拆解 <header> 里的章节标题，返回 (标题, 需回填正文的题干片段)。

    源站标题有三种写法：
      1) <div>第十六篇 第一个神人的生活</div>                 → 整段就是标题
      2) <div><div>第十四日</div><div>主的隐密处</div></div>       → 两段空格拼接
      3) <div><div>第二〇七问</div><div>长篇问题…</div></div>      → 前段是标题，后段是题干
    旧逻辑直接 get_text()，第 2 种会粘成「第十四日主的隐密处」，
    第 3 种会把整道题塞进标题（全库 1051 个章节标题超长）。
    """
    wrapper = header.find('div', recursive=False)
    kids = wrapper.find_all('div', recursive=False) if wrapper else []

    if len(kids) >= 2:
        texts = [re.sub(r'\s+', ' ', k.get_text('', strip=False)).strip() for k in kids]
        texts = [t for t in texts if t]
        if not texts:
            return '', []
        if any(len(t) > 34 for t in texts[1:]):
            return texts[0], texts[1:]
        return ' '.join(texts), []

    title = re.sub(r'\s+', ' ', header.get_text('', strip=False)).strip()
    return title, []


def _extract_books_chapter(soup) -> Optional[dict]:
    """books 系列: <header> 书名/章节标题 + 嵌套 div 正文"""
    book_name = ''
    chapter_title = ''
    headers = soup.find_all('header')
    if len(headers) >= 1:
        a_tag = headers[0].find('a')
        if a_tag:
            book_name = a_tag.get_text(strip=True)
        else:
            book_name = headers[0].get_text(strip=True)
    if len(headers) >= 2:
        chapter_title, _head_extra = _split_header_title(headers[1])
    else:
        _head_extra = []

    body = soup.find('body')
    if not body:
        return None

    # 问答/课题页的题干（原本被并进标题）作为首段放回正文
    content_parts = list(_head_extra)
    for child in body.children:
        if not hasattr(child, 'name'):
            continue
        if child.name != 'div':
            continue
        if child.find('header'):
            continue
        # 跳过「纯空导航」div：仅当直接子 <a> 全为空文本，
        # 且该 div 自身也不含任何实质文本时，才判定为导航占位跳过。
        # （注意：不能仅凭存在空 <a> 就跳过——正文 div 内也可能有
        #   空文本链接，如 <a class="btt up" href="#">，会误吞整章正文。）
        a_tags = child.find_all('a', recursive=False)
        if a_tags and all(not a.get_text(strip=True) for a in a_tags) \
                and not child.get_text(strip=True):
            continue
        _extract_content_div(child, content_parts)

    content = '\n'.join(content_parts).strip()
    if not content:
        return None

    content = sanitize_text(content)
    title = chapter_title or book_name
    # 无 <header> 的页面（Word/calibre 导出）：标题回退到 <title>
    if not title:
        t = soup.find('title')
        if t:
            title = re.sub(r'\s+', ' ', t.get_text('', strip=False)).strip()
    # <title> 形如「书名——分组丨篇名」时只取篇名
    if '丨' in title:
        title = title.rsplit('丨', 1)[-1].strip()

    _lines = content.split('\n')
    _norm = lambda s: re.sub(r'\s+', '', s)  # noqa: E731
    # 正文首行本身就是「第X篇/章 …」时，以它为准（Word 导出的 <title> 常写错）
    _CH_TITLE_RE = re.compile(r'^第[一二三四五六七八九十百\d]+[章篇节课]\s*')
    if _lines:
        first = _lines[0].strip()
        if _CH_TITLE_RE.match(first):
            if _norm(first) != _norm(title):
                title = first
            _lines = _lines[1:]
            content = '\n'.join(_lines).strip()
            if not content:
                return None
        elif title and _norm(_lines[0]) == _norm(title):
            # 正文首行与篇名重复时剔除
            content = '\n'.join(_lines[1:]).strip()
            if not content:
                return None
    return {
        'title': sanitize_text(title),
        'content': content,
    }


# 纲目层级 div：源站用 class="l1".."l6" 表示纲目缩进层级
_OUTLINE_LEVEL_RE = re.compile(r'^l([1-6])$')
# 纲目序号标记的结束标点（出现则视为正文而非序号）
_OUTLINE_PUNCT_RE = re.compile(r'[，。；：！？、）】」』》]')


def _img_placeholder(img) -> str:
    """图片占位文本。

    源站图片没有随文本缓存落盘（yzs 缓存只有 HTML），无法离线还原；
    至少标出「此处有图」和原始说明，避免插图章节只剩标题。
    """
    alt = (img.get('alt') or '').strip()
    src = (img.get('src') or '').strip()
    name = os.path.basename(src) if src else ''
    if name.lower() in _NAV_IMG_NAMES:
        return ''
    if alt in ('回首页', '上一页', '下一页', '目录', '返回'):
        return ''
    label = alt or name
    return f"[图：{label}]" if label else ''


def _is_nav_div(div) -> bool:
    """判断是否为上一章/下一章导航块。

    源站结构：<div id="chap2"><a class="prevNext link" …></a>　第一篇　<a …></a></div>
    只按 id 前缀 / prevNext 链接识别——正文小节标题里也可能出现
    「第一章…第十三章」，不能凭文字判定为导航。
    """
    if (div.get('id') or '').startswith('chap'):
        return True
    # 只看直接子链接：正文容器的深层可能也嵌着 prevNext 链接，
    # 用递归 find_all 会把整页正文误判为导航块。
    for a in div.find_all('a', recursive=False):
        if 'prevNext' in (a.get('class') or []):
            return True
    return False


def _own_text(node) -> str:
    """节点自身文本：含 span/b 等行内标签，排除子 div。

    旧实现只收集直接 NavigableString，会丢掉 <span>说明：</span> 这类行内文字。
    """
    chunks = []
    for child in node.children:
        if isinstance(child, NavigableString):
            chunks.append(str(child))
        elif getattr(child, 'name', None) and child.name != 'div':
            chunks.append(child.get_text('', strip=False))
    return ''.join(chunks)


def _flush_text(text: str, parts: list) -> None:
    """把文本按换行切成段落行（<br> 在解析阶段已转成 \\n）。

    同时剔除页面元信息/翻页导航行（书号：、书名：、回目录、上一篇…），
    这类行在 Word/calibre 导出的页面里常混在正文开头。
    """
    if not text:
        return
    for line in text.replace('\r\n', '\n').replace('\r', '\n').split('\n'):
        line = re.sub(r'[ \t\r\f\v]+', ' ', line).strip()
        if line and not _PAGE_META_RE.match(line):
            parts.append(line)


def _outline_level(div) -> int:
    """返回纲目层级（1-6），非纲目节点返回 0"""
    for cls in (div.get('class') or []):
        m = _OUTLINE_LEVEL_RE.match(cls)
        if m:
            return int(m.group(1))
    return 0


def _flush_outline_segs(segs: list, parts: list) -> None:
    """把单个纲目节点的片段合并为一行：短序号 + 正文"""
    segs = [s for s in segs if s]
    if not segs:
        return
    if len(segs) > 1 and len(segs[0]) <= 6 and not _OUTLINE_PUNCT_RE.search(segs[0]):
        line = segs[0] + ' ' + ' '.join(segs[1:])
    else:
        line = ' '.join(segs)
    line = line.strip()
    if line:
        parts.append(line)


def _flush_node(el, parts: list) -> None:
    """输出叶子节点的文本，并为其中的插图补占位行。"""
    _flush_text(el.get_text('', strip=False), parts)
    for img in el.find_all('img'):
        ph = _img_placeholder(img)
        if ph:
            parts.append(ph)


def _emit_outline_node(div, parts: list) -> None:
    """输出一个纲目节点（含嵌套层级）。

    源站结构：<div class="l2"><div>十</div><div>正文…</div></div>
    旧实现对该容器调用 get_text(strip=True)，会把整个纲目压成一行。
    """
    segs = []
    for sub in div.find_all('div', recursive=False):
        if _outline_level(sub):
            _flush_outline_segs(segs, parts)
            segs = []
            _emit_outline_node(sub, parts)
        else:
            _flush_text(sub.get_text('', strip=False), segs)
    _flush_outline_segs(segs, parts)


def _extract_content_div(div, parts: list):
    """
    从 books 系列正文 div 提取文本内容（递归下探，不再压平整棵子树）。

    带 id 的 <div id="1_xx"> 是小节标题（如"一 神的意义"、"宇宙有多大"）。
    处理策略：
    1. 纯标题型（直接文本短，无子 div）→ 输出 ## 标题
    2. 标题在子 div 内（无直接文本，子 div 文本短）→ 输出 ## 标题
    3. 纯正文型（无直接文本，子 div 文本长）→ 递归提取正文
    4. 混合型（直接文本 + 子 div 正文）→ 先提取直接文本作为正文，
       再递归子 div 提取后续内容（如 GM 的读经/背经 + 纲目结构）
    5. 纲目层级 div（class="l1".."l6"）→ 逐节点输出，序号与正文分行
    6. 纯导航 div（如 <div id="chap2">　第一篇　</div>）→ 跳过
    """
    inner_divs = div.find_all('div', recursive=False)
    initial_len = len(parts)

    # 导航块（id="chap2" / prevNext 链接）不作为正文
    if _is_nav_div(div):
        return

    # 叶子节点：整段文本按 <br>/换行切分（源站常用 <br> 分段）
    if not inner_divs:
        _flush_node(div, parts)
        return

    # 容器自身的直接文本（含 span 等行内标签，不含子 div），避免容器文字丢失
    _flush_text(_own_text(div), parts)

    for inner in inner_divs:
        # 纲目层级 div：逐节点输出
        if _outline_level(inner):
            _emit_outline_node(inner, parts)
            continue

        if _is_nav_div(inner):
            continue

        if inner.get('id'):
            # 带 id 的 div：根据结构分类处理
            # 获取直接文本（不包括子 div 文本，但含 span/b 行内文字）
            direct_text = _own_text(inner).strip()
            # 获取子 div
            sub_divs = inner.find_all('div', recursive=False)
            sub_text = ''
            for sd in sub_divs:
                sub_text += sd.get_text(strip=True) + ' '
            sub_text = sub_text.strip()

            if direct_text and not sub_divs:
                # 纯标题型：直接文本，无子 div → ## 标题
                if len(direct_text) < 100:
                    title_text = re.sub(r'\s+', ' ', direct_text)
                    parts.append(f"\n## {title_text}\n")
                else:
                    # 文本过长，可能不是标题而是正文（罕见）
                    _flush_text(direct_text, parts)
                continue

            if direct_text and sub_divs:
                # 混合型：直接文本 + 子 div 正文
                # 先输出直接文本作为正文段落
                _flush_text(direct_text, parts)
                # 再递归子 div 提取后续内容
                for sub in sub_divs:
                    _extract_content_div(sub, parts)
                continue

            if sub_divs:
                # 无直接文本，内容全在子 div 内
                if len(sub_text) < 100:
                    # 子 div 文本短 → 标题
                    title_text = re.sub(r'\s+', ' ', sub_text)
                    parts.append(f"\n## {title_text}\n")
                else:
                    # 子 div 文本长 → 递归正文
                    for sub in sub_divs:
                        _extract_content_div(sub, parts)
                continue

            # 无直接文本，无子 div → 空节点，跳过
            continue

        # 不带 id 的 div：递归下探（旧实现此处 get_text 压平整棵子树）
        if not inner.find_all('div', recursive=False):
            _flush_node(inner, parts)
        else:
            _extract_content_div(inner, parts)

    if len(parts) == initial_len:
        _flush_node(div, parts)


# ---- smdj8 系列提取器 ----

def _extract_smdj8_chapter(soup) -> Optional[dict]:
    """
    smdj8 系列 DOM 结构:
      <title>《书名》章节标题</title>
      <div id="tabcontent">
        <ul class="hidden">  ← 纲目（可选）
        <ul name="tabul">    ← 信息正文
          <li><div>
            <p class="text12_150">章节标题</p>
            <p class="AA">正文段落</p>
            <p class="YY">小节标题</p>
            <p class="ZZ">大节标题</p>
            <p class="BB">子标题</p>
            <p class="CC">子子标题</p>
            <p class="DD">细项</p>
            <p class="EE">细项</p>
          </div></li>
        </ul>
      </div>
    """
    # 从 <title> 提取标题
    title_tag = soup.find('title')
    full_title = title_tag.get_text(strip=True) if title_tag else ''
    # 去除书名号: 《创世记生命读经》第一篇 ... → 第一篇 ...
    chapter_title = re.sub(r'^《[^》]*》\s*', '', full_title).strip()

    # 从 <div id="tabcontent"> 提取正文
    tab_content = soup.find('div', id='tabcontent')
    if not tab_content:
        return None

    content_parts = []

    # 优先从 <ul name="tabul"> 提取信息正文
    tab_ul = tab_content.find('ul', attrs={'name': 'tabul'})
    if tab_ul:
        _extract_smdj8_ul(tab_ul, content_parts)
    else:
        # 回退: 从所有 <ul> 提取
        for ul in tab_content.find_all('ul', recursive=False):
            _extract_smdj8_ul(ul, content_parts)

    content = '\n'.join(content_parts).strip()
    if not content:
        return None

    content = sanitize_text(content)
    return {
        'title': sanitize_text(chapter_title) or sanitize_text(full_title),
        'content': content,
    }


def _extract_smdj8_ul(ul, parts: list):
    """从 smdj8 的 <ul> 提取正文段落"""
    for li in ul.find_all('li', recursive=False):
        div = li.find('div', recursive=False)
        if not div:
            continue
        for p_tag in div.find_all('p', recursive=False):
            cls = p_tag.get('class', [])
            # 跳过空段落和导航段落
            text = p_tag.get_text(strip=True)
            if not text:
                continue
            # 跳过 typ 类空段落
            if 'yp' in cls or 'text12_150' in cls:
                continue
            # 标题类段落: 作为 ## 小节标题插入（前端按 ## 识别为 heading）
            if any(c in cls for c in ('YY', 'ZZ', 'BB', 'CC', 'DD', 'EE',
                                       'text8', 'text7', 'text6')):
                text = re.sub(r'\s+', ' ', text)
                parts.append(f"\n## {text}\n")
            else:
                # 正文段落 (AA 等)
                text = re.sub(r'\s+', ' ', text)
                parts.append(text)


# ---- nee 系列提取器 ----

def _extract_nee_chapter(soup) -> Optional[dict]:
    """
    nee 系列 Bootstrap DOM 结构:
      <header class="title">
        <hgroup>
          <h1 class="side">书名</h1>
          <h2 class="side">章节标题</h2>
        </hgroup>
      </header>
      <section class="about">
        <ul class="container">
          <li>
            <blockquote class="b">
              <p class="AA">标题性段落</p>
              <h4>标题</h4>
            </blockquote>
            <blockquote class="c">
              <p class="AA">正文段落</p>
            </blockquote>
          </li>
        </ul>
      </section>
    """
    # 从 <h1 class="side"> 获取书名, <h2 class="side"> 获取章节标题
    h1 = soup.find('h1', class_='side')
    h2 = soup.find('h2', class_='side')
    book_name = h1.get_text(strip=True) if h1 else ''
    chapter_title = h2.get_text(strip=True) if h2 else ''

    # 从 <section class="about"> 提取正文
    about_section = soup.find('section', class_='about')
    if not about_section:
        return None

    content_parts = []
    # 提取所有 blockquote 内的内容
    for bq in about_section.find_all('blockquote'):
        # 提取 <p> 标签内容
        for p_tag in bq.find_all('p'):
            text = p_tag.get_text(strip=True)
            if not text:
                continue
            cls = p_tag.get('class', [])
            # BB 类通常是签名/日期，作为 ## 小标题
            if 'BB' in cls:
                text = re.sub(r'\s+', ' ', text)
                content_parts.append(f"\n## {text}\n")
            else:
                text = re.sub(r'\s+', ' ', text)
                content_parts.append(text)
        # 提取 <h4> 标签作为 ## 小节标题
        for h4_tag in bq.find_all('h4'):
            text = h4_tag.get_text(strip=True)
            if text:
                text = re.sub(r'\s+', ' ', text)
                content_parts.append(f"\n## {text}\n")

    # 回退: 如果 blockquote 内没有内容，提取所有 <p> 标签
    if not content_parts:
        for p_tag in about_section.find_all('p'):
            text = p_tag.get_text(strip=True)
            if text:
                text = re.sub(r'\s+', ' ', text)
                content_parts.append(text)

    content = '\n'.join(content_parts).strip()
    if not content:
        return None

    content = sanitize_text(content)
    title = chapter_title or book_name
    return {
        'title': sanitize_text(title),
        'content': content,
    }


# ---- epub 转 XHTML 提取器（李文集 lee-* 等）----

# 源站 epub 转换页的段落类名：A0/A1/A2 为标题，A3/A4/A7/A8 为正文
_EPUB_HEADING_CLASSES = {'A0', 'A1', 'A2'}


def _extract_epub_chapter(soup) -> Optional[dict]:
    """epub 转 XHTML 的页面：
      <h3>篇名</h3>
      <p class="A1">说明</p> / <p class="A2">壹　基督是什么</p>   ← 小节标题
      <p class="A3">正文段落</p> / <p class="A4|A8">读经：…</p> / <p class="A7">正文</p>

    旧逻辑落到 books 提取器（只认 <header>+<div>），小节标题被当成普通段落，
    整篇没有层级。此处按 A0/A1/A2 → ## 标题、其余 → 段落还原结构。
    """
    body = soup.find('body') or soup

    # 篇名：首个 h1~h3（通常在 <h3><a>篇名</a></h3>）
    title = ''
    for h in body.find_all(['h1', 'h2', 'h3', 'h4']):
        t = re.sub(r'\s+', ' ', h.get_text('', strip=False)).strip()
        if t:
            title = t
            break

    # 无 h1~h4 的页面：首个 A0/A1/A2 块就是篇名（如 <p class="A1">第一章 人内里的诸部分</p>）
    if not title:
        first_block = body.find(['p', 'li'])
        if first_block is not None and any(
                c in _EPUB_HEADING_CLASSES for c in (first_block.get('class') or [])):
            title = re.sub(r'\s+', ' ', first_block.get_text('', strip=False)).strip()

    BLOCK_TAGS = {'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'li', 'dt', 'dd'}
    parts = []

    def _walk(node):
        for child in node.children:
            name = getattr(child, 'name', None)
            if not name:
                continue
            if name in BLOCK_TAGS:
                # 容器（内含块级子节点）：递归，自身文字交由子节点输出
                if child.find(lambda t: t.name in BLOCK_TAGS):
                    _walk(child)
                    continue
                _emit_block(child)
            elif name in ('div', 'section', 'article', 'blockquote', 'table', 'ul', 'ol'):
                _walk(child)
            elif name == 'img':
                ph = _img_placeholder(child)
                if ph:
                    parts.append(ph)

    def _emit_block(el):
        text = el.get_text('', strip=False)
        placeholder = _img_placeholder(el)
        cls = (el.get('class') or [])
        is_heading = el.name in ('h1', 'h2', 'h3', 'h4', 'h5', 'h6') \
            or any(c in _EPUB_HEADING_CLASSES for c in cls)
        if is_heading:
            t = re.sub(r'\s+', ' ', text).strip()
            # 篇名标题已在页面顶部展示，正文里不再重复
            if t and t != title:
                parts.append(f"\n## {t}\n")
        else:
            _flush_text(text, parts)
        if placeholder:
            parts.append(placeholder)

    _walk(body)

    content = '\n'.join(parts).strip()
    if not content:
        return None
    content = sanitize_text(content)
    return {
        'title': sanitize_text(title),
        'content': content,
    }


# ---------------------------------------------------------------------------
# Markdown 内容提取
# ---------------------------------------------------------------------------

def _strip_chapter_prefix(title: str) -> str:
    """去掉章节标题的序号前缀。

    匹配以下模式（序号后跟中文顿号、点号、冒号或空格）：
      "1、..." / "1. ..." / "1: ..." / "1 ..." / "一、..." / "十二、..."
    """
    t = title.strip()
    # 中文数字序号：一、十二、等
    t = re.sub(r'^[一二三四五六七八九十百千]+[、.．：:\s]+', '', t)
    # 阿拉伯数字序号：1、12. 等
    t = re.sub(r'^\d+[、.．：:\s]+', '', t)
    return t.strip()


_MD_SECTION_LABELS = {'纲目', '听抄', '信息', '标语'}
_MD_PLAIN_HEADING_LABELS = {'纲目', '信息'}
_MD_SECTION_SPACE_RE = re.compile(r'[\s\u3000]+')
_MD_CHAPTER_TITLE_RE = re.compile(
    r'^(?:第[零〇一二三四五六七八九十百千万两廿卅\d]+[章篇课回]'
    r'|[零〇一二三四五六七八九十百千万两廿卅壹贰叁肆伍陆柒捌玖拾]+[、.．：:]'
    r'|\d+[\u3000\s]+|\d+\s*[、.．：:])'
)
_MD_CHAPTER_H2_RE = re.compile(
    r'^(?:第[零〇一二三四五六七八九十百千万两廿卅\d]+[章篇课回]'
    r'|[零〇一二三四五六七八九十百千万两廿卅壹贰叁肆伍陆柒捌玖拾]+[、.．：:]'
    r'|\d+[\u3000\s]+|\d+\s*[、.．：:])'
)
_MD_TRUE_CHAPTER_H2_RE = re.compile(
    r'^(?:《[^》]+》\s*)?第[零〇一二三四五六七八九十百千万两廿卅\d]+[章篇课回]'
)


def _md_section_label(name: str) -> str:
    """把 ``# 标　语`` 等顶级段落名归一化为已知段落名；未知返回空串。"""
    key = _MD_SECTION_SPACE_RE.sub('', name or '')
    return key if key in _MD_SECTION_LABELS else ''


def _md_title_is_structure(text: str) -> bool:
    """判断 h1 是否只是段落名/容器名，而不是文章或章节标题。"""
    t = (text or '').strip()
    if not t:
        return False
    if _md_section_label(t):
        return True
    if t.startswith(('读经', '经文', '职事信息摘录')) or t.endswith(('：', ':')):
        return True
    return bool(re.match(r'^第[零〇一二三四五六七八九十百千万两廿卅\d]+部分', t))


def _md_is_title_like(text: str) -> bool:
    """判断一段显式标题文本是否像篇题，而不是长正文/引用。"""
    t = (text or '').strip()
    if not t or len(t) > 100 or '。' in t:
        return False
    return not t.startswith(('读经', '经文', '答：', '问：'))


def _md_plain_title_line(lines: List[str]) -> str:
    """从标题前置区选出一行最像篇题的纯文本。"""
    for line in lines:
        if _md_is_title_like(line):
            return line.strip()
    return ''


def _md_heading(level: int, text: str) -> str:
    """生成 Markdown 标题行，统一处理无意义空白和『─引用经文』后缀。"""
    # 保留源站用于分隔标题序号的 U+3000 全角空格，只压缩行内 ASCII 空白。
    text = re.sub(r'[ \t]+', ' ', text.strip())
    text = re.sub(r'─引用经文$', '', text).strip()
    if not text:
        return ''
    level = max(2, min(6, level))
    return f"{'#' * level} {text}"


def _md_plain_heading_level(text: str) -> int:
    """识别源站纲目/信息正文里没有 # 前缀、但实际是标题的层级行。

    源站使用全角空格区分“标题序号”和普通段落起始：
      ``壹　...``（章纲）→ h3，``一　...``（大点）→ h4，
      ``1　...`` → h5，``a　...`` / ``(一)`` / ``㈠`` → h6。
    这里只匹配以标题序号 + 全角空格（或空白）开头的行，避免把正文段落
    误认成标题。
    """
    t = text.lstrip()
    if re.match(r'^[（(]?[一二三四五六七八九十百]+[)）]', t):
        return 6
    if re.match(r'^[㈠-㈩⑴-⒑]', t):
        return 6
    if re.match(r'^[a-zA-Z][\u3000\s]', t):
        return 6
    if re.match(r'^\d+[\u3000\s]', t):
        return 5
    if re.match(r'^[一二三四五六七八九十百]+[\u3000\s]', t):
        return 4
    if re.match(r'^[壹贰叁肆伍陆柒捌玖拾]+[\u3000\s]', t):
        return 3
    return 0


def _md_outline_line(line: str, allow_plain_heading: bool = True) -> str:
    """输出段落中的一行：按需提升纯文本标题，正文原样保留。"""
    stripped = line.strip()
    if not stripped:
        return ''
    m = re.match(r'^(#{2,6})\s+(.*)$', stripped)
    if m:
        # 顶级段落是 ``## 纲目``，源文件里的 ``##`` 应再降一级。
        return _md_heading(len(m.group(1)) + 1, m.group(2))
    if allow_plain_heading:
        level = _md_plain_heading_level(stripped)
        if level:
            return _md_heading(level, stripped)
    return re.sub(r'─引用经文$', '', stripped).strip()


def split_markdown_into_chapters(md_text: str) -> List[dict]:
    """将包含多个 ## 小节的 Markdown 文档拆分为多个章节。

    每个以 ``## `` 开头的行作为章节分隔点，其后的正文（直到下一个 ## ）
    合并为该章节的 content。## 行之前的文本（如 # 序言、说明文字）
    归入第一个章节的 content 前部。

    返回 [{'title': str, 'content': str}, ...]；若无 ## 则返回单章回退。
    """
    if not md_text or not md_text.strip():
        return []

    lines = md_text.strip().split('\n')

    # 收集所有 ## 行的位置
    h2_indices = []
    h2_texts = []
    for i, line in enumerate(lines):
        if line.strip().startswith('## '):
            h2_indices.append(i)
            h2_texts.append(line.strip()[3:].strip())

    # 无 ## → 回退为单章
    if not h2_indices:
        return [{
            'title': '',
            'content': sanitize_text(md_text.strip()),
        }]

    # 只有“书名/篇名式 h1 + 真正的章标题式 h2”才拆分。
    # 例：73 殉道史（# 七十三殉道史 + ## 一、彼得…）应拆成 73 章；
    #     2857/2922（第一行是纯文本篇题，# 纲目 下的 ## 壹/贰 是纲目）
    #     不能按 ## 拆章；1771（# 第十篇… 已是章标题）也不能拆。
    first_h1 = ''
    for line in lines:
        stripped = line.strip()
        if stripped.startswith('# '):
            first_h1 = stripped[2:].strip()
            break
    chapter_h2_count = sum(1 for t in h2_texts if _MD_CHAPTER_H2_RE.match(t))
    should_split = bool(first_h1) and not _md_section_label(first_h1) \
        and not _MD_CHAPTER_TITLE_RE.match(first_h1) \
        and chapter_h2_count * 2 >= len(h2_texts)
    if not should_split:
        return [{
            'title': '',
            'content': sanitize_text(md_text.strip()),
        }]

    chapters = []

    # ## 之前的 preamble（# 标题、序言等）归入第一章前部
    preamble_lines = lines[:h2_indices[0]]
    preamble = '\n'.join(preamble_lines).strip()
    # 去掉 # 标题行本身（书名），保留其余说明文字
    if preamble:
        preamble_body = []
        for pl in preamble_lines:
            ps = pl.strip()
            if ps.startswith('# ') and not ps.startswith('## '):
                continue  # 跳过书名 # 行
            preamble_body.append(pl)
        preamble = '\n'.join(preamble_body).strip()

    for idx, h2_line_idx in enumerate(h2_indices):
        raw_title = lines[h2_line_idx].strip()[3:].strip()  # 去掉 "## "
        title = _strip_chapter_prefix(raw_title)

        content_start = h2_line_idx + 1
        content_end = h2_indices[idx + 1] if idx + 1 < len(h2_indices) else len(lines)
        body_lines = lines[content_start:content_end]
        body = '\n'.join(body_lines).strip()

        # 第一章前面加上 preamble（序言等）
        if idx == 0 and preamble:
            body = f"{preamble}\n\n{body}".strip()

        content = sanitize_text(body)
        if not content:
            content = sanitize_text(preamble) if idx == 0 else ''
        if not title and not content:
            continue

        chapters.append({
            'title': sanitize_text(title) if title else '',
            'content': content,
        })

    return chapters


def extract_markdown_chapter(md_text: str) -> Optional[dict]:
    """
    从 ysz Markdown 文档提取内容。
    按 # 纲目、# 听抄、# 信息、# 标语 分割；段落内各级标题转为
    可直接被 Markdown 渲染器识别的 heading。
    标题选择启发式：章序号式 h1、真正的 h2 章标题、非结构 h1、
    标题前区（首个 # 之前）的章节式行/普通篇题依次优先；
    长正文和容器式 h1（如“读经”“第X部分”）不会当篇题。
    """
    if not md_text or not md_text.strip():
        return None

    lines = md_text.strip().split('\n')

    # 标题前置区：首个 Markdown 标题之前。标题通常位于此处，不能把正文首行
    # 误当成篇题（例如 995 的正文第一行“第一章题到…”）。
    heading_re = re.compile(r'^#{1,6}\s+')
    preamble_lines = []
    for line in lines:
        stripped = line.strip()
        if heading_re.match(stripped):
            break
        if stripped:
            preamble_lines.append(stripped)

    # 提取标题：优先从 ## 行获取，回退到 # 行；另记录前置区的纯文本行。
    h1_title = ''
    h2_titles = []
    for line in lines:
        stripped = line.strip()
        if stripped.startswith('# ') and not h1_title:
            h1_title = re.sub(r'^#+\s*', '', stripped).strip()
        elif stripped.startswith('## '):
            h2_text = re.sub(r'^#+\s*', '', stripped).strip()
            # 过滤掉纯功能性标题（如【本章思路】）
            if not h2_text.startswith('【'):
                h2_titles.append(h2_text)
    plain_first_line = preamble_lines[0] if preamble_lines else ''
    plain_chapter_title = next(
        (
            line for line in preamble_lines
            if _MD_CHAPTER_TITLE_RE.match(line) and _md_is_title_like(line)
        ),
        '',
    )
    plain_title_line = _md_plain_title_line(preamble_lines)

    # 标题选择：
    #   a) h1 自身是章序号标题（1771 的 # 第十篇…、1900 的 # 第三章…）；
    #   b) ## 是真正的第X章/篇/课标题时优先（如 # 新约圣经导读 +
    #      ## 《马太福音》第一章，以及 # (附篇三) + ## 第廿八课）；
    #   c) 否则 h1 不是段落/容器名时以 h1 为篇题（157/158/43 等）；
    #   d) 再回退到前置区纯文本标题，最后才是 ## 或首行。
    h2_chapter_title = next(
        (
            t for t in h2_titles
            if _MD_TRUE_CHAPTER_H2_RE.match(t) and _md_is_title_like(t)
        ),
        '',
    )
    h1_is_structure = _md_title_is_structure(h1_title)
    if h1_title and _MD_CHAPTER_TITLE_RE.match(h1_title):
        title = h1_title
    elif h2_chapter_title:
        title = h2_chapter_title
    elif h1_title and not h1_is_structure:
        title = h1_title
    elif plain_chapter_title:
        title = plain_chapter_title
    elif plain_title_line:
        title = plain_title_line
    elif h1_title:
        # 有 h1 但只是“读经”、段落容器等结构名时，不用后续纲目 h2 当篇题。
        title = ''
    else:
        # 找不到篇题时保持为空，由上层用 Zo.txt 目录标题回退；
        # 不能把无标题文档的长 h2 纲目或正文首行当标题。
        title = next((t for t in h2_titles if _md_is_title_like(t)), '')

    # 分割 sections（保留源顺序；只输出可识别的段落）
    sections = []
    current = {'name': '_header', 'label': '', 'lines': []}

    for line in lines:
        stripped = line.strip()
        if stripped.startswith('# '):
            sections.append(current)
            section_name = re.sub(r'─引用经文$', '', stripped[2:].strip())
            current = {
                'name': section_name,
                'label': _md_section_label(section_name),
                'lines': [],
            }
        else:
            current['lines'].append(line)
    sections.append(current)

    # 组装内容
    content_parts = []

    for section in sections:
        label = section['label']
        if not label:
            continue
        allow_plain_heading = label in _MD_PLAIN_HEADING_LABELS
        body_lines = []
        for line in section['lines']:
            rendered = _md_outline_line(
                line,
                allow_plain_heading=allow_plain_heading,
            )
            if rendered:
                body_lines.append(rendered)
        body = '\n'.join(body_lines).strip()
        if not body:
            continue
        if label == '听抄':
            # 去除开头的说明文字
            body = re.sub(r'^未经讲者审阅[^\n]*\n?', '', body)
        if body:
            content_parts.append(f"## {label}\n{body}")

    # 如果没有识别到任何 section，使用全部文本
    if not content_parts:
        # 跳过标题行（第一行通常是书名/章节标题）
        # "读经" 是经文引用，属于正文内容而非标题：
        # 去掉 # 标记，按正文段落输出；其他 # 标题保持原样不动。
        body_lines = []
        # 只有一行时它本身就是正文（例如 1561 的独段短文），不能按标题跳过。
        has_title_and_body = sum(1 for line in lines if line.strip()) > 1
        fallback_lines = lines[1:] if has_title_and_body else lines
        for line in fallback_lines:
            stripped = line.strip()
            if stripped.startswith('# ') and not stripped.startswith('## '):
                heading_text = stripped[2:].strip()
                if heading_text.startswith('读经'):
                    body_lines.append(heading_text)
                else:
                    body_lines.append(line)
            else:
                body_lines.append(line)
        full_text = '\n'.join(body_lines).strip()
        if full_text:
            content_parts.append(full_text)

    content = '\n'.join(content_parts).strip()
    if not content:
        return None

    content = sanitize_text(content)

    return {
        'title': sanitize_text(title) if title else '',
        'content': content,
    }


# ---------------------------------------------------------------------------
# 组装书籍 — 骨架与查找表合并
# ---------------------------------------------------------------------------

def assemble_books(skeleton: Dict, lookup: Dict[str, str],
                   verbose: bool = False,
                   promote: bool = True) -> Dict[str, List[dict]]:
    """
    将骨架数据与内容查找表合并，组装最终的书籍数据。
    返回 {series_id: [book_dict, ...]}
    
    promote: 是否将 sy_auto 下的分组提升为独立系列（默认 True 保持向后兼容）。
             设为 False 时，所有分组保留在 sy_auto 中，以 category 字段区分子分组。
    """
    all_books = {}

    series_data = skeleton.get('series', {})

    # ----- books 系列 -----
    if 'books' in series_data:
        all_books['books'] = _assemble_books_series(series_data['books'], lookup, verbose)

    # ----- smdj8 系列 -----
    if 'smdj8' in series_data:
        all_books['smdj8'] = _assemble_smdj8_series(series_data['smdj8'], lookup, verbose)

    # ----- nee 系列 -----
    if 'nee' in series_data:
        all_books['nee'] = _assemble_nee_series(series_data['nee'], lookup, verbose)

    # ----- lee8 系列 -----
    if 'lee8' in series_data:
        all_books['lee8'] = _assemble_lee8_series(series_data['lee8'], lookup, verbose, all_books.get('books', []))

    # ----- sy_auto 系列（含拆分）-----
    if 'sy_auto' in series_data:
        sy_result = _assemble_sy_auto_series(series_data['sy_auto'], lookup, verbose, promote=promote)
        all_books.update(sy_result)

    return all_books


def _lookup_and_extract(url: str, lookup: Dict[str, str], is_markdown: bool = False) -> Optional[dict]:
    """从查找表中获取内容并提取"""
    key = normalize_url(url)
    raw = lookup.get(key)
    if not raw:
        return None
    if is_markdown or key.endswith('.md'):
        return extract_markdown_chapter(raw)
    else:
        return extract_html_chapter(raw)


def _assemble_books_series(data: dict, lookup: dict, verbose: bool) -> List[dict]:
    """组装 books 系列"""
    books = []
    for cat in data.get('categories', []):
        cat_name = cat['name']
        cat_prefix = cat['prefix']
        for book_info in cat.get('books', []):
            book_num = book_info.get('book_num', '')
            book_title = book_info.get('title', '')
            chapters_raw = book_info.get('chapters', [])

            # 提取章节内容
            chapters = []
            for i, ch in enumerate(chapters_raw, 1):
                extracted = _lookup_and_extract(ch['url'], lookup)
                if extracted:
                    chapters.append({
                        'number': len(chapters) + 1,
                        'title': extracted.get('title') or ch.get('title', ''),
                        'content': extracted['content'],
                        'volume': ch.get('volume') or '',
                    })
                elif verbose:
                    log.debug(f"  未找到内容: {ch['url']}")

            if chapters:
                book_id = f"books-{cat_prefix}-{book_num}" if book_num else f"books-{cat_prefix}-unknown"
                # book_title 可能已包含 book_num（如 "1001 到底有没有神"），避免重复拼接
                if book_num and book_title.startswith(book_num):
                    display_title = f"{book_num}-{book_title[len(book_num):].lstrip()}" if book_num else book_title
                else:
                    display_title = f"{book_num}-{book_title}" if book_num else book_title
                books.append({
                    'id': book_id.lower(),
                    'title': display_title,
                    'category': cat_name,
                    'category_prefix': cat_prefix,
                    'format': 'html',
                    'chapters': chapters,
                })

    log.info(f"  books: {len(books)} 本书")
    return books


def _assemble_smdj8_series(data: dict, lookup: dict, verbose: bool) -> List[dict]:
    """组装 smdj8 系列"""
    books = []
    book_num = 0
    for group in data.get('groups', []):
        group_name = group.get('name', '')
        chapters_raw = group.get('chapters', [])
        if not chapters_raw:
            continue

        book_num += 1
        chapters = []
        for ch in chapters_raw:
            extracted = _lookup_and_extract(ch['url'], lookup)
            if extracted:
                chapters.append({
                    'number': len(chapters) + 1,
                    'title': extracted.get('title') or ch.get('title', ''),
                    'content': extracted['content'],
                })

        if chapters:
            book_id = f"smdj8-{book_num:02d}"
            books.append({
                'id': book_id,
                'title': sanitize_text(group_name),
                'format': 'html',
                'chapters': chapters,
            })

    log.info(f"  smdj8: {len(books)} 本书")
    return books


def _assemble_nee_series(data: dict, lookup: dict, verbose: bool) -> List[dict]:
    """组装 nee 系列"""
    books = []
    book_num = 0
    for group in data.get('groups', []):
        group_name = group.get('name', '')
        for book_info in group.get('books', []):
            book_num += 1
            book_title = book_info.get('title', '')
            chapters_raw = book_info.get('chapters', [])

            chapters = []
            for ch in chapters_raw:
                extracted = _lookup_and_extract(ch['url'], lookup)
                if extracted:
                    chapters.append({
                        'number': len(chapters) + 1,
                        'title': extracted.get('title') or ch.get('title', ''),
                        'content': extracted['content'],
                    })

            if chapters:
                book_id = f"nee-{book_num:03d}"
                # 标题格式: "辑名 册名"
                display_title = f"{group_name} {book_title}".strip()
                display_title = sanitize_text(display_title)
                books.append({
                    'id': book_id,
                    'title': display_title,
                    'format': 'html',
                    'chapters': chapters,
                })

    log.info(f"  nee: {len(books)} 本书")
    return books


def _assemble_lee8_series(data: dict, lookup: dict, verbose: bool,
                          books_series: List[dict]) -> List[dict]:
    """组装 lee8 系列"""
    books = []
    book_num = 0

    # 构建 books 系列的 book_num → book_data 查找表
    books_by_num = {}
    for b in books_series:
        # id 格式: books-1-1001
        parts = b.get('id', '').split('-')
        if len(parts) >= 3:
            num = parts[-1]
            books_by_num[num] = b

    for group in data.get('groups', []):
        group_name = group.get('name', '')
        entries = group.get('entries', [])
        current_year = ''

        for entry in entries:
            if entry['type'] == 'year':
                current_year = entry.get('year', '')
            elif entry['type'] == 'link':
                book_id = entry.get('book_id', '')
                title = entry.get('title', '')

                # 查找对应 books 系列的书
                linked_book = books_by_num.get(book_id)
                if linked_book and linked_book.get('chapters'):
                    book_num += 1
                    lee_id = f"lee8-{book_num:02d}"
                    year_prefix = f"{current_year} " if current_year else ''
                    display_title = f"{year_prefix}{title}".strip()
                    books.append({
                        'id': lee_id,
                        'title': sanitize_text(display_title),
                        'format': 'html',
                        'chapters': linked_book['chapters'],  # 复用 books 系列的章节
                    })
                elif verbose:
                    log.debug(f"  lee8 link 未找到: {book_id} {title}")
            elif entry['type'] == 'url':
                url = entry.get('url', '')
                extracted = _lookup_and_extract(url, lookup)
                if extracted:
                    book_num += 1
                    lee_id = f"lee8-{book_num:02d}"
                    year_prefix = f"{current_year} " if current_year else ''
                    display_title = f"{year_prefix}{entry.get('title', '')}".strip()
                    books.append({
                        'id': lee_id,
                        'title': sanitize_text(display_title),
                        'format': 'html',
                        'chapters': [{
                            'number': 1,
                            'title': extracted.get('title', ''),
                            'content': extracted['content'],
                        }],
                    })

    # ── 第二轮：新版结构（level 5/6）的条目 ──────────────────────
    # 追加在既有书之后，保证 lee8-01…lee8-NN 的 id 不变（用户的阅读进度/书签按 id 存储）。
    linked_ids = set()
    for b in books:
        # 仅用于 link5 去重：记录已链接的 books 编号无从得知，这里按标题去重即可
        linked_ids.add(b.get('title', ''))

    for group in data.get('groups', []):
        current_year = ''
        for entry in group.get('entries', []):
            if entry['type'] == 'year':
                current_year = entry.get('year', '')

            elif entry['type'] == 'link5':
                book_id = entry.get('book_id', '')
                title = entry.get('title', '')
                linked_book = books_by_num.get(book_id)
                if not linked_book or not linked_book.get('chapters'):
                    continue
                year_prefix = f"{current_year} " if current_year else ''
                display_title = f"{year_prefix}{title}".strip()
                if display_title in linked_ids:
                    continue
                linked_ids.add(display_title)
                book_num += 1
                books.append({
                    'id': f"lee8-{book_num:02d}",
                    'title': sanitize_text(display_title),
                    'format': 'html',
                    'chapters': linked_book['chapters'],
                })

            elif entry['type'] == 'book':
                chapters = []
                for ch in entry.get('chapters', []):
                    extracted = _lookup_and_extract(ch.get('url', ''), lookup)
                    if not extracted:
                        continue
                    # epub 的目录页不是正文（提取标题可能为空，需回退 Zo.txt 标题）
                    if ((extracted.get('title') or ch.get('title') or '').strip() == '目录'):
                        continue
                    chapters.append({
                        'number': len(chapters) + 1,
                        'title': extracted.get('title') or ch.get('title', ''),
                        'content': extracted['content'],
                    })
                if not chapters:
                    continue
                year_prefix = f"{current_year} " if current_year else ''
                display_title = f"{year_prefix}{entry.get('title', '')}".strip()
                book_num += 1
                books.append({
                    'id': f"lee8-{book_num:02d}",
                    'title': sanitize_text(display_title),
                    'format': 'html',
                    'chapters': chapters,
                })

    log.info(f"  lee8: {len(books)} 本书")
    return books


def _dedup_sy_auto_items(items: list, lookup: dict) -> list:
    """对 sy_auto 独立条目去重：标题相同且内容高度一致才跳过。

    Zo.txt 中同一标题可能出现在多处（如"主恢复圣徒信仰问答须知"在
    信息拾遗和在职信息合辑末尾各出现一次），但 URL 不同（sy_auto-first-26.md
    vs sy_auto-second-0.md）。标题相同且内容差异极小（仅个别字符差异，
    如源站抓取时的异体字/标点差异）才视为重复，保留第一次出现的。
    """
    seen_titles = {}  # title_norm → (content_hash, item)
    result = []
    for item in items:
        url = item.get('url', '')
        title = item.get('title', '')
        title_norm = title.strip()
        # 获取源文件内容用于比对
        key = normalize_url(url)
        raw = lookup.get(key)
        if raw is None:
            # 查不到内容，保留（让后续逻辑处理）
            result.append(item)
            continue
        content_hash = hashlib.md5(raw.encode('utf-8')).hexdigest()
        if title_norm in seen_titles:
            prev_hash, prev_item = seen_titles[title_norm]
            if prev_hash == content_hash:
                log.info(f"  sy_auto 去重: 跳过重复条目 '{title}' (内容完全一致, url={url})")
                continue
            else:
                # 标题相同但内容有差异，检查差异是否极小（< 0.1% 字符差异）
                prev_raw = lookup.get(normalize_url(prev_item.get('url', '')))
                if prev_raw is not None:
                    max_len = max(len(raw), len(prev_raw))
                    diffs = sum(1 for a, b in zip(raw, prev_raw) if a != b)
                    diff_ratio = diffs / max_len if max_len else 1
                    if diff_ratio < 0.001:
                        log.info(f"  sy_auto 去重: 跳过近似条目 '{title}' (差异 {diffs} 字符 / {diff_ratio:.4%}, url={url})")
                        continue
                    else:
                        log.warning(f"  sy_auto 疑似重复但差异较大: '{title}' ({diffs} 字符 / {diff_ratio:.2%}, 保留两者)")
                # 无法比较或差异大，保留
                result.append(item)
                continue
        seen_titles[title_norm] = (content_hash, item)
        result.append(item)
    if len(result) < len(items):
        log.info(f"  sy_auto 独立条目去重: {len(items)} → {len(result)} (去除 {len(items) - len(result)} 个重复)")
    return result


def _assemble_sy_auto_series(data: dict, lookup: dict, verbose: bool,
                             promote: bool = True) -> Dict[str, List[dict]]:
    """
    组装 sy_auto 系列，同时根据 SY_AUTO_PROMOTE 将部分分组提升为独立系列。
    返回 {series_id: [book_dict, ...]}，包含 'sy_auto' 和所有提升后的新系列。
    
    当 promote=False 时，所有分组保留在 sy_auto 中，每个分组的 sub_group 独立成书，
    并添加 category 字段标记分组名称（用于子目录组织）。
    """

    # 去重：标题+内容一致的独立条目只保留第一次出现
    if 'items' in data:
        data['items'] = _dedup_sy_auto_items(data['items'], lookup)

    def _is_markdown_url(url: str) -> bool:
        return normalize_url(url).endswith('.md')

    def _extract_items_to_books(items: list, series_id: str,
                                start_num: int) -> Tuple[List[dict], int]:
        """将条目列表转换为书籍列表"""
        books = []
        book_num = start_num
        for item in items:
            is_md = _is_markdown_url(item['url'])
            extracted = _lookup_and_extract(item['url'], lookup, is_markdown=is_md)
            if extracted:
                book_num += 1
                book_id = f"{series_id}-{book_num:03d}"
                title = item.get('title') or extracted.get('title', '')
                # 尝试按 ## 拆分多章节（如问答类、殉道史类）
                raw = lookup.get(normalize_url(item['url']))
                sub_chapters = split_markdown_into_chapters(raw) if (is_md and raw) else []
                if len(sub_chapters) > 1:
                    chapters = []
                    for sc in sub_chapters:
                        chapters.append({
                            'number': len(chapters) + 1,
                            'title': sc['title'] or title,
                            'content': sc['content'],
                        })
                else:
                    chapters = [{
                        'number': 1,
                        'title': extracted.get('title', '') or title,
                        'content': extracted['content'],
                    }]
                books.append({
                    'id': book_id,
                    'title': sanitize_text(title),
                    'format': 'html',
                    'chapters': chapters,
                })
            elif verbose:
                log.debug(f"  {series_id} 未找到: {item.get('url', '')}")
        return books, book_num

    def _collect_group_items(group: dict) -> list:
        """收集分组中所有条目（递归收集所有层级的子分组）"""
        all_items = list(group.get('items', []))
        for sub in group.get('sub_groups', []):
            all_items.extend(_collect_group_items(sub))
        return all_items

    def _is_origin_url(url: str) -> bool:
        """判断 url 是否为 (出处) 篇：形如 'xxxa.md' 结尾"""
        return bool(re.search(r'a\.md$', normalize_url(url).strip()))

    def _collect_split_items(group: dict, filter_origin: bool = False) -> list:
        """收集分组中所有 item（递归），可选过滤 (出处) 篇"""
        items = []
        for item in group.get('items', []):
            if filter_origin and _is_origin_url(item.get('url', '')):
                continue
            items.append(item)
        for sub in group.get('sub_groups', []):
            items.extend(_collect_split_items(sub, filter_origin))
        return items

    # ── promote=False: 所有分组保留在 sy_auto，以 category 区分 ──
    if not promote:
        sy_books = []
        book_num = 0
        cat_counter = 0  # 全局分类 prefix 计数器（SPLIT_GROUPS 合并到 sy_auto）
        
        # 处理独立条目
        for item in data.get('items', []):
            is_md = _is_markdown_url(item['url'])
            extracted = _lookup_and_extract(item['url'], lookup, is_markdown=is_md)
            if extracted:
                book_num += 1
                book_id = f"sy_auto-{book_num:03d}"
                title = item.get('title') or extracted.get('title', '')
                # 尝试按 ## 拆分多章节（如问答类、殉道史类）
                raw = lookup.get(normalize_url(item['url']))
                sub_chapters = split_markdown_into_chapters(raw) if (is_md and raw) else []
                if len(sub_chapters) > 1:
                    chapters = []
                    for sc in sub_chapters:
                        chapters.append({
                            'number': len(chapters) + 1,
                            'title': sc['title'] or title,
                            'content': sc['content'],
                        })
                else:
                    chapters = [{
                        'number': 1,
                        'title': extracted.get('title', '') or title,
                        'content': extracted['content'],
                    }]
                sy_books.append({
                    'id': book_id,
                    'title': sanitize_text(title),
                    'format': 'html',
                    'chapters': chapters,
                })
        
        # 处理所有分组：每个 group 整体作为一本书，带 category 字段
        # - group 直接 items → 各自成为一章
        # - group 的 sub_group → 每个 sub_group 成为一章（内容合并其下所有 items）
        for group in data.get('groups', []):
            group_name = group.get('name', '')
            sub_groups = group.get('sub_groups', [])
            direct_items = group.get('items', [])

            # ── 拆分特判：每个顶层 sub_group（板块）独立成书，
            #    板块内递归收集所有 item 各自成章（清明上河图需过滤出处篇）
            #    合并到 sy_auto，用 cat_counter 分配全局唯一 category_prefix
            if group_name in SPLIT_GROUPS:
                cfg = SPLIT_GROUPS[group_name]
                filter_origin = cfg['filter_origin']

                # group 直接条目 → 独立成书（如有）
                if direct_items:
                    cat_counter += 1
                    chapters = []
                    for item in direct_items:
                        if filter_origin and _is_origin_url(item.get('url', '')):
                            continue
                        is_md = _is_markdown_url(item['url'])
                        extracted = _lookup_and_extract(
                            item['url'], lookup, is_markdown=is_md)
                        if not extracted:
                            if verbose:
                                log.debug(f"  sy_auto 未找到: {item.get('url', '')}")
                            continue
                        chapters.append({
                            'number': len(chapters) + 1,
                            'title': extracted.get('title', '') or item.get('title', ''),
                            'content': extracted['content'],
                        })
                    if chapters:
                        book_num += 1
                        sy_books.append({
                            'id': f"sy_auto-{book_num:03d}",
                            'title': sanitize_text(group_name),
                            'format': 'html',
                            'group': group_name,
                            'category': group_name,
                            'category_prefix': str(cat_counter),
                            'chapters': chapters,
                        })

                # 每个顶层 sub_group → 检查是否有更深层子板块
                # 有 ---- 层子板块：每个子板块独立成书（拆到更细粒度）
                # 无 ---- 层子板块：整个 sub_group 成一本书
                for board_idx, board in enumerate(sub_groups):
                    board_name = board.get('name', '')
                    board_subs = board.get('sub_groups', [])
                    cat_counter += 1
                    cat_prefix = str(cat_counter)

                    if board_subs:
                        # 有子板块：每个子板块独立成书
                        for sub_board in board_subs:
                            sub_board_name = sub_board.get('name', '')
                            items = _collect_split_items(sub_board, filter_origin)
                            if not items:
                                continue
                            chapters = []
                            for item in items:
                                is_md = _is_markdown_url(item['url'])
                                extracted = _lookup_and_extract(
                                    item['url'], lookup, is_markdown=is_md)
                                if not extracted:
                                    if verbose:
                                        log.debug(f"  sy_auto 未找到: {item.get('url', '')}")
                                    continue
                                chapters.append({
                                    'number': len(chapters) + 1,
                                    'title': extracted.get('title', '') or item.get('title', ''),
                                    'content': extracted['content'],
                                })
                            if chapters:
                                book_num += 1
                                sy_books.append({
                                    'id': f"sy_auto-{book_num:03d}",
                                    'title': sanitize_text(sub_board_name),
                                    'format': 'html',
                                    'group': group_name,
                                    'category': board_name,
                                    'category_prefix': cat_prefix,
                                    'chapters': chapters,
                                })
                    else:
                        # 无子板块：整个 sub_group 成一本书
                        items = _collect_split_items(board, filter_origin)
                        if not items:
                            continue
                        chapters = []
                        for item in items:
                            is_md = _is_markdown_url(item['url'])
                            extracted = _lookup_and_extract(
                                item['url'], lookup, is_markdown=is_md)
                            if not extracted:
                                if verbose:
                                    log.debug(f"  sy_auto 未找到: {item.get('url', '')}")
                                continue
                            chapters.append({
                                'number': len(chapters) + 1,
                                'title': extracted.get('title', '') or item.get('title', ''),
                                'content': extracted['content'],
                            })
                        if chapters:
                            book_num += 1
                            sy_books.append({
                                'id': f"sy_auto-{book_num:03d}",
                                'title': sanitize_text(board_name),
                                'format': 'html',
                                'group': group_name,
                                'category': board_name,
                                    'category_prefix': cat_prefix,
                                    'chapters': chapters,
                                })
                continue

            chapters = []
            
            # group 直接条目 → 各自成为一章
            for item in direct_items:
                is_md = _is_markdown_url(item['url'])
                extracted = _lookup_and_extract(
                    item['url'], lookup, is_markdown=is_md)
                if extracted:
                    chapters.append({
                        'number': len(chapters) + 1,
                        'title': extracted.get('title', '') or item.get('title', ''),
                        'content': extracted['content'],
                    })
                elif verbose:
                    log.debug(f"  sy_auto 未找到: {item.get('url', '')}")
            
            # 每个 sub_group → 合并为一章（sub_group 名作为章节标题）
            for sub in sub_groups:
                sub_name = sub.get('name', '')
                # 收集 sub 直接条目 + 全部递归深层子条目
                # （修复：原先 sub_items 非空时丢弃深层正文，导致书籍内容被截断）
                items_to_use = _collect_group_items(sub)
                if not items_to_use:
                    continue
                
                sub_contents = []
                for item in items_to_use:
                    is_md = _is_markdown_url(item['url'])
                    extracted = _lookup_and_extract(
                        item['url'], lookup, is_markdown=is_md)
                    if extracted:
                        sub_contents.append(extracted['content'])
                    elif verbose:
                        log.debug(f"  sy_auto 未找到: {item.get('url', '')}")
                
                if sub_contents:
                    chapters.append({
                        'number': len(chapters) + 1,
                        'title': sub_name,
                        'content': '\n\n'.join(sub_contents),
                    })
            
            if chapters:
                book_num += 1
                book_id = f"sy_auto-{book_num:03d}"
                sy_books.append({
                    'id': book_id,
                    'title': sanitize_text(group_name),
                    'format': 'html',
                    'chapters': chapters,
                })
        
        # ── 后处理：单本分类降级为平铺书 ──
        # 统计每个 category_prefix 的书数，count<=1 的去掉 category 字段，
        # 使其成为平铺书（前端不会显示单本分类卡）
        prefix_count = {}
        for b in sy_books:
            cp = b.get('category_prefix', '')
            if cp:
                prefix_count[cp] = prefix_count.get(cp, 0) + 1
        for b in sy_books:
            cp = b.get('category_prefix', '')
            if cp and prefix_count.get(cp, 0) <= 1:
                b.pop('category', None)
                b.pop('category_prefix', None)

        log.info(f"  sy_auto (合并大合辑): {len(sy_books)} 本书")
        return {'sy_auto': sy_books}
    
    # ── promote=True: 原有提升逻辑 ──
    # 保留原始 group 结构，以便按 sub_groups 拆分为独立书籍
    promoted = {}   # series_id → [group_dict, ...]
    remaining_groups = []

    for group in data.get('groups', []):
        group_name = group.get('name', '')
        if group_name in SY_AUTO_PROMOTE:
            series_id = SY_AUTO_PROMOTE[group_name]
            promoted.setdefault(series_id, []).append(group)
        else:
            remaining_groups.append(group)

    # 构建结果
    result = {}

    # 组装提升后的独立系列
    # 每个 group 整体作为一本书：group 直接 items → 各自一章，
    # sub_group → 每个合并为一章（sub_group 名作为章节标题）
    for series_id, group_list in promoted.items():
        # ── 拆分特判：SPLIT_GROUPS 中的分组，每个顶层 sub_group 独立成书，
        #    板块内递归收集所有 item 各自成章（清明上河图需过滤出处篇）
        split_group_names = {name for name, sid in SY_AUTO_PROMOTE.items()
                           if sid == series_id and name in SPLIT_GROUPS}
        if split_group_names:
            split_result = []
            merge_books = []  # 非 SPLIT group 的正常合并书
            book_counter = 0
            for group in group_list:
                gname = group.get('name', '')
                # 非 SPLIT group → 走正常合并逻辑（每个 sub_group 合并为一章）
                if gname not in SPLIT_GROUPS:
                    sub_groups = group.get('sub_groups', [])
                    direct_items = group.get('items', [])
                    chapters = []
                    for item in direct_items:
                        is_md = _is_markdown_url(item['url'])
                        extracted = _lookup_and_extract(
                            item['url'], lookup, is_markdown=is_md)
                        if extracted:
                            chapters.append({
                                'number': len(chapters) + 1,
                                'title': extracted.get('title', '') or item.get('title', ''),
                                'content': extracted['content'],
                            })
                        elif verbose:
                            log.debug(f"  {series_id} 未找到: {item.get('url', '')}")
                    for sub in sub_groups:
                        sub_name = sub.get('name', '')
                        items_to_use = _collect_group_items(sub)
                        if not items_to_use:
                            continue
                        sub_contents = []
                        for item in items_to_use:
                            is_md = _is_markdown_url(item['url'])
                            extracted = _lookup_and_extract(
                                item['url'], lookup, is_markdown=is_md)
                            if extracted:
                                sub_contents.append(extracted['content'])
                            elif verbose:
                                log.debug(f"  {series_id} 未找到: {item.get('url', '')}")
                        if sub_contents:
                            chapters.append({
                                'number': len(chapters) + 1,
                                'title': sub_name,
                                'content': '\n\n'.join(sub_contents),
                            })
                    if chapters:
                        book_counter += 1
                        split_result.append({
                            'id': f"{series_id}-{book_counter:03d}",
                            'title': sanitize_text(gname),
                            'format': 'html',
                            'chapters': chapters,
                        })
                    continue

                # SPLIT group → 拆分逻辑
                cfg = SPLIT_GROUPS.get(gname, {})
                filter_origin = cfg.get('filter_origin', False)

                # group 直接条目 → 独立成书（如有）
                direct_items = group.get('items', [])
                if direct_items:
                    chapters = []
                    for item in direct_items:
                        if filter_origin and _is_origin_url(item.get('url', '')):
                            continue
                        is_md = _is_markdown_url(item['url'])
                        extracted = _lookup_and_extract(
                            item['url'], lookup, is_markdown=is_md)
                        if not extracted:
                            if verbose:
                                log.debug(f"  {series_id} 未找到: {item.get('url', '')}")
                            continue
                        chapters.append({
                            'number': len(chapters) + 1,
                            'title': extracted.get('title', '') or item.get('title', ''),
                            'content': extracted['content'],
                        })
                    if chapters:
                        book_counter += 1
                        split_result.append({
                            'id': f"{series_id}-{book_counter:03d}",
                            'title': sanitize_text(gname),
                            'format': 'html',
                            'category': gname,
                            'category_prefix': '0',
                            'chapters': chapters,
                        })

                # 每个顶层 sub_group → 检查是否有更深层子板块
                # 有 ---- 层子板块：每个子板块独立成书（拆到更细粒度）
                # 无 ---- 层子板块：整个 sub_group 成一本书
                for board_idx, board in enumerate(group.get('sub_groups', [])):
                    board_name = board.get('name', '')
                    board_subs = board.get('sub_groups', [])
                    cat_prefix = str(board_idx + 1)

                    if board_subs:
                        # 有子板块：每个子板块独立成书
                        for sub_board in board_subs:
                            sub_board_name = sub_board.get('name', '')
                            items = _collect_split_items(sub_board, filter_origin)
                            if not items:
                                continue
                            chapters = []
                            for item in items:
                                is_md = _is_markdown_url(item['url'])
                                extracted = _lookup_and_extract(
                                    item['url'], lookup, is_markdown=is_md)
                                if not extracted:
                                    if verbose:
                                        log.debug(f"  {series_id} 未找到: {item.get('url', '')}")
                                    continue
                                chapters.append({
                                    'number': len(chapters) + 1,
                                    'title': extracted.get('title', '') or item.get('title', ''),
                                    'content': extracted['content'],
                                })
                            if chapters:
                                book_counter += 1
                                split_result.append({
                                    'id': f"{series_id}-{book_counter:03d}",
                                    'title': sanitize_text(sub_board_name),
                                    'format': 'html',
                                    'category': board_name,
                                    'category_prefix': cat_prefix,
                                    'chapters': chapters,
                                })
                    else:
                        # 无子板块：整个 sub_group 成一本书
                        items = _collect_split_items(board, filter_origin)
                        if not items:
                            continue
                        chapters = []
                        for item in items:
                            is_md = _is_markdown_url(item['url'])
                            extracted = _lookup_and_extract(
                                item['url'], lookup, is_markdown=is_md)
                            if not extracted:
                                if verbose:
                                    log.debug(f"  {series_id} 未找到: {item.get('url', '')}")
                                continue
                            chapters.append({
                                'number': len(chapters) + 1,
                                'title': extracted.get('title', '') or item.get('title', ''),
                                'content': extracted['content'],
                            })
                        if chapters:
                            book_counter += 1
                            split_result.append({
                                'id': f"{series_id}-{book_counter:03d}",
                                'title': sanitize_text(board_name),
                                'format': 'html',
                                'category': board_name,
                                'category_prefix': cat_prefix,
                                'chapters': chapters,
                            })
            result[series_id] = split_result
            log.info(f"  {series_id} (从sy_auto提升, 拆分): {len(split_result)} 本书")
            continue

        books = []
        book_num = 0
        for group in group_list:
            group_name = group.get('name', '')
            sub_groups = group.get('sub_groups', [])
            direct_items = group.get('items', [])
            
            chapters = []
            
            # group 直接条目 → 各自成为一章
            for item in direct_items:
                is_md = _is_markdown_url(item['url'])
                extracted = _lookup_and_extract(
                    item['url'], lookup, is_markdown=is_md)
                if extracted:
                    chapters.append({
                        'number': len(chapters) + 1,
                        'title': extracted.get('title', '') or item.get('title', ''),
                        'content': extracted['content'],
                    })
                elif verbose:
                    log.debug(f"  {series_id} 未找到: {item.get('url', '')}")
            
            # 每个 sub_group → 合并为一章
            for sub in sub_groups:
                sub_name = sub.get('name', '')
                # 收集 sub 直接条目 + 全部递归深层子条目（修复丢弃深层正文）
                items_to_use = _collect_group_items(sub)
                if not items_to_use:
                    continue
                
                sub_contents = []
                for item in items_to_use:
                    is_md = _is_markdown_url(item['url'])
                    extracted = _lookup_and_extract(
                        item['url'], lookup, is_markdown=is_md)
                    if extracted:
                        sub_contents.append(extracted['content'])
                    elif verbose:
                        log.debug(f"  {series_id} 未找到: {item.get('url', '')}")
                
                if sub_contents:
                    chapters.append({
                        'number': len(chapters) + 1,
                        'title': sub_name,
                        'content': '\n\n'.join(sub_contents),
                    })
            
            if chapters:
                book_num += 1
                book_id = f"{series_id}-{book_num:03d}"
                books.append({
                    'id': book_id,
                    'title': sanitize_text(group_name),
                    'format': 'html',
                    'chapters': chapters,
                })

        result[series_id] = books
        log.info(f"  {series_id} (从sy_auto提升): {len(books)} 本书")

    # 组装剩余的 sy_auto
    sy_books = []
    book_num = 0

    # 处理独立条目
    for item in data.get('items', []):
        is_md = _is_markdown_url(item['url'])
        extracted = _lookup_and_extract(item['url'], lookup, is_markdown=is_md)
        if extracted:
            book_num += 1
            book_id = f"sy_auto-{book_num:03d}"
            title = item.get('title') or extracted.get('title', '')
            # 尝试按 ## 拆分多章节（如问答类、殉道史类）
            raw = lookup.get(normalize_url(item['url']))
            sub_chapters = split_markdown_into_chapters(raw) if (is_md and raw) else []
            if len(sub_chapters) > 1:
                chapters = []
                for sc in sub_chapters:
                    chapters.append({
                        'number': len(chapters) + 1,
                        'title': sc['title'] or title,
                        'content': sc['content'],
                    })
            else:
                chapters = [{
                    'number': 1,
                    'title': extracted.get('title', '') or title,
                    'content': extracted['content'],
                }]
            sy_books.append({
                'id': book_id,
                'title': sanitize_text(title),
                'format': 'html',
                'chapters': chapters,
            })

    # 处理剩余分组：每个分组整体作为一本书
    # group 直接 items → 各自一章；sub_group → 合并为一章
    for group in remaining_groups:
        group_name = group.get('name', '')
        sub_groups = group.get('sub_groups', [])
        direct_items = group.get('items', [])
        
        chapters = []
        
        for item in direct_items:
            is_md = _is_markdown_url(item['url'])
            extracted = _lookup_and_extract(item['url'], lookup, is_markdown=is_md)
            if extracted:
                chapters.append({
                    'number': len(chapters) + 1,
                    'title': extracted.get('title', '') or item.get('title', ''),
                    'content': extracted['content'],
                })
            elif verbose:
                log.debug(f"  sy_auto 未找到: {item.get('url', '')}")
        
        for sub in sub_groups:
            sub_name = sub.get('name', '')
            # 收集 sub 直接条目 + 全部递归深层子条目（修复尾部丢弃深层正文）
            items_to_use = _collect_group_items(sub)
            if not items_to_use:
                continue
            
            sub_contents = []
            for item in items_to_use:
                is_md = _is_markdown_url(item['url'])
                extracted = _lookup_and_extract(item['url'], lookup, is_markdown=is_md)
                if extracted:
                    sub_contents.append(extracted['content'])
                elif verbose:
                    log.debug(f"  sy_auto 未找到: {item.get('url', '')}")
            
            if sub_contents:
                chapters.append({
                    'number': len(chapters) + 1,
                    'title': sub_name,
                    'content': '\n\n'.join(sub_contents),
                })
        
        if chapters:
            book_num += 1
            book_id = f"sy_auto-{book_num:03d}"
            sy_books.append({
                'id': book_id,
                'title': sanitize_text(group_name),
                'format': 'html',
                'chapters': chapters,
            })

    result['sy_auto'] = sy_books
    log.info(f"  sy_auto (剩余): {len(sy_books)} 本书")

    return result


# ---------------------------------------------------------------------------
# 输出函数
# ---------------------------------------------------------------------------

def save_book_json(book_data: dict, output_dir: Path, series: str, dry_run: bool = False):
    """保存单本书的 JSON"""
    series_dir = output_dir / series
    if not dry_run:
        series_dir.mkdir(parents=True, exist_ok=True)
    path = series_dir / f"{book_data['id']}.json"
    if dry_run:
        return
    try:
        with open(path, 'w', encoding='utf-8') as f:
            json.dump(book_data, f, ensure_ascii=False, indent=2)
        log.info(f"  => 已保存 {series}/{path.name} ({len(book_data.get('chapters', []))} 章)")
    except Exception as e:
        log.error(f"  保存 {path} 失败: {e}")


def generate_series_index(output_dir: Path, series: str, books: List[dict],
                          dry_run: bool = False):
    """生成系列子目录的 index.json"""
    series_dir = output_dir / series
    if not dry_run:
        series_dir.mkdir(parents=True, exist_ok=True)
    index_path = series_dir / 'index.json'
    entries = []
    for book in books:
        entry = {
            'id': book['id'],
            'title': book['title'],
            'chapter_count': len(book.get('chapters', [])),
            'series': series,
        }
        if book.get('category'):
            entry['category'] = book.get('category', '')
            entry['category_prefix'] = book.get('category_prefix', '')
        entries.append(entry)
    if dry_run:
        return
    try:
        with open(index_path, 'w', encoding='utf-8') as f:
            json.dump(entries, f, ensure_ascii=False, indent=2)
        log.info(f"  => 已生成 {series}/index.json ({len(entries)} 本书)")
    except Exception as e:
        log.error(f"  生成 {index_path} 失败: {e}")

    # 为 books 系列额外生成 categories.json
    if series == 'books' and books:
        categories = []
        seen = set()
        for book in books:
            cat = book.get('category', '')
            prefix = book.get('category_prefix', '')
            key = f"{prefix}-{cat}"
            if key not in seen and cat:
                seen.add(key)
                categories.append({
                    'prefix': prefix,
                    'name': cat,
                    'count': sum(1 for b in books
                                 if b.get('category') == cat
                                 and b.get('category_prefix') == prefix),
                })
        cat_path = series_dir / 'categories.json'
        try:
            with open(cat_path, 'w', encoding='utf-8') as f:
                json.dump(categories, f, ensure_ascii=False, indent=2)
            log.info(f"  => 已生成 {series}/categories.json ({len(categories)} 个分类)")
        except Exception as e:
            log.error(f"  生成 {cat_path} 失败: {e}")


def generate_global_index(output_dir: Path, all_books_by_series: Dict[str, List[dict]],
                          dry_run: bool = False):
    """生成根目录的 books-index.json"""
    index_path = output_dir / 'books-index.json'
    series_list = []
    books_list = []

    for series_id in SERIES_ORDER:
        books = all_books_by_series.get(series_id, [])
        series_entry = {
            'id': series_id,
            'title': SERIES_TITLE_MAP.get(series_id, series_id),
            'count': len(books),
        }
        # 任何有 category_prefix 的系列都生成分类摘要
        if books:
            cats = []
            seen = set()
            for book in books:
                cat = book.get('category', '')
                prefix = book.get('category_prefix', '')
                if not cat or not prefix:
                    continue
                key = f"{prefix}-{cat}"
                if key not in seen:
                    seen.add(key)
                    cats.append({
                        'prefix': prefix,
                        'name': cat,
                        'count': sum(1 for b in books
                                     if b.get('category') == cat
                                     and b.get('category_prefix') == prefix),
                    })
            if cats:
                cats.sort(key=lambda c: int(c['prefix']))
                series_entry['categories'] = cats
        series_list.append(series_entry)

        for book in books:
            entry = {
                'id': book['id'],
                'title': book['title'],
                'series': series_id,
                'chapter_count': len(book.get('chapters', [])),
            }
            if book.get('category'):
                entry['category'] = book.get('category', '')
                entry['category_prefix'] = book.get('category_prefix', '')
            books_list.append(entry)

    data = {'series': series_list, 'books': books_list}
    if dry_run:
        return
    try:
        with open(index_path, 'w', encoding='utf-8') as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        log.info(f"=> 已生成 books-index.json ({len(books_list)} 本书)")
    except Exception as e:
        log.error(f"生成 {index_path} 失败: {e}")


def generate_manifest(output_dir: Path, total_books: int, total_chapters: int,
                      dry_run: bool = False):
    """生成根目录的 manifest.json"""
    manifest_path = output_dir / 'manifest.json'
    tz_utc8 = timezone(timedelta(hours=8))
    now = datetime.now(tz_utc8)
    data = {
        'version': 1,
        'generated_at': now.isoformat(),
        'total_books': total_books,
        'total_chapters': total_chapters,
    }
    if dry_run:
        return
    try:
        with open(manifest_path, 'w', encoding='utf-8') as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        log.info(f"=> 已生成 manifest.json")
    except Exception as e:
        log.error(f"生成 {manifest_path} 失败: {e}")


# ---------------------------------------------------------------------------
# main
# ---------------------------------------------------------------------------

def main():
    parser = argparse.ArgumentParser(description='YSZ 书籍批量处理脚本')
    parser.add_argument('--input-dir', type=str, default=str(DEFAULT_INPUT_DIR),
                        help=f'输入目录（默认 {DEFAULT_INPUT_DIR}）')
    parser.add_argument('--output-dir', type=str, default=str(DEFAULT_OUTPUT_DIR),
                        help=f'输出目录（默认 {DEFAULT_OUTPUT_DIR}）')
    parser.add_argument('--dry-run', action='store_true',
                        help='模拟运行，不写入文件')
    parser.add_argument('--verbose', action='store_true',
                        help='详细日志')
    args = parser.parse_args()

    input_dir = Path(args.input_dir)
    output_dir = Path(args.output_dir)

    if args.verbose:
        logging.getLogger().setLevel(logging.DEBUG)

    log.info(f"YSZ 输入目录: {input_dir}")
    log.info(f"JSON 输出目录: {output_dir}")
    if args.dry_run:
        log.info("=== 模拟运行模式 (dry-run) ===")

    # 检查输入目录
    if not input_dir.exists():
        log.error(f"输入目录不存在: {input_dir}")
        return

    zo_path = input_dir / 'Zo.txt'
    if not zo_path.exists():
        log.error(f"Zo.txt 不存在: {zo_path}")
        return

    # 清理旧输出
    if not args.dry_run:
        if output_dir.exists():
            log.info(f"清理旧输出目录: {output_dir}")
            shutil.rmtree(output_dir)
        output_dir.mkdir(parents=True, exist_ok=True)

    # Step 1: 解析 Zo.txt
    log.info(f"\n{'='*60}")
    log.info("Step 1: 解析 Zo.txt 主目录骨架")
    log.info(f"{'='*60}")
    skeleton = parse_zo_index(zo_path)

    # Step 2: 构建内容查找表
    log.info(f"\n{'='*60}")
    log.info("Step 2: 构建 URL→内容 查找表")
    log.info(f"{'='*60}")
    lookup = build_content_lookup(input_dir)

    # Step 3: 组装书籍
    log.info(f"\n{'='*60}")
    log.info("Step 3: 组装书籍数据")
    log.info(f"{'='*60}")
    all_books = assemble_books(skeleton, lookup, verbose=args.verbose)

    # Step 4: 生成输出
    log.info(f"\n{'='*60}")
    log.info("Step 4: 生成输出文件")
    log.info(f"{'='*60}")
    total_books = 0
    total_chapters = 0
    summary = []

    for series_id in SERIES_ORDER:
        books = all_books.get(series_id, [])
        log.info(f"\n处理系列: {series_id} ({len(books)} 本书)")

        for book in books:
            save_book_json(book, output_dir, series_id, dry_run=args.dry_run)
            ch_count = len(book.get('chapters', []))
            total_books += 1
            total_chapters += ch_count
            summary.append(f"  {book['id']}: {book['title']} ({ch_count} 章)")

        generate_series_index(output_dir, series_id, books, dry_run=args.dry_run)

    # 生成全局索引和 manifest
    log.info(f"\n生成全局索引...")
    generate_global_index(output_dir, all_books, dry_run=args.dry_run)
    generate_manifest(output_dir, total_books, total_chapters, dry_run=args.dry_run)

    # 输出总结
    log.info(f"\n{'='*60}")
    log.info("处理完成!")
    log.info(f"{'='*60}")
    log.info(f"总计: {total_books} 本书, {total_chapters} 章")
    log.info(f"输出目录: {output_dir}")
    for line in summary:
        log.info(line)


if __name__ == '__main__':
    main()
