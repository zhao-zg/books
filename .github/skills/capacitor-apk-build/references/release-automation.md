# Release Automation

## 发布流程（热更 / 包更自动判定）

版本号格式 `X.Y.Z`：`Y` 为安装包基线（baseLine），`Z` 为热更号。
版本号由 `scripts/bump_version.py` 递增，`release.bat` 只读取当前版本并创建/推送 Git 产物，不再手工修改版本号。

```bash
# 热更：第三段 +1
python scripts/bump_version.py hot
# 包更：第二段 +1，第三段归 0
python scripts/bump_version.py apk

# 按当前版本与最近 APK tag 自动判定后发布
.\release.bat
```

判定规则（`scripts/release_kind.py`，以本地最新合法 `vX.Y.Z` tag 为最近 APK 基线）：

- 当前基础包 `X.Y` 与 tag 相同、`Z` 更大：**热更**。提交版本文件与 changelog 后推送分支，不打 tag。
- 当前基础包 `X.Y` 大于 tag 基础包、`Z == 0`，或当前版本与 tag 相同（重发当前 APK）：**包更**。提交并推送分支，同时创建并推送 `vX.Y.Z` tag。
- 当前基础包大于 tag 但 `Z != 0`、版本回退或没有可用 tag：报错退出，先用 `scripts/bump_version.py apk` 调整版本。
- 无 tag 时按首次发布处理（包更）。

热更由 `deploy.yml` 在分支推送后自动构建并发布 `output/hot/`；包更的 tag 触发 Android workflow 构建签名 APK。

## Version Code Calculation

Android requires an integer `versionCode`:

```bash
# From semantic version "1.2.3" → versionCode 10203
IFS='.' read -ra PARTS <<< "$VERSION"
VERSION_CODE=$((${PARTS[0]} * 10000 + ${PARTS[1]:-0} * 100 + ${PARTS[2]:-0}))
```

## Workflow Trigger Chain

```
热更：bump_version.py hot → release.bat（提交并推送分支，无 tag）
  ↓
deploy.yml → Cloudflare Pages + GitHub Pages（含 output/hot/）

包更：bump_version.py apk → release.bat（提交并推送分支 + tag vX.Y.Z）
  ↓
android-release-offline.yml（构建签名 APK，创建 Release）
  ↓
deploy.yml（workflow_dispatch 或分支推送）
```
