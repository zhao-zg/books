  // ── 索引管理 ─────────────────────────────────────────────────────────

  /**
   * 加载全局索引 books-index.json
   * 策略：**缓存优先**（离线可用优先）。有缓存就直接用，不发任何网络请求；
   *       只有「没有缓存」（首次安装）才必须联网拉取。
   *       数据更新走显式入口：设置页「检查更新」→ checkIndexUpdate()，
   *       或开启「自动检查更新」后的静默探测（shouldAllowNetworkRequest 门控）。
   * 返回 { series: [...], books: [...] }
   */
  function loadIndex() {
    return storeGet(KEY_INDEX).then(function (cached) {
      // 缓存有效（有书）才直接用；空索引视为需要重新拉取
      if (cached && (cached.books || []).length) {
        _cachedIndex = cached;
        console.log('[DataManager] 使用缓存索引（' + ((cached.books || []).length) + ' 本书）');
        _silentCheckUpdate();
        return cached;
      }
      // 无缓存 / 空缓存：首次启动必须联网。优先走 release.json 哈希链；
      // 旧站点尚未发布 release.json 时回退到旧的 books-index.json 下载。
      if (typeof checkForUpdates === 'function') {
        return checkForUpdates({ auto: false }).then(function (plan) {
          if (plan && plan.skipped) return _fetchRemoteIndex();
          if (plan && plan.index) return plan.index;
          return _fetchRemoteIndex();
        }).catch(function () {
          return _fetchRemoteIndex();
        });
      }
      return _fetchRemoteIndex();
    });
  }

  /**
   * 远程获取索引并存缓存
   * @param {boolean} [silent=false] 静默模式（不派发更新事件）
   */
  function _fetchRemoteIndex(silent) {
    // 索引随数据版本做缓存键：同版本命中缓存，新版本自动换 URL（见 _dataVersionQuery）
    var url = buildUrl('books-index.json' + _dataVersionQuery());
    console.log('[DataManager] 远程加载全局索引: ' + url);
    return fetchWithRetry(url)
      .then(function (r) { return r.json(); })
      .then(function (data) {
        var oldCount = _cachedIndex ? (_cachedIndex.books || []).length : 0;
        var newCount = (data.books || []).length;
        _cachedIndex = data;
        return storeSet(KEY_INDEX, data).then(function () {
          console.log('[DataManager] 全局索引加载成功，共 ' +
            newCount + ' 本书，' +
            ((data.series || []).length) + ' 个系列');
          // 非静默模式且数据有变化时，派发更新事件
          if (!silent && oldCount > 0 && oldCount !== newCount) {
            console.log('[DataManager] 索引已更新（' + oldCount + ' → ' + newCount + '），通知渲染器刷新');
            try { document.dispatchEvent(new CustomEvent('zl:index-updated')); } catch(e) {}
          }
          return data;
        });
      })
      .catch(function (err) {
        console.error('[DataManager] 加载全局索引失败:', err);
        // 再次尝试缓存
        return storeGet(KEY_INDEX).then(function (cached) {
          if (cached) {
            _cachedIndex = cached;
            console.log('[DataManager] 使用缓存的全局索引');
            return cached;
          }
          throw new Error('无法加载书籍索引，请检查网络连接');
        });
      });
  }

  /**
   * 后台静默检查索引更新，有新版本则自动拉取
   */
  function _silentCheckUpdate() {
    if (win.__BK_LOCAL_DEV__) return;
    // 热更容器：自动检查由 CXHotUpdate.checkForUpdates 统一管理，不再重复请求/静默应用
    if (win.__CX_HOT_CONTAINER__) return;
    // ★ 未开启自动检查更新时，跳过网络请求
    if (!(win.BK && win.BK.shouldAllowNetworkRequest && win.BK.shouldAllowNetworkRequest())) return;
    if (typeof autoCheckDataUpdates !== 'function') return;
    autoCheckDataUpdates({ throttle: true })
      .catch(function (e) {
        console.warn('[data-manager] 静默更新检查失败', e);
        // ★ 静默检查失败：清理竞速缓存，下次请求重新竞速
        if (win.BK && win.BK.RaceFastest) {
          win.BK.RaceFastest.invalidateVersion();
        }
        // 保留"静默不弹窗"语义；离线时尝试展示已有离线提示条
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          var banner = document.getElementById('bkOfflineBanner');
          if (banner) {
            banner.hidden = false;
            banner.classList.add('bk-offline-visible');
          }
        }
      });
  }

  /**
   * 获取已缓存的索引（同步）
   */
  function getCachedIndex() {
    return _cachedIndex;
  }

  /**
   * 手动检查数据更新（设置页「检查更新」/ 重新缓存流程调用）。
   *
   * 这是**唯一**会主动联网刷新索引的入口（另外就是开启「自动检查更新」后的静默探测）。
   * 发现新版本时：切换 BK_DATA_VERSION → 拉新索引 → 派发 zl:index-updated。
   * 返回 { needUpdate, updated, remoteVersion, localVersion }
   */
  function checkIndexUpdate(opts) {
    opts = opts || {};
    if (win.__BK_LOCAL_DEV__) return Promise.resolve({ needUpdate: false, updated: false });
    if (typeof checkForUpdates !== 'function') {
      var missing = new Error('数据更新模块未加载');
      return Promise.resolve({ needUpdate: false, updated: false, remoteVersion: 0, localVersion: 0, error: missing.message });
    }
    return checkForUpdates({ auto: false }).then(function (plan) {
      if (!plan || plan.skipped) {
        return {
          needUpdate: false, updated: false, remoteVersion: 0,
          localVersion: 0, skipped: !!(plan && plan.skipped),
          legacyBooks: (plan && plan.legacy && plan.legacy.length) || 0
        };
      }
      var remoteVer = (plan.manifest && plan.manifest.version) || 0;
      var localVer = plan.previousLegacyVersion || 0;
      // A manual check is the user's explicit confirmation to validate and
      // update legacy (pre-metadata) cached books.  Marking that plan as
      // needing an update lets the shared apply path handle it; automatic
      // checks leave legacy items untouched.
      var applyNeeded = !!plan.needUpdate ||
        (!!opts.includeLegacy && !!(plan.legacy && plan.legacy.length));
      if (!applyNeeded) {
        return {
          needUpdate: false, updated: false,
          remoteVersion: remoteVer, localVersion: localVer,
          dataVersion: plan.dataVersion, manifest: plan.manifest,
          legacyBooks: (plan.legacy || []).length
        };
      }
      var apply = typeof applyDataUpdate === 'function'
        ? applyDataUpdate(plan, { includeLegacy: !!opts.includeLegacy })
        : Promise.resolve({ success: 0, failed: 0, errors: [] });
      return apply.then(function (result) {
        // 书目索引已经由更新引擎在 apply 前写入；此时再通知阅读器/书架重绘。
        if (plan.indexChanged) {
          try { document.dispatchEvent(new CustomEvent('zl:index-updated')); } catch (e) {}
        }
        return {
          needUpdate: true, updated: true,
          remoteVersion: remoteVer, localVersion: localVer,
          dataVersion: plan.dataVersion,
          cancelled: !!(result && result.cancelled),
          updatedBooks: result.success || 0,
          failedBooks: result.failed || 0,
          legacyBooks: (plan.legacy || []).length,
          errors: result.errors || [],
          manifest: plan.manifest
        };
      });
    }).catch(function (err) {
      console.error('[DataManager] 检查清单更新失败:', err);
      return { needUpdate: false, updated: false, remoteVersion: 0, localVersion: 0, error: err && err.message ? err.message : String(err) };
    });
  }
