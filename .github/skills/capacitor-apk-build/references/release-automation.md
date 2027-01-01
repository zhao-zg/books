# Release Automation

## 发布流程（热更 / 包更自动判定）

版本号格式 `X.Y.Z`：`Y` 为安装包基线（baseLine），`Z` 为热更号。
版本号统一由 `release.bat` 的发布方式选项调用 `scripts/bump_version.py` 递增：1 热更（第三段 +1）、2 包更（第二段 +1、第三段归 0）、3 不改版本号直接发布当前版本；不接受手输版本号，也不手工修改版本文件。

```bash
# 运行发布脚本，按提示选择发布方式
.\release.bat

# 也可单独递增版本号（供分步/脚本使用，之后在 release.bat 中选 3 发布当前版本）：
# python scripts/bump_version.py hot
# python scripts/bump_version.py apk
```

判定规则（`scripts/release_kind.py`，以本地最新合法 `vX.Y.Z` tag 为最近 APK 基线）：

- 当前基础包 `X.Y` 与 tag 相同、`Z` 更大：**热更**。提交版本文件与 changelog 后推送分支，并创建/推送 tag vX.Y.Z（同基础线走热更，同名 APK 供跨基础线/新装用户一步包更到最新）。
- 当前基础包 `X.Y` 大于 tag 基础包、`Z == 0`，或当前版本与 tag 相同（重发当前 APK）：**包更**。提交并推送分支，同时创建并推送 `vX.Y.Z` tag。
- 当前基础包大于 tag 但 `Z != 0`、版本回退或没有可用 tag：报错退出，重新运行 `release.bat` 选 2 包更，或先用 `scripts/bump_version.py apk` 调整版本。
- 无 tag 时按首次发布处理（包更）。

普通分支推送不发布。开发版仅通过 `dev-build.bat` 或手动运行 `dev-build.yml` 发布（`web` 热更、`apk` 安装包、`both` 两者）。正式版仅通过 `release.bat` 推送版本标签，签名 APK 发布成功后再部署同一提交的站点与热更。

## Version Code Calculation

Android requires an integer `versionCode`:

```bash
# From semantic version "1.2.3" → versionCode 1020003（新公式：major*1000000 + minor*10000 + patch）
VERSION_CODE=$(python3 scripts/version_code.py "$VERSION")
```

## Workflow Trigger Chain

```
热更：release.bat 选 1（内部调用 bump_version.py hot）→ 提交并推送分支 + tag vX.Y.Z
  ↓
android-release-offline.yml（tag 触发，构建同名 APK 供跨基础线/新装用户包更）
  ↓
deploy.yml（workflow_call，含 output/hot/）

包更：release.bat 选 2（内部调用 bump_version.py apk）→ 提交并推送分支 + tag vX.Y.Z
  ↓
android-release-offline.yml（构建签名 APK，创建 Release）
  ↓
deploy.yml（workflow_call）
```

> AI生成
