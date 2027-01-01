/* 书报朗读适配器：章节文稿、隐藏控件和浮动栏同步。播放生命周期由 SharedTTS 管理。 */
(function () {
  'use strict';

  var tts = window.SharedTTS;
  var current = null;
  function byId(id) { return document.getElementById(id); }

  // 输入已经是纯文本，保留原有换行、标点和经文停顿规则。
  function processText(raw) {
    var t = raw || '';
    t = t.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    t = t.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
    t = t.replace(/\n{2,}/g, '\n');
    t = t.replace(/\n/g, function (match, offset, str) {
      if (offset === 0) return '';
      var prev = str[offset - 1];
      if (/[。！？；\n]/.test(prev)) return '';
      return '。';
    });
    t = t.replace(/[ \t]+/g, ' ').trim();
    t = t.replace(/((?:[，。！？；：、\s]|^))((?:创|出|利|民|申|书|士|得|撒上|撒下|王上|王下|代上|代下|拉|尼|斯|伯|诗|箴|传|歌|赛|耶|哀|结|但|何|珥|摩|俄|拿|弥|鸿|哈|番|该|亚|玛|太|可|路|约|徒|罗|林前|林后|加|弗|腓|西|帖前|帖后|提前|提后|门|来|雅|彼前|彼后|约壹|约贰|约叁|犹|启|多)[\u4e00-\u9fa5\d]+[章节篇][\u4e00-\u9fa5\d]*[节上下]?)/g,
      function (full, prefix, ref) {
        var pre = /[，。！？；：、]/.test(prefix) ? prefix : prefix + '，';
        return pre + ref;
      });
    return t;
  }

  // Bible reference expansion
  var _BN = {
    '创': '创世记', '出': '出埃及记', '利': '利未记', '民': '民数记',
    '申': '申命记', '书': '约书亚记', '士': '士师记', '得': '路得记',
    '撒上': '撒母耳记上', '撒下': '撒母耳记下',
    '王上': '列王纪上', '王下': '列王纪下',
    '代上': '历代志上', '代下': '历代志下',
    '拉': '以斯拉记', '尼': '尼希米记', '斯': '以斯帖记',
    '伯': '约伯记', '诗': '诗篇', '箴': '箴言', '传': '传道书',
    '歌': '雅歌', '赛': '以赛亚书', '耶': '耶利米书',
    '哀': '耶利米哀歌', '结': '以西结书', '但': '但以理书',
    '何': '何西阿书', '珥': '约珥书', '摩': '阿摩司书',
    '俄': '俄巴底亚书', '拿': '约拿书', '弥': '弥迦书',
    '鸿': '那鸿书', '哈': '哈巴谷书', '番': '西番雅书',
    '该': '哈该书', '亚': '撒迦利亚书', '玛': '玛拉基书',
    '太': '马太福音', '可': '马可福音', '路': '路加福音',
    '约': '约翰福音', '徒': '使徒行传', '罗': '罗马书',
    '林前': '哥林多前书', '林后': '哥林多后书',
    '加': '加拉太书', '弗': '以弗所书', '腓': '腓立比书',
    '西': '歌罗西书',
    '帖前': '帖撒罗尼迦前书', '帖后': '帖撒罗尼迦后书',
    '提前': '提摩太前书', '提后': '提摩太后书',
    '门': '腓利门书', '来': '希伯来书', '雅': '雅各书',
    '彼前': '彼得前书', '彼后': '彼得后书',
    '约壹': '约翰壹书', '约贰': '约翰贰书', '约叁': '约翰叁书',
    '犹': '犹大书', '启': '启示录', '多': '提多书'
  };

  var _PIAN = { '诗': 1 };

  function _numToCN(n) {
    n = parseInt(n, 10);
    if (isNaN(n) || n <= 0) return String(n);
    var d = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
    if (n < 10) return d[n];
    if (n < 20) return '十' + (n > 10 ? d[n - 10] : '');
    if (n < 100) return d[Math.floor(n / 10)] + '十' + (n % 10 ? d[n % 10] : '');
    var h = Math.floor(n / 100), r = n % 100;
    if (r === 0) return d[h] + '百';
    if (r < 10) return d[h] + '百零' + d[r];
    return d[h] + '百' + _numToCN(r);
  }

  function _parseRef(ref) {
    ref = (ref || '').trim();
    var m = ref.match(/^([^\d:]{1,3})(\d+):(\d+)([上下]?)$/);
    if (!m) return null;
    return { book: m[1], chapter: parseInt(m[2], 10), verse: parseInt(m[3], 10), suffix: m[4] };
  }

  function _expandRef(p) {
    var full = _BN[p.book] || p.book;
    var chWord = _PIAN[p.book] ? '篇' : '章';
    if (p.verse === 0) return full + _numToCN(p.chapter) + chWord;
    return full + _numToCN(p.chapter) + chWord + _numToCN(p.verse) + '节' + (p.suffix || '');
  }

  function expandDataRefs(refs) {
    if (!refs) return '';
    var parts = (refs + '').split(',').map(function (r) { return r.trim(); }).filter(Boolean);
    if (!parts.length) return '';
    var result = [], i = 0;
    while (i < parts.length) {
      var p = _parseRef(parts[i]);
      if (!p) { result.push(parts[i]); i++; continue; }
      if (p.verse === 0) { result.push(_expandRef(p)); i++; continue; }
      var j = i + 1;
      while (j < parts.length) {
        var q = _parseRef(parts[j]);
        if (!q || q.book !== p.book || q.chapter !== p.chapter) break;
        j++;
      }
      if (j === i + 1) {
        result.push(_expandRef(p));
      } else {
        var last = _parseRef(parts[j - 1]);
        result.push(_expandRef(p) + '至' + _numToCN(last.verse) + '节' + (last.suffix || ''));
      }
      i = j;
    }
    return result.join('，');
  }

  var excluded = 'button,script,style,template,noscript,svg,input,select,textarea,iframe,[hidden],' +
    '[aria-hidden="true"],[role="button"],.no-tts,.bk-note-icon,.bk-footnotes-section,.bk-epub-fn-ref,.fn-ref';

  function skip(el) {
    return el.matches(excluded) || el.style.display === 'none' || el.style.visibility === 'hidden';
  }

  // template 内解析富文本和引用，不挂载整章、不触碰页面节点。纯文本通常无需创建节点。
  function readHtml(html, ctx) {
    var template = document.createElement('template');
    template.innerHTML = html;
    return readNode(template.content, ctx);
  }

  function readText(text, ctx) {
    if (!text || ctx == null || !window.BKRef || !window.BKRef.wrapRefs) return text;
    var html = window.BKRef.wrapRefs(text, ctx);
    return html.indexOf('data-refs=') < 0 ? text : readHtml(html, null);
  }

  function readNode(node, ctx) {
    if (node.nodeType === 3) return readText(node.nodeValue, ctx);
    if (node.nodeType === 1) {
      if (skip(node)) return '';
      if (node.matches('.scripture-ref[data-refs]')) {
        var expanded = expandDataRefs(node.getAttribute('data-refs'));
        if (expanded) return expanded;
      }
      if (node.tagName === 'BR') return '\n';
    }
    var text = '';
    for (var child = node.firstChild; child; child = child.nextSibling) {
      var value = readNode(child, ctx);
      if (value && text && /^(UL|OL|LI|P|DIV|BLOCKQUOTE)$/.test(child.tagName)) text += '\n';
      text += value;
    }
    return text;
  }

  function buildDocument(options) {
    var chapter = options.chapter;
    var parts = [];
    var separator = '';
    function append(key, raw, anchor) {
      var text = processText(raw);
      if (!text) return;
      var id = (options.pageKey || 'chapter') + ':' + key;
      parts.push({ id: id, text: text, anchor: anchor || id, separator: separator });
      separator = /[。！？；]$/.test(text) ? '' : '。';
    }

    if (chapter) {
      var ctx = '';
      if (window.BKRef && window.BKRef.inferChapterCtx) {
        ctx = window.BKRef.inferChapterCtx(chapter, options.artist || '') || '';
      }
      var content = chapter.content;
      if (typeof content === 'string') {
        content.split('\n').forEach(function(line, index) {
          append(index, readText(line.trim().replace(/^#{1,6}\s+/, ''), ctx));
        });
      } else if (Array.isArray(content)) {
        content.forEach(function(item, index) {
          if (!item) return;
          if (typeof item === 'string') return append(index, readText(item, ctx));
          if (item.hidden || /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(item.style)) return;
          if (item.type === 'list') {
            var items = item.items || [];
            var htmls = item.itemHtmls || [];
            for (var j = 0; j < Math.max(items.length, htmls.length); j++) {
              var row = items[j];
              var html = htmls[j] || (row && row.html);
              var text = typeof row === 'string' ? row : row && row.text;
              append(index + '.' + j, html ? readHtml(html, ctx) : readText(text, ctx));
            }
          } else if (item.type === 'code') {
            append(index, item.html ? readHtml(item.html, null) : item.text);
          } else if (!item.type || /^(paragraph|heading|quote|text)$/.test(item.type)) {
            append(index, item.html ? readHtml(item.html, ctx) : readText(item.text, ctx));
          }
        });
      }
    } else {
      // 兼容旧版 getElements 调用方：父节点已经包含子列表，不能再读一遍。
      var elements = options.getElements().map(function(seg) { return seg.el; }).filter(Boolean);
      var roots = new Set(elements);
      roots.forEach(function(el) {
        for (var p = el.parentElement; p; p = p.parentElement) {
          if (roots.has(p) || skip(p)) return;
        }
        append(parts.length, readNode(el, null), el);
      });
    }
    return tts.buildDocument(parts, options.lang || 'zh-CN');
  }

  function destroy() {
    if (current) current.destroy();
    current = null;
  }

  function cancel() {
    if (current) current.cancel();
  }

  function init(options) {
    destroy();
    if (!options || (!options.chapter && typeof options.getElements !== 'function')) return;
    var host = byId('bottomControlBar') || byId('speechControls');
    var button = byId('playPauseBtn');
    var rate = byId('rateSelect');
    var time = byId('speechTime');
    var bar = byId('progressBar');
    if (!host || !button || !rate || !time || !bar) return;
    var playIcon = button.querySelector('.play-icon');
    var pauseIcon = button.querySelector('.pause-icon');
    var doc = null;
    var pending = null;
    var seeking = false;
    var preview = 0;
    var nativePlaying = false;
    try {
      var saved = localStorage.getItem('bk_speechRate');
      if (saved) rate.value = saved;
      if (!rate.value) rate.value = '1';
    } catch (e) {}

    var player = tts.create({
      onState: function(state) {
        if (state === 'idle') reset();
        else {
          var progress = player.getProgress();
          updateUsage(state === 'playing' && progress && progress.engine === 'native');
          sync();
        }
      },
      onProgress: function(progress) {
        updateUsage(player.getState() === 'playing' && progress.engine === 'native');
        if (!seeking) render(progress.percent, progress.posMs / 1000, progress.totalMs / 1000);
      },
      onError: showMessage,
      onNotice: showMessage
    });

    function updateUsage(active) {
      if (nativePlaying === !!active) return;
      nativePlaying = !!active;
      try {
        if (window.CXUsage && window.CXUsage.setSpeechPlaying) window.CXUsage.setSpeechPlaying(nativePlaying);
      } catch (e) { /* 统计失败不应中断播放 */ }
    }

    function sync(initial) {
      var playing = !!pending || player.getState() === 'playing';
      var label = pending ? '取消等待' : playing ? '暂停' : '播放';
      if (initial || button.getAttribute('aria-label') !== label) {
        if (playIcon) playIcon.style.display = playing ? 'none' : 'inline';
        if (pauseIcon) pauseIcon.style.display = playing ? 'inline' : 'none';
        button.setAttribute('aria-label', label);
        button.classList.toggle('bk-playing', playing);
      }
      host.dispatchEvent(new CustomEvent('bk:speech-update', {
        bubbles: true, detail: { playing: playing, init: !!initial }
      }));
    }

    function showMessage(message) {
      time.textContent = message;
      sync();
      if (options.notify) options.notify(message);
      else if (window.BK && window.BK.toast) window.BK.toast(message);
    }

    function render(percent, elapsed, total, initial) {
      bar.value = String(percent);
      bar.style.background = 'linear-gradient(to right, var(--brand, #3D8A5A) ' + percent + '%, var(--border, #E5E2DD) ' + percent + '%)';
      time.textContent = tts.formatTime(elapsed) + ' / ' + tts.formatTime(total);
      sync(initial);
    }

    function reset(initial) {
      seeking = false;
      preview = 0;
      updateUsage(false);
      render(0, 0, 0, initial);
    }

    function getDocument() {
      if (!doc) doc = buildDocument(options);
      return doc;
    }

    function saveRate() {
      try { localStorage.setItem('bk_speechRate', rate.value); } catch (e) {}
    }

    function toggle() {
      if (pending) return cancel();
      if (player.getState() === 'playing') return player.pause();
      if (player.getState() === 'paused') return player.resume();
      if (!getDocument().text) return showMessage('无内容');
      saveRate();
      // whenReady 也可能同步回调；以本次等待对象为准，取消后禁止迟到的回调开播。
      var request = pending = {};
      request.cancel = tts.whenReady(function(engine) {
        if (pending !== request) return;
        pending = null;
        if (!engine.supported) return showMessage(engine.isNative ? '朗读插件未就绪' : '朗读暂不可用');
        player.play({ document: doc, rate: Number(rate.value) || 1, percent: preview,
          title: options.title || document.title || '朗读', artist: options.artist || '' });
      });
      if (pending) {
        time.textContent = '正在准备朗读…';
        sync();
      }
    }

    function displayPreview(percent) {
      var total = tts.estimateSeconds(getDocument().text, Number(rate.value) || 1);
      render(percent, total * percent / 100, total);
    }

    function changeRate() {
      saveRate();
      if (player.getState() !== 'idle') player.setRate(Number(rate.value) || 1);
      else if (doc) displayPreview(preview);
    }

    function drag() {
      seeking = true;
      displayPreview(Number(bar.value));
    }

    function seek() {
      seeking = false;
      var percent = Number(bar.value);
      if (player.getState() !== 'idle') return player.seek(percent);
      preview = percent;
      displayPreview(preview);
    }

    function abortDrag() {
      if (!seeking) return;
      seeking = false;
      var progress = player.getProgress();
      if (player.getState() === 'idle' || !progress) displayPreview(preview);
      else render(progress.percent, progress.posMs / 1000, progress.totalMs / 1000);
    }

    function cancelWait() {
      var old = pending;
      pending = null;
      if (old && old.cancel) old.cancel();
    }

    var listeners = [[button, 'click', toggle], [rate, 'change', changeRate],
      [bar, 'input', drag], [bar, 'change', seek], [bar, 'blur', abortDrag],
      [bar, 'pointercancel', abortDrag], [bar, 'touchcancel', abortDrag]];
    listeners.forEach(function(l) { l[0].addEventListener(l[1], l[2]); });
    current = {
      cancel: function() {
        cancelWait();
        if (player.getState() === 'idle') reset();
        else player.stop();
      },
      destroy: function() {
        cancelWait();
        listeners.forEach(function(l) { l[0].removeEventListener(l[1], l[2]); });
        player.destroy();
        reset();
      }
    };
    reset(true);
  }

  window.BKSpeech = { init: init, cancel: cancel, destroy: destroy, getDiagnostics: tts.getDiagnostics };
})();
