---
applyTo: "android/**"
---

# Android / Capacitor 规范

## 插件架构

三应用共用[协议 2 源码和维护说明](../../shared/tts/README.md)。修改 `shared/tts/` 后在 books 根目录运行 `node scripts/distribute-tts.js` 和 `node scripts/distribute-tts.js --check`。各仓库提交分发副本与 `tts-lock.json`，独立构建运行 `python scripts/check_tts.py`。原生变更需要包更。

| 文件 | 职责 |
|---|---|
| `NativeTTSPlugin.java` | Capacitor 桥接层；每次 `speak` 独立持有一次性请求 |
| `TTSForegroundService.java` | 前台服务、请求归属、锁屏操作和音频焦点 |
| `TtsDocument.java` / `TtsPlayback.java` | 语言分块、位置、重试与终态 |
| `TtsEngine.java` / `TtsAudio.java` / `AndroidPlayback.java` | 引擎、缓存校验、播放器、直读和事件 |
| `ApkInstallerPlugin.java` | APK 下载安装（应用内更新） |
| `ImageSaverPlugin.java` | 图片保存到相册 |
| `CrashLogPlugin.java` / `CrashReporter.java` | 崩溃日志收集 |

## NativeTTS JS API

```js
NativeTTS.getCapabilities()
NativeTTS.speak({ sessionId, text, lang, langRuns, rate, title, artist, startChar, startSecs, totalSecs, loop })
NativeTTS.stop({ sessionId })
NativeTTS.pause({ sessionId })
NativeTTS.resume({ sessionId })
NativeTTS.setRate({ sessionId, rate })
NativeTTS.setLoop({ sessionId, loop })
// ttsProgress: { sessionId, cycle, chunkId, done, total }（块完成）
// ttsPosition: { sessionId, cycle, chunkId, chunkPosMs, done, confirmed, posMs, totalMs, mode }
```

**已移除，禁止重新添加**：`seekTo()`、`pendingSeekPositionMs`、`speakStartRunnable`、`chunkRetryCount`、MediaSession `onSeekTo` 回调。

## TTSForegroundService 关键约定

- `CHUNK_SIZE = 200`（每块字符数），不要随意调大，否则影响进度精度
- Intent Actions：`ACTION_SPEAK` / `ACTION_STOP` / `ACTION_PAUSE` / `ACTION_RESUME` / `ACTION_SET_RATE`
- Service → Plugin 回调通过 `static volatile Listener` 传递（线程安全）
- **循环播放**：`loop=true` 时由 Java `TtsPlayback.advance()` 重置位置、递增 `cycle`，不依赖 JS。显式定位到文末直接结束。
- `startChar` 是 UTF-16 偏移。旧请求用 `startSecs/totalSecs` 定位到所在块首。
- **双模式播放**：`synthesizeToFile` + `MediaPlayer`，失败或无回调时同块重试（通常共两次，华为/荣耀快速策略一次），再改用同块直读。直读也有启动和结束时限。预取不能接管播放回调，失败不能跳块。

## TTS 状态机（共享内核，speech.js 只做适配）

状态：`idle` → `playing` ⇄ `paused` → `idle`

- 新版暂停保留播放器和完成回调；直读恢复可重读未确认块。拖动以新会话定位，暂停时拖动不自动播放。
- Web Speech 暂停会取消当前语句，从已确认的偏移继续。估算时间不用于保存断点。
- 协议 2 核对 `sessionId` 和原生尝试号；旧壳串行停播、重建请求，禁用首块预合成。

## Capacitor 版本

Capacitor 6；同步命令：

```bash
npx cap sync        # JS build → android/app/src/main/assets/public
npx cap open android  # 在 Android Studio 打开
```

## 签名与发布

密钥配置存于 GitHub Secrets，见 [.github/RELEASE_PROCESS.md](../RELEASE_PROCESS.md)。
本地不持有 keystore 时，APK 只能通过 `.\release.bat` 创建并推送 tag 触发 CI 签名构建（热更与包更都会创建并推送 tag：热更 tag 构建同名 APK 供跨基础线/新装用户包更，包更 tag 构建新基础线 APK）。

> AI生成
