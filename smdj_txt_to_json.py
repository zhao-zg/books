#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
生命读经（smdj8）权威源解析器

数据源：pdb 版电子书文本 resource/smdj/生命读经.txt（117,008 行）。
该文本较网页 HTML 抓取版质量更高（用字「藉/像/么」正确、保留阿拉伯数字、
标题更完整），构建时以本脚本输出替换 HTML 版 smdj8。

文本结构：
  PART1（前部）：63 卷「信息」正文
    每卷 = 书卷头「X生命读经」 + 「信息 | 纲目」 + 进度条 + 纲目索引
           + 各篇正文（每篇以「X生命读经」+「＜＜ 第N篇 ＞＞」开头）
  PART2（后部）：63 卷「纲目」提纲（「X生命读经纲目」开头），不参与解析

特殊结构：
  - 雅歌卷首出现「雅歌生命读经」「雅歌书生命读经」双书头，合并为一卷
  - 以斯帖记含「附录」一篇（无 ＜＜ 标记，由「附录　标题　top」标示）
  - 正文夹有跨页残留书卷头 / 导航行 / 进度条等噪声行，解析时过滤

输出格式（与前端 DataManager 约定一致）：
  {out_dir}/index.json      [{id,title,chapter_count,series}, ...]
  {out_dir}/smdj8-XX.json   {id,title,format:"md",chapters:[{number,title,content}]}

content 为 markdown 字符串（前端按 \n 拆行渲染，## 开头为标题）。
"""

import json
import os
import re
import sys
from pathlib import Path

BASE_DIR = Path(__file__).parent
DEFAULT_TXT = BASE_DIR / 'resource' / 'smdj' / '生命读经.txt'
DEFAULT_OUT = BASE_DIR / 'output' / 'zl-merged' / 'smdj8'

# 63 卷规范顺序：书卷名（txt 书卷头去除「生命读经」后缀）→ 短标题
BOOK_MAP = [
    ('创世记', '创'), ('出埃及记', '出'), ('利未记', '利'), ('民数记', '民'),
    ('申命记', '申'), ('约书亚记', '书'), ('士师记', '士'), ('路得记', '得'),
    ('撒母耳记', '撒上下'), ('列王纪', '王上下'), ('历代志', '代上下'),
    ('以斯拉记', '拉'), ('尼希米记', '尼'), ('以斯帖记', '斯'),
    ('约伯记', '伯'), ('诗篇', '诗'), ('箴言', '箴'), ('传道书', '传'),
    ('雅歌', '歌'), ('以赛亚书', '赛'), ('耶利米书', '耶'),
    ('耶利米哀歌', '哀'), ('以西结书', '结'), ('但以理书', '但'),
    ('何西阿书', '何'), ('约珥书', '珥'), ('阿摩司书', '摩'),
    ('俄巴底亚书', '俄'), ('约拿书', '拿'), ('弥迦书', '弥'),
    ('那鸿书', '鸿'), ('哈巴谷书', '哈'), ('西番雅书', '番'),
    ('哈该书', '该'), ('撒迦利亚书', '亚'), ('玛拉基书', '玛'),
    ('马太福音', '太'), ('马可福音', '可'), ('路加福音', '路'),
    ('约翰福音', '约'), ('使徒行传', '徒'), ('罗马书', '罗'),
    ('哥林多前书', '林前'), ('哥林多后书', '林后'), ('加拉太书', '加'),
    ('以弗所书', '弗'), ('腓立比书', '腓'), ('歌罗西书', '西'),
    ('帖撒罗尼迦前书', '帖前'), ('帖撒罗尼迦后书', '帖后'),
    ('提摩太前书', '提前'), ('提摩太后书', '提后'), ('提多书', '多'),
    ('腓利门书', '门'), ('希伯来书', '来'), ('雅各书', '雅'),
    ('彼得前书', '彼前'), ('彼得后书', '彼后'), ('约翰壹书', '约壹'),
    ('约翰贰书', '约贰'), ('约翰叁书', '约叁'), ('犹大书', '犹'),
    ('启示录', '启'),
]
# txt 中雅歌卷可能出现「雅歌书」别名
BOOK_ALIAS = {'雅歌书': '雅歌'}

# ---------------------------------------------------------------------------
# 行级解析工具
# ---------------------------------------------------------------------------

PUNCT_END = tuple('。，；：！？…、）」』》】')
HEAD_PREFIX = re.compile(
    r'^(?:'
    r'[壹贰叁肆伍陆柒捌玖拾]+|'
    r'[一二三四五六七八九十百]+|'
    r'[０-９]+|'
    r'[（(][^）)]{1,8}[）)]|'
    r'[ａ-ｇＡ-Ｇa-zA-Z]|'
    r'《[^》]{1,8}》'
    r')[　\u3000 ]'
)
NAV_LINE = re.compile(r'^[\u4e00-\u9fa5]{1,4}(?: [\u4e00-\u9fa5]{1,4}){1,}$')
BOOK_HEADER = re.compile(r'^.+生命读经$')
PROGRESS_LINE = re.compile(r'^_?\d+__?[●○]')


def convert_dash(s: str) -> str:
    """pdb 使用 U+2500「─」作破折号，规范为中文破折号「——」"""
    return re.sub(r'─+', '——', s)


_DIG = {'〇': 0, '零': 0, '一': 1, '二': 2, '三': 3, '四': 4, '五': 5,
        '六': 6, '七': 7, '八': 8, '九': 9}


def parse_cn_ordinal(s: str) -> int:
    """解析中文序数。pdb 用数字逐位缩写（「二一」=21、「一〇〇」=100），
    兼容标准写法（「二十一」「一百二十」）。"""
    s = s.strip()
    if s and all(c in _DIG for c in s):
        return int(''.join(str(_DIG[c]) for c in s))
    section = num = 0
    for c in s:
        if c in _DIG:
            num = _DIG[c]
        elif c == '十':
            section += (num or 1) * 10
            num = 0
        elif c == '百':
            section += (num or 1) * 100
            num = 0
        elif c == '千':
            section += (num or 1) * 1000
            num = 0
    return section + num


def to_cn(n: int) -> str:
    """整数 → 标准中文序数（21→二十一，170→一百七十）"""
    digits = '〇一二三四五六七八九'
    if n < 10:
        return digits[n]
    if n < 20:
        return '十' + (digits[n % 10] if n % 10 else '')
    if n < 100:
        t, r = divmod(n, 10)
        return digits[t] + '十' + (digits[r] if r else '')
    if n < 1000:
        h, r = divmod(n, 100)
        s = digits[h] + '百'
        if r == 0:
            return s
        if r < 10:
            return s + '零' + digits[r]
        if r < 20:
            return s + '一' + to_cn(r)
        return s + to_cn(r)
    return str(n)


def is_noise(ts: str) -> bool:
    """跨页残留噪声行：书卷头 / 信息纲目切换行 / 进度条 / top 锚点"""
    if ts == '信息 | 纲目':
        return True
    if BOOK_HEADER.match(ts):
        return True
    if PROGRESS_LINE.match(ts):
        return True
    if ts == 'top':
        return True
    return False


# ── 源文本规范化（pdb 排版/录入瑕疵修复；不改原始 txt，转换层可回溯）──
_CN = '〇零一二三四五六七八九十百'
_BOOKS = ['创','出','利','民','申','书','士','得','撒上','撒下','王上','王下','代上','代下',
          '拉','尼','斯','伯','诗','箴','传','歌','赛','耶','哀','结','但','何','珥','摩',
          '俄','拿','弥','鸿','哈','番','该','亚','玛','太','可','路','约','徒','罗','林前',
          '林后','加','弗','腓','西','帖前','帖后','提前','提后','多','门','来','雅','彼前',
          '彼后','约壹','约贰','约叁','犹','启']
_BOOK_ALT = '|'.join(sorted(_BOOKS, key=len, reverse=True))
# 书卷?+中文数字章+阿拉伯节A～节B（修正节号倒序笔误；公元前年份无中文数字章，天然不匹配）
_REV_REF = re.compile(r'(' + _BOOK_ALT + r')?([' + _CN + r']{1,5})(\d{1,3})[～~](\d{1,3})(?![0-9年])')
# 无书卷/章前缀的裸节号倒序（如「拉十10～14，16～9」中的 16～9），排除公元前年份
_REV_BARE = re.compile(r'(?<![\d.])(\d{1,3})[～~](\d{1,3})(?![0-9年])')
# pdb 损坏且重复的读经片段（仅出现于出埃及记 149/150 篇）
_GARBLED = '出节26二八 三十～；四十5，26；诗八四3；一四一2；启八3～6；'


def _fix_parens(s):
    """按括号栈配对，修正「全角左括号+半角右括号」等错配（保留整对半角）"""
    out = []
    stack = []
    for ch in s:
        if ch in '（(':
            stack.append(ch)
            out.append(ch)
        elif ch in '）)':
            if stack:
                op = stack.pop()
                out.append('）' if op == '（' else ')')
            else:
                out.append(ch)
        else:
            out.append(ch)
    return ''.join(out)


def normalize_line(s):
    """修复 pdb 源文本排版/录入瑕疵：节号倒序、括号错配、损坏片段。"""
    if _GARBLED in s:
        s = s.replace(_GARBLED, '')

    def _rev(m):
        book, chap, a, b = m.group(1), m.group(2), int(m.group(3)), int(m.group(4))
        if '年' in s[max(0, m.start() - 10):m.start()] or b >= a:
            return m.group(0)
        return (book or '') + chap + str(b) + '～' + str(a)

    s = _REV_REF.sub(_rev, s)

    def _rev_bare(m):
        a, b = int(m.group(1)), int(m.group(2))
        if b >= a:
            return m.group(0)
        pre, after = s[max(0, m.start() - 6):m.start()], s[m.end():m.end() + 2]
        if '年' in pre or '主前' in pre or after.startswith('年'):
            return m.group(0)
        return str(b) + '～' + str(a)

    s = _REV_BARE.sub(_rev_bare, s)
    s = _fix_parens(s)
    s = s.replace('（（', '（')
    s = _fix_bracket_typos(s)
    return s


# 括号失衡定点修正（依据人工核对的上下文；old→new 均为唯一锚点）
_BRACKET_FIXES = [
    # 缺右括号：在引用结束后补 ）（正则负前瞻防「已闭合」时重复添加）
    (re.compile(r'诗七二2～3，7。(?!）)'), '诗七二2～3，7。）'),
    (re.compile(r'（创二16～17。(?!）)'), '（创二16～17。）'),
    ('调和的灵还没有。神的灵', '调和的灵还没有。）神的灵'),
    ('恩赐”没有', '恩赐）没有'),
    ('他们的。”我们灵里贫穷', '他们的。”）我们灵里贫穷'),
    (re.compile(r'包含在内的原因。(?!）)'), '包含在内的原因。）'),
    ('建立起来。”约二19。）', '建立起来。”（约二19。）'),
    ('同在。”约十四16。）', '同在。”（约十四16。）'),
    ('包罗万有之死的两方面。帘子表征', '包罗万有之死的两方面。）帘子表征'),
    # 多右括号：补配对的左括号（负回顾防重复添加）
    (re.compile(r'(?<!（)太二四48下。）'), '（太二四48下。）'),
    ('困苦。诗一○二6～8。）', '困苦。（诗一○二6～8。）'),
    ('受苦。诗一○二6～8。）', '受苦。（诗一○二6～8。）'),
    ('医生。西四14。）', '医生。西四14。'),
    ('它们。林前十二10。）', '它们。（林前十二10。）'),
    ('见证的。约壹四2。）这', '见证的。（约壹四2。）这'),
    ('彼后一4，）且', '（彼后一4。）且'),
    ('救恩。徒十七26～27', '救恩。（徒十七26～27'),
    ('罪，约一29，）满足', '罪（约一29。）满足'),
    ('审判台、林后五10、）', '审判台（林后五10、）'),
    ('释放我。”', '释放我。”）'),
    ('在一起），特别是', '在一起，特别是'),
    ('（来一14。））天使', '（来一14。）天使'),
    ('Antinomian ）一辞', '（Antinomian）一辞'),
    ('实际。约十七17。）', '实际。（约十七17。）'),
    # 双左括号：合并为一对
    ('（得一19上，（得一22下。）', '（得一19上，得一22下。）'),
    ('（启二一18，（启二一19。）', '（启二一18，启二一19。）'),
    ('（摩六7～11，（摩六14。）', '（摩六7～11，摩六14。）'),
    ('（太二五21，（太二五23。）', '（太二五21，太二五23。）'),
    ('（提后一1，（提后一10，）', '（提后一1，提后一10，）'),
    # 其他标点
    ('召会时代很短，。', '召会时代很短。'),
]


def _fix_bracket_typos(s):
    for fix in _BRACKET_FIXES:
        if fix[1] is None:
            continue
        old, new = fix
        if isinstance(old, re.Pattern):
            s = old.sub(new, s)
        elif old in s:
            s = s.replace(old, new)
    return s


def classify(line: str):
    """正文行分类 → ('p', 段落) / ('h', 标题) / None（空行或噪声）"""
    if line.strip() == '':
        return None
    ts = line.strip()
    if is_noise(ts):
        return None
    if line.startswith('　　'):
        # 全角缩进 = 正文段落
        return ('p', line.lstrip('　 ').rstrip())
    if HEAD_PREFIX.match(ts):
        # 编号标题（壹/一/１/(一)/ａ/《一》…）
        return ('h', ts)
    if ts.endswith(PUNCT_END):
        # 无缩进但以句末标点结尾：正文陈述（如总纲句）
        return ('p', ts)
    # 无编号无标点短行 = 小标题
    return ('h', ts)


def render_content(raw_lines) -> str:
    blocks = []
    for ln in raw_lines:
        c = classify(normalize_line(ln))
        if c is None:
            continue
        typ, txt = c
        txt = convert_dash(txt)
        blocks.append('## ' + txt if typ == 'h' else txt)
    return '\n'.join(blocks)


# pdb 源文本存在排版硬换行：一个段落被切成多行（如「…给他们穿。”这」+
# 「些皮子作的衣服…」本是一段）。以下在渲染前把续行拼回，避免段落被切碎、
# 跨行引用断裂。以「行尾是否为句末标点」为准，并对诗歌分行做保护。
_SENT_END = set('。！？…”』」）】〕〉．.!?…—')


def _is_poemish(lines, i):
    """i 起是否诗歌分行：连续 >=2 行缩进、较短、行尾为，；、"""
    cnt = 0
    j = i
    while j < len(lines) and lines[j].startswith('　　'):
        s = lines[j].strip()
        if not s:
            break
        if len(s) <= 30 and s[-1] in '，；、':
            cnt += 1
            j += 1
        else:
            break
    return cnt >= 2


def merge_wrapped_lines(seg):
    """把 pdb 排版续行拼回完整段落（诗歌分行除外）"""
    out = []
    i = 0
    n = len(seg)
    while i < n:
        raw = seg[i]
        if not raw.strip() or not raw.startswith('　　'):
            out.append(raw)
            i += 1
            continue
        buf = raw.strip()
        poem = _is_poemish(seg, i)
        j = i + 1
        while (not poem and buf and buf[-1] not in _SENT_END
               and j < n and seg[j].startswith('　　') and seg[j].strip()):
            # 下一行若进入诗歌模式且当前行以逗号类结尾，则停止合并
            if _is_poemish(seg, j) and buf[-1] in '，；、':
                break
            buf += seg[j].strip()
            j += 1
        out.append('　　' + buf)
        i = j
    return out


def _trim_trailing(seg):
    """去掉段尾空行、导航行（如「犹 启 创 出 利 民 申」）"""
    while seg and seg[-1].strip() == '':
        seg.pop()
    while seg and (
        seg[-1].strip() == '　'
        or (not seg[-1].startswith('　') and NAV_LINE.match(seg[-1].strip()))
    ):
        seg.pop()
        while seg and seg[-1].strip() == '':
            seg.pop()


# ---------------------------------------------------------------------------
# 主解析流程
# ---------------------------------------------------------------------------

def parse_txt(txt_path: Path):
    """解析 txt，返回 chapters_by_book: [[{number,title,content}, ...], ...]（63 卷）"""
    with open(txt_path, 'r', encoding='utf-8-sig') as f:
        lines = f.read().split('\n')
    n = len(lines)

    # PART2 起点 = 第一个「X生命读经纲目」
    part2_start = next(
        i for i in range(n) if re.search(r'生命读经纲目$', lines[i].strip()))

    def is_book_header(i):
        return BOOK_HEADER.match(lines[i].strip()) is not None

    def next_nonblank(i, end):
        j = i + 1
        while j < end and lines[j].strip() == '':
            j += 1
        return j

    # 书卷起始（PART1 内，去连续重复；「雅歌书」并入「雅歌」）
    starts, prev = [], None
    for i in range(part2_start):
        if is_book_header(i):
            t = lines[i].strip()
            if t != prev:
                starts.append((i, t))
            prev = t
    merged = []
    for li, name in starts:
        base = BOOK_ALIAS.get(name[:-len('生命读经')] if name.endswith('生命读经') else name,
                              name[:-len('生命读经')] if name.endswith('生命读经') else name)
        if merged and base == merged[-1][1]:
            continue
        merged.append((li, base))
    if len(merged) != len(BOOK_MAP):
        raise ValueError(f'解析到 {len(merged)} 卷，与规范 {len(BOOK_MAP)} 卷不符')

    books = []
    for bi, (bs, base) in enumerate(merged):
        be = merged[bi + 1][0] if bi + 1 < len(merged) else part2_start
        # 章节头 = 「X生命读经」且其后首个非空行是 ＜＜ 或 附录
        ch_headers = []
        for i in range(bs, be):
            if is_book_header(i):
                j = next_nonblank(i, be)
                if j < be:
                    nt = lines[j].strip()
                    if '＜＜' in nt or nt.startswith('附录'):
                        ch_headers.append(i)
        chapters = []
        for ci, ch in enumerate(ch_headers):
            cend = ch_headers[ci + 1] if ci + 1 < len(ch_headers) else be
            mark = next_nonblank(ch, cend)
            mline = lines[mark].strip()
            if '＜＜' in mline:
                mm = re.search(r'＜＜\s*(第[^＞]+?篇)\s*＞＞', mline)
                if mm:
                    try:
                        marker = '第' + to_cn(parse_cn_ordinal(mm.group(1)[1:-1])) + '篇'
                    except Exception:
                        marker = mm.group(1)
                else:
                    marker = '第?篇'
                ti = next_nonblank(mark, cend)
                title = marker + '　' + convert_dash(lines[ti].strip())
                content_start = ti + 1
            else:
                # 附录（如以斯帖记第 3 篇）
                title = convert_dash(mline)
                title = re.sub(r'[　\s]*top\s*$', '', title).rstrip()
                content_start = mark + 1
            seg = lines[content_start:cend]
            _trim_trailing(seg)
            seg = merge_wrapped_lines(seg)
            chapters.append({
                'number': len(chapters) + 1,
                'title': title.strip(),
                'content': render_content(seg),
            })
        books.append(chapters)
    return books


def build_smdj_from_txt(txt_path=DEFAULT_TXT, out_dir=DEFAULT_OUT, log=print):
    """解析 txt 并写入 out_dir（index.json + smdj8-XX.json）。

    返回书目信息列表 [{id,title,chapter_count}, ...]（63 卷）。
    """
    txt_path = Path(txt_path)
    out_dir = Path(out_dir)
    books = parse_txt(txt_path)

    info = []
    out_dir.mkdir(parents=True, exist_ok=True)
    for bi, chapters in enumerate(books):
        base, short = BOOK_MAP[bi]
        bid = 'smdj8-%02d' % (bi + 1)
        obj = {'id': bid, 'title': short, 'format': 'md', 'chapters': chapters}
        with open(out_dir / (bid + '.json'), 'w', encoding='utf-8') as f:
            json.dump(obj, f, ensure_ascii=False, indent=2)
            f.write('\n')
        info.append({'id': bid, 'title': short,
                     'chapter_count': len(chapters), 'series': 'smdj8'})

    with open(out_dir / 'index.json', 'w', encoding='utf-8') as f:
        json.dump(info, f, ensure_ascii=False, indent=2)
        f.write('\n')

    total = sum(x['chapter_count'] for x in info)
    log(f'  生命读经(pdb权威源): {len(info)} 卷, {total} 篇 → {out_dir}')
    return info


def main():
    txt = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_TXT
    out = Path(sys.argv[2]) if len(sys.argv) > 2 else DEFAULT_OUT
    if not txt.exists():
        print(f'源文本不存在: {txt}')
        return 1
    info = build_smdj_from_txt(txt, out)
    print(f'完成: {len(info)} 卷, {sum(x["chapter_count"] for x in info)} 篇')
    return 0


if __name__ == '__main__':
    sys.exit(main())
