/**
 * shelf.js — 书架数据层（唯一事实源）
 *
 * 职责：localStorage 中书架记录（收藏 + 已读）的读写，以及跨视图状态同步事件的广播。
 *
 * 新数据模型（「在架/收藏」与「已读」解耦）：
 *  - 键命名：bk_shelf:<bookId>  →  JSON 记录
 *  - 记录形状：{ bookId, addedAt, finished?, completedAt?, note, rating, status, pinned?, pinnedTs?, favorite?, favoriteTs? }
 *      · finished（布尔，可选）：权威判定「已读」。true=读完；缺省/undefined=未读（在架或在读）。
 *      · completedAt：仅当 finished 时有效/显示（YYYY-MM-DD）；缺省/空表示未读完。
 *      · addedAt：入架日期（YYYY-MM-DD），用于排序兜底（旧记录无 addedAtTs 时）。
 *      · addedAtTs：入架时刻时间戳（ms），书架主排序键——最近加入的在最上面。
 *      · status：文档化字段，固定写 'collected'（旧记录 legacy 'read' 读取时忽略）。
 *      · favorite（布尔，可选）：用户收藏标记，独立于 finished。true=已收藏。
 *      · favoriteTs：收藏时间戳（ms），收藏排序用。
 *  - 入架（add）= 收藏，不写 finished/completedAt（与旧记录形状一致，天然未读）。
 *  - 标记已读（markRead / finish）= 置 finished:true + completedAt；幂等去重。
 *  - 收藏（setFavorite）= 置 favorite:true + favoriteTs，不影响 finished 状态。
 *  - 迁移零成本：旧记录无 finished → isRead 返回 false → 天然转「在读/收藏」，不重写键。
 *  - 每次写操作后广播全局自定义事件 'bk-shelf-changed'，detail = { bookId, action:'add'|'finish'|'remove'|'favorite'|'unfavorite' }。
 *  - 不碰 DOM：纯数据层，供书城卡片与书架页两个视图消费。
 *
 * 暴露：window.BKShelf
 */
(function (win) {
  'use strict';

  var PREFIX = 'bk_shelf:';
  var STATUS = 'collected';            // 在架(收藏)的文档化标识；旧记录 legacy 'read' 读取时忽略
  var PURGED_PREFIX = 'bk_purged:';    // 用户主动移出书架的标记，阻止书城点开自动入架

  // ── 工具：生成当天 YYYY-MM-DD（本地时区） ──────────────────────────────
  function _today() {
    var d = new Date();
    var y = d.getFullYear();
    var m = d.getMonth() + 1;
    var day = d.getDate();
    return y + '-' + (m < 10 ? '0' + m : m) + '-' + (day < 10 ? '0' + day : day);
  }

  function _key(bookId) { return PREFIX + bookId; }

  function _safeGet(key) {
    try { return win.localStorage.getItem(key); } catch (e) { return null; }
  }
  function _safeSet(key, val) {
    try { win.localStorage.setItem(key, val); } catch (e) {}
  }
  function _safeRemove(key) {
    try { win.localStorage.removeItem(key); } catch (e) {}
  }

  // ── purged 标记：阻止书城点开自动入架被移除的书 ─────────────────────
  // purgeBook 移出书城书时写入此标记；BKShelf.add 检查此标记跳过入架；
  // 用户重新主动下载（downloadBook / cacheBook）时清除标记，允许重新入架。
  function _isPurged(bookId) {
    return _safeGet(PURGED_PREFIX + bookId) === '1';
  }
  function _setPurged(bookId) {
    _safeSet(PURGED_PREFIX + bookId, '1');
  }
  function _clearPurged(bookId) {
    _safeRemove(PURGED_PREFIX + bookId);
  }

  // 进度和书架字段互不覆盖。取消置顶/收藏时排序时间会消失，修改时间必须保留。
  var SYNC_FIELDS = ['note', 'rating', 'finished', 'pinned', 'favorite'];
  function _touch(rec, field) {
    var key = field + 'UpdatedAt';
    rec[key] = Math.max(Date.now(), (rec[key] || 0) + 1);
  }

  function validateSynced(rec) {
    function check(ok) { if (!ok) throw new Error('书架记录格式错误'); }
    check(rec && typeof rec === 'object' && !Array.isArray(rec));
    check(rec.note == null || typeof rec.note === 'string');
    check(rec.rating == null || (typeof rec.rating === 'number' && rec.rating >= 1 && rec.rating <= 5));
    ['addedAt', 'completedAt'].forEach(function (k) { check(rec[k] == null || typeof rec[k] === 'string'); });
    ['finished', 'pinned', 'favorite'].forEach(function (k) { check(rec[k] == null || typeof rec[k] === 'boolean'); });
    var times = SYNC_FIELDS.map(function (k) { return k + 'UpdatedAt'; });
    times.concat(['addedAtTs', 'pinnedTs', 'favoriteTs']).forEach(function (k) {
      check(rec[k] == null || (Number.isSafeInteger(rec[k]) && rec[k] >= 0 && rec[k] <= 8640000000000000));
    });
  }

  function mergeSynced(bookId, incoming) {
    validateSynced(incoming);
    var storage = win.localStorage;
    if (storage.getItem(PURGED_PREFIX + bookId) === '1') return;
    var raw = storage.getItem(_key(bookId));
    var rec = raw === null ? {
      bookId: bookId, addedAt: incoming.addedAt || _today(), addedAtTs: incoming.addedAtTs || Date.now(),
      note: null, rating: null, status: STATUS
    } : JSON.parse(raw);
    validateSynced(rec);
    SYNC_FIELDS.forEach(function (field) {
      var clock = field + 'UpdatedAt';
      var previous = rec[clock] || 0, next = incoming[clock] || 0;
      var value = incoming[field];
      var extra = field === 'finished' ? 'completedAt' : field + 'Ts';
      if (!next) {
        // 旧版记录没有可靠的编辑时间，只补缺，不把缺省当作用户撤销。
        if (previous || rec[field] || !value) return;
      } else {
        if (next < previous) return;
        if (next === previous) {
          // 同毫秒的并发编辑按固定顺序收敛，明确清除优先。
          if (!rec[field] || (value && JSON.stringify([value, incoming[extra]]) <= JSON.stringify([rec[field], rec[extra]]))) return;
        }
        rec[clock] = next;
      }
      if (field === 'note' || field === 'rating') rec[field] = value || null;
      else if (field === 'finished') {
        rec.finished = !!value;
        rec.completedAt = value ? (incoming.completedAt || incoming.addedAt || rec.addedAt) : null;
      } else if (value) {
        rec[field] = true;
        rec[extra] = incoming[extra] || next || rec.addedAtTs;
      } else {
        delete rec[field];
        delete rec[extra];
      }
    });
    var text = JSON.stringify(rec);
    if (text === raw) return;
    // 必须透传写入异常；不能在落盘失败后推进 WebDAV 检查点。
    storage.setItem(_key(bookId), text);
    emitChanged(bookId, 'sync');
  }

  // ── 公共 API ───────────────────────────────────────────────────────────

  /**
   * 读取单条书架记录。
   * @param {string} bookId
   * @returns {Object|null} { bookId, addedAt, finished?, completedAt?, note, rating, status }
   */
  function get(bookId) {
    var raw = _safeGet(_key(bookId));
    if (!raw) return null;
    try {
      var rec = JSON.parse(raw);
      if (rec && rec.bookId) return rec;
      return null;
    } catch (e) { return null; }
  }

  /**
   * 加入书架 = 收藏（不标记已读）。
   * 写入 { bookId, addedAt, note, rating, status:'collected' }，不含 finished/completedAt。
   * @param {string} bookId
   * @param {Object} [opts] { addedAt?, addedAtTs?, note?, rating? }
   */
  function add(bookId, opts) {
    opts = opts || {};
    // 幂等：已在架且未移除则不重写、不广播，避免导入操作把移出的书加回。
    // markRead/setFavorite 等仍可正常更新同一条记录。
    var existing = get(bookId);
    if (existing && existing.status === STATUS) return;
    // ★ 修复：用户 purgeBook 主动移出的书城书，书城点开时不再自动入架。
    // zl-data 缓存仍保留作离线兜底，但书不会再出现在书架列表中。
    // 用户重新主动下载（downloadBook）时清除 purged 标记，方可重新入架。
    if (_isPurged(bookId)) return;
    var rec = {
      bookId: bookId,
      addedAt: opts.addedAt || _today(),
      addedAtTs: (typeof opts.addedAtTs === 'number') ? opts.addedAtTs : Date.now(),
      note: (opts.note !== undefined ? opts.note : null),
      rating: (opts.rating !== undefined ? opts.rating : null),
      status: STATUS
      // 注意：add 仅入架（收藏），不写 finished / completedAt —— 收藏 ≠ 已读
    };
    if (rec.note) _touch(rec, 'note');
    if (rec.rating) _touch(rec, 'rating');
    _safeSet(_key(bookId), JSON.stringify(rec));
    emitChanged(bookId, 'add');
  }

  /**
   * 标记已读（读完）。
   * 置 finished:true + completedAt；若记录不存在则先创建（收藏 + 已读）。
   * 幂等去重：已 finished 直接返回（不重写、不广播）。
   * @param {string} bookId
   * @param {Object} [opts] { completedAt?, addedAt?, note?, rating? }
   */
  function markRead(bookId, opts) {
    opts = opts || {};
    var rec = get(bookId);

    // 幂等：已 finished 直接返回（不重写、不广播），避免重复事件与抖动
    if (rec && rec.finished === true) return;

    // ★ 修复「移出书架后复活」（2026-12-17）：书架渲染期的完成度同步
    //   （_renderShelfList → _syncAllBookCompletion → _checkBookCompletion）
    //   会在 purgeBook 删除记录后的同一次重渲染里调用 markRead；
    //   若书已被用户移出书架（purged），「记录不存在则创建（收藏+已读）」
    //   分支会把书原样写回书架——移除形同失效（用户报告：移除不了）。
    //   与 add() 的 purged 门禁对齐：purged 期间不自动入架（含隐式入架）。
    //   clearPurgedFlag（重新下载/缓存）后恢复正常。
    if (!rec && _isPurged(bookId)) return;

    var now = _today();
    if (rec) {
      rec.finished = true;
      rec.completedAt = opts.completedAt || rec.completedAt || now;
      if (opts.note !== undefined) rec.note = opts.note;
      if (opts.rating !== undefined) rec.rating = opts.rating;
      if (!rec.status) rec.status = STATUS;
      if (!rec.addedAt) rec.addedAt = opts.addedAt || now;
      if (!rec.addedAtTs) rec.addedAtTs = opts.addedAtTs || Date.now();
    } else {
      // 记录不存在则创建（收藏 + 已读）
      rec = {
        bookId: bookId,
        addedAt: opts.addedAt || now,
        addedAtTs: (typeof opts.addedAtTs === 'number') ? opts.addedAtTs : Date.now(),
        finished: true,
        completedAt: opts.completedAt || now,
        note: (opts.note !== undefined ? opts.note : null),
        rating: (opts.rating !== undefined ? opts.rating : null),
        status: STATUS
      };
    }

    _touch(rec, 'finished');
    if (opts.note !== undefined) _touch(rec, 'note');
    if (opts.rating !== undefined) _touch(rec, 'rating');
    _safeSet(_key(bookId), JSON.stringify(rec));
    emitChanged(bookId, 'finish');
  }

  /**
   * 独立更新书架记录的笔记字段（不影响 finished/completedAt 等）。
   * 若记录不存在则忽略（不入架、不广播）。
   * @param {string} bookId
   * @param {string|null} note  新笔记内容；null 或空串视为清除笔记
   */
  function updateNote(bookId, note) {
    var rec = get(bookId);
    if (!rec) return;
    rec.note = (note && note.trim()) ? note.trim() : null;
    _touch(rec, 'note');
    _safeSet(_key(bookId), JSON.stringify(rec));
    emitChanged(bookId, 'note-update');
  }

  /**
   * 独立删除书架记录的笔记字段（保留其余字段不变）。
   * @param {string} bookId
   */
  function removeNote(bookId) {
    updateNote(bookId, null);
  }

  /**
   * 独立更新书架记录的评分字段（不影响 finished/note 等）。
   * 若记录不存在则忽略。
   * @param {string} bookId
   * @param {number|null} rating  1-5 评分；null 清除评分
   */
  function updateRating(bookId, rating) {
    var rec = get(bookId);
    if (!rec) return;
    rec.rating = (typeof rating === 'number' && rating >= 1 && rating <= 5) ? rating : null;
    _touch(rec, 'rating');
    _safeSet(_key(bookId), JSON.stringify(rec));
    emitChanged(bookId, 'rating-update');
  }

  /**
   * 移除书架记录（连同 finished/note/rating 一并清除）。
   * 仅清 localStorage 书架记录，不清理 IndexedDB / Cache Storage 数据。
   * 如需「移出书架即彻底清理」，请使用 purgeBook()。
   * @param {string} bookId
   */
  function remove(bookId) {
    _safeRemove(_key(bookId));
    emitChanged(bookId, 'remove');
  }

  /**
   * 「移出书架」：按 bookId 类型差异化清理本地数据。
   *
   * 路由策略：
   *  ① 导入书（bookId 以 'imported-' 开头）：彻底清理。
   *     - localStorage：bk_shelf:<id> / bk_lastread_ts:<id> / bk_progress:<id> / bk_scroll:<id>…；
   *       若 bk_last_read 指向该书，也一并清除。
   *     - IndexedDB：ImportManager.removeImportedBook —— 清 imported-data / imported-pdf-data / zl-data / 索引。
   *     不可恢复。
   *
   *  ② 书城下载书（非 imported- 前缀）：仅移出书架记录，保留本地数据作为离线兜底。
   *     - 仅清 bk_shelf:<id>（由 remove 完成）。
   *     - 保留 zl-data / Cache Storage / 阅读进度 / 滚动位置，下次重新加入书架可无缝续读。
   *
   * 同步立即移出书架并广播 'remove' 事件，触发书架列表就地重渲染；
   * 导入书的 IndexedDB 与剩余 localStorage 在后台异步清理，完成后再次广播 'purge-done'，
   * 供需要更新占用统计的视图消费。书城书无异步清理，仅广播 'purge-done' 以保持事件契约一致。
   *
   * @param {string} bookId
   * @returns {Promise<void>}
   */
   function purgeBook(bookId) {
     if (!bookId) return Promise.resolve();
     // 0) ★ 同步前置 purged 标记（在 remove() 之前）：
     //    remove 会同步广播 'bk-shelf-changed' 触发书架就地重渲染，重渲染里的
     //    完成度同步（markRead）与书城点开（add）都可能立即执行；若标记晚于
     //    remove 写入（旧逻辑在异步 isImportedBook 校验后才写），这一窗口内
     //    记录会被重新创建——「移除后复活」。先置标记再删记录，窗口即关闭。
     //    （书城书/导入书两个分支本就都会写此标记，前置仅是时机变更，无语义差异。）
     _setPurged(bookId);
     // 1) 同步移出书架（触发立即重渲染，避免用户感知卡顿）
     try { remove(bookId); } catch (e) {}


    // ★ 分流说明：
    //   - 书城在线书（无 imported- 前缀且不在 imported_ids 中，含 ZIP 导入的书城书）：
    //     走「仅移出书架」分支，保留 zl-data 缓存作离线兜底，设 purged 标记阻止
    //     书城点开 BKShelf.add 自动入架导致复活。用户重新下载时清除标记方可重新入架。
    //   - 导入书（imported- 前缀或在 imported_ids 中）：走「彻底清理」分支，
    //     清理 imported-data 记录 + zl-data 缓存 + PDF 二进制 + 索引，同时设 purged 标记。
    //
    //   ★★ 修复 isImportedBook 异步 Bug（2026-08-26）：
    //   isImportedBook 返回 Promise<boolean>，旧代码用 !!Promise（恒为 true），
    //   导致所有书都走「彻底清理」分支——书城在线书被误删 zl-data 缓存。
    //   现改为正确 await Promise，仅对真正在 imported_ids 中的书彻底清理。
    //
    //   注意：ZIP 导入的书城书（_importCityBook）不写 imported_ids，因此 purgeBook
    //   时会走「书城书分支」（保留 zl-data + purged 标记），符合"只加到书城缓存"的设计原则。
    var isImported = bookId.indexOf('imported-') === 0;

    // 异步检查 imported_ids（返回 Promise<boolean>）
    var checkImported = Promise.resolve(false);
    try {
      if (win.ImportManager && win.ImportManager.isImportedBook) {
        checkImported = Promise.resolve(win.ImportManager.isImportedBook(bookId)).then(function (r) {
          return !!r;
        }).catch(function () { return false; });
      }
    } catch (e) {}

    return checkImported.then(function (inImportedIds) {
      // 2) 书城在线书（无 imported- 前缀且不在导入库中）：仅移出书架，保留本地数据作为离线兜底。
      //   ★ purged 标记已在 purgeBook 开头同步写入（见上），此处不重复设置。
      //   用户重新主动下载时清除标记，方可重新入架。
      if (!isImported && !inImportedIds) {
        // 仍广播 purge-done 以保持事件契约一致（占用统计无需更新，因数据未清）
        try {
          win.dispatchEvent(new win.CustomEvent('bk-shelf-changed', {
            detail: { bookId: bookId, action: 'purge-done' }
          }));
        } catch (e) {}
        return;
      }

      // 3) 导入书 / 导入的书城书：彻底清理 localStorage 与 IndexedDB
      _purgeLocalStorageFor(bookId);
      // ★ purged 标记已在 purgeBook 开头同步写入：即使 zl-data 被清，也阻止
      //   书城点开 BKShelf.add / 完成度同步 markRead 自动入架。
      //   用户重新主动下载（downloadBook/cacheBook）时清除标记，方可重新入架。

      var p;
      try {
        if (win.ImportManager && win.ImportManager.removeImportedBook) {
          p = Promise.resolve(win.ImportManager.removeImportedBook(bookId));
        } else {
          p = Promise.resolve();
        }
      } catch (e) {
        console.warn('[BKShelf] purgeBook 异步清理失败:', e);
        p = Promise.resolve();
      }

      return p.then(function () {
        try {
          win.dispatchEvent(new win.CustomEvent('bk-shelf-changed', {
            detail: { bookId: bookId, action: 'purge-done' }
          }));
        } catch (e) {}
      }).catch(function () {});
    });
  }

  /**
   * 清理 localStorage 中与一本书关联的所有残留键：
   *   bk_lastread_ts:<id> / bk_progress:<id> / bk_scroll:<id> / bk_scroll:<id>/<chNum>… /
   *   若 bk_last_read 指向该书也清除。
   * 单条失败不影响其他键。
   * @param {string} bookId
   */
  function _purgeLocalStorageFor(bookId) {
    if (!bookId) return;
    var ls = win.localStorage;
    if (!ls) return;
    var prefixes = [
      'bk_lastread_ts:' + bookId,
      'bk_progress:' + bookId,
      'bk_scroll:' + bookId
    ];
    // 精确匹配的键直接删
    for (var i = 0; i < prefixes.length; i++) {
      try { ls.removeItem(prefixes[i]); } catch (e) {}
    }
    // bk_scroll:<bookId>/<chNum> 形式的键需要遍历删除
    var scrollPrefix = 'bk_scroll:' + bookId + '/';
    try {
      var keysToRemove = [];
      for (var j = ls.length - 1; j >= 0; j--) {
        var k = ls.key(j);
        if (k && k.indexOf(scrollPrefix) === 0) keysToRemove.push(k);
      }
      for (var m = 0; m < keysToRemove.length; m++) {
        try { ls.removeItem(keysToRemove[m]); } catch (e) {}
      }
    } catch (e) {}
    // bk_last_read：若指向该书则清除
    try {
      if (ls.getItem('bk_last_read') === bookId) ls.removeItem('bk_last_read');
    } catch (e) {}
  }

  /**
   * 取消已读（撤销「读完」）：置 finished:false + 清空 completedAt；保留 addedAt/note/rating/status。
   * 幂等：记录不存在或本就未读完（finished!==true）则直接返回（不重写、不广播）。
   * @param {string} bookId
   * @param {Object} [opts] { addedAt? }
   */
  function unmarkRead(bookId, opts) {
    opts = opts || {};
    var rec = get(bookId);
    if (!rec || rec.finished !== true) return; // 无记录或本就未读：无操作、不广播
    rec.finished = false;
    rec.completedAt = null;
    _touch(rec, 'finished');
    if (opts.addedAt && !rec.addedAt) rec.addedAt = opts.addedAt;
    if (opts.addedAtTs && !rec.addedAtTs) rec.addedAtTs = opts.addedAtTs;
    _safeSet(_key(bookId), JSON.stringify(rec));
    emitChanged(bookId, 'unread');
  }

  /**
   * 扫描所有 bk_shelf: 前缀键，返回记录数组。
   * 排序键 = max(入架时间 addedAtTs, 最近阅读时间 bk_lastread_ts) 倒序——最近加入或最近阅读的在最上面。
   * @returns {Array<Object>}
   */
  function all() {
    var records = [];
    var ls = win.localStorage;
    var keys = [];
    try {
      for (var i = 0; i < ls.length; i++) {
        var k = ls.key(i);
        if (k && k.indexOf(PREFIX) === 0) keys.push(k);
      }
    } catch (e) { return records; }

    for (var j = 0; j < keys.length; j++) {
      var rec = get(keys[j].substring(PREFIX.length));
      if (rec) records.push(rec);
    }

    records.sort(function (a, b) {
      // 1) 置顶优先：pinned 书永远排在最前
      var pa = (a.pinned === true) ? 1 : 0;
      var pb = (b.pinned === true) ? 1 : 0;
      if (pa !== pb) return pb - pa;
      // 同为置顶：按 pinnedTs 倒序（先置顶的在前）
      if (pa && pb) {
        var pta = a.pinnedTs || 0, ptb = b.pinnedTs || 0;
        if (pta !== ptb) return ptb - pta;
      }
      // 2) 其余：最近加入 / 最近阅读 中更近者（ms 时间戳），倒序——最新的在最上面。
      var ta = (typeof a.addedAtTs === 'number') ? a.addedAtTs : 0;
      var tb = (typeof b.addedAtTs === 'number') ? b.addedAtTs : 0;
      var ka = Math.max(ta, _lastReadTs(a.bookId));
      var kb = Math.max(tb, _lastReadTs(b.bookId));
      if (ka !== kb) return kb - ka;
      // 兜底：同键（多为旧记录无时间戳），按 addedAt 日期字符串倒序。
      var sa = a.addedAt || '';
      var sb = b.addedAt || '';
      return sb.localeCompare(sa);
    });
    return records;
  }

  // 读取某本书的「最近阅读」时间戳（ms）；无记录返回 0。
  // 存储键 bk_lastread_ts:<bookId> 由阅读页写入（saveReadingProgress / 打开章节时）。
  function _lastReadTs(bookId) {
    try {
      var v = parseInt(win.localStorage.getItem('bk_lastread_ts:' + bookId) || '0', 10);
      return isNaN(v) ? 0 : v;
    } catch (e) { return 0; }
  }

  /**
   * 判定书籍是否已读（读完）。
   * 新语义：仅当记录存在且 finished === true。旧记录（无 finished）天然返回 false。
   * @param {string} bookId
   * @returns {boolean}
   */
  function isRead(bookId) {
    var rec = get(bookId);
    return !!(rec && rec.finished === true);
  }

  /**
   * 判定书籍是否在架（收藏）。
   * 键存在即 true（在架/收藏），替代旧「键存在 = 已读」语义。
   * @param {string} bookId
   * @returns {boolean}
   */
  function isCollected(bookId) {
    return _safeGet(_key(bookId)) !== null;
  }

  /**
   * 置顶 / 取消置顶书籍。
   * 置顶写 pinned:true + pinnedTs；取消置顶删除该字段。
   * 列表主排序优先置顶（见 all()）。
   * @param {string} bookId
   * @param {boolean} pinned
   * @param {number} [pinnedTs] 同步时沿用原置顶时间
   */
  function setPinned(bookId, pinned, pinnedTs) {
    if (!bookId) return;
    var rec = get(bookId);
    if (!rec) {
      // ★ purged 门禁：已移出书架的书不因置顶隐式入架（复活防护，与 add/markRead 对齐）
      if (_isPurged(bookId)) return;
      // 书不在架的极端情况：先入架再置顶
      rec = { bookId: bookId, addedAt: _today(), addedAtTs: Date.now(), note: null, rating: null, status: STATUS };
    }
    if (pinned) {
      rec.pinned = true;
      rec.pinnedTs = typeof pinnedTs === 'number' ? pinnedTs : Date.now();
    } else {
      delete rec.pinned;
      delete rec.pinnedTs;
    }
    _touch(rec, 'pinned');
    if (!rec.status) rec.status = STATUS;
    _safeSet(_key(bookId), JSON.stringify(rec));
    emitChanged(bookId, pinned ? 'pin' : 'unpin');
  }

  /**
   * 判定书籍是否置顶。
   * @param {string} bookId
   * @returns {boolean}
   */
  function isPinned(bookId) {
    var rec = get(bookId);
    return !!(rec && rec.pinned === true);
  }

  /**
   * 收藏 / 取消收藏书籍（独立于 finished 已读状态）。
   * 收藏写 favorite:true + favoriteTs；取消收藏删除该字段。
   * @param {string} bookId
   * @param {boolean} favorite
   * @param {number} [favoriteTs] 同步时沿用原收藏时间
   */
  function setFavorite(bookId, favorite, favoriteTs) {
    if (!bookId) return;
    var rec = get(bookId);
    if (!rec) {
      // ★ purged 门禁：已移出书架的书不因收藏隐式入架（复活防护，与 add/markRead 对齐）
      if (_isPurged(bookId)) return;
      // 书不在架的极端情况：先入架再收藏
      rec = { bookId: bookId, addedAt: _today(), addedAtTs: Date.now(), note: null, rating: null, status: STATUS };
    }
    if (favorite) {
      rec.favorite = true;
      rec.favoriteTs = typeof favoriteTs === 'number' ? favoriteTs : Date.now();
    } else {
      delete rec.favorite;
      delete rec.favoriteTs;
    }
    _touch(rec, 'favorite');
    if (!rec.status) rec.status = STATUS;
    _safeSet(_key(bookId), JSON.stringify(rec));
    emitChanged(bookId, favorite ? 'favorite' : 'unfavorite');
  }

  /**
   * 判定书籍是否已收藏（favorite 标记，独立于 finished 已读）。
   * @param {string} bookId
   * @returns {boolean}
   */
  function isFavorite(bookId) {
    var rec = get(bookId);
    return !!(rec && rec.favorite === true);
  }

  /**
   * 阅读统计。
   * @returns {{total:number, finished:number, thisMonth:number}}
   *   total      = 在架（收藏）总数
   *   finished   = 已读（读完）数
   *   thisMonth  = 本月读完数（finished 且 completedAt 落在本月）
   */
  function stats() {
    var records = all();
    var total = records.length;
    var finished = 0;
    var thisMonth = 0;
    var now = new Date();
    var ym = now.getFullYear() + '-' + (now.getMonth() + 1 < 10 ? '0' + (now.getMonth() + 1) : (now.getMonth() + 1));
    for (var i = 0; i < records.length; i++) {
      var rec = records[i];
      if (rec.finished === true) {
        finished++;
        var ca = rec.completedAt || '';
        if (ca.substring(0, 7) === ym) thisMonth++;
      }
    }
    return { total: total, finished: finished, thisMonth: thisMonth };
  }

  /**
   * 广播书架状态变更事件（全局自定义事件）。
   * @param {string} bookId
   * @param {'add'|'finish'|'remove'|'unread'|'pin'|'unpin'|'favorite'|'unfavorite'|'note-update'|'rating-update'} action
   */
  function emitChanged(bookId, action) {
    try {
      win.dispatchEvent(new win.CustomEvent('bk-shelf-changed', {
        detail: { bookId: bookId, action: action }
      }));
    } catch (e) {}
  }

  win.BKShelf = {
    get: get,
    add: add,
    validateSynced: validateSynced,
    mergeSynced: mergeSynced,
    remove: remove,
    purgeBook: purgeBook,     // 移出书架 + 彻底清理本地数据（IndexedDB / localStorage 残留）
    clearPurgedFlag: _clearPurged, // 清除 purged 标记（downloadBook / cacheBook 调用）
    markRead: markRead,
    unmarkRead: unmarkRead,    // 撤销「读完」：finished→false，移回在读
    finish: markRead,        // 别名：语义等价（标记已读）
    updateNote: updateNote,   // 独立更新笔记
    removeNote: removeNote,   // 独立删除笔记
    updateRating: updateRating, // 独立更新评分
    isRead: isRead,
    isCollected: isCollected,
    setPinned: setPinned,
    isPinned: isPinned,
    setFavorite: setFavorite,
    isFavorite: isFavorite,
    all: all,
    stats: stats,
    emitChanged: emitChanged
  };

})(window);
