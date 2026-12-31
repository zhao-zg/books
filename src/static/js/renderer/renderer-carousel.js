'use strict';

  // ── 三页轮播（carousel swipe） ────────────────────────────────────────
  //
  // 三页轮播：track 包含 prev/curr/next 三个 page，translateX(-33.333%) 居中当前页。
  // 滑动时直接 translate track，松手后动画完成 → 重排 DOM → 重置 translateX。
  // 每次路由跳转重新渲染 carousel 以确保数据准确。

  var _carouselBookId = null;
  var _carouselChapterNum = null;
  var _carouselUniqueChapters = null;
  var _carouselPages = null;   // { prev, curr, next } 三个 DOM 元素
  var _carouselTrack = null;
  var _swipeState = null;
  var _swipeHandlers = null;
  var _swipeEl = null;
  var _swipeAnimating = false;  // 动画进行中，拒绝新滑动手势
  var _cancelSwipeFinish = null;
  var _carouselResizeHandler = null;  // 视口变化重算 transform 的防抖处理器
  var _carouselResizeTimer = null;    // 防抖定时器（模块级，_removeSwipeHandler 中需 clearTimeout）
  var _vcenterRO = null;              // 内容高度观察器（bk-vcenter 垂直居中判定重估，_removeSwipeHandler 中 disconnect）
  var SWIPE_THRESHOLD = 80;
  var SWIPE_MAX_VERTICAL = 60;
  var SWIPE_DURATION = 280;

  // 生成单个 carousel page 的 HTML
  function _renderCarouselPage(chapter, pageId) {
    var html = '<div class="bk-carousel-page" id="carouselPage' + pageId + '">';
    html += '<div class="content" id="carouselContent' + pageId + '">';
    if (chapter) {
      html += renderChapterContent(chapter, true);
    }
    html += '</div></div>';
    return html;
  }

  // 在 carousel page 的 .content 内接管超长章节懒渲染（如存在懒渲染根）
  function _maybeInitCarouselLazy(pageEl, chapter) {
    if (!pageEl || !chapter) return null;
    var contentEl = pageEl.querySelector('.content');
    if (!contentEl) return null;
    var lazyRoot = contentEl.querySelector('.bk-lazy-root[data-bk-lazy-root="1"]');
    if (!lazyRoot) return null;
    if (!win.BKLazyRenderer || !win.BKLazyRenderer.initLazyRender) return null;
    // 该页若已有旧懒渲染实例，先销毁（重填场景）
    win.BKLazyRenderer.destroyLazyRender(contentEl);
    var lazyCtx = lazyRoot.getAttribute('data-bk-ctx') || '';
    return win.BKLazyRenderer.initLazyRender(chapter, lazyRoot, {
      eager: true,
      renderItem: function (item, idx) {
        return renderContentItem(item, lazyCtx, true);
      }
    });
  }

  // 获取指定章节号对应的 chapter 对象
  function _getChapter(uniqueChapters, num) {
    if (!uniqueChapters || num == null) return null;
    for (var i = 0; i < uniqueChapters.length; i++) {
      if (uniqueChapters[i].number === num) return uniqueChapters[i];
    }
    return null;
  }

  // 获取当前章节在列表中的索引
  function _getChapterIndex(uniqueChapters, num) {
    for (var i = 0; i < uniqueChapters.length; i++) {
      if (uniqueChapters[i].number === num) return i;
    }
    return -1;
  }

  // 获取相邻章节号
  function _getAdjacentChapterNum(uniqueChapters, currentNum, direction) {
    var idx = _getChapterIndex(uniqueChapters, currentNum);
    if (idx < 0) return null;
    var targetIdx = idx + direction;
    if (targetIdx < 0 || targetIdx >= uniqueChapters.length) return null;
    return uniqueChapters[targetIdx].number;
  }

  // 依赖 renderer-data 的会话/持久化滚动记忆；单独加载本文件时安全降级
  function _restoreCarouselPageScroll(pageEl, pageKey) {
    if (!pageEl || !pageKey) return 0;
    if (typeof _applyRememberedScroll === 'function') {
      return _applyRememberedScroll(pageEl, pageKey);
    }
    return 0;
  }

  // 垂直居中判定（鸿蒙 ArkWeb flex 溢出居中 bug 规避，方案 A：JS 度量切类）
  // 历史背景见 css-reader-views.css 中 .bk-carousel-page 注释：华为系内核对
  // "flex 溢出居中"两次踩坑（safe center 失效、margin:auto 溢出不归零），
  // 长内容顶部被顶出滚动原点导致正文开头截断。最终方案：JS 实测内容高度，
  // 仅当内容 ≤ 一屏（不溢出）时才给 page 加 bk-vcenter 走 margin:auto 居中；
  // 溢出页保持默认顶部排列（margin 0），彻底不依赖内核的溢出居中行为。
  // 高度变化由 ResizeObserver（_vcenterRO）与 resize 防抖兜底重估；
  // 字体加载等场景引发的高度变化均会被 RO 捕获，无需再挂 document.fonts.ready。
  // 测量用 content 的 rect 高度：bk-vcenter 的 margin:auto 不改变内容盒高度，
  // 已居中页可安全复测，无"移除→测量→加回"的闪烁循环。
  function _applyVerticalCenter(pageEl) {
    if (!pageEl) return;
    var contentEl = pageEl.querySelector('.content');
    if (!contentEl) return;
    // PDF 页排除：PDF 渲染管线自行管理布局（canvas 定高），不参与居中
    if (contentEl.classList.contains('bk-pdf-mode') || contentEl.querySelector('.bk-pdf-page')) {
      contentEl.classList.remove('bk-vcenter');
      return;
    }
    var contentH = contentEl.getBoundingClientRect().height;
    var pageH = pageEl.clientHeight;
    if (contentH > 0 && contentH <= pageH) {
      pageEl.classList.add('bk-vcenter');
    } else {
      pageEl.classList.remove('bk-vcenter');
    }
  }

  // 填充 carousel page 的内容
  function _fillCarouselPage(pageEl, chapter, bookId) {
    var contentEl = pageEl.querySelector('.content');
    if (!contentEl) return;
    // ★ 该页若已有懒渲染实例（超长章节）先销毁，避免旧滚动监听残留
    if (win.BKLazyRenderer && win.BKLazyRenderer.destroyLazyRender) {
      win.BKLazyRenderer.destroyLazyRender(contentEl);
    }
    if (chapter) {
      // 相邻预览页只需要 HTML 内容，不需要调用 initPdfPageLazyRender（即 BKPdf.init）；
      // BKPdf.init 会覆盖 S.currentPage / _navContainer / 页码指示器等全局状态，
      // 导致相邻页面的页码覆盖当前页。相邻页在滑动成为当前页时会由 finish() 中的
      // initPdfPageLazyRender 正式初始化。
      contentEl.innerHTML = renderChapterContent(chapter, true);
      _applyMdEnhancements(contentEl);
      // ★ 相邻页超长章节：接管懒渲染（renderChapterContent 已输出懒渲染根占位）
      _maybeInitCarouselLazy(pageEl, chapter);

      // 同步 PDF 模式 class 到相邻页的 .content 容器
      // BKPdf.init 只给当前页加 .bk-pdf-mode / .bk-pdf-single，
      // 相邻页需要手动补上，否则 CSS 选择器（如隐藏 .bk-page-title）不生效
      if (contentEl.querySelector('.bk-pdf-page')) {
        contentEl.classList.add('bk-pdf-mode');
        // 同步当前 PDF 模式（Single / Continuous）
        if (win.BKPdf && win.BKPdf._internal && win.BKPdf._internal.state) {
          var mode = win.BKPdf._internal.state.mode();
          if (mode === 'single') {
            contentEl.classList.add('bk-pdf-single');
          }
        }
      }

      // 预渲染相邻页中的 PDF 页面（直接调用 core.renderPage，不走 BKPdf.init）
      // 解决"往后翻没缓存"问题：next 页是骨架壳，canvas 未渲染，
      // 用户滑到 next 时需等 IntersectionObserver 触发渲染才看到内容
      _prerenderAdjacentPdfPages(contentEl);

      // 垂直居中判定（鸿蒙 ArkWeb 溢出居中 bug 规避，见 _applyVerticalCenter 注释）
      _applyVerticalCenter(pageEl);

      // 相邻页也恢复到该章记住的滚动位置，滑到时直接停在原位
      var _bookId = bookId || _carouselBookId;
      if (_bookId && chapter.number != null) {
        _restoreCarouselPageScroll(pageEl, _bookId + '/' + chapter.number);
      }
    } else {
      contentEl.innerHTML = '';
      contentEl.classList.remove('bk-pdf-mode', 'bk-pdf-single');
      _applyVerticalCenter(pageEl);
      pageEl.scrollTop = 0;
    }
  }

  /**
   * 预渲染相邻 carousel 页中的 PDF 页面
   * 直接调用 core.renderPage（不走 BKPdf.init），避免覆盖全局状态
   * 智能感知 carousel 位置，前后均预渲染，确保左右滑动体验对齐：
   * - prev carousel page：从末尾开始预渲染（最接近当前页的几页）
   * - next carousel page：从开头开始预渲染（最接近当前页的几页）
   */
  function _prerenderAdjacentPdfPages(contentEl) {
    if (!win.BKPdf || !win.BKPdf._internal) return;
    var core = win.BKPdf._internal.core;
    if (!core || !core.renderPage) return;
    // 延迟预渲染，让当前页渲染优先
    setTimeout(function () {
      var pages = contentEl.querySelectorAll('.bk-pdf-page');
      if (!pages.length) return;

      // 确定当前 contentEl 属于 prev 还是 next carousel page
      var isPrev = false;
      var isNext = false;
      if (_carouselPages) {
        var prevContent = _carouselPages.prev ? _carouselPages.prev.querySelector('.content') : null;
        var nextContent = _carouselPages.next ? _carouselPages.next.querySelector('.content') : null;
        if (prevContent && prevContent === contentEl) isPrev = true;
        if (nextContent && nextContent === contentEl) isNext = true;
      }

      var PRERENDER_COUNT = 3;  // 预渲染页数
      var startIdx, endIdx;

      if (isPrev) {
        // prev 页：从末尾开始预渲染（最接近当前页的几页）
        startIdx = Math.max(0, pages.length - PRERENDER_COUNT);
        endIdx = pages.length;
      } else if (isNext) {
        // next 页：从开头开始预渲染（最接近当前页的几页）
        startIdx = 0;
        endIdx = Math.min(pages.length, PRERENDER_COUNT);
      } else {
        // 当前页或无法判断：预渲染前N页
        startIdx = 0;
        endIdx = Math.min(pages.length, PRERENDER_COUNT);
      }

      for (var i = startIdx; i < endIdx; i++) {
        if (pages[i].getAttribute('data-pdf-rendered') !== '1' &&
            pages[i].getAttribute('data-pdf-rendering') !== '1') {
          try { core.renderPage(pages[i]); } catch (e) {}
        }
      }
    }, 300);
  }

  // 滑动完成后重排页面（先重置位置，再移动 DOM，避免中间帧闪烁）
  function _reorderCarousel(direction) {
    if (!_carouselTrack || !_carouselPages) return;
    var prev = _carouselPages.prev;
    var curr = _carouselPages.curr;
    var next = _carouselPages.next;

    // 先重置 translateX 到居中位置，再移动 DOM，
    // 避免先移 DOM 后设 translate 时浏览器在两步之间产生一帧位置跳动
    var pageW = _carouselTrack.parentElement.offsetWidth;
    _carouselTrack.style.transform = 'translateX(' + (-pageW) + 'px)';

    if (direction === 1) {
      // 下一章：prev=旧curr, curr=旧next, next=新下一章
      _carouselTrack.appendChild(prev);
      _carouselPages = { prev: curr, curr: next, next: prev };
    } else {
      // 上一章：prev=新上一章, curr=旧prev, next=旧curr
      _carouselTrack.insertBefore(next, prev);
      _carouselPages = { prev: next, curr: prev, next: curr };
    }

    // ★ 同步三页的逻辑 ID：DOM 重排后元素引用已切换，但静态 id 仍留在原元素上，
    //   #carouselPageCurr / #chapterContent 会指向"上一章"的页面与正文容器，
    //   导致滑动切章后目录纲目提取、划线恢复等读到旧章节内容。
    //   规则：curr 页内容容器 id 恒为 chapterContent（承载 padding/字号样式），
    //   prev/next 分别为 carouselContentPrev/Next；页面容器同理。
    //   先统一清空再赋值，避免中途出现重复 id。
    var _pageIds = { prev: 'carouselPagePrev', curr: 'carouselPageCurr', next: 'carouselPageNext' };
    var _contentIds = { prev: 'carouselContentPrev', curr: 'chapterContent', next: 'carouselContentNext' };
    var _idTargets = [];
    ['prev', 'curr', 'next'].forEach(function (key) {
      var pageEl = _carouselPages[key];
      if (!pageEl) return;
      _idTargets.push({
        pageEl: pageEl,
        contentEl: pageEl.querySelector('.content'),
        pageId: _pageIds[key],
        contentId: _contentIds[key]
      });
    });
    _idTargets.forEach(function (t) {
      t.pageEl.removeAttribute('id');
      if (t.contentEl) t.contentEl.removeAttribute('id');
    });
    _idTargets.forEach(function (t) {
      t.pageEl.id = t.pageId;
      if (t.contentEl) t.contentEl.id = t.contentId;
    });
  }

  // 更新相邻页面内容
  function _updateAdjacentPages(bookId, uniqueChapters, chapterNum) {
    var prevNum = _getAdjacentChapterNum(uniqueChapters, chapterNum, -1);
    var nextNum = _getAdjacentChapterNum(uniqueChapters, chapterNum, 1);
    var prevChapter = prevNum != null ? _getChapter(uniqueChapters, prevNum) : null;
    var nextChapter = nextNum != null ? _getChapter(uniqueChapters, nextNum) : null;
    if (_carouselPages) {
      _fillCarouselPage(_carouselPages.prev, prevChapter, bookId);
      _fillCarouselPage(_carouselPages.next, nextChapter, bookId);
    }
  }

  function _installCarouselSwipe(bookId, uniqueChapters, chapterNum) {
    _removeSwipeHandler();

    var track = document.querySelector('.bk-carousel-track');
    if (!track) return;
    _carouselTrack = track;
    _carouselBookId = bookId;
    _carouselChapterNum = chapterNum;
    _carouselUniqueChapters = uniqueChapters;

    var pages = track.querySelectorAll('.bk-carousel-page');
    if (pages.length !== 3) return;
    _carouselPages = { prev: pages[0], curr: pages[1], next: pages[2] };

    // ★ 接管 prev/next 相邻页的超长章节懒渲染
    //   （当前页已在 renderer-api 中接管，不在此重复，避免销毁重建闪烁）
    _maybeInitCarouselLazy(pages[0], _getChapter(uniqueChapters, _getAdjacentChapterNum(uniqueChapters, chapterNum, -1)));
    _maybeInitCarouselLazy(pages[2], _getChapter(uniqueChapters, _getAdjacentChapterNum(uniqueChapters, chapterNum, 1)));

    // 初始三页各自恢复到记住的位置（会话临时位置优先）：当前页同样恢复，
    // 侧页提前定位好，滑动切换时不会看到从顶部跳动的画面。
    var _pageNums = [
      _getAdjacentChapterNum(uniqueChapters, chapterNum, -1),
      chapterNum,
      _getAdjacentChapterNum(uniqueChapters, chapterNum, 1)
    ];
    for (var _pi = 0; _pi < 3; _pi++) {
      if (_pageNums[_pi] != null) {
        _restoreCarouselPageScroll(pages[_pi], bookId + '/' + _pageNums[_pi]);
      }
    }

    // ── 垂直居中判定：初始对三页各估一次，并用 ResizeObserver 监听内容高度变化 ──
    // 覆盖场景：超长章节懒渲染分批输出、图片加载、字体/字号变化导致的高度跳变。
    // reorder 仅移动 DOM 不替换 .content 元素，observe 目标持续有效。
    _applyVerticalCenter(pages[0]);
    _applyVerticalCenter(pages[1]);
    _applyVerticalCenter(pages[2]);
    if (_vcenterRO) { _vcenterRO.disconnect(); _vcenterRO = null; }
    if (win.ResizeObserver) {
      _vcenterRO = new win.ResizeObserver(function (entries) {
        for (var _i = 0; _i < entries.length; _i++) {
          var _ce = entries[_i].target;
          var _pe = _ce && _ce.closest ? _ce.closest('.bk-carousel-page') : null;
          if (_pe) _applyVerticalCenter(_pe);
        }
      });
      var _vcPages = [pages[0], pages[1], pages[2]];
      for (var _j = 0; _j < _vcPages.length; _j++) {
        var _vcContent = _vcPages[_j].querySelector('.content');
        if (_vcContent) _vcenterRO.observe(_vcContent);
      }
    }

    // 用像素精确设定静止位置，与滑动手势的像素定位保持一致，避免亚像素跳动
    if (track.parentElement) {
      var pageW0 = track.parentElement.offsetWidth || win.innerWidth || 0;
      track.style.transform = 'translateX(' + (-pageW0) + 'px)';
    }

    function onTouchStart(e) {
      if (e.touches.length > 1) return;
      if (_swipeAnimating) return;   // 动画进行中不响应新滑动
      // PDF 横滑让位策略（智能版，覆盖两种 PDF 章节结构）：
      // - 连续模式 .bk-pdf-continuous-view：始终让位，nav 接管横向滚动
      // - 单页模式 .bk-pdf-single：仅当前 chapter 含多页 PDF 时让位，让 nav 翻同章内页
      //   单页 chapter（无大纲 PDF 每页=1章）不让位，让 carousel 切章——等同切到下一 PDF 页
      // 这样两种 PDF 结构的横滑都能翻页：无大纲切章=切PDF页；大纲 PDF 同章内翻多页+跨章切章并存
      if (e.target && e.target.closest) {
        if (e.target.closest('.bk-pdf-continuous-view')) return;
        var singleEl = e.target.closest('.bk-pdf-single');
        if (singleEl) {
          var cc = document.getElementById('chapterContent');
          if (cc && cc.querySelectorAll('.bk-pdf-page').length > 1) return;
          // 单页 chapter：让 carousel 接管横滑以切章（即切到下一 PDF 页）
        }
      }
      var t = e.touches[0];
      _swipeState = {
        startX: t.clientX,
        startY: t.clientY,
        startTime: Date.now(),
        active: false,
        rejected: false
      };
    }

    function onTouchMove(e) {
      if (!_swipeState || _swipeState.rejected || e.touches.length > 1) return;
      var t = e.touches[0];
      var dx = t.clientX - _swipeState.startX;
      var dy = t.clientY - _swipeState.startY;

      if (!_swipeState.active) {
        if (Math.abs(dy) > SWIPE_MAX_VERTICAL) { _swipeState.rejected = true; return; }
        if (Math.abs(dx) < 15) return;
        if (Math.abs(dx) <= Math.abs(dy)) { _swipeState.rejected = true; return; }
        // ★ PWA 边缘手势让位：从屏幕边缘向内滑动时，让浏览器处理返回/前进导航，
        //   不由 carousel 接管翻页，避免"翻页+返回"双响应冲突
        var _EDGE = 20;
        if (_swipeState.startX < _EDGE && dx > 0) {
          _swipeState.rejected = true;
          return;
        }
        var _screenW = win.innerWidth || screen.width || 0;
        if (_screenW > 0 && _swipeState.startX > _screenW - _EDGE && dx < 0) {
          _swipeState.rejected = true;
          return;
        }
        // ★ 文字选择让位：长按选中正文文字后拖动（划线扩选）时，横滑必须让位，
        //   否则下方 preventDefault 会切断原生选区拖动、松手还会误触切章。
        //   时间条件（>350ms）：真实长按约 500ms 后生成选区，快速横滑通常
        //   100~200ms 内已越过阈值；划线完成后残留的旧选区因 elapsed 短
        //   不会触发守卫，不永久封锁翻页。
        //   范围条件：仅正文容器（.content/.bible-reading）内的选区让位，
        //   外部控件选区不影响翻页。
        var _elapsed = Date.now() - _swipeState.startTime;
        if (_elapsed > 350 && win.getSelection) {
          var _sel = win.getSelection();
          if (_sel && !_sel.isCollapsed && _sel.anchorNode) {
            var _selEl = _sel.anchorNode.nodeType === 1
              ? _sel.anchorNode
              : _sel.anchorNode.parentElement;
            if (_selEl && _selEl.closest &&
                _selEl.closest('.content, .bible-reading')) {
              _swipeState.rejected = true;
              return;
            }
          }
        }
        _swipeState.active = true;
        track.classList.add('bk-swipe-active');
        track.style.transition = 'none';
      }

      // 事件可能已被浏览器锁定为滚动（cancelable=false），此时 preventDefault 无效且会刷警告
      if (e.cancelable) e.preventDefault();
      var pageW = track.parentElement.offsetWidth;
      // 用像素定位，避免 -33.333% 这类重复小数产生亚像素抖动
      var px = dx;

      // 从共享状态读取，而非闭包变量，以便 finish() 更新后立即生效
      var _chNum = _carouselChapterNum;
      var _uChs = _carouselUniqueChapters;
      var isAtStart = _chNum <= (_uChs[0] ? _uChs[0].number : 0);
      var isAtEnd = _chNum >= (_uChs[_uChs.length - 1] ? _uChs[_uChs.length - 1].number : 0);
      if ((dx > 0 && isAtStart) || (dx < 0 && isAtEnd)) {
        px *= 0.25;
      }
      track.style.transform = 'translateX(' + (-pageW + px) + 'px)';
      var pct = pageW ? (px / pageW) : 0; // 当前已滑动的页面比例（-1~1 之间）
      _swipeState.currentPct = pct;
      _swipeState.currentDx = dx;
    }

    function onTouchEnd() {
      if (!_swipeState) return;
      var state = _swipeState;
      _swipeState = null;

      if (!state.active) return;

      track.classList.remove('bk-swipe-active');
      var dx = state.currentDx || 0;
      var pct = state.currentPct || 0;
      var elapsed = Date.now() - state.startTime;
      var velocity = Math.abs(dx) / elapsed;
      var pageW = track.parentElement.offsetWidth;

      var shouldNavigate = Math.abs(dx) > SWIPE_THRESHOLD || (velocity > 0.4 && Math.abs(dx) > 30);
      var direction = dx > 0 ? -1 : 1; // -1=上一章, 1=下一章
      // 从共享状态读取，而非闭包变量
      var targetNum = _getAdjacentChapterNum(_carouselUniqueChapters, _carouselChapterNum, direction);

      if (shouldNavigate && targetNum != null) {
        _swipeAnimating = true;  // 加锁：动画期间拒绝新滑动手势
        // 动画滑到相邻页（用像素定位，避免亚像素抖动）
        var targetPx = direction === -1 ? 0 : -2 * pageW;
        track.style.transition = 'transform ' + SWIPE_DURATION + 'ms ease-out';
        track.style.transform = 'translateX(' + targetPx + 'px)';

        // 用 transitionend 在动画恰好结束时重排，避免 setTimeout 与动画不同步造成跳帧抖动
        // 注意：transitionend 会冒泡，子元素（.scripture-ref / .bk-highlight 等）自身的过渡
        // 也会冒泡到 track 并误触发 finish()，导致在滑动动画未完成时就重排/复位。
        // 因此必须过滤：仅当事件目标是 track 自身且属性为 transform 时才执行。
        var finishTimer;
        _cancelSwipeFinish = function () {
          track.removeEventListener('transitionend', finish);
          clearTimeout(finishTimer);
          _cancelSwipeFinish = null;
        };
        function finish(e) {
          // 由 transitionend 触发时，必须确认是 track 自己的 transform 过渡，忽略子元素冒泡
          if (e && (e.target !== track || e.propertyName !== 'transform')) return;
          _cancelSwipeFinish();
          track.style.transition = 'none';
          // ★ 切章前先保存旧章节当前位置（会话临时记忆 + 持久化），并清掉防抖定时器，
          //   避免旧页延迟保存串写到新章节 key；随后 reorder 才会把旧页变成 prev。
          if (typeof _flushScrollSave === 'function') _flushScrollSave();
          _reorderCarousel(direction);

          // 更新共享状态（事件处理器从 _carouselXxx 读取，无需重新绑定）
          _carouselChapterNum = targetNum;

          // 新 curr 已在填充/初始挂载时恢复到记住的位置；此处再统一钳制一次，
          // 防止相邻页填充或 PDF 初始化改变可滚动高度后留下越界 scrollTop。
          _restoreCarouselPageScroll(_carouselPages.curr, _carouselBookId + '/' + targetNum);

          // 新 curr 已在之前的 _fillCarouselPage / 初始渲染中包含正确的相邻章节内容，
          // 无需重新 innerHTML 替换（这会导致内容闪烁和 justify-content 重新布局的跳动）。
          // 但仍需触发依赖 DOM 的懒加载和初始化：
          var newChapter = _getChapter(_carouselUniqueChapters, targetNum);
          // 在调用 initPdfPageLazyRender 之前保存 PDF 阅读位置，
          // 避免 BKPdf.init() 内的 restoreReadingPosition 读取旧位置后
          // 延迟跳回错误页面（如从 page 2 滑回 page 1 时被跳回 page 2）
          if (win.BKPdf && win.BKPdf._internal && win.BKPdf._internal.state) {
            win.BKPdf._internal.state.saveReadingPosition(_carouselBookId, targetNum);
          }

          // 断开旧 IntersectionObserver，避免旧 chapterContent 中的 .bk-pdf-page 元素
          // 通过残留 observer 异步回调覆盖 currentPage（切章后旧 observer 仍观察旧页面，
          // reorder 后可能触发回调把 currentPage 设回旧页码）。
          // BKPdf.init() 内部检查 if (!S.observer()) / if (!S.currentPageObserver())，
          // 断开并置 null 后 init() 会创建新 observer 观察新 chapterContent 的页面。
          if (win.BKPdf && win.BKPdf._internal && win.BKPdf._internal.state) {
            var _pdfState = win.BKPdf._internal.state;
            if (_pdfState.observer()) {
              _pdfState.observer().disconnect();
              _pdfState.setObserver(null);
            }
            if (_pdfState.currentPageObserver()) {
              _pdfState.currentPageObserver().disconnect();
              _pdfState.setCurrentPageObserver(null);
            }
          }

          var contentEl = document.getElementById('chapterContent');
          if (contentEl) {
            initPdfPageLazyRender(contentEl);
          }
          // 更新相邻页面（新的 prev/next 需要填充新章节的前后内容）
          _updateAdjacentPages(_carouselBookId, _carouselUniqueChapters, targetNum);

          // 更新 URL（不触发 router 重新渲染）
          // 用 try/finally 保证 _carouselNavigating 一定复位，避免 navigate 抛异常时
          // 标志位卡死为 true，导致后续 renderReadingView 全部 early-return、carousel 被冻结
          _carouselNavigating = true;
          try {
            if (win.BKRouter) {
              win.BKRouter.navigate(_carouselBookId + '/' + targetNum);
            } else {
              win.location.hash = '#/' + _carouselBookId + '/' + targetNum;
            }
          } finally {
            _carouselNavigating = false;
          }

          // 更新缓存的标题和进度
          BKRenderer._currentChapterTitle = newChapter ? (newChapter.title || '') : '';
          // 切章前先检查旧章节的滚动完成度（可能触发章节已读标记）
          _checkChapterScrollCompletion();
          saveReadingProgress(_carouselBookId, targetNum);
          document.title = (BKRenderer._currentBookTitle || '') + ' - ' + (newChapter ? (newChapter.title || '第' + targetNum + '章') : '');

          // 同步浮动顶栏标题（若正显示），避免滑动切章后顶栏残留旧章名
          if (win.BKNavStack && win.BKNavStack.refresh) win.BKNavStack.refresh();

          // 切章后同步顶部进度条：跳到「当前章节在书中位置」的段位（ratio=0）
          try { _updateTopReadingProgress(); } catch(e) {}

          // 重新初始化依赖 DOM 的功能
          // 切章时停止旧章节的朗读（cancel 会重置引擎状态和进度条 UI）
          if (win.BKSpeech && win.BKSpeech.cancel) win.BKSpeech.cancel();
          if (win.BKHighlight && win.BKHighlight.rendoHighlights) win.BKHighlight.rendoHighlights();
          if (win.BKScripturePopup && win.BKScripturePopup.init) win.BKScripturePopup.init();
          _applyMdEnhancements(document.getElementById('chapterContent'));

          // 滚动监听改挂到新的当前页（reorder 后 curr 已是新章节元素），
          // 并以新章节 pageKey 记录滚动位置
          _scrollPageKey = _carouselBookId + '/' + targetNum;
          if (_scrollSaveHandler) {
            var _oldT = _scrollTarget || win;
            _oldT.removeEventListener('scroll', _scrollSaveHandler);
            _scrollTarget = _getScrollContainer();
            _scrollTarget.addEventListener('scroll', _scrollSaveHandler, { passive: true });
          }

          // 新章节可能内容很短无需滚动即可完成，延迟检查
          // 使用带重试的检查，防止内容尚未渲染时 maxScroll<=0 误判为已读满
          setTimeout(function() {
            if (_carouselTrack === track && _carouselChapterNum === targetNum) _retryCheckScrollCompletion(0);
          }, 500);

          // 不再调用 _installCarouselSwipe() 重新绑定事件（这会产生事件真空期，
          // 导致快速连续滑动时手势丢失）。共享状态 _carouselXxx 已在上方更新，
          // 事件处理器直接从共享状态读取，无需重建闭包。

          _swipeAnimating = false;  // 解锁：允许下一次滑动手势
        }
        track.addEventListener('transitionend', finish);
        finishTimer = setTimeout(finish, SWIPE_DURATION + 80); // 兜底：防止 transitionend 未触发
      } else {
        // 回弹
        track.style.transition = 'transform ' + (SWIPE_DURATION * 0.6) + 'ms ease-out';
        track.style.transform = 'translateX(' + (-pageW) + 'px)';
        setTimeout(function () {
          track.style.transition = 'none';
        }, SWIPE_DURATION * 0.6);
      }
    }

    function onTouchCancel() {
      if (!_swipeState) return;
      _swipeState = null;
      track.classList.remove('bk-swipe-active');
      track.style.transform = 'translateX(' + (-track.parentElement.offsetWidth) + 'px)';
    }

    _swipeHandlers = { touchstart: onTouchStart, touchmove: onTouchMove, touchend: onTouchEnd, touchcancel: onTouchCancel };
    var readingView = document.getElementById('readingView');
    if (readingView) {
      readingView.addEventListener('touchstart', onTouchStart, { passive: true });
      readingView.addEventListener('touchmove', onTouchMove, { passive: false });
      readingView.addEventListener('touchend', onTouchEnd, { passive: true });
      readingView.addEventListener('touchcancel', onTouchCancel, { passive: true });
      _swipeEl = readingView;
    }

    // 响应式：视口尺寸变化时重算 track translateX
    // 场景：桌面端窗口宽度变化、手机旋转屏幕、双栏 ↔ 单栏切换。
    // 不重算会导致 carousel 当前页偏移（track 仍按旧 pageW 平移，新视口下页宽已变）。
    if (_carouselResizeHandler) {
      win.removeEventListener('resize', _carouselResizeHandler);
      win.removeEventListener('orientationchange', _carouselResizeHandler);
    }
    _carouselResizeHandler = function () {
      if (_carouselResizeTimer) clearTimeout(_carouselResizeTimer);
      _carouselResizeTimer = setTimeout(function () {
        // 动画进行中跳过，避免打断滑动切章
        if (_swipeAnimating) { _carouselResizeTimer = null; return; }
        if (_carouselTrack && _carouselTrack.parentElement) {
          var pageW = _carouselTrack.parentElement.offsetWidth;
          _carouselTrack.style.transition = 'none';
          _carouselTrack.style.transform = 'translateX(' + (-pageW) + 'px)';
        }
        // 视口高度变化（旋转/软键盘/双栏切换）后重估垂直居中判定
        if (_carouselPages) {
          _applyVerticalCenter(_carouselPages.prev);
          _applyVerticalCenter(_carouselPages.curr);
          _applyVerticalCenter(_carouselPages.next);
        }
        _carouselResizeTimer = null;
      }, 200);
    };
    win.addEventListener('resize', _carouselResizeHandler);
    win.addEventListener('orientationchange', _carouselResizeHandler);
  }

  function _removeSwipeHandler() {
    // 返回时取消动画回调与超时兜底，否则旧 finish 会在书架上再次发起切章。
    if (_cancelSwipeFinish) _cancelSwipeFinish();
    _swipeAnimating = false;
    _carouselTrack = _carouselPages = _carouselUniqueChapters = null;
    _carouselBookId = _carouselChapterNum = null;
    if (_swipeHandlers && _swipeEl) {
      _swipeEl.removeEventListener('touchstart', _swipeHandlers.touchstart);
      _swipeEl.removeEventListener('touchmove', _swipeHandlers.touchmove);
      _swipeEl.removeEventListener('touchend', _swipeHandlers.touchend);
      _swipeEl.removeEventListener('touchcancel', _swipeHandlers.touchcancel);
      _swipeEl.classList.remove('bk-swipe-active');
      _swipeEl.style.transition = '';
      _swipeEl.style.transform = '';
    }
    _swipeHandlers = null;
    _swipeState = null;
    _swipeEl = null;

    // 移除响应式监听器，避免离开阅读视图后仍触发
    if (_carouselResizeHandler) {
      win.removeEventListener('resize', _carouselResizeHandler);
      win.removeEventListener('orientationchange', _carouselResizeHandler);
      _carouselResizeHandler = null;
    }
    // 清除待执行的 resize 定时器，避免切章后旧定时器操作新页面
    if (_carouselResizeTimer) {
      clearTimeout(_carouselResizeTimer);
      _carouselResizeTimer = null;
    }
    // 断开内容高度观察器（bk-vcenter 判定），避免离开阅读视图后仍触发
    if (_vcenterRO) {
      _vcenterRO.disconnect();
      _vcenterRO = null;
    }
  }

  // 防止 carousel 内部导航触发 router 重复渲染
  var _carouselNavigating = false;
