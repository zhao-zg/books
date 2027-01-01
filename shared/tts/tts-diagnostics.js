/* 共用的只读诊断面板。分发时追加到 tts-core.js，仅在用户点击时访问 DOM。 */
(function (root) {
  'use strict';
  var tts = root.SharedTTS;
  var initLabels = { idle: '未初始化', initializing: '初始化中', ready: '就绪', failed: '初始化失败' };
  var languageLabels = { available: '可用', missing: '缺少语音数据', unsupported: '不支持此语言' };
  var stages = { idle: '尚未朗读', starting: '正在启动', 'waiting-position': '等待首次位置',
    playing: '朗读中', paused: '暂停', resuming: '恢复中', fallback: '切换到网页朗读',
    'web-start': '等待网页朗读', 'web-playing': '网页朗读中', stopped: '已停止', finished: '已完成', error: '失败' };
  var unknown = '未知';
  function short(value, limit) {
    var s = String(value == null ? '' : value).replace(/[\s\u0000-\u001f]+/g, ' ').trim();
    return s.length > limit ? s.slice(0, limit - 1) + '…' : s;
  }
  function ms(value) { return value == null ? '未收到' : value + 'ms'; }
  function info(d) {
    var n = d.native || {}, r = d.runtime, env = d.env, w = d.webSpeech || {};
    // 区分失败时的实际实例和稍后的探测：无响应引擎已释放，预取也可能切换了音色。
    var sameSession = !!r.sessionId && n.sessionId === r.sessionId;
    var nativeMatch = sameSession || !n.sessionId;
    var snapshot = sameSession && n.playbackInitState;
    var init = snapshot || n.initState;
    var lang = (snapshot && n.playbackLang) || n.requestedLang || r.requestedLang || 'zh-CN';
    var status = snapshot ? n.playbackLanguageStatus : n.languageStatus;
    if (init !== 'ready' || (!snapshot && n.ttsReady !== true)) status = 'unknown';
    var name = env.useNativeTTS ? '原生' : (env.hasWebSpeech ? '网页' : '不可用');
    var path = r.engine === 'native' ? '原生' : (r.engine === 'web' ? (r.degraded ? '原生→网页' : '网页') : '未启动');
    var error = r.lastError || (nativeMatch && n.lastError) || n.error;
    var advice;
    if (env.isNative && !env.useNativeTTS) advice = '未连接原生朗读插件。请安装完整新版 APK 后再试。';
    else if (!env.supported) advice = '当前浏览器没有语音接口。请更换支持朗读的浏览器或使用完整版应用。';
    else if (n.error) advice = n.error + '。请更新完整 APK 后再试。';
    else if (status === 'missing') advice = '请在系统文字转语音设置中下载 ' + lang + ' 语音数据并试听。';
    else if (status === 'unsupported') advice = '当前引擎不支持 ' + lang + '。请在系统设置中选择支持该语言的引擎并试听。';
    else if (init === 'failed' || (!snapshot && n.ttsReady === false)) advice = '引擎尚未就绪，无法判断是否缺少语音数据。请在系统「文字转语音」中试听，必要时切换引擎后重试。';
    else if (r.stage === 'error') advice = r.lastError || '请检查系统语音引擎后重试。';
    else if (r.degraded) advice = '本次已从原生切换到网页朗读。请在系统「文字转语音」中试听首选引擎。';
    else if (!r.sessionId) advice = '请先在正文点一次播放，再查看诊断结果。';
    else advice = '位置回调不代表扬声器一定出声。若仍无声，请检查媒体音量、蓝牙输出和系统试听，再复制信息反馈。';
    // 三个反馈框均限 500 字；优先保留失败阶段和错误。报告不含正文、页面标题或用户标识。
    var lines = [];
    function add(key, value, max) { lines.push(key + ': ' + (short(value, max || 35) || '—')); }
    add('诊断时间', new Date().toLocaleString('zh-CN'));
    add('环境', (env.isNative ? 'APK' : '浏览器') + ' / ' + name + ' / 协议 ' + (r.protocolVersion || n.protocolVersion || unknown));
    add('朗读状态', path + ' · ' + (stages[r.stage] || r.stage));
    add('失败阶段', [nativeMatch && n.failureStage, r.failureStage].filter(Boolean).join(' / '));
    add('最近错误', error, 65);
    if (env.useNativeTTS) {
      add('原生阶段', nativeMatch ? [n.stage, n.chunkId >= 0 ? '块' + n.chunkId : '', n.isSpeakDirect ? 'direct' : r.mode].join(' ') : '另一会话');
      var current = snapshot && n.initState && n.initState !== init ? '（当前：' + (initLabels[n.initState] || unknown) + '）' : '';
      add('初始化', (initLabels[init] || unknown) + current);
      add('请求语言', lang + ' · ' + (languageLabels[status] || unknown));
      add('首位置/首次推进', ms(r.lastSpeakMs) + ' / ' + ms(r.firstAdvanceMs));
      add('请求/连续失败/累计失败', [r.nativeSpeakCalls, r.nativeFailCount, r.nativeFailTotal].join('/'));
      add('默认引擎', n.engineName || unknown, 48);
      add('可见引擎数', Array.isArray(n.engines) ? n.engines.length : unknown);
      add('设备', [n.manufacturer, n.model, n.sdkVersion ? 'Android API ' + n.sdkVersion : ''].join(' '), 45);
      add('媒体音量', n.mediaVolume || unknown);
      if (sameSession && n.playbackVoice) add('本次音色', n.playbackVoice);
    }
    add('网页语音', !env.hasWebSpeech ? '无接口' : (r.webSpeechUsable == null ? '未测' : (r.webSpeechUsable ? '已响应' : '失败')));
    if (r.degraded) add('切换原因', r.lastDegradeReason);
    if (env.hasWebSpeech) add('网页语音数', w.voiceCount == null ? unknown : w.voiceCount + '（中文 ' + (w.zhVoices || []).length + '）');
    var text = lines.join('\n');
    if (text.length > 500) text = text.slice(0, 499) + '…';
    return { text: text, advice: advice, offerEngine: env.useNativeTTS &&
      (init === 'failed' || (init !== 'ready' && Array.isArray(n.engines) && !n.engines.length && n.ttsReady !== true)) };
  }

  function open(host, prefix, icon) {
    var id = prefix === 'bk' ? 'bk' : 'cx';
    var css = id + '-feedback-', key = id + 'TtsDiag';
    var closed = false;
    var dlg = host.openDialog({ id: key + 'Mask', label: '朗读诊断', onClose: function () { closed = true; },
      html: '<div class="' + css + 'box" role="dialog" aria-modal="true" aria-label="朗读诊断" style="max-height:85vh;display:flex;flex-direction:column">' +
        '<div class="' + css + 'header"><div class="' + css + 'title">朗读诊断</div>' +
        '<button type="button" class="' + css + 'close" id="' + key + 'Close" aria-label="关闭朗读诊断">' + (icon ? icon('x') : '×') + '</button></div>' +
        '<div class="' + css + 'body" style="overflow-y:auto;min-height:0"><div role="status" class="' + css + 'tip" id="' + key + 'Tip">正在检测朗读环境…</div>' +
        '<textarea class="' + css + 'textarea" aria-label="朗读诊断信息" readonly id="' + key + 'Body" style="height:35vh;font-size:13px;margin-top:10px"></textarea>' +
        '<button hidden type="button" class="' + css + 'cancel" id="' + key + 'GetEngine">获取讯飞语记（可选引擎）</button></div>' +
        '<div class="' + css + 'actions" style="flex-shrink:0"><button type="button" class="' + css + 'cancel" id="' + key + 'Settings">系统语音设置</button>' +
        '<button type="button" class="' + css + 'submit" id="' + key + 'Copy" aria-live="polite" disabled>复制诊断信息</button></div></div>' });
    if (!dlg) return;
    function el(suffix) { return dlg.mask.querySelector('#' + key + suffix); }
    var tip = el('Tip'), body = el('Body'), copy = el('Copy'), settings = el('Settings'), download = el('GetEngine');
    var plugin = tts.getNative();
    el('Close').addEventListener('click', dlg.close);
    el('Close').focus({ preventScroll: true });
    function action(button, method, message) {
      button.addEventListener('click', function () {
        Promise.resolve().then(function () { return plugin[method](); }).catch(function () {
          if (!closed) tip.textContent = message;
        });
      });
    }
    if (!plugin) settings.style.display = 'none';
    else {
      action(settings, 'openTtsSettings', '请在系统设置中搜索「文字转语音」或「语音合成」并试听。');
      action(download, 'openEngineDownload', '请在应用市场查找支持所需语言的文字转语音引擎。');
    }
    tts.getDiagnostics().then(function (d) {
      if (closed) return;
      var result = info(d);
      body.value = result.text;
      tip.textContent = result.advice;
      download.hidden = !result.offerEngine;
      copy.disabled = false;
    }).catch(function () { if (!closed) tip.textContent = '无法读取诊断信息，请重试。'; });
    copy.addEventListener('click', function () {
      function copied() { if (!closed) copy.textContent = '已复制'; }
      function fallback() {
        if (closed) return;
        body.focus();
        body.select();
        try { if (root.document.execCommand('copy')) { copied(); return; } } catch (e) {}
        tip.textContent = '请长按诊断信息，全选并复制后再反馈。';
      }
      try { root.navigator.clipboard.writeText(body.value).then(copied, fallback); }
      catch (e) { fallback(); }
    });
  }
  tts.describeDiagnostics = info;
  tts.openDiagnostics = open;
})(typeof window === 'undefined' ? globalThis : window);
