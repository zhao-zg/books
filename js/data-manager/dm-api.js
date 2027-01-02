  // ── 资源检查与管理 ────────────────────────────────────────────────────

  /**
   * 检查资源下载统计
   * 返回 { total, downloaded, missing }
   * （estimatedTotalSize / estimatedMissingSize 已移除：唯一调用方仅使用 downloaded/total）
   */
  function checkResources() {
    var indexPromise = _cachedIndex ? Promise.resolve(_cachedIndex) : loadIndex();
    return indexPromise.then(function (indexData) {
      var books = indexData.books || [];
      var total = books.length;

      return getDownloadedIdsList().then(function (downloadedIds) {
        var downloadedCount = 0;

        for (var i = 0; i < books.length; i++) {
          if (downloadedIds.indexOf(books[i].id) !== -1) {
            downloadedCount++;
          }
        }

        return {
          total: total,
          downloaded: downloadedCount,
          missing: total - downloadedCount
        };
      });
    });
  }

  /**
   * 清除所有已下载书籍数据，保留索引和清单
   * 返回 { cleared: 删除的数量 }
   */
  function clearAllBooks() {
    if (!store) {
      return Promise.resolve({ cleared: 0 });
    }
    return store.keys().then(function (keys) {
      var bookKeys = [];
      var ciKeys = [];
      var metaKeys = [];
      for (var i = 0; i < keys.length; i++) {
        if (keys[i].indexOf(KEY_BOOK_PREFIX) === 0) {
          bookKeys.push(keys[i]);
        } else if (keys[i].indexOf(KEY_CONTENT_INDEX_PREFIX) === 0 || keys[i] === KEY_CONTENT_INDEX_IDS) {
          ciKeys.push(keys[i]);
        } else if (keys[i].indexOf('zl_meta:') === 0) {
          metaKeys.push(keys[i]);
        }
      }
      var allKeys = bookKeys.concat(ciKeys, metaKeys);
      var removePromises = allKeys.map(function (key) {
        return storeRemove(key);
      });
      return Promise.all(removePromises).then(function () {
        _contentIndexMap = null;
        _contentIndexIdsCache = null;
        _contentIndexIdsWriting = Promise.resolve();
        return saveDownloadedIdsList([]).then(function () {
          // 失效占用缓存（全部书籍数据已清空）
          _invalidateBookSizeCache();
          // ★ 修复：清空数据时清除所有 purged 标记，避免残留导致后续导入/下载无法入架
          try {
            var ls = win.localStorage;
            var purgeKeys = [];
            for (var j = ls.length - 1; j >= 0; j--) {
              var k = ls.key(j);
              if (k && k.indexOf('bk_purged:') === 0) purgeKeys.push(k);
            }
            for (var m = 0; m < purgeKeys.length; m++) ls.removeItem(purgeKeys[m]);
          } catch (e) {}
          console.log('[DataManager] 已清除全部书籍缓存: ' + bookKeys.length + ' 本, 内容索引: ' + ciKeys.length + ' 条');
          return { cleared: bookKeys.length };
        });
      });
    });
  }

  /**
   * 刷新「数据层缓存」：清掉索引/清单与书城书籍正文缓存，保留用户数据。
   *
   * 场景：应用「重新缓存 / 更新」只重建 Cache Storage 里的数据桶（bk-data-*），
   * localforage 里的旧索引（zl_index / zl_manifest）与旧正文（zl_book:* / zl_ci:*）
   * 不会跟着变，表现为「缓存已是最新，书城条目和正文却还是旧的」。
   * 这里把这些数据清掉，下次启动按新索引重新拉取、打开书时按最新数据重新下载。
   *
   * 保留：划线笔记、阅读进度、设置、书架记录、导入书 / WebDAV 书（id 以 imported- 开头）。
   * 清除：zl_index / zl_manifest、书城书的 zl_book:* 与 zl_ci:*，
   *       以及它们在 zl_downloaded_ids / zl_ci_ids 中的登记（避免"显示已缓存但正文已被清掉"、
   *       或保留下来的导入书内容索引变成孤儿导致全文搜索丢失导入书）。
   *
   * @returns {Promise<{books:number, index:boolean}>} books = 被清掉正文的书数
   */
  function purgeDataCache() {
    if (!store) return Promise.resolve({ books: 0, index: false });
    return store.keys().then(function (keys) {
      var removeKeys = [];
      var keptCiIds = [];
      var purgedBooks = 0;
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        if (k === KEY_INDEX || k === KEY_MANIFEST) {
          removeKeys.push(k);
          continue;
        }
        if (k.indexOf('zl_meta:') === 0) {
          // 更新元数据与正文一一对应：书城书的元数据一并删除，
          // 导入书（imported-）的元数据保留。
          if (k.slice('zl_meta:'.length).indexOf('imported-') !== 0) {
            removeKeys.push(k);
          }
          continue;
        }
        if (k.indexOf(KEY_BOOK_PREFIX) === 0) {
          // 导入书（imported- 前缀）是用户自有数据，不动；
          // 其余视为书城书，正文按最新数据重新拉取。
          if (k.slice(KEY_BOOK_PREFIX.length).indexOf('imported-') !== 0) {
            removeKeys.push(k);
            purgedBooks++;
          }
          continue;
        }
        if (k.indexOf(KEY_CONTENT_INDEX_PREFIX) === 0) {
          var ciId = k.slice(KEY_CONTENT_INDEX_PREFIX.length);
          if (ciId.indexOf('imported-') !== 0) {
            removeKeys.push(k);
          } else {
            keptCiIds.push(ciId);
          }
        }
      }
      return Promise.all(removeKeys.map(function (key) { return storeRemove(key); })).then(function () {
        // 保留的导入书内容索引要重新登记，否则 zl_ci_ids 丢失 → 全文搜索读不到导入书
        return storeSet(KEY_CONTENT_INDEX_IDS, keptCiIds).then(function () {
          return storeGet(KEY_DOWNLOADED).then(function (list) {
            var ids = Array.isArray(list) ? list : [];
            var kept = ids.filter(function (id) { return String(id).indexOf('imported-') === 0; });
            // 内存态同步重置，避免同一次会话里继续用旧索引/旧已下载列表
            _cachedIndex = null;
            _cachedManifest = null;
            _contentIndexMap = null;
            _contentIndexIdsCache = new Set(keptCiIds);
            _contentIndexIdsWriting = Promise.resolve();
            _bookBytesCache = null;
            _downloadedIdCache = new Set(kept);
            // localStorage 里的全书字数缓存按书计算，正文变了必须作废（导入书不受影响）
            try {
              var ls = win.localStorage;
              var wcKeys = [];
              var WC_PREFIX = 'bk_wordcount:';
              for (var m = ls.length - 1; m >= 0; m--) {
                var lk = ls.key(m);
                if (lk && lk.indexOf(WC_PREFIX) === 0 &&
                    lk.slice(WC_PREFIX.length).indexOf('imported-') !== 0) {
                  wcKeys.push(lk);
                }
              }
              for (var n = 0; n < wcKeys.length; n++) ls.removeItem(wcKeys[n]);
            } catch (e) {}
            return saveDownloadedIdsList(kept).then(function () {
              _invalidateBookSizeCache();
              console.log('[DataManager] 数据层缓存已刷新：清掉正文 ' + purgedBooks +
                ' 本，索引/清单已清空，保留导入书 ' + kept.length + ' 本');
              return { books: purgedBooks, index: true };
            });
          });
        });
      });
    });
  }

  /**
   * 按系列分组返回缓存统计
   * 返回 { series: [{id, title, total, cached, estimatedSize}] }
   */
  function getBooksBySeriesStatus() {
    var BYTES_PER_CHAPTER = 3072;
    var indexPromise = _cachedIndex ? Promise.resolve(_cachedIndex) : loadIndex();
    return indexPromise.then(function (indexData) {
      var books = indexData.books || [];
      var seriesList = indexData.series || [];

      return getDownloadedIdsList().then(function (downloadedIds) {
        // 按系列分组统计
        var seriesMap = {};
        for (var i = 0; i < seriesList.length; i++) {
          seriesMap[seriesList[i].id] = {
            id: seriesList[i].id,
            title: seriesList[i].title,
            total: 0,
            cached: 0,
            estimatedSize: 0
          };
        }

        for (var j = 0; j < books.length; j++) {
          var book = books[j];
          var sid = book.series;
          if (!seriesMap[sid]) {
            seriesMap[sid] = {
              id: sid,
              title: sid,
              total: 0,
              cached: 0,
              estimatedSize: 0
            };
          }
          seriesMap[sid].total++;
          if (downloadedIds.indexOf(book.id) !== -1) {
            seriesMap[sid].cached++;
          } else {
            seriesMap[sid].estimatedSize += (book.chapter_count || 0) * BYTES_PER_CHAPTER;
          }
        }

        var result = [];
        var ids = Object.keys(seriesMap);
        for (var k = 0; k < ids.length; k++) {
          result.push(seriesMap[ids[k]]);
        }
        return { series: result };
      });
    });
  }

  // ── 内容索引（按需生成，全文搜索） ────────────────────────────────────

  /**
   * 内容索引 schema 版本：
   *   1（隐含，旧版）：仅收集块 text 字段——list/table/footnotes_section 等无
   *     text 字段的块全部丢失，导致这些正文搜不到；
   *   2（当前）：_chapterText 全类型收集（与渲染器用户可见文本对齐）。
   * 旧版索引 entry 无 v 标记，loadContentIndexes 加载后自动后台重建。
   */
  var CONTENT_INDEX_VERSION = 2;

  /**
   * 轻量 HTML 标签剥离 + 实体解码（搜索索引用，避免 DOM 操作的开销）
   * 仅用于 text 缺失时的 html 兜底（math / 旧格式 footnotes_section / table cell）
   */
  function _stripTags(html) {
    if (!html || typeof html !== 'string') return '';
    return html
      .replace(/<[^>]*>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#0?39;/g, '\'')
      .replace(/&apos;/g, '\'')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * 从书籍数据中提取章节纯文本（全文搜索索引用）
   * ★ 修复：旧版仅收集块 text 字段，list（只有 items）/ table（rows.cells）/
   *   footnotes_section（footnoteRefs）/ 纯 html 的 math 等块全部丢失，
   *   导致这些正文内容搜不到。现在与渲染器（renderer-content.js）展示的
   *   用户可见文本对齐，逐类型收集。
   * @param {object} ch 章节对象，content 可为字符串或结构化数组
   * @returns {string}
   */
  function _chapterText(ch) {
    if (!ch) return '';
    if (typeof ch.content === 'string') return ch.content;
    if (!Array.isArray(ch.content)) return '';

    var parts = [];
    for (var i = 0; i < ch.content.length; i++) {
      var b = ch.content[i];
      if (!b || typeof b !== 'object') continue;
      var type = b.type || 'paragraph';

      // 首选块自身 text 字段（paragraph/heading/quote/code/mermaid/footnote 均有）
      if (b.text) { parts.push(b.text); continue; }

      switch (type) {
        case 'list': {
          // list 块无 text：items 为纯文本数组（itemHtmls 是富文本，兜底剥标签）
          var items = b.items || [];
          var itemHtmls = b.itemHtmls || [];
          for (var li = 0; li < items.length; li++) {
            var liText = (typeof items[li] === 'string' && items[li]) ||
              _stripTags(itemHtmls[li]);
            if (liText) parts.push(liText);
          }
          break;
        }
        case 'table': {
          // table 块：rows[].cells[].text（html 兜底剥标签）
          var rows = b.rows || [];
          for (var r = 0; r < rows.length; r++) {
            var cells = (rows[r] && rows[r].cells) || [];
            for (var c2 = 0; c2 < cells.length; c2++) {
              var cellText = (cells[c2] && cells[c2].text) ||
                _stripTags(cells[c2] && cells[c2].html);
              if (cellText) parts.push(cellText);
            }
          }
          break;
        }
        case 'footnotes_section': {
          // 脚注区（新格式 footnoteRefs / 旧格式 html），脚注同属用户可见正文
          var refs = b.footnoteRefs || [];
          for (var f2 = 0; f2 < refs.length; f2++) {
            var refText = (refs[f2] && refs[f2].text) || _stripTags(refs[f2] && refs[f2].html);
            if (refText) parts.push(refText);
          }
          if (!refs.length) {
            var secText = _stripTags(b.html);
            if (secText) parts.push(secText);
          }
          break;
        }
        case 'image': {
          // figcaption（渲染器对有 text 的图片显示图题）
          var cap = _stripTags(b.attrs && b.attrs.alt) || '';
          if (cap) parts.push(cap);
          break;
        }
        case 'math': {
          // 纯 html 的公式块：剥标签兜底（text 存在时已在上方首选分支命中）
          var mText = _stripTags(b.html);
          if (mText) parts.push(mText);
          break;
        }
        case 'paragraph':
        case 'heading':
        case 'quote':
        case 'code': {
          // 有 html 无 text 的兜底（不常见，但渲染器同样会展示）
          var hText = _stripTags(b.html);
          if (hText) parts.push(hText);
          break;
        }
        default:
          // 其他类型（separator/linebreak/footnote_ref/pdf_page 等）无可搜正文，跳过
          break;
      }
    }

    // ★ 顶层脚注（ch.footnotes[]）：渲染器在章节尾部展示，同属用户可见正文
    if (Array.isArray(ch.footnotes)) {
      for (var f3 = 0; f3 < ch.footnotes.length; f3++) {
        var fn3 = ch.footnotes[f3];
        if (fn3 && fn3.text) parts.push(fn3.text);
      }
    }

    return parts.join(' ');
  }

  /**
   * 读取内容索引 ID 集合（内存缓存 + 并发安全）
   * ★ 修复：旧版 buildContentIndex/removeContentIndex 每次都从 store 读 zl_ci_ids、
   *   改完再写回；批量下载时（ZIP 解压 5 路、逐本 3 路并发）多个 worker 读到同一份
   *   旧列表后互相覆盖，zl_ci_ids 最终只剩少数书籍 ID。重启后 loadContentIndexes
   *   只按 zl_ci_ids 加载，绝大多数已下载书的正文就搜不到了。
   *   改为内存 Set 累积 + 串行写回（与 addDownloadedId 同一策略）。
   * @returns {Promise<Set<string>>}
   */
  function _getContentIndexIdsSet() {
    if (_contentIndexIdsCache) return Promise.resolve(_contentIndexIdsCache);
    return storeGet(KEY_CONTENT_INDEX_IDS).then(function (ids) {
      // 并发初始化只采用第一份结果，后续调用复用同一 Set 实例
      if (!_contentIndexIdsCache) {
        _contentIndexIdsCache = new Set(Array.isArray(ids) ? ids : []);
      }
      return _contentIndexIdsCache;
    });
  }

  /**
   * 把内存中的内容索引 ID 集合串行写回 store（每次写入最新快照，避免旧快照覆盖新快照）
   * @returns {Promise}
   */
  function _persistContentIndexIds() {
    _contentIndexIdsWriting = _contentIndexIdsWriting
      .catch(function () {})
      .then(function () {
        if (!_contentIndexIdsCache) return;
        return storeSet(KEY_CONTENT_INDEX_IDS, Array.from(_contentIndexIdsCache));
      })
      .catch(function (err) {
        console.warn('[DataManager] 内容索引 ID 列表写入失败:', err);
      });
    return _contentIndexIdsWriting;
  }

  /**
   * 为书籍生成全文内容索引并持久化到 localforage
   * 每个章节存储：章节号(n)、标题(t)、全文纯文本(c)
   * @param {object} bookData 书籍数据（需含 id, title, chapters）
   * @returns {Promise}
   */
  function buildContentIndex(bookData) {
    if (!bookData || !bookData.id) return Promise.resolve();
    var chapters = bookData.chapters || [];
    var chaptersEntry = [];
    for (var i = 0; i < chapters.length; i++) {
      var ch = chapters[i];
      chaptersEntry.push({
        n: ch.number || (i + 1),
        t: ch.title || '',
        c: _chapterText(ch)
      });
    }
    var entry = {
      id: bookData.id,
      title: bookData.title || bookData.id,
      series: bookData.series || '',
      v: CONTENT_INDEX_VERSION,
      chapters: chaptersEntry
    };

    // 更新内存缓存
    if (!_contentIndexMap) _contentIndexMap = {};
    _contentIndexMap[bookData.id] = entry;

    // 持久化：单本书索引 + ID 列表（内存 Set 累积，串行写回，杜绝并发覆盖）
    return storeSet(KEY_CONTENT_INDEX_PREFIX + bookData.id, entry)
      .then(function () {
        return _getContentIndexIdsSet();
      })
      .then(function (idsSet) {
        if (!idsSet.has(bookData.id)) {
          idsSet.add(bookData.id);
          return _persistContentIndexIds();
        }
      })
      .then(function () {
        console.log('[DataManager] 内容索引已构建: ' + bookData.id + '（' + chaptersEntry.length + ' 章）');
      })
      .catch(function (err) {
        console.warn('[DataManager] 构建内容索引失败:', err);
      });
  }

  /**
   * 移除书籍的内容索引
   * @param {string} bookId
   * @returns {Promise}
   */
  function removeContentIndex(bookId) {
    if (!bookId) return Promise.resolve();
    // 清内存
    if (_contentIndexMap) delete _contentIndexMap[bookId];
    // 持久化
    return storeRemove(KEY_CONTENT_INDEX_PREFIX + bookId)
      .then(function () {
        return _getContentIndexIdsSet();
      })
      .then(function (idsSet) {
        if (idsSet.delete(bookId)) return _persistContentIndexIds();
      })
      .then(function () {
        console.log('[DataManager] 内容索引已移除: ' + bookId);
      })
      .catch(function (err) {
        console.warn('[DataManager] 移除内容索引失败:', err);
      });
  }

  /**
   * 后台重建旧版内容索引（v !== CONTENT_INDEX_VERSION 的 entry）
   * ★ 修复「已下载书正文搜不到」：修复 _chapterText 后，修复前下载的书其
   *   持久化索引（zl_ci:*）仍是旧提取算法产物（缺 list/table/footnotes 等），
   *   必须逐本从本地正文（zl_book:*）重建，否则用户已有书籍依旧搜不到正文。
   * 串行逐本执行（避免并发压垮 IndexedDB），不阻塞搜索（重建期间先出部分
   * 结果，完成后派发 bk:content-index-rebuilt，搜索面板自动重查补全）。
   * 孤儿 entry（索引存在但正文已被清理）：从内存与 store 双清，防止死数据。
   */
  function _rebuildLegacyContentIndexes() {
    if (!store || !_contentIndexMap) return;

    var legacyIds = [];
    var bookIds = Object.keys(_contentIndexMap);
    for (var i = 0; i < bookIds.length; i++) {
      var e = _contentIndexMap[bookIds[i]];
      if (e && e.v !== CONTENT_INDEX_VERSION) legacyIds.push(bookIds[i]);
    }
    if (!legacyIds.length) return;

    console.log('[DataManager] 检测到 ' + legacyIds.length + ' 本旧版内容索引，后台重建中...');
    var rebuilt = 0;
    var removed = 0;
    var cursor = 0;

    function next() {
      if (cursor >= legacyIds.length) {
        console.log('[DataManager] 旧版内容索引重建完成：重建 ' + rebuilt + ' 本，清理孤儿 ' + removed + ' 本');
        try {
          win.dispatchEvent(new CustomEvent('bk:content-index-rebuilt',
            { detail: { rebuilt: rebuilt, removed: removed } }));
        } catch (err) {}
        return;
      }
      var bookId = legacyIds[cursor++];

      // 书可能在重建期间被删除：内存 map 已无此 entry 则跳过
      if (!_contentIndexMap[bookId]) return next();

      storeGet(KEY_BOOK_PREFIX + bookId).then(function (book) {
        if (!_contentIndexMap[bookId]) return; // 重建期间被删除
        if (book && book.chapters) {
          // 本地正文存在：用新提取算法重建（更新内存 + 持久化）
          return buildContentIndex(book).then(function () { rebuilt++; });
        }
        // 孤儿 entry：正文已被清理（如 purgeDataCache 后书城书重新下载前），
        // 从内存与 store 移除，避免永远搜不到的死数据
        delete _contentIndexMap[bookId];
        removed++;
        return removeContentIndex(bookId);
      }).catch(function (err) {
        console.warn('[DataManager] 重建内容索引失败: ' + bookId, err);
      }).then(next);
    }
    next();
  }

  /**
   * 加载所有已有的内容索引到内存（懒加载）
   * 从 localforage 逐本读取，合并到 _contentIndexMap
   * @returns {Promise<object>} _contentIndexMap
   */
  function loadContentIndexes() {
    // ★ 修复：_contentIndexMap 可能为 {}（如索引为空或已被加载完）。
    //   若直接以 {} 作为"已加载"标记（if (_contentIndexMap) return），后续
    //   加载会被空对象短路，导致 store 中已有索引的书籍永远搜不到正文。
    //   因此仅在「非空」时才视为已加载；空对象也必须重新从 store 读取。
    if (_contentIndexMap && Object.keys(_contentIndexMap).length > 0) {
      return Promise.resolve(_contentIndexMap);
    }
    // 并发去重：同一时刻只允许一次加载，其余调用复用进行中的 Promise
    if (_contentIndexLoading) return _contentIndexLoading;
    _contentIndexMap = {};
    _contentIndexLoading = Promise.resolve()
      .then(function () { return _getContentIndexIdsSet(); })
      .then(function (idsSet) {
        // ★ 自愈：旧版并发写 zl_ci_ids 丢 ID 后，zl_ci:* 条目本身仍留在 store 里。
        //   扫描 store key 把未登记的条目找回来并补写 zl_ci_ids，
        //   否则这批已下载书重启后正文永远搜不到。
        var keysPromise = (store && typeof store.keys === 'function')
          ? store.keys().catch(function () { return []; })
          : Promise.resolve([]);
        return keysPromise.then(function (keys) {
          var repaired = 0;
          if (Array.isArray(keys)) {
            for (var ki = 0; ki < keys.length; ki++) {
              var key = keys[ki];
              if (typeof key === 'string' && key.indexOf(KEY_CONTENT_INDEX_PREFIX) === 0) {
                var cid = key.slice(KEY_CONTENT_INDEX_PREFIX.length);
                if (cid && !idsSet.has(cid)) {
                  idsSet.add(cid);
                  repaired++;
                }
              }
            }
          }
          var idList = Array.from(idsSet);
          if (!repaired) return idList;
          console.log('[DataManager] 内容索引 ID 列表自愈：补回 ' + repaired + ' 本未登记的索引');
          return _persistContentIndexIds().then(function () { return idList; });
        });
      })
      .then(function (ids) {
        if (!ids || !ids.length) return _contentIndexMap;
        var promises = ids.map(function (bookId) {
          return storeGet(KEY_CONTENT_INDEX_PREFIX + bookId).then(function (entry) {
            if (entry) _contentIndexMap[bookId] = entry;
          });
        });
        return Promise.all(promises).then(function () {
          var count = Object.keys(_contentIndexMap).length;
          console.log('[DataManager] 内容索引已加载: ' + count + ' 本书');
          // ★ 旧版索引后台重建（不阻塞返回，完成后派发 bk:content-index-rebuilt）
          _rebuildLegacyContentIndexes();
          return _contentIndexMap;
        });
      })
      .finally(function () {
        _contentIndexLoading = null;
      });
    return _contentIndexLoading;
  }

  /**
   * 获取内容索引映射（同步）
   * 返回 null 如果尚未加载
   */
  function getContentIndexMap() {
    return _contentIndexMap;
  }

  /**
   * 将书籍追加到书目索引（运行时，供导入外部书籍在阶段1书名搜索中可见）
   * 仅更新内存缓存 _cachedIndex，不持久化（索引在刷新时从远程重载）
   * @param {object} bookData 书籍数据（需含 id, title）
   */
  function addToBookIndex(bookData) {
    if (!bookData || !bookData.id || !_cachedIndex) return;
    if (!_cachedIndex.books) _cachedIndex.books = [];
    // 去重
    for (var i = 0; i < _cachedIndex.books.length; i++) {
      if (_cachedIndex.books[i].id === bookData.id) {
        // 已存在：若为运行时导入条目则确保打上 _runtime 标记；
        // 若是书城原生条目（无 _runtime）则保持原样（不得改标记）。
        if (_cachedIndex.books[i]._runtime !== true) {
          _cachedIndex.books[i]._runtime = true;
        }
        return;
      }
    }
    // 运行时新增（导入书 / 缓存书），打 _runtime 标记，供 removeFromBookIndex 区分
    _cachedIndex.books.push({
      id: bookData.id,
      title: bookData.title || bookData.id,
      series: bookData.series || '',
      chapter_count: (bookData.chapters || []).length,
      _runtime: true
    });
    // 确保 series 存在
    if (_cachedIndex.series && bookData.series) {
      var found = false;
      for (var s = 0; s < _cachedIndex.series.length; s++) {
        if (_cachedIndex.series[s].id === bookData.series) { found = true; break; }
      }
      if (!found) {
        _cachedIndex.series.push({ id: bookData.series, title: bookData.seriesTitle || bookData.series });
      }
    }
    console.log('[DataManager] 书目索引已更新（添加: ' + bookData.id + '）');
  }

  /**
   * 从书目索引中移除书籍（运行时，供移除外部书籍使用）
   * ★ 修复误判 bug：仅移除「运行时添加」的条目（_runtime === true，即导入书）。
   *   书城原生条目（无 _runtime）永不移除——否则 deleteBook() 删除下载缓存时
   *   会把书城书从内存索引剔除，导致后续 ZIP 导入时 _isCityBookId() 查不到该书、
   *   误判为导入书（出现 imported- 前缀副本入架 + 书城缓存丢失）。
   * @param {string} bookId
   */
  function removeFromBookIndex(bookId) {
    if (!bookId || !_cachedIndex || !_cachedIndex.books) return;
    for (var i = _cachedIndex.books.length - 1; i >= 0; i--) {
      var entry = _cachedIndex.books[i];
      if (entry && entry.id === bookId) {
        if (!entry._runtime) {
          // 书城原生条目：保留，仅移除本地缓存数据（调用方 deleteBook 负责）
          console.log('[DataManager] 书城原生索引条目保留（不移除）: ' + bookId);
          return;
        }
        _cachedIndex.books.splice(i, 1);
        console.log('[DataManager] 书目索引已更新（移除运行时条目: ' + bookId + '）');
        return;
      }
    }
  }

  // ── 公开 API ─────────────────────────────────────────────────────────

  win.DataManager = {
    loadIndex: loadIndex,
    getCachedIndex: getCachedIndex,
    checkIndexUpdate: checkIndexUpdate,
    loadContentIndexes: loadContentIndexes,
    getContentIndexMap: getContentIndexMap,
    buildContentIndex: buildContentIndex,
    removeContentIndex: removeContentIndex,
    addToBookIndex: addToBookIndex,
    removeFromBookIndex: removeFromBookIndex,
    downloadBook: downloadBook,
    downloadSeries: downloadSeries,
    downloadAll: downloadAll,
    getBook: getBook,
    isBookDownloaded: isBookDownloaded,
    getDownloadedBookIds: getDownloadedBookIds,
    cacheBook: cacheBook,
    deleteBook: deleteBook,
    getStorageStats: getStorageStats,
    checkResources: checkResources,
    clearAllBooks: clearAllBooks,
    purgeDataCache: purgeDataCache,
    getBooksBySeriesStatus: getBooksBySeriesStatus,
    pauseDownload: pauseDownload,
    resumeDownload: resumeDownload,
    cancelDownload: cancelDownload,
    getDownloadStatus: getDownloadStatus,
    checkForUpdates: function (opts) {
      return (typeof checkForUpdates === 'function')
        ? checkForUpdates(opts)
        : Promise.reject(new Error('数据更新模块未加载'));
    },
    applyDataUpdate: function (plan, opts) {
      return (typeof applyDataUpdate === 'function')
        ? applyDataUpdate(plan, opts)
        : Promise.reject(new Error('数据更新模块未加载'));
    },
    autoCheckDataUpdates: function (opts) {
      return (typeof autoCheckDataUpdates === 'function')
        ? autoCheckDataUpdates(opts)
        : Promise.resolve({ skipped: true, reason: 'update-module-missing' });
    },
    cancelDataUpdate: function () {
      if (typeof cancelDataUpdate === 'function') cancelDataUpdate();
    },
    getDataUpdateState: function () {
      return (typeof getDataUpdateState === 'function')
        ? getDataUpdateState()
        : Promise.resolve({});
    },
    // zl-data store 实例（供 BK.SyncShared.getBookData 依赖注入；
    // store 定义于 dm-shared.js 全局作用域，先于本文件加载）
    getZlStore: function () { return store; },
    setBaseUrl: function (urlOrArray) {
      if (Array.isArray(urlOrArray)) {
        DATA_BASE_URLS = urlOrArray.map(function(u) { return u.replace(/\/+$/, ''); });
        _currentUrlIndex = 0;
        DATA_BASE_URL = DATA_BASE_URLS[0] || '';
      } else {
        DATA_BASE_URLS = [(urlOrArray || '').replace(/\/+$/, '')];
        _currentUrlIndex = 0;
        DATA_BASE_URL = DATA_BASE_URLS[0] || '';
      }
    },
    // 内部方法（供 dm-pack-download.js 引用）
    _getBaseUrl: function () { return DATA_BASE_URL; },
    _getBaseUrls: function () { return DATA_BASE_URLS.slice(); }
  };
