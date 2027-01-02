/*!
 * ref-detector.js — 中文经文引用检测与包裹（重构版）
 * ==================================================
 * 引擎已切换为 ref-parser.js（移植自 bible 项目 ref_link_parser.py 的
 * 权威串珠/注解文法，含章/节越界校验），本模块只做渲染层适配：
 *   · 将 Ref/NoteRef 渲染为 <span class="scripture-ref" data-refs="…"> 与
 *     <span class="scripture-ref fn-ref" data-vkey data-fn>；
 *   · 正文口径：整章引用（v1==0）不包裹（防「约四十」类误识别的既有约定）；
 *   · 相邻引用以 顿号/逗号 续接时合并为一个 span（「太一3,5」「弗一4，7」）；
 *   · 「至/到」连接的两条引用合并为范围键（跨章 罗5:12-8:39 / 同章逐节展开），
 *     倒序跨章（弗六9至五18）整组否决；
 *   · 括号内引用不更新外层 book/ch 上下文（data-paren="1"，由解析器存档/恢复）。
 *
 * 数据：window.BK_BIBLE_BOOKS_META（tools/export_bible_meta.py 从 bible 项目
 *       resource/zh_rcv.db 生成）——缺失时退化为纯文本（严格模式）。
 *
 * 暴露: window.BKRef（与旧版接口兼容）
 *   .wrapRefs(text, ctxStr, opts) → HTML string
 *   .expandCnRefs(refText, defBook, defCh) → string[]
 *   .scanCtx / .inferChapterCtx / .escHtml / .cnToInt …
 */
(function (win) {
  'use strict';

  // ── 书卷名映射（完整名 / 别名 → 缩写；整书名注册进解析器做提及切换） ──
  var FULL_BOOK_MAP = {
    '创世记':'创','出埃及记':'出','利未记':'利','民数记':'民','申命记':'申',
    '约书亚记':'书','士师记':'士','路得记':'得',
    '撒母耳记上':'撒上','撒母耳记下':'撒下',
    '列王纪上':'王上','列王纪下':'王下',
    '历代志上':'代上','历代志下':'代下',
    '以斯拉记':'拉','尼希米记':'尼','以斯帖记':'斯',
    '约伯记':'伯','诗篇':'诗','箴言':'箴','传道书':'传','雅歌':'歌',
    '以赛亚书':'赛','耶利米书':'耶','耶利米哀歌':'哀',
    '以西结书':'结','但以理书':'但',
    '何西阿书':'何','约珥书':'珥','阿摩司书':'摩','俄巴底亚书':'俄',
    '约拿书':'拿','弥迦书':'弥','那鸿书':'鸿','哈巴谷书':'哈',
    '西番雅书':'番','哈该书':'该','撒迦利亚书':'亚','玛拉基书':'玛',
    '马太福音':'太','马可福音':'可','路加福音':'路','约翰福音':'约',
    '马太':'太','马可':'可','路加':'路','约翰':'约',
    '行传':'徒','哀歌':'哀','雅各':'雅',
    '使徒行传':'徒','罗马书':'罗','罗马':'罗',
    '哥林多前书':'林前','哥林多后书':'林后',
    '加拉太书':'加','以弗所书':'弗','腓立比书':'腓','歌罗西书':'西',
    '帖撒罗尼迦前书':'帖前','帖撒罗尼迦后书':'帖后',
    '提摩太前书':'提前','提摩太后书':'提后',
    '腓利门书':'门','希伯来书':'来','雅各书':'雅',
    '彼得前书':'彼前','彼得后书':'彼后',
    '约翰壹书':'约壹','约翰贰书':'约贰','约翰叁书':'约叁',
    '约翰一书':'约壹','约翰二书':'约贰','约翰三书':'约叁',
    '犹大书':'犹','启示录':'启','提多书':'多',
    // 省略「书/记/传」字的简称（含高频裸称「希伯来」——职事书报常写「希伯来十二章」）
    '但以理':'但','以西结':'结','以赛亚':'赛','耶利米':'耶','出埃及':'出',
    '何西阿':'何','阿摩司':'摩','俄巴底亚':'俄',
    '约拿':'拿','弥迦':'弥','那鸿':'鸿','哈巴谷':'哈',
    '西番雅':'番','哈该':'该','撒迦利亚':'亚','玛拉基':'玛',
    '腓立比':'腓','以弗所':'弗','歌罗西':'西','加拉太':'加',
    '希伯来':'来'
  };

  var _sortedFullNames = Object.keys(FULL_BOOK_MAP).sort(function (a, b) { return b.length - a.length; });

  // 兼作人名/地名/普通词的「简称别名」：只允许「后接数字」时作为书卷前缀
  // （来十一1 / 罗十二章 / 以弗所四章），正文单独提及不切换书卷上下文，
  // 避免「约翰说」「雅各」「在以弗所」「希伯来人」把后续裸引用串到别的书。
  var AMBIGUOUS_ALIASES = {
    '马太': 1, '马可': 1, '路加': 1, '约翰': 1, '雅各': 1,
    '行传': 1, '哀歌': 1, '罗马': 1, '希伯来': 1, '出埃及': 1,
    '但以理': 1, '以西结': 1, '以赛亚': 1, '耶利米': 1,
    '何西阿': 1, '阿摩司': 1, '俄巴底亚': 1, '约拿': 1, '弥迦': 1,
    '那鸿': 1, '哈巴谷': 1, '西番雅': 1, '哈该': 1, '撒迦利亚': 1,
    '玛拉基': 1,
    '腓立比': 1, '以弗所': 1, '歌罗西': 1, '加拉太': 1
  };

  // ── 解析器实例（惰性初始化；meta 缺失时为 null → 严格纯文本） ──────────
  var _parserInst = null;
  function _parser() {
    if (_parserInst !== null) return _parserInst;
    try {
      var P = win.BKRefParser;
      if (P && P.RefParser && win.BK_BIBLE_BOOKS_META) {
        var p = P.RefParser.fromMeta(win.BK_BIBLE_BOOKS_META);
        if (p) {
          // 整书名/别名注册进解析器：≥2 字（与旧版全名收集器口径一致——
          // 「雅各（连同约瑟）」的 2 字名也要建立书卷上下文；提及即切换）
          for (var i = 0; i < _sortedFullNames.length; i++) {
            var fn = _sortedFullNames[i];
            if (fn.length >= 2) {
              var idx = p.bookIdx(FULL_BOOK_MAP[fn]);
              if (idx != null) p.registerAlias(fn, idx, !AMBIGUOUS_ALIASES[fn]);
            }
          }
          _parserInst = p;
          return p;
        }
      }
    } catch (e) { /* fallthrough */ }
    _parserInst = false;                    // 不可用（严格模式：纯文本）
    return null;
  }

  // ── 工具（保留自旧版：parseCtx / escHtml / cnToInt / normalizeBookNames） ──
  function escHtml(s) {
    return (s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function cnToInt(s) {
    if (!s) return 0;
    var UNITS = { '一':1,'二':2,'三':3,'四':4,'五':5,'六':6,'七':7,'八':8,'九':9 };
    if (s === '十') return 10;
    if (/^\d+$/.test(s)) return parseInt(s, 10);
    if (s.indexOf('百') !== -1) {
      var bi = s.indexOf('百');
      var h = (UNITS[s[bi-1]] || 1) * 100;
      return h + (bi+1 < s.length ? cnToInt(s.slice(bi+1)) : 0);
    }
    if (s.indexOf('十') !== -1) {
      var ti = s.indexOf('十');
      var tens = (ti > 0 ? (UNITS[s[ti-1]] || 1) : 1) * 10;
      return tens + (ti+1 < s.length ? cnToInt(s.slice(ti+1)) : 0);
    }
    if (s.length === 2 && UNITS[s[0]] && UNITS[s[1]]) return UNITS[s[0]] * 10 + UNITS[s[1]];
    if (s.length === 3) {
      var ZERO = { '○':0,'零':0,'〇':0 };
      var h3 = UNITS[s[0]], t3 = ZERO.hasOwnProperty(s[1]) ? 0 : UNITS[s[1]],
          u3 = ZERO.hasOwnProperty(s[2]) ? 0 : UNITS[s[2]];
      if (h3 !== undefined && t3 !== undefined && u3 !== undefined) return h3*100 + t3*10 + u3;
    }
    return UNITS[s] || 0;
  }

  function normalizeBookNames(text) {
    for (var i = 0; i < _sortedFullNames.length; i++) {
      var full = _sortedFullNames[i];
      if (text.indexOf(full) !== -1) text = text.split(full).join(FULL_BOOK_MAP[full]);
    }
    return text;
  }

  // 从 ctx 字符串（"弗4:17" / "腓四13" / "弗4"）提取 {book, chapter}
  function parseCtx(ctxStr) {
    if (!ctxStr) return { book: '', chapter: 0 };
    var s = normalizeBookNames(ctxStr);
    var m = s.match(/^([^\d:：]{1,3})[：:](\d+)/);
    if (m) return { book: m[1], chapter: parseInt(m[2], 10) };
    var m3 = s.match(/^([^\d:：]{1,3})(\d+)$/);
    if (m3) return { book: m3[1], chapter: parseInt(m3[2], 10) };
    var m2 = s.match(/^([^\d:一二三四五六七八九十百]{1,3})([\u4e00-\u9fff]+)/);
    if (m2) {
      var ch = cnToInt(m2[2]);
      if (ch) return { book: m2[1], chapter: ch };
    }
    return { book: s, chapter: 0 };
  }

  // ── Ref → 引用键数组（data-refs 语法，与旧版兼容） ─────────────────────
  // 同章范围逐节展开；跨章发单一范围键「书c1:v1-c2:v2」
  function _refKeys(parser, r) {
    var ab = parser.abbrOf(r.book);
    if (!ab || r.v1 <= 0) return [];
    if (r.chapter2 != null && r.v2 != null) {
      return [ab + r.chapter + ':' + r.v1 + (r.part || '') + '-' +
              r.chapter2 + ':' + r.v2 + (r.part2 || '')];
    }
    if (r.v2 != null && r.v2 > r.v1) {
      var out = [];
      for (var v = r.v1; v <= r.v2; v++) {
        var mod = v === r.v1 ? (r.part || '') : (v === r.v2 ? (r.part2 || '') : '');
        out.push(ab + r.chapter + ':' + v + mod);
      }
      return out;
    }
    return [ab + r.chapter + ':' + r.v1 + (r.part || '')];
  }

  function _vkey(parser, nr) {
    return parser.abbrOf(nr.book) + (nr.chapter || 1) + ':' + nr.verse;
  }

  // ── 核心装配：解析结果 → 条目分组（span 合并/范围合并/倒序否决） ─────────
  // includeWholeChapter：region 口径（expandCnRefs）也由调用方过滤，这里统一
  // 只收「有节数」的引用与「有注号+锚点」的注解指针。
  function _collectItems(parser, result, raw) {
    var items = [];
    var off = result.offset || 0;
    var i, r, nr;
    for (i = 0; i < result.refs.length; i++) {
      r = result.refs[i];
      if (r.v1 <= 0) continue;               // 整章引用：正文不包裹（既有约定）
      if (r.lo < 0 || r.hi <= r.lo) continue;
      if (!parser.valid(r)) continue;        // 章/节越界否决（db 校验）
      items.push({ kind: 'ref', r: r, lo: r.lo + off, hi: r.hi + off });
    }
    for (i = 0; i < result.notes.length; i++) {
      nr = result.notes[i];
      if (!nr.num || !nr.verse) continue;    // 无注号 / 无锚点节：不可点
      if (nr.lo < 0 || nr.hi <= nr.lo) continue;
      if (nr.hi + off > raw.length) continue;
      items.push({ kind: 'note', n: nr, lo: nr.lo + off, hi: nr.hi + off });
    }
    items.sort(function (a, b) { return a.lo - b.lo || b.hi - a.hi; });
    return items;
  }

  // 条目 → span 组（含键数组）。返回 [{lo, hi, keys, note?, inParen}]
  function _buildSpans(parser, items, text) {
    var spans = [];
    var i = 0, a, b, gap, rm, keys, last, inParen;
    while (i < items.length) {
      a = items[i];
      if (a.kind === 'note') {
        spans.push({ lo: a.lo, hi: a.hi, keys: [], note: a.n, inParen: false });
        i++;
        continue;
      }
      var span = {
        lo: a.lo, hi: a.hi,
        keys: _refKeys(parser, a.r),
        inParen: a.r.inParen
      };
      last = a;
      i++;
      while (i < items.length) {
        b = items[i];
        if (b.kind === 'note') break;
        gap = text.slice(last.hi, b.lo);
        // 顿号/逗号/空白续接：合并同一 span；带「节」尾缀的续接（「3节」）
        // 是独立可点引用（旧版口径：自己成 token），不合入前一 span；
        // 同位列表（「二十一、二十二节」整段一个「节」）不受此限
        if (/^[\s、，,]*$/.test(gap) && (!b.r.jie || gap === '')) {
          span.keys = span.keys.concat(_refKeys(parser, b.r));
          span.hi = Math.max(span.hi, b.hi);
          span.inParen = span.inParen || b.r.inParen;
          last = b; i++;
          continue;
        }
        // 「至/到」连接的两条引用 → 范围合并；倒序整组否决
        rm = /^\s*(至|到)\s*$/.exec(gap);
        if (rm && b.r.book === last.r.book && b.r.v1 > 0 && last.r.v1 > 0
            && b.r.chapter2 == null && last.r.chapter2 == null) {
          if (b.r.chapter > last.r.chapter) {
            span.keys = [parser.abbrOf(b.r.book) + last.r.chapter + ':' + last.r.v1 +
                         (last.r.part || '') + '-' + b.r.chapter + ':' + b.r.v1 + (b.r.part || '')];
            span.rangeMerged = true;
            span.hi = Math.max(span.hi, b.hi);
            last = b; i++;
            continue;
          }
          if (b.r.chapter === last.r.chapter && b.r.v1 > last.r.v1) {
            // 同章「一节至六节」：逐节展开（与旧版 emitRange 一致）
            var exp = [];
            for (var v = last.r.v1; v <= b.r.v1; v++) {
              var mod = v === last.r.v1 ? (last.r.part || '') : (v === b.r.v1 ? (b.r.part || '') : '');
              exp.push(parser.abbrOf(b.r.book) + last.r.chapter + ':' + v + mod);
            }
            span.keys = exp;
            span.rangeMerged = true;
            span.hi = Math.max(span.hi, b.hi);
            last = b; i++;
            continue;
          }
          if (b.r.chapter < last.r.chapter) {
            span.dropped = true;             // 倒序跨章（弗六9至五18）→ 整组否决
            i++;
            break;
          }
        }
        break;
      }
      if (!span.dropped && span.keys.length) spans.push(span);
    }
    return spans;
  }

  // ── 渲染：span 组 → HTML ─────────────────────────────────────────────
  function _renderSpans(spans, text) {
    var out = [], lastEnd = 0;
    for (var i = 0; i < spans.length; i++) {
      var sp = spans[i];
      if (sp.lo < lastEnd) sp.lo = lastEnd;  // 防御重叠
      if (sp.hi <= sp.lo) continue;
      out.push(escHtml(text.slice(lastEnd, sp.lo)));
      var body = escHtml(text.slice(sp.lo, sp.hi));
      if (sp.note) {
        out.push('<span class="scripture-ref fn-ref" data-vkey="' + escHtml(sp.vkey || '') +
                 '" data-fn="' + escHtml(String(sp.note.num)) + '">' + body + '</span>');
      } else {
        var parenAttr = sp.inParen ? ' data-paren="1"' : '';
        out.push('<span class="scripture-ref" data-refs="' + escHtml(sp.keys.join(',')) +
                 '"' + parenAttr + '>' + body + '</span>');
      }
      lastEnd = sp.hi;
    }
    out.push(escHtml(text.slice(lastEnd)));
    return out.join('');
  }

  // ── 主函数：将文本中的经文引用包裹为 <span> ────────────────────────────────
  // ctxStr：初始上下文（"弗4:17"，来自 scripture_ctx / 读经行推断）
  // opts：{ lockBook } —— 锁定书卷上下文（注解弹窗渲染用）
  function wrapRefs(text, ctxStr, opts) {
    if (!text) return '';
    var parser = _parser();
    if (!parser) return escHtml(text);
    var ctx = parseCtx(ctxStr);
    var ctxIdx = parser.bookIdx(ctx.book);
    var result = parser.parse(text, ctxIdx, ctx.chapter || null, false, null,
                               { lockBook: !!(opts && opts.lockBook) });
    var items = _collectItems(parser, result, text);
    var spans = _buildSpans(parser, items, text);
    for (var i = 0; i < spans.length; i++) {
      if (spans[i].note) spans[i].vkey = _vkey(parser, spans[i].note);
    }
    return _renderSpans(spans, text);
  }

  // ── expandCnRefs：引用串 → 引用键数组（数据层 API，旧签名兼容） ──────────
  // refText 例：「腓四5~9,11下~13」「一19~21上」「三章十九节」（整段是引用串）
  function expandCnRefs(refText, defBook, defCh) {
    var parser = _parser();
    if (!parser) return [];
    var s = String(refText || '').trim();
    if (!s) return [];
    // 剥离注N指针（经文部分继续展开；注信息由调用方处理）——与旧行为一致
    s = s.replace(/与?注\d+/g, '');
    var ctxIdx = parser.bookIdx(defBook || '');
    var result = parser.parse(s, ctxIdx, defCh || null, true);
    var items = _collectItems(parser, result, s);
    var spans = _buildSpans(parser, items, s);
    var keys = [];
    for (var i = 0; i < spans.length; i++) {
      for (var j = 0; j < spans[i].keys.length; j++) keys.push(spans[i].keys[j]);
    }
    return keys;
  }

  // ── scanCtx：扫描文本后返回更新的上下文字符串 ─────────────────────────
  // 跳过括号内引用（data-paren="1"），只取括号外最后一个引用作为上下文
  function scanCtx(text, ctxStr) {
    if (!text) return ctxStr || '';
    var html = wrapRefs(text, ctxStr);
    var re = /data-refs="([^"]+)"([^>]*)/g, m, lastRefs = null;
    while ((m = re.exec(html)) !== null) {
      if (m[2] && m[2].indexOf('data-paren="1"') >= 0) continue;
      lastRefs = m[1];
    }
    if (!lastRefs) return ctxStr || '';
    var refs = lastRefs.split(',');
    var lr = refs[refs.length - 1].trim().replace(/[上中下]$/, '');
    var cm = lr.match(/^([^\d:]+)(\d+):(\d+)/);
    return cm ? (cm[1] + cm[2] + ':' + cm[3]) : (ctxStr || '');
  }

  // ── inferChapterCtx：推断「篇默认经文上下文」（圣经相关一类数据） ─────
  // 口径不变：1) scripture_ctx 显式字段 2) 读经行 3) 正文首个有节数引用
  //（书卷须在白名单内） 4) 仅书名卷。推断失败 → ''（严格模式）。
  var _ABBR_SET = {};
  (function () { for (var k in FULL_BOOK_MAP) _ABBR_SET[FULL_BOOK_MAP[k]] = true; })();

  function _matchBooksInTitle(title) {
    var t = String(title || '');
    var core = t.replace(/^\s*[0-9０-９]{4}\s*年\s*/, '').replace(/^\s*[0-9０-９]{1,4}\s*[\-—~～·.、:：]?\s*/, '');
    if (!core) core = t;
    var set = [], seen = {};
    for (var i = 0; i < _sortedFullNames.length; i++) {
      var fn = _sortedFullNames[i], ab = FULL_BOOK_MAP[fn];
      if (!ab || seen[ab]) continue;
      if (fn.length >= 2 && !AMBIGUOUS_ALIASES[fn] && core.indexOf(fn) !== -1) { seen[ab] = true; set.push(ab); }
    }
    for (var ab2 in _ABBR_SET) {
      if (seen[ab2]) continue;
      if (ab2.length >= 2) {
        if (core.indexOf(ab2) !== -1) { seen[ab2] = true; set.push(ab2); }
      } else if (core.length <= 3 && core.charAt(0) === ab2) {
        seen[ab2] = true; set.push(ab2);
      }
    }
    // 「撒上下」「王上下」「代上下」合集书名：补齐下卷变体
    var UPDOWN = { '撒': 1, '王': 1, '代': 1 };
    for (var si = 0; si < set.length; si++) {
      var ab3 = set[si];
      if (ab3.length === 2 && ab3.charAt(1) === '上' && UPDOWN[ab3.charAt(0)]
          && core.indexOf(ab3.charAt(0) + '上下') !== -1) {
        var dn = ab3.charAt(0) + '下';
        if (!seen[dn]) { seen[dn] = true; set.push(dn); }
      }
    }
    return set;
  }

  // 正文首个「有节数」引用扫描（解析器驱动；书卷须在白名单内）
  function _scanFirstBodyRef(head, titleBooks, whitelist) {
    var parser = _parser();
    if (!parser) return '';
    var bookHint = titleBooks.length ? titleBooks[0] : '';
    var ctxIdx = bookHint ? parser.bookIdx(bookHint) : null;
    whitelist = whitelist || titleBooks || [];
    var result = parser.parse(head, ctxIdx, null, false, null, null);
    for (var i = 0; i < result.refs.length; i++) {
      var r = result.refs[i];
      if (r.v1 <= 0) continue;             // 整章引用不参与主章推断
      if (!parser.valid(r)) continue;
      var ab = parser.abbrOf(r.book);
      if (!ab || r.chapter > 150) continue;
      if (whitelist.indexOf(ab) === -1) continue;   // 交叉书卷引用不参与
      return ab + r.chapter;
    }
    return '';
  }

  function inferChapterCtx(chapter, bookTitle) {
    try {
      if (!chapter) return '';
      if (chapter.scripture_ctx) return String(chapter.scripture_ctx);
      var text = '';
      var content = chapter.content;
      if (typeof content === 'string') {
        text = content;
      } else if (content && content.length) {
        for (var i = 0; i < content.length && text.length < 2000; i++) {
          var it = content[i];
          if (it && it.text) text += it.text + '\n';
        }
      }
      if (!text) return '';
      var head = text.slice(0, 2000);
      var titleBooks = _matchBooksInTitle(bookTitle);
      var whitelist = titleBooks.slice();
      var scanFrom = 0;

      // 读经行（声明性强，优先）：行内书卷单一 → 该卷 + 首个章号；
      // 多卷降级为白名单（仅当书名无卷时）
      var rIdx = head.search(/(?:读经|诵读)[：:∶]/);
      if (rIdx >= 0) {
        var m0 = /(?:读经|诵读)[：:∶]([^\n]*)/.exec(head.slice(rIdx));
        var seg = m0 && m0[1] ? m0[1] : '';
        var segEndAbs = m0 ? rIdx + m0.index + m0[0].length : rIdx;
        if (!seg || seg.replace(/^[「『"\s]+/, '').length < 4) {
          var after = head.slice(rIdx).replace(/^(?:读经|诵读)[：:∶][^\n]*\n?/, '');
          var segM = /^[^\n]{1,300}/.exec(after);
          seg = segM ? segM[0] : '';
        }
        if (seg) {
          var rn = normalizeBookNames(seg);
          // 只在「引用表达式」里认书卷：先剥掉引号内的经文正文（其中的人名/地名
          // 如 撒冷/希伯来/亚伯 会被误当书卷），避免把单卷读经行误判成多卷。
          var cite = rn.replace(/[“「『][^”」』]*[”」』]/g, ' ');
          var qpos = cite.search(/[“「『"]/);
          if (qpos >= 0) cite = cite.slice(0, qpos);
          var RB_RE = /[创出利民申书士得撒王代拉尼斯伯诗箴传歌赛耶哀结但何珥摩俄拿弥鸿哈番该亚雅玛太可路约徒罗林加弗腓西帖提门多彼犹启来](?:前|后|上|下|壹|贰|叁)?/g;
          var rbm, bookSet = {};
          while ((rbm = RB_RE.exec(cite)) !== null) bookSet[rbm[0]] = true;
          var books = Object.keys(bookSet);
          if (books.length === 1) {
            var chM = null, _chSrc = null;
            var CH_RE = new RegExp('(' + books[0] + ')([一二三四五六七八九十百〇○]+|[0-9]+)', 'g');
            var _cm = CH_RE.exec(cite);
            while (_cm) {
              var c2 = cnToInt(_cm[2]);
              if (c2 > 0 && c2 <= 150) { chM = _cm; _chSrc = c2; break; }
              _cm = CH_RE.exec(cite);
            }
            // 只有「书名即卷」且读经行与书名同卷时才采信读经行给的章号；
            // 书名不含卷的合集/课程/福音类，读经行只是一段引文，不能当全篇默认
            //（否则「十五节」在合集篇章里会被错配到读经卷）。
            if (chM && titleBooks.indexOf(books[0]) >= 0) return books[0] + _chSrc;
          }
          // 读经行不再单独作为正文首引用的白名单；仅书名卷（titleBooks）可信。
          scanFrom = Math.min(segEndAbs, head.length);
        } else {
          scanFrom = segEndAbs;
        }
      }

      // 正文首个有节数引用（书卷须在白名单内；无白名单 → 不扫描，保持严格）
      if (whitelist.length) {
        var ctx2 = _scanFirstBodyRef(head.slice(scanFrom), titleBooks, whitelist);
        if (ctx2) return ctx2;
      }

      // 仅书名卷（书卷级上下文，支持「一章二十三节」类相对章引用）
      if (titleBooks.length) return titleBooks[0];
      return '';
    } catch (e) {
      return '';
    }
  }

  // 内部调试钩子：返回解析出的引用 token 列表（供单测/诊断用）
  function scanInlineTokens(text) {
    var parser = _parser();
    if (!parser) return [];
    var result = parser.parse(text || '', null, null, false, null, null);
    var out = [];
    var off = result.offset || 0;
    for (var i = 0; i < result.refs.length; i++) {
      var r = result.refs[i];
      if (r.lo >= 0 && r.v1 > 0) out.push(String(text).slice(r.lo + off, r.hi + off));
    }
    return out;
  }

  win.BKRef = {
    wrapRefs: wrapRefs,
    escHtml: escHtml,
    expandCnRefs: expandCnRefs,
    cnToInt: cnToInt,
    scanCtx: scanCtx,
    inferChapterCtx: inferChapterCtx,
    scanInlineTokens: scanInlineTokens,
    _dbgMatchBooksInTitle: _matchBooksInTitle,
    _dbgScanFirstBodyRef: _scanFirstBodyRef,
    _dbgParser: function () { return _parser() || null; }
  };
}(window));
