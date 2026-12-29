package com.books.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.res.AssetManager;
import android.util.Base64;
import com.getcapacitor.Bridge;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * 统一热更原生插件（Android）。
 *
 * 职责：
 * 1. 冷启动守卫：APK 升级自动清空热更状态；bootPending 连续 2 次未确认则回滚；
 * 2. 暂存下载文件（staging）并按 manifest 组装完整版本目录；
 * 3. 激活版本目录（写入 Capacitor serverBasePath 并持久化，触发 WebView 重新加载）；
 * 4. 回滚到上一版本或内置 public 资源；
 * 5. 清理不再使用的历史版本。
 *
 * 与 shared/hot-update.js 协议一致。
 */
@CapacitorPlugin(name = "HotUpdate")
public class HotUpdatePlugin extends Plugin {

    private static final String WEBVIEW_PREFS = "CapWebViewSettings";
    private static final String CAP_SERVER_PATH = "serverBasePath";
    private static final int MAX_BOOT_ATTEMPTS = 2;
    private static final String HOT_DIR = "hot";
    private static final String STATE_FILE = "state.json";
    // 当前正在暂存/提交的版本，清理时必须保留
    private static final Set<String> ACTIVE_STAGES = Collections.synchronizedSet(new HashSet<String>());

    // ---------------------------------------------------------------------------
    // 冷启动守卫（必须在 super.onCreate() 之前调用）
    // ---------------------------------------------------------------------------

    public static void prepareBoot(Context context) {
        try {
            SharedPreferences web = context.getSharedPreferences(WEBVIEW_PREFS, Context.MODE_PRIVATE);
            State st = readState(context);
            String apkVersion = apkVersion(context);
            String apkBase = baseLineOf(apkVersion);
            boolean reset = false;

            if (!st.activeVersion.isEmpty()) {
                if (!st.baseVersion.isEmpty() && !st.baseVersion.equals(apkVersion)) {
                    // APK 已升级：热更目录作废，回到新包内置资源
                    reset = true;
                } else if (st.baseVersion.isEmpty() && !baseLineOf(st.activeVersion).equals(apkBase)) {
                    reset = true;
                } else if (!new File(versionDir(context, st.activeVersion), "index.html").isFile()) {
                    reset = true;
                }
            }

            if (reset) {
                clearState(context, st);
                st.baseVersion = apkVersion;
                st.baseLine = apkBase;
                writeState(context, st);
                web.edit().putString(CAP_SERVER_PATH, "").apply();
                return;
            }

            if (st.bootPending) {
                if (st.activeVersion.isEmpty() || !new File(versionDir(context, st.activeVersion), "index.html").isFile()) {
                    rollbackBeforeBoot(context, st, web, apkVersion, apkBase);
                    return;
                }
                int attempts = st.attempts + 1;
                if (attempts < MAX_BOOT_ATTEMPTS) {
                    st.attempts = attempts;
                    writeState(context, st);
                    return;
                }
                rollbackBeforeBoot(context, st, web, apkVersion, apkBase);
                return;
            }

            // 保持 prefs 与 state 一致（避免 isNewBinary 清空后状态错位）
            if (!st.activeVersion.isEmpty()) {
                File activeDir = versionDir(context, st.activeVersion);
                if (new File(activeDir, "index.html").isFile()) {
                    String cur = web.getString(CAP_SERVER_PATH, "");
                    if (!activeDir.getAbsolutePath().equals(cur)) {
                        web.edit().putString(CAP_SERVER_PATH, activeDir.getAbsolutePath()).apply();
                    }
                }
            } else {
                String cur = web.getString(CAP_SERVER_PATH, "");
                if (!cur.isEmpty()) {
                    web.edit().putString(CAP_SERVER_PATH, "").apply();
                }
            }
        } catch (Exception ignored) {
            try {
                context.getSharedPreferences(WEBVIEW_PREFS, Context.MODE_PRIVATE)
                        .edit().putString(CAP_SERVER_PATH, "").apply();
            } catch (Exception ignored2) {
            }
        }
    }

    private static void rollbackBeforeBoot(Context context, State st, SharedPreferences web,
                                           String apkVersion, String apkBase) throws IOException {
        String prev = st.previousVersion;
        String targetPath = "";
        if (!prev.isEmpty()) {
            File prevDir = versionDir(context, prev);
            if (new File(prevDir, "index.html").isFile() && baseLineOf(prev).equals(apkBase)) {
                targetPath = prevDir.getAbsolutePath();
                st.activeVersion = prev;
            } else {
                st.activeVersion = "";
            }
        } else {
            st.activeVersion = "";
        }
        st.previousVersion = "";
        st.pendingVersion = "";
        st.bootPending = false;
        st.attempts = 0;
        st.baseVersion = apkVersion;
        st.baseLine = apkBase;
        writeState(context, st);
        web.edit().putString(CAP_SERVER_PATH, targetPath).apply();
    }

    // ---------------------------------------------------------------------------
    // 查询
    // ---------------------------------------------------------------------------

    @PluginMethod
    public void getInfo(PluginCall call) {
        try {
            Context ctx = getContext();
            State st = readState(ctx);
            String apkVersion = apkVersion(ctx);
            JSObject ret = new JSObject();
            ret.put("baseVersion", apkVersion);
            ret.put("baseLine", baseLineOf(apkVersion));
            ret.put("fromBaseSupported", true);
            ret.put("activeVersion", st.activeVersion);
            ret.put("previousVersion", st.previousVersion);
            ret.put("pendingVersion", st.pendingVersion);
            ret.put("bootPending", st.bootPending);
            ret.put("attempts", st.attempts);
            try {
                android.content.pm.PackageInfo pi = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
                long code = (android.os.Build.VERSION.SDK_INT >= 28) ? pi.getLongVersionCode() : (long) pi.versionCode;
                ret.put("apkVersionCode", code);
            } catch (Exception ignored) {}
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("读取热更状态失败: " + e.getMessage());
        }
    }

    @PluginMethod
    public void readLocalManifest(PluginCall call) {
        try {
            Context ctx = getContext();
            State st = readState(ctx);
            String text = null;
            // base=true：忽略当前热更版本，强制读取 APK 内置基准包清单（用于从基准包重新热更）
            boolean base = call.getBoolean("base", false);
            if (!base && !st.activeVersion.isEmpty()) {
                File mf = new File(manifestsRoot(ctx), st.activeVersion + ".json");
                if (mf.isFile()) {
                    text = readText(mf);
                }
            } else {
                try (InputStream in = ctx.getAssets().open("public/hot/manifest.json")) {
                    text = readStreamText(in);
                } catch (Exception ignored) {
                }
            }
            JSObject ret = new JSObject();
            if (text != null) ret.put("manifest", text);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("读取本地 manifest 失败: " + e.getMessage());
        }
    }

    // ---------------------------------------------------------------------------
    // 暂存文件
    // ---------------------------------------------------------------------------

    @PluginMethod
    public void beginStage(final PluginCall call) {
        runAsync(call, () -> {
            String version = normalizeVersion(call.getString("version"));
            if (version == null) throw new IOException("version 无效");
            File dir = new File(stagingRoot(getContext()), version);
            deleteDir(dir);
            if (!dir.mkdirs() && !dir.isDirectory()) throw new IOException("创建 staging 失败");
            ACTIVE_STAGES.add(version);
            JSObject ret = new JSObject();
            ret.put("ok", true);
            return ret;
        });
    }

    @PluginMethod
    public void writeStageFile(final PluginCall call) {
        runAsync(call, () -> {
            String version = normalizeVersion(call.getString("version"));
            if (version == null) throw new IOException("version 无效");
            String rel = safeRelPath(call.getString("path"));
            if (rel == null) throw new IOException("path 无效");
            String data = call.getString("data");
            if (data == null) throw new IOException("data 为空");
            byte[] bytes;
            try {
                bytes = Base64.decode(data, Base64.DEFAULT);
            } catch (Exception e) {
                throw new IOException("base64 数据无效");
            }
            File staging = new File(stagingRoot(getContext()), version);
            File target = safeChild(staging, rel);
            File parent = target.getParentFile();
            if (parent != null && !parent.exists() && !parent.mkdirs() && !parent.isDirectory()) {
                throw new IOException("创建目录失败");
            }
            try (FileOutputStream out = new FileOutputStream(target)) {
                out.write(bytes);
            }
            JSObject ret = new JSObject();
            ret.put("written", bytes.length);
            return ret;
        });
    }

    @PluginMethod
    public void discardStage(final PluginCall call) {
        runAsync(call, () -> {
            String version = normalizeVersion(call.getString("version"));
            if (version == null) throw new IOException("version 无效");
            deleteDir(new File(stagingRoot(getContext()), version));
            ACTIVE_STAGES.remove(version);
            JSObject ret = new JSObject();
            ret.put("ok", true);
            return ret;
        });
    }

    // ---------------------------------------------------------------------------
    // 提交完整版本目录
    // ---------------------------------------------------------------------------

    @PluginMethod
    public void commit(final PluginCall call) {
        runAsync(call, () -> {
            Context ctx = getContext();
            String version = normalizeVersion(call.getString("version"));
            if (version == null) throw new IOException("version 无效");
            String manifestText = call.getString("manifest");
            if (manifestText == null) throw new IOException("manifest 为空");
            JSONObject manifest;
            try {
                manifest = new JSONObject(manifestText);
            } catch (Exception e) {
                throw new IOException("manifest JSON 无效");
            }
            if (manifest.optInt("schema", 0) != 1) throw new IOException("manifest schema 不支持");
            if (!manifest.optString("version", "").equals(version)) throw new IOException("manifest version 不匹配");
            JSONArray files = manifest.optJSONArray("files");
            if (files == null || files.length() == 0) throw new IOException("manifest 文件列表为空");

            File staging = new File(stagingRoot(ctx), version);
            if (!staging.isDirectory()) throw new IOException("staging 不存在");

            State st = readState(ctx);
            // fromBase=true：从 APK 基准包 + 暂存文件重建版本目录，允许重建当前已激活的同版本
            boolean fromBase = call.getBoolean("fromBase", false);
            if (!fromBase && version.equals(st.activeVersion)) throw new IOException("该版本已是当前版本");
            File oldDir = (fromBase || st.activeVersion.isEmpty()) ? null : versionDir(ctx, st.activeVersion);

            File temp = new File(versionsRoot(ctx), ".tmp-" + version + "-" + System.currentTimeMillis());
            deleteDir(temp);
            if (!temp.mkdirs() && !temp.isDirectory()) throw new IOException("创建临时目录失败");

            try {
                AssetManager assets = ctx.getAssets();
                for (int i = 0; i < files.length(); i++) {
                    JSONObject f = files.optJSONObject(i);
                    if (f == null) throw new IOException("manifest 文件项无效");
                    String rel = safeRelPath(f.optString("path", ""));
                    if (rel == null) throw new IOException("manifest 路径无效");
                    long size = f.optLong("size", -1);
                    if (size < 0) throw new IOException("manifest size 无效");
                    String expectedHash = f.optString("sha256", "").toLowerCase();
                    if (!expectedHash.matches("[0-9a-f]{64}")) throw new IOException("manifest sha256 无效: " + rel);
                    File dst = safeChild(temp, rel);
                    File parent = dst.getParentFile();
                    if (parent != null && !parent.exists() && !parent.mkdirs() && !parent.isDirectory()) {
                        throw new IOException("创建目录失败: " + rel);
                    }
                    File staged = new File(staging, rel);
                    if (staged.isFile()) {
                        copyFile(staged, dst);
                    } else if (oldDir != null && new File(oldDir, rel).isFile()) {
                        copyFile(new File(oldDir, rel), dst);
                    } else {
                        try (InputStream in = assets.open("public/" + rel)) {
                            copyStream(in, dst);
                        } catch (Exception e) {
                            throw new IOException("缺少文件: " + rel);
                        }
                    }
                    if (dst.length() != size) throw new IOException("文件大小不符: " + rel);
                    // 包括复用旧版本或 APK 内置文件在内，逐个核对内容哈希
                    if (!sha256Hex(dst).equals(expectedHash)) throw new IOException("文件校验失败: " + rel);
                }

                File finalDir = versionDir(ctx, version);
                // 原子切换：旧目录先 rename 到 .trash-（同分区瞬时完成），再切入新目录，最后再递归删除旧目录，
                // 避免“先递归删除正在运行的目录”造成 WebView 资源请求短暂 404
                File trash = null;
                if (finalDir.exists()) {
                    trash = new File(versionsRoot(ctx), ".trash-" + version + "-" + System.currentTimeMillis());
                    if (!finalDir.renameTo(trash)) {
                        deleteDir(finalDir);
                        trash = null;
                    }
                }
                if (!temp.renameTo(finalDir)) {
                    copyDir(temp, finalDir);
                    deleteDir(temp);
                }
                if (trash != null) deleteDir(trash);
            } catch (Exception e) {
                deleteDir(temp);
                if (e instanceof IOException) throw (IOException) e;
                throw new IOException(e.getMessage());
            }

            File manifests = manifestsRoot(ctx);
            if (!manifests.isDirectory() && !manifests.mkdirs() && !manifests.isDirectory()) {
                throw new IOException("创建 manifests 目录失败");
            }
            try (FileOutputStream out = new FileOutputStream(new File(manifests, version + ".json"))) {
                out.write(manifestText.getBytes(StandardCharsets.UTF_8));
            }

            st.pendingVersion = version;
            st.baseVersion = apkVersion(ctx);
            st.baseLine = baseLineOf(st.baseVersion);
            writeState(ctx, st);

            ACTIVE_STAGES.remove(version);
            deleteDir(staging);

            JSObject ret = new JSObject();
            ret.put("version", version);
            ret.put("pending", true);
            return ret;
        });
    }

    // ---------------------------------------------------------------------------
    // 激活 / 确认 / 回滚 / 清理
    // ---------------------------------------------------------------------------

    @PluginMethod
    public void activate(final PluginCall call) {
        runAsync(call, () -> {
            Context ctx = getContext();
            String version = normalizeVersion(call.getString("version"));
            if (version == null) throw new IOException("version 无效");
            File dir = versionDir(ctx, version);
            if (!new File(dir, "index.html").isFile()) throw new IOException("版本目录不完整: " + version);

            State st = readState(ctx);
            if (st.activeVersion.equals(version) && !st.bootPending && !st.pendingVersion.equals(version)) {
                // 已经是当前版本且已确认，无需重复加载
                JSObject ret = new JSObject();
                ret.put("version", version);
                ret.put("alreadyActive", true);
                return ret;
            }
            String prev = st.activeVersion;
            st.previousVersion = (!prev.isEmpty() && !prev.equals(version)) ? prev : "";
            st.activeVersion = version;
            st.pendingVersion = "";
            st.bootPending = true;
            st.attempts = 0;
            st.baseVersion = apkVersion(ctx);
            st.baseLine = baseLineOf(st.baseVersion);
            writeState(ctx, st);

            SharedPreferences web = ctx.getSharedPreferences(WEBVIEW_PREFS, Context.MODE_PRIVATE);
            web.edit().putString(CAP_SERVER_PATH, dir.getAbsolutePath()).apply();

            Bridge bridge = getBridge();
            bridge.setServerBasePath(dir.getAbsolutePath());

            JSObject ret = new JSObject();
            ret.put("version", version);
            return ret;
        });
    }

    @PluginMethod
    public void markBootOk(final PluginCall call) {
        try {
            Context ctx = getContext();
            State st = readState(ctx);
            if (st.bootPending || st.attempts != 0) {
                st.bootPending = false;
                st.attempts = 0;
                writeState(ctx, st);
            }
            JSObject ret = new JSObject();
            ret.put("ok", true);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("确认启动失败: " + e.getMessage());
        }
    }

    @PluginMethod
    public void rollback(final PluginCall call) {
        runAsync(call, () -> {
            Context ctx = getContext();
            State st = readState(ctx);
            SharedPreferences web = ctx.getSharedPreferences(WEBVIEW_PREFS, Context.MODE_PRIVATE);
            Bridge bridge = getBridge();
            String prev = st.previousVersion;
            String apkBase = baseLineOf(apkVersion(ctx));
            boolean restored = false;
            if (!prev.isEmpty()) {
                File prevDir = versionDir(ctx, prev);
                if (new File(prevDir, "index.html").isFile() && baseLineOf(prev).equals(apkBase)) {
                    st.activeVersion = prev;
                    st.previousVersion = "";
                    st.pendingVersion = "";
                    st.bootPending = false;
                    st.attempts = 0;
                    writeState(ctx, st);
                    web.edit().putString(CAP_SERVER_PATH, prevDir.getAbsolutePath()).apply();
                    bridge.setServerBasePath(prevDir.getAbsolutePath());
                    restored = true;
                }
            }
            if (!restored) {
                st.activeVersion = "";
                st.previousVersion = "";
                st.pendingVersion = "";
                st.bootPending = false;
                st.attempts = 0;
                writeState(ctx, st);
                web.edit().putString(CAP_SERVER_PATH, "").apply();
                bridge.setServerAssetPath("public");
            }
            JSObject ret = new JSObject();
            ret.put("rolledBack", true);
            ret.put("restored", restored);
            ret.put("activeVersion", st.activeVersion);
            return ret;
        });
    }

    @PluginMethod
    public void cleanup(final PluginCall call) {
        runAsync(call, () -> {
            Context ctx = getContext();
            State st = readState(ctx);
            Set<String> keep = new HashSet<>();
            if (!st.activeVersion.isEmpty()) keep.add(st.activeVersion);
            if (!st.previousVersion.isEmpty()) keep.add(st.previousVersion);
            if (!st.pendingVersion.isEmpty()) keep.add(st.pendingVersion);
            synchronized (ACTIVE_STAGES) {
                keep.addAll(ACTIVE_STAGES);
            }
            int removed = 0;

            File versions = versionsRoot(ctx);
            File[] children = versions.listFiles();
            if (children != null) {
                for (File child : children) {
                    if (!child.isDirectory()) continue;
                    String name = child.getName();
                    if (name.startsWith(".tmp-")) {
                        String stageVer = name.substring(5);
                        int cut = stageVer.lastIndexOf('-');
                        if (cut > 0) stageVer = stageVer.substring(0, cut);
                        // 正在构建的临时目录不可删除（崩溃残留会在下次清理时删除）
                        if (keep.contains(stageVer) || ACTIVE_STAGES.contains(stageVer)) continue;
                        deleteDir(child);
                        removed++;
                    } else if (name.startsWith(".trash-")) {
                        // 提交成功后立即删除；崩溃/异常残留在这里兜底清理
                        deleteDir(child);
                        removed++;
                    } else if (!keep.contains(name) && !ACTIVE_STAGES.contains(name)) {
                        deleteDir(child);
                        removed++;
                    }
                }
            }

            File manifests = manifestsRoot(ctx);
            File[] mfs = manifests.listFiles();
            if (mfs != null) {
                for (File mf : mfs) {
                    String name = mf.getName();
                    if (!name.endsWith(".json")) continue;
                    String ver = name.substring(0, name.length() - 5);
                    if (!keep.contains(ver) && !ACTIVE_STAGES.contains(ver)) {
                        mf.delete();
                    }
                }
            }

            File staging = stagingRoot(ctx);
            File[] stages = staging.listFiles();
            if (stages != null) {
                for (File s : stages) {
                    if (ACTIVE_STAGES.contains(s.getName())) continue;
                    deleteDir(s);
                }
            }

            JSObject ret = new JSObject();
            ret.put("removed", removed);
            return ret;
        });
    }

    // ---------------------------------------------------------------------------
    // 辅助
    // ---------------------------------------------------------------------------

    private interface Work {
        JSObject run() throws Exception;
    }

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
                            call.reject(e.getMessage() == null ? "热更操作失败" : e.getMessage());
                        }
                    });
                }
            }
        }, "cx-hot").start();
    }

    private static class State {
        String baseVersion = "";
        String baseLine = "";
        String activeVersion = "";
        String previousVersion = "";
        String pendingVersion = "";
        boolean bootPending = false;
        int attempts = 0;
    }

    private static File hotRoot(Context ctx) {
        return new File(ctx.getFilesDir(), HOT_DIR);
    }

    private static File versionsRoot(Context ctx) {
        return new File(hotRoot(ctx), "versions");
    }

    private static File stagingRoot(Context ctx) {
        return new File(hotRoot(ctx), "staging");
    }

    private static File manifestsRoot(Context ctx) {
        return new File(hotRoot(ctx), "manifests");
    }

    private static File versionDir(Context ctx, String version) {
        return new File(versionsRoot(ctx), version);
    }

    private static File stateFile(Context ctx) {
        return new File(hotRoot(ctx), STATE_FILE);
    }

    private static State readState(Context ctx) {
        State st = new State();
        File f = stateFile(ctx);
        if (!f.isFile()) return st;
        try {
            JSONObject json = new JSONObject(readText(f));
            st.baseVersion = json.optString("baseVersion", "");
            st.baseLine = json.optString("baseLine", "");
            st.activeVersion = json.optString("activeVersion", "");
            st.previousVersion = json.optString("previousVersion", "");
            st.pendingVersion = json.optString("pendingVersion", "");
            st.bootPending = json.optBoolean("bootPending", false);
            st.attempts = json.optInt("attempts", 0);
        } catch (Exception ignored) {
        }
        return st;
    }

    private static void writeState(Context ctx, State st) throws IOException {
        File dir = hotRoot(ctx);
        if (!dir.isDirectory() && !dir.mkdirs() && !dir.isDirectory()) throw new IOException("创建 hot 目录失败");
        JSONObject json = new JSONObject();
        try {
            json.put("baseVersion", st.baseVersion);
            json.put("baseLine", st.baseLine);
            json.put("activeVersion", st.activeVersion);
            json.put("previousVersion", st.previousVersion);
            json.put("pendingVersion", st.pendingVersion);
            json.put("bootPending", st.bootPending);
            json.put("attempts", st.attempts);
            json.put("updatedAt", System.currentTimeMillis());
        } catch (Exception e) {
            throw new IOException("序列化状态失败");
        }
        File tmp = new File(dir, STATE_FILE + ".tmp");
        try (FileOutputStream out = new FileOutputStream(tmp)) {
            out.write(json.toString().getBytes(StandardCharsets.UTF_8));
        }
        File target = stateFile(ctx);
        if (target.exists()) target.delete();
        if (!tmp.renameTo(target)) {
            try (FileOutputStream out = new FileOutputStream(target)) {
                out.write(json.toString().getBytes(StandardCharsets.UTF_8));
            }
            tmp.delete();
        }
    }

    private static void clearState(Context ctx, State st) {
        st.activeVersion = "";
        st.previousVersion = "";
        st.pendingVersion = "";
        st.bootPending = false;
        st.attempts = 0;
    }

    private static String apkVersion(Context ctx) {
        try {
            PackageInfo info = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
            return info.versionName == null ? "0.0.0" : info.versionName;
        } catch (Exception e) {
            return "0.0.0";
        }
    }

    private static String baseLineOf(String version) {
        if (version == null) return "";
        Matcher m = Pattern.compile("^v?(\\d+)\\.(\\d+)").matcher(version.trim());
        if (m.find()) return m.group(1) + "." + m.group(2);
        return "";
    }

    private static String normalizeVersion(String v) {
        if (v == null) return null;
        String s = v.trim();
        if (!s.matches("[0-9A-Za-z][0-9A-Za-z._-]{0,63}")) return null;
        if (s.contains("..")) return null;
        return s;
    }

    /** 规范化相对路径：拒绝绝对路径、盘符、..、空段、反斜杠 */
    private static String safeRelPath(String p) {
        if (p == null) return null;
        String rel = p.replace('\\', '/');
        if (rel.isEmpty() || rel.startsWith("/") || rel.contains(":") || rel.contains("\u0000")) return null;
        String[] parts = rel.split("/");
        List<String> clean = new ArrayList<>();
        for (String s : parts) {
            if (s.isEmpty() || s.equals(".") || s.equals("..")) return null;
            clean.add(s);
        }
        if (clean.isEmpty()) return null;
        return String.join("/", clean);
    }

    private static File safeChild(File root, String rel) throws IOException {
        File target = new File(root, rel);
        String rootPath = root.getCanonicalPath();
        String targetPath = target.getCanonicalPath();
        if (!targetPath.equals(rootPath) && !targetPath.startsWith(rootPath + File.separator)) {
            throw new IOException("路径越界: " + rel);
        }
        return target;
    }

    private static String readText(File f) throws IOException {
        try (InputStream in = new FileInputStream(f)) {
            return readStreamText(in);
        }
    }

    private static String readStreamText(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        return out.toString("UTF-8");
    }

    private static void copyFile(File src, File dst) throws IOException {
        try (InputStream in = new FileInputStream(src)) {
            copyStream(in, dst);
        }
    }

    private static String sha256Hex(File f) throws IOException {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            try (InputStream in = new FileInputStream(f)) {
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) > 0) digest.update(buf, 0, n);
            }
            byte[] bytes = digest.digest();
            char[] hex = new char[bytes.length * 2];
            String alphabet = "0123456789abcdef";
            for (int i = 0; i < bytes.length; i++) {
                int v = bytes[i] & 0xff;
                hex[i * 2] = alphabet.charAt(v >>> 4);
                hex[i * 2 + 1] = alphabet.charAt(v & 0xf);
            }
            return new String(hex);
        } catch (Exception e) {
            throw new IOException("计算文件校验失败: " + f.getName());
        }
    }

    private static void copyStream(InputStream in, File dst) throws IOException {
        File parent = dst.getParentFile();
        if (parent != null && !parent.exists() && !parent.mkdirs() && !parent.isDirectory()) {
            throw new IOException("创建目录失败");
        }
        try (OutputStream out = new FileOutputStream(dst)) {
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        }
    }

    private static void copyDir(File src, File dst) throws IOException {
        if (!dst.exists() && !dst.mkdirs() && !dst.isDirectory()) throw new IOException("创建目录失败");
        File[] children = src.listFiles();
        if (children == null) return;
        for (File c : children) {
            File t = new File(dst, c.getName());
            if (c.isDirectory()) copyDir(c, t);
            else copyFile(c, t);
        }
    }

    private static void deleteDir(File f) {
        if (f == null || !f.exists()) return;
        if (f.isDirectory()) {
            File[] children = f.listFiles();
            if (children != null) {
                for (File c : children) deleteDir(c);
            }
        }
        f.delete();
    }
}
