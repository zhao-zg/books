'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { JSDOM } = require('jsdom');

// 真实共享内核与适配器；只模拟浏览器语音，每个回调由测试显式送入。
function setup(t) {
  const { window: w } = new JSDOM('<body><div id="app"></div></body>', {
    runScripts: 'dangerously', pretendToBeVisual: true, url: 'https://test.local/#/book/1'
  });
  t.after(() => w.close());
  w.win = w;
  w.BKNavStack = {};
  const $ = selector => w.document.querySelector(selector);
  const fire = (el, type) => el.dispatchEvent(new w.Event(type));
  function load(path) {
    const script = w.document.createElement('script');
    script.textContent = readFileSync(join(__dirname, '../src/static/js', path), 'utf8');
    w.document.body.appendChild(script);
  }
  const plays = [], commands = [], utterances = [];
  w.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
  w.speechSynthesis = { speak(utterance) { utterances.push(utterance); }, cancel() {} };
  load('../../../shared/tts/tts-core.js');
  const create = w.SharedTTS.create;
  w.SharedTTS.create = callbacks => {
    const player = create(callbacks);
    for (const action of ['play', 'pause', 'resume', 'seek', 'setRate', 'stop', 'destroy']) {
      const original = player[action];
      player[action] = (...args) => {
        if (action === 'play') plays.push(args[0]);
        else commands.push(args.length ? [action, ...args] : action);
        return original(...args);
      };
    }
    return player;
  };
  ['renderer/renderer-utils.js', 'renderer/lazy-renderer.js', 'renderer/renderer-content.js',
    'speech.js', 'nav-stack/nav-float-bar.js'].forEach(load);
  $('#app').innerHTML = '<div id="chapterContent"></div>' + w.buildBottomControlBar();
  return { w, $, fire, load, plays, commands, utterances };
}

test('真实渲染入口：600 段懒渲染只挂载首屏，播放稿和段落 ID 与挂载范围无关', async t => {
  const { w, $, load, plays, commands } = setup(t);
  const content = Array.from({ length: 600 }, (_, i) => ({ type: 'paragraph', text: `第${i}段` + '正文'.repeat(30) }));
  const chapter = { number: 1, title: '长章', content };
  // 使用实际 renderReadingView、renderChapterContent、initLazyRender；只屏蔽非朗读副作用。
  for (const name of ['_doResync', '_onResyncClick', '_findBookById', '_initTocDrawerEvents', '_bindResyncHandler',
    'stopScrollTracking', '_removeReadingShortcuts', 'showApp', 'saveReadingProgress', 'initPdfPageLazyRender',
    '_maybeEnterSplitMode', '_startReadTimeSession', '_ensureBookWordCountCache', 'startScrollTracking',
    '_getRememberedScroll', '_retryCheckScrollCompletion', '_installReadingShortcuts', '_installCarouselSwipe',
    '_installChapterLinkHandler', '_updateTopReadingProgress', '_stopReadTimeSession', '_exitSplitMode', '_cleanupPdfCache']) {
    w[name] = () => {};
  }
  w._carouselNavigating = false;
  w._renderCarouselPage = () => '';
  w.getApp = () => $('#app');
  w.loadBook = async () => ({ title: '书名', chapters: [chapter] });
  w._getUniqueChapters = chapters => chapters;
  load('renderer/renderer-api.js');
  w.BKRenderer.renderReadingView('book', 1);
  await Promise.resolve();
  const mounted = w.document.querySelectorAll('.bk-lazy-block .bk-paragraph').length;
  assert.ok(mounted > 0 && mounted < content.length, `mounted=${mounted}, ${$('#app').textContent.slice(0, 80)}`);
  $('#playPauseBtn').click();
  const { document: doc, title, artist } = plays[0];
  assert.equal(title, '长章');
  assert.equal(artist, '书名');
  assert.equal(doc.text, content.map(p => p.text).join('。'));
  assert.deepEqual(Array.from(doc.segments, s => s.id), content.map((_, i) => 'book/1:' + i));
  assert.ok(doc.segments.every(s => s.id === s.anchor && doc.text.slice(s.start, s.end) === s.text));
  $('.bk-lazy-root').innerHTML = '<div class="bk-paragraph">滚动后仅剩尾段</div>';
  w._initChapterSpeech('book', chapter);
  $('#playPauseBtn').click();
  assert.deepEqual(plays[1].document, doc);
  w._exitReadingView();
  $('#playPauseBtn').click();
  assert.equal(plays.length, 2);
  assert.deepEqual(commands, ['destroy', 'destroy']);
});

test('短章：纯文本、经文上下文、富文本与嵌套列表只读一次，保留代码，过滤隐藏控件', t => {
  const { w, $, plays, load } = setup(t);
  ['bible-books-meta.js', 'ref-parser.js', 'ref-detector.js'].forEach(load);
  const chapter = { scripture_ctx: '约3', content: [
    { type: 'heading', text: '标题！' },
    { type: 'paragraph', html: '看<b>约三16</b><button>按钮</button><span hidden>隐藏</span><script>脚本</script>' },
    { type: 'quote', html: '<span class="scripture-ref" data-refs="诗1:1,诗1:2">诗一1～2</span>' },
    { type: 'list', items: ['甲', '乙', '丙'], itemHtmls: ['甲<ul><li>子项</li></ul>', '乙<span style="display:none">不读</span>', ''] },
    { type: 'code', text: 'x < y\r\nz' }, { type: 'image', text: '图片' },
    { type: 'paragraph', style: 'visibility: hidden', text: '不读' }, '末段'
  ] };
  w.BKSpeech.init({ chapter });
  $('#playPauseBtn').click();
  assert.equal(plays[0].document.text, '标题！看约翰福音三章十六节。，诗篇一篇一节至二节。甲。子项。乙。丙。x < y。z。末段');
  w.BKSpeech.init({ chapter: { content: '## 新标题\r\n\n正文\t 内容。\n末段' } });
  $('#playPauseBtn').click();
  assert.equal(plays[1].document.text, '新标题。正文 内容。末段');
});

test('旧 getElements 不改写正文，不重复子项或隐藏节点，诊断直接复用', t => {
  const { w, $, plays } = setup(t);
  const el = $('#chapterContent');
  el.innerHTML = '<ul><li>外层<ul><li>内层</li></ul></li></ul><div hidden><li>隐藏</li></div><p>末段<span class="no-tts">UI</span></p>';
  const markup = el.innerHTML;
  w.BKSpeech.init({ getElements: () => Array.from(el.querySelectorAll('li,p'), el => ({ el })) });
  $('#playPauseBtn').click();
  assert.equal(plays[0].document.text, '外层。内层。末段');
  assert.equal(el.innerHTML, markup);
  assert.equal(w.BKSpeech.getDiagnostics, w.SharedTTS.getDiagnostics);
});

test('浮动栏仅镜像：空闲拖动、等待、暂停变速、拖动竞争、重开、报错与换章', t => {
  const { w, $, fire, utterances, plays, commands } = setup(t);
  const control = cls => $('.bk-float-tts-bar .' + cls);
  w.localStorage.setItem('bk_speechRate', '1.25');
  w.BKSpeech.init({ chapter: { content: '正文'.repeat(100) } });
  $('#chapterContent').click();
  $('[data-tts-toggle]').click();
  assert.equal($('#bottomControlBar').style.display, 'none');
  assert.equal(w.document.querySelectorAll('#bottomControlBar').length, 1);
  const play = control('play-pause-btn'), bar = control('progress-bar'), rate = control('control-select');
  assert.equal(rate.value, '1.25');
  bar.value = 60;
  fire(bar, 'input'); fire(bar, 'change');
  play.click();
  assert.equal(plays[0].percent, 60);
  assert.equal(plays[0].rate, 1.25);
  assert.equal(bar.value, '60');
  assert.equal(utterances[0].text, '正文'.repeat(40));
  utterances[0].onboundary({ charIndex: 12 });
  assert.equal(control('speech-time').textContent, '00:25 / 00:39');
  bar.value = 80; fire(bar, 'input');
  utterances[0].onboundary({ charIndex: 14 });
  assert.equal(bar.value, '80');
  fire(bar, 'pointercancel');
  assert.equal(bar.value, '67');
  play.click();
  rate.value = '2'; fire(rate, 'change');
  bar.value = 70; fire(bar, 'input'); fire(bar, 'change');
  assert.equal(w.localStorage.getItem('bk_speechRate'), '2');
  assert.equal(play.getAttribute('aria-label'), '播放');
  assert.equal($('[data-tts-toggle]').classList.contains('bk-playing'), false);
  assert.equal(utterances.length, 1);
  play.click();
  assert.equal(utterances[1].text, '正文'.repeat(30));
  assert.equal(utterances[1].rate, 2);
  $('[data-tts-toggle]').click(); $('[data-tts-toggle]').click();
  assert.equal(control('play-pause-btn').getAttribute('aria-label'), '暂停');
  assert.equal(control('progress-bar').value, '70');
  assert.deepEqual(commands, ['pause', ['setRate', 2], ['seek', 70], 'resume']);
  assert.equal(plays.length, 1);
  utterances[0].onend();
  assert.equal(control('progress-bar').value, '70');
  utterances[1].onerror({ error: 'language-unavailable' });
  assert.match(control('speech-time').textContent, /zh-CN/);
  assert.equal(control('progress-bar').value, '0');
  w.BKSpeech.init({ chapter: { content: '下一章' } });
  play.click(); // 已卸载的旧克隆
  control('play-pause-btn').click();
  assert.equal(plays.length, 2);
  assert.equal(plays[1].document.text, '下一章');
  w.BKSpeech.cancel(); w.BKSpeech.cancel();
  assert.equal(commands.filter(cmd => cmd === 'stop').length, 1);
});

test('延迟就绪：取消或换章后迟到的回调不能启动旧稿，失败可重试', t => {
  const { w, $, plays } = setup(t);
  const callbacks = [];
  let cancelled = 0;
  w.SharedTTS.whenReady = cb => { callbacks.push(cb); return () => cancelled++; };
  w.BKSpeech.init({ chapter: { content: '旧' } });
  $('#playPauseBtn').click();
  w.BKSpeech.cancel();
  $('#playPauseBtn').click();
  w.BKSpeech.init({ chapter: { content: '新' } });
  assert.equal(cancelled, 2);
  $('#playPauseBtn').click();
  callbacks[0]({ supported: true }); callbacks[1]({ supported: true });
  assert.equal(plays.length, 0);
  callbacks[2]({ supported: false });
  assert.equal($('#speechTime').textContent, '朗读暂不可用');
  $('#playPauseBtn').click(); callbacks[3]({ supported: true });
  assert.equal(plays[0].document.text, '新');
});

test('模拟原生协议 2：等待首位置不假跑，锁屏暂停与跳到末尾不重播', async t => {
  const { w, $, fire, utterances } = setup(t);
  const requests = [], events = {}, usage = [];
  w.CXUsage = { setSpeechPlaying: value => usage.push(value) };
  w.Capacitor = { Plugins: { NativeTTS: {
    getCapabilities: async () => ({ protocolVersion: 2, sessionId: true }),
    speak(args) { requests.push(args); return new Promise(() => {}); },
    addListener(key, fn) { events[key] = fn; return { remove() {} }; },
    stop: async () => ({})
  } } };
  w.BKSpeech.init({ chapter: { content: '原生'.repeat(500) } });
  const bar = $('#progressBar'), button = $('#playPauseBtn');
  bar.value = 60; fire(bar, 'change'); button.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests[0].startChar, 600);
  const { sessionId } = requests[0];
  const now = w.Date.now();
  w.Date.now = () => now + 30000;
  assert.equal(bar.value, '60');
  events.ttsPosition({ sessionId, done: 625, chunkId: 3, chunkPosMs: 500 });
  assert.equal(bar.value, '62.5');
  events.ttsStateChanged({ sessionId, state: 'paused' });
  assert.equal(button.getAttribute('aria-label'), '播放');
  assert.deepEqual(usage, [true, false]);
  bar.value = 100; fire(bar, 'change');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 1);
  assert.equal(utterances.length, 0);
  assert.equal(bar.value, '0');
});
