/*!
 * ref-parser.js — 圣经经文引用解析引擎
 * =====================================
 * 移植自 bible 项目 ref_link_parser.py（恢复本「串珠/注解引经」权威文法，
 * 已在正版 APK 46,684 条引用原文上验证：有效引用串全部产出引用，
 * 展开引用 106,769 条中仅 10 条越界 ≈0.009%）。
 *
 * 文法（关键发现，来自正版逆向）：
 *  1. 章号一律【中文数字】，节号一律【阿拉伯数字】，两套字符集天然互斥——
 *     这是权威实现消歧的根本手段：「创一6，9」→ 创1:6,9；「西二9，一15～19」
 *     → 西2:9; 西1:15-19；「诗一○四7～9」→ 诗104:7-9（○=0 逐位）。
 *  2. 单章书卷（俄/门/犹/约贰/约叁）省略章号：「犹11」= 犹1:11。
 *  3. 「参/见」前缀 = 对照参考（compare），不更新书卷/章继承上下文。
 *  4. 范围号 ～ - — 至 到；节内位置后缀 上/中/下/半；「标题」=诗篇篇题。
 *  5. 只写章不写节 = 整章引用：「参王下九～十」（王下9-10章）。
 *  6. 「说明文字—引用」：破折号后是纯引用文字才是该形态（仅限串珠短条目）。
 *  7. 「注N」是注解跳转指针（含段号「一段/二、三段/上半」），不是经节。
 *  8. 引用串以繁体为主（啟/賽/約/林後/註/節…），先做繁→简归一。
 *  9. 同串省略书卷/章时继承上文最近一次显式书卷/章；跨卷整章区间
 *     （「撒上十六～撒下二四」）是一个区间。
 * 10. 词边界：单字缩写前一个字须为引用引导词（BOOK_LEAD_CHARS），排除
 *     「本书」「结果」「阿波利亚」「更多揭示」这类正文用字。
 * 11. 量词后的中文数字是正文计数（「三个」「二次」），不是章号。
 *
 * 职事书报文法扩展（books 项目正文需要、APK 串珠不出现的形态）：
 *  E1 「三章十九节」「第五章十九节」「一章2节」——章/节皆中文数字
 *     （或中章+阿节混排），带「章/篇」后缀确认章号后，后续中文数字为节号。
 *  E2 裸中文节号「三十七节」「三十六至三十七节」「三十五、三十六节」
 *     「一节至三节」——沿用运行章；前置字为自然语言修饰（哪那这/首…）时拒绝。
 *  E3 阿拉伯「书卷:章:节」式「弗4:13~15」（限紧跟显式书卷之后）。
 *  E4 裸阿拉伯节号「15、17节」「23、24节」列表与「7~22节」范围。
 *  E5 「第」前缀跳过（第三章/第十九节/第2段）与「的」连接词跳过
 *     （一章的一到四节 / 启示录的二十二章 / 六章的十七节）。
 *  E6 「诗篇N篇」的「篇」作章号单位（限诗篇 19 卷语境）。
 *  E7 整书名（罗马书/以弗所书…）注册为多字别名，正文提及即切换书卷上下文。
 *  E8 倒序跨章范围（「弗六9至五18」「八39~五12」）整段否决，不发引用。
 *  E9 括号语义为「存档/恢复」：括号内引用不污染外层上下文（books 口径）。
 *
 * 数据：books 表与每章节数来自 window.BK_BIBLE_BOOKS_META
 *      （tools/export_bible_meta.py 从 bible 项目 resource/zh_rcv.db 生成），
 *      用于章/节越界校验（「约四十」→约翰福音仅21章→否决）。
 *
 * 暴露：window.BKRefParser = { RefParser }
 * 用法：
 *   var p = BKRefParser.fromMeta(window.BK_BIBLE_BOOKS_META);
 *   p.registerAlias('罗马书', 45);           // 整书名别名
 *   var res = p.parse('弗一10，三9，提前一4下', 49, 1, false);
 *   // res = { refs: [Ref...], notes: [NoteRef...], offset: 0 }
 */
(function (win) {
  'use strict';

  // ─── 中文数字 ─────────────────────────────────────────────────────────────
  var CN_DIGITS = {
    '零': 0, '〇': 0, '○': 0,
    '一': 1, '二': 2, '三': 3, '四': 4, '五': 5,
    '六': 6, '七': 7, '八': 8, '九': 9
  };
  var CN_DIGIT_KEYS = '';
  (function () { for (var k in CN_DIGITS) CN_DIGIT_KEYS += k; })();
  var CN_CHARS = CN_DIGIT_KEYS + '十百';

  // 中文数字后若紧跟量词，则该数字是正文计数（「三个字」「二次」），不是章号。
  // 「节」「章」是合法后缀，不在此列。E 扩展：并入 books 项目实测量词。
  var CN_CLASSIFIERS = '个种次位名天年月日倍层类样件条句步代世遍些们只份封';

  // 引用引导词：书卷缩写前面是这些字符（或位于串首）时，才可能是引用起点。
  // （正版对照审计得出的集合，排除「本书/结果/阿波利亚/更多揭示/同来的…」）
  var BOOK_LEAD_CHARS =
    '在于如见按从及与和至到向对依据即参阅看是有由当像比注照引指称叫作含连随跟奉文' +
    '用乃了将约为于把所被这在就验但' +
    '，。；：、（）()\"“”‘’ \u3000\n\r\t';

  // ─── 繁→简归一（书卷缩写字符；約壹/約貳/約參 须整体先替换） ───────────────
  var TRAD_PHRASES = [
    ['約壹', '约壹'], ['約貳', '约贰'], ['約參', '约叁']
  ];
  var TRAD_CHARS = {
    '創': '创', '書': '书', '詩': '诗', '傳': '传', '賽': '赛', '結': '结',
    '彌': '弥', '鴻': '鸿', '該': '该', '亞': '亚', '瑪': '玛', '約': '约',
    '羅': '罗', '門': '门', '來': '来', '猶': '犹', '啟': '启', '後': '后',
    '註': '注', '節': '节', '見': '见', '與': '与', '參': '参',
    '標': '标', '題': '题', '點': '点', '處': '处', '並': '并',
    '壹': '壹', '貳': '贰', '參2': '参2' // 占位防误配（约壹/贰/叁已在词组处理）
  };
  delete TRAD_CHARS['壹']; delete TRAD_CHARS['貳']; delete TRAD_CHARS['參2'];

  function normalizeText(s) {
    s = String(s || '');
    for (var i = 0; i < TRAD_PHRASES.length; i++) s = s.replace(TRAD_PHRASES[i][0], TRAD_PHRASES[i][1]);
    var out = '';
    for (var j = 0; j < s.length; j++) {
      out += TRAD_CHARS[s[j]] != null ? TRAD_CHARS[s[j]] : s[j];
    }
    return out;
  }

  // 中文数字 → 数值。逐位式：一○四=104；复合式：十=10、二十五=25、一百=100。
  function cnToInt(s) {
    if (!s) return null;
    if (/^\d+$/.test(s)) return parseInt(s, 10);
    if (s.indexOf('十') < 0 && s.indexOf('百') < 0) {
      var v = 0, ok = true;
      for (var i = 0; i < s.length; i++) {
        var d = CN_DIGITS[s[i]];
        if (d == null) { ok = false; break; }
        v = v * 10 + d;
      }
      return ok ? v : null;
    }
    var val = 0, rest = s;
    var bi = rest.indexOf('百');
    if (bi >= 0) {
      var head = rest.slice(0, bi);
      val += (head ? (cnToInt(head) || 1) : 1) * 100;
      rest = rest.slice(bi + 1);
    }
    var ti = rest.indexOf('十');
    if (ti >= 0) {
      var head2 = rest.slice(0, ti);
      val += (head2 ? (cnToInt(head2) || 1) : 1) * 10;
      rest = rest.slice(ti + 1);
    }
    if (rest) {
      var tail = cnToInt(rest);
      if (tail == null) return null;
      val += tail;
    }
    return val;
  }

  // ─── 「注N」后的段位写法 ───────────────────────────────────────────────────
  // 一段 / 二、三段 / 第2段 / 一段與二段 / 第二点 / 上半 / 下半
  // 这些数字是注内段号，绝不能当成章号。
  var _PARA_SEQ = new RegExp(
    '(?:[、，,]|与|和|及)*' +
    '(?:第)?(?:\\d{1,2}|[一二三四五六七八九十]{1,2})' +
    '(?:(?:[、，,]|与|和|及)(?:\\d{1,2}|[一二三四五六七八九十]{1,2}))*' +
    '[段点]', 'y');
  var _PARA_FIRST = /(?:第)?(\d{1,2}|[一二三四五六七八九十]{1,2})/;
  var _PARA_HALF = /[上下]半/y;

  function matchParaSeq(text, pos) {
    var m;
    _PARA_HALF.lastIndex = pos;
    if ((m = _PARA_HALF.exec(text))) {
      return { para: m[0][0] === '上' ? 1 : 2, end: m.index + m[0].length };
    }
    _PARA_SEQ.lastIndex = pos;
    if (!(m = _PARA_SEQ.exec(text))) return null;
    var end = m.index + m[0].length;
    if (m[0].slice(-1) === '点') return { para: 0, end: end };  // 「第二点」是注内要点
    var fm = _PARA_FIRST.exec(m[0]);
    return { para: fm ? (cnToInt(fm[1]) || 0) : null, end: end };
  }

  function _isCjk(ch) {
    return ch >= '\u3400' && ch <= '\u9fff' || ch >= '\uf900' && ch <= '\ufaff';
  }

  // ─── 引用对象 ─────────────────────────────────────────────────────────────
  // Ref：一条解析后的引用。v1==0 表示整章引用（诗篇「标题」用 part='标题'）。
  function Ref(book, chapter, v1, chapter2, v2, part, compare, lo, hi, book2, part2, inParen) {
    return {
      book: book, chapter: chapter, v1: v1 == null ? 0 : v1,
      chapter2: chapter2 == null ? null : chapter2,
      v2: v2 == null ? null : v2,
      part: part || null,              // 上/中/下（起点或单节的节内位置）、标题（篇题）
      compare: !!compare,
      lo: lo == null ? -1 : lo, hi: hi == null ? -1 : hi,
      part2: part2 || null,            // 区间终点的节内位置
      book2: book2 == null ? null : book2,   // 跨卷整章区间终点书卷
      inParen: !!inParen
    };
  }

  // NoteRef：注解跳转指针（「创十九37注2一段」）。verse=0 表示无锚点（本节回退）。
  function NoteRef(book, chapter, verse, num, para, keepVerse, lo, hi, scope, to) {
    return {
      book: book, chapter: chapter, verse: verse, num: num == null ? 0 : num,
      para: para || 0, keepVerse: !!keepVerse,
      lo: lo == null ? -1 : lo, hi: hi == null ? -1 : hi,
      scope: scope || null, to: to || null
    };
  }

  function ParseResult() { return { refs: [], notes: [], offset: 0 }; }

  // ─── 职事书报文法辅助（E 扩展） ────────────────────────────────────────────
  // 裸中文节号后置匹配：节 / 节至N节 / 至N节 / 、N节列表 → {range, verses, part, part2, end}
  function _readCnAt(text, pos) {
    var j = pos;
    while (j < text.length && CN_CHARS.indexOf(text[j]) >= 0) j++;
    if (j === pos) return { v: null, end: pos };
    return { v: cnToInt(text.slice(pos, j)), end: j };
  }

  function _matchCnVerseTail(text, pos, v1) {
    var n = text.length;
    if (pos >= n) return null;
    var c = text[pos], part, end, r2, e2, p2, rl, verses, p;
    if (c === '节') {
      end = pos + 1; part = null;
      /* 节后「中」是容器用法（「在…节中」），不作半节修饰；上/下仍有效 */
      if (end < n && '上下'.indexOf(text[end]) >= 0) { part = text[end]; end++; }
      if (end < n && '至到'.indexOf(text[end]) >= 0) {          // 「一节至三节」
        r2 = _readCnAt(text, end + 1);
        if (r2.v != null && text[r2.end] === '节') {
          e2 = r2.end + 1; p2 = null;
          if (e2 < n && '上下'.indexOf(text[e2]) >= 0) { p2 = text[e2]; e2++; }
          return { range: true, v1: v1, v2: r2.v, part: part, part2: p2, end: e2 };
        }
      }
      return { range: false, verses: [v1], part: part, end: end };
    }
    if ('至到~～-—'.indexOf(c) >= 0) {                          // 「三十六至三十七节」
      r2 = _readCnAt(text, pos + 1);
      if (r2.v != null && text[r2.end] === '节') {
        var e = r2.end + 1; p2 = null;
        if (e < n && '上下'.indexOf(text[e]) >= 0) { p2 = text[e]; e++; }
        if (r2.v < v1) return null;                            // 倒序拒绝
        return { range: true, v1: v1, v2: r2.v, part: null, part2: p2, end: e };
      }
      return null;
    }
    if ('、，,'.indexOf(c) >= 0) {                               // 「三十五、三十六节」
      verses = [v1]; p = pos;
      while (p < n && '、，,'.indexOf(text[p]) >= 0) {
        rl = _readCnAt(text, p + 1);
        if (rl.v == null) break;
        verses.push(rl.v); p = rl.end;
      }
      if (p < n && text[p] === '节') {
        return { range: false, verses: verses, part: null, part2: null, end: p + 1 };
      }
      return null;
    }
    return null;
  }

  // Rule 4 前置字门禁：裸节号前一个字是自然语言修饰 → 不是经文引用
  // 「第」前缀会被跳过，故回看时越过「第」（「…135首第三节」→ 首在「第」之前）
  var _MODIFIER_PREV = '哪那这有前后没无每外的此同某上下首';

  function _prevModifierAt(text, start) {
    var j = start - 1;
    while (j >= 0 && ' \u3000'.indexOf(text[j]) >= 0) j--;
    if (j >= 0 && text[j] === '第') {
      j--;
      while (j >= 0 && ' \u3000'.indexOf(text[j]) >= 0) j--;
    }
    return j >= 0 ? text[j] : '';
  }

  // ─── 解析器 ────────────────────────────────────────────────────────────────
  function RefParser(books, verseCount) {
    this.books = books;                    // {idx: {n 全名, a 简称, c 章数}}
    this.verseCount = verseCount;           // {idx: [各章最大节号]}
    this.abbr2book = {};
    this.mention2book = {};                 // E7：整书名别名（提及即切上下文）
    var idx, ab, nab;
    for (idx in books) {
      if (!books.hasOwnProperty(idx)) continue;
      ab = books[idx].a;
      this.abbr2book[ab] = +idx;
      nab = normalizeText(ab);
      if (nab && nab !== ab && this.abbr2book[nab] == null) this.abbr2book[nab] = +idx;
    }
    this.abbrs = Object.keys(this.abbr2book).sort(function (a, b) { return b.length - a.length; });
    this.singleChapter = {};
    for (idx in books) {
      if (books.hasOwnProperty(idx) && books[idx].c === 1) this.singleChapter[idx] = true;
    }
    this._refCharset = this._buildRefCharset();
  }

  RefParser.prototype._buildRefCharset = function () {
    var chars = {};
    var i, ch;
    for (i = 0; i < CN_CHARS.length; i++) chars[CN_CHARS[i]] = true;
    for (var idx in this.books) {
      if (this.books.hasOwnProperty(idx)) {
        var ab = this.books[idx].a;
        for (i = 0; i < ab.length; i++) chars[ab[i]] = true;
      }
    }
    var extra = '0123456789～~-至到，、；：。注段上下中半标题（）() \u3000参见到与和及';
    for (i = 0; i < extra.length; i++) chars[extra[i]] = true;
    for (ch in this.mention2book) { if (this.mention2book.hasOwnProperty(ch)) { for (i = 0; i < ch.length; i++) chars[ch[i]] = true; } }
    return chars;
  };

  // E7：注册书卷别名（罗马书→45 等）。mention=false 时只作「后接数字」的
  // 书卷前缀（供兼作人名/地名的简称如 约翰/雅各/罗马/希伯来/以弗所 使用），
  // 正文单独提及不切换书卷上下文，避免「约翰说」「在以弗所」串卷。
  RefParser.prototype.registerAlias = function (alias, bookIdx, mention) {
    alias = String(alias || '');
    if (!alias || this.books[bookIdx] == null) return;
    if (mention !== false) this.mention2book[alias] = +bookIdx;
    this.abbr2book[alias] = +bookIdx;      // 也进最长优先匹配表
    this.abbrs = Object.keys(this.abbr2book).sort(function (a, b) { return b.length - a.length; });
    this._refCharset = this._buildRefCharset();
  };

  RefParser.fromMeta = function (meta) {
    if (!meta || !meta.books || !meta.books.length) return null;
    var books = {}, vc = {}, i, b, arr;
    for (i = 0; i < meta.books.length; i++) {
      b = meta.books[i];
      books[b.i] = { n: b.n, a: b.a, c: b.c };
    }
    for (var k in meta.vc) {
      if (meta.vc.hasOwnProperty(k)) {
        arr = meta.vc[k];
        vc[+k] = {};
        for (var c = 0; c < arr.length; c++) vc[+k][c + 1] = arr[c];
      }
    }
    return new RefParser(books, vc);
  };

  RefParser.prototype.bookIdx = function (abbr) {
    if (abbr == null || abbr === '') return null;
    var t = normalizeText(abbr);
    if (this.abbr2book[t] != null) return this.abbr2book[t];
    if (this.abbr2book[abbr] != null) return this.abbr2book[abbr];
    return null;
  };

  RefParser.prototype.abbrOf = function (idx) {
    return this.books[idx] ? this.books[idx].a : '';
  };

  RefParser.prototype.maxVerse = function (book, chapter) {
    var bv = this.verseCount[book];
    return bv ? (bv[chapter] || 0) : 0;
  };

  RefParser.prototype._isPsalms = function (curBook, ctxBook) {
    return curBook === 19 || ctxBook === 19;
  };

  // 单字缩写前一字不在引导词集合时，仅当后随「强引用形态」才接受：
  // 中文/阿拉伯数字后紧跟阿拉伯节号或「节」（「引自但七25」「所以传十二7」）。
  // 排除「本书三章」「阿波利亚」这类正文用字——「章」不在此列。
  RefParser.prototype._strongCitationAfter = function (s, i) {
    var j = i;
    if (i >= s.length) return false;
    if (CN_CHARS.indexOf(s[i]) >= 0) {
      while (j < s.length && CN_CHARS.indexOf(s[j]) >= 0) j++;
      var nc = s[j] || '';
      // 章+节：「十二7」「七25」；或中文节号：「三节」
      if (nc >= '0' && nc <= '9') return true;
      return nc === '节';
    }
    if (s[i] >= '0' && s[i] <= '9') {
      while (j < s.length && s[j] >= '0' && s[j] <= '9') j++;
      return (s[j] || '') === ':';
    }
    return false;
  };

  // 词边界：缩写前一个字是汉字且不是引用引导词 → 只是正文用字。
  // 多字缩写（林前/撒上/罗马书…）不受此限。
  RefParser.prototype._matchBook = function (s, i, strict) {
    var prevOk = !strict || i === 0 || !_isCjk(s[i - 1]) || BOOK_LEAD_CHARS.indexOf(s[i - 1]) >= 0;
    for (var k = 0; k < this.abbrs.length; k++) {
      var ab = this.abbrs[k];
      if (s.startsWith(ab, i)) {
        if (ab.length === 1 && !prevOk && !this._strongCitationAfter(s, i + ab.length)) continue;
        return [this.abbr2book[ab], i + ab.length];
      }
    }
    return null;
  };

  // 书卷缩写后必须紧跟数字（或「标题」/「的」+数字）才算引用起点。
  RefParser.prototype._looksLikeNumberStart = function (s, i, book, singleChapter) {
    if (i >= s.length) return false;
    if (CN_CHARS.indexOf(s[i]) >= 0 && s[i] !== '百') return true;
    if (s.startsWith('标题', i)) return true;
    if (s[i] >= '0' && s[i] <= '9') {
      // E3：阿拉伯数字串后跟冒号 → 「书卷:章:节」式（弗4:13，任意书卷）
      var j = i;
      while (j < s.length && s[j] >= '0' && s[j] <= '9') j++;
      if (s[j] === ':') return true;
      return singleChapter == null || (book != null && singleChapter[book]);
    }
    // E5：「启示录的二十二章」——书名后「的」+ 数字
    if (s[i] === '的' && i + 1 < s.length && (CN_CHARS.indexOf(s[i + 1]) >= 0 || (s[i + 1] >= '0' && s[i + 1] <= '9'))) return true;
    return false;
  };

  RefParser.prototype._readCn = function (s, i) {
    var j = i;
    while (j < s.length && CN_CHARS.indexOf(s[j]) >= 0) j++;
    if (j === i) return [null, i];
    return [cnToInt(s.slice(i, j)), j];
  };

  RefParser.prototype._readAscii = function (s, i) {
    var j = i;
    while (j < s.length && s[j] >= '0' && s[j] <= '9') j++;
    if (j === i) return [null, i];
    return [parseInt(s.slice(i, j), 10), j];
  };

  // ─── 主解析 ────────────────────────────────────────────────────────────────
  // region=true ：raw 整段都是引用文字（串珠/括号引用串，正版口径）
  // region=false：在注解/正文全文里启发式扫描（books 正文口径）
  // opts: { lockBook } — 锁定书卷上下文（注解弹窗渲染：相对引用始终用初始上下文）
  RefParser.prototype.parse = function (raw, ctxBook, ctxChapter, region, ctxVerse, opts) {
    var res = ParseResult();
    var self = this;
    var src = raw == null ? '' : String(raw);
    var lead = src.length - src.replace(/^\s+/, '').length;
    var text = src.replace(/^\s+|\s+$/g, '');
    while (text.length >= 2 && text[0] === '"' && text.slice(-1) === '"') {
      text = text.slice(1, -1).replace(/^\s+|\s+$/g, '');
      lead++;
    }
    res.offset = lead;
    if (!text) return res;
    text = normalizeText(text);
    text = text.replace(/（/g, '(').replace(/）/g, ')');
    // 以下预处理一律等长替换，保证 lo/hi 可直接映射回 raw 偏移。
    while (text.length >= 2 && text[0] === '(' && text.slice(-1) === ')') {
      text = '\x03' + text.slice(1, -1) + '\x03';
    }
    text = text.replace(/\([一二三四五六七八九十]{1,2}\)/g, function (m) {
      return new Array(m.length + 1).join('\x03');
    });
    // 左括号 = 新引用组边界，右括号只作分隔（括注里常藏着可点引用）
    text = text.replace(/[(（]/g, '\x01').replace(/[)）]/g, '\x02');

    // 「说明文字—引用」：破折号后（或前）是纯引用文字才递归解析（串珠短条目）
    if (text.indexOf('—') >= 0 && this._refCharset) {
      var _i = text.lastIndexOf('—');
      var _seg = text.slice(_i + 1);
      var _tail = _seg.replace(/^\s+|\s+$/g, '');
      if (_tail && _allInCharset(_tail)) {
        var _off = _i + 1 + (_seg.length - _tail.length);
        var sub = this.parse(_tail, ctxBook, ctxChapter, region, ctxVerse, opts);
        if (sub.refs.length) {
          _shiftResult(sub, _off, lead);
          return sub;
        }
      }
      _seg = text.slice(0, _i);
      var _head = _seg.replace(/^\s+|\s+$/g, '');
      if (_head && _allInCharset(_head)) {
        var _off2 = _seg.length - _seg.replace(/^\s+/, '').length;
        var sub2 = this.parse(_head, ctxBook, ctxChapter, region, ctxVerse, opts);
        if (sub2.refs.length) {
          _shiftResult(sub2, _off2, lead);
          return sub2;
        }
      }
    }

    var n = text.length;
    var curBook = ctxBook == null ? null : +ctxBook;
    var curCh = ctxChapter == null ? null : +ctxChapter;
    var curCh2 = null, curBook2 = null;
    var part = null;
    var compare = false;
    var parenStart = -1;
    var parenOpenPos = -1;               // 真实括号 '(' 的位置（区分句首豁免）
    var parenHasRef = false;
    // 括注紧跟在节号之后（「太十三31～32（十七20）」）＝同一引用组的补充，
    // 括注内的裸数字沿用该引用；其余括注（含段首枚举「（2）」）不做无据推断
    var parenAfterVerse = false;
    var parenStack = [];                 // E9：括号现场存档
    var parenDepth = 0;                  // 实际括号嵌套深度（data-paren 标记用）
    var bookScope = false;
    var fresh = false;
    var mode = 'NONE';                  // 'CH'=已读章未见节；'VERSE'=已产出节引用
    var anchor = false;
    var anchorPos = -1;
    var refLo = -1, anchorLo = -1;
    var chViaZhang = false;              // E1：章号由「章/篇」后缀确认
    var dropIdx = {};                   // 注N 指针吞掉的锚点引用索引
    var lockBook = !!(opts && opts.lockBook);
    var initBook = curBook, initCh = curCh;
    // ── 上下文收缩（books 正文口径） ──
    // curBookAnchor：当前书卷由本段显式书卷锚点/可信书名提及确立（非篇默认）。
    // weakCtx：篇默认带章号（读经行/推断所得）→ 只采信「与默认同章」的裸引用；
    // 段落无显式锚点时，自带新章的裸引用（「十二7」）不借默认书卷，直接不识别。
    var curBookAnchor = false;
    var weakCtx = !region && !lockBook && ctxChapter != null && ctxChapter > 0;
    var weakBlocked = false;

    function _allInCharset(s) {
      for (var i2 = 0; i2 < s.length; i2++) {
        if (!self._refCharset[s[i2]]) return false;
      }
      return true;
    }

    function _shiftResult(r, off, baseLead) {
      for (var i2 = 0; i2 < r.refs.length; i2++) {
        if (r.refs[i2].lo >= 0) { r.refs[i2].lo += off; r.refs[i2].hi += off; }
      }
      for (var j2 = 0; j2 < r.notes.length; j2++) {
        if (r.notes[j2].lo >= 0) { r.notes[j2].lo += off; r.notes[j2].hi += off; }
      }
      r.offset = baseLead;
    }

    function _emitVerseRef(book, chapter, v1, v2, p1, p2, lo, hi) {
      if (weakCtx && !curBookAnchor) {
        if (weakBlocked || chapter !== ctxChapter) {
          weakBlocked = true;
          mode = 'VERSE'; compare = false; fresh = false; refLo = -1;
          if (lockBook) { curBook = initBook; curCh = initCh; }
          return false;
        }
      }
      res.refs.push(Ref(book, chapter, v1, null, v2, p1, compare, lo, hi, null, p2, parenDepth > 0));
      mode = 'VERSE'; compare = false; fresh = false; refLo = -1;
      if (lockBook) { curBook = initBook; curCh = initCh; }
      return true;
    }

    function close(end) {
      if (mode === 'CH' && (anchor || part === '标题' || parenStart >= 0 || bookScope || region)
          && curBook != null && curCh != null) {
        // 整章引用必须落在该书卷实际章数内（「约一百」「三一神」否决）
        if (curCh >= 1 && curCh <= self.books[curBook].c) {
          var lo = refLo >= 0 ? refLo : anchorLo;
          res.refs.push(Ref(curBook, curCh, 0, curCh2, null, part, compare,
                            lo, end, curBook2, null, parenDepth > 0));
          compare = false;
          if (curBook2 != null) curBook = curBook2;
        }
      }
      curBook2 = null; curCh2 = null;
      mode = 'NONE'; part = null; refLo = -1; bookScope = false; fresh = false;
      chViaZhang = false;
    }

    var pos = 0;
    // 开头「3～32：」：串珠平行经文段（正文模式跳过，避免编号误判）
    if (!region) {
      var m0 = /^\s*\d+\s*[～~\-—]\s*\d+\s*[：:]/.exec(text);
      if (m0) pos = m0[0].length;
    }

    var ch0, start, prevLo, rdcn, chv, nxt, hit, nb, np, j, k, m, r2, vt, vBook, vCh, vi;

    while (pos < n) {
      ch0 = text[pos];

      // ── 句子 / 段落 / 括号开边界 ──
      if (ch0 === '\x01') {
        parenDepth++;
        // 紧接节号后的括注是同一引用的补充（「太十三31～32（十七20）」）：
        // 不收口、不重置，只存档现场（内容沿用运行上下文）
        j = pos - 1;
        while (j >= 0 && text[j] === '\x02') j--;
        if (j >= 0 && ((text[j] >= '0' && text[j] <= '9') || '上下半'.indexOf(text[j]) >= 0)) {
          parenStack.push({ book: curBook, ch: curCh, anchor: curBookAnchor,
            hadAnchor: false, anchorBook: null, anchorCh: null, anchorCompare: false,
            noLeak: true, openPos: parenOpenPos });
          parenOpenPos = pos;
          parenStart = pos; parenHasRef = false; parenAfterVerse = true; pos++;
          continue;
        }
        // E9：括注开 → 收口 + 存档现场。内容沿用运行书卷/章（books 口径：
        // 「罗马书（五12~八39）」的括注用罗马书解析）。
        // 收缩后：括注内若出现显式书卷锚点（且非「参/见」对照引用），
        // 收口时把该锚点带出括号（「（创十三15~16）这是重复在十二7」）；
        // 其余情况仍恢复外层现场。
        parenStack.push({ book: curBook, ch: curCh, anchor: curBookAnchor,
          hadAnchor: false, anchorBook: null, anchorCh: null, anchorCompare: false,
          noLeak: false, openPos: parenOpenPos });
        parenOpenPos = pos;
        close(pos);
        anchor = false; refLo = -1;
        parenStart = pos; parenHasRef = false; parenAfterVerse = false;
        pos++;
        continue;
      }
      if (ch0 === '。' || ch0 === 'ˍ' || ch0 === '\n') {
        // 句子/段落边界：收口未决引用。region 口径回落本条所属卷章（正版口径）；
        // books 正文口径保持运行书卷/章（职事书报「…九章一节：…。再读十八节」
        // 的段内续接依赖跨句继承，旧实现同此口径）
        close(pos);
        if (region) {
          curBook = ctxBook == null ? null : +ctxBook;
          curCh = ctxChapter == null ? null : +ctxChapter;
        }
        curCh2 = null;
        anchor = false; refLo = -1;
        compare = false;
        parenStart = pos;                 // 裸章豁免起点（正版口径）
        parenHasRef = false;
        parenAfterVerse = false;
        pos++;
        continue;
      }

      // ── 句读 / 括号闭边界 ──
      if ('，、；：！？“”‘’\u0002\u0003'.indexOf(ch0) >= 0) {
        close(pos);
        compare = false;
        pos++;
        if (ch0 === '\u0002') {
          if (parenDepth > 0) parenDepth--;
          parenStart = -1;
          if (parenStack.length) {        // E9：恢复括号前现场 / 带出显式锚点
            var saved = parenStack.pop();
            parenOpenPos = saved.openPos;
            if (saved.hadAnchor && !saved.anchorCompare && !saved.noLeak && !lockBook) {
              curBook = saved.anchorBook;
              curCh = saved.anchorCh;
              curBookAnchor = true;
            } else {
              curBook = saved.book; curCh = saved.ch;
              curBookAnchor = saved.anchor;
            }
            anchor = false; refLo = -1;
          } else {
            parenOpenPos = -1;
          }
          parenHasRef = false;
          parenAfterVerse = false;
        }
        continue;
      }

      // ── 参/见 = 对照参考标志（作用于紧随其后的引用） ──
      // 仅当后面确实像引用时才置位，避免正文「看见/参加…」把整段标成对照引用
      // （这会让括号内的显式书卷锚点被误判为不可外传）。
      if (ch0 === '参' || ch0 === '见') {
        close(pos);
        var _pnext = pos + 1;
        if (_pnext < n && '阅看'.indexOf(text[_pnext]) >= 0) _pnext++;
        while (_pnext < n && ' \u3000'.indexOf(text[_pnext]) >= 0) _pnext++;
        var _nc = text[_pnext] || '';
        if (_nc && (_nc === '\x01' || _nc === '第' || this._strongCitationAfter(text, _pnext)
            || this._matchBook(text, _pnext, true))) {
          compare = true;
        }
        pos++;
        if (pos < n && '阅看'.indexOf(text[pos]) >= 0) pos++;
        continue;
      }

      // ── 注N = 注解跳转指针 ──
      if (ch0 === '注') {
        var _noteLo = pos;
        if (region) close(pos);           // 「利二注」先收口整章引用
        j = pos - 1;
        while (j >= 0 && ' \u3000'.indexOf(text[j]) >= 0) j--;
        var _keepVerse = j >= 0 && '与和及并、，'.indexOf(text[j]) >= 0;
        if (region && !_keepVerse) {
          var _k = j, _there = false;
          while (_k >= 0 && ' \u3000见参\x01'.indexOf(text[_k]) >= 0) _k--;
          if (_k >= 1 && text.slice(_k - 1, _k + 1) === '该处') _there = true;
          if (j >= 1 && text[j] === '见' && text[j - 1] === '\x01') _there = true;
          _keepVerse = _there || (_k >= 0 && _k !== j && '与和及并、，'.indexOf(text[_k]) >= 0);
        }
        pos++;
        var rdA = this._readAscii(text, pos);
        var noteNum = rdA[0];
        if (noteNum != null) pos = rdA[1];
        var _to = null;
        if (pos < n && '至到'.indexOf(text[pos]) >= 0) {
          var rdA2 = this._readAscii(text, pos + 1);
          if (rdA2[0] != null) {
            pos = rdA2[1];
            if (region && noteNum && pos < n && text[pos] === '注') {
              var rdA3 = this._readAscii(text, pos + 1);
              if (rdA3[0] != null) { _to = [rdA2[0], rdA3[0]]; pos = rdA3[1]; }
            }
          }
        }
        var ps = matchParaSeq(text, pos);
        if (ps && ps.para != null) pos = ps.end;
        if (region && !noteNum && res.refs.length) {
          var _a = res.refs[res.refs.length - 1];
          if (_a.v1 && (_a.v2 || _a.chapter2) && !_keepVerse) continue;
          res.notes.push(NoteRef(_a.book, _a.chapter, _a.v1, 0, 0, _keepVerse,
                                  Math.min(_noteLo, _a.lo), pos, _a));
          if (!_keepVerse) dropIdx[res.refs.length - 1] = true;
          continue;
        }
        if (noteNum != null) {
          var _anchorLo = -1, _b, _c, _v0;
          if (res.refs.length && res.refs[res.refs.length - 1].v1) {
            _b = res.refs[res.refs.length - 1].book;
            _c = res.refs[res.refs.length - 1].chapter;
            _v0 = res.refs[res.refs.length - 1].v1;
            _anchorLo = res.refs[res.refs.length - 1].lo;
          } else if (region && res.refs.length && res.refs[res.refs.length - 1].part === '标题') {
            _b = res.refs[res.refs.length - 1].book;
            _c = res.refs[res.refs.length - 1].chapter;
            _v0 = 0;
            _anchorLo = res.refs[res.refs.length - 1].lo;
          } else {
            _b = ctxBook; _c = ctxChapter; _v0 = ctxVerse || 0;
          }
          if (_b != null) {
            var _nrLo = _noteLo;
            if (!_keepVerse && _anchorLo >= 0) _nrLo = Math.min(_noteLo, _anchorLo);
            res.notes.push(NoteRef(_b, _c || 1, _v0, noteNum, ps ? (ps.para || 0) : 0,
                                    _keepVerse, _nrLo, pos, null, _to));
            if (res.refs.length && !_keepVerse) {
              dropIdx[res.refs.length - 1] = true;
            }
          }
        }
        continue;
      }

      // 续接段号序列（「注1二、三段」剥完首段后的「、三段」）：跳过，不当章号
      var ps2 = matchParaSeq(text, pos);
      if (ps2 && ps2.para != null) { pos = ps2.end; continue; }

      // E5：「第」前缀跳过（第三章/第十九节/第2段/第一次…由后续分支裁决）
      if (ch0 === '第' && pos + 1 < n
          && (CN_CHARS.indexOf(text[pos + 1]) >= 0 || (text[pos + 1] >= '0' && text[pos + 1] <= '9'))) {
        pos++;
        continue;
      }

      // ── 书卷缩写（最长优先） ──
      hit = this._matchBook(text, pos, !region);
      if (hit) {
        nb = hit[0]; np = hit[1];
        if (this._looksLikeNumberStart(text, np, nb, this.singleChapter)) {
          close(pos);
          curBook = nb; curCh = null; curCh2 = null;
          curBookAnchor = true;
          if (parenStack.length) {
            var _fr = parenStack[parenStack.length - 1];
            _fr.hadAnchor = true; _fr.anchorBook = nb; _fr.anchorCh = null;
            _fr.anchorCompare = compare;
          }
          anchor = true; anchorPos = np; anchorLo = pos; refLo = pos; fresh = true;
          if (parenStart >= 0) parenHasRef = true;
          pos = np;
          continue;
        }
        // E7：整书名提及（后不接数字）→ 切换书卷上下文，不设锚。
        // 只有可信书名才注册为 mention；切换时清空旧章号。
        if (this.mention2book[this._aliasAt(text, pos, np)] != null && !lockBook) {
          curBook = nb; curCh = null; curCh2 = null;
          curBookAnchor = true;
          if (parenStart >= 0) parenHasRef = true;
        }
        pos = np;
        continue;
      }

      if (ch0 === '百') { pos++; continue; }   // 单独「百」不是章号（「利百加」）

      // E5：mode CH 且「的」后随数字（「三章的十九节」「六章的十七」）→ 跳过「的」
      if (ch0 === '的' && mode === 'CH' && pos + 1 < n
          && (CN_CHARS.indexOf(text[pos + 1]) >= 0 || (text[pos + 1] >= '0' && text[pos + 1] <= '9'))) {
        pos++;
        continue;
      }

      // ── 中文数字：章号 / 节号候选 ──
      if (CN_CHARS.indexOf(ch0) >= 0) {
        start = pos; prevLo = refLo;
        rdcn = this._readCn(text, pos);
        chv = rdcn[0];
        if (chv == null) { pos = rdcn[1]; continue; }
        pos = rdcn[1];
        nxt = text[pos] || '';

        // E2：裸中文节号「三十七节」「三十六至三十七节」「三十五、三十六节」「一节至三节」
        vt = null;
        if (nxt === '节' || '至到~～-、，,'.indexOf(nxt) >= 0) {
          vt = _matchCnVerseTail(text, pos, chv);
        }
        if (vt) {
          vBook = curBook != null ? curBook : ctxBook;
          vCh = curCh != null ? curCh : ctxChapter;
          if (vBook != null && vCh == null && this.singleChapter[vBook] != null) vCh = 1;
          var _pm = _prevModifierAt(text, start);
          if (vBook != null && vCh != null
              && !(_pm && _MODIFIER_PREV.indexOf(_pm) >= 0)) {
            var _vlo = refLo >= 0 ? refLo : start;
            if (vt.range) {
              if (_emitVerseRef(vBook, vCh, vt.v1, vt.v2, vt.part, vt.part2, _vlo, vt.end)) {
                res.refs[res.refs.length - 1].jie = true;
              }
            } else {
              // 列表（「三十五、三十六节」）：各节同区间，由桥接层合并为单一 span
              for (vi = 0; vi < vt.verses.length; vi++) {
                if (_emitVerseRef(vBook, vCh, vt.verses[vi], null, null, null,
                                  _vlo, vt.end)) {
                  res.refs[res.refs.length - 1].jie = true;
                }
              }
              refLo = -1;
            }
            if (parenStart >= 0) parenHasRef = true;
            pos = vt.end;
            continue;
          }
        }

        // E1：章号由「章/篇」确认后，中文数字 = 节号（「六章十七」「三章十九至二十一节」）
        if (mode === 'CH' && chViaZhang && curBook != null && curCh != null) {
          var _after = text[pos] || '';
          var _looksVerse = _after === '' ||
            '节至到~～-、，,；。！？)）\x02\x03上中下'.indexOf(_after) >= 0;
          if (_looksVerse) {
            var _v1 = chv, _v2 = null, _vend = pos, _vp = null;
            if ('至到~～-'.indexOf(_after) >= 0) {
              r2 = this._readCn(text, pos + 1);
              if (r2[0] != null && r2[0] > 0) { _v2 = r2[0]; _vend = r2[1]; }
            }
            if (_vend < n && text[_vend] === '节') _vend++;
            if (_vend < n && '上下'.indexOf(text[_vend]) >= 0) { _vp = text[_vend]; _vend++; }
            if (_v2 == null || _v2 > _v1) {
              _emitVerseRef(curBook, curCh, _v1, _v2, _vp, null,
                            refLo >= 0 ? refLo : start, _vend);
              if (parenStart >= 0) parenHasRef = true;
              pos = _vend;
              continue;
            }
          }
        }

        // 章号必须由后继内容证实，否则只是正文计数
        var _viaZhang = false;
        if (nxt === '章' || (nxt === '篇' && this._isPsalms(curBook, ctxBook))) {
          pos++; _viaZhang = true;
        } else if (text.startsWith('标题', pos) || text.startsWith('篇标题', pos)) {
          // 篇题后缀（见下）
        } else if ((nxt >= '0' && nxt <= '9') || '～~-至到'.indexOf(nxt) >= 0) {
          // 节号/章范围证实
        } else if ('；。）'.indexOf(nxt) >= 0
                   && parenOpenPos >= 0 && start === parenOpenPos + 1) {
          // 括注开头裸章（「（四四；）」）；段首/句首不算豁免
        } else if (CN_CLASSIFIERS.indexOf(nxt) >= 0
                   || (!region && start !== anchorPos
                       && !(parenOpenPos >= 0 && start === parenOpenPos + 1))) {
          pos = rdcn[1]; // 已读，跳过（丢弃正文计数）
          continue;
        }
        close(start);
        curCh2 = null;
        curCh = chv;
        if (parenStack.length) {
          var _fc = parenStack[parenStack.length - 1];
          if (_fc.hadAnchor && _fc.anchorBook === curBook) _fc.anchorCh = curCh;
        }
        mode = 'CH'; fresh = true; chViaZhang = _viaZhang;
        refLo = prevLo >= 0 ? prevLo : start;
        // 章范围：「九～十」「撒上十六～撒下二四」
        if (pos < n && '～~-至到'.indexOf(text[pos]) >= 0) {
          r2 = this._readCn(text, pos + 1);
          if (r2[0]) {
            curCh2 = r2[0]; pos = r2[1];
          } else if (region) {
            var _hit2 = this._matchBook(text, pos + 1, false);
            if (_hit2) {
              var _rc2 = this._readCn(text, _hit2[1]);
              if (_rc2[0] != null && _hit2[0] > curBook
                  && !(_rc2[1] < n && text[_rc2[1]] >= '0' && text[_rc2[1]] <= '9')) {
                curBook2 = _hit2[0]; curCh2 = _rc2[0]; pos = _rc2[1];
              }
            }
          }
        }
        // 「四二至四五章」「六～七章」后缀；诗篇「三～七篇」「一四六～一五○每篇」
        if (curCh2 != null && pos < n) {
          if (text[pos] === '章') { pos++; bookScope = true; }
          else if (this._isPsalms(curBook, ctxBook)
                   && (text[pos] === '篇' || text.startsWith('每篇', pos))) {
            pos += text.startsWith('每篇', pos) ? 2 : 1;
            bookScope = true;
          }
        }
        if (text.startsWith('标题', pos)) { part = '标题'; pos += 2; }
        else if (text.startsWith('篇标题', pos)) { part = '标题'; pos += 3; }
        continue;
      }

      // ── 阿拉伯数字：节号候选 ──
      if (ch0 >= '0' && ch0 <= '9') {
        start = pos;
        // 入账前的括注状态：下面读到数字本身会置 parenHasRef=true，
        // 必须先快照，否则「（2）」这类枚举会给自己当证据
        var _parenHadRef = parenHasRef;
        var rdv = this._readAscii(text, pos);
        var v = rdv[0];
        if (v == null) { pos = rdv[1] + 1; continue; }
        pos = rdv[1];

        // E3：「弗4:13」——紧跟显式书卷的阿拉伯数字是章号（冒号后为节号）
        if (anchor && anchorPos === start && pos < n && text[pos] === ':') {
          close(start);
          curCh = v; mode = 'CH'; fresh = true; chViaZhang = false;
          if (parenStack.length) {
            var _fa = parenStack[parenStack.length - 1];
            if (_fa.hadAnchor && _fa.anchorBook === curBook) _fa.anchorCh = curCh;
          }
          refLo = refLo >= 0 ? refLo : start;
          pos++;
          var rdc = this._readAscii(text, pos);
          if (rdc[0] != null) {
            pos = rdc[1];
            var _cv1 = rdc[0], _cv2 = null, _csuf = null;
            if (pos < n && '上中下'.indexOf(text[pos]) >= 0) { _csuf = text[pos]; pos++; }
            if (pos < n && '～~-至到'.indexOf(text[pos]) >= 0) {
              var rdc2 = this._readAscii(text, pos + 1);
              if (rdc2[0] != null) { _cv2 = rdc2[0]; pos = rdc2[1]; }
            }
            if (curBook != null) {
              _emitVerseRef(curBook, curCh, _cv1, _cv2, _csuf, null,
                            refLo >= 0 ? refLo : start, pos);
              if (parenStart >= 0) parenHasRef = true;
            }
          }
          continue;
        }

        var v2 = null, chapter2 = null, suf = null, suf2 = null;
        var _jie = false;
        var _k = pos;
        if (_k < n && text[_k] === '节') { _jie = true; _k++; }
        /* 节后「中」是容器用法，不吸收；数字直挂位置（无节，如 13下）时中仍是半节 */
        if (_k < n && (_jie ? '上下' : '上中下').indexOf(text[_k]) >= 0) { suf = text[_k]; _k++; }
        var _r = _k;
        while (_r < n && ' \u3000'.indexOf(text[_r]) >= 0) _r++;
        if (_r < n && '～~-至到'.indexOf(text[_r]) >= 0) {
          _r++;
          while (_r < n && ' \u3000'.indexOf(text[_r]) >= 0) _r++;
          var rdA2 = this._readAscii(text, _r);
          if (rdA2[0] != null) {
            v2 = rdA2[0]; pos = rdA2[1];
          } else if (_r < n && CN_CHARS.indexOf(text[_r]) >= 0) {
            // 跨章区间：「二28～三24」终点写作「章+节」
            var rcn = this._readCn(text, _r);
            if (rcn[0] != null) {
              var rda3 = this._readAscii(text, rcn[1]);
              if (rda3[0] != null && curCh != null && rcn[0] > curCh) {
                chapter2 = rcn[0]; v2 = rda3[0]; pos = rda3[1];
              } else if (rda3[0] != null && curCh != null && rcn[0] < curCh) {
                // E8：倒序跨章范围（「八39~五12」）→ 整段否决
                pos = rda3[1];
                continue;
              }
            }
          }
        }
        if (v2 == null) {
          pos = _k;                          // 无范围：只消费「节/上/中/下」
        } else {
          var _jie2 = false;
          if (pos < n && text[pos] === '节') { _jie = true; _jie2 = true; pos++; }
          if (pos < n && (_jie2 ? '上下' : '上中下').indexOf(text[pos]) >= 0) { suf2 = text[pos]; pos++; }
        }
        if (pos < n && text[pos] === '节') { _jie = true; pos++; }
        // 注意：此处不能把本数字记入「括注已有引用」——门禁可能随后拒绝它
        // （「（2）」的 2），只有下方 list/emit 真正产出引用时才记账

        // E4：裸数字+顿号列表「15、17节」「23、24节」——列表整体以单一「节」收尾
        // 才算；首数自带「节」时（「2节，3节」）各数为独立引用（不合并不吞并）
        if (v2 == null && !_jie && pos < n && '、，,'.indexOf(text[pos]) >= 0) {
          var _lp = pos, _lv = [v], _lvPos = [start], _okList = false;
          while (_lp < n && '、，,'.indexOf(text[_lp]) >= 0) {
            var rdl = this._readAscii(text, _lp + 1);
            if (rdl[0] == null) break;
            _lv.push(rdl[0]); _lvPos.push(_lp + 1); _lp = rdl[1];
          }
          if (_lp < n && text[_lp] === '节') {
            _okList = true;
            if (curBook != null && curCh != null) {
              // 列表整体一个「节」收尾：各节同区间，桥接层合并为单一 span
              var _lo0 = refLo >= 0 ? refLo : start;
              for (vi = 0; vi < _lv.length; vi++) {
                if (_emitVerseRef(curBook, curCh, _lv[vi], null, null, null,
                                  _lo0, _lp + 1)) {
                  res.refs[res.refs.length - 1].jie = true;
                }
              }
              refLo = -1;
              if (parenStart >= 0) parenHasRef = true;
            }
            pos = _lp + 1;
          }
          if (_okList) continue;
        }

        if (curBook == null) { refLo = -1; continue; }

        // ── 正文模式：裸阿拉伯数字的「节号证据」门禁 ──────────────────
        // 只有拿到阳性证据才按节号处理，否则 continue（保留纯文本）：
        //   ① 节号/位置后缀（「2节」「3上」「5～6」）
        //   ② fresh：紧跟显式书卷+章（「太五3」）
        //   ③ 顿号/逗号续接（「太五3，4」）——仅当本段已有引用在案；
        //      没有前序引用时「，3」只是正文/纲目里的并列编号
        //   ④ 括注：紧接节号的补充括注（「太五3（5）」），或括注内已出现过
        //      引用/书卷（「（太五3，5）」）——括注自身建立不了证据
        // 反例：「12个」「1980年」「12页」等正文计数，以及附录/纲目编号
        //       「2 教导门徒祷告」「（2）教导门徒」——编号不是经节。
        // 注意：段首 start===0 时没有「前一个字符」，_prev 为空串；
        //       而 ''.indexOf('') 恒为 0，若不断言非空，段首编号会被
        //       误判为「逗号续接」并继承 ctx 章号，渲染成经文引用。
        var _prev = start > 0 ? text[start - 1] : '';
        var _prevSep = _prev !== '' && '，、,'.indexOf(_prev) >= 0
                       && (res.refs.length > 0 || _parenHadRef);
        var _inParenBare = parenStart >= 0 && curCh != null
                           && (_parenHadRef || parenAfterVerse);
        var _nextIsClassifier = pos < n && CN_CLASSIFIERS.indexOf(text[pos]) >= 0;
        var _nextIsPage = pos < n && text[pos] === '页';
        if (!region && v2 == null && !_jie && !suf && !fresh && !_prevSep && !_inParenBare) {
          continue;                          // 正文裸数字：非节号
        }
        if (!region && (_nextIsClassifier || _nextIsPage)) {
          continue;                          // 「12个」「12页」「一百二十年」类
        }

        // books 口径：裸「N节」沿用运行章（运行初始值即 ctx），不重置到 ctx
        var chapter = curCh;
        if (chapter == null) {
          if (this.singleChapter[curBook] != null) chapter = 1;
          else { refLo = -1; continue; }
        }
        var _lo = refLo >= 0 ? refLo : start;
        var _emitted = _emitVerseRef(curBook, chapter, v, v2 == null ? null : v2, suf, suf2,
                      _lo, pos);
        if (_emitted) {
          res.refs[res.refs.length - 1].jie = _jie;   // 裸节标记（span 合并用）
        }
        if (parenStart >= 0) parenHasRef = true;
        // 跨章节区间须写进同一条 Ref（chapter2）
        if (_emitted && chapter2 != null && res.refs.length) {
          var _lr = res.refs[res.refs.length - 1];
          _lr.chapter2 = chapter2;
          _lr.part2 = suf2 || _lr.part2;
        }
        continue;
      }

      // 整章引用遇到正文文字即收口（「民二十的错误」区间只到「二十」）
      if (mode === 'CH' && _isCjk(ch0) && CN_CHARS.indexOf(ch0) < 0) {
        close(pos);
        pos++;
        continue;
      }

      pos++;                                  // 分隔符等一律跳过
    }

    close(n);

    // 紧接节号的「注N」表示看该节注解：锚点经文被隐去（与/和/及 连接时保留）
    if (Object.keys(dropIdx).length) {
      res.refs = res.refs.filter(function (_r, _i2) { return !dropIdx[_i2]; });
    }
    // 「一四六～一五○每篇之首尾」：每篇首节与末节（正版对「首尾」同样特判）
    if (region && text.indexOf('首尾') >= 0) {
      var _p = text.indexOf('首尾');
      for (var _ri = res.refs.length - 1; _ri >= 0; _ri--) {
        var _rr = res.refs[_ri];
        if (_rr.v1 === 0 && _rr.book2 == null && _rr.hi >= 0 && _rr.hi <= _p) {
          var _exp = [];
          for (var _cc = _rr.chapter; _cc <= (_rr.chapter2 || _rr.chapter); _cc++) {
            var _mx = this.maxVerse(_rr.book, _cc);
            if (_mx) {
              _exp.push(Ref(_rr.book, _cc, 1, null, null, null, _rr.compare, _rr.lo, _p + 2));
              _exp.push(Ref(_rr.book, _cc, _mx, null, null, null, _rr.compare, _rr.lo, _p + 2));
            }
          }
          if (_exp.length) res.refs.splice(_ri, 1, _exp[0], _exp[1]);
          break;
        }
      }
    }
    return res;
  };

  // ─── 校验 ─────────────────────────────────────────────────────────────────
  RefParser.prototype.valid = function (r) {
    if (r.book == null || !this.books[r.book]) return false;
    if (!(r.chapter >= 1 && r.chapter <= this.books[r.book].c)) return false;
    if (r.book2 != null) {                   // 跨卷整章区间
      return r.book2 > r.book && r.v1 === 0 && r.chapter2 != null
        && r.chapter2 >= 1 && r.chapter2 <= (this.books[r.book2] ? this.books[r.book2].c : 0);
    }
    if (r.chapter2 != null && r.chapter <= r.chapter2
        && r.chapter2 <= this.books[r.book].c) {
      if (r.v1 === 0) return true;           // 整章区间
      if (r.v2) {                            // 跨章节区间两端各自校验
        var mx1 = this.maxVerse(r.book, r.chapter);
        var mx2 = this.maxVerse(r.book, r.chapter2);
        return !!(mx1 && mx2 && r.v1 >= 1 && r.v1 <= mx1 && r.v2 >= 1 && r.v2 <= mx2);
      }
    }
    if (r.v1 === 0) return true;
    var mx = this.maxVerse(r.book, r.chapter);
    if (!mx) return false;
    var hi = r.v2 || r.v1;
    return r.v1 >= 1 && r.v1 <= mx && hi >= 1 && hi <= mx;
  };

  RefParser.prototype._aliasAt = function (text, pos, end) {
    return text.slice(pos, end);
  };

  win.BKRefParser = { RefParser: RefParser, normalizeText: normalizeText, cnToInt: cnToInt, matchParaSeq: matchParaSeq, CN_CHARS: CN_CHARS };
}(window));
