# 三应用共享朗读（协议 2）

这里是 books、bible、cx 朗读内核的唯一源码。`tts-core.js` 不依赖 DOM；`tts-diagnostics.js` 只负责诊断和反馈面板，分发时追加到同一个浏览器脚本。`android/*.java` 分发时只替换包名、动作前缀和通知渠道。不要手改分发副本或 `output/`。

## 修改、验证和交付

只有**分发和跨仓比对**需要三个同级仓库。开发机在 books 根目录运行：

```sh
node scripts/distribute-tts.js
node scripts/distribute-tts.js --check
node --test tests/tts-core.test.js tests/speech-adapter.test.js
node tests/tts-native.cjs
python -B scripts/test_tts_distribution.py
```

每个仓库独立运行 `python scripts/check_tts.py` 和 `node --test tests/speech-adapter.test.js`。cx 还需运行 `node --test tests/speech-en.test.js tests/speech-outline-elements.test.js tests/speech-restore-progress.test.js`。JVM 测试需要 JDK 11+，不依赖 Android SDK；JS 测试使用项目已有的 Node 和 jsdom。

- 提交每个应用的适配器、生成的 JS 和 Java、`scripts/check_tts.py`、`tts-lock.json` 以及相应的启动和构建改动；books 另含本目录、分发脚本和共享测试。三个锁文件的 `version` 是同一源码摘要，具体 Java 内容随包名不同。单仓构建和 CI 不访问兄弟仓库。
- `python main.py` 在生成前核对清单，生成后核对加载顺序、离线预缓存和热更清单哈希。Capacitor 同步和裁剪之后再运行 `python scripts/check_tts.py android/app/src/main/assets/public`。各应用只在 `MainActivity` 注册 `NativeTTS` 一次，不向插件 JSON 再注入。
- **本次必须包更**。先用 cx 安装包做真机对照，再分别验证另两个应用。首次上线前保留各应用上一套可用的完整源码、版本和构建产物。若仅适配器有问题，同基础线按项目流程发布更高版本的兼容前端；若原生逻辑有问题，用上个已验证的整套实现重新构建更高版本号的 APK。不要混搭协议文件、覆盖用户数据或直接降级安装。

## 适配器边界

| 应用 | 自己维护的行为 |
| --- | --- |
| books | `BKSpeech` 从完整章节建稿，稳定段落 ID 不随懒渲染变化；浮动条镜像同一播放器，不改写正文。 |
| bible | `CXSpeech` 只读中间当前页的主译本，按 `data-lang` 选语言，元数据可分语种；保留按节高亮和弹窗。 |
| cx | `CXSpeech` 保留中英、提纲筛选、经文展开、天页、经典/现代界面。按批次与视图保存 `confirmed/total/lang/day`，兼读旧 `pct`。 |

## 应用适配器契约

`js/shared/tts/tts-core.js` 必须先于本项目的 `js/speech.js` 加载，浏览器全局 `window.SharedTTS`。适配器保留原有 BKSpeech/CXSpeech API、控件、文稿取舍、存档和高亮，禁止直接管理播放引擎、计时推进或操作旧会话。一个页面同时只有一个播放器。

- `SharedTTS.getNative()` 返回 `NativeTTS`（兼容 `TTSPlugin`）或 null。`SharedTTS.detect()` 返回 `{isNative,useNativeTTS,useWebSpeech,hasWebSpeech,supported}`。`SharedTTS.whenReady(callback)` 同步或按需等插件最多 1.5 秒，回调入参为 detect 的结果；返回取消等待的函数。
- `SharedTTS.buildDocument(parts, defaultLang)`：`parts` 是已经按项目规则各规范化一次的 `{id?,text,lang?,anchor?,separator?}` 数组。`separator` 为本段前插入的精确分隔串，缺省为空，空段跳过；锚点可为元素、段 ID 或业务对象，不传给原生。返回 `{text,lang,segments}`。`segments[i]` 保留输入属性并有 `start,end`（不含前置分隔符，UTF-16 左闭右开）、`lang`。全文和高亮、恢复都用这一份；既有文稿也可按此结构直接交给内核。`SharedTTS.segmentAt(doc, offset)` 返回索引，空稿 -1。`SharedTTS.estimateSeconds(text, rate)` 使用每分钟 250 字、向上取整，`SharedTTS.formatTime(seconds)` 返回 mm:ss。
- `var player = SharedTTS.create({onState, onProgress, onError, onNotice})`。回调均可省略。`onState(state, reason)`：`playing` / `paused` / `idle`，idle 原因 `finished`（正常结束，含跳到末尾）、`stopped`（主动或锁屏停止）、`error`。取消时同步通知 idle；`destroy()` 静默销毁。`onError(message, code)` 在 idle 之后调用；`onNotice(message)` 只告知切换等非终止提示。`onProgress({done,total,percent,posMs,totalMs,segmentIndex,confirmed,engine})`：字符偏移、全文长度、0–100、显示时间、显示总时长、段索引、已确认偏移、引擎；`confirmed` 是整数偏移，不是布尔值。末尾先报进度再通知 idle。暂停或取消前可取 `player.getProgress()`（无稿为 null）保存断点；自然完成清除。`player.getState()` 取三态。
- `player.play({document:doc,rate:1,loop:false,title:'',artist:'',percent:0,startChar:0})`，`startChar` 可选，若提供优先于百分比。`play` 同步开始会话并由内核负责替换旧播放、原生/网页选路、失败回退和监听清理。`player.pause()`、`resume()`、`seek(percent)`、`setRate(rate)`、`setLoop(bool)`、`stop()`、`destroy()`。暂停时调整位置、速率或循环保持暂停；idle 时的预览由适配器负责，下一次 play 传入。无需 await，取消可幂等。`player.prepare({document:doc,rate})` 可选，仅支持协议 2 且启用预合成时预取首块；旧壳禁用。引擎预热由 Activity 管理。
- `SharedTTS.getDiagnostics()` 返回 Promise，结构沿用 cx 既有 `{env,runtime,native,webSpeech}`，可直接赋给 `BKSpeech.getDiagnostics` / `CXSpeech.getDiagnostics`。`SharedTTS.diagnostics` 是当前运行时计数对象（供旧接口 `_diag` 读取）。

## NativeTTS 插件契约

- `getCapabilities()` 返回 `{protocolVersion:2,sessionId:true,preSynthesize:true|false,langRuns:true,setLoop:true}`。前端在能力缺失时走旧协议。新命令的 `sessionId` 是不透明字符串。`speak` 增加 `sessionId,startChar`（整数 UTF-16 偏移）和可选 `langRuns`（已按 start 升序的 `{start,lang}` 数组，首项 start=0，首项语言同 lang，只有多语言时传）。全文不裁剪，保留 `startSecs,totalSecs,rate,loop,title,artist`，末尾结束。`preSynthesize` 仅接收首段同语种的文本，绝不修改正在播放的会话和回调；关闭时无副作用。`stop/pause/resume/setRate/setLoop` 接收 sessionId，只对匹配的活动请求有效。旧命令缺失 id 兼容。`speak` 只在结束时 resolve `{status:'finished'|'cancelled'|'stopped',sessionId}` 或 reject 一次；原生负责息屏循环。`stop` 完成后才确认，兼容 `ttsStopped`。
- 原有 `ttsPosition {posMs,totalMs,done}`、`ttsProgress {done,total}`、`ttsStateChanged {state:'playing'|'paused'|'stopped'}`、`ttsStopped` 都携带 `sessionId`。位置额外提供 `chunkId`（块序号）、`chunkPosMs`（块内位置毫秒）、`mode:'media'|'direct'`、`cycle`（从 0 递增的循环次数）。`done` 表示从全文开头计的字符位置，`ttsProgress` 为已完成块边界。`ttsPosition` 只在播放启动后发，直读拟合值不用于证明出声。`ttsLog` 日志不含正文。原生每个合成/播放尝试带唯一内部 ID，拒绝迟到事件。
- `checkEngine({sessionId,lang})` 的 `initState` 为 `idle/initializing/ready/failed`，`languageStatus` 为 `unknown/available/missing/unsupported`。未就绪时 `zhAvailable` 为 null 或缺省。`engineName` 是系统默认引擎，不等于实际绑定。只在会话号一致时使用 `playbackInitState/playbackLang/playbackLanguageStatus/playbackVoice`，避免把直读失败后已释放的实例误报成初始化失败，也避免预取污染实际音色。诊断不采集正文或标题。

## 播放和故障处理

`TTSForegroundService` 串行分派，通知和音频焦点属于对应播放请求。`TtsDocument` 按语言和标点分块（最多 200 个 UTF-16 单元）。`TtsPlayback` 管尝试号、同块重试与终态；`AndroidPlayback` 接播放器、直读和事件；`TtsEngine` 管实例、初始化与合成；`TtsAudio` 在完成回调后校验文件和缓存键。保留引擎预热，空闲首块预合成默认关闭（`PRE_SYNTHESIZE=false`）；播放中的下一块预取独立于播放回调。

| 阶段 | 默认上限与处理 |
| --- | --- |
| 服务 / 引擎 | 服务启动 5 秒；初始化最多两次、每次 4 秒，明确失败立即重试。切换系统首选引擎后下次播放重新连接。 |
| 文件合成 | 每次 6 秒，通常同块最多两次，华为/荣耀快速策略一次；明确错误、超时和无效文件均不推进。 |
| 媒体 | 准备 4 秒，启动或块内位置未推进 5 秒，失败改用同块直读。只有播放器位置推进才刷新媒体保护。 |
| 直读 | 等 `onStart` 5 秒；完成限时 `max(12000, 8000 + 720 × 块长 / 速率)` 毫秒。暂停恢复或变速可能重复当前未确认块，不据预估值跳过正文。 |
| 网页 | 每句等待启动 8 秒，启动后单独保护完成；网络、合成和音频忙最多重试一次。没有网页接口时明确报错，不假装完成。 |

进度条用显示位置，续读与降级用已确认偏移。跨桥位置事件通常每 250 毫秒一次，首位置、块完成和终态单独发送。网页守卫只做最后保护，原生跨块、循环和计时不依赖 WebView。旧插件不带会话号，新前端串行停播后再启动，不发预合成，用 `startSecs/totalSecs` 定位；无法保证无标识的迟到事件完全隔离或修好旧原生内部故障。

## 真机验收（自动测试不能证明实际出声）

1. 在 KLE-AL00U 与另一台 Android 上，记录系统「文字转语音」试听、默认引擎和音频输出。分别冷启动立即播放和进入页面等 6 秒再播放。从「问题反馈 → 朗读诊断」记录初始化、请求语言、首位置、首次推进、实际听感及错误阶段。设备品牌或 Android API 级别不能证明鸿蒙版本。
2. 朗读多于两块的内容，首位置前暂停、恢复、变速、拖到 60% 和 100%，快速切页。核对停播不重开、无意外从头读、无错章。锁屏跨块与循环，通知栏暂停、恢复、停止，再回到前台核对状态。
3. 系统切换引擎后重放；分别用缺语言数据、不支持该语言和无法连接的配置检查提示。在没有 Web Speech 的 WebView 中必须能退出等待并再次点击。网页端验证第二句丢回调和切页取消。
4. 检查 books 600 段懒加载长章、bible 中英韩主译本与副译本过滤、cx 两套界面与跨天断点。安装包离线测试，另用旧壳配新前端验证兼容路径。
