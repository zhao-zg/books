package com.books.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.res.AssetManager;
import com.getcapacitor.Bridge;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * 原生壳热更插件（M1）。
 *
 * 负责：
 * 1. 冷启动守卫：pending 壳连续启动失败 2 次后回滚到上一个壳或内置启动壳；
 * 2. stageShell：下载 ZIP、校验大小/SHA256、按 manifest 逐文件校验并原子落盘；
 * 3. activateShell / rollbackShell / markBootOk / cleanupShells；
 * 4. installBundledSeeds：解压 APK 内置的 seed-shell.zip（内容种子仍由 JS 写入 Cache Storage）。
 *
 * 与 shared/shell-update.js、src/boot/shell-updater.js 协议一致。
 */
@CapacitorPlugin(name = "Shell")
public class ShellPlugin extends Plugin {

    private static final String GUARD_PREFS = "cx_shell_guard";
    private static final String WEBVIEW_PREFS = "CapWebViewSettings";
    private static final String CAP_SERVER_PATH = "serverBasePath";
    /** 连续失败阈值：与 JS 侧 boot.js 的 attempts >= 2 保持一致 */
    private static final int MAX_BOOT_ATTEMPTS = 2;

    // ---------- 冷启动守卫（必须在 Bridge 加载 WebView 之前调用） ----------

    /**
     * 检查上次激活的壳是否连续启动失败。必须在 super.onCreate() 之前调用。
     * 达到阈值时：回滚到 previousDir（存在则写入 serverBasePath），否则清空 serverBasePath
     * 让 Capacitor 回到内置启动壳（assets/public）。
     */
    public static void prepareBoot(Context context) {
        SharedPreferences guard = context.getSharedPreferences(GUARD_PREFS, Context.MODE_PRIVATE);
        if (!guard.getBoolean("pending", false)) {
            return;
        }
        String shellDir = guard.getString("shellDir", "");
        String shellVersion = guard.getString("shellVersion", "");
        SharedPreferences web = context.getSharedPreferences(WEBVIEW_PREFS, Context.MODE_PRIVATE);
        String current = web.getString(CAP_SERVER_PATH, "");
        if (shellDir.isEmpty() || !shellDir.equals(current)) {
            // serverBasePath 已被清空/替换（例如 APK 升级 isNewBinary 清空），旧 pending 失效，清除标记
            guard.edit().putBoolean("pending", false).putInt("attempts", 0).apply();
            return;
        }
        int attempts = guard.getInt("attempts", 0) + 1;
        if (attempts < MAX_BOOT_ATTEMPTS) {
            guard.edit().putInt("attempts", attempts).apply();
            return;
        }
        // 触发回滚
        String previousDir = guard.getString("previousDir", "");
        String previousVersion = guard.getString("previousVersion", "");
        SharedPreferences.Editor g = guard.edit();
        g.putBoolean("pending", false);
        g.putInt("attempts", 0);
        g.putString("lastFailure", shellVersion);
        g.putLong("rolledBackAt", System.currentTimeMillis());
        if (!previousDir.isEmpty() && new File(previousDir).isDirectory()) {
            web.edit().putString(CAP_SERVER_PATH, previousDir).apply();
            g.putString("shellDir", previousDir);
            g.putString("shellVersion", previousVersion);
        } else {
            web.edit().putString(CAP_SERVER_PATH, "").apply();
            g.putString("shellDir", "");
            g.putString("shellVersion", "");
        }
        g.apply();
        // 删除失败的壳目录（不得删除 previous）
        if (!shellDir.equals(previousDir)) {
            deleteDir(new File(shellDir));
        }
    }

    // ---------- 查询 ----------

    @PluginMethod
    public void getBaseInfo(PluginCall call) {
        try {
            JSONObject meta = readAssetJson("public/boot-meta.json");
            JSObject ret = new JSObject();
            if (meta != null) {
                ret.put("namespace", meta.optString("namespace", ""));
                ret.put("baseVersion", meta.optString("baseVersion", ""));
                ret.put("capabilities", meta.optJSONArray("capabilities") == null ? new JSONArray() : meta.optJSONArray("capabilities"));
                ret.put("seedShellVersion", meta.optString("seedShellVersion", ""));
                ret.put("seedDataVersion", meta.optString("seedDataVersion", ""));
            }
            ret.put("native", true);
            PackageInfo info = getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), 0);
            ret.put("appVersion", info.versionName);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("读取内置配置失败: " + e.getMessage());
        }
    }

    @PluginMethod
    public void getShellState(PluginCall call) {
        try {
            SharedPreferences web = getContext().getSharedPreferences(WEBVIEW_PREFS, Context.MODE_PRIVATE);
            String currentPath = web.getString(CAP_SERVER_PATH, "");
            JSObject ret = new JSObject();
            ret.put("currentPath", currentPath);
            ret.put("currentVersion", versionFromPath(currentPath));
            ret.put("guard", readGuard());
            ret.put("platform", "android");
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("读取壳状态失败: " + e.getMessage());
        }
    }

    // ---------- 下载并落盘热更壳 ----------

    @PluginMethod
    public void stageShell(final PluginCall call) {
        runAsync(call, () -> {
            JSONObject data = call.getData();
            String shellVersion = safeVersion(data.optString("shellVersion", ""));
            if (shellVersion.isEmpty()) {
                throw new IllegalArgumentException("shellVersion 非法");
            }
            JSONObject manifest = optJsonObject(data, "manifest");
            if (manifest == null) {
                throw new IllegalArgumentException("缺少 manifest");
            }
            String manifestVersion = manifest.optString("shellVersion", "");
            if (!manifestVersion.isEmpty() && !manifestVersion.equals(shellVersion)) {
                throw new IllegalArgumentException("manifest 版本与目标版本不一致");
            }
            String ns = manifest.optString("namespace", data.optString("namespace", ""));
            JSONObject pack = optJsonObject(data, "pack");
            if (pack == null) {
                throw new IllegalArgumentException("缺少 pack");
            }
            List<String> urls = new ArrayList<>();
            JSONArray arr = data.optJSONArray("urls");
            if (arr != null) {
                for (int i = 0; i < arr.length(); i++) {
                    String u = arr.optString(i, "");
                    if (!u.isEmpty()) {
                        urls.add(u);
                    }
                }
            }
            String single = data.optString("url", "");
            if (urls.isEmpty() && !single.isEmpty()) {
                urls.add(single);
            }
            if (urls.isEmpty()) {
                throw new IllegalArgumentException("缺少下载地址");
            }

            File root = shellRoot();
            if (!root.isDirectory() && !root.mkdirs()) {
                throw new IOException("无法创建壳目录");
            }
            File target = new File(root, shellVersion);
            boolean ready = new File(target, "shell-meta.json").isFile() && new File(target, "index.html").isFile();
            JSObject ret = new JSObject();
            ret.put("shellVersion", shellVersion);
            ret.put("dir", target.getAbsolutePath());
            if (ready && !data.optBoolean("force", false)) {
                ret.put("skipped", true);
                ret.put("files", countFiles(target));
                return ret;
            }

            File tmpZip = new File(getContext().getCacheDir(), "shell-" + shellVersion + "-" + System.nanoTime() + ".zip");
            File staging = new File(root, ".staging-" + shellVersion + "-" + System.nanoTime());
            try {
                downloadAndVerify(urls, tmpZip, pack.optLong("size", 0), pack.optString("sha256", ""));
                extractShellZip(tmpZip, manifest, staging, ns, shellVersion);
                if (target.exists() && !deleteDir(target)) {
                    throw new IOException("无法替换旧壳目录");
                }
                if (!staging.renameTo(target)) {
                    throw new IOException("落盘壳目录失败");
                }
                ret.put("skipped", false);
                ret.put("files", countFiles(target));
                return ret;
            } finally {
                deleteQuietly(tmpZip);
                deleteDir(staging);
            }
        });
    }

    // ---------- 激活 / 回退 / 确认 ----------

    @PluginMethod
    public void activateShell(final PluginCall call) {
        runAsync(call, () -> {
            JSONObject data = call.getData();
            String shellVersion = safeVersion(data.optString("shellVersion", ""));
            if (shellVersion.isEmpty()) {
                throw new IllegalArgumentException("shellVersion 非法");
            }
            boolean persist = data.optBoolean("persist", true);
            boolean reload = data.optBoolean("reload", true);
            File root = shellRoot();
            File dir = new File(root, shellVersion);
            File metaFile = new File(dir, "shell-meta.json");
            if (!dir.isDirectory() || !metaFile.isFile() || !new File(dir, "index.html").isFile()) {
                throw new IOException("壳目录不完整: " + dir.getAbsolutePath());
            }
            String targetPath = dir.getCanonicalPath();
            SharedPreferences web = getContext().getSharedPreferences(WEBVIEW_PREFS, Context.MODE_PRIVATE);
            String oldPath = web.getString(CAP_SERVER_PATH, "");
            String prevDir = "";
            String prevVer = "";
            if (!oldPath.isEmpty() && !oldPath.equals(targetPath) && new File(oldPath).isDirectory()) {
                prevDir = oldPath;
                prevVer = versionFromPath(oldPath);
            }
            // 写入守卫：pending=true，attempts=0
            SharedPreferences guard = getContext().getSharedPreferences(GUARD_PREFS, Context.MODE_PRIVATE);
            guard.edit()
                    .putBoolean("pending", true)
                    .putInt("attempts", 0)
                    .putString("shellDir", targetPath)
                    .putString("shellVersion", shellVersion)
                    .putString("previousDir", prevDir)
                    .putString("previousVersion", prevVer)
                    .apply();
            if (persist) {
                web.edit().putString(CAP_SERVER_PATH, targetPath).apply();
            }
            Bridge bridge = getBridge();
            if (reload) {
                bridge.setServerBasePath(targetPath);
                if (!persist) {
                    // 仅本次运行使用，冷启动仍回内置壳
                    web.edit().remove(CAP_SERVER_PATH).apply();
                }
            } else {
                bridge.getLocalServer().hostFiles(targetPath);
                if (!persist) {
                    web.edit().remove(CAP_SERVER_PATH).apply();
                }
            }
            JSObject ret = new JSObject();
            ret.put("shellVersion", shellVersion);
            ret.put("dir", targetPath);
            ret.put("persisted", persist);
            return ret;
        });
    }

    @PluginMethod
    public void rollbackShell(final PluginCall call) {
        runAsync(call, () -> performRollback(call.getData().optBoolean("reload", true)));
    }

    @PluginMethod
    public void markBootOk(final PluginCall call) {
        try {
            SharedPreferences web = getContext().getSharedPreferences(WEBVIEW_PREFS, Context.MODE_PRIVATE);
            String current = web.getString(CAP_SERVER_PATH, "");
            SharedPreferences guard = getContext().getSharedPreferences(GUARD_PREFS, Context.MODE_PRIVATE);
            String shellDir = guard.getString("shellDir", "");
            if (guard.getBoolean("pending", false) && (shellDir.isEmpty() || shellDir.equals(current))) {
                guard.edit()
                        .putBoolean("pending", false)
                        .putInt("attempts", 0)
                        .putString("lastFailure", "")
                        .apply();
            }
            JSObject ret = new JSObject();
            ret.put("ok", true);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("确认启动失败: " + e.getMessage());
        }
    }

    @PluginMethod
    public void reportBootFail(final PluginCall call) {
        runAsync(call, () -> {
            SharedPreferences web = getContext().getSharedPreferences(WEBVIEW_PREFS, Context.MODE_PRIVATE);
            String current = web.getString(CAP_SERVER_PATH, "");
            SharedPreferences guard = getContext().getSharedPreferences(GUARD_PREFS, Context.MODE_PRIVATE);
            String shellDir = guard.getString("shellDir", "");
            JSObject ret = new JSObject();
            if (!guard.getBoolean("pending", false) || !shellDir.equals(current)) {
                ret.put("rolledBack", false);
                ret.put("attempts", guard.getInt("attempts", 0));
                return ret;
            }
            int attempts = guard.getInt("attempts", 0) + 1;
            if (attempts < MAX_BOOT_ATTEMPTS) {
                guard.edit().putInt("attempts", attempts).apply();
                ret.put("rolledBack", false);
                ret.put("attempts", attempts);
                return ret;
            }
            ret = performRollback(true);
            ret.put("attempts", attempts);
            return ret;
        });
    }

    /** 执行回滚，返回 {rolledBack, shellVersion, needsBootPage} */
    private JSObject performRollback(boolean reload) throws IOException {
        SharedPreferences guard = getContext().getSharedPreferences(GUARD_PREFS, Context.MODE_PRIVATE);
        SharedPreferences web = getContext().getSharedPreferences(WEBVIEW_PREFS, Context.MODE_PRIVATE);
        String failedDir = guard.getString("shellDir", "");
        String failedVer = guard.getString("shellVersion", "");
        String previousDir = guard.getString("previousDir", "");
        String previousVersion = guard.getString("previousVersion", "");
        JSObject ret = new JSObject();
        SharedPreferences.Editor g = guard.edit();
        g.putBoolean("pending", false)
                .putInt("attempts", 0)
                .putString("lastFailure", failedVer)
                .putLong("rolledBackAt", System.currentTimeMillis());
        Bridge bridge = getBridge();
        if (!previousDir.isEmpty() && new File(previousDir).isDirectory() && new File(previousDir, "shell-meta.json").isFile()) {
            web.edit().putString(CAP_SERVER_PATH, previousDir).apply();
            g.putString("shellDir", previousDir).putString("shellVersion", previousVersion);
            g.apply();
            if (reload) {
                bridge.setServerBasePath(previousDir);
            } else {
                bridge.getLocalServer().hostFiles(previousDir);
            }
            if (!failedDir.isEmpty() && !failedDir.equals(previousDir)) {
                deleteDir(new File(failedDir));
            }
            ret.put("rolledBack", true);
            ret.put("shellVersion", previousVersion);
            ret.put("needsBootPage", false);
            return ret;
        }
        web.edit().putString(CAP_SERVER_PATH, "").apply();
        g.putString("shellDir", "").putString("shellVersion", "");
        g.apply();
        if (reload) {
            bridge.setServerAssetPath("public");
        } else {
            bridge.getLocalServer().hostAssets("public");
        }
        if (!failedDir.isEmpty()) {
            deleteDir(new File(failedDir));
        }
        ret.put("rolledBack", true);
        ret.put("shellVersion", "");
        ret.put("needsBootPage", true);
        return ret;
    }

    // ---------- 清理 ----------

    @PluginMethod
    public void cleanupShells(final PluginCall call) {
        runAsync(call, () -> {
            JSONObject data = call.getData();
            Set<String> keep = new HashSet<>();
            JSONArray arr = data.optJSONArray("keep");
            if (arr != null) {
                for (int i = 0; i < arr.length(); i++) {
                    String v = safeVersion(arr.optString(i, ""));
                    if (!v.isEmpty()) {
                        keep.add(v);
                    }
                }
            }
            SharedPreferences web = getContext().getSharedPreferences(WEBVIEW_PREFS, Context.MODE_PRIVATE);
            String current = web.getString(CAP_SERVER_PATH, "");
            if (!current.isEmpty()) {
                keep.add(versionFromPath(current));
            }
            SharedPreferences guard = getContext().getSharedPreferences(GUARD_PREFS, Context.MODE_PRIVATE);
            String guardShell = guard.getString("shellDir", "");
            if (!guardShell.isEmpty()) {
                keep.add(versionFromPath(guardShell));
            }
            File root = shellRoot();
            JSONArray removed = new JSONArray();
            File[] children = root.listFiles();
            if (children != null) {
                long now = System.currentTimeMillis();
                for (File child : children) {
                    String name = child.getName();
                    if (keep.contains(name)) {
                        continue;
                    }
                    if (name.startsWith(".staging-")) {
                        // 只清理超过 1 小时的残留 staging，避免误删正在写入的壳
                        if (now - child.lastModified() > 60L * 60L * 1000L) {
                            deleteDir(child);
                        }
                        continue;
                    }
                    if (child.isDirectory() && deleteDir(child)) {
                        removed.put(name);
                    }
                }
            }
            JSObject ret = new JSObject();
            ret.put("removed", removed);
            return ret;
        });
    }

    // ---------- APK 内置种子 ----------

    @PluginMethod
    public void installBundledSeeds(final PluginCall call) {
        runAsync(call, () -> {
            JSONObject data = call.getData();
            String kind = data.optString("kind", "shell");
            boolean force = data.optBoolean("force", false);
            JSONObject meta = readAssetJson("public/boot-meta.json");
            if (meta == null) {
                throw new IOException("内置 boot-meta.json 不存在");
            }
            JSObject ret = new JSObject();
            if (kind.equals("shell") || kind.equals("all")) {
                String ns = meta.optString("namespace", "");
                String sv = safeVersion(meta.optString("seedShellVersion", ""));
                JSONObject seed = meta.optJSONObject("seedShell");
                if (sv.isEmpty() || seed == null) {
                    throw new IOException("内置壳种子信息缺失");
                }
                File root = shellRoot();
                if (!root.isDirectory() && !root.mkdirs()) {
                    throw new IOException("无法创建壳目录");
                }
                File target = new File(root, sv);
                boolean ready = new File(target, "shell-meta.json").isFile() && new File(target, "index.html").isFile();
                if (ready && !force) {
                    ret.put("shellVersion", sv);
                    ret.put("dir", target.getAbsolutePath());
                    ret.put("skipped", true);
                    ret.put("files", countFiles(target));
                } else {
                    File tmp = new File(getContext().getCacheDir(), "seed-shell-" + sv + "-" + System.nanoTime() + ".zip");
                    File staging = new File(root, ".staging-seed-" + sv + "-" + System.nanoTime());
                    try {
                        copyAsset("public/seed-shell.zip", tmp, seed.optLong("size", 0), seed.optString("sha256", ""));
                        unzipSeed(tmp, staging, ns, sv);
                        if (target.exists() && !deleteDir(target)) {
                            throw new IOException("无法替换旧壳目录");
                        }
                        if (!staging.renameTo(target)) {
                            throw new IOException("落盘种子壳失败");
                        }
                    } finally {
                        deleteQuietly(tmp);
                        deleteDir(staging);
                    }
                    ret.put("shellVersion", sv);
                    ret.put("dir", target.getAbsolutePath());
                    ret.put("skipped", false);
                    ret.put("files", countFiles(target));
                }
            }
            if (kind.equals("content") || kind.equals("all")) {
                // 内容种子仍需写入 WebView 的 Cache Storage，由 JS 侧 installContentSeed 处理
                ret.put("dataVersion", meta.optString("seedDataVersion", ""));
                ret.put("contentSupported", false);
            }
            return ret;
        });
    }

    // ---------- 工具函数 ----------

    private interface Work {
        JSObject run() throws Exception;
    }

    /** 在后台线程执行耗时操作，结果抛回主线程 resolve/reject */
    private void runAsync(final PluginCall call, final Work work) {
        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    final JSObject ret = work.run();
                    getActivity().runOnUiThread(new Runnable() {
                        @Override
                        public void run() {
                            call.resolve(ret);
                        }
                    });
                } catch (final Exception e) {
                    getActivity().runOnUiThread(new Runnable() {
                        @Override
                        public void run() {
                            call.reject(e.getMessage() == null ? "壳操作失败" : e.getMessage());
                        }
                    });
                }
            }
        }, "cx-shell").start();
    }

    private File shellRoot() {
        return new File(getContext().getFilesDir(), "shell");
    }

    private static JSONObject optJsonObject(JSONObject data, String key) {
        Object v = data.opt(key);
        if (v instanceof JSONObject) {
            return (JSONObject) v;
        }
        if (v instanceof String) {
            try {
                return new JSONObject((String) v);
            } catch (Exception ignored) {
                return null;
            }
        }
        return null;
    }

    private JSObject readGuard() {
        SharedPreferences g = getContext().getSharedPreferences(GUARD_PREFS, Context.MODE_PRIVATE);
        JSObject ret = new JSObject();
        ret.put("pending", g.getBoolean("pending", false));
        ret.put("shellDir", g.getString("shellDir", ""));
        ret.put("shellVersion", g.getString("shellVersion", ""));
        ret.put("previousDir", g.getString("previousDir", ""));
        ret.put("previousVersion", g.getString("previousVersion", ""));
        ret.put("attempts", g.getInt("attempts", 0));
        ret.put("lastFailure", g.getString("lastFailure", ""));
        ret.put("rolledBackAt", g.getLong("rolledBackAt", 0));
        return ret;
    }

    private static String safeVersion(String v) {
        if (v == null || v.isEmpty()) {
            return "";
        }
        if (!v.matches("[A-Za-z0-9._-]{1,80}")) {
            return "";
        }
        return v;
    }

    private static String versionFromPath(String path) {
        if (path == null || path.isEmpty()) {
            return "";
        }
        return new File(path).getName();
    }

    private JSONObject readAssetJson(String assetPath) throws IOException {
        AssetManager am = getContext().getAssets();
        try (InputStream in = am.open(assetPath)) {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) != -1) {
                bos.write(buf, 0, n);
            }
            try {
                return new JSONObject(new String(bos.toByteArray(), "UTF-8"));
            } catch (Exception e) {
                throw new IOException("解析 " + assetPath + " 失败: " + e.getMessage());
            }
        }
    }

    /** 下载并校验 pack；依次尝试全部 URL */
    private static void downloadAndVerify(List<String> urls, File dest, long expectSize, String expectSha) throws IOException {
        IOException last = null;
        for (String url : urls) {
            HttpURLConnection conn = null;
            try {
                conn = (HttpURLConnection) new URL(url).openConnection();
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(30000);
                conn.setInstanceFollowRedirects(true);
                conn.setRequestProperty("Cache-Control", "no-cache");
                conn.setRequestProperty("User-Agent", "CXShellUpdater/1");
                int code = conn.getResponseCode();
                if (code < 200 || code >= 300) {
                    throw new IOException("HTTP " + code);
                }
                MessageDigest md = MessageDigest.getInstance("SHA-256");
                long count = 0;
                try (InputStream in = conn.getInputStream(); FileOutputStream out = new FileOutputStream(dest)) {
                    byte[] buf = new byte[65536];
                    int n;
                    while ((n = in.read(buf)) != -1) {
                        out.write(buf, 0, n);
                        md.update(buf, 0, n);
                        count += n;
                        if (count > 512L * 1024L * 1024L) {
                            throw new IOException("pack 体积超出上限");
                        }
                    }
                    out.flush();
                    String sha = hex(md.digest());
                    if (expectSize > 0 && count != expectSize) {
                        throw new IOException("大小不符: " + count + " != " + expectSize);
                    }
                    if (expectSha != null && !expectSha.isEmpty() && !expectSha.equalsIgnoreCase(sha)) {
                        throw new IOException("SHA256 校验失败");
                    }
                    return;
                }
            } catch (Exception e) {
                last = e instanceof IOException ? (IOException) e : new IOException(e.getMessage());
                deleteQuietly(dest);
            } finally {
                if (conn != null) {
                    conn.disconnect();
                }
            }
        }
        throw new IOException("全部地址下载失败: " + (last == null ? "无可用地址" : last.getMessage()));
    }

    private void copyAsset(String assetPath, File dest, long expectSize, String expectSha) throws IOException {
        MessageDigest md;
        try {
            md = MessageDigest.getInstance("SHA-256");
        } catch (Exception e) {
            throw new IOException("SHA-256 不可用");
        }
        long count = 0;
        try (InputStream in = getContext().getAssets().open(assetPath); FileOutputStream out = new FileOutputStream(dest)) {
            byte[] buf = new byte[65536];
            int n;
            while ((n = in.read(buf)) != -1) {
                out.write(buf, 0, n);
                md.update(buf, 0, n);
                count += n;
                if (count > 512L * 1024L * 1024L) {
                    throw new IOException("种子体积超出上限");
                }
            }
            out.flush();
            String sha = hex(md.digest());
            if (expectSize > 0 && count != expectSize) {
                throw new IOException("种子大小不符: " + count + " != " + expectSize);
            }
            if (expectSha != null && !expectSha.isEmpty() && !expectSha.equalsIgnoreCase(sha)) {
                throw new IOException("种子 SHA256 校验失败");
            }
        } catch (IOException e) {
            deleteQuietly(dest);
            throw e;
        }
    }

    /** 下载后按 manifest 逐文件校验并解压到 staging */
    private static void extractShellZip(File zipFile, JSONObject manifest, File staging, String ns, String shellVersion) throws IOException {
        JSONArray files = manifest.optJSONArray("files");
        if (files == null) {
            throw new IOException("manifest 缺少 files");
        }
        Map<String, long[]> sizes = new HashMap<>();
        Map<String, String> shas = new HashMap<>();
        for (int i = 0; i < files.length(); i++) {
            JSONObject f = files.optJSONObject(i);
            if (f == null) {
                continue;
            }
            String rel = normalizeZipName(f.optString("path", ""));
            if (rel == null || rel.endsWith("/")) {
                throw new IOException("manifest 路径非法");
            }
            sizes.put(rel, new long[]{f.optLong("size", 0)});
            shas.put(rel, f.optString("sha256", ""));
        }
        if (!staging.mkdirs() && !staging.isDirectory()) {
            throw new IOException("无法创建 staging");
        }
        String stagingCanon = staging.getCanonicalPath() + File.separator;
        Set<String> seen = new HashSet<>();
        try (ZipInputStream zis = new ZipInputStream(new BufferedInputStream(new FileInputStream(zipFile)))) {
            ZipEntry entry;
            while ((entry = zis.getNextEntry()) != null) {
                if (entry.isDirectory()) {
                    continue;
                }
                String rel = normalizeZipName(entry.getName());
                if (rel == null) {
                    throw new IOException("ZIP 条目路径非法: " + entry.getName());
                }
                if (!sizes.containsKey(rel)) {
                    throw new IOException("ZIP 包含清单外文件: " + rel);
                }
                if (!seen.add(rel)) {
                    throw new IOException("ZIP 包含重复文件: " + rel);
                }
                long expectSize = sizes.get(rel)[0];
                String expectSha = shas.get(rel);
                File out = new File(staging, rel);
                String outCanon = out.getCanonicalPath();
                if (!outCanon.startsWith(stagingCanon)) {
                    throw new IOException("ZIP 条目越界: " + rel);
                }
                File parent = out.getParentFile();
                if (parent != null && !parent.isDirectory() && !parent.mkdirs()) {
                    throw new IOException("无法创建目录: " + rel);
                }
                MessageDigest md;
                try {
                    md = MessageDigest.getInstance("SHA-256");
                } catch (Exception e) {
                    throw new IOException("SHA-256 不可用");
                }
                long count = 0;
                try (OutputStream os = new FileOutputStream(out)) {
                    byte[] buf = new byte[65536];
                    int n;
                    while ((n = zis.read(buf)) != -1) {
                        os.write(buf, 0, n);
                        md.update(buf, 0, n);
                        count += n;
                        if (expectSize > 0 && count > expectSize) {
                            throw new IOException("文件大小超出清单: " + rel);
                        }
                    }
                    os.flush();
                }
                String sha = hex(md.digest());
                if (expectSize > 0 && count != expectSize) {
                    throw new IOException("文件大小不符: " + rel);
                }
                if (expectSha != null && !expectSha.isEmpty() && !expectSha.equalsIgnoreCase(sha)) {
                    throw new IOException("文件 SHA256 不符: " + rel);
                }
            }
        }
        if (seen.size() != sizes.size()) {
            throw new IOException("ZIP 文件数量不符: " + seen.size() + " != " + sizes.size());
        }
        writeShellMeta(staging, ns, shellVersion);
    }

    /** 解压 APK 内置种子 ZIP（整体 SHA256 已在 copyAsset 时校验，这里只做路径安全与完整性） */
    private static void unzipSeed(File zipFile, File staging, String ns, String shellVersion) throws IOException {
        if (!staging.mkdirs() && !staging.isDirectory()) {
            throw new IOException("无法创建 staging");
        }
        String stagingCanon = staging.getCanonicalPath() + File.separator;
        int count = 0;
        try (ZipInputStream zis = new ZipInputStream(new BufferedInputStream(new FileInputStream(zipFile)))) {
            ZipEntry entry;
            while ((entry = zis.getNextEntry()) != null) {
                if (entry.isDirectory()) {
                    continue;
                }
                String rel = normalizeZipName(entry.getName());
                if (rel == null) {
                    throw new IOException("ZIP 条目路径非法: " + entry.getName());
                }
                if (++count > 20000) {
                    throw new IOException("种子文件数量超出上限");
                }
                File out = new File(staging, rel);
                String outCanon = out.getCanonicalPath();
                if (!outCanon.startsWith(stagingCanon)) {
                    throw new IOException("ZIP 条目越界: " + rel);
                }
                File parent = out.getParentFile();
                if (parent != null && !parent.isDirectory() && !parent.mkdirs()) {
                    throw new IOException("无法创建目录: " + rel);
                }
                long total = 0;
                try (OutputStream os = new FileOutputStream(out)) {
                    byte[] buf = new byte[65536];
                    int n;
                    while ((n = zis.read(buf)) != -1) {
                        os.write(buf, 0, n);
                        total += n;
                        if (total > 256L * 1024L * 1024L) {
                            throw new IOException("种子单文件体积超出上限");
                        }
                    }
                    os.flush();
                }
            }
        }
        if (count == 0 || !new File(staging, "index.html").isFile()) {
            throw new IOException("种子壳内容不完整");
        }
        writeShellMeta(staging, ns, shellVersion);
    }

    private static void writeShellMeta(File dir, String ns, String shellVersion) throws IOException {
        try {
            JSONObject meta = new JSONObject();
            meta.put("schema", 1);
            meta.put("namespace", ns == null ? "" : ns);
            meta.put("shellVersion", shellVersion);
            meta.put("generatedAt", System.currentTimeMillis());
            try (FileOutputStream out = new FileOutputStream(new File(dir, "shell-meta.json"))) {
                out.write(meta.toString().getBytes("UTF-8"));
            }
        } catch (Exception e) {
            throw new IOException("写入 shell-meta.json 失败: " + e.getMessage());
        }
    }

    /** 规范化 ZIP 条目名；拒绝绝对路径、盘符、..、空路径 */
    private static String normalizeZipName(String name) {
        if (name == null) {
            return null;
        }
        String rel = name.replace('\\', '/');
        if (rel.isEmpty() || rel.startsWith("/") || rel.contains(":")) {
            return null;
        }
        String[] parts = rel.split("/");
        List<String> clean = new ArrayList<>();
        for (String p : parts) {
            if (p.isEmpty()) {
                continue;
            }
            if (p.equals("..") || p.equals(".")) {
                return null;
            }
            clean.add(p);
        }
        if (clean.isEmpty()) {
            return null;
        }
        return String.join("/", clean);
    }

    private static long countFiles(File dir) {
        long n = 0;
        File[] children = dir.listFiles();
        if (children != null) {
            for (File c : children) {
                n += c.isDirectory() ? countFiles(c) : 1;
            }
        }
        return n;
    }

    private static boolean deleteDir(File f) {
        if (f == null || !f.exists()) {
            return true;
        }
        if (f.isDirectory()) {
            File[] children = f.listFiles();
            if (children != null) {
                for (File c : children) {
                    deleteDir(c);
                }
            }
        }
        return f.delete();
    }

    private static void deleteQuietly(File f) {
        try {
            if (f != null && f.exists()) {
                f.delete();
            }
        } catch (Exception ignored) {
        }
    }

    private static String hex(byte[] bytes) {
        char[] digits = "0123456789abcdef".toCharArray();
        char[] out = new char[bytes.length * 2];
        for (int i = 0; i < bytes.length; i++) {
            int v = bytes[i] & 0xFF;
            out[i * 2] = digits[v >>> 4];
            out[i * 2 + 1] = digits[v & 0x0F];
        }
        return new String(out);
    }
}
