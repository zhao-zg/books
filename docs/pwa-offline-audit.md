# PWA 离线可用性审查报告

> **状态更新（2026-12-12）**：阻断项 R1 / R2 与 R3 已修复并回归通过，详见文末「六、修复记录」。
> 下文一至四节保留审查时的原始结论与证据。

- 审查对象：`output/`（`npm run build` 产物，App 版本 0.6.1，SW Build 20261211140528057271）
- 审查方式：静态代码审计 + 真实浏览器端到端验证（headless Chrome 158 + CDP，真实 Service Worker / Cache Storage / IndexedDB，不 mock）
- 结论：**修复前，构建安装成 PWA 后无法可靠地完全离线使用。冷启动（点主屏幕图标）在真实部署条件下会落到 SW 的「📱 离线状态 / 当前页面尚未缓存」兜底页。**

---

## 一、验证结果（实测）

服务端用 HTTP 缓存头模拟 Cloudflare Pages 的默认行为（HTML 为 `Cache-Control: public, max-age=0, must-revalidate`，静态资源 4 小时）静态托管 `output/`：

| # | 步骤 | 结果 |
|---|------|------|
| 1 | 首次在线打开 | 正常，SW 激活并接管，书籍索引 1400 本 |
| 2 | `BK.pwaCache.install()`（即「首次安装缓存」弹窗逻辑） | `{ok:164,total:164,failed:0}`，`verifyCacheIntegrity` 返回 `coverage:1` |
| 3 | 在线下载一本书 `books-1-1210` | 成功（写入 IndexedDB） |
| 4 | **关掉服务器（离线）后冷启动 `/#/`** | ❌ Document 由 SW 返回，但内容是 `📱 离线状态 当前页面尚未缓存`，`__bkBooks` 为 0 |
| 5 | 同条件，但把 `index.html` 里两个「伪装页特征串」做等长改写后重跑 | ✅ 冷启动成功，书架正常、1400 本；打开已下载书籍正文正常渲染 |
| 6 | 在线状态 `Page.reload()`（下拉刷新/刷新按钮） | Document 请求 `fromServiceWorker=false`，即 SW 完全没接管导航 |

> 第 5 项是关键对照实验：其它一切不变，只改特征串，离线立刻恢复。因此根因确定在「伪装页特征串判定」而不是缓存配置或数据层。

补充实测（同一流程，仅静态服务器换成不带缓存头的场景）：离线冷启动**有时**能出页面，但此时 Document 来自 Chrome 的 HTTP 磁盘缓存（`fromDiskCache/fromDisk=true`），而不是 SW 的 Cache Storage。一旦清空 HTTP 缓存（`Network.clearBrowserCache`）或缓存过期，立即退化为第 4 行的兜底页 —— 也就是说「能离线」是 HTTP 缓存碰巧兜住的假象。

---

## 二、根因

### R1（阻断级）`_isDisguiseHtml()` 把应用自己的 index.html 判成伪装页

`output/sw.js:551-561`（源码 `src/templates/main_sw.js:221-231`）：

```js
return text.indexOf('请下载APK离线使用') !== -1
  || text.indexOf('请发送到桌面缓存使用') !== -1;
```

而 `output/index.html:185-186`（源码 `src/static/index.html:202`）的维护页文案里就写着：

```js
if(isIOS){...sub.textContent='请发送到桌面缓存使用，在线版已不支持，请谅解';}
else{...sub.textContent='请下载APK离线使用，在线版已不支持，请谅解';}
```

实测缓存里的 `./index.html` 文本（73185 字符）中，两个特征串分别位于 13137 / 13001 位置 —— **每一份真实页面都命中特征串**。

后果链：

1. 冷启动导航走默认 handler（`sw.js:666-737`），`caches.match()` 命中真实页面 → `_isDisguiseHtml` 判为伪装页 → 丢弃缓存改走网络；
2. 离线时网络必然失败 → 兜底 `caches.match('./')` 同样被判为伪装页 → 返回 `getOfflineHTML()`；
3. 反过来，SW 也**永远不会把页面写入缓存**（`sw.js:692-694`、`staleWhileRevalidate` 里同样有该判定），所以除了 install 阶段的 `cache.add`，页面不会再有可用的新副本。

也就是说：`bk-data-{version}` / `bk-main` 里明明有完整页面，SW 却主动拒绝使用。

### R2（阻断级）重载导航被 `request.cache === 'no-cache'` 早退分支放行

`output/sw.js:609-613`：

```js
// 安装/更新时 cacheAllBooks 使用 cache:'no-cache' 发起请求，
// 由页面侧显式调用 cache.put 管理，SW 不再介入…
if (request.cache === 'no-cache') return;
```

这个早退本意是让页面侧 `fetch(url, {cache:'no-cache'})` 的**数据请求**不被 SW 重复缓存，但它排在导航处理之前，且没有区分 `request.mode`。Chrome 的重载导航（下拉刷新、`location.reload()`、安装完成后的自动 reload）其 `Request.cache` 为 `no-cache`，于是：

- 导航完全不经过 SW（实测 Document `fromServiceWorker=false`，而同一页的子资源全部 `true`）；
- 离线刷新必然 `ERR_CONNECTION_REFUSED` / `ERR_INTERNET_DISCONNECTED`，连兜底页都出不来。

### R3（重要）`rp-shared.js` 的旧缓存迁移会删掉 SW 的 `bk-main`

`output/js/resource-pack/rp-shared.js:34-58`：

```js
function _migrateOldCache() {
  caches.has('rp-data').then(function(hasNew) {
    if (hasNew) return;
    caches.has('bk-main').then(function(hasOld) {
      ...
      })).then(function() { caches.delete('bk-main'); });
```

`_migrateOldCache()` 在页面解析期无条件执行。首次安装时 SW 正在往 `bk-main` 预缓存 349 个文件（install 阶段），而页面第二次加载（`controllerchange` 触发 reload）时该迁移会「把 bk-main 搬进 rp-data 并删除 bk-main」。实测多次运行的落盘结果极不稳定：

| 运行 | rp-data | bk-main | bk-data-0.6.1 |
|------|---------|---------|----------------|
| A | 6 | 138 | 164 |
| B | 137 | 0 | 164 |
| C | 356 | 0 | 164 |
| D | 0 | 359 | — |

而 `bk-main` 里装的是 `__bkCoreUrls` **之外**的东西：PDF 的 `vendor/cmaps/*.bcmap`（185 个）、`vendor/standard_fonts/*`、KaTeX 字体，这些是中文 PDF 离线渲染必需的。迁移一旦只搬了一部分，这些条目就永久缺失（SW 是 cache-first，不会补写）。

注释说「避免被 SW activate 误删」，但当前 `sw.js:484-497` 的 activate 已明确「零清理」，这段迁移是遗留死代码，只对**新装用户**产生副作用。

### R4（中）安装清单与 index.html 实际引用不一致，且完整性校验形同虚设

`output/index.html` 静态引用了 7 个文件，但不在 `__bkCoreUrls`（`index.html:401-450`）里，也不在 `sw.js` 的 `APP_CORE_URLS` 里：

- `css/style/css-mark-panel.css`（index.html:63）
- `js/renderer/lazy-renderer.js`（index.html:292）
- `js/mark-panel/mark-utils.js`、`adapters/epub-adapter.js`、`adapters/pdf-adapter.js`、`mark-list.js`、`mark-panel.js`（index.html:314-318）

它们只能靠 SW 运行时缓存碰运气（实测第二次在线加载后才进缓存）。`sw.js:25-27` 那条注释「此列表须为 index.html 中 __bkCoreUrls 的子集，构建时会校验」——构建实际并没校验出来。

同时 `verifyCacheIntegrity()`（`index.html:740-753`）只判断 `caches.match()` 是否有条目，不判断「能否被 SW 真正返回」。所以 R1 存在时它照样报 `coverage:1 / ok:true`，安装流程会给用户「✅ 缓存完整」的假信号。

### R5（中）经文弹窗依赖的 8.3MB 数据未纳入安装缓存

`js/scripture-popup/sp-shared.js:284,357,370,389` 懒加载：

- `data/bible-text.json`（3.8MB）
- `data/bible-notes.json`（3.6MB）
- `data/bible-xrefs.json`（0.9MB）

三者都不在 `__bkCoreUrls` / SW 预缓存里，只有用户在线点开过经文弹窗后才会被运行时缓存。**离线首次点经文引用会静默失败**，而这是本应用的核心功能之一。

### 其它次要项

- KaTeX 字体：`vendor/katex.min.css` 引用 60 个字体文件，SW 只预缓存 12 个，缺 48 个（`\mathcal`/`\mathfrak`/`\mathscr`/`\mathtt` 等离线会回退或方框）。
- 离线打开「未下载」的书：直接改 hash 进入阅读页时内容为空，无任何提示（正常点击流程是否有 toast 未验证）。
- iOS：无 `beforeinstallprompt`，且 Safari 对 PWA 存储有 7 天不活跃清理策略，属于平台限制，需在文案上提示。
- 语音朗读走 `speechSynthesis`（`js/speech.js`），离线可用性取决于系统语音包（Android 上中文语音常为在线合成）。
- 更新检查（`version.json`、`app_config.json`、GitHub API）离线均能优雅失败，不阻塞启动。

---

## 三、离线能力盘点

| 能力 | 现状 |
|------|------|
| 冷启动进入应用 | ❌ R1 阻断（真实部署条件下） |
| 刷新/重载 | ❌ R2 阻断 |
| 书架 / 书城列表（1400 本索引） | ✅ 来自 localforage（`zl_index`），离线正常 |
| 已下载书籍正文阅读 | ✅ 来自 IndexedDB，实测正文渲染正常 |
| 未下载书籍离线打开 | ⚠️ 空白无提示 |
| CSS/JS/vendor/图标 | ✅ 已缓存（R4 的 7 个文件除外） |
| 中文 PDF 渲染（cmaps/标准字体） | ⚠️ R3 导致预缓存残缺，首次离线可能缺字 |
| 经文弹窗（注释/串珠/整章） | ❌ R5 首次离线失败 |
| KaTeX 数学公式（少数字形） | ⚠️ 缺 48 个字体 |
| 导入（TXT/EPUB/MD/PDF/ZIP） | ✅ 纯前端 + 本地 vendor |
| 全文搜索 | ✅ 依赖本地内容索引（未在离线态实测） |
| WebDAV / 局域网同步、更新检查 | ➖ 本身需要网络，失败有兜底 |
| 外部 CDN / Web Font | ✅ 无依赖（字体全用系统字体，vendor 全本地） |

---

## 四、修复建议（按优先级）

**P0 - R1：换掉特征串判定。** 建议不要用正文子串，改用结构性特征，例如：

```js
// 真实页面必有 manifest + homeView + 本地脚本引用；服务端伪装页是自包含单文件
return text.indexOf('<link rel="manifest"') === -1
    && text.indexOf('<script src=') === -1;
```

更稳的做法：让 `functions/[[path]].js` 在返回伪装页时带上 `X-BK-Disguise: 1` 响应头，SW 只认这个头（同源响应头在 SW 里可读）；或者只对 `zl-data/*.json` 做 HTML 污染检测，导航请求不参与该判定。

**P0 - R2：早退分支加限定。**

```js
if (request.cache === 'no-cache' && request.mode !== 'navigate' && !isDataCDN(request.url)) return;
```

导航请求应始终走「缓存优先 + 网络兜底」；离线时返回缓存页面而不是网络错误。

**P1 - R3：删除/停用 `_migrateOldCache()`。** SW activate 已不再清理任何缓存，该迁移没有存在意义；若确需兼容旧版本，至少不能 `caches.delete('bk-main')`，并且要等 install 完成（例如由页面在 `navigator.serviceWorker.ready` 之后再执行，且只迁移 `rp-` 前缀条目）。

**P1 - R4：把 7 个静态引用补进 `__bkCoreUrls` 与 `APP_CORE_URLS`。** 并在 `main.py` 里真正实现那条注释承诺的构建期校验：解析 `index.html` 的 `src/href`，与 `__bkCoreUrls` 求差集，非空则构建失败。

**P1 - R5：把 `data/bible-*.json` 纳入安装缓存**（或做成「经文数据包」显式下载项，带进度），否则离线经文功能不可用。注意总量约 8.3MB，建议单独一项而非塞进核心 164 个 URL。

**P2：** 补 KaTeX 全量字体；`verifyCacheIntegrity` 改为「拿缓存页做一次幂等的可服务性检查」（例如核对页面是否含 `id="homeView"`），避免假阳性；未下载书籍离线打开时给出「请先下载」提示。

**P2（测试）：** 建议把本次验证固化为回归用例：`install → 断网 → 冷启动 → 断言 body 含「书架」且 `__bkBooks.length>0`；再 `reload` 断言同样成立。可复用本次的 CDP 脚本（见提交记录中的 `.pwa-diag*.js`，已清理）。

---

## 五、复现步骤（最小）

```bash
python -m http.server 8123 --bind 127.0.0.1 --directory output   # 或任意静态服务器
# Chrome 打开 http://127.0.0.1:8123/index.html
# DevTools → Application → 确认 SW 激活；控制台执行：
#   await BK.pwaCache.install('install', null, '0.6.1')
# 停掉静态服务器，Cmd/Ctrl+R 或重新打开页面
# 结果：📱 离线状态 / 当前页面尚未缓存
```

特征串自检（在线时即可验证 R1）：

```js
const r = await caches.match('./');
const t = await r.clone().text();
t.indexOf('请下载APK离线使用');   // → 13137，非 -1 即说明必被判为伪装页
```

---

## 六、修复记录（2026-12-12）

### 改动

| 文件 | 改动 |
|------|------|
| `src/templates/main_sw.js` | ① `_isDisguiseHtml()` 增加 `APP_SHELL_MARKERS = ['homeView','bkMaintenance','__bkCoreUrls']` 外壳识别，命中即放行，只有「非外壳且含伪装串」的 HTML 才判为伪装页；② `fetch` 早退改为 `if (request.cache === 'no-cache' && request.mode !== 'navigate') return;`，让下拉刷新 / `location.reload()` 的导航走缓存优先。 |
| `src/static/index.html` | `_bkIsBadCoreResponse()` 同样先按 `BK_APP_SHELL_MARKERS` 放行应用外壳，修复「安装桶拒绝写入页面副本」导致 `pwaCache.install` 报 `failed:2`、安装桶缺 `index.html` 的问题。 |
| `src/static/js/resource-pack/rp-shared.js` | 停用 `_migrateOldCache()`：它会在新装用户第二次加载时把 SW 预缓存的 `bk-main`（含 PDF cmaps / 标准字体）搬进 `rp-data` 再删除，实测只剩 6~356 条。SW activate 早已零清理，该迁移无存在意义。 |

构建产物 `output/` 已用 `python main.py` 重新生成（`output/` 被 gitignore，随部署重新构建）。

### 回归结果

验证脚本：headless Chrome 158 + CDP，静态服务用 Pages 风格缓存头（HTML `max-age=0, must-revalidate`），全程真实 SW / Cache Storage / IndexedDB。

```
PASS  1. 在线首访（SW 接管 + 索引就绪）
PASS  1b. SW 预缓存完整  :: {"bk-main":359}
PASS  2. pwaCache.install 全部成功  :: {"ok":164,"total":164,"failed":0}
PASS  2b. 安装桶含页面副本
PASS  3. 下载书籍
PASS  5. 断网冷启动  :: books=1400, 未落到兜底页
PASS  5b. 冷启动文档由 SW 提供
PASS  6. 断网下拉刷新  :: books=1400
PASS  6b. 刷新文档由 SW 提供
PASS  7. 断网阅读已下载书籍  :: 正文 499 字
PASS  8. 断网二次刷新
PASS  9. 仅 SW 预缓存（删掉 bk-data 后）也能冷启动
PASS  10. 无未捕获异常
==== 13/13 passed ====
```

既有测试：`node --test tests/` → 503 passed / 0 failed。

### 第二轮（R4 / R5 / KaTeX）

| 文件 | 改动 |
|------|------|
| `src/static/index.html` | ① 把此前漏登记的 7 个静态引用补进 `__bkCoreUrls`：`css-mark-panel.css`、`lazy-renderer.js`、`mark-panel/{mark-utils,mark-list,mark-panel}.js`、`mark-panel/adapters/{epub,pdf}-adapter.js`；② 把 `data/bible-text.json` / `bible-notes.json` / `bible-xrefs.json` 纳入安装清单（约 8.3MB）。 |
| `src/generator.py` | ① `vendor/fonts/*.woff2` 全部注入 SW 预缓存（20 个，260KB），补齐 KaTeX 缺失字形；② 注入 `APP_CORE_URLS` 时排除 `./data/`——SW install 每次构建都用 `cache:'reload'` 重下整份清单，8.3MB 数据放进去等于每次部署重下，而 `sp-init.js` 本来就会空闲预取，页面安装桶也已覆盖；③ 新增构建期硬校验：解析 `index.html` 的 `src/href`，与 `__bkCoreUrls` 求差集，非空直接 `raise`（本次输出：`143 项引用全部在 __bkCoreUrls 内`）。 |

验证（同一 CDP 套件，17 项）：

```
PASS  1b. SW 预缓存完整  :: {"bk-main":370}
PASS  1c. KaTeX 全量 woff2 已预缓存
PASS  1d. data/ 不在 SW install 清单
PASS  2. pwaCache.install  :: {"ok":174,"total":174,"failed":0}
PASS  2b. 三份经文数据入库
PASS  2c. mark-panel / lazy-renderer 入库
PASS  6c. 断网可读取经文数据
PASS  5/6/8. 断网冷启动、下拉刷新、二次刷新
PASS  7. 断网阅读已下载书籍  :: 正文 499 字
PASS  9. 仅 SW 预缓存也能冷启动
==== 17/17 passed ====
```

既有测试：`node --test tests/` → 503 passed / 0 failed。

### 第三轮（审查后微调）

审查发现 `APP_CORE_URLS` 与 `VENDOR_CMAP_FONT_URLS` 有 9 个 KaTeX woff2 重叠，SW install 会用 `cache:'reload'` 把它们抓两遍（约 180KB/次安装）。已改为：

```js
const vendorUrls = VENDOR_CMAP_FONT_URLS.filter(url => appUrls.indexOf(url) === -1);
await cacheUrls(cache, vendorUrls);
```

回归：14/14 passed（SW 预缓存仍为 370 项、安装桶 174 项、断网冷启动/刷新/阅读均正常）。

### 仍未处理

- `verifyCacheIntegrity` 已能校验页面可服务性与条目内容（页面用 `_bkIsBadCoreResponse`，非页面资源禁 HTML），但未校验「离线可用」这一最终状态，仍属存在性 + 内容级校验。
- 未下载书籍离线打开时，错误页依赖 `renderer-api` 的 catch（正文为「加载失败: 此书尚未缓存…」），未额外做引导式提示。
- iOS Safari 的 7 天存储清理策略属平台行为，需在文案上提示。
- 首次安装缓存体积由约 1.5MB 增至约 10MB（新增经文数据），弱网下安装弹窗耗时相应变长；进度条已覆盖。
