/**
 * EPUB 适配器 — 桥接 BKBookmark / BKStorage / renderer-toc-drawer 数据到 MarkPanel
 *
 * 依赖: BKBookmark, BKStorage, renderer-toc-drawer
 */
(function (win) {
    'use strict';
    win.BK = win.BK || {};
    win.BK.MarkPanelAdapters = win.BK.MarkPanelAdapters || {};

    /** 获取当前阅读的 EPUB 书籍 ID */
    function _getCurrentBookId() {
        var path = win.__bkCurrentPath || '';
        var parts = path.split('/').filter(Boolean);
        return parts[0] || '';
    }

    // ── 纲目提取缓存 ──────────────────────────────────────────────
    var _outlineCache = {};
    // 注：全文搜索所需的内容索引加载由 DataManager.loadContentIndexes() 幂等管理，
    // 无需在本适配器维护独立的加载状态标志。

    // ── 纲目提取辅助函数 ──────────────────────────────────────────

    function _cacheKey(bookId, chapterNum) {
        return bookId + '_' + chapterNum;
    }

    /** 从 Content[] 数组提取 heading（导入书路径） */
    function _extractOutlinesFromArray(contentArr) {
        var outlines = [];
        var richText = document.createElement('div');
        for (var i = 0; i < contentArr.length; i++) {
            var item = contentArr[i];
            if (item && item.type === 'heading') {
                if (item.html) richText.innerHTML = item.html;
                outlines.push({
                    text: item.html ? richText.textContent.trim() : (item.text || '').trim(),
                    level: Math.max(1, Math.min(6, item.level || 2)),
                    index: outlines.length
                });
            }
        }
        return outlines;
    }

    /** 从纯字符串 content 提取 heading（书城书路径） */
    function _extractOutlinesFromString(contentStr, chapter) {
        if (!contentStr) return [];
        var renderFn = win.renderChapterContent || (typeof renderChapterContent !== 'undefined' ? renderChapterContent : null);
        if (!renderFn) return [];

        var hidden = document.createElement('div');
        hidden.style.cssText = 'position:absolute;left:-9999px;top:-9999px;visibility:hidden;';
        hidden.innerHTML = renderFn(chapter, false);
        document.body.appendChild(hidden);

        var headings = hidden.querySelectorAll('.bk-heading');
        var outlines = [];
        for (var i = 0; i < headings.length; i++) {
            var h = headings[i];
            var levelMatch = /bk-h(\d)/.exec(h.className || '');
            outlines.push({
                text: h.textContent.trim(),
                level: levelMatch ? parseInt(levelMatch[1], 10) : 2,
                index: i
            });
        }
        document.body.removeChild(hidden);
        return outlines;
    }

    /** 全词 AND 匹配：所有关键词都出现在 hay 中才算匹配 */
    function _allMatch(hay, terms) {
        for (var i = 0; i < terms.length; i++) {
            if (hay.indexOf(terms[i]) === -1) return false;
        }
        return true;
    }

    /** 收集章节正文中全部关键词命中（按位置排序；同一位置只留一条） */
    function _collectSearchHits(content, terms) {
        var hayContent = (content || '').toLowerCase();
        if (!hayContent) return [];
        var seen = {};
        var hits = [];
        for (var t = 0; t < terms.length; t++) {
            var term = terms[t];
            if (!term) continue;
            var from = 0;
            while (from <= hayContent.length) {
                var pos = hayContent.indexOf(term, from);
                if (pos === -1) break;
                if (!seen[pos]) {
                    seen[pos] = true;
                    hits.push({ pos: pos, term: term });
                }
                from = pos + term.length;
            }
        }
        hits.sort(function (a, b) { return a.pos - b.pos; });
        return hits;
    }

    /** 搜索命中定位候选文本：优先用命中后的连续片段，其次用命中前片段/词本身 */
    function _searchHitProbes(item) {
        var probes = [];
        if (item.hitProbe) probes.push(item.hitProbe);
        if (item.hitBefore) probes.push(item.hitBefore);
        if (item.hitTerm) probes.push(item.hitTerm);
        return probes;
    }

    // ── 标记跳转定位辅助 ──────────────────────────────────────────
    // 跨章导航后章节渲染（loadBook）与划线恢复（IndexedDB）均为异步，
    // 需轮询等待目标 .bk-highlight 元素出现后再滚动定位。
    var _JUMP_POLL_MAX = 35;        // 最多轮询 35 次
    var _JUMP_POLL_INTERVAL = 100;  // 每次 100ms（总窗口约 3.5s）
    var _JUMP_LAZY_AT = 12;         // ~1.2s 仍未见元素 → 开始懒渲染块级定位
    var _JUMP_LAZY_RETRY = 4;       // 此后每 4 次（~0.4s）重新校准一次
    var _jumpTimer = null;

    /** 滚动到目标元素并短暂闪烁提示 */
    function _revealMark(el, smooth) {
        // 面板关闭与路由跳转时序交错时 bk-scroll-locked 可能残留，
        // 其 overflow:hidden 会阻断 scrollIntoView 滚动阅读容器
        // （与 toc.navigateOutline 同策略的防御性清理）
        if (document.body.classList.contains('bk-scroll-locked')) {
            document.body.classList.remove('bk-scroll-locked');
            document.documentElement.classList.remove('bk-scroll-locked');
        }
        try {
            el.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'center' });
        } catch (e) {
            el.scrollIntoView();
        }
        el.classList.remove('bk-mp-jump-flash');
        void el.offsetWidth;  // 若上次动画未结束，强制重启动画
        el.classList.add('bk-mp-jump-flash');
        setTimeout(function () { el.classList.remove('bk-mp-jump-flash'); }, 1900);
    }

    /**
     * 轮询定位标记：等待章节渲染 + 划线恢复完成后滚动到标记位置。
     * 同章点击时元素通常已存在，首个定时周期内即完成定位。
     * @param {string} hlId   高亮 id
     * @param {string} hlText 标记文本（懒渲染兜底定位用）
     * @param {number} tries  已轮询次数
     * @param {boolean} smooth 定位到时是否平滑滚动（同章小距离用）
     */
    function _scrollToMark(hlId, hlText, tries, smooth) {
        if (_jumpTimer) { clearTimeout(_jumpTimer); _jumpTimer = null; }
        tries = tries || 0;
        var el = hlId ? document.querySelector('mark.bk-highlight[data-highlight-id="' + hlId + '"]') : null;
        if (el) {
            _revealMark(el, smooth);
            return;
        }
        if (tries >= _JUMP_POLL_MAX) return;
        // 懒渲染章节：目标块不在首屏时其 .bk-highlight 元素不存在
        // （划线仅在章节初次渲染时应用到当时的 DOM）。先按标记文本做
        // 块级定位，块渲染后再精确到段落；途经块的真实高度会大于估算，
        // 目标块可能被推远，因此每 _JUMP_LAZY_RETRY 次重新校准一次。
        // 若段落随后出现（普通章节渲染较慢的场景），轮询自然切换为
        // 元素/段落级精确定位。
        if (tries >= _JUMP_LAZY_AT && (tries - _JUMP_LAZY_AT) % _JUMP_LAZY_RETRY === 0) {
            _jumpLazyMark(hlText);
        }
        _jumpTimer = setTimeout(function () {
            _scrollToMark(hlId, hlText, tries + 1, smooth);
        }, _JUMP_POLL_INTERVAL);
    }

    /** 在当前章已渲染内容里按标记文本找段落元素并定位闪烁。
     *  ignoreCase：全文搜索命中词已 toLowerCase，段落文本需同步小写比较。 */
    function _revealMarkParagraph(hlText, ignoreCase) {
        var container = document.querySelector('#carouselPageCurr .content') ||
                        document.getElementById('chapterContent');
        if (!container) return false;
        var probe = String(hlText || '').replace(/\s+/g, '');
        if (!probe) return false;
        probe = probe.slice(0, 16);
        if (ignoreCase) probe = probe.toLowerCase();
        var paras = container.querySelectorAll('p, .bk-paragraph, .bk-quote, .bk-heading, li');
        for (var i = 0; i < paras.length; i++) {
            var t = (paras[i].textContent || '').replace(/\s+/g, '');
            if (ignoreCase) t = t.toLowerCase();
            if (t && t.indexOf(probe) !== -1) {
                _revealMark(paras[i], false);
                return true;
            }
        }
        return false;
    }

    /**
     * 懒渲染章节兜底定位：优先在已渲染内容里找标记段落精确定位；
     * 找不到（目标块未渲染）时按标记文本在 chapter.content 中定位
     * 所在条目，用其所在块的（估算）位置滚动。滚动事件会触发懒渲染
     * 调度，目标块随视口进入而渲染，下一轮轮询即可精确定位。
     * @returns {boolean} 是否完成定位（true 后无需再滚动）
     */
    function _jumpLazyMark(hlText, ignoreCase) {
        // ① 段落已渲染（含途经校准场景）：直接精确定位
        if (_revealMarkParagraph(hlText, ignoreCase)) return true;

        var LR = win.BKLazyRenderer;
        var state = LR && LR._getActive && LR._getActive();
        // ② 非懒章 / 无实例：无兜底手段
        if (!state || !state.chapter || !Array.isArray(state.chapter.content) ||
            !state.blocks || !state.blocks.length) return false;
        var needle = String(hlText || '').replace(/\s+/g, '');
        if (!needle) return false;
        var probe = needle.slice(0, 16);
        if (ignoreCase) probe = probe.toLowerCase();
        var itemIdx = -1;
        for (var i = 0; i < state.chapter.content.length; i++) {
            var it = state.chapter.content[i] || {};
            var hay = String(it.text || '');
            if (!hay && it.html) hay = String(it.html).replace(/<[^>]+>/g, '');
            var hayFlat = hay ? hay.replace(/\s+/g, '') : '';
            if (ignoreCase) hayFlat = hayFlat.toLowerCase();
            if (hayFlat && hayFlat.indexOf(probe) !== -1) {
                itemIdx = i;
                break;
            }
        }
        if (itemIdx < 0) return false;
        // blocks[b].start/end 对应 chapter.content 下标区间（切片按序构建）
        for (var b = 0; b < state.blocks.length; b++) {
            if (itemIdx >= state.blocks[b].start && itemIdx < state.blocks[b].end) {
                var el = state.blockEls[b];
                if (!el) return false;
                var scroller = (state.scrollEl && state.scrollEl !== win) ? state.scrollEl : null;
                var baseTop = scroller ? scroller.getBoundingClientRect().top : 0;
                var absY = el.getBoundingClientRect().top - baseTop - 200 +
                    (scroller ? scroller.scrollTop : (win.scrollY || 0));
                if (scroller) scroller.scrollTop = absY;
                else win.scrollTo(0, absY);
                return true;
            }
        }
        return false;
    }

    /**
     * 目标章是否已渲染完成（可安全做段落匹配）。
     * 路径 + 章标题双重校验：__bkCurrentPath 在 dispatch 即同步更新（先于
     * 渲染），跨章导航期间旧章 DOM 仍挂在 carouselPageCurr 上，仅靠路径
     * 校验会在旧章上误命中；_currentChapterTitle 由 renderReadingView /
     * carousel 切章在渲染完成后才更新，标题切换即内容就绪。
     */
    function _isChapterRendered(item) {
        var cur = (win.__bkCurrentPath || '').split('/').filter(Boolean);
        if (cur.length < 2 || cur[0] !== item.bookId) return false;
        if ((parseInt(cur[1], 10) || 0) !== item.chapterNum) return false;
        var t = (win.BKRenderer && win.BKRenderer._currentChapterTitle) || '';
        return t === (item.rawTitle || '');
    }

    /**
     * 全文搜索命中定位：轮询等待目标章渲染完成后，滚动到包含该条结果的
     * 命中位置的段落并闪烁提示（复用标记跳转的轮询与懒渲染兜底机制）。
     * 命中词在 search() 中已 toLowerCase，段落比较走 ignoreCase 路径。
     * 定位失败（词未渲染/懒章兜底不适用）时静默降级为章开头，不低于现状。
     * @param {object} item 搜索结果项（bookId/chapterNum/rawTitle/hitTerm）
     * @param {number} tries 已轮询次数
     */
    function _scrollToSearchHit(item, tries) {
        if (_jumpTimer) { clearTimeout(_jumpTimer); _jumpTimer = null; }
        tries = tries || 0;
        if (!_isChapterRendered(item)) {
            if (tries >= _JUMP_POLL_MAX) return;
            _jumpTimer = setTimeout(function () {
                _scrollToSearchHit(item, tries + 1);
            }, _JUMP_POLL_INTERVAL);
            return;
        }
        var probes = _searchHitProbes(item);
        for (var p = 0; p < probes.length; p++) {
            if (_revealMarkParagraph(probes[p], true)) return;
        }
        if (tries >= _JUMP_POLL_MAX) return;
        if (tries >= _JUMP_LAZY_AT && (tries - _JUMP_LAZY_AT) % _JUMP_LAZY_RETRY === 0) {
            for (var lp = 0; lp < probes.length; lp++) {
                if (_jumpLazyMark(probes[lp], true)) break;
            }
        }
        _jumpTimer = setTimeout(function () {
            _scrollToSearchHit(item, tries + 1);
        }, _JUMP_POLL_INTERVAL);
    }

    win.BK.MarkPanelAdapters.EpubAdapter = {
        // ─── 通用 ──────────────────────────────────────────────────────
        getBookTitle: function () {
            return (win.BKRenderer && win.BKRenderer._currentBookTitle) || '';
        },

        /** 清空纲目缓存（切换书籍时调用） */
        clearOutlineCache: function () {
            _outlineCache = {};
        },

        // ─── 目录 ──────────────────────────────────────────────────────
        toc: {
            /**
             * 获取目录数据：直接通过 loadBook 获取章节数据，不依赖旧 TOC 抽屉 DOM
             */
            getItems: function () {
                // 优先从旧抽屉 DOM 读取（已打开过的场景）
                var chapterItems = document.querySelectorAll('.bk-toc-chapter-item');
                var bookId = _getCurrentBookId();
                if (chapterItems.length > 0 &&
                    (chapterItems[0].getAttribute('data-nav') || '').indexOf(bookId + '/') === 0) {
                    var items = [];
                    // ★ 当前章节以路由为准：旧抽屉 DOM 只在打开时渲染一次，
                    //   切换章节后其 bk-toc-current 高亮会停留在上一章，
                    //   这里按 __bkCurrentPath 重新计算 isActive。
                    var _pathParts = (win.__bkCurrentPath || '').split('/').filter(Boolean);
                    var _curChNum = _pathParts.length >= 2 ? parseInt(_pathParts[1], 10) : 0;
                    for (var i = 0; i < chapterItems.length; i++) {
                        var el = chapterItems[i];
                        if (el.classList.contains('bk-toc-hidden')) continue;
                        var numEl = el.querySelector('.bk-toc-chapter-num');
                        var titleEl = el.querySelector('.bk-toc-chapter-title');
                        var itemNum = numEl ? parseInt(numEl.textContent.trim(), 10) : (i + 1);
                        items.push({
                            id: el.getAttribute('data-toc-nav') || el.getAttribute('href') || ('toc-' + i),
                            title: titleEl ? titleEl.textContent.trim() : '',
                            num: itemNum,
                            depth: 0,
                            position: i,
                            isActive: _curChNum ? (itemNum === _curChNum) : el.classList.contains('bk-toc-current'),
                            element: el
                        });
                    }
                    return Promise.resolve(items);
                }

                // 降级：通过 loadBook API 获取章节列表
                if (!bookId) return Promise.resolve([]);

                if (typeof loadBook !== 'function') return Promise.resolve([]);
                return loadBook(bookId).then(function (book) {
                    if (!book || !book.chapters) return [];
                    var chapters = book.chapters;
                    // 去重
                    var seen = {};
                    var unique = [];
                    for (var j = 0; j < chapters.length; j++) {
                        var ch = chapters[j];
                        var chNum = ch.number || (j + 1);
                        if (!seen[chNum]) {
                            seen[chNum] = true;
                            unique.push(ch);
                        }
                    }
                    var pathParts = (win.__bkCurrentPath || '').split('/').filter(Boolean);
                    var progress = pathParts[0] === bookId && pathParts[1]
                        ? parseInt(pathParts[1], 10)
                        : (typeof getReadingProgress === 'function' ? getReadingProgress(bookId) : 0);
                    var items = [];
                    for (var k = 0; k < unique.length; k++) {
                        var c = unique[k];
                        var num = c.number || (k + 1);
                        items.push({
                            id: 'toc-' + num,
                            title: c.title || ('\u7b2c' + num + '\u7ae0'),
                            num: num,
                            depth: 0,
                            position: k,
                            isActive: (num === progress),
                            chapterNum: num,
                            bookId: bookId
                        });
                    }
                    return items;
                }).catch(function () { return []; });
            },

            navigate: function (item) {
                if (item && item.element) {
                    // 从旧 DOM 取的条目，直接 click
                    item.element.click();
                    return;
                }
                // 从 loadBook 取的条目，通过路由跳转
                if (item && item.bookId && item.chapterNum) {
                    // ★ 全文搜索命中项（有上下文片段 + 命中词）：跳转后滚动
                    //   定位到正文命中段落并闪烁提示，而非仅落到章节开头。
                    if (item.context && item.hitTerm) {
                        var cur = (win.__bkCurrentPath || '').split('/').filter(Boolean);
                        var sameChapter = cur.length >= 2 && cur[0] === item.bookId &&
                            (parseInt(cur[1], 10) || 0) === item.chapterNum;
                        if (sameChapter) {
                            // 同章不重复导航（避免整章重渲染回顶部），直接定位
                            if (_jumpTimer) clearTimeout(_jumpTimer);
                            _jumpTimer = setTimeout(function () {
                                _scrollToSearchHit(item, 0);
                            }, 80);
                            return;
                        }
                        if (win.BKRouter && win.BKRouter.navigate) {
                            win.BKRouter.navigate(item.bookId + '/' + item.chapterNum);
                        }
                        // 跨章：导航后轮询等渲染完成再定位（防旧章 DOM 误命中）
                        if (_jumpTimer) clearTimeout(_jumpTimer);
                        _jumpTimer = setTimeout(function () {
                            _scrollToSearchHit(item, 0);
                        }, 80);
                        return;
                    }
                    if (win.BKRouter && win.BKRouter.navigate) {
                        win.BKRouter.navigate(item.bookId + '/' + item.chapterNum);
                    }
                }
            },

            /**
             * 获取章节纲目列表
             * @param {string} bookId
             * @param {number} chapterNum
             * @returns {Promise<Array<{text, level, index}>>}
             */
            getOutlines: function (bookId, chapterNum) {
                var key = _cacheKey(bookId, chapterNum);
                if (_outlineCache[key]) {
                    return Promise.resolve(_outlineCache[key]);
                }

                // 从章节数据提取，避免切章时读到旧 DOM 或懒渲染的部分正文。
                if (typeof loadBook !== 'function') return Promise.resolve([]);
                return loadBook(bookId).then(function (book) {
                    if (!book || !book.chapters) return [];
                    var chapter = null;
                    for (var i = 0; i < book.chapters.length; i++) {
                        if (book.chapters[i].number === chapterNum) {
                            chapter = book.chapters[i];
                            break;
                        }
                    }
                    if (!chapter) return [];

                    var content = chapter.content;
                    var outlines;

                    // 判断 content 类型选择提取策略
                    if (Array.isArray(content)) {
                        // Content[] 数组（导入书）
                        outlines = _extractOutlinesFromArray(content);
                    } else if (typeof content === 'string') {
                        // 纯字符串（书城书）
                        outlines = _extractOutlinesFromString(content, chapter);
                    } else {
                        outlines = [];
                    }

                    _outlineCache[key] = outlines;
                    return outlines;
                }).catch(function () { return []; });
            },

            /**
             * 跳转到章节并滚动到纲目 heading 位置
             * @param {string} bookId
             * @param {number} chapterNum
             * @param {number} outlineIndex  heading 在 querySelectorAll('.bk-heading') 中的索引
             */
            navigateOutline: function (bookId, chapterNum, outlineIndex) {
                // 1. 路由跳转到章节
                if (win.BKRouter && win.BKRouter.navigate) {
                    win.BKRouter.navigate(bookId + '/' + chapterNum);
                }
                // 2. 延迟后滚动到 heading（等待章节渲染完成）
                setTimeout(function () {
                    var contentEl = document.getElementById('chapterContent') ||
                                    document.querySelector('.bk-carousel-page .content');
                    if (!contentEl) return;

                    // 面板已关闭，但 bk-scroll-locked 可能残留（引用计数不平衡），
                    // 导致 overflow:hidden 阻止 scrollIntoView 滚动 carousel-page
                    var wasLocked = document.body.classList.contains('bk-scroll-locked');
                    if (wasLocked) {
                        document.body.classList.remove('bk-scroll-locked');
                        document.documentElement.classList.remove('bk-scroll-locked');
                    }

                    var headings = contentEl.querySelectorAll('.bk-heading');
                    if (outlineIndex >= 0 && outlineIndex < headings.length) {
                        headings[outlineIndex].scrollIntoView({ behavior: 'smooth', block: 'start' });
                    }
                }, 350);
            },

            hasSearch: function () { return true; },

            search: function (keyword) {
                var q = (keyword || '').trim().toLowerCase();
                if (!q) return Promise.resolve([]);
                var bookId = _getCurrentBookId();
                if (!bookId) return Promise.resolve([]);

                var terms = q.split(/\s+/).filter(Boolean);
                var self = this;

                // ── 阶段1：标题匹配（loadBook 数据源，不依赖旧抽屉 DOM）──
                function matchTitles() {
                    var results = [];

                    // 旧抽屉 DOM 已打开时优先（含 isActive 高亮，可即时响应）
                    var chapterItems = document.querySelectorAll('.bk-toc-chapter-item');
                    if (chapterItems.length > 0) {
                        for (var i = 0; i < chapterItems.length; i++) {
                            var el = chapterItems[i];
                            var numEl = el.querySelector('.bk-toc-chapter-num');
                            var titleEl = el.querySelector('.bk-toc-chapter-title');
                            var num = numEl ? parseInt(numEl.textContent.trim(), 10) : (i + 1);
                            var title = titleEl ? titleEl.textContent.trim() : '';
                            if (_allMatch(title.toLowerCase(), terms)) {
                                results.push({
                                    id: 'toc-' + num,
                                    title: title,
                                    num: num,
                                    depth: 0,
                                    position: i,
                                    isActive: el.classList.contains('bk-toc-current'),
                                    element: el,
                                    context: '',
                                    score: 2
                                });
                            }
                        }
                        return Promise.resolve(results);
                    }

                    // 无旧抽屉 DOM：通过 loadBook 获取章节列表做标题匹配
                    if (typeof loadBook !== 'function') return Promise.resolve(results);
                    return loadBook(bookId).then(function (book) {
                        if (!book || !book.chapters) return results;
                        var seen = {};
                        var matched = [];
                        var progress = (typeof getReadingProgress === 'function') ? getReadingProgress(bookId) : 0;
                        var chapters = book.chapters;
                        for (var j = 0; j < chapters.length; j++) {
                            var ch = chapters[j];
                            var num = ch.number || (j + 1);
                            if (seen[num]) continue;
                            seen[num] = true;
                            var title = ch.title || ('\u7b2c' + num + '\u7ae0');
                            if (_allMatch(title.toLowerCase(), terms)) {
                                matched.push({
                                    id: 'toc-' + num,
                                    title: title,
                                    num: num,
                                    depth: 0,
                                    position: j,
                                    isActive: (num === progress),
                                    context: '',
                                    score: 2,
                                    chapterNum: num,
                                    bookId: bookId
                                });
                            }
                        }
                        return results.concat(matched);
                    }).catch(function () { return results; });
                }

                // ── 阶段2：全文匹配（复用 DataManager 内容索引）──
                function matchChapters(titleResults) {
                    var DM = win.DataManager;
                    if (!DM || !DM.getContentIndexMap || !DM.loadContentIndexes) {
                        return Promise.resolve(titleResults);
                    }

                    var indexMap = DM.getContentIndexMap();
                    // 索引尚未加载：触发加载后重跑整个搜索（标题+全文）
                    if (!indexMap) {
                        return DM.loadContentIndexes().then(function () {
                            return self.search(keyword);
                        }).catch(function () {
                            return titleResults;
                        });
                    }

                    // 索引已加载但当前书无索引（未下载/未导入或索引缺失）：仅标题结果
                    var bookIdx = indexMap[bookId];
                    if (!bookIdx || !bookIdx.chapters) return Promise.resolve(titleResults);

                    var results = titleResults.slice();
                    var chapters = bookIdx.chapters;
                    for (var c = 0; c < chapters.length; c++) {
                        var ch = chapters[c];
                        var hayTitle = (ch.t || '').toLowerCase();
                        var hayContent = (ch.c || '').toLowerCase();
                        var hayCombined = hayTitle + ' ' + hayContent;
                        if (!_allMatch(hayCombined, terms)) continue;

                        // 同一章的所有正文命中逐条列出（不再按章去重）
                        var chNum = ch.n;
                        var hits = _collectSearchHits(ch.c, terms);
                        for (var h = 0; h < hits.length; h++) {
                            var hit = hits[h];
                            var ctxFrom = Math.max(0, hit.pos - 30);
                            var ctxTo = Math.min(ch.c.length, hit.pos + hit.term.length + 30);
                            var context = (ctxFrom > 0 ? '\u2026' : '') +
                                ch.c.substring(ctxFrom, ctxTo) +
                                (ctxTo < ch.c.length ? '\u2026' : '');
                            var probeEnd = Math.min(ch.c.length, hit.pos + 24);
                            var beforeStart = Math.max(0, hit.pos - 12);
                            var beforeEnd = Math.min(ch.c.length, hit.pos + hit.term.length + 4);

                            results.push({
                                id: 'toc-' + chNum + '-' + hit.pos,
                                title: ch.t || ('\u7b2c' + chNum + '\u7ae0'),
                                num: chNum,
                                depth: 0,
                                position: results.length,
                                isActive: false,
                                context: context,
                                rawTitle: ch.t || '',
                                hitTerm: hit.term,
                                hitPos: hit.pos,
                                hitProbe: ch.c.substring(hit.pos, probeEnd),
                                hitBefore: ch.c.substring(beforeStart, beforeEnd),
                                score: 1,
                                chapterNum: chNum,
                                bookId: bookId
                            });
                        }
                    }

                    // 按评分排序：标题匹配(score 2)优先
                    results.sort(function (a, b) { return (b.score || 0) - (a.score || 0); });
                    return Promise.resolve(results);
                }

                return matchTitles().then(matchChapters);
            }
        },

        // ─── 书签 ──────────────────────────────────────────────────────
        bookmark: {
            getItems: function () {
                if (!win.BKBookmark || !win.BKBookmark.getAll) return Promise.resolve([]);
                var currentBookId = _getCurrentBookId();
                return win.BKBookmark.getAll().then(function (bookmarks) {
                    return (bookmarks || []).filter(function (bm) {
                        // 仅返回当前书籍的书签（bookId 为空时兼容旧数据，保留显示）
                        return !bm.bookId || !currentBookId || bm.bookId === currentBookId;
                    }).map(function (bm) {
                        return {
                            id: bm.id,
                            title: bm.title || '未命名书签',
                            subtitle: bm.chapterNum ? '第' + bm.chapterNum + '章' : '',
                            position: bm.chapterNum || 0,
                            timestamp: bm.timestamp,
                            note: bm.note || '',
                            path: bm.path,
                            scrollY: bm.scrollY,
                            bookId: bm.bookId,
                            chapterNum: bm.chapterNum || 0  // 撤销恢复(add 快照)需要
                        };
                    });
                });
            },

            add: function (titleInfo) {
                if (!win.BKBookmark || !win.BKBookmark.addCurrent) return Promise.resolve();
                // 补充 bookTitle（如果外部未传）
                titleInfo = titleInfo || {};
                if (!titleInfo.bookTitle) {
                    titleInfo.bookTitle = (win.BKRenderer && win.BKRenderer._currentBookTitle) || '';
                }
                if (!titleInfo.chapterTitle) {
                    titleInfo.chapterTitle = (win.BKRenderer && win.BKRenderer._currentChapterTitle) || '';
                }
                return win.BKBookmark.addCurrent(titleInfo);
            },

            addFromSnapshot: function (snapshot) {
                // 从快照恢复书签（撤销删除用）
                if (!win.BKBookmark || !win.BKBookmark.addFromSnapshot) {
                    // 降级：重新添加当前页
                    return win.BK.MarkPanelAdapters.EpubAdapter.bookmark.add(snapshot);
                }
                return win.BKBookmark.addFromSnapshot(snapshot);
            },

            remove: function (id) {
                if (!win.BKBookmark || !win.BKBookmark.remove) return Promise.resolve();
                return win.BKBookmark.remove(id);
            },

            updateTitle: function (id, title) {
                if (!win.BKBookmark || !win.BKBookmark.updateTitle) return Promise.resolve();
                return win.BKBookmark.updateTitle(id, title);
            },

            updateNote: function (id, note) {
                if (!win.BKBookmark || !win.BKBookmark.updateNote) return Promise.resolve();
                return win.BKBookmark.updateNote(id, note);
            },

            navigate: function (item) {
                if (!win.BKBookmark || !win.BKBookmark.goto) return;
                win.BKBookmark.goto(item);
            },

            hasCurrentPage: function () {
                if (!win.BKBookmark || !win.BKBookmark.getAll) return Promise.resolve(false);
                return win.BKBookmark.getAll().then(function (bms) {
                    var current = win.__bkCurrentPath || '';
                    return (bms || []).some(function (bm) { return bm.path === current; });
                });
            },

            toggleCurrentPage: function (opts) {
                if (!win.BKBookmark || !win.BKBookmark.getAll || !win.BKBookmark.addCurrent || !win.BKBookmark.remove) return Promise.resolve();
                var current = win.__bkCurrentPath || '';
                return win.BKBookmark.getAll().then(function (bms) {
                    var existing = (bms || []).find(function (bm) { return bm.path === current; });
                    if (existing) {
                        return win.BKBookmark.remove(existing.id);
                    } else {
                        return win.BKBookmark.addCurrent(opts || {});
                    }
                });
            }
        },

        // ─── 标记（高亮+批注）──────────────────────────────────────────
        mark: {
            getItems: function () {
                if (!win.BKStorage || !win.BKStorage.getAllPages) return Promise.resolve([]);
                var currentBookId = _getCurrentBookId();
                return win.BKStorage.getAllPages().then(function (pages) {
                    var items = [];
                    (pages || []).forEach(function (page) {
                        // 仅加载当前书籍的标记（pageKey 格式为 "/bookId/chapterNum"，带前导 /）
                        if (currentBookId && page.key && page.key.indexOf('/' + currentBookId + '/') !== 0) return;

                        (page.highlights || []).forEach(function (hl) {
                            var type = 'highlight';
                            if (hl.underline) type = 'underline';
                            if (!hl.color && !hl.underline && hl.note) type = 'note';

                            items.push({
                                id: hl.id,
                                text: hl.text || '',
                                color: hl.color || null,
                                type: type,
                                note: hl.note || '',
                                position: page.key || 0,
                                timestamp: hl.timestamp,
                                pageKey: page.key
                            });
                        });
                    });
                    items.sort(function (a, b) {
                        var pa = String(a.position);
                        var pb = String(b.position);
                        if (pa < pb) return -1;
                        if (pa > pb) return 1;
                        return (a.timestamp || 0) - (b.timestamp || 0);
                    });
                    return items;
                });
            },

            addFromSnapshot: function (snapshot) {
                // 从快照恢复标记（撤销删除用）
                if (!win.BKStorage || !win.BKStorage.addHighlightFromSnapshot) {
                    // 降级：无操作，无法恢复
                    return Promise.resolve();
                }
                return win.BKStorage.addHighlightFromSnapshot(snapshot);
            },

            remove: function (id) {
                if (!win.BKStorage) return Promise.resolve();
                var currentBookId = _getCurrentBookId();
                return win.BKStorage.getAllPages(true).then(function (pages) {
                    var promises = [];
                    (pages || []).forEach(function (page) {
                        // 标记 ID 可能在其他书中重复，删除范围与列表保持一致。
                        if (currentBookId && page.key.indexOf('/' + currentBookId + '/') !== 0) return;
                        var removed;
                        var remaining = (page.highlights || []).filter(function (hl) {
                            if (hl.id === id) { removed = hl; return false; }
                            return true;
                        });
                        if (removed) {
                            promises.push(win.BKStorage.setPage(page.key, remaining, true).then(function () {
                                if (win.BK.SyncData) win.BK.SyncData.recordHighlightDeletion(page.key, id, removed);
                            }));
                        }
                    });
                    return Promise.all(promises);
                });
            },

            updateNote: function (id, note) {
                if (win.BKHighlight && win.BKHighlight.saveNote) {
                    win.BKHighlight.saveNote(id, note);
                    // saveNote 是异步存储的，通知 MarkPanel 刷新
                    try { document.dispatchEvent(new CustomEvent('marks-changed')); } catch (e) {}
                }
                return Promise.resolve();
            },

            navigate: function (item) {
                if (!item || !item.pageKey) return;
                // pageKey 是划线存储键，形如 "/bookId/chapterNum"（带前导斜杠，见
                // highlight-core.getPageKey）。直接传给路由会拼成 "#//..." 双斜杠
                // hash，先规范化为 "bookId/chapterNum"。
                var parts = String(item.pageKey).replace(/^\/+/, '').split('/').filter(Boolean);
                var bookId = parts[0] || '';
                var chapterNum = parseInt(parts[1] || '0', 10) || 0;

                // 兜底：pageKey 无法解析出章节号 → 仅按去斜杠后的路径跳转
                if (!bookId || !chapterNum) {
                    if (win.BKRouter && win.BKRouter.navigate) {
                        win.BKRouter.navigate(String(item.pageKey).replace(/^\/+/, ''));
                    }
                    return;
                }

                // 同章点击不重复导航：navigate 到当前章节会整章重渲染并回到
                // 顶部，反而丢失位置；直接定位到标记元素即可。
                var cur = (win.__bkCurrentPath || '').split('/').filter(Boolean);
                var sameChapter = cur.length >= 2 && cur[0] === bookId &&
                    (parseInt(cur[1], 10) || 0) === chapterNum;

                if (sameChapter) {
                    // 延迟一拍等面板关闭流程走完，再做滚动定位
                    if (_jumpTimer) clearTimeout(_jumpTimer);
                    _jumpTimer = setTimeout(function () {
                        _scrollToMark(item.id, item.text, 0, true);
                    }, 80);
                    return;
                }

                if (win.BKRouter && win.BKRouter.navigate) {
                    win.BKRouter.navigate(bookId + '/' + chapterNum);
                }
                // 跨章：导航后轮询等渲染完成，再滚动定位到标记位置
                if (_jumpTimer) clearTimeout(_jumpTimer);
                _jumpTimer = setTimeout(function () {
                    _scrollToMark(item.id, item.text, 0, false);
                }, 80);
            },

            getColors: function () {
                return ['yellow', 'green', 'blue', 'pink'];
            },

            getFilterTypes: function () {
                return [
                    { key: 'all', label: '全部' },
                    { key: 'highlight', label: '\uD83D\uDD8C高亮' },
                    { key: 'underline', label: 'U\u0332下划线' },
                    { key: 'note', label: '\uD83D\uDCDD批注' }
                ];
            },

            filterByType: function (items, type) {
                if (!type || type === 'all') return items;
                return items.filter(function (item) { return item.type === type; });
            },

            filterByColor: function (items, color) {
                if (!color || color === 'all') return items;
                return items.filter(function (item) { return item.color === color; });
            }
        }
    };
})(window);
