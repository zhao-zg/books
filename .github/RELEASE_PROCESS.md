---
AIGC:
  ContentProducer: '001191110102MAD55U9H0F10002'
  ContentPropagator: '001191110102MAD55U9H0F10002'
  Label: '1'
  ProduceID: '0cb57421-cbab-4deb-9291-e2d6bfe04b50'
  PropagateID: '0cb57421-cbab-4deb-9291-e2d6bfe04b50'
  ReservedCode1: '95e6cbc7-4587-47b3-97b2-f1c9f799a40f'
  ReservedCode2: '95e6cbc7-4587-47b3-97b2-f1c9f799a40f'
---

---
AIGC:
  ContentProducer: '001191110102MAD55U9H0F10002'
  ContentPropagator: '001191110102MAD55U9H0F10002'
  Label: '1'
  ProduceID: '7bef9db1-1064-43d4-a4e3-2dcf3f36acf2'
  PropagateID: '7bef9db1-1064-43d4-a4e3-2dcf3f36acf2'
  ReservedCode1: 'b0bd0063-a202-4cbe-966b-74213509eac1'
  ReservedCode2: 'b0bd0063-a202-4cbe-966b-74213509eac1'
---

---
AIGC:
  ContentProducer: '001191110102MAD55U9H0F10002'
  ContentPropagator: '001191110102MAD55U9H0F10002'
  Label: '1'
  ProduceID: '638960de-a7dd-445a-9b1c-a0b707f5bc80'
  PropagateID: '638960de-a7dd-445a-9b1c-a0b707f5bc80'
  ReservedCode1: 'aebf384d-0e03-4315-8201-5322089d2fd2'
  ReservedCode2: 'aebf384d-0e03-4315-8201-5322089d2fd2'
---

---
AIGC:
  ContentProducer: '001191110102MAD55U9H0F10002'
  ContentPropagator: '001191110102MAD55U9H0F10002'
  Label: '1'
  ProduceID: '4d97ea82-30ab-4ae4-8597-11d7c126251b'
  PropagateID: '4d97ea82-30ab-4ae4-8597-11d7c126251b'
  ReservedCode1: 'de86012b-2848-4bb3-9310-41fd2fb7b81e'
  ReservedCode2: 'de86012b-2848-4bb3-9310-41fd2fb7b81e'
---

# 🚀 发布流程说明

## 📋 完整的发布流程

### 1️⃣ 本地发布（推荐）

```bash
# 运行发布脚本，按提示选择发布方式（1/2 会调用 scripts/bump_version.py 递增版本号；3 不改版本号，直接发布当前版本）
#   1. 热更（第三段 +1）  2. 包更（第二段 +1、第三段归 0）
.\release.bat

# 随后会自动：
# - 根据版本号与最近 APK tag 判定热更/包更
# - 校验并提交当前版本号（app_config.json）与 changelog
# - 推送分支，并创建、推送 tag vX.Y.Z（热更也会打 tag，由 CI 构建同名 APK 供跨基础线/新装用户包更）
# - 分支推送不发布；tag 触发签名 APK 发布，成功后调用 deploy.yml 部署同一版本站点（含 output/hot/）

# 也可单独递增版本号（供分步/脚本使用，之后在 release.bat 中选 3 发布当前版本）：
# python scripts/bump_version.py hot   # 热更：第三段 +1
# python scripts/bump_version.py apk   # 包更：第二段 +1，第三段归 0
```

### 2️⃣ GitHub Actions 自动构建

Tag 推送后，GitHub Actions 会自动：

```
✅ 1. 安装依赖
✅ 2. 生成静态网站 (python main.py)
✅ 3. 🔐 混淆 app-update 子文件 (保护下载地址)
✅ 4. 生成版本信息
✅ 5. 同步到 Capacitor
✅ 6. 构建 Android APK
✅ 7. 签名 APK
✅ 8. 创建 GitHub Release
✅ 9. 上传加密后的 APK
```

### 3️⃣ 验证发布

访问 Release 页面查看：
```
https://github.com/zhao-zg/books/releases
```

---

## 🔐 安全特性

### app-update 子文件自动混淆

在 GitHub Actions 构建过程中，会自动混淆 `output/js/app-update/` 目录下的所有 JS 子文件：

**加密内容：**
- ✅ 下载地址
- ✅ 镜像链接
- ✅ 更新逻辑

**加密效果：**
```javascript
// 原始代码（明文）
mirrors: [
    'https://gh-proxy.com/',
    'https://ghproxy.net/',
    ...
]

// 加密后（完全不可读）
var _d='ΩΨΦΩΨΦΩΨΦ...';
function _dec(e,k){...}
```

---

## ⚠️ 注意事项

### ✅ 本地开发

**不要**在本地运行加密：
```bash
# ❌ 本地不要执行
npm run encrypt:app-update

# ✅ 只需正常开发
python main.py
npm run android:dev
```

### ✅ GitHub Actions

加密**只在 GitHub Actions 中自动进行**：
- 本地仓库保持原始文件
- 构建时自动加密
- 发布的 APK 包含加密版本

---

## 🔄 发布版本更新

### 快速发布

```bash
# 1. 运行发布脚本，按提示选择 1 热更 / 2 包更 / 3 不改版本号
#    （选 1/2 时脚本自动调用 scripts/bump_version.py 递增版本号）
.\release.bat

# 2. 提交版本文件与 changelog 并推送分支（自动判定热更/包更）
# 热更与包更都会创建并推送 tag vX.Y.Z：
# 普通分支推送不发布，正式 Release 成功后才部署站点热更清单
# tag 触发 CI 构建同名 APK（热更版本供跨基础线/新装用户一步包更到最新）

# 3. 等待 GitHub Actions 完成
```

### 查看进度

```
https://github.com/zhao-zg/books/actions
```

---

## 📊 版本号规范

使用语义化版本：`主版本.次版本.修订号`

**示例：**
- `1.0.0` - 首个正式版本
- `1.1.0` - 新增功能
- `1.1.1` - 修复 bug
- `2.0.0` - 重大更新

---

## 🆘 常见问题

### Q: 本地如何测试加密？

A: 不需要！只在 GitHub Actions 中加密，本地保持原始文件便于开发。

### Q: 如果需要手动加密怎么办？

A: 
```bash
npm run encrypt:app-update  # 加密
npm run restore:app-update  # 恢复
```

### Q: 如何验证 APK 是否已加密？

A: 解压 APK 查看 `assets/output/js/app-update/` 目录下的 JS 文件，应该看到混淆后的代码。

---

## 📝 工作流文件

混淆步骤位于：
```
.github/workflows/android-release-offline.yml
```

关键步骤：
```yaml
- name: 🔐 执行 JS 混淆
  run: |
    # 混淆 app-update 子文件（已拆分为多文件目录）
    for f in output/js/app-update/*.js; do
      npx javascript-obfuscator "$f" --output "$f" ...
    done
```

> AI生成

---

## 🧪 开发版构建与更新（GitHub 打包开发版）

开发通道不依赖正式 tag / 版本号提升，产物与正式通道完全隔离：

- **热更开发版**：手动运行 `dev-build.yml`（`web` 或 `both`）时构建，发布到 `dev-site` 分支（`raw.githubusercontent.com/<owner>/<repo>/dev-site/hot/release.json`，并自动回退 `config.yaml` 里的 `github_mirrors` 前缀）。版本格式 `X.Y.(1000+run_number)-dev.<run>.<sha8>`。
- **安装包开发版**：在 GitHub Actions 手动运行 `开发版构建（热更 / 包更）`，`mode` 选 `both` 或 `apk`；它会复用现有 Android 构建工作流（`dev_build: true`），把 `<App>-dev.apk` 与 `dev-apk.json` 覆盖上传到名为 `dev` 的预发布（不是正式 Release，`releases/latest` 不受影响）。
- **本地触发脚本**：项目根目录 `dev-build.bat`（等价于 `python scripts/dev_build.py`）——交互选择 `both / apk / web`，经 GitHub CLI（`gh`）触发 `dev-build.yml`（需先 `gh auth login`，并把改动提交推送到远端；CI 构建的是远端分支内容）。支持 `--mode apk`、`--wait`（等待构建结束）、`--download`（下载 `dev` 预发布的 `<App>-dev.apk` 与 `dev-apk.json` 到项目根目录）、`--dry-run`（只打印命令）。
- **App 内入口**：打开「检查更新」弹框后，**连续点击弹框顶部标题文字 10 下**（每下间隔 ≤ 800ms），弹框底部出现「开发者选项（GitHub 开发版）」：可「更新热更开发版」「更新安装包开发版」（仅 APK）「恢复正式版」；再次连点 10 下或点「隐藏开发选项」可收起。解锁状态保存在本机 `hot_dev_unlocked`。
- **版本号**：正式与开发版统一使用新 versionCode 公式 `major*1000000 + minor*10000 + patch`（见 `scripts/version_code.py`）；开发版 `patch = 1000 + run_number`。已安装的旧公式正式包可直接升级开发版；开发 APK 可被下一基础线正式包覆盖，但同基础线正式包不能降级覆盖开发 APK（需卸载或等下一基础线）。
- **地址保护**：开发版地址集合不写在明文 JS 中；构建期由 `scripts/dev_channel.py` 生成 `devCfg`（RC4 口令加密 + BASE64）写入 `remote-config.js` 的 `CX_SERVERS.devCfg`/`BK_SERVERS.devCfg`（四端地址统一收口到 `js/remote-config.js`，构建期/CI 经 `javascript-obfuscator` 混淆），客户端 `hot-update.js` 运行时解密。
- **限制**：热更开发版只适用于与 `release.json.baseLine` 相同的安装包（不一致时请先更新安装包开发版）；开发通道只升不降（回退先「恢复正式版」再重新更新）；`run_number` 需小于 9000，正式 patch 需小于 1000（脚本会校验）。
