/**
 * MarkPanel 统一标记面板 — 主控
 * 左侧抽屉 + 3 Tab（目录|纲目|标记）+ 适配器桥接
 * - 目录：章节全称平铺（不显示字数、不内嵌纲目）
 * - 纲目：当前章节的 heading 列表（EPUB 专属；PDF 的目录本身就是大纲树，不设此 Tab）
 * - 标记：书签 + 高亮/下划线/批注 合并列表（原「书签」Tab 已并入）
 *
 * 依赖: BK.MarkUtils, BK.MarkList, BK.MarkPanelAdapters.EpubAdapter, BK.MarkPanelAdapters.PdfAdapter
 */
(function (win) {
    'use strict';
    win.BK = win.BK || {};

    var TAB_LABELS = { toc: '目录', outline: '纲目', mark: '标记' };
    var ALL_PANES = ['toc', 'outline', 'mark'];  // 全部 pane（PDF 不渲染纲目按钮，pane 保留无害）
    var LAST_TAB_KEY = 'bk_mp_last_tab';

    /** 按阅读器类型返回可用 Tab */
    function _getTabs() {
        return (MarkPanel._readerType === 'pdf') ? ['toc', 'mark'] : ['toc', 'outline', 'mark'];
    }

    var MarkPanel = {
        _drawer: null,
        _overlay: null,
        _isOpen: false,
        _activeTab: 'toc',
        _adapter: null,
        _readerType: null,  // 'epub' | 'pdf'
        _autoCloseTimer: null,
        _bookTitle: '',
        _tabsBuiltFor: '',  // Tab 栏当前对应阅读器类型（epub/pdf 切换时重建按钮）
        _dirtyTabs: { toc: true, outline: true, mark: true },
        _inBackStack: false,  // 面板是否已推入 BK.backStack（防重复 push / 双重消耗）
        _scrollCleanup: null,  // lockOverlayScroll 的 cleanup 函数
        _lastBookId: '',  // 记录最近一次面板感知的书籍 ID，用于切换书籍时重置目录/标记缓存
        _lastChapterNum: 0,  // 记录最近一次感知的章节号，用于切章后刷新目录高亮

        // ─── 公开 API ──────────────────────────────────────────────────

        /**
         * 打开面板
         * @param {string} [tab] - 指定打开的 tab: 'toc'|'outline'|'mark'（兼容旧值 'bookmark'）
         * @param {Object} [opts]
         * @param {string} [opts.filter] - 标记 Tab 预选筛选（'bookmark'|'highlight'|'all'…）
         */
        open: function (tab, opts) {
            opts = opts || {};
            var filterIntent = opts.filter || '';
            // 兼容旧入口：书签 Tab 已并入标记 Tab
            if (tab === 'bookmark') { tab = 'mark'; if (!filterIntent) filterIntent = 'bookmark'; }

            MarkPanel._detectReaderType();
            MarkPanel._getAdapter();
            // 切换书籍时重置目录/纲目/标记脏标记（避免显示上一本书的残留数据）
            MarkPanel._syncBookContext();
            MarkPanel._ensureDOM();

            // 书名：通过适配器获取（适配器内部区分 EPUB/PDF 数据源）
            MarkPanel._bookTitle = (MarkPanel._adapter && MarkPanel._adapter.getBookTitle) ? MarkPanel._adapter.getBookTitle() : '';
            MarkPanel._titleEl.textContent = MarkPanel._bookTitle || document.title || '';

            // 确定打开的 Tab（PDF 无纲目 Tab；存量持久化值 'bookmark' 归一化）
            var tabs = _getTabs();
            var targetTab = tab || localStorage.getItem(LAST_TAB_KEY) || 'toc';
            if (targetTab === 'bookmark') targetTab = 'mark';
            if (tabs.indexOf(targetTab) < 0) targetTab = 'toc';

            // 已打开且停在同一 Tab：仅同步筛选意图，不重开
            if (MarkPanel._isOpen && MarkPanel._activeTab === targetTab) {
                if (filterIntent && MarkPanel._activeFilter !== filterIntent) {
                    MarkPanel._activeFilter = filterIntent;
                    MarkPanel._renderFilterBar();
                    MarkPanel._renderMarks();
                    MarkPanel._updateMarkFooter(MarkPanel._allMarks);
                }
                return;
            }

            if (filterIntent) {
                MarkPanel._activeFilter = filterIntent;
                // 预选筛选需强制重载，否则未脏的标记 Tab 会沿用旧筛选渲染
                MarkPanel._dirtyTabs.mark = true;
            }

            MarkPanel._activeTab = targetTab;
            MarkPanel._isOpen = true;

            // 显示
            MarkPanel._drawer.classList.add('bk-mp-visible');
            MarkPanel._overlay.classList.add('bk-mp-visible');

            // 触摸穿透防护 + 点空白关闭（使用通用 lockOverlayScroll）
            if (MarkPanel._scrollCleanup) { MarkPanel._scrollCleanup(); MarkPanel._scrollCleanup = null; }
            if (win.BK && win.BK.lockOverlayScroll) {
                MarkPanel._scrollCleanup = win.BK.lockOverlayScroll(MarkPanel._overlay, function () { MarkPanel.close(); });
            }

            // 关闭旧 TOC 抽屉（EPUB 端）
            var tocDrawer = document.getElementById('bkTocDrawer');
            if (tocDrawer) tocDrawer.classList.remove('open');
            var tocOverlay = document.getElementById('bkTocOverlay');
            if (tocOverlay) tocOverlay.classList.remove('open');

            // 关闭 PDF 旧抽屉
            MarkPanel._closePdfDrawers();

            // 推入 backStack（系统返回键关闭面板）
            // 注意：正确挂载点是 win.BK.backStack（back-stack.js），不是 win.BKBackStack
            if (!MarkPanel._inBackStack && win.BK.backStack && win.BK.backStack.push) {
                MarkPanel._inBackStack = true;
                win.BK.backStack.push(function () {
                    MarkPanel._inBackStack = false;  // 先复位标志再关，防 close 内重复 discard
                    MarkPanel.close();
                });
            }

            // ESC 键关闭
            document.addEventListener('keydown', MarkPanel._onEsc);

            // 切换 Tab 并加载数据
            MarkPanel._switchTab(targetTab);
        },

        /**
         * 关闭面板
         * @param {Object} [opts]
         * @param {boolean} [opts.navigate] - 跳转后关闭时传 true：仅弹回调（silentPop），
         *   不消耗历史条目（路由 navigate 已接管历史）；主动关闭则 discard 消耗条目
         */
        close: function (opts) {
            if (!MarkPanel._isOpen) return;
            MarkPanel._isOpen = false;

            if (MarkPanel._drawer) MarkPanel._drawer.classList.remove('bk-mp-visible');
            if (MarkPanel._overlay) MarkPanel._overlay.classList.remove('bk-mp-visible');

            // 释放滚动锁定
            if (MarkPanel._scrollCleanup) { MarkPanel._scrollCleanup(); MarkPanel._scrollCleanup = null; }

            document.removeEventListener('keydown', MarkPanel._onEsc);

            if (MarkPanel._autoCloseTimer) {
                clearTimeout(MarkPanel._autoCloseTimer);
                MarkPanel._autoCloseTimer = null;
            }

            // 退出 backStack
            // - 返回键路径：push 回调已先复位 _inBackStack，此处不成立，不会重复操作
            // - 主动关闭（遮罩/ESC/autoClose/toggle/互斥）→ discard()：弹回调并消耗历史条目，
            //   避免留孤儿条目导致下次按返回键误触 fallback（退出阅读页）
            // - 跳转后关闭 → opts.navigate + silentPop()：仅弹回调，历史已由路由接管
            if (MarkPanel._inBackStack && win.BK.backStack) {
                MarkPanel._inBackStack = false;
                if (opts && opts.navigate && win.BK.backStack.silentPop) {
                    win.BK.backStack.silentPop();
                } else if (win.BK.backStack.discard) {
                    win.BK.backStack.discard();
                }
            }
        },

        /**
         * 切换打开/关闭
         */
        toggle: function (tab, opts) {
            if (MarkPanel._isOpen) {
                MarkPanel.close();
            } else {
                MarkPanel.open(tab, opts);
            }
        },

        /**
         * 监听外部标记变更
         */
        refresh: function () {
            // 无论面板是否打开，都标记相关 Tab 为脏
            // 这样下次打开面板或切换 Tab 时会重新加载数据
            MarkPanel._dirtyTabs.mark = true;
            if (!MarkPanel._isOpen) return;
            MarkPanel._loadTabData(MarkPanel._activeTab);
        },

        // ─── 内部方法 ──────────────────────────────────────────────────

        _detectReaderType: function () {
            // 判断当前是否在 PDF 阅读模式
            // BKPdf._internal 在 EPUB 页也存在（JS 文件都加载了），但不能仅凭其存在判断
            // 可靠方式：state.currentBookId() 返回非空值 → 正在阅读 PDF
            var internal = win.BKPdf && win.BKPdf._internal;
            var state = internal && internal.state;
            var isPdf = state && typeof state.currentBookId === 'function' && state.currentBookId();
            MarkPanel._readerType = isPdf ? 'pdf' : 'epub';
        },

        _getAdapter: function () {
            var adapters = win.BK.MarkPanelAdapters || {};
            MarkPanel._adapter = (MarkPanel._readerType === 'pdf')
                ? adapters.PdfAdapter
                : adapters.EpubAdapter;
        },

        /**
         * 获取当前阅读的书籍 ID（EPUB：__bkCurrentPath 首段；PDF：由适配器状态决定）。
         * 若无法确定返回空串。
         */
        _getCurrentBookId: function () {
            var path = win.__bkCurrentPath || '';
            var parts = path.split('/').filter(Boolean);
            return parts[0] || '';
        },

        /**
         * 检测书籍是否已切换（相对上一次面板感知的书籍）。
         * 切换时重置目录(toc)/纲目(outline)/标记(mark)脏标记，确保下次加载的是新书数据，
         * 避免连续切换书籍查看目录时显示上一本书的残留内容。
         * 返回 true 表示书籍发生变化并已重置；false 表示无变化或无法判断。
         */
        _syncBookContext: function () {
            var bookId = MarkPanel._getCurrentBookId();
            if (!bookId) return false;
            if (bookId === MarkPanel._lastBookId) return false;
            MarkPanel._lastBookId = bookId;
            MarkPanel._lastChapterNum = 0;  // 切书后章节感知重置
            // 书籍切换：目录/纲目/标记均为新书数据，强制重新加载
            MarkPanel._dirtyTabs.toc = true;
            MarkPanel._dirtyTabs.outline = true;
            MarkPanel._dirtyTabs.mark = true;
            // 清空纲目缓存（适配器内部）
            if (MarkPanel._adapter && MarkPanel._adapter.clearOutlineCache) {
                MarkPanel._adapter.clearOutlineCache();
            }
            return true;
        },

        _ensureDOM: function () {
            if (MarkPanel._drawer) {
                // 已建 DOM：阅读器类型变化时重建 Tab 栏（EPUB↔PDF 可用 Tab 不同）
                MarkPanel._renderTabBar();
                return;
            }

            // Overlay（触摸穿透防护 + 点空白关闭统一由 lockOverlayScroll 处理）
            MarkPanel._overlay = document.createElement('div');
            MarkPanel._overlay.className = 'bk-mp-overlay';
            // 桌面端：点击遮罩区域关闭
            MarkPanel._overlay.addEventListener('click', function (e) {
                if (e.target === MarkPanel._overlay) MarkPanel.close();
            });
            document.body.appendChild(MarkPanel._overlay);

            // Drawer
            MarkPanel._drawer = document.createElement('div');
            MarkPanel._drawer.className = 'bk-mp-drawer';

            // Header
            var header = document.createElement('div');
            header.className = 'bk-mp-header';

            var titleEl = document.createElement('div');
            titleEl.className = 'bk-mp-header-title';
            titleEl.id = 'bk-mp-title';
            MarkPanel._titleEl = titleEl;

            header.appendChild(titleEl);
            // 不添加关闭按钮，用户可通过点击遮罩层或滑动关闭
            MarkPanel._drawer.appendChild(header);

            // Tab 栏（按钮由 _renderTabBar 按阅读器类型动态填充）
            var tabs = document.createElement('div');
            tabs.className = 'bk-mp-tabs';
            MarkPanel._drawer.appendChild(tabs);

            // 搜索框（目录 Tab）
            var search = document.createElement('div');
            search.className = 'bk-mp-search';
            search.id = 'bk-mp-search';
            var searchWrap = document.createElement('div');
            searchWrap.className = 'bk-mp-search-wrap';
            // 搜索图标
            var searchIcon = document.createElement('span');
            searchIcon.className = 'bk-mp-search-icon';
            searchIcon.innerHTML = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="7" cy="7" r="5"></circle><path d="m11 11 3 3"></path></svg>';
            searchWrap.appendChild(searchIcon);
            var searchInput = document.createElement('input');
            searchInput.className = 'bk-mp-search-input';
            searchInput.placeholder = '搜索章节或正文…';
            searchInput.addEventListener('input', win.BK.MarkUtils.debounce(function () {
                MarkPanel._onTocSearch(searchInput.value);
            }, 200));
            searchWrap.appendChild(searchInput);
            // 清除按钮
            var searchClear = document.createElement('button');
            searchClear.className = 'bk-mp-search-clear';
            searchClear.type = 'button';
            searchClear.setAttribute('aria-label', '清除搜索');
            searchClear.innerHTML = '×';
            searchClear.addEventListener('click', function () {
                searchInput.value = '';
                searchClear.classList.remove('bk-mp-visible');
                MarkPanel._onTocSearch('');
                searchInput.focus();
            });
            searchWrap.appendChild(searchClear);
            search.appendChild(searchWrap);
            // 搜索结果计数
            var searchCount = document.createElement('div');
            searchCount.className = 'bk-mp-search-count';
            search.appendChild(searchCount);
            MarkPanel._searchEl = search;
            MarkPanel._searchInput = searchInput;
            MarkPanel._searchClear = searchClear;
            MarkPanel._searchCount = searchCount;
            MarkPanel._drawer.appendChild(search);

            // 筛选栏（标记 Tab）— 容器，内容由 _renderFilterBar 动态填充
            var filter = document.createElement('div');
            filter.className = 'bk-mp-filter';
            filter.id = 'bk-mp-filter';
            MarkPanel._filterEl = filter;
            MarkPanel._activeFilter = 'all';
            MarkPanel._drawer.appendChild(filter);

            // Content Area
            var content = document.createElement('div');
            content.className = 'bk-mp-content';

            // 三个 Tab Pane（目录/纲目/标记；PDF 不渲染纲目按钮，pane 保留无害）
            ALL_PANES.forEach(function (tabId) {
                var pane = document.createElement('div');
                pane.className = 'bk-mp-tab-pane';
                pane.id = 'bk-mp-pane-' + tabId;
                content.appendChild(pane);
            });

            MarkPanel._drawer.appendChild(content);
            MarkPanel._contentEl = content;

            // Footer
            var footer = document.createElement('div');
            footer.className = 'bk-mp-footer';
            footer.id = 'bk-mp-footer';
            MarkPanel._footerEl = footer;
            MarkPanel._drawer.appendChild(footer);

            document.body.appendChild(MarkPanel._drawer);

            // Tab 栏按阅读器类型渲染（EPUB：目录|纲目|标记；PDF：目录|标记）
            MarkPanel._renderTabBar();
        },

        /**
         * 按阅读器类型渲染 Tab 按钮（epub/pdf 切换时重建）
         */
        _renderTabBar: function () {
            var tabsEl = MarkPanel._drawer && MarkPanel._drawer.querySelector('.bk-mp-tabs');
            if (!tabsEl) return;
            var buildFor = MarkPanel._readerType || 'epub';
            if (MarkPanel._tabsBuiltFor === buildFor) return;
            MarkPanel._tabsBuiltFor = buildFor;
            tabsEl.innerHTML = '';
            _getTabs().forEach(function (tabId) {
                var btn = document.createElement('button');
                btn.className = 'bk-mp-tab-btn';
                btn.setAttribute('data-tab', tabId);
                btn.textContent = TAB_LABELS[tabId];
                btn.addEventListener('click', function () { MarkPanel._switchTab(tabId); });
                tabsEl.appendChild(btn);
            });
        },

        _switchTab: function (tabId) {
            MarkPanel._activeTab = tabId;
            localStorage.setItem(LAST_TAB_KEY, tabId);

            // 更新 Tab 按钮样式
            var tabBtns = MarkPanel._drawer.querySelectorAll('.bk-mp-tab-btn');
            tabBtns.forEach(function (btn) {
                btn.classList.toggle('active', btn.getAttribute('data-tab') === tabId);
            });

            // 切换 Pane 显示
            ALL_PANES.forEach(function (t) {
                var pane = document.getElementById('bk-mp-pane-' + t);
                if (pane) pane.classList.toggle('active', t === tabId);
            });

            // 搜索框只在目录 Tab 显示
            MarkPanel._searchEl.style.display = (tabId === 'toc') ? 'block' : 'none';

            // 筛选栏只在标记 Tab 显示
            MarkPanel._filterEl.style.display = (tabId === 'mark') ? 'flex' : 'none';

            // Footer 只在标记 Tab 显示（书签已并入，统计 + 添加书签按钮）
            MarkPanel._footerEl.style.display = (tabId === 'mark') ? 'flex' : 'none';

            // 加载数据（仅在脏标记为 true 时加载）
            MarkPanel._loadTabData(tabId);
        },

        _loadTabData: function (tabId) {
            if (!MarkPanel._adapter) return;
            // 跳过已加载且未脏的 Tab
            if (!MarkPanel._dirtyTabs[tabId]) return;
            MarkPanel._dirtyTabs[tabId] = false;

            if (tabId === 'toc') {
                MarkPanel._loadToc();
            } else if (tabId === 'outline') {
                MarkPanel._loadOutlineTab();
            } else if (tabId === 'mark') {
                MarkPanel._loadMarks();
            }
        },

        /**
         * 标记某个 Tab 数据已过期，下次切换时重新加载
         */
        markDirty: function (tabId) {
            if (tabId) {
                MarkPanel._dirtyTabs[tabId] = true;
            } else {
                // 无参数时全部标记脏
                MarkPanel._dirtyTabs = { toc: true, outline: true, mark: true };
            }
        },

        // ─── 目录 Tab ──────────────────────────────────────────────────

        _loadToc: function () {
            var adapter = MarkPanel._adapter.toc;
            var pane = document.getElementById('bk-mp-pane-toc');
            if (!pane || !adapter) return;

            // 搜索框有值时恢复搜索结果（面板关闭再打开场景）
            if (MarkPanel._searchInput && MarkPanel._searchInput.value.trim()) {
                MarkPanel._onTocSearch(MarkPanel._searchInput.value);
                return;
            }

            adapter.getItems().then(function (items) {
                pane.innerHTML = '';

                if (!items || items.length === 0) {
                    pane.innerHTML = '<div class="bk-mp-empty">暂无目录</div>';
                    return;
                }

                if (MarkPanel._readerType === 'pdf') {
                    MarkPanel._renderPdfToc(pane, items);
                } else {
                    MarkPanel._renderEpubToc(pane, items);
                }
            });
        },

        /**
         * 纲目 Tab：加载当前章节的 heading 列表（层级缩进、当前阅读处高亮）。
         * 纲目不再内嵌在目录列表中，独立成页签。
         */
        _loadOutlineTab: function () {
            var pane = document.getElementById('bk-mp-pane-outline');
            if (!pane) return;
            var adapter = MarkPanel._adapter.toc;
            if (!adapter || !adapter.getOutlines) {
                pane.innerHTML = '<div class="bk-mp-empty">当前阅读器不支持纲目</div>';
                return;
            }

            var bookId = MarkPanel._getCurrentBookId();
            var pathParts = (win.__bkCurrentPath || '').split('/').filter(Boolean);
            var chNum = pathParts.length >= 2 ? parseInt(pathParts[1], 10) : 0;
            if (!bookId || !chNum) {
                pane.innerHTML = '<div class="bk-mp-empty">进入章节后可查看纲目</div>';
                return;
            }

            // 章节标题：渲染器已维护当前章标题（切章时同步更新）
            var chTitle = (MarkPanel._readerType === 'epub' && win.BKRenderer && win.BKRenderer._currentChapterTitle) || '';
            pane.innerHTML = '<div class="bk-mp-toc-loading-hint">加载中</div>';

            adapter.getOutlines(bookId, chNum).then(function (outlines) {
                pane.innerHTML = '';

                // 头部：当前章节信息
                var header = document.createElement('div');
                header.className = 'bk-mp-outline-header';
                var numEl = document.createElement('div');
                numEl.className = 'bk-mp-outline-chapter';
                numEl.textContent = '第 ' + chNum + ' 章';
                header.appendChild(numEl);
                if (chTitle) {
                    var titleEl = document.createElement('div');
                    titleEl.className = 'bk-mp-outline-title';
                    titleEl.textContent = chTitle;
                    header.appendChild(titleEl);
                }
                pane.appendChild(header);

                if (!outlines || outlines.length === 0) {
                    var empty = document.createElement('div');
                    empty.className = 'bk-mp-empty';
                    empty.textContent = '本章无纲目';
                    pane.appendChild(empty);
                    return;
                }

                var list = document.createElement('ul');
                list.className = 'bk-mp-outline-list';

                outlines.forEach(function (outline) {
                    var li = document.createElement('li');
                    li.className = 'bk-mp-outline-item';
                    li.setAttribute('data-outline-index', outline.index);
                    li.setAttribute('data-outline-level', outline.level);
                    li.style.paddingLeft = (14 + (outline.level - 1) * 14) + 'px';

                    var dot = document.createElement('span');
                    dot.className = 'bk-mp-outline-dot';
                    dot.textContent = '\u00b7';

                    var text = document.createElement('span');
                    text.className = 'bk-mp-outline-text';
                    text.textContent = outline.text;

                    li.appendChild(dot);
                    li.appendChild(text);

                    li.addEventListener('click', function () {
                        if (adapter.navigateOutline) adapter.navigateOutline(bookId, chNum, outline.index);
                        MarkPanel.close({ navigate: true });
                    });

                    list.appendChild(li);
                });

                pane.appendChild(list);

                // ★ 高亮当前阅读位置对应的纲目，并滚动到可见。
                MarkPanel._highlightCurrentOutlineItem(pane);
                var currentItem = pane.querySelector('.bk-mp-outline-item.is-current');
                if (currentItem) {
                    setTimeout(function () {
                        currentItem.scrollIntoView({ block: 'center', behavior: 'auto' });
                    }, 50);
                }
            }).catch(function () {
                pane.innerHTML = '<div class="bk-mp-empty">纲目加载失败</div>';
            });
        },

        /**
         * 按阅读位置高亮纲目列表中的当前条目。
         * 阅读容器内最后一个越过视口上部（top <= 96px）的标题即当前所在纲目；
         * 优先按标题文本匹配；纲目列表完整时（非懒渲染部分渲染）可按索引兑底。
         * @param {HTMLElement} pane 纲目 pane
         */
        _highlightCurrentOutlineItem: function (pane) {
            if (!pane || MarkPanel._readerType !== 'epub') return;
            var contentEl = document.getElementById('chapterContent');
            if (!contentEl) return;
            var headings = contentEl.querySelectorAll('.bk-heading');
            var items = pane.querySelectorAll('.bk-mp-outline-item');
            if (!items.length || !headings.length) return;

            var activeHeading = null;
            var activeIndex = -1;
            for (var i = 0; i < headings.length; i++) {
                if (headings[i].getBoundingClientRect().top <= 96) {
                    activeHeading = headings[i];
                    activeIndex = i;
                } else {
                    break;
                }
            }
            if (!activeHeading && headings.length) {
                // 章节顶部（尚未滚过任何标题）：当前即第一个纲目
                activeHeading = headings[0];
                activeIndex = 0;
            }

            var activeText = activeHeading ? activeHeading.textContent.replace(/\s+/g, ' ').trim() : '';
            var hasCompleteHeadingList = headings.length === items.length;
            var currentItem = null;
            for (var j = 0; j < items.length; j++) {
                var textEl = items[j].querySelector('.bk-mp-outline-text');
                var itemText = textEl ? textEl.textContent.replace(/\s+/g, ' ').trim() : '';
                if (activeText && itemText === activeText) {
                    currentItem = items[j];
                    break;
                }
            }
            if (!currentItem && hasCompleteHeadingList && activeIndex >= 0) {
                for (var m = 0; m < items.length; m++) {
                    if (parseInt(items[m].getAttribute('data-outline-index'), 10) === activeIndex) {
                        currentItem = items[m];
                        break;
                    }
                }
            }

            for (var k = 0; k < items.length; k++) {
                var isCurrent = items[k] === currentItem;
                items[k].classList.toggle('is-current', isCurrent);
                if (isCurrent) items[k].setAttribute('aria-current', 'location');
                else items[k].removeAttribute('aria-current');
            }
        },

        _renderEpubToc: function (pane, items) {
            var ul = document.createElement('ul');
            ul.className = 'bk-mp-toc-list';

            // 全书汇总行（章数；搜索结果视图不显示汇总）
            if (!MarkPanel._searchQuery) {
                if (items.length > 0) {
                    var summary = document.createElement('div');
                    summary.className = 'bk-mp-toc-summary';
                    summary.textContent = items.length + ' 章';
                    pane.appendChild(summary);
                }
            }

            items.forEach(function (item, idx) {
                var li = document.createElement('li');
                li.className = 'bk-mp-toc-item-wrapper';

                // 章节行（标题全称多行换行显示，不显示字数）
                var row = document.createElement('div');
                row.className = 'bk-mp-toc-item';
                if (item.isActive) row.classList.add('bk-mp-toc-current');

                var num = document.createElement('span');
                num.className = 'bk-mp-toc-num';
                num.textContent = item.num || (idx + 1);

                var title = document.createElement('span');
                title.className = 'bk-mp-toc-title';
                title.textContent = item.title;

                row.appendChild(num);
                row.appendChild(title);
                li.appendChild(row);

                // 搜索上下文片段（全文搜索结果才有）
                if (item.context) {
                    var ctx = document.createElement('div');
                    ctx.className = 'bk-mp-toc-context';
                    ctx.innerHTML = MarkPanel._highlightContext(item.context, MarkPanel._searchQuery);
                    li.appendChild(ctx);
                }

                // 点击章节行 → 跳转
                row.addEventListener('click', function () {
                    MarkPanel._adapter.toc.navigate(item);
                    MarkPanel.close({ navigate: true });
                });

                ul.appendChild(li);
            });

            pane.appendChild(ul);
        },

        _renderPdfToc: function (pane, items) {
            var ul = document.createElement('ul');
            ul.className = 'bk-mp-toc-tree';

            // 简单平铺（flat items），通过 depth 缩进
            items.forEach(function (item) {
                var li = document.createElement('li');
                li.className = 'bk-mp-toc-tree-item';

                var row = document.createElement('div');
                row.className = 'bk-mp-toc-tree-row';
                row.style.paddingLeft = (16 + item.depth * 16) + 'px';

                var toggle = document.createElement('button');
                toggle.className = 'bk-mp-toc-tree-toggle';
                toggle.textContent = item.hasChildren ? '▾' : '';

                var title = document.createElement('span');
                title.className = 'bk-mp-toc-tree-title';
                title.textContent = item.title;

                var page = document.createElement('span');
                page.className = 'bk-mp-toc-tree-page';
                if (item.position) page.textContent = item.position;

                row.appendChild(toggle);
                row.appendChild(title);
                row.appendChild(page);
                li.appendChild(row);

                row.addEventListener('click', function () {
                    MarkPanel._adapter.toc.navigate(item);
                    MarkPanel.close({ navigate: true });
                    // 跳转后延迟刷新目录高亮
                    setTimeout(function () { MarkPanel.markDirty('toc'); MarkPanel._loadTabData('toc'); }, 300);
                });

                ul.appendChild(li);
            });

            pane.appendChild(ul);
        },

        _onTocSearch: function (keyword) {
            if (MarkPanel._readerType !== 'epub') return;
            var pane = document.getElementById('bk-mp-pane-toc');
            if (!pane) return;

            MarkPanel._searchQuery = keyword || '';

            // 清除按钮显示/隐藏
            if (MarkPanel._searchClear) {
                if (keyword && keyword.trim()) {
                    MarkPanel._searchClear.classList.add('bk-mp-visible');
                } else {
                    MarkPanel._searchClear.classList.remove('bk-mp-visible');
                }
            }
            // 隐藏结果计数（搜索中暂不显示）
            if (MarkPanel._searchCount) {
                MarkPanel._searchCount.classList.remove('bk-mp-visible');
            }

            // 空关键词：恢复完整目录
            if (!keyword || !keyword.trim()) {
                MarkPanel._loadToc();
                return;
            }

            // 搜索可能触发内容索引异步加载（首次搜索），search() 返回 Promise
            var result = MarkPanel._adapter.toc.search(keyword);
            if (result && typeof result.then === 'function') {
                // 加载中提示
                pane.innerHTML = '<div class="bk-mp-toc-loading-hint">\u641c\u7d22\u4e2d</div>';
                result.then(function (items) {
                    // 关键词可能已变化，仅处理仍匹配的搜索结果
                    if (MarkPanel._searchQuery !== keyword) return;
                    MarkPanel._renderTocSearchResult(pane, items);
                });
                return;
            }
            MarkPanel._renderTocSearchResult(pane, result);
        },

        _renderTocSearchResult: function (pane, items) {
            pane.innerHTML = '';

            // 显示搜索结果计数
            if (MarkPanel._searchCount) {
                var count = (items && items.length) || 0;
                MarkPanel._searchCount.textContent = count > 0 ? ('共 ' + count + ' 条结果') : '无匹配结果';
                MarkPanel._searchCount.classList.add('bk-mp-visible');
            }

            if (!items || items.length === 0) {
                pane.innerHTML = '<div class="bk-mp-empty">\u65e0\u5339\u914d\u7ae0\u8282</div>';
                return;
            }

            MarkPanel._renderEpubToc(pane, items);
        },

        // ─── 搜索高亮辅助 ──────────────────────────────────────────────

        _highlightContext: function (text, query) {
            if (!query || !query.trim()) return MarkPanel._escText(text);
            // 先转义文本，再转义每个关键词后匹配（避免关键词匹配到 HTML 实体内部）
            var html = MarkPanel._escText(text);
            var terms = query.trim().split(/\s+/).filter(Boolean);
            for (var i = 0; i < terms.length; i++) {
                var escapedTerm = MarkPanel._escText(terms[i]);
                var re = new RegExp('(' + MarkPanel._escRe(escapedTerm) + ')', 'gi');
                html = html.replace(re, '<span class="bk-mp-toc-hl">$1</span>');
            }
            return html;
        },

        /** HTML 转义（与 search.js 的 esc 一致） */
        _escText: function (s) {
            return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        },

        /** 正则转义（与 search.js 的 escRe 一致） */
        _escRe: function (s) {
            return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        },

        _showBookmarkEditMenu: function (item) {
            var menu = document.createElement('div');
            menu.className = 'bk-mp-edit-overlay';
            menu.addEventListener('click', function (e) {
                if (e.target === menu) menu.remove();
            });

            var dialog = document.createElement('div');
            dialog.className = 'bk-mp-edit-dialog';

            var header = document.createElement('div');
            header.className = 'bk-mp-edit-header';
            header.textContent = '编辑书签';
            dialog.appendChild(header);

            var body = document.createElement('div');
            body.className = 'bk-mp-edit-body';

            // 标题输入
            var titleLabel = document.createElement('div');
            titleLabel.style.cssText = 'font-size:var(--text-sm);color:var(--text-muted);margin-bottom:4px;';
            titleLabel.textContent = '标题';
            body.appendChild(titleLabel);

            var titleInput = document.createElement('input');
            titleInput.className = 'bk-mp-edit-input';
            titleInput.value = item.title || '';
            body.appendChild(titleInput);

            // 批注输入
            var noteLabel = document.createElement('div');
            noteLabel.style.cssText = 'font-size:var(--text-sm);color:var(--text-muted);margin:12px 0 4px;';
            noteLabel.textContent = '批注';
            body.appendChild(noteLabel);

            var noteInput = document.createElement('textarea');
            noteInput.className = 'bk-mp-edit-input';
            noteInput.value = item.note || '';
            body.appendChild(noteInput);

            dialog.appendChild(body);

            // 操作按钮
            var actions = document.createElement('div');
            actions.className = 'bk-mp-edit-actions';

            var cancelBtn = document.createElement('button');
            cancelBtn.className = 'bk-mp-edit-btn';
            cancelBtn.textContent = '取消';
            cancelBtn.addEventListener('click', function () { menu.remove(); });

            var deleteBtn = document.createElement('button');
            deleteBtn.className = 'bk-mp-edit-btn bk-mp-edit-destructive';
            deleteBtn.textContent = '删除';
            deleteBtn.addEventListener('click', function () {
                var snapshot = Object.assign({}, item);
                MarkPanel._adapter.bookmark.remove(item.id).then(function () {
                    menu.remove();
                    MarkPanel._fireMarksChanged();
                    MarkPanel._loadMarks();
                    win.BK.MarkList.showUndoToast('书签已删除', function () {
                        (MarkPanel._adapter.bookmark.addFromSnapshot || MarkPanel._adapter.bookmark.add)(snapshot).then(function () {
                            MarkPanel._fireMarksChanged();
                            MarkPanel._loadMarks();
                        });
                    });
                });
            });

            var saveBtn = document.createElement('button');
            saveBtn.className = 'bk-mp-edit-btn';
            saveBtn.textContent = '保存';
            saveBtn.style.fontWeight = '600';
            saveBtn.addEventListener('click', function () {
                var newTitle = titleInput.value.trim();
                var newNote = noteInput.value.trim();
                var p = Promise.resolve();
                if (newTitle !== item.title) {
                    p = MarkPanel._adapter.bookmark.updateTitle(item.id, newTitle);
                }
                p.then(function () {
                    if (newNote !== (item.note || '')) {
                        return MarkPanel._adapter.bookmark.updateNote(item.id, newNote);
                    }
                }).then(function () {
                    menu.remove();
                    MarkPanel._fireMarksChanged();
                    MarkPanel._loadMarks();
                });
            });

            actions.appendChild(cancelBtn);
            actions.appendChild(deleteBtn);
            actions.appendChild(saveBtn);
            dialog.appendChild(actions);

            menu.appendChild(dialog);
            document.body.appendChild(menu);

            titleInput.focus();
        },

        // ─── 标记 Tab（书签 + 高亮/下划线/批注 合并列表）──────────────

        _loadMarks: function () {
            var pane = document.getElementById('bk-mp-pane-mark');
            if (!pane) return;
            var markAdapter = MarkPanel._adapter.mark;
            if (!markAdapter) return;

            // 根据适配器动态渲染筛选栏（已注入「书签」筛选）
            MarkPanel._renderFilterBar();

            // 合并加载：标记 + 书签（书签已并入标记 Tab）
            var bmAdapter = MarkPanel._adapter.bookmark;
            var pMarks = markAdapter.getItems();
            var pBookmarks = (bmAdapter && bmAdapter.getItems) ? bmAdapter.getItems() : Promise.resolve([]);
            Promise.all([pMarks, pBookmarks]).then(function (results) {
                var marks = (results[0] || []).map(function (m) {
                    m.kind = 'mark';
                    return m;
                });
                var bookmarks = (results[1] || []).map(function (b) {
                    b.kind = 'bookmark';
                    b.type = 'bookmark';  // 筛选 + 类型标签
                    return b;
                });
                MarkPanel._allMarks = marks.concat(bookmarks);
                // 按章节/页码升序，同级按时间升序（与原两个 Tab 的阅读序一致）
                MarkPanel._allMarks.sort(function (a, b) {
                    var pa = MarkPanel._markPosKey(a);
                    var pb = MarkPanel._markPosKey(b);
                    if (pa !== pb) return pa - pb;
                    return (a.timestamp || 0) - (b.timestamp || 0);
                });
                MarkPanel._renderMarks();
                MarkPanel._updateMarkFooter(MarkPanel._allMarks);
            });
        },

        /** 合并列表排序键：章节号（EPUB）或页码（PDF） */
        _markPosKey: function (item) {
            var p = item.position;
            if (typeof p === 'number' && isFinite(p)) return p;
            var s = String(p == null ? '' : p).trim();
            if (/^\d+$/.test(s)) return parseInt(s, 10);
            var parts = s.replace(/^\/+/, '').split('/').filter(Boolean);
            if (parts.length >= 2) {
                var ch = parseInt(parts[1], 10);
                if (!isNaN(ch)) return ch;
            }
            return 0;
        },

        /**
         * 根据适配器返回的 getFilterTypes() 动态渲染筛选栏，并注入「书签」筛选。
         * EPUB 无删除线，PDF 有删除线；书签已并入本 Tab。
         */
        _renderFilterBar: function () {
            var filter = MarkPanel._filterEl;
            if (!filter) return;
            var adapter = MarkPanel._adapter && MarkPanel._adapter.mark;
            if (!adapter || !adapter.getFilterTypes) return;

            var filterTypes = adapter.getFilterTypes();
            // 书签已并入标记 Tab：注入「书签」筛选（插在「全部」之后）
            if (MarkPanel._adapter.bookmark && MarkPanel._adapter.bookmark.getItems) {
                var withBm = filterTypes.slice();
                var allIdx = -1;
                for (var fi = 0; fi < withBm.length; fi++) {
                    if (withBm[fi].key === 'all') { allIdx = fi; break; }
                }
                withBm.splice(allIdx + 1, 0, { key: 'bookmark', label: '\uD83D\uDCCD书签' });
                filterTypes = withBm;
            }
            filter.innerHTML = '';

            filterTypes.forEach(function (ft) {
                var tag = document.createElement('span');
                tag.className = 'bk-mp-filter-tag' + (ft.key === MarkPanel._activeFilter ? ' active' : '');
                tag.setAttribute('data-filter', ft.key);
                tag.textContent = ft.label;
                tag.addEventListener('click', function () {
                    MarkPanel._activeFilter = ft.key;
                    filter.querySelectorAll('.bk-mp-filter-tag').forEach(function (t) { t.classList.remove('active'); });
                    tag.classList.add('active');
                    MarkPanel._renderMarks();
                });
                filter.appendChild(tag);
            });
        },

        _renderMarks: function () {
            var pane = document.getElementById('bk-mp-pane-mark');
            if (!pane) return;

            var adapter = MarkPanel._adapter.mark;
            var bmAdapter = MarkPanel._adapter.bookmark;
            var items = MarkPanel._allMarks || [];

            // 按筛选类型过滤
            if (MarkPanel._activeFilter && MarkPanel._activeFilter !== 'all') {
                items = adapter.filterByType(items, MarkPanel._activeFilter);
            }

            win.BK.MarkList.render(pane, items, {
                showColorBar: true,
                emptyText: (MarkPanel._activeFilter === 'bookmark') ? '暂无书签' : '暂无标记',
                onNavigate: function (item) {
                    var itemAdapter = (item.kind === 'bookmark') ? bmAdapter : adapter;
                    itemAdapter.navigate(item);
                    MarkPanel.close({ navigate: true });
                },
                onDelete: function (item, li) {
                    if (li._deleting) return;
                    li._deleting = true;
                    var snapshot = Object.assign({}, item);
                    var isBm = item.kind === 'bookmark';
                    var itemAdapter = isBm ? bmAdapter : adapter;
                    itemAdapter.remove(item.id).then(function () {
                        win.BK.MarkList.removeItem(li);
                        // 从缓存中移除
                        MarkPanel._allMarks = (MarkPanel._allMarks || []).filter(function (m) {
                            return !(m.id === item.id && m.kind === item.kind);
                        });
                        // 延迟触发全局刷新，避免截断删除动画
                        setTimeout(function () {
                            MarkPanel._fireMarksChanged();
                            MarkPanel._updateMarkFooter(MarkPanel._allMarks);
                        }, 280);
                        win.BK.MarkList.showUndoToast(isBm ? '书签已删除' : '标记已删除', function () {
                            // 撤销：重新添加
                            (itemAdapter.addFromSnapshot || itemAdapter.add)(snapshot).then(function () {
                                MarkPanel._fireMarksChanged();
                                MarkPanel._loadMarks();
                            });
                        });
                    });
                },
                onEdit: function (item) {
                    if (item.kind === 'bookmark') {
                        MarkPanel._showBookmarkEditMenu(item);
                    } else {
                        MarkPanel._showMarkEditMenu(item);
                    }
                }
            });
        },

        /**
         * 标记 Tab 页脚：统计（含书签/批注数）+ 添加/移除当前页书签按钮（书签已并入）。
         */
        _updateMarkFooter: function (items) {
            var footer = MarkPanel._footerEl;
            if (!footer) return;

            var total = (items || []).length;
            var bmCount = (items || []).filter(function (m) { return m.type === 'bookmark'; }).length;
            var noteCount = (items || []).filter(function (m) { return m.note; }).length;

            footer.innerHTML = '';
            var stats = document.createElement('span');
            stats.className = 'bk-mp-stats';
            stats.textContent = '共 ' + total + ' 条' +
                (bmCount > 0 ? (' · 书签 ' + bmCount) : '') +
                (noteCount > 0 ? (' · 批注 ' + noteCount) : '');
            footer.appendChild(stats);

            var bmAdapter = MarkPanel._adapter && MarkPanel._adapter.bookmark;
            if (!bmAdapter || !bmAdapter.hasCurrentPage) return;
            bmAdapter.hasCurrentPage().then(function (hasBookmark) {
                var btn = document.createElement('button');
                btn.className = 'bk-mp-add-btn' + (hasBookmark ? ' bk-mp-add-active' : '');
                btn.textContent = hasBookmark ? '移除当前页书签' : '添加当前页书签';
                btn.addEventListener('click', function () {
                    MarkPanel._onFooterBookmarkToggle(hasBookmark);
                });
                footer.appendChild(btn);
            });
        },

        /** 页脚书签按钮：添加/移除（带撤销）当前页书签 */
        _onFooterBookmarkToggle: function (hasBookmark) {
            var bmAdapter = MarkPanel._adapter && MarkPanel._adapter.bookmark;
            if (!bmAdapter) return;

            if (!hasBookmark) {
                // 传入 titleInfo 以生成正确的书签标题
                var titleInfo = { bookTitle: MarkPanel._bookTitle || '' };
                if (MarkPanel._readerType === 'epub') {
                    titleInfo.chapterTitle = (win.BKRenderer && win.BKRenderer._currentChapterTitle) || '';
                }
                bmAdapter.add(titleInfo).then(function () {
                    MarkPanel._fireMarksChanged();
                    MarkPanel._loadMarks();
                });
                return;
            }

            // 删除当前页书签：先取完整快照（供撤销），再 toggle
            MarkPanel._findCurrentBookmark().then(function (snapshot) {
                var toggleP = bmAdapter.toggleCurrentPage ? bmAdapter.toggleCurrentPage() : Promise.resolve();
                toggleP.then(function () {
                    MarkPanel._fireMarksChanged();
                    MarkPanel._loadMarks();
                    win.BK.MarkList.showUndoToast('书签已删除', function () {
                        // 撤销：优先用快照恢复，否则用 titleInfo 重建
                        if (snapshot) {
                            (bmAdapter.addFromSnapshot || bmAdapter.add)(snapshot).then(function () {
                                MarkPanel._fireMarksChanged();
                                MarkPanel._loadMarks();
                            });
                        } else {
                            var titleInfo = { bookTitle: MarkPanel._bookTitle || '' };
                            if (MarkPanel._readerType === 'epub') {
                                titleInfo.chapterTitle = (win.BKRenderer && win.BKRenderer._currentChapterTitle) || '';
                            }
                            bmAdapter.add(titleInfo).then(function () {
                                MarkPanel._fireMarksChanged();
                                MarkPanel._loadMarks();
                            });
                        }
                    });
                });
            });
        },

        /** 查找当前页书签（EPUB 按 path、PDF 按页号），供删除前快照 */
        _findCurrentBookmark: function () {
            var bmAdapter = MarkPanel._adapter && MarkPanel._adapter.bookmark;
            if (!bmAdapter || !bmAdapter.getItems) return Promise.resolve(null);
            var isPdf = MarkPanel._readerType === 'pdf';
            var curPath = win.__bkCurrentPath || '';
            var curPage = 0;
            if (isPdf) {
                var s = win.BKPdf && win.BKPdf._internal && win.BKPdf._internal.state;
                curPage = (s && s.currentPage) ? s.currentPage() : 0;
            }
            return bmAdapter.getItems().then(function (bms) {
                var found = null;
                (bms || []).forEach(function (b) {
                    var match = isPdf ? (b.position === curPage) : (b.path === curPath);
                    if (match) found = Object.assign({}, b);
                });
                return found;
            });
        },

        _showMarkEditMenu: function (item) {
            var menu = document.createElement('div');
            menu.className = 'bk-mp-edit-overlay';
            menu.addEventListener('click', function (e) {
                if (e.target === menu) menu.remove();
            });

            var dialog = document.createElement('div');
            dialog.className = 'bk-mp-edit-dialog';

            var header = document.createElement('div');
            header.className = 'bk-mp-edit-header';
            header.textContent = '编辑标记';
            dialog.appendChild(header);

            var body = document.createElement('div');
            body.className = 'bk-mp-edit-body';

            // 批注输入
            var noteLabel = document.createElement('div');
            noteLabel.style.cssText = 'font-size:var(--text-sm);color:var(--text-muted);margin-bottom:4px;';
            noteLabel.textContent = '批注';
            body.appendChild(noteLabel);

            var noteInput = document.createElement('textarea');
            noteInput.className = 'bk-mp-edit-input';
            noteInput.value = item.note || '';
            body.appendChild(noteInput);

            dialog.appendChild(body);

            // 操作按钮
            var actions = document.createElement('div');
            actions.className = 'bk-mp-edit-actions';

            var cancelBtn = document.createElement('button');
            cancelBtn.className = 'bk-mp-edit-btn';
            cancelBtn.textContent = '取消';
            cancelBtn.addEventListener('click', function () { menu.remove(); });

            var deleteBtn = document.createElement('button');
            deleteBtn.className = 'bk-mp-edit-btn bk-mp-edit-destructive';
            deleteBtn.textContent = '删除';
            deleteBtn.addEventListener('click', function () {
                var snapshot = Object.assign({}, item);
                MarkPanel._adapter.mark.remove(item.id).then(function () {
                    menu.remove();
                    MarkPanel._allMarks = (MarkPanel._allMarks || []).filter(function (m) {
                        return !(m.id === item.id && m.kind === 'mark');
                    });
                    MarkPanel._fireMarksChanged();
                    MarkPanel._renderMarks();
                    MarkPanel._updateMarkFooter(MarkPanel._allMarks);
                    win.BK.MarkList.showUndoToast('标记已删除', function () {
                        (MarkPanel._adapter.mark.addFromSnapshot || MarkPanel._adapter.mark.add)(snapshot).then(function () {
                            MarkPanel._fireMarksChanged();
                            MarkPanel._loadMarks();
                        });
                    });
                });
            });

            var saveBtn = document.createElement('button');
            saveBtn.className = 'bk-mp-edit-btn';
            saveBtn.textContent = '保存';
            saveBtn.style.fontWeight = '600';
            saveBtn.addEventListener('click', function () {
                // 笔记更新通过适配器统一处理
                var newNote = noteInput.value.trim();
                if (MarkPanel._adapter && MarkPanel._adapter.mark && MarkPanel._adapter.mark.updateNote) {
                    MarkPanel._adapter.mark.updateNote(item.id, newNote);
                }
                // 更新本地缓存
                var mark = (MarkPanel._allMarks || []).find(function (m) { return m.id === item.id; });
                if (mark) mark.note = newNote;
                menu.remove();
                MarkPanel._fireMarksChanged();
                MarkPanel._renderMarks();
            });

            actions.appendChild(cancelBtn);
            actions.appendChild(deleteBtn);
            actions.appendChild(saveBtn);
            dialog.appendChild(actions);

            menu.appendChild(dialog);
            document.body.appendChild(menu);

            noteInput.focus();
        },

        // ─── 辅助方法 ──────────────────────────────────────────────────

        _scheduleAutoClose: function () {
            if (MarkPanel._autoCloseTimer) clearTimeout(MarkPanel._autoCloseTimer);
            MarkPanel._autoCloseTimer = setTimeout(function () {
                MarkPanel.close();
            }, 5000);
        },

        _onEsc: function (e) {
            if (e.key === 'Escape') MarkPanel.close();
        },

        _closePdfDrawers: function () {
            if (MarkPanel._readerType !== 'pdf') return;
            var s = win.BKPdf && win.BKPdf._internal && win.BKPdf._internal.state;
            if (s && s.closeAllDrawersExcept) {
                s.closeAllDrawersExcept('markPanel');
            }
        },

        /**
         * 派发 marks-changed 事件，通知其他组件（如书架统计等）
         */
        _fireMarksChanged: function () {
            // 数据变更后标记（书签已并入）Tab 为脏
            MarkPanel._dirtyTabs.mark = true;
            try {
                document.dispatchEvent(new CustomEvent('marks-changed'));
            } catch (e) {}
        },

        /**
         * 刷新内容页面上的视觉标记（高亮/下划线/批注图标等）
         * 标记删除后内容页面残留旧标记，需重渲染覆盖层
         */
        _refreshContentHighlights: function () {
            // PDF：重渲所有可见页的高亮覆盖层
            if (win.BKPdf && win.BKPdf._internal && win.BKPdf._internal.highlight) {
                var renderFn = win.BKPdf._internal.highlight.renderAllVisibleHighlights;
                if (typeof renderFn === 'function') renderFn();
            }
            // EPUB：清除所有 DOM 标记再重渲
            if (win.BKHighlight) {
                if (typeof win.BKHighlight.rendoHighlights === 'function') {
                    win.BKHighlight.rendoHighlights();
                } else if (typeof win.BKHighlight.clearAllMarks === 'function' &&
                           typeof win.BKHighlight.restoreHighlights === 'function') {
                    win.BKHighlight.clearAllMarks();
                    win.BKHighlight.restoreHighlights();
                }
            }
        }
    };

        // 监听外部标记变更事件（如书签添加/删除、高亮变更等）
        // 事件可由任何模块派发：document.dispatchEvent(new CustomEvent('marks-changed'))
        document.addEventListener('marks-changed', function (e) {
            MarkPanel.refresh();
            if (!e.detail || !e.detail.contentHighlightsCurrent) MarkPanel._refreshContentHighlights();
        });

        // 监听页面变化（PDF 翻页 / EPUB 切章），刷新标记 footer 状态
        document.addEventListener('reader-page-change', function (e) {
            // 书籍切换时重置目录/纲目/标记脏标记（本次面板感知的书籍与上次不同）
            var _bookChanged = MarkPanel._syncBookContext();
            // 翻页后当前页的书签状态可能变化，标记 mark 为脏（书签已并入标记 Tab）
            MarkPanel._dirtyTabs.mark = true;
            // ★ EPUB 切章：目录高亮/纲目内容需跟随当前章节（同书不同章）
            //   reader-page-change 在切章/翻页时派发。检测到当前章节号变化时，
            //   将目录(toc)与纲目(outline)标记为脏，确保下次打开或切到对应 Tab 时
            //   重新加载，避免一直停留在"面板打开那一刻"的章节。
            if (MarkPanel._readerType === 'epub') {
                var _path = (e && e.detail && e.detail.path) || win.__bkCurrentPath || '';
                var _parts = String(_path).split('/').filter(Boolean);
                var _chNum = _parts.length >= 2 ? parseInt(_parts[1], 10) : 0;
                if (_chNum && _chNum !== MarkPanel._lastChapterNum) {
                    MarkPanel._lastChapterNum = _chNum;
                    MarkPanel._dirtyTabs.toc = true;
                    MarkPanel._dirtyTabs.outline = true;
                    // 面板开着且正停在目录/纲目 Tab 时，重渲染以更新高亮与内容。
                    // ★ 延迟到渲染器完成章节切换后再加载（reader-page-change 在
                    //   dispatch 时同步派发，此刻 loadBook/carousel 数据可能尚未更新，
                    //   立即调用会拿到旧数据渲染成"暂无目录"）。
                    if (MarkPanel._isOpen &&
                        (MarkPanel._activeTab === 'toc' || MarkPanel._activeTab === 'outline')) {
                        var _reloadTab = MarkPanel._activeTab;
                        setTimeout(function () {
                            if (MarkPanel._isOpen && MarkPanel._activeTab === _reloadTab) {
                                MarkPanel._loadTabData(_reloadTab);
                            }
                        }, 150);
                    }
                }
            }
            if (MarkPanel._isOpen && MarkPanel._activeTab === 'mark') {
                MarkPanel._updateMarkFooter(MarkPanel._allMarks);
            }
            // ★ 切书后面板若开着且停在标记 Tab，重新加载列表：
            //   标记 Tab（含书签）按当前书过滤数据，切书后旧书数据会残留
            //   （同步 _syncBookContext 已置脏，这里延迟到渲染完成后再加载）
            if (_bookChanged && MarkPanel._isOpen && MarkPanel._activeTab === 'mark') {
                var _openTab = MarkPanel._activeTab;
                setTimeout(function () {
                    if (MarkPanel._isOpen && MarkPanel._activeTab === _openTab) {
                        MarkPanel._loadTabData(_openTab);
                    }
                }, 150);
            }
        });

        // 旧版内容索引后台重建完成：当前搜索结果可能来自不完整的旧索引，
        // 重查当前关键词以补全目录搜索结果。
        win.addEventListener('bk:content-index-rebuilt', function () {
            MarkPanel._dirtyTabs.toc = true;
            if (MarkPanel._isOpen && MarkPanel._activeTab === 'toc' &&
                MarkPanel._searchInput && MarkPanel._searchInput.value.trim()) {
                MarkPanel._onTocSearch(MarkPanel._searchInput.value);
            }
        });

    win.BK.MarkPanel = MarkPanel;
})(window);
