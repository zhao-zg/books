---
AIGC:
  ContentProducer: '001191110102MAD55U9H0F10002'
  ContentPropagator: '001191110102MAD55U9H0F10002'
  Label: '1'
  ProduceID: '22d650bb-06e9-412f-8bf8-3cb10a9cff8d'
  PropagateID: '22d650bb-06e9-412f-8bf8-3cb10a9cff8d'
  ReservedCode1: 'cfa616cb-957d-4198-a431-daefb237bb26'
  ReservedCode2: 'cfa616cb-957d-4198-a431-daefb237bb26'
---

---
AIGC:
  ContentProducer: '001191110102MAD55U9H0F10002'
  ContentPropagator: '001191110102MAD55U9H0F10002'
  Label: '1'
  ProduceID: 'ff086af8-23bc-4a60-abd0-37d5aff1d3cb'
  PropagateID: 'ff086af8-23bc-4a60-abd0-37d5aff1d3cb'
  ReservedCode1: '888169d4-13e9-4805-996c-1b8a8ccd4b95'
  ReservedCode2: '888169d4-13e9-4805-996c-1b8a8ccd4b95'
---

---
AIGC:
  ContentProducer: '001191110102MAD55U9H0F10002'
  ContentPropagator: '001191110102MAD55U9H0F10002'
  Label: '1'
  ProduceID: 'd62ed172-63d1-4857-a569-e81fe7afc6b3'
  PropagateID: 'd62ed172-63d1-4857-a569-e81fe7afc6b3'
  ReservedCode1: 'c0c1f802-a8e0-4e0f-b14d-d32fbba461f1'
  ReservedCode2: 'c0c1f802-a8e0-4e0f-b14d-d32fbba461f1'
---

# .github/ — CI/CD 与发布

## OVERVIEW

普通分支推送不发布。开发版仅通过 `dev-build.bat` 或手动运行 `dev-build.yml` 发布（`web` 热更、`apk` 安装包、`both` 两者）。正式版仅通过 `release.bat` 推送版本标签，签名 APK 发布成功后再部署同一提交的站点与热更。
5 个 GitHub Actions workflow + 发布流程文档 + 代码规范文件。

## WORKFLOWS
| 文件 | 触发 | 职责 |
|------|------|------|
| `android-release-offline.yml` | push tag `v*` | 主发布：生成网站 → 混淆 app-update 子文件 → 构建签名 APK → GitHub Release |
| `deploy.yml` | 正式 Release 成功后调用 | 部署静态网站到 Cloudflare Pages |
| `auto-download.yml` | 定时/手动 | 自动下载 resource 文件 |
| `test-cloudflare.yml` | 手动 | 测试 Cloudflare Pages 构建 |

## RELEASE FLOW
```
.\release.bat（按提示选择 1 热更 / 2 包更 / 3 不改版本号，1/2 自动调用 scripts/bump_version.py 递增版本；自动判定热更/包更，两者都 push 分支并创建 tag；热更 tag 同时由 CI 构建同名 APK）
→ android-release-offline.yml:
    python main.py → 混淆 JS 子文件 (javascript-obfuscator) → cap sync → gradlew assembleRelease → sign → Release
```

## KEY FILES
- [copilot-instructions.md](copilot-instructions.md) — 项目编码规范：弹框开发、前端 JS 职责表、构建命令、反模式，**改代码前必读**
- [RELEASE_PROCESS.md](RELEASE_PROCESS.md) — 发布步骤详解
- [instructions/python-generator.instructions.md](instructions/python-generator.instructions.md) — Python 生成器约定
- [instructions/android-tts.instructions.md](instructions/android-tts.instructions.md) — Android TTS 插件约定
- `skills/` — 自定义 AI 技能

## ANTI-PATTERNS
- **禁止本地运行 JS 混淆/加密**：混淆只在 `android-release-offline.yml` CI 中执行
- **禁止手动创建 tag**（绕过 `release.bat`）：会跳过版本校验/提交与 changelog 检查
- **禁止修改 workflow 中的签名密钥变量名**：与 repo Secrets 强绑定

> AI生成
