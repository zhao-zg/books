package com.books.app;

import android.content.Context;
import android.content.SharedPreferences;
import com.getcapacitor.ProcessedRoute;
import com.getcapacitor.RouteProcessor;
import java.io.File;

/**
 * ShellRouteProcessor（M1）。
 *
 * 规则：
 * - 当前已激活壳（CapWebViewSettings.serverBasePath 且位于 filesDir/shell/<ver> 下）中存在该文件：
 *   直接从壳目录提供（isAsset=false，绝对路径）；
 * - 否则回退到 APK 内置启动壳 assets/public（isAsset=true + ignoreAssetPath=true）；
 * - 路径穿越（..、绝对路径等）返回不存在的资源，避免越界读取。
 */
public class ShellRouteProcessor implements RouteProcessor {

    private static final String WEBVIEW_PREFS = "CapWebViewSettings";
    private static final String CAP_SERVER_PATH = "serverBasePath";

    private final Context appContext;

    public ShellRouteProcessor(Context context) {
        this.appContext = context.getApplicationContext();
    }

    @Override
    public ProcessedRoute process(String basePath, String path) {
        String rel = normalize(path);
        ProcessedRoute route = new ProcessedRoute();
        if (rel == null) {
            route.setPath("public/__shell_invalid__");
            route.setAsset(true);
            route.setIgnoreAssetPath(true);
            return route;
        }
        String dir = activeShellDir();
        if (dir != null) {
            try {
                File f = new File(dir, rel);
                String canon = f.getCanonicalPath();
                if (canon.startsWith(dir + File.separator) && f.isFile()) {
                    route.setPath(canon);
                    route.setAsset(false);
                    return route;
                }
            } catch (Exception ignored) {
                // 回退到内置启动壳
            }
        }
        route.setPath("public/" + rel);
        route.setAsset(true);
        route.setIgnoreAssetPath(true);
        return route;
    }

    /** 返回当前活动壳目录的规范化绝对路径；未激活 / 无效 / 不属于壳根目录时返回 null */
    private String activeShellDir() {
        SharedPreferences web = appContext.getSharedPreferences(WEBVIEW_PREFS, Context.MODE_PRIVATE);
        String path = web.getString(CAP_SERVER_PATH, "");
        if (path == null || path.isEmpty()) {
            return null;
        }
        try {
            File root = new File(appContext.getFilesDir(), "shell");
            String rootCanon = root.getCanonicalPath() + File.separator;
            File dir = new File(path);
            String dirCanon = dir.getCanonicalPath();
            if (!dirCanon.startsWith(rootCanon)) {
                return null;
            }
            if (!new File(dir, "index.html").isFile() || !new File(dir, "shell-meta.json").isFile()) {
                return null;
            }
            return dirCanon;
        } catch (Exception e) {
            return null;
        }
    }

    /** 规范化相对路径；非法（穿越/绝对路径/盘符）返回 null */
    private static String normalize(String path) {
        if (path == null || path.isEmpty()) {
            return "index.html";
        }
        String rel = path.replace('\\', '/');
        // WebView 传进来的 path 通常以 "/" 开头（如 "/"、"/js/app.js"），去掉前导斜杠再校验；
        // 仍拒绝盘符/反斜杠穿越（".." 在下面逐段拒绝）。
        while (rel.startsWith("/")) {
            rel = rel.substring(1);
        }
        if (rel.contains(":")) {
            return null;
        }
        if (rel.isEmpty()) {
            return "index.html";
        }
        String[] parts = rel.split("/");
        StringBuilder sb = new StringBuilder();
        for (String p : parts) {
            if (p.isEmpty() || p.equals(".")) {
                continue;
            }
            if (p.equals("..")) {
                return null;
            }
            if (sb.length() > 0) {
                sb.append('/');
            }
            sb.append(p);
        }
        if (sb.length() == 0) {
            return "index.html";
        }
        return sb.toString();
    }
}
