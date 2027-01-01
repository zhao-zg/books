/* 三应用共享朗读内核。唯一源 books/shared/tts/，分发方法及协议见同目录 README。 */
(function (root) {
  'use strict';
  if (root.SharedTTS) return;

  var DEFAULT_LANG = 'zh-CN';
  var PROTOCOL = 2;
  var LEGACY = { protocolVersion: 1 };
  var nextId = 0;
  var owner = null;       // 同一 WebView 的 Web Speech 队列和 NativeTTS 服务都是单例。
  var stopBarrier = null; // 上一个请求已失效，但旧插件可能还在停止播放器。
  var capabilityPlugin, capabilityPromise;

  function clamp(n, lo, hi) { return Math.min(hi, Math.max(lo, Number(n) || 0)); }
  function rateOf(n) { return clamp(Number(n) || 1, 0.1, 10); }
  function estimateSeconds(text, rate) {
    return Math.max(1, Math.ceil((text || '').length * 60 / (250 * rateOf(rate))));
  }
  function formatTime(seconds) {
    var s = Math.max(0, Math.floor(seconds || 0));
    return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
  }
  function charOffset(text, offset) {
    var n = Math.floor(clamp(offset, 0, text.length));
    // 与 Android String 同为 UTF-16；定位不要从增补汉字/emoji 的低代理位开始。
    if (n && /[\uDC00-\uDFFF]/.test(text.charAt(n)) && /[\uD800-\uDBFF]/.test(text.charAt(n - 1))) n--;
    return n;
  }
  function buildDocument(parts, defaultLang) {
    var lang = defaultLang || DEFAULT_LANG, segments = [], pieces = [], length = 0;
    (parts || []).forEach(function (part, i) {
      if (!part || typeof part.text !== 'string' || !part.text.trim()) return;
      // 文本只由业务适配器规范化一次，全文、分段及分隔符不再走第二套过滤。
      var separator = part.separator || '';
      pieces.push(separator, part.text);
      length += separator.length;
      segments.push(Object.assign({}, part, {
        id: part.id == null ? i : part.id, lang: part.lang || lang,
        start: length, end: length + part.text.length
      }));
      length += part.text.length;
    });
    return { text: pieces.join(''), lang: lang, segments: segments };
  }
  function segmentAt(doc, offset) {
    var list = doc.segments || [], lo = 0, hi = list.length;
    while (lo < hi) {
      var mid = (lo + hi) >>> 1;
      if (list[mid].end <= offset) lo = mid + 1;
      else hi = mid;
    }
    return Math.min(lo, list.length - 1);
  }
  function languageRuns(doc) {
    var runs = [];
    (doc.segments || []).forEach(function (seg) {
      var lang = seg.lang || doc.lang || DEFAULT_LANG;
      if (!runs.length || runs[runs.length - 1].lang !== lang) {
        runs.push({ start: runs.length ? seg.start : 0, lang: lang });
      }
    });
    return runs.length ? runs : [{ start: 0, lang: doc.lang || DEFAULT_LANG }];
  }

  function getNative() {
    try {
      var p = root.Capacitor && root.Capacitor.Plugins;
      var tts = p && (p.NativeTTS || p.TTSPlugin);
      if (tts && typeof tts.speak === 'function') return tts;
    } catch (e) { /* Capacitor 还没有注入插件 */ }
    return null;
  }
  function detect() {
    var native = !!getNative(), apk = native, web = false;
    try {
      if (root.Capacitor && root.Capacitor.isNativePlatform) apk = root.Capacitor.isNativePlatform();
      web = !!(root.speechSynthesis && typeof root.speechSynthesis.speak === 'function' &&
        typeof root.SpeechSynthesisUtterance === 'function');
    } catch (e) { /* 禁用语音的 WebView */ }
    return { isNative: apk, useNativeTTS: native, useWebSpeech: !native && web,
      hasWebSpeech: web, supported: native || web };
  }
  function whenReady(callback) {
    var attempts = 0, timer;
    function check() {
      var env = detect();
      if (env.useNativeTTS || !env.isNative || attempts++ >= 15) callback(env);
      else timer = setTimeout(check, 100);
    }
    check();
    return function () { clearTimeout(timer); };
  }
  function invoke(plugin, method, args) {
    try { return Promise.resolve(plugin[method](args)); }
    catch (err) { return Promise.reject(err); }
  }
  function bounded(promise, ms, fallback) {
    return new Promise(function (resolve) {
      var timer = setTimeout(function () { resolve(fallback); }, ms);
      promise.then(function (value) { clearTimeout(timer); resolve(value); },
        function () { clearTimeout(timer); resolve(fallback); });
    });
  }
  function capabilities(plugin) {
    if (plugin !== capabilityPlugin) {
      capabilityPlugin = plugin;
      // Capacitor 的 Proxy 可为不存在的方法返回函数，不能只检查 typeof。
      capabilityPromise = typeof plugin.getCapabilities !== 'function' ? Promise.resolve(LEGACY) :
        bounded(invoke(plugin, 'getCapabilities').catch(function () { return LEGACY; }), 1500, null).then(function (caps) {
          // 桥忙时本次兼容旧协议，下一次播放再探测，不永久降级。
          if (caps == null && capabilityPlugin === plugin) capabilityPlugin = null;
          return caps && caps.protocolVersion >= PROTOCOL && caps.sessionId ? caps : LEGACY;
        });
    }
    return capabilityPromise;
  }
  function listen(plugin, event, handler) {
    // Capacitor 6 返回 Promise<PluginListenerHandle>；旧壳可能直接返回 handle。
    var handle;
    try { handle = Promise.resolve(plugin.addListener(event, handler)).catch(function () {}); }
    catch (err) { return function () {}; }
    return function () {
      handle.then(function (h) { if (h && h.remove) return h.remove(); }).catch(function () {});
    };
  }
  function stopNative(s) {
    if (!s.sent) return;
    s.sent = false;
    var pending;
    if (s.modern) {
      pending = bounded(invoke(s.plugin, 'stop', { sessionId: s.id }), 1800);
    } else {
      // 旧 cx 的 stop() 早于服务清理完成。先订阅再发命令；books 旧版不发确认。
      var remove, timer, stopped = false;
      var ack = new Promise(function (resolve) {
        remove = listen(s.plugin, 'ttsStopped', function (e) {
          if (!e || !e.sessionId || e.sessionId === s.id) resolve();
        });
        function grace() { if (!stopped) timer = setTimeout(resolve, 150); }
        bounded(invoke(s.plugin, 'stop', { sessionId: s.id }), 1200).then(grace);
      });
      pending = ack.then(function () { stopped = true; clearTimeout(timer); remove(); });
    }
    stopBarrier = pending;
    pending.then(function () { if (stopBarrier === pending) stopBarrier = null; });
  }

  // 统计按播放请求去重；正文、标题、锚点和引擎对象不进诊断。
  var diagnostics = { nativeSpeakCalls: 0, nativeFailCount: 0, nativeFailTotal: 0 };
  function beginDiagnostics(s) {
    Object.assign(diagnostics, {
      sessionId: s ? s.id : '', engine: s ? s.engine : null, protocolVersion: null,
      stage: s ? 'starting' : 'idle', failureStage: '', mode: '', requestedLang: s ? s.doc.lang : '',
      lastError: '', lastNativeError: '', lastTimeout: 0, lastSpeakMs: null, firstAdvanceMs: null,
      lastSpeakAt: 0, lastSpeakCallAt: 0, webSpeechUsable: null, posStalled: null,
      degraded: false, lastDegradeReason: '', lastStallDegrade: 0
    });
  }
  beginDiagnostics(null);
  function getDiagnostics() {
    var plugin = getNative(), rt = Object.assign({}, diagnostics);
    var report = { env: detect(), runtime: rt, native: null, webSpeech: null };
    try {
      var web = root.speechSynthesis;
      if (web) {
        var voices = web.getVoices ? web.getVoices() : [];
        report.webSpeech = {
          speaking: !!web.speaking, paused: !!web.paused, pending: !!web.pending, voiceCount: voices.length,
          zhVoices: voices.filter(function (v) { return /^zh/i.test(v.lang); })
            .map(function (v) { return v.lang + '/' + (v.name || ''); })
        };
      }
    } catch (e) { report.webSpeech = { error: '未能读取网页语音列表' }; }
    if (!plugin || typeof plugin.checkEngine !== 'function') return Promise.resolve(report);
    return bounded(invoke(plugin, 'checkEngine', { sessionId: rt.sessionId, lang: rt.requestedLang || DEFAULT_LANG })
      .catch(function () { return { error: '原生诊断不可用，请检查 APK 版本' }; }),
      4000, { error: '原生诊断超时' }).then(function (result) {
        var n = report.native = Object.assign({}, result);
        if (n.ttsReady !== true) { n.zhAvailable = null; n.languageStatus = 'unknown'; }
        if (!n.initState) n.initState = n.ttsReady ? 'ready' : 'unknown';
        return report;
      });
  }

  function active(s) { return owner === s; }
  function playing(s) { return active(s) && s.state === 'playing'; }
  function call(s, name, a, b) {
    var fn = s.callbacks[name];
    if (typeof fn === 'function') fn(a, b);
  }
  function setState(s, state, reason) {
    s.state = state;
    if (s.media) {
      try { s.media.playbackState = state === 'idle' ? 'none' : state; } catch (e) {}
    }
    call(s, 'onState', state, reason);
  }
  function emit(s) {
    var total = s.doc.text.length, pct = total ? s.done * 100 / total : 0;
    var totalMs = estimateSeconds(s.doc.text, s.rate) * 1000;
    s.progress = { done: s.done, total: total, confirmed: s.confirmed, percent: pct,
      posMs: Math.floor(totalMs * pct / 100), totalMs: totalMs,
      segmentIndex: segmentAt(s.doc, s.done), engine: s.engine };
    call(s, 'onProgress', s.progress);
  }
  function position(s, done, confirmed) {
    var text = s.doc.text;
    var safe = Math.max(s.confirmed, charOffset(text, confirmed));
    // 估计位置永远不能宣称最后一个字符已经读完。
    var displayed = Math.max(s.done, safe, charOffset(text, Math.min(done, text.length - 1)));
    if (displayed === s.done && safe === s.confirmed) return;
    s.done = displayed;
    s.confirmed = safe;
    emit(s);
  }
  function releaseNative(s, stop) {
    s.unlisten.splice(0).forEach(function (remove) { remove(); });
    clearInterval(s.guard);
    clearTimeout(s.controlTimer);
    if (stop) stopNative(s);
    s.sent = false;
  }
  function retire(s, stop) {
    // 必须先失效，再 cancel/stop：一些引擎在这两个调用内同步发出 onend。
    owner = null;
    if (s.engine === 'native') releaseNative(s, stop);
    else { cancelWeb(s); releaseMedia(s); }
  }
  function end(s, reason, message, code) {
    if (!active(s)) return;
    if (reason === 'finished') {
      if (s.engine === 'native') diagnostics.nativeFailCount = 0;
      position(s, s.doc.text.length, s.doc.text.length);
      if (!active(s)) return;
    }
    if (message) diagnostics.lastError = message;
    diagnostics.stage = reason;
    retire(s, reason !== 'finished');
    setState(s, 'idle', reason);
    if (message && !owner) call(s, 'onError', message, code);
  }

  // ── NativeTTS：一个请求拥有自己的回调、监听器和最后一道计时保护。 ──
  function nativeFailure(s, reason, error) {
    if (!active(s) || s.engine !== 'native' || s.failed) return;
    s.failed = true;
    var timeout = reason === 'stall' || reason === 'timeout';
    var message = reason === 'stall' ? '原生朗读进度停滞，请在系统文字转语音设置中试听' :
      reason === 'timeout' ? '原生朗读启动超时，请检查系统语音引擎' :
      String(error && error.message || '原生朗读失败，请在系统文字转语音设置中试听');
    diagnostics.nativeFailCount++;
    diagnostics.nativeFailTotal++;
    diagnostics.failureStage = error && error.code || diagnostics.stage;
    diagnostics.lastError = diagnostics.lastNativeError = message;
    if (timeout) { diagnostics.posStalled = true; diagnostics.lastTimeout = Date.now(); }
    if (!detect().hasWebSpeech || (error && error.code === 'TTS_AUDIO_FOCUS')) {
      end(s, 'error', message, error && error.code || reason);
      return;
    }
    releaseNative(s, true);
    s.engine = 'web';
    s.done = s.confirmed;
    diagnostics.engine = 'web';
    diagnostics.degraded = true;
    diagnostics.stage = 'fallback';
    diagnostics.lastDegradeReason = reason;
    if (timeout) diagnostics.lastStallDegrade = Date.now();
    // 切换立刻撤回原生插值，避免在下一次语音事件前仍把网页播放算作原生。
    emit(s);
    if (!active(s)) return;
    call(s, 'onNotice', '原生朗读不可用，改用浏览器从未读处继续');
    if (active(s)) startWeb(s);
  }
  function nativeAlive(s, e) {
    if (!s.sent || !active(s) || !e || s.engine !== 'native') return false;
    return e.sessionId != null ? e.sessionId === s.id : !s.modern;
  }
  function nativeBudget(s) {
    if (!s.seen) return s.modern ? 45000 : 20000;
    // v2 原生先自行超时、重试并切到同块直读；直读时间是估计，不用它刷新守卫。
    if (s.direct) return Math.max(35000, 200 * 720 / s.rate + 18000);
    return s.modern ? 35000 : (s.betweenChunks ? 20000 : 6500);
  }
  function startGuard(s) {
    clearInterval(s.guard);
    var previous = s.aliveAt = Date.now();
    s.guard = setInterval(function () {
      if (!playing(s) || !s.sent) return;
      var now = Date.now();
      // Android 息屏会冻结整条 JS 消息队列；恢复后的首个定时器可能早于积压的位置事件。
      if (now < previous || now - previous > 5000) s.aliveAt = now;
      previous = now;
      if (now - s.aliveAt >= nativeBudget(s)) nativeFailure(s, s.seen ? 'stall' : 'timeout');
    }, 500);
  }
  function nativePosition(s, e, completedChunk) {
    if (!nativeAlive(s, e) || !playing(s)) return;
    var now = Date.now();
    var done = e.done != null ? Number(e.done) : (e.totalMs > 0 ? s.doc.text.length * e.posMs / e.totalMs : NaN);
    if (!Number.isFinite(done)) return;
    var cycle = Number(e.cycle) || 0;
    if (s.modern && cycle < s.cycle) return;
    if ((s.modern && cycle > s.cycle) || (!s.modern && s.loop && s.confirmed === s.doc.text.length && done < s.confirmed)) {
      s.cycle = cycle;
      s.done = s.confirmed = 0;
      s.chunk = null;
      s.clock = -1;
      emit(s);
      if (!playing(s)) return;
    }
    if (s.modern && e.chunkId != null && s.chunk != null && e.chunkId < s.chunk) return;
    if (completedChunk) {
      // 旧壳可能把合成失败当作完成；首位置之前绝不据此提交断点。
      if (!s.seen && !s.modern) return;
      if (done > s.confirmed) {
        s.aliveAt = now;
        s.betweenChunks = true;
        s.direct = false;
        s.clock = -1;
        if (diagnostics.firstAdvanceMs == null) diagnostics.firstAdvanceMs = now - s.issuedAt;
        diagnostics.posStalled = false;
        position(s, done, done);
      }
      return;
    }
    var first = !s.seen;
    if (first) {
      s.seen = true;
      diagnostics.lastSpeakAt = now;
      diagnostics.lastSpeakMs = now - s.issuedAt;
      diagnostics.stage = 'playing';
    }
    var newChunk = e.chunkId != null && e.chunkId !== s.chunk;
    var clock = Number(e.chunkPosMs != null ? e.chunkPosMs : e.posMs);
    var direct = e.mode === 'direct';
    var advanced = !direct && (done > s.done || (clock > 0 && clock > s.clock));
    if (first || newChunk || direct !== s.direct || advanced) s.aliveAt = now;
    if (advanced) {
      if (diagnostics.firstAdvanceMs == null) diagnostics.firstAdvanceMs = now - s.issuedAt;
      diagnostics.posStalled = false;
    }
    s.direct = direct;
    s.betweenChunks = false;
    s.chunk = e.chunkId;
    if (Number.isFinite(clock)) s.clock = newChunk ? clock : Math.max(clock, s.clock);
    diagnostics.mode = e.mode || '';
    var idx = segmentAt(s.doc, done);
    if (idx >= 0) diagnostics.requestedLang = s.doc.segments[idx].lang || s.doc.lang;
    // 文件播放的 done 是插值，直读是拟合；只有完成事件或明确的字界可作接续点。
    position(s, done, e.confirmed == null ? s.confirmed : e.confirmed);
  }
  function nativeState(s, e) {
    if (!nativeAlive(s, e)) return;
    if (e.state === 'stopped') {
      // 无标识的旧 stopped 可能来自上一页；旧版的 speak Promise 也会报告停止。
      if (s.modern || s.seen) { s.sent = false; end(s, 'stopped'); }
      return;
    }
    if (e.state !== 'paused' && e.state !== 'playing') return;
    if (s.expected && s.expected !== e.state) return;
    s.expected = null;
    if (s.state === e.state) return;
    if (e.state === 'paused') clearInterval(s.guard);
    else startGuard(s);
    diagnostics.stage = e.state;
    setState(s, e.state, 'media');
  }
  function startNative(s) {
    if (s.connecting || s.sent) return;
    s.connecting = true;
    Promise.all([capabilities(s.plugin), stopBarrier]).then(function (values) {
      s.connecting = false;
      if (!playing(s)) return;
      var caps = s.caps = values[0];
      s.modern = !!caps.sessionId;
      var runs = languageRuns(s.doc), totalSecs = estimateSeconds(s.doc.text, s.rate);
      // 旧插件忽略扩展字段；新插件在能力探测超时时仍须回传这个请求号。
      var args = { sessionId: s.id, text: s.doc.text, title: s.title, artist: s.artist, rate: s.rate, loop: s.loop,
        lang: s.doc.lang || DEFAULT_LANG, startSecs: s.confirmed / s.doc.text.length * totalSecs, totalSecs: totalSecs };
      if (s.modern) {
        args.startChar = s.confirmed;
        if (caps.langRuns) {
          args.lang = runs[0].lang;
          if (runs.length > 1) args.langRuns = runs;
        }
      }
      s.unlisten.push(listen(s.plugin, 'ttsPosition', function (e) { nativePosition(s, e, false); }),
        listen(s.plugin, 'ttsProgress', function (e) { nativePosition(s, e, true); }),
        listen(s.plugin, 'ttsStateChanged', function (e) { nativeState(s, e); }));
      diagnostics.protocolVersion = caps.protocolVersion;
      diagnostics.nativeSpeakCalls++;
      diagnostics.stage = 'waiting-position';
      diagnostics.requestedLang = args.lang;
      diagnostics.lastSpeakCallAt = s.issuedAt = Date.now();
      s.sent = true;
      startGuard(s);
      invoke(s.plugin, 'speak', args).then(function (result) {
        if (!active(s) || !s.sent || (result && result.sessionId != null && result.sessionId !== s.id)) return;
        var status = result && result.status;
        if (status === 'cancelled' || status === 'stopped') {
          s.sent = false;
          end(s, 'stopped');
        } else if (s.modern && (status !== 'finished' || result.sessionId !== s.id)) {
          nativeFailure(s, 'unconfirmed', new Error('未收到有效的朗读完成确认，请重试'));
        } else if (!s.modern && !s.seen && typeof s.plugin.addListener === 'function') {
          nativeFailure(s, 'unconfirmed', new Error('旧版引擎未返回播放位置，请更新应用后重试'));
        } else end(s, 'finished');
      }, function (err) { nativeFailure(s, 'native-fail', err); });
    });
  }
  function control(s, method, extra) {
    var args = Object.assign({ sessionId: s.id }, extra);
    if (method === 'pause' || method === 'resume') {
      s.expected = method === 'pause' ? 'paused' : 'playing';
      clearTimeout(s.controlTimer);
      s.controlTimer = setTimeout(function () { s.expected = null; }, 1500);
    }
    invoke(s.plugin, method, args).catch(function (err) {
      if (!active(s) || !s.sent) return;
      if (method === 'setRate' || method === 'setLoop') s.replace(s.confirmed);
      else nativeFailure(s, 'native-control', err);
    });
  }

  // ── Web Speech：每个语句独立启动、结束和失败。没有回调不推进。 ──
  function attachMedia(s) {
    var media = root.navigator && root.navigator.mediaSession;
    if (!media || s.media) return;
    s.media = media;
    var actions = { play: s.api.resume, pause: s.api.pause, stop: s.api.stop };
    Object.keys(actions).forEach(function (key) {
      try { media.setActionHandler(key, function () { if (active(s)) actions[key](); }); } catch (e) {}
    });
    try {
      if (root.MediaMetadata) media.metadata = new root.MediaMetadata({ title: s.title || '朗读', artist: s.artist });
      media.playbackState = s.state;
    } catch (e) {}
  }
  function releaseMedia(s) {
    if (!s.media) return;
    ['play', 'pause', 'stop'].forEach(function (key) {
      try { s.media.setActionHandler(key, null); } catch (e) {}
    });
    try { s.media.playbackState = 'none'; s.media.metadata = null; } catch (e) {}
    s.media = null;
  }
  function cancelWeb(s) {
    clearTimeout(s.webTimer);
    var current = s.utterance;
    s.utterance = null;
    if (current) {
      try { root.speechSynthesis.cancel(); } catch (e) {}
    }
  }
  function sentenceEnd(doc, start) {
    var idx = segmentAt(doc, start), text = doc.text;
    var next = idx >= 0 && doc.segments[idx + 1];
    var limit = charOffset(text, Math.min(start + 180, next ? next.start : text.length));
    var space = 0;
    for (var i = start; i < limit; i++) {
      var ch = text.charAt(i);
      if (/\s/.test(ch)) space = i + 1;
      if (/[。！？；!?;\n]/.test(ch) || (ch === '.' && /\s/.test(text.charAt(i + 1)))) {
        // 避免将前置分隔符单独读成一句。
        if (!text.slice(start, i).trim()) continue;
        var end = i + 1;
        while (end < limit && /[\s。！？!?…”’」』"']/.test(text.charAt(end))) end++;
        return end;
      }
    }
    return limit < text.length && limit === start + 180 && space > start + 90 ? space : limit;
  }
  function webNext(s) {
    if (!playing(s) || s.utterance) return;
    var doc = s.doc, start = s.confirmed;
    while (start < doc.text.length && /\s/.test(doc.text.charAt(start))) start++;
    if (start >= doc.text.length) {
      if (!s.loop) { end(s, 'finished'); return; }
      s.done = s.confirmed = start = 0;
      emit(s);
      if (!playing(s)) return;
    }
    var limit = sentenceEnd(doc, start);
    var seg = doc.segments && doc.segments[segmentAt(doc, start)];
    var lang = seg && seg.lang || doc.lang || DEFAULT_LANG;
    var utt, started = false;
    function valid() { return playing(s) && s.utterance === utt; }
    function fail(code) {
      if (!valid()) return;
      cancelWeb(s);
      if ((code === 'network' || code === 'synthesis-failed' || code === 'audio-busy') && !s.retried) {
        s.retried = true;
        s.webTimer = setTimeout(function () { webNext(s); }, 250);
        return;
      }
      if (/^(cancell?ed|interrupted)$/.test(code)) { end(s, 'stopped'); return; }
      diagnostics.webSpeechUsable = false;
      diagnostics.failureStage = code;
      if (code === 'web-start' || code === 'web-end') diagnostics.lastTimeout = Date.now();
      var message = /language-unavailable|voice-unavailable/.test(code) ? '没有可用的 ' + lang + ' 语音，请检查系统语音数据' :
        code === 'not-allowed' ? '浏览器不允许自动朗读，请点击播放重试' :
        code === 'web-start' || code === 'web-end' ? '浏览器朗读未响应，请检查系统语音设置' : '浏览器朗读失败，请检查系统语音设置';
      end(s, 'error', message, code);
    }
    function markStarted() {
      if (started || !valid()) return;
      started = true;
      diagnostics.webSpeechUsable = true;
      diagnostics.stage = 'web-playing';
      clearTimeout(s.webTimer);
      s.webTimer = setTimeout(function () { fail('web-end'); }, Math.max(12000, 8000 + (limit - start) * 720 / s.rate));
    }
    try {
      utt = s.utterance = new root.SpeechSynthesisUtterance(doc.text.slice(start, limit));
      utt.lang = lang;
      utt.rate = s.rate;
      diagnostics.requestedLang = lang;
      diagnostics.stage = 'web-start';
      utt.onstart = markStarted;
      utt.onboundary = function (e) {
        if (!valid()) return;
        markStarted();
        var offset = start + clamp(e.charIndex, 0, limit - start - 1);
        position(s, offset, offset);
      };
      utt.onerror = function (e) { fail(e && e.error || 'web-error'); };
      utt.onend = function () {
        if (!valid()) return;
        // 未收到本句的启动或字界事件，不能仅凭结束事件提交断点。
        if (!started) { fail('web-start'); return; }
        clearTimeout(s.webTimer);
        s.utterance = null;
        s.retried = false;
        diagnostics.webSpeechUsable = true;
        position(s, limit, limit);
        if (!playing(s)) return;
        if (limit === doc.text.length && !s.loop) { end(s, 'finished'); return; }
        s.webTimer = setTimeout(function () { webNext(s); }, 0);
      };
      s.webTimer = setTimeout(function () { fail('web-start'); }, 8000);
      root.speechSynthesis.speak(utt);
    } catch (err) {
      if (utt) fail('web-error');
      else end(s, 'error', '无法启动浏览器朗读', 'web-unavailable');
    }
  }
  function startWeb(s) {
    attachMedia(s);
    function run() {
      if (!playing(s)) return;
      try { if (root.speechSynthesis.paused) root.speechSynthesis.resume(); } catch (e) {}
      webNext(s);
    }
    if (stopBarrier) stopBarrier.then(run);
    else run(); // 普通网页保留用户手势，不先异步播放探测音。
  }

  // ── 适配器入口 ──
  function create(callbacks) {
    var session, closed = false, preflight = 0;
    function current() { return !closed && session && active(session) ? session : null; }
    function launch(opts, paused, useWeb) {
      if (closed) return;
      preflight++;
      if (current()) retire(session, true);
      else if (owner) end(owner, 'stopped');
      var doc = opts.document || { text: '', segments: [] };
      var start = charOffset(doc.text, opts.startChar != null ? opts.startChar :
        clamp(opts.percent, 0, 100) * doc.text.length / 100);
      var plugin = useWeb ? null : getNative();
      var s = owner = session = {
        id: Date.now().toString(36) + '-' + (++nextId), callbacks: callbacks || {}, api: api,
        doc: doc, title: opts.title || '', artist: opts.artist || '', rate: rateOf(opts.rate), loop: !!opts.loop,
        state: paused ? 'paused' : 'playing', done: start, confirmed: start, unlisten: [],
        plugin: plugin, engine: plugin ? 'native' : 'web', cycle: 0, clock: -1
      };
      s.replace = function (offset) {
        if (!active(s)) return;
        launch({ document: doc, startChar: offset, title: s.title, artist: s.artist, rate: s.rate, loop: s.loop },
          s.state === 'paused', s.engine === 'web');
      };
      beginDiagnostics(s);
      if (!doc.text.trim()) { end(s, 'error', '没有可朗读的正文', 'empty'); return; }
      if (start === doc.text.length) { emit(s); end(s, 'finished'); return; }
      if (!plugin && !detect().hasWebSpeech) { end(s, 'error', '当前环境不支持朗读，请检查系统语音引擎', 'unsupported'); return; }
      if (paused) {
        diagnostics.stage = 'paused';
        if (!plugin) attachMedia(s);
      }
      setState(s, s.state, 'play');
      if (!active(s)) return;
      emit(s);
      if (!playing(s)) return;
      if (plugin) startNative(s);
      else startWeb(s);
    }
    function prepare(opts) {
      var plugin = getNative(), token = ++preflight;
      if (closed || owner || !plugin || !opts.document || !opts.document.text) return;
      Promise.all([capabilities(plugin), stopBarrier]).then(function (values) {
        if (closed || owner || token !== preflight || !values[0].preSynthesize) return;
        var doc = opts.document, runs = languageRuns(doc);
        var length = charOffset(doc.text, Math.min(201, runs[1] ? runs[1].start : doc.text.length));
        invoke(plugin, 'preSynthesize', { text: doc.text.slice(0, length), lang: runs[0].lang,
          rate: rateOf(opts.rate) }).catch(function () {});
      });
    }
    var api = {
      play: function (opts) { launch(opts || {}, false, false); },
      prepare: prepare,
      pause: function () {
        var s = current();
        if (!s || s.state !== 'playing') return;
        if (s.engine === 'web') cancelWeb(s);
        else if (s.sent && !s.modern) {
          // 旧版暂停会使保留的播放器完成回调过期，改为停止并从断点重建。
          s.state = 'paused';
          s.replace(s.confirmed);
          return;
        } else if (s.sent) { clearInterval(s.guard); control(s, 'pause'); }
        diagnostics.stage = 'paused';
        setState(s, 'paused', 'pause');
      },
      resume: function () {
        var s = current();
        if (!s || s.state !== 'paused') return;
        diagnostics.stage = 'resuming';
        setState(s, 'playing', 'resume');
        if (!playing(s)) return;
        if (s.engine === 'web') startWeb(s);
        else if (!s.sent) startNative(s);
        else { startGuard(s); control(s, 'resume'); }
      },
      seek: function (percent) {
        var s = current();
        if (s) s.replace(clamp(percent, 0, 100) * s.doc.text.length / 100);
      },
      setRate: function (rate) {
        var s = current();
        if (!s || s.rate === rateOf(rate)) return;
        s.rate = rateOf(rate);
        // 原生直读变速会重启同一块；新时限不能减去旧尝试已花的时间。
        if (s.sent && s.direct && s.modern) s.aliveAt = Date.now();
        if (s.sent) control(s, 'setRate', { rate: s.rate });
        // Web 在下一句应用新语速，不要重读正在说的句子。
        emit(s);
      },
      setLoop: function (loop) {
        var s = current();
        if (!s || s.loop === !!loop) return;
        s.loop = !!loop;
        if (s.sent) {
          if (s.caps.setLoop) control(s, 'setLoop', { loop: s.loop });
          else s.replace(s.confirmed);
        }
      },
      stop: function () { preflight++; if (current()) end(session, 'stopped'); },
      destroy: function () {
        preflight++;
        if (current()) { diagnostics.stage = 'stopped'; retire(session, true); }
        closed = true;
        session = null;
      },
      getState: function () { return current() ? session.state : 'idle'; },
      getProgress: function () { return session && session.progress || null; }
    };
    return api;
  }

  root.SharedTTS = {
    protocolVersion: PROTOCOL, getNative: getNative, detect: detect, whenReady: whenReady,
    buildDocument: buildDocument, segmentAt: segmentAt, estimateSeconds: estimateSeconds, formatTime: formatTime,
    create: create, diagnostics: diagnostics, getDiagnostics: getDiagnostics
  };
})(typeof window === 'undefined' ? globalThis : window);
