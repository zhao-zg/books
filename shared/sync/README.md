# 四应用数据同步

Books、SG（诗歌）、Bible（圣经）、CX（晨兴）的入口都是 **设置 → 数据与同步**。同步的是同一应用在多台设备上的用户数据，不会把不同应用的记录混在一起。首次升级先备份，所有设备使用新版。同步会传播部分删除和修改，不能代替离线备份。

## 选哪种方式

- **两台设备在同一局域网**：两端同时打开局域网页。A 生成连接码，B 扫描或粘贴，再将 B 的应答码交给 A。连接后选择发送，接收端确认导入。需要双向合并时，再从 A 拉取 B 合并后的数据。发送完成不等于对端已导入，请核对接收端结果。没有摄像头可全程复制粘贴，不要把连接码发到公开群组。
- **不在同一网络或设备不同步在线**：两端使用同一个私人 WebDAV 目录。先在 A 同步，再在 B 同步；B 也有编辑时，回 A 再同步一次。SG、Bible、CX 是手动同步，成功后记住地址和用户名，不在应用内保存密码；提示本机有更新时请刷新。Books 需单独选择私人同步目标，支持手动同步和退出阅读后自动同步；仅浏览书库不会启用。退出应用或系统杀进程时不保证后台任务完成。
- **Books 迁移本地书**：先从原设备发送「全部」或导出、导入完整 ZIP，再同步进度。仅数据模式和 WebDAV 不传正文或 PDF 原件，缺少关联书籍时会跳过。独立导入的同名文件可能有不同 ID，不按书名猜测。WebRTC 单次传输最多 50 MiB；Books APK 的 HTTP 上传限制含表单开销，大书库建议用文件导入。

| 应用 | 同步内容 | 边界 |
| --- | --- | --- |
| Books | 阅读位置、章节已读、书签、划线和笔记、PDF 位置和标记、书架备注、评分、读完、收藏和置顶状态 | 支持有稳定标识的标记删除及书架字段的显式取消；不因一端缺书就删除另一端的书。无版本的旧备注或同时间的冲突位置可能各自保留，重新编辑可确定新版本。 |
| SG | 最近 200 条足迹、上次阅读、主题、简谱与逐曲指法、播放偏好 | 乐谱、音频和资源包仍需本机下载。 |
| Bible | 最近 50 章阅读历史、收藏、划线笔记、读经计划和每日进度 | 不传译本或经文资源。 |
| CX | 阅读位置和视图、朗读和自动进度、书签、划线笔记 | 不传训练内容；合并后书签超出 100 条会停止，需先整理，不静默截断。 |

SG、Bible、CX 使用独立的逐条版本和删除标记，数据包上限 16 MiB。未带业务时间的旧记录不会因首次同步被当作刚刚编辑。已有基线后，部分无时间戳的改动以**下次检测到变化**的时间计；同版本删除优先，否则稳定择一，不做文本逐字合并。同步前校准设备时钟，避免多台设备离线编辑同一条笔记。

## 环境与迁移

- 浏览器/PWA 与 Android WebView 的通用路径是 WebRTC 数据通道。扫码需要安全上下文和相机权限；不支持 WebRTC、网络有客户端隔离、或双方无可达候选地址时，粘贴连接码也不能解决，改用 WebDAV。只有 Books Android 另有本机服务和自动发现；其 IP 直连使用明文 HTTP，仅在可信网络开启。HTTPS 网页不能依靠这一方式连接内网 HTTP。Android 相机权限和 Books 原生服务修改需要新版 APK，不能只做网页热更新。
- WebDAV 使用可直接访问的 HTTPS 目录，不跟随重定向；仅本机回环测试允许 HTTP。服务须支持 GET、PUT、强 ETag、`If-Match` 和 `If-None-Match: *` 条件写入。缺少强 ETag 时不覆盖旧文件。浏览器跨域还需正确响应 OPTIONS，允许应用来源、上述方法和 `Authorization`、`Content-Type`、条件请求头，并通过 `Access-Control-Expose-Headers: ETag` 公开 ETag。请使用限制访问的目录，服务器上的数据文件没有额外端到端加密。
- Books 在起始路径下使用 `bk-sync/`，首次创建需要 MKCOL。Android 可预建目录并允许 HEAD；旧 Android 的二进制请求可能仍依赖 WebView 跨域配置。SG、Bible、CX 在已有目录下分别使用 `stmn-<appId>-v1.json`。HTTP 412 表示有并发提交，Books 最多尝试三轮，其他应用需手动重试。
- Books 首次找不到 `manifest-v2.json` 时才读取旧 `manifest.json` 并迁移。旧版可能忽略起始路径，升级时先确认实际目录，必要时将旧 `bk-sync/` 复制到新位置。迁移后不要混用旧客户端，旧清单的新改动不会自动追到新版。新版先写唯一命名的单书 ZIP，再条件提交清单；旧包和未提交的包不会自动清理，需留意服务器容量。不要在有客户端同步时手工清理。

## 维护与验证

Books 保留专用书籍 ZIP、书架合并和 WebDAV 清单。通用 WebDAV 传输、WebRTC、扫码、面板和依赖来自 Books 的 `src/static/`，小应用共用的入口、样式和记录层在本目录。三个独立仓库各自保留 `src/static/js/sync-adapter.js`，不依赖相邻仓库构建。

1. 在适配器中设置 `CX.syncConfig`，提供唯一 `appId`、`label`、`description`、`read()`、`valid(key, value)` 和 `write(next, before)`。只映射允许同步的字段；读取失败抛错，不要返回空集合。可选 `timestamp`、`normalize`（只移除记录）和 `validateAll`。写入应可重试并支持反向回滚。不要传登录信息、应用缓存或整份本地存储。
2. 宿主先加载 localForage 和 `CX` 弹窗、返回栈，再加载适配器和 `js/shared/sync/index.js`，通过 `CX.sync.show()` 打开。构建和离线预缓存都要包含分发清单；重置时处理基线和初始化标记。不要单独修改分发副本。
3. 将四个仓库放在同一父目录，在 Books 根目录执行以下命令。分发只写入三个宿主的 `src/static/js/shared/sync/`，`--check` 仅对比。浏览器测试默认使用 Edge 和同级 `_pw/node_modules/playwright-core`，也可以设置 `BROWSER_PATH` 和 `PLAYWRIGHT_PATH`。

```sh
node scripts/distribute-sync.js
node scripts/distribute-sync.js --check
node --test tests/shared-sync.test.js tests/sync-private-target.test.js tests/sync-core-roundtrip.test.js tests/sync-webdav.test.js tests/shelf-sync.test.js ../sg/tests/sync-adapter.test.js ../bible/tests/sync-adapter.test.cjs ../cx/tests/sync-adapter.test.js
node scripts/test-sync-rtc.js
node scripts/test-sync-dav.js
```

浏览器脚本使用同机两个隔离上下文，WebRTC 走真实数据通道，WebDAV 使用本地临时 HTTP 服务。它们不覆盖跨设备 Wi-Fi、实拍扫码、原生发现、iOS Safari、已安装 PWA 的离线缓存或第三方 WebDAV 的跨域配置。发布前应以目标设备和实际服务复验以上路径，包括中途断网、拒绝传输、重启及删除后再次同步。
