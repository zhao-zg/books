'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('fs');
const { join } = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

function setup() {
  const dom = new JSDOM(
    '<div id="app"><div id="carouselPageCurr"><div class="content">abcdef</div></div></div>',
    { url: 'https://localhost/#/book/1', runScripts: 'outside-only' }
  );
  const win = dom.window;
  const data = {};
  let resolveSave;
  let rejectSave;
  let nextRead;
  const alerts = [];
  win.alert = message => alerts.push(message);
  win.localforage = {
    INDEXEDDB: 'indexeddb',
    LOCALSTORAGE: 'localstorage',
    createInstance() {
      return {
        getItem(key) {
          if (nextRead) {
            const read = nextRead;
            nextRead = null;
            return read;
          }
          return Promise.resolve(data[key] || null);
        },
        setItem(key, value) {
          const snapshot = JSON.parse(JSON.stringify(value));
          return new Promise((resolve, reject) => {
            resolveSave = () => { data[key] = snapshot; resolve(); };
            rejectSave = () => reject(new Error('storage failed'));
          });
        }
      };
    }
  };
  for (const file of ['highlight-shared.js', 'highlight-core.js', 'highlight-apply.js', 'highlight-crud.js']) {
    vm.runInContext(readFileSync(join(__dirname, '..', 'src', 'static', 'js', 'highlight', file), 'utf8'), dom.getInternalVMContext());
  }
  vm.runInContext(
    readFileSync(join(__dirname, '..', 'src', 'static', 'js', 'mark-panel', 'mark-panel.js'), 'utf8'),
    dom.getInternalVMContext()
  );
  win.BKStorage.init();
  return {
    win,
    highlight: win.BKHighlight,
    finishSave: () => resolveSave(),
    failSave: () => rejectSave(),
    alerts,
    setStored: (key, value) => { data[key] = JSON.parse(JSON.stringify(value)); },
    setNextRead: value => { nextRead = value; }
  };
}

function selectText(win, highlight) {
  const node = win.document.querySelector('.content').firstChild;
  const range = win.document.createRange();
  range.setStart(node, 1);
  range.setEnd(node, 4);
  win.getSelection().addRange(range);
  highlight._pendingRange = range.cloneRange();
}

test('划线立即显示，不等待存储，保存后仍保持显示', async () => {
  const { win, highlight, finishSave } = setup();
  selectText(win, highlight);

  const id = highlight.addHighlight('yellow', false);
  assert.equal(win.document.querySelector('.bk-highlight').textContent, 'bcd');
  assert.equal(win.getSelection().rangeCount, 0);

  finishSave();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(win.document.querySelector('.bk-highlight').dataset.highlightId, id);
  assert.equal(highlight.highlights.length, 1);
  win.close();
});

test('较早的异步恢复不能覆盖刚添加的划线', async () => {
  const { win, highlight, finishSave, setNextRead } = setup();
  let finishRead;
  setNextRead(new Promise(resolve => { finishRead = resolve; }));
  const restoring = highlight.restoreHighlights();
  await new Promise(resolve => setImmediate(resolve));
  selectText(win, highlight);
  const id = highlight.addHighlight(null, true);

  finishRead([{ id: 'old', start: 0, end: 1, text: 'a', color: 'blue' }]);
  await restoring;
  assert.equal(highlight.highlights.length, 1);
  assert.equal(highlight.highlights[0].id, id);
  assert.equal(win.document.querySelector('.bk-highlight').textContent, 'bcd');

  finishSave();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(win.document.querySelector('.bk-highlight').dataset.highlightId, id);
  win.close();
});

test('切换章节后，旧章节的恢复结果不能写入新章节', async () => {
  const { win, highlight, setNextRead } = setup();
  let finishRead;
  setNextRead(new Promise(resolve => { finishRead = resolve; }));
  const restoring = highlight.restoreHighlights();
  await new Promise(resolve => setImmediate(resolve));
  win.location.hash = '#/book/2';
  finishRead([{ id: 'old', start: 0, end: 1, text: 'a', color: 'blue' }]);
  await restoring;
  assert.equal(highlight.highlights.length, 0);
  assert.equal(win.document.querySelector('.bk-highlight'), null);
  win.close();
});

test('保存后的通知不清除新划线，外部标记变更仍会刷新正文', async () => {
  const { win, highlight, finishSave, setNextRead } = setup();
  selectText(win, highlight);
  highlight.addHighlight('yellow', false);

  finishSave();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(win.document.querySelector('.bk-highlight').textContent, 'bcd');

  let finishRead;
  setNextRead(new Promise(resolve => { finishRead = resolve; }));
  win.document.dispatchEvent(new win.CustomEvent('marks-changed'));
  assert.equal(win.document.querySelector('.bk-highlight').textContent, 'bcd');
  await new Promise(resolve => setImmediate(resolve));
  finishRead(highlight.highlights);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(win.document.querySelector('.bk-highlight').textContent, 'bcd');
  win.close();
});

test('保存期间的外部刷新不覆盖新划线', async () => {
  const { win, highlight, finishSave } = setup();
  selectText(win, highlight);
  const id = highlight.addHighlight('yellow', false);

  win.document.dispatchEvent(new win.CustomEvent('marks-changed'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(win.document.querySelector('.bk-highlight').dataset.highlightId, id);

  finishSave();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(win.document.querySelector('.bk-highlight').dataset.highlightId, id);
  assert.equal(highlight.highlights[0].id, id);
  win.close();
});

test('连续划线时按顺序保存，刷新等待所有写入完成', async () => {
  const { win, highlight, finishSave } = setup();
  let now = 100;
  win.Date.now = () => ++now;
  selectText(win, highlight);
  const firstId = highlight.addHighlight('yellow', false);
  const node = win.document.querySelector('.content').lastChild;
  const range = win.document.createRange();
  range.setStart(node, 0);
  range.setEnd(node, 2);
  highlight._pendingRange = range;
  const secondId = highlight.addHighlight('blue', false);
  win.document.dispatchEvent(new win.CustomEvent('marks-changed'));

  finishSave();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(win.document.querySelectorAll('.bk-highlight').length, 2);
  finishSave();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(Array.from(highlight.highlights, h => h.id), [firstId, secondId]);
  assert.equal(win.document.querySelectorAll('.bk-highlight').length, 2);
  await highlight.restoreHighlights(true);
  assert.deepEqual(Array.from(highlight.highlights, h => h.id), [firstId, secondId]);
  win.close();
});

test('划线尚未写入时保存批注，最终保留批注内容', async () => {
  const { win, highlight, finishSave } = setup();
  selectText(win, highlight);
  const id = highlight.addHighlight('yellow', false);
  highlight.saveNote(id, '批注内容');

  finishSave();
  await new Promise(resolve => setImmediate(resolve));
  finishSave();
  await new Promise(resolve => setImmediate(resolve));
  await highlight.restoreHighlights(true);
  assert.equal(highlight.highlights[0].note, '批注内容');
  assert.equal(win.document.querySelector('.bk-highlight').dataset.note, 'true');
  win.close();
});

test('保存失败会提示并移除未持久化的划线', async () => {
  const { win, highlight, failSave, alerts } = setup();
  selectText(win, highlight);
  highlight.addHighlight('yellow', false);
  failSave();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(win.document.querySelector('.bk-highlight'), null);
  assert.equal(highlight.highlights.length, 0);
  assert.match(alerts[0], /保存失败/);
  win.close();
});

test('保存失败恢复已存在的划线，不影响原有数据', async () => {
  const { win, highlight, failSave, alerts, setStored } = setup();
  const existing = { id: 'existing', start: 0, end: 1, text: 'a', color: 'blue' };
  setStored('/book/1', [existing]);
  await highlight.restoreHighlights();
  const range = win.document.createRange();
  const node = win.document.querySelector('.content').lastChild;
  range.setStart(node, 0);
  range.setEnd(node, 3);
  highlight._pendingRange = range;
  highlight.addHighlight('yellow', false);

  failSave();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(win.document.querySelectorAll('.bk-highlight').length, 1);
  assert.equal(win.document.querySelector('.bk-highlight').dataset.highlightId, 'existing');
  assert.match(alerts[0], /保存失败/);
  win.close();
});

test('一次保存失败后，后续排队的保存仍能完成', async () => {
  const { win, highlight, failSave, finishSave, alerts } = setup();
  let now = 100;
  win.Date.now = () => ++now;
  selectText(win, highlight);
  highlight.addHighlight('yellow', false);
  const range = win.document.createRange();
  const node = win.document.querySelector('.content').lastChild;
  range.setStart(node, 0);
  range.setEnd(node, 2);
  highlight._pendingRange = range;
  highlight.addHighlight('blue', false);

  failSave();
  await new Promise(resolve => setImmediate(resolve));
  finishSave();
  await new Promise(resolve => setImmediate(resolve));
  await highlight.restoreHighlights(true);
  assert.equal(highlight.highlights.length, 2);
  assert.equal(win.document.querySelectorAll('.bk-highlight').length, 2);
  assert.match(alerts[0], /保存失败/);
  win.close();
});

test('切章后旧章节保存失败不清除当前章节标记', async () => {
  const { win, highlight, failSave, alerts } = setup();
  selectText(win, highlight);
  highlight.addHighlight('yellow', false);
  win.location.hash = '#/book/2';
  win.document.querySelector('.content').innerHTML = '<mark class="bk-highlight">新章</mark>';

  failSave();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(win.document.querySelector('.bk-highlight').textContent, '新章');
  assert.match(alerts[0], /保存失败/);
  win.close();
});

test('localStorage 降级写入失败也会提示并移除划线', async () => {
  const { win, highlight, alerts } = setup();
  delete win.localforage;
  await win.BKStorage.init();
  win.Storage.prototype.setItem = function () { throw new Error('storage full'); };
  selectText(win, highlight);
  highlight.addHighlight('yellow', false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(win.document.querySelector('.bk-highlight'), null);
  assert.match(alerts[0], /保存失败/);
  win.close();
});
