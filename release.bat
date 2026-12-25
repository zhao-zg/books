@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion

echo ============================================================
echo  发布新版本 - 书报
echo ============================================================
echo.

REM 读取当前版本号
for /f "tokens=2 delims=:, " %%a in ('findstr /C:"\"version\"" app_config.json') do (
    set CURRENT_VERSION=%%a
    set CURRENT_VERSION=!CURRENT_VERSION:"=!
)

echo 当前版本: v!CURRENT_VERSION!
echo.

REM 版本号由 scripts/bump_version.py 统一维护（hot / apk），这里只校验并发布当前版本
python -c "import re,sys; sys.exit(0 if re.match(r'^\d+\.\d+\.\d+$', sys.argv[1]) else 1)" "!CURRENT_VERSION!"
if errorlevel 1 (
    echo ✗ 当前版本号 !CURRENT_VERSION! 不是 X.Y.Z 格式
    echo   发布 APK 前请先运行: python scripts/bump_version.py apk
    exit /b 1
)
set NEW_VERSION=!CURRENT_VERSION!
echo 将发布当前版本: v!NEW_VERSION!
echo 如需修改版本号，请先运行:
echo   python scripts/bump_version.py apk    (提升基础包版本，发布 APK)
echo   python scripts/bump_version.py hot    (仅热更)
echo.

REM 根据当前版本号与最近 APK tag 判定热更还是包更
set RELEASE_KIND=
set LATEST_TAG=
for /f "tokens=1,2" %%a in ('python scripts/release_kind.py --version !CURRENT_VERSION!') do (
    set RELEASE_KIND=%%a
    set LATEST_TAG=%%b
)
if /i "!RELEASE_KIND!"=="hot" goto :kind_hot
if /i "!RELEASE_KIND!"=="apk" goto :kind_apk
echo ✗ 无法判定发布类型，请检查版本号与 git tag 标签
exit /b 1

:kind_hot
echo 发布类型: 热更（不创建 tag，推送分支后由 deploy.yml 自动发布）
if defined LATEST_TAG if not "!LATEST_TAG!"=="-" echo 最近 APK 标签: !LATEST_TAG!
goto :kind_done

:kind_apk
echo 发布类型: 包更（将创建并推送 tag v!NEW_VERSION!，由 CI 构建 APK）
if defined LATEST_TAG if not "!LATEST_TAG!"=="-" echo 最近 APK 标签: !LATEST_TAG!
goto :kind_done

:kind_done
echo.

REM 检查版本文件是否有未提交的修改（由 bump_version.py 生成）
set VERSION_DIRTY=0
git diff --quiet -- app_config.json >nul 2>&1
if errorlevel 1 set VERSION_DIRTY=1
git diff --cached --quiet -- app_config.json >nul 2>&1
if errorlevel 1 set VERSION_DIRTY=1

echo.

REM ============================================================
REM  版本更新内容（Changelog）
REM ============================================================

REM 检查该版本 tag 是否已存在（重发场景）
set IS_REPUBLISH=0
git rev-parse v!NEW_VERSION! >nul 2>&1
if not errorlevel 1 set IS_REPUBLISH=1

set WRITE_CHANGELOG=1
if "!IS_REPUBLISH!"=="0" goto :do_changelog_input
echo 检测到 v!NEW_VERSION! 已发布过（重发模式）
set /p UPDATE_CL="是否更新此版本的更新内容？(y/n，直接回车跳过): "
if /i "!UPDATE_CL!"=="y" goto :do_changelog_input
set WRITE_CHANGELOG=0
goto :after_changelog

:do_changelog_input
echo.
python update_changelog.py --version !NEW_VERSION!
if errorlevel 1 echo ⚠ changelog 写入失败，但继续发布流程
echo.

:after_changelog

REM 将配置修改和 changelog 公示完毕

REM 最后确认：推送 tag/部署不可撤销
set CONFIRM_PROMPT=确认发布 v!NEW_VERSION! 吗？(y/n): 
if /i "!RELEASE_KIND!"=="hot" set CONFIRM_PROMPT=确认发布热更 v!NEW_VERSION! 吗？不创建 tag，推送分支后由 deploy.yml 自动发布 (y/n): 
if /i "!RELEASE_KIND!"=="apk" set CONFIRM_PROMPT=确认发布包更 v!NEW_VERSION! 吗？将创建并推送 tag v!NEW_VERSION!，由 CI 构建 APK (y/n): 
set /p CONFIRM=!CONFIRM_PROMPT!
if /i not "!CONFIRM!"=="y" (
    echo 已取消
    exit /b 0
)

echo.
echo === 提交版本文件与更新内容 ===

REM 统一提交版本文件与 changelog（版本文件由 bump_version.py 修改）
set CHANGELOG_DIRTY=0
if not "!WRITE_CHANGELOG!"=="1" goto :after_changelog_dirty
if not exist changelog.json goto :after_changelog_dirty
git diff --quiet -- changelog.json >nul 2>&1
if errorlevel 1 set CHANGELOG_DIRTY=1
git diff --cached --quiet -- changelog.json >nul 2>&1
if errorlevel 1 set CHANGELOG_DIRTY=1
:after_changelog_dirty
if "!VERSION_DIRTY!"=="1" goto :commit_version_change
if "!CHANGELOG_DIRTY!"=="1" goto :commit_changelog
goto :after_commit

:commit_version_change
echo 提交版本更新...
git add app_config.json
if "!CHANGELOG_DIRTY!"=="1" git add changelog.json
git commit -m "更新版本号到 v!NEW_VERSION!"
if errorlevel 1 (
    echo ✗ 提交版本更新失败
    exit /b 1
)
echo ✓ 版本更新已提交
echo.
goto :after_commit

:commit_changelog
echo 提交更新内容...
git add changelog.json
git commit -m "更新 v!NEW_VERSION! 更新内容"
if errorlevel 1 (
    echo ✗ 提交更新内容失败
    exit /b 1
)
echo ✓ changelog 已提交
echo.

:after_commit

echo === 推送分支 ===
git push
if errorlevel 1 (
    echo ✗ 推送分支失败
    exit /b 1
)
echo ✓ 分支已推送

if /i "!RELEASE_KIND!"=="hot" goto :hot_done

echo.
echo === 创建并推送 APK tag ===

REM 检查 tag 是否已存在，若不存在则先删除
git rev-parse v!NEW_VERSION! >nul 2>&1
if not errorlevel 1 (
    echo Tag v!NEW_VERSION! 已存在，正在删除并重新发布...
    git tag -d v!NEW_VERSION!
    git push origin :refs/tags/v!NEW_VERSION! >nul 2>&1
    echo ✓ 已删除旧 Tag v!NEW_VERSION!
)

REM 创建 tag
git tag -a v!NEW_VERSION! -m "Release v!NEW_VERSION!"
if errorlevel 1 (
    echo ✗ 创建 tag 失败
    exit /b 1
)
echo ✓ Tag v!NEW_VERSION! 已创建

REM 推送 tag
git push origin v!NEW_VERSION!
if errorlevel 1 (
    echo ✗ 推送 tag 失败
    exit /b 1
)
echo ✓ Tag v!NEW_VERSION! 已推送到 GitHub

echo.
echo ============================================================
echo ✓ 包更发布完成！
echo ============================================================
echo.
echo GitHub Actions 将自动：
echo   1. 构建离线版 APK
echo   2. 创建 GitHub Release
echo   3. 上传 APK 到 Release
echo.
echo 查看构建进度：
echo https://github.com/zhao-zg/books/actions
echo.

pause
exit /b 0

:hot_done
echo.
echo ============================================================
echo ✓ 热更版本已推送！
echo ============================================================
echo.
echo deploy.yml 将自动构建热更并发布到站点
echo 不会构建 APK；如需发 APK 请用 bump_version.py apk 提升基础包版本
echo.
echo 查看部署进度：
echo https://github.com/zhao-zg/books/actions
echo.

pause
exit /b 0
