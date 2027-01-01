// node --test tests/tts-core.test.js — exercise the actual shared core with controlled clocks/bridges.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const source = ['tts-core.js', 'tts-diagnostics.js'].map(file =>
  fs.readFileSync(path.join(__dirname, '../shared/tts', file), 'utf8')).join('\n');
const flush = () => new Promise(resolve => setImmediate(resolve));
const plain = obj => JSON.parse(JSON.stringify(obj));
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function setup({ native = true, legacy = false, web = false } = {}) {
  let now = 100000, serial = 0;
  const timers = new Map();
  function schedule(fn, ms, repeat) {
    const key = ++serial;
    timers.set(key, { fn, at: now + ms, repeat });
    return key;
  }
  function tick(ms) {
    const until = now + ms;
    let steps = 0;
    while (true) {
      const [key, next] = [...timers].sort((a, b) => a[1].at - b[1].at)[0] || [];
      if (!next || next.at > until) break;
      assert.ok(++steps < 5000, 'runaway timer');
      now = Math.max(now, next.at);
      if (next.repeat) next.at = now + next.repeat;
      else timers.delete(key);
      next.fn();
    }
    now = until;
  }
  const commands = [], calls = [], utterances = [], listeners = new Map(), handlers = {};
  const mediaSession = { setActionHandler(key, fn) { handlers[key] = fn; } };
  const ctx = {
    Date: class extends Date { static now() { return now; } },
    setTimeout: (fn, ms = 0) => schedule(fn, ms), setInterval: (fn, ms) => schedule(fn, ms, ms),
    clearTimeout: id => timers.delete(id), clearInterval: id => timers.delete(id),
    navigator: { mediaSession }
  };
  const plugin = {
    getCapabilities: () => legacy ? Promise.reject(new Error('UNIMPLEMENTED')) :
      { protocolVersion: 2, sessionId: true, setLoop: true, langRuns: true },
    addListener(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      const set = listeners.get(name);
      set.add(fn);
      return Promise.resolve({ remove: () => { set.delete(fn); } });
    },
    speak(args) {
      const call = { ...deferred(), args };
      calls.push(call);
      return call.promise;
    },
    checkEngine: () => ({ ttsReady: false, zhAvailable: false, engineName: 'org.nobody.sgtts' })
  };
  for (const method of ['pause', 'resume', 'stop', 'setRate', 'setLoop', 'preSynthesize']) {
    plugin[method] = args => { commands.push({ method, ...args }); };
  }
  function event(name, data, index = calls.length - 1) {
    const extra = legacy ? {} : { sessionId: calls[index].args.sessionId };
    for (const fn of listeners.get(name) || []) fn({ ...extra, ...data });
  }
  if (native) ctx.Capacitor = { Plugins: { NativeTTS: plugin }, isNativePlatform: () => true };
  if (web) {
    ctx.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
    ctx.speechSynthesis = {
      speak(utt) { utterances.push(utt); },
      cancel() { utterances.at(-1)?.onend(); }, // even a synchronous end from cancel is stale
      getVoices() { return []; }
    };
  }
  vm.runInNewContext(source, ctx);
  const tts = ctx.SharedTTS;
  const state = [], errors = [], progress = [], notices = [];
  const player = tts.create({ onState: (s, reason) => state.push([s, reason]),
    onError: (message, code) => errors.push({ message, code }), onNotice: n => notices.push(n),
    onProgress: p => progress.push(p) });
  const doc = tts.buildDocument([{ text: '甲'.repeat(200) }, { text: '乙'.repeat(200) }]);
  const play = (opts = {}) => player.play({ document: doc, ...opts });
  const pos = (done, data = {}, index) => event('ttsPosition', { done, chunkPosMs: 0, chunkId: 0, mode: 'media', ...data }, index);
  return { tts, ctx, player, doc, play, pos, event, state, progress, errors, notices, plugin, calls,
    commands, utterances, handlers, mediaSession, timers, listeners, tick, sleep: ms => { now += ms; } };
}

test('document preserves language runs, anchors, separators and UTF-16 boundaries across a seek', async () => {
  const h = setup();
  const anchor = { node: true };
  const document = h.tts.buildDocument([{ text: '头😀', anchor }, { text: ' ' },
    { text: 'One', lang: 'en-US', separator: '。' }, { text: '둘', lang: 'ko-KR', separator: ' ' }]);
  assert.equal(document.text, '头😀。One 둘');
  assert.equal(document.segments[0].anchor, anchor);
  assert.deepEqual(Array.from(document.segments, s => [s.start, s.end]), [[0, 3], [4, 7], [8, 9]]);
  assert.equal(h.tts.segmentAt(document, 4), 1);
  assert.equal(h.tts.segmentAt(document, document.text.length), 2);
  assert.equal(h.tts.segmentAt(h.tts.buildDocument([]), 0), -1);
  h.play({ document, startChar: 2 }); await flush();
  const args = h.calls[0].args;
  assert.equal(args.startChar, 1);
  assert.deepEqual(plain(args.langRuns), [{ start: 0, lang: 'zh-CN' }, { start: 4, lang: 'en-US' }, { start: 8, lang: 'ko-KR' }]);
  assert.ok(!JSON.stringify(args).includes('anchor'));
});

for (const legacy of [true, false]) test(`silent engine without Web Speech exits once, protocol ${legacy ? 1 : 2}`, async () => {
  const h = setup({ legacy });
  h.player.prepare({ document: h.doc }); h.play(); await flush();
  h.tick(legacy ? 20000 : 45000); await flush();
  h.calls[0].reject(new Error('too late')); await flush(); h.tick(2000); await flush();
  assert.deepEqual(h.state, [['playing', 'play'], ['idle', 'error']]);
  assert.equal(h.player.getProgress().confirmed, 0);
  assert.equal(h.errors[0].code, 'timeout');
  assert.deepEqual(h.commands.map(c => c.method), ['stop']);
  assert.equal(h.timers.size, 0);
  assert.ok([...h.listeners.values()].every(set => !set.size));
  const report = await h.tts.getDiagnostics();
  assert.equal(report.runtime.engine, 'native');
  assert.equal(report.runtime.lastSpeakMs, null);
  assert.equal(report.runtime.nativeFailCount, 1);
  assert.equal(report.runtime.nativeFailTotal, 1);
  assert.match(report.runtime.lastNativeError, /超时/);
  assert.equal(report.native.zhAvailable, null);
  assert.equal(report.native.languageStatus, 'unknown');
  const desc = h.tts.describeDiagnostics(report);
  assert.match(desc.text, /请求语言: zh-CN · 未知/);
  assert.match(desc.text, /网页语音: 无接口/);
  assert.doesNotMatch(desc.text, /甲|乙|鸿蒙/);
  assert.match(desc.advice, /无法判断/);
});

test('legacy: stop is subscribed before dispatch, no speculative calls, no completion without a position', async () => {
  const h = setup({ legacy: true });
  h.player.prepare({ document: h.doc }); await flush(); h.tick(6000);
  assert.equal(h.commands.length, 0);
  h.play(); await flush();
  h.plugin.stop = () => { assert.equal(h.listeners.get('ttsStopped').size, 1); h.event('ttsStopped', {}); };
  h.player.seek(60); await flush();
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].args.startSecs / h.calls[1].args.totalSecs, 0.6);
  h.event('ttsStateChanged', { state: 'stopped' });
  h.event('ttsProgress', { done: 400 });
  h.calls[1].resolve({ status: 'finished' }); await flush();
  assert.equal(h.player.getProgress().confirmed, 240);
  assert.equal(h.errors[0].code, 'unconfirmed');
  h.tick(1000); await flush();
  assert.equal(h.timers.size, 0);
});

test('legacy: pending stop serializes restart; a cancelled wait cannot play or pre-synthesize', async () => {
  const h = setup({ legacy: true });
  const ack = deferred();
  h.plugin.stop = () => ack.promise;
  h.play(); await flush(); h.pos(1);
  h.player.pause(); h.player.resume(); await flush();
  assert.equal(h.calls.length, 1);
  h.player.destroy(); ack.resolve(); await flush(); h.tick(5000); await flush();
  assert.equal(h.calls.length, 1);
  assert.equal(h.player.getState(), 'idle');
  assert.equal(h.commands.length, 0);
});

test('preparation racing with play, stop or disposal cannot steal the player', async () => {
  const h = setup();
  const caps = deferred();
  h.plugin.getCapabilities = () => caps.promise;
  h.player.prepare({ document: h.doc }); h.play();
  caps.resolve({ protocolVersion: 2, sessionId: true, preSynthesize: true }); await flush();
  assert.equal(h.commands.length, 0);
  h.player.stop(); h.player.prepare({ document: h.doc }); h.player.stop(); await flush();
  assert.deepEqual(h.commands.map(c => c.method), ['stop']);
  h.player.prepare({ document: h.doc }); await flush();
  assert.equal(h.commands.at(-1).method, 'preSynthesize');
  assert.equal(h.commands.at(-1).text.length, 201);
  h.player.prepare({ document: h.doc }); h.player.destroy(); await flush();
  assert.equal(h.commands.length, 2);
});

test('new session ignores stale state, position, rejected promise and late seek/stop acknowledgments', async () => {
  const h = setup();
  h.play(); await flush();
  const stop = deferred(); h.plugin.stop = () => stop.promise;
  h.player.seek(10); h.player.seek(60); await flush();
  assert.equal(h.calls.length, 1);
  stop.resolve(); await flush();
  const id = h.calls[1].args.sessionId;
  assert.notEqual(h.calls[0].args.sessionId, id);
  assert.equal(h.calls[1].args.startChar, 240);
  h.event('ttsStateChanged', { state: 'stopped' }, 0);
  h.pos(390, { confirmed: 380 }, 0);
  h.pos(390, { sessionId: undefined });
  h.calls[0].reject(new Error('old request')); await flush();
  assert.equal(h.player.getProgress().done, 240);
  h.player.setRate(1.5); h.player.setLoop(true);
  assert.deepEqual(h.commands, [{ method: 'setRate', sessionId: id, rate: 1.5 }, { method: 'setLoop', sessionId: id, loop: true }]);
  h.pos(255); h.player.pause(); h.player.seek(75); await flush();
  assert.equal(h.player.getState(), 'paused');
  assert.equal(h.calls.length, 2);
  h.player.resume(); await flush();
  assert.equal(h.calls[2].args.startChar, 300);
  assert.equal(h.calls[2].args.rate, 1.5);
  h.player.seek(100); await flush();
  assert.equal(h.calls.length, 3);
  assert.equal(h.player.getProgress().confirmed, 400);
  assert.deepEqual(h.state.at(-1), ['idle', 'finished']);
  assert.deepEqual(h.errors, []);
});

test('first-position and stalled guards rearm after app and notification pause', async () => {
  const h = setup();
  h.play(); await flush(); h.tick(1000); h.player.pause(); h.tick(50000); h.player.resume();
  h.tick(44500); assert.equal(h.player.getState(), 'playing');
  h.tick(500); assert.equal(h.errors[0].code, 'timeout');
  h.play(); await flush(); h.pos(0);
  h.event('ttsStateChanged', { state: 'paused' }); h.tick(50000);
  assert.equal(h.player.getState(), 'paused');
  h.event('ttsStateChanged', { state: 'playing' }); h.tick(34500); h.pos(0); h.tick(500);
  assert.equal(h.errors[1].code, 'stall');
});

for (const seconds of [48, 56]) test(`advancing within a chunk survives ${seconds}s→48s timeline reset and stale cycles`, async () => {
  const h = setup(); h.play({ loop: true }); await flush();
  for (let sec = 0; sec <= seconds; sec++) {
    h.pos(Math.floor(199 * sec / seconds), { posMs: sec * 1000, chunkPosMs: sec * 1000 }); h.tick(1000);
  }
  h.event('ttsProgress', { done: 200, cycle: 0 });
  for (let sec = 0; sec <= 40; sec++) {
    h.pos(200, { chunkId: 1, posMs: 48000 + sec * 1000, chunkPosMs: sec * 1000 }); h.tick(1000);
  }
  assert.equal(h.player.getState(), 'playing');
  assert.equal(h.player.getProgress().confirmed, 200);
  h.event('ttsProgress', { done: 400, cycle: 0 }); h.pos(0, { cycle: 1 });
  h.event('ttsProgress', { done: 400, cycle: 0 });
  assert.equal(h.player.getProgress().confirmed, 0);
  assert.equal(h.calls.length, 1);
  h.event('ttsStateChanged', { state: 'stopped' });
  h.calls[0].resolve({ status: 'finished', sessionId: h.calls[0].args.sessionId }); await flush();
  assert.deepEqual(h.state.at(-1), ['idle', 'stopped']);
  assert.equal(h.player.getProgress().done, 0);
});

test('native direct estimates never prove progress; Web fallback resumes only at a confirmed boundary', async () => {
  const h = setup({ web: true });
  h.play(); await flush(); h.pos(0, { mode: 'direct' }); h.tick(3000);
  h.pos(170, { mode: 'direct', chunkPosMs: 3000 });
  assert.equal(h.tts.diagnostics.firstAdvanceMs, null);
  h.event('ttsProgress', { done: 200 }); h.pos(315, { chunkId: 1, mode: 'direct', confirmed: 200 });
  h.calls[0].reject(Object.assign(new Error('直读失败'), { code: 'TTS_DIRECT' })); await flush();
  assert.equal(h.player.getProgress().engine, 'web');
  assert.equal(h.player.getProgress().done, 200);
  assert.equal(h.utterances[0].text, '乙'.repeat(180));
  h.pos(380, { confirmed: 350 });
  assert.equal(h.player.getProgress().confirmed, 200);
  h.utterances[0].onstart(); h.utterances[0].onend(); h.tick(0);
  assert.equal(h.utterances[1].text, '乙'.repeat(20));
  h.utterances[1].onboundary({ charIndex: 0 });
  h.utterances[1].onend();
  assert.deepEqual(h.state.at(-1), ['idle', 'finished']);
  assert.equal(h.tts.diagnostics.nativeFailTotal, 1);
  assert.equal(h.tts.diagnostics.degraded, true);
  assert.equal(h.notices.length, 1);
});

test('audio focus denial never takes the web fallback path', async () => {
  const h = setup({ web: true }); h.play(); await flush();
  h.calls[0].reject(Object.assign(new Error('音频焦点'), { code: 'TTS_AUDIO_FOCUS' })); await flush();
  assert.equal(h.utterances.length, 0);
  assert.equal(h.errors[0].code, 'TTS_AUDIO_FOCUS');
});

test('a rate change restarts the direct attempt, not its old elapsed timeout or a fake heartbeat', async () => {
  const h = setup();
  h.play(); await flush(); h.pos(0, { mode: 'direct' }); h.tick(96000);
  h.player.setRate(2);
  h.pos(0, { mode: 'direct' }); h.tick(89500);
  assert.equal(h.player.getState(), 'playing');
  h.pos(199, { mode: 'direct', chunkPosMs: 89500 }); h.tick(500);
  assert.equal(h.errors[0].code, 'stall');
  assert.equal(h.player.getProgress().confirmed, 0);
});

test('native fallback cancelled before the asynchronous stop cannot restart Web Speech', async () => {
  const h = setup({ web: true });
  const ack = deferred(); h.plugin.stop = () => ack.promise;
  h.play(); await flush(); h.pos(0);
  h.calls[0].reject(new Error('直读失败')); await flush();
  assert.equal(h.notices.length, 1);
  h.player.stop(); ack.resolve(); await flush(); h.tick(60000);
  assert.equal(h.utterances.length, 0);
  assert.equal(h.timers.size, 0);
});

test('Web Speech: each sentence waits for its own startup, second sentence cannot silently finish', () => {
  const h = setup({ native: false, web: true });
  h.play({ document: h.tts.buildDocument([{ text: '第一句。第二句。' }]) });
  const one = h.utterances[0]; one.onstart(); one.onend(); h.tick(0);
  assert.equal(h.utterances[1].text, '第二句。');
  one.onend(); h.tick(8000);
  assert.equal(h.errors[0].code, 'web-start');
  assert.equal(h.player.getProgress().confirmed, 4);
  h.utterances[1].onend(); h.tick(50000);
  assert.equal(h.utterances.length, 2);
  assert.deepEqual(h.state.at(-1), ['idle', 'error']);
});

test('Web Speech: onend alone cannot confirm a sentence or finish the document', () => {
  const h = setup({ native: false, web: true });
  h.play({ document: h.tts.buildDocument([{ text: '第一句。第二句。' }]) });
  h.utterances[0].onstart(); h.utterances[0].onend(); h.tick(0);
  const second = h.utterances[1];
  second.onend();
  assert.deepEqual(h.state.at(-1), ['idle', 'error']);
  assert.equal(h.errors[0].code, 'web-start');
  second.onstart(); second.onend(); h.tick(8000);
  assert.equal(h.errors.length, 1);
  assert.equal(h.player.getProgress().confirmed, 4);
  assert.equal(h.player.getProgress().percent, 50);
  assert.equal(h.timers.size, 0);
});

test('Web Speech: same-sentence retry, end timeout, cancelled retries, no skipped text', () => {
  const h = setup({ native: false, web: true });
  const document = h.tts.buildDocument([{ text: 'First! Second?', lang: 'en-US' }]);
  h.play({ document }); h.utterances[0].onerror({ error: 'network' }); h.tick(250);
  assert.equal(h.utterances[1].text, 'First! ');
  h.utterances[1].onerror({ error: 'synthesis-failed' });
  assert.equal(h.errors[0].code, 'synthesis-failed');
  assert.equal(h.player.getProgress().confirmed, 0);
  h.play({ document }); h.utterances[2].onstart(); h.tick(14000);
  assert.equal(h.errors[1].code, 'web-end');
  h.play({ document }); h.utterances[3].onerror({ error: 'network' }); h.player.destroy(); h.tick(14000);
  assert.equal(h.utterances.length, 4);
  assert.equal(h.timers.size, 0);
});

test('Web Speech: no duplicate playback after cancel, paused seek retains media controls, runs use their own languages', () => {
  const h = setup({ native: false, web: true });
  const document = h.tts.buildDocument([{ text: 'One.', lang: 'en-US' }, { text: '한글이다', lang: 'ko-KR' }]);
  h.play({ document }); const first = h.utterances[0];
  assert.equal(first.lang, 'en-US'); first.onboundary({ charIndex: 1 });
  h.handlers.pause(); h.player.seek(50); h.player.setRate(1.25); h.tick(9000);
  assert.equal(h.mediaSession.playbackState, 'paused');
  assert.equal(h.utterances.length, 1);
  h.handlers.play(); first.onend(); h.tick(0);
  assert.equal(h.utterances[1].text, '한글이다');
  assert.equal(h.utterances[1].lang, 'ko-KR');
  assert.equal(h.utterances[1].rate, 1.25);
  h.handlers.stop(); h.tick(9000);
  assert.equal(h.mediaSession.playbackState, 'none');
  assert.equal(h.handlers.play, null);
  assert.equal(h.utterances.length, 2);
});

test('late native bridge capability detection and suspended WebView cannot invalidate a live player', async () => {
  const h = setup(); h.plugin.getCapabilities = () => new Promise(() => {});
  h.play(); h.tick(1500); await flush();
  const sessionId = h.tts.diagnostics.sessionId;
  assert.equal(h.calls[0].args.sessionId, sessionId);
  h.pos(1, { sessionId });
  h.sleep(60000); h.tick(0);
  h.pos(100, { sessionId, chunkPosMs: 45000 }); h.tick(1000);
  assert.equal(h.player.getProgress().done, 100);
  assert.equal(h.player.getState(), 'playing');
  h.player.stop();
});

test('switching owners rejects old callbacks; a missing Web Speech constructor is not a fallback', async () => {
  const h = setup({ web: true }); delete h.ctx.SpeechSynthesisUtterance;
  h.play(); await flush(); const other = h.tts.create(); other.play({ document: h.doc }); await flush();
  h.calls[0].resolve({ status: 'finished', sessionId: h.calls[0].args.sessionId }); await flush();
  assert.equal(other.getState(), 'playing');
  h.calls[1].reject(new Error('原生错误')); await flush();
  assert.equal(other.getState(), 'idle');
  assert.equal(h.utterances.length, 0);
  assert.equal(h.tts.diagnostics.nativeFailTotal, 1);
});

test('diagnostics retain the exact failed attempt after releasing the engine, never the preceding session', async () => {
  const h = setup(); h.play(); await flush();
  const sessionId = h.calls[0].args.sessionId;
  h.plugin.checkEngine = () => ({ sessionId, ttsReady: false, initState: 'idle', stage: 'direct-start',
    failureStage: 'direct-start', playbackInitState: 'ready', playbackLang: 'ko-KR', playbackLanguageStatus: 'available',
    playbackVoice: 'voice/ko-KR', engines: [], isSpeakDirect: true, lastError: '旧请求超时' });
  h.calls[0].reject(Object.assign(new Error('直读启动超时'), { code: 'TTS_DIRECT' })); await flush();
  const result = h.tts.describeDiagnostics(await h.tts.getDiagnostics());
  assert.match(result.text, /初始化: 就绪（当前：未初始化）/);
  assert.match(result.text, /请求语言: ko-KR · 可用/);
  assert.match(result.text, /本次音色: voice\/ko-KR/);
  assert.match(result.text, /失败阶段: direct-start \/ TTS_DIRECT/);
  assert.equal(result.offerEngine, false);
  assert.match(result.advice, /直读启动超时/);
  h.play(); await flush();
  const later = h.tts.describeDiagnostics(await h.tts.getDiagnostics());
  assert.doesNotMatch(later.text, /ko-KR|旧请求超时|direct-start|TTS_DIRECT/);
  assert.match(later.text, /请求语言: zh-CN · 未知/);
});

test('diagnostic panel distinguishes unknown, missing, unsupported and timeout, never posts text or HTML', async t => {
  const h = setup();
  const dom = new JSDOM('<body></body>', { url: 'https://example.org' });
  t.after(() => dom.window.close());
  const doc = h.ctx.document = dom.window.document;
  const host = { openDialog(opts) {
    const mask = doc.createElement('div'); mask.id = opts.id; mask.innerHTML = opts.html; doc.body.appendChild(mask);
    return { mask, close() { opts.onClose(); mask.remove(); } };
  } };
  h.play({ document: h.tts.buildDocument([{ text: '不能出现在诊断中', lang: 'en-US' }], 'en-US'), title: '私有书名' }); await flush();
  let lang;
  h.plugin.checkEngine = args => { lang = args.lang; return { ttsReady: true, initState: 'ready', languageStatus: 'missing',
    requestedLang: args.lang, engineName: '<img src=x onerror=alert(1)>'.repeat(10), engines: [] }; };
  h.tts.openDiagnostics(host, 'bk'); await flush();
  assert.equal(lang, 'en-US');
  assert.match(doc.querySelector('[role=status]').textContent, /下载 en-US/);
  const text = doc.querySelector('textarea').value;
  assert.ok(text.length <= 500); assert.doesNotMatch(text, /私有书名|不能出现/);
  assert.equal(doc.querySelector('img'), null);
  doc.querySelector('#bkTtsDiagClose').click();
  h.plugin.checkEngine = () => ({ ttsReady: true, languageStatus: 'unsupported', requestedLang: 'ko-KR' });
  assert.match(h.tts.describeDiagnostics(await h.tts.getDiagnostics()).advice, /不支持 ko-KR/);
  h.plugin.checkEngine = () => new Promise(() => {});
  const waiting = h.tts.getDiagnostics(); h.tick(4000);
  assert.match((await waiting).native.error, /超时/);
  assert.equal(doc.body.childElementCount, 0);
});
