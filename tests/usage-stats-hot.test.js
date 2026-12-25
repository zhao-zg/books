'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const CODE = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'static', 'js', 'usage-stats-core.js'),
  'utf8'
);

function makeStorage() {
  const map = new Map();
  return {
    getItem(key) { return map.has(key) ? map.get(key) : null; },
    setItem(key, value) { map.set(key, String(value)); },
    removeItem(key) { map.delete(key); },
  };
}

function createHarness() {
  let now = Date.UTC(2026, 11, 25, 2, 0, 0); // 2026-12-25 10:00 +08
  let seq = 1;
  const timers = new Map();
  const storage = makeStorage();
  const reports = [];
  const win = {
    setTimeout(fn, delay) {
      const id = seq++;
      timers.set(id, { fn, at: now + (delay || 0) });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    setInterval() { return 999999; },
    clearInterval() {},
    addEventListener() {},
    removeEventListener() {},
    navigator: { language: 'zh-CN', userAgent: 'test' },
    document: {
      addEventListener() {},
      removeEventListener() {},
      visibilityState: 'visible',
      documentElement: {},
    },
    location: { protocol: 'https:', hostname: 'example.com', href: 'https://example.com/app/' },
    screen: { width: 390, height: 844 },
    localStorage: storage,
    fetch(url, opts) {
      if (String(url).includes('/v1/report')) {
        reports.push(JSON.parse(opts.body));
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve('ok'),
          json: () => Promise.resolve({}),
        });
      }
      return Promise.resolve({
        ok: false,
        status: 404,
        text: () => Promise.resolve(''),
        json: () => Promise.resolve(null),
      });
    },
    console,
    Intl,
  };
  const sandbox = {
    window: win,
    console,
    Date,
    Promise,
    JSON,
    Math,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Error,
    RegExp,
    Uint8Array,
    Uint32Array,
    Intl,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout: win.setTimeout,
    clearTimeout: win.clearTimeout,
    setInterval: win.setInterval,
    clearInterval: win.clearInterval,
  };
  vm.createContext(sandbox);
  vm.runInContext(CODE, sandbox);

  function advance(ms) {
    const target = now + ms;
    for (;;) {
      let nextId = null;
      let nextAt = Infinity;
      for (const [id, timer] of timers) {
        if (timer.at <= target && timer.at < nextAt) {
          nextAt = timer.at;
          nextId = id;
        }
      }
      if (nextId === null) break;
      const timer = timers.get(nextId);
      timers.delete(nextId);
      now = timer.at;
      timer.fn();
    }
    now = target;
  }

  function makeUsage() {
    return win.CXUsage.createUsage({
      window: win,
      document: win.document,
      navigator: win.navigator,
      location: win.location,
      screen: win.screen,
      storage,
      fetch: win.fetch,
      now: () => now,
      setTimeout: win.setTimeout,
      clearTimeout: win.clearTimeout,
      setInterval: win.setInterval,
      clearInterval: win.clearInterval,
      crypto: { randomUUID: () => '11111111-2222-4333-8444-555555555555' },
      console,
      Intl,
    });
  }

  return { win, storage, reports, advance, makeUsage };
}

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const START_OPTIONS = {
  app: 'sg',
  root: 'https://example.com/',
  version: '1.0.0',
  servers: {
    cloudflare: [],
    usage_stats: {
      enabled: true,
      endpoint: 'https://usage.test/v1/report',
      interval_days: 1,
      timezone_offset: 8,
    },
  },
};

test('reportHotStats 以 type=hot 单独上报并规范化字段', async () => {
  const h = createHarness();
  const usage = h.makeUsage();
  await usage.start(START_OPTIONS);

  const dayTs = Date.UTC(2026, 11, 24, 16, 0, 0); // 2026-12-25 00:00 +08
  usage.reportHotStats({
    day_ts: dayTs,
    content_checks: 3,
    content_updates: 1,
    content_failures: -5,
    shell_checks: 2,
    shell_installs: 1,
    shell_failures: 'x',
    shell_rollbacks: 0,
    shell_version: 'shell-current',
    content_version: 'content-current',
    storage_bytes: 12.9,
    shell_pending: true,
  });

  h.advance(3000);
  await flush();

  const hotReports = h.reports.filter((r) => r.type === 'hot');
  assert.equal(hotReports.length, 1);
  const hot = hotReports[0].hot;
  assert.equal(hot.day_ts, dayTs);
  assert.equal(hot.content_checks, 3);
  assert.equal(hot.content_updates, 1);
  assert.equal(hot.content_failures, 0);
  assert.equal(hot.shell_checks, 2);
  assert.equal(hot.shell_installs, 1);
  assert.equal(hot.shell_failures, 0);
  assert.equal(hot.shell_version, 'shell-current');
  assert.equal(hot.content_version, 'content-current');
  assert.equal(hot.storage_bytes, 12);
  assert.equal(hot.shell_pending, 1);
  assert.equal(hotReports[0].app, 'sg');
  assert.equal(hotReports[0].install_id, '11111111-2222-4333-8444-555555555555');
  assert.equal(hotReports[0].id_source, 'uuid');
  assert.ok(!('usage' in hotReports[0]));
});

test('Hot 上报最小间隔 60 秒，期间新快照排队补发', async () => {
  const h = createHarness();
  const usage = h.makeUsage();
  await usage.start(START_OPTIONS);
  const dayTs = Date.UTC(2026, 11, 24, 16, 0, 0);

  usage.reportHotStats({ day_ts: dayTs, content_checks: 1 });
  h.advance(3000);
  await flush();
  assert.equal(h.reports.filter((r) => r.type === 'hot').length, 1);

  usage.reportHotStats({ day_ts: dayTs, content_checks: 2 });
  h.advance(3000);
  await flush();
  // 距上次成功不足 60s：不立即发送
  assert.equal(h.reports.filter((r) => r.type === 'hot').length, 1);

  h.advance(60000);
  await flush();
  const hotReports = h.reports.filter((r) => r.type === 'hot');
  assert.equal(hotReports.length, 2);
  assert.equal(hotReports[1].hot.content_checks, 2);
});

test('未 start 时通过 CX_HOT_STATS_REPORT 上报会排队并在 start 后补报', async () => {
  const h = createHarness();
  assert.equal(typeof h.win.CX_HOT_STATS_REPORT, 'function');
  h.win.CX_HOT_STATS_REPORT({ day_ts: Date.UTC(2026, 11, 24, 16, 0, 0), shell_checks: 4 });
  await h.win.CXUsage.start(START_OPTIONS);
  h.advance(3000);
  await flush();
  const hotReports = h.reports.filter((r) => r.type === 'hot');
  assert.equal(hotReports.length, 1);
  assert.equal(hotReports[0].hot.shell_checks, 4);
});
