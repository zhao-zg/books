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
      // 无缓存 / 空缓存：首次启动必须联网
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
    // ★ 未开启自动检查更新时，跳过网络请求
    if (!(win.BK && win.BK.shouldAllowNetworkRequest && win.BK.shouldAllowNetworkRequest())) return;
    var url = buildUrl('manifest.json?t=' + Date.now());
    // App/PWA 请求携带豁免头，避免被服务端伪装拦截（返回 200 + HTML 导致解析失败）
    var _manifestOpts = { cache: 'no-cache' };
    if (typeof _APP_CLIENT_HEADER !== 'undefined' && _APP_CLIENT_HEADER) {
      _manifestOpts.headers = { 'X-BK-Client': _APP_CLIENT_HEADER };
    }
    fetch(url, _manifestOpts)
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (remoteManifest) {
        if (!remoteManifest) return;
        return storeGet(KEY_MANIFEST).then(function (localManifest) {
          var remoteVer = remoteManifest.version || 0;
          var localVer = (localManifest && localManifest.version) || 0;
          if (remoteVer > localVer) {
            console.log('[DataManager] 发现新版本（' + localVer + ' → ' + remoteVer + '），后台更新索引...');
            _cachedManifest = remoteManifest;
            // 切到新版本号，随后的索引请求会带新的 ?v=，绕过旧缓存
            win.BK_DATA_VERSION = String(remoteVer);
            storeSet(KEY_MANIFEST, remoteManifest);
            _fetchRemoteIndex(false); // 非静默：数据更新后通知渲染器
          }
        });
      })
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
  function checkIndexUpdate() {
    if (win.__BK_LOCAL_DEV__) return Promise.resolve({ needUpdate: false, updated: false });
    var url = buildUrl('manifest.json?t=' + Date.now());
    console.log('[DataManager] 检查清单更新: ' + url);
    return fetchWithRetry(url)
      .then(function (r) { return r.json(); })
      .then(function (remoteManifest) {
        return storeGet(KEY_MANIFEST).then(function (localManifest) {
          var remoteVer = remoteManifest.version || 0;
          var localVer = (localManifest && localManifest.version) || 0;
          var needUpdate = remoteVer > localVer;
          console.log('[DataManager] 清单版本: 远程=' + remoteVer + ' 本地=' + localVer +
            ' 需要更新=' + needUpdate);
          _cachedManifest = remoteManifest;
          return storeSet(KEY_MANIFEST, remoteManifest).then(function () {
            if (!needUpdate) {
              return {
                needUpdate: false,
                updated: false,
                remoteVersion: remoteVer,
                localVersion: localVer,
                manifest: remoteManifest
              };
            }
            // 切到新版本号，索引请求会带新的 ?v=，绕过旧缓存
            win.BK_DATA_VERSION = String(remoteVer);
            return _fetchRemoteIndex(false).then(function () {
              return {
                needUpdate: true,
                updated: true,
                remoteVersion: remoteVer,
                localVersion: localVer,
                manifest: remoteManifest
              };
            });
          });
        });
      })
      .catch(function (err) {
        console.error('[DataManager] 检查清单更新失败:', err);
        return { needUpdate: false, updated: false, remoteVersion: 0, localVersion: 0, error: err.message };
      });
  }

