package com.books.app;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import fi.iki.elonen.NanoHTTPD;

import java.io.ByteArrayInputStream;
import java.io.DataInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.InputStream;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

import android.content.Context;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import android.net.wifi.WifiManager;
import android.util.Log;

/**
 * LanSyncPlugin — 局域网同步 Capacitor 插件
 *
 * 启动嵌入式 HTTP Server（NanoHTTPD），提供 /info、/download、/upload 端点。
 * 通过 evaluateJs 调用 JS 侧的 exportData/importFromZip，用 CountDownLatch 同步等待。
 *
 * 私有 IP 过滤 + 本机确认传入/传出请求（JS 层）+ 10 分钟无活动自动关闭。
 */
@CapacitorPlugin(name = "LanSync")
public class LanSyncPlugin extends Plugin {

    private static final String TAG = "LanSyncPlugin";
    private static final int DEFAULT_PORT = 18080;
    private static final int MAX_IDLE_MINUTES = 10;
    private static final int JS_TIMEOUT_SECONDS = 90;
    private static final int MAX_BODY_SIZE = 50 * 1024 * 1024; // 50MB

    private volatile SyncServer server;
    private volatile long lastRequestTime;

    // JS 桥梁：requestId → CountDownLatch + 结果
    private final ConcurrentHashMap<String, CountDownLatch> pendingLatches = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, String> pendingResults = new ConcurrentHashMap<>();

    // NSD 注册监听器
    private NsdManager nsdManager;
    private volatile NsdManager.RegistrationListener nsdRegistrationListener;
    // NSD 发现监听器（APK↔APK 自动发现）
    private NsdManager.DiscoveryListener nsdDiscoveryListener;
    private static final String NSD_SERVICE_TYPE = "_bk-sync._tcp.";

    // NSD 状态锁：discover/stop 可能来自不同线程（Capacitor 任务线程、NSD 回调线程）
    private final Object nsdLock = new Object();
    private boolean discoveryStopping = false;
    private boolean pendingDiscoveryStart = false;

    // 组播锁：多数 Android 设备默认过滤组播包，NSD/mDNS 发现必须持有 MulticastLock 才能收到应答
    private WifiManager.MulticastLock multicastLock;

    // 串行 resolve 队列：NsdManager 同一时间只允许一个 resolveService 在跑，
    // 并发调用第二个会立即 FAIL（errorCode 3/4），必须排队逐个解析
    private final java.util.ArrayDeque<NsdServiceInfo> resolveQueue = new java.util.ArrayDeque<>();
    private NsdManager.ResolveListener activeResolveListener;
    private boolean resolving = false;

    // 注册成功后的实际服务名（NSD 冲突时系统可能改名），用于过滤自身发现
    private volatile String selfServiceName;

    // 自动关闭：定时器
    private ScheduledExecutorService idleExecutor;

    // ── 插件方法 ──────────────────────────────────────────────────────────

    @PluginMethod
    public void startServer(PluginCall call) {
        startServerInternal(call);
    }

    private synchronized void startServerInternal(PluginCall call) {
        if (server != null && server.isAlive()) {
            JSObject ret = new JSObject();
            ret.put("port", server.getListeningPort());
            ret.put("ipAddress", getLocalIpAddress());
            call.resolve(ret);
            return;
        }

        try {
            int port = call.getInt("port", DEFAULT_PORT);

            server = new SyncServer(port);
            server.start(NanoHTTPD.SOCKET_READ_TIMEOUT, false);
            lastRequestTime = System.currentTimeMillis();

            // 启动自动关闭定时器：每分钟检查一次，10 分钟无活动自动 stopServer
            startIdleTimer();

            // 服务启动后自动注册 NSD（APK↔APK 自动发现）
            registerNsdInternal();

            JSObject ret = new JSObject();
            ret.put("port", server.getListeningPort());
            ret.put("ipAddress", getLocalIpAddress());
            call.resolve(ret);
        } catch (Exception e) {
            stopServerInternal();
            call.reject("Failed to start server: " + e.getMessage());
        }
    }

    @PluginMethod
    public void stopServer(PluginCall call) {
        stopServerInternal();
        call.resolve();
    }

    private synchronized void stopServerInternal() {
        SyncServer previous = server;
        server = null;
        stopIdleTimer();
        unregisterNsdInternal();
        stopDiscoveryInternal();
        for (CountDownLatch latch : pendingLatches.values()) latch.countDown();
        if (previous != null) previous.stop();
    }

    // ── 自动关闭定时器 ────────────────────────────────────────────────

    private void startIdleTimer() {
        stopIdleTimer();
        final SyncServer current = server;
        idleExecutor = Executors.newSingleThreadScheduledExecutor();
        idleExecutor.scheduleAtFixedRate(new Runnable() {
            @Override
            public void run() {
                synchronized (LanSyncPlugin.this) {
                    if (current != server) return;
                    long idleSeconds = (System.currentTimeMillis() - lastRequestTime) / 1000;
                    if (idleSeconds >= MAX_IDLE_MINUTES * 60L) {
                        Log.d(TAG, "Auto-stop: idle " + idleSeconds + "s >= " + (MAX_IDLE_MINUTES * 60) + "s");
                        stopServerInternal();
                        bridge.eval("window.BK&&BK.LanSyncPanel&&BK.LanSyncPanel._onServerIdle&&" +
                            "BK.LanSyncPanel._onServerIdle()", null);
                    }
                }
            }
        }, 60, 60, TimeUnit.SECONDS); // 每分钟检查
    }

    private void stopIdleTimer() {
        if (idleExecutor != null) {
            idleExecutor.shutdownNow();
            idleExecutor = null;
        }
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        SyncServer current = server;
        JSObject ret = new JSObject();
        ret.put("running", current != null && current.isAlive());
        if (current != null) {
            ret.put("port", current.getListeningPort());
            ret.put("ipAddress", getLocalIpAddress());
            long idleSeconds = (System.currentTimeMillis() - lastRequestTime) / 1000;
            ret.put("idleSeconds", idleSeconds);
        }
        call.resolve(ret);
    }

    /**
     * JS 桥回调：JS 处理完成后调用此方法，唤醒等待的 HTTP 线程
     */
    @PluginMethod
    public void deliverResult(PluginCall call) {
        String requestId = call.getString("requestId", "");
        String data = call.getString("data", "");

        // 只有仍在等待的请求才接收结果；超时后才到的结果直接丢弃（避免 pendingResults 残留）
        CountDownLatch latch = pendingLatches.get(requestId);
        if (latch != null) {
            pendingResults.put(requestId, data == null ? "" : data);
            latch.countDown();
        }
        call.resolve();
    }

    @PluginMethod
    public void registerNsd(PluginCall call) {
        if (server == null) {
            call.reject("Server not running");
            return;
        }
        registerNsdInternal();
        call.resolve();
    }

    @PluginMethod
    public void unregisterNsd(PluginCall call) {
        unregisterNsdInternal();
        call.resolve();
    }

    // ── NSD 发现（H3：APK↔APK 自动发现）───────────────────────────────

    @PluginMethod
    public void discover(PluginCall call) {
        try {
            startDiscoveryInternal();
            call.resolve();
        } catch (Exception e) {
            Log.e(TAG, "discover error: " + e.getMessage());
            call.reject("Discovery start failed: " + e.getMessage());
        }
    }

    @PluginMethod
    public void stopDiscover(PluginCall call) {
        stopDiscoveryInternal();
        call.resolve();
    }

    /** 启动 NSD 发现（幂等，已有发现在跑时不重复启停） */
    private void startDiscoveryInternal() {
        NsdManager manager;
        synchronized (nsdLock) {
            if (nsdManager == null) {
                nsdManager = (NsdManager) getContext().getSystemService(Context.NSD_SERVICE);
            }
            manager = nsdManager;
            if (manager == null) {
                throw new IllegalStateException("NSD service unavailable");
            }
            if (nsdDiscoveryListener != null) {
                // 已有发现注册在身：重复 discover 只记录意图，不做 stop+start
                // （Android NsdManager 对同类型发现频繁启停会触发 FAILURE_ALREADY_ACTIVE 而静默失败）
                if (discoveryStopping) pendingDiscoveryStart = true;
                return;
            }
        }

        // 组播锁：声明了 CHANGE_WIFI_MULTICAST_STATE 权限但未持锁时，
        // mDNS 组播应答会被系统 WiFi 驱动丢弃，表现为“搜不到设备”。
        acquireMulticastLock();

        final NsdManager mgr = manager;
        final NsdManager.DiscoveryListener listener = new NsdManager.DiscoveryListener() {
            @Override
            public void onStartDiscoveryFailed(String serviceType, int errorCode) {
                Log.e(TAG, "NSD discovery start failed: " + errorCode);
                synchronized (nsdLock) {
                    if (nsdDiscoveryListener != this) return;
                    nsdDiscoveryListener = null;
                    discoveryStopping = false;
                    pendingDiscoveryStart = false;
                    releaseMulticastLock();
                }
                try { mgr.stopServiceDiscovery(this); } catch (Exception ignore) {}
                notifyDiscoveryFailed(errorCode);
            }

            @Override
            public void onStopDiscoveryFailed(String serviceType, int errorCode) {
                Log.e(TAG, "NSD discovery stop failed: " + errorCode);
                boolean restart;
                synchronized (nsdLock) {
                    if (nsdDiscoveryListener != this) return;
                    nsdDiscoveryListener = null;
                    discoveryStopping = false;
                    restart = pendingDiscoveryStart;
                    pendingDiscoveryStart = false;
                    releaseMulticastLock();
                }
                if (restart) {
                    try {
                        startDiscoveryInternal();
                    } catch (Exception e) {
                        Log.e(TAG, "NSD restart after stop-failed error: " + e.getMessage());
                    }
                }
            }

            @Override
            public void onDiscoveryStarted(String serviceType) {
                Log.d(TAG, "NSD discovery started: " + serviceType);
            }

            @Override
            public void onDiscoveryStopped(String serviceType) {
                Log.d(TAG, "NSD discovery stopped: " + serviceType);
                boolean restart;
                synchronized (nsdLock) {
                    if (nsdDiscoveryListener != this) return;
                    nsdDiscoveryListener = null;
                    discoveryStopping = false;
                    restart = pendingDiscoveryStart;
                    pendingDiscoveryStart = false;
                    releaseMulticastLock();
                }
                if (restart) {
                    try {
                        startDiscoveryInternal();
                    } catch (Exception e) {
                        Log.e(TAG, "NSD restart error: " + e.getMessage());
                    }
                }
            }

            @Override
            public void onServiceFound(NsdServiceInfo serviceInfo) {
                String name = serviceInfo.getServiceName();
                // 过滤自身：发现自己注册的服务无意义且会造成“连自己”死循环
                if (selfServiceName != null && selfServiceName.equals(name)) {
                    Log.d(TAG, "NSD skip self: " + name);
                    return;
                }
                Log.d(TAG, "NSD service found: " + name);
                // 入队串行 resolve：NsdManager 不允许并发 resolveService
                synchronized (resolveQueue) {
                    resolveQueue.add(serviceInfo);
                }
                processResolveQueue();
            }

            @Override
            public void onServiceLost(NsdServiceInfo serviceInfo) {
                Log.d(TAG, "NSD service lost: " + serviceInfo.getServiceName());
                // 从前端设备列表移除下线设备
                String js = "window.BK&&window.BK.LanSyncPanel&&window.BK.LanSyncPanel.removeDevice&&" +
                    "window.BK.LanSyncPanel.removeDevice(null,'" + escapeJsString(serviceInfo.getServiceName()) + "')";
                try {
                    bridge.eval(js, null);
                } catch (Exception e) {
                    Log.e(TAG, "evaluateJs failed: " + e.getMessage());
                }
            }
        };

        synchronized (nsdLock) {
            // 并发竞态：另一个线程刚启动了发现
            if (nsdDiscoveryListener != null) return;
            nsdDiscoveryListener = listener;
        }
        try {
            manager.discoverServices(NSD_SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, listener);
        } catch (Exception e) {
            synchronized (nsdLock) {
                if (nsdDiscoveryListener == listener) nsdDiscoveryListener = null;
            }
            releaseMulticastLock();
            Log.e(TAG, "discoverServices error: " + e.getMessage());
            throw e;
        }
    }

    @Override
    protected void handleOnDestroy() {
        stopServerInternal();
        super.handleOnDestroy();
    }

    /**
     * 串行处理 resolve 队列：同一时间只发起一个 resolveService，
     * 完成（成功/失败）后取下一个，避免 NsdManager FAIL 错误
     */
    private void processResolveQueue() {
        NsdManager.ResolveListener listener;
        NsdServiceInfo info;
        synchronized (resolveQueue) {
            if (resolving || nsdManager == null) return;
            info = resolveQueue.poll();
            if (info == null) return;
            resolving = true;
        }
        final NsdServiceInfo target = info;
        listener = new NsdManager.ResolveListener() {
            @Override
            public void onResolveFailed(NsdServiceInfo info, int errorCode) {
                Log.e(TAG, "NSD resolve failed: " + errorCode);
                synchronized (resolveQueue) { resolving = false; }
                processResolveQueue();
            }

            @Override
            public void onServiceResolved(NsdServiceInfo info) {
                synchronized (resolveQueue) { resolving = false; }
                try {
                    deliverResolved(info);
                } finally {
                    processResolveQueue();
                }
            }
        };
        activeResolveListener = listener;
        try {
            nsdManager.resolveService(target, listener);
        } catch (Exception e) {
            Log.e(TAG, "resolveService error: " + e.getMessage());
            synchronized (resolveQueue) { resolving = false; }
            processResolveQueue();
        }
    }

    /** resolve 成功：提取 name/ip/port 并回调 JS */
    private void deliverResolved(NsdServiceInfo info) {
        String name = info.getServiceName();
        int port = info.getPort();
        String host = info.getHost() != null ? info.getHost().getHostAddress() : "";
        // 某些实现返回 "192.168.1.5%wlan0" 或带前导 "/"：去掉 scope 标记
        if (host.indexOf('%') > -1) host = host.substring(0, host.indexOf('%'));
        if (host.startsWith("/")) host = host.substring(1);
        if (host.isEmpty()) return;

        String json = "{\"name\":\"" + escapeJson(name) + "\",\"ip\":\"" + escapeJson(host)
            + "\",\"port\":" + port + "}";
        // JS 字符串字面量里反斜杠必须先于单引号转义，否则 JSON.parse 会丢转义
        String jsLiteral = json.replace("\\", "\\\\").replace("'", "\\'").replace("\n", "\\n").replace("\r", "\\r");
        String js = "window.BK&&window.BK.LanSync&&window.BK.LanSync._onDeviceFound&&" +
            "window.BK.LanSync._onDeviceFound('" + jsLiteral + "')";
        try {
            bridge.eval(js, null);
        } catch (Exception e) {
            Log.e(TAG, "evaluateJs failed: " + e.getMessage());
        }
    }

    /** 通知前端：NSD 发现启动失败（停止扫描反馈并提示降级方式） */
    private void notifyDiscoveryFailed(int errorCode) {
        String js = "window.BK&&window.BK.LanSyncPanel&&window.BK.LanSyncPanel._onDiscoveryFailed&&" +
            "window.BK.LanSyncPanel._onDiscoveryFailed(" + errorCode + ")";
        try {
            bridge.eval(js, null);
        } catch (Exception e) {
            Log.e(TAG, "evaluateJs failed: " + e.getMessage());
        }
    }

    /** 获取组播锁（幂等）；NSD 发现期间必须持有，否则收不到 mDNS 应答 */
    private void acquireMulticastLock() {
        if (multicastLock != null && multicastLock.isHeld()) return;
        try {
            WifiManager wm = (WifiManager) getContext().getApplicationContext()
                .getSystemService(Context.WIFI_SERVICE);
            if (wm == null) return;
            multicastLock = wm.createMulticastLock("bk-lan-sync");
            multicastLock.setReferenceCounted(false);
            multicastLock.acquire();
            Log.d(TAG, "MulticastLock acquired");
        } catch (Exception e) {
            Log.e(TAG, "MulticastLock acquire error: " + e.getMessage());
        }
    }

    /** 释放组播锁（幂等） */
    private void releaseMulticastLock() {
        if (multicastLock != null && multicastLock.isHeld()) {
            try {
                multicastLock.release();
                Log.d(TAG, "MulticastLock released");
            } catch (Exception e) {
                Log.e(TAG, "MulticastLock release error: " + e.getMessage());
            }
        }
        multicastLock = null;
    }

    /**
     * 停止 NSD 发现。stopServiceDiscovery 是异步回调，期间不允许立即重新 discover
     * （会 FAILURE_ALREADY_ACTIVE）；若期间有启动请求，等 onDiscoveryStopped 后再启动。
     */
    private void stopDiscoveryInternal() {
        NsdManager manager;
        NsdManager.DiscoveryListener listener;
        boolean shouldStop = false;
        synchronized (nsdLock) {
            pendingDiscoveryStart = false;
            manager = nsdManager;
            listener = nsdDiscoveryListener;
            if (listener == null) {
                discoveryStopping = false;
            } else if (!discoveryStopping) {
                discoveryStopping = true;
                shouldStop = true;
            }
        }
        synchronized (resolveQueue) {
            resolveQueue.clear();
            resolving = false;
        }
        activeResolveListener = null;

        if (shouldStop && manager != null) {
            final NsdManager.DiscoveryListener stoppingListener = listener;
            try {
                manager.stopServiceDiscovery(stoppingListener);
            } catch (Exception e) {
                Log.e(TAG, "NSD stop discovery error: " + e.getMessage());
                synchronized (nsdLock) {
                    if (nsdDiscoveryListener == stoppingListener) nsdDiscoveryListener = null;
                    discoveryStopping = false;
                }
                releaseMulticastLock();
                return;
            }
            // 兜底：个别机型 stopServiceDiscovery 不回调 onDiscoveryStopped，避免状态永久卡在 stopping
            try {
                new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(new Runnable() {
                    @Override
                    public void run() {
                        boolean restart = false;
                        synchronized (nsdLock) {
                            if (discoveryStopping && nsdDiscoveryListener == stoppingListener) {
                                nsdDiscoveryListener = null;
                                discoveryStopping = false;
                                restart = pendingDiscoveryStart;
                                pendingDiscoveryStart = false;
                                releaseMulticastLock();
                            }
                        }
                        if (restart) {
                            try {
                                startDiscoveryInternal();
                            } catch (Exception ex) {
                                Log.e(TAG, "NSD restart (timeout fallback) error: " + ex.getMessage());
                            }
                        }
                    }
                }, 2000);
            } catch (Exception ignore) {}
        } else if (listener == null) {
            releaseMulticastLock();
        }
    }

    // ── NSD 内部 ──────────────────────────────────────────────────────────

    private void unregisterNsdInternal() {
        if (nsdManager != null && nsdRegistrationListener != null) {
            try {
                nsdManager.unregisterService(nsdRegistrationListener);
            } catch (Exception e) {
                Log.e(TAG, "NSD unregister error: " + e.getMessage());
            }
            nsdRegistrationListener = null;
        }
        selfServiceName = null;
    }

    private void registerNsdInternal() {
        if (server == null) return;
        try {
            synchronized (nsdLock) {
                if (nsdManager == null) {
                    nsdManager = (NsdManager) getContext().getSystemService(Context.NSD_SERVICE);
                }
            }
            if (nsdManager == null) return;

            // 先注销旧注册
            unregisterNsdInternal();

            NsdServiceInfo serviceInfo = new NsdServiceInfo();
            serviceInfo.setServiceName("书报-" + getDeviceShortId());
            serviceInfo.setServiceType(NSD_SERVICE_TYPE);
            serviceInfo.setPort(server.getListeningPort());

            nsdRegistrationListener = new NsdManager.RegistrationListener() {
                @Override
                public void onServiceRegistered(NsdServiceInfo info) {
                    if (nsdRegistrationListener != this) return;
                    // 记录实际注册名（NSD 冲突时系统可能追加后缀），供发现时过滤自身
                    selfServiceName = info.getServiceName();
                    Log.d(TAG, "NSD registered: " + info.getServiceName());
                }

                @Override
                public void onRegistrationFailed(NsdServiceInfo info, int errorCode) {
                    Log.e(TAG, "NSD registration failed: " + errorCode);
                }

                @Override
                public void onUnregistrationFailed(NsdServiceInfo info, int errorCode) {
                    Log.e(TAG, "NSD unregistration failed: " + errorCode);
                }

                @Override
                public void onServiceUnregistered(NsdServiceInfo info) {
                    Log.d(TAG, "NSD unregistered");
                }
            };

            nsdManager.registerService(serviceInfo, NsdManager.PROTOCOL_DNS_SD, nsdRegistrationListener);
        } catch (Exception e) {
            Log.e(TAG, "NSD register internal error: " + e.getMessage());
        }
    }

    private String getDeviceShortId() {
        try {
            String id = android.provider.Settings.Secure.getString(
                getContext().getContentResolver(),
                android.provider.Settings.Secure.ANDROID_ID
            );
            if (id != null && id.length() >= 4) {
                return id.substring(0, 4).toUpperCase();
            }
        } catch (Exception e) { }
        return "XXXX";
    }

    // ── HTTP Server ────────────────────────────────────────────────────────

    private class SyncServer extends NanoHTTPD {

        SyncServer(int port) {
            super(port);
        }

        @Override
        public Response serve(IHTTPSession session) {
            lastRequestTime = System.currentTimeMillis();

            // CORS 预检
            if (session.getMethod() == Method.OPTIONS) {
                Response r = newFixedLengthResponse(Response.Status.OK, "text/plain", "");
                addCorsHeaders(r);
                return r;
            }

            String uri = session.getUri();
            Map<String, List<String>> rawParams = session.getParameters();
            HashMap<String, String> params = new HashMap<>();
            for (Map.Entry<String, List<String>> entry : rawParams.entrySet()) {
                if (!entry.getValue().isEmpty()) {
                    params.put(entry.getKey(), entry.getValue().get(0));
                }
            }

            // 私有 IP 过滤（改用 session.getRemoteIpAddress 更可靠）
            String remoteIp = session.getRemoteIpAddress();
            if (!isPrivateIp(remoteIp)) {
                Response r = newFixedLengthResponse(Response.Status.FORBIDDEN, "application/json",
                    "{\"error\":\"forbidden_network\"}");
                addCorsHeaders(r);
                return r;
            }

            try {
                if (uri.equals("/info")) {
                    return handleInfo();
                } else if (uri.equals("/download")) {
                    return handleDownload(params.get("mode"), params.get("books"), remoteIp);
                } else if (uri.equals("/upload")) {
                    return handleUpload(session);
                } else {
                    Response r = newFixedLengthResponse(Response.Status.NOT_FOUND, "application/json",
                        "{\"error\":\"not_found\"}");
                    addCorsHeaders(r);
                    return r;
                }
            } catch (Exception e) {
                Response r = newFixedLengthResponse(Response.Status.INTERNAL_ERROR, "application/json",
                    "{\"error\":\"" + escapeJson(e.getMessage()) + "\"}");
                addCorsHeaders(r);
                return r;
            }
        }

        // ── 端点处理 ─────────────────────────────────────────────────

        private Response handleInfo() throws Exception {
            String requestId = UUID.randomUUID().toString();
            String result = callJsAndWait("info", requestId,
                "window.BK.LanSync._handleInfo('" + requestId + "')");

            Response r = newFixedLengthResponse(Response.Status.OK, "application/json", result);
            addCorsHeaders(r);
            return r;
        }

        private Response handleDownload(String mode, String books, String remoteIp) throws Exception {
            String requestId = UUID.randomUUID().toString();
            String js = String.format(
                "window.BK.LanSync._handleDownload('%s','%s','%s','%s')",
                "full".equals(mode) ? "full" : "data", escapeJsString(books), requestId, escapeJsString(remoteIp)
            );
            String base64 = callJsAndWait("download", requestId, js);
            if (base64 == null || base64.startsWith("{")) {
                // JS 层打包失败（如书架为空）会返回 {"error":...} JSON；不能当 base64 解码
                boolean rejected = base64 != null && new org.json.JSONObject(base64).optBoolean("cancelled");
                Response r = newFixedLengthResponse(rejected ? Response.Status.FORBIDDEN : Response.Status.INTERNAL_ERROR,
                    "application/json", base64 != null ? base64 : "{\"error\":\"empty_download\"}");
                addCorsHeaders(r);
                return r;
            }

            byte[] zipBytes = android.util.Base64.decode(base64, android.util.Base64.NO_WRAP);
            InputStream is = new ByteArrayInputStream(zipBytes);
            Response r = newFixedLengthResponse(Response.Status.OK, "application/zip", is, zipBytes.length);
            addCorsHeaders(r);
            return r;
        }

        private Response handleUpload(IHTTPSession session) throws Exception {
            // 读取请求体
            long contentLength = 0;
            try {
                contentLength = Long.parseLong(session.getHeaders().get("content-length").trim());
            } catch (Exception ignore) {}
            if (contentLength <= 0) {
                Response r = newFixedLengthResponse(Response.Status.LENGTH_REQUIRED, "application/json",
                    "{\"error\":\"content_length_required\"}");
                addCorsHeaders(r);
                return r;
            }
            if (contentLength > MAX_BODY_SIZE) {
                Response r = newFixedLengthResponse(Response.Status.PAYLOAD_TOO_LARGE, "application/json",
                    "{\"error\":\"body_too_large\"}");
                addCorsHeaders(r);
                return r;
            }

            // H1 修复：multipart/form-data 上传，NanoHTTPD parseBody 将文件存入临时路径
            // 客户端用 FormData + Blob 上传，NanoHTTPD 将文件部分存为临时文件，key 为文件字段名
            HashMap<String, String> files = new HashMap<>();
            session.parseBody(files);

            // NanoHTTPD 将 multipart 文件存为临时文件，key 为表单字段名（客户端用 'file'）
            String tmpFilePath = files.get("file");
            if (tmpFilePath == null || tmpFilePath.isEmpty()) {
                Response r = newFixedLengthResponse(Response.Status.BAD_REQUEST, "application/json",
                    "{\"error\":\"no_file_uploaded\"}");
                addCorsHeaders(r);
                return r;
            }

            // API 22-25 使用 java.io；临时文件由 NanoHTTPD 在请求结束时统一释放。
            File tmpFile = new File(tmpFilePath);
            long size = tmpFile.length();
            if (size <= 0 || size > MAX_BODY_SIZE) {
                Response r = newFixedLengthResponse(Response.Status.BAD_REQUEST, "application/json",
                    "{\"error\":\"invalid_file_size\"}");
                addCorsHeaders(r);
                return r;
            }
            byte[] zipBytes = new byte[(int) size];
            try (DataInputStream input = new DataInputStream(new FileInputStream(tmpFile))) {
                input.readFully(zipBytes);
            }

            // 对端设备名：客户端 multipart 附带 name 字段（配对码废除后用于接收确认框展示）
            String senderName = session.getParms().get("name");
            if (senderName == null) senderName = "";

            // 转 base64 传给 JS
            String base64 = android.util.Base64.encodeToString(zipBytes, android.util.Base64.NO_WRAP);
            String requestId = UUID.randomUUID().toString();
            String js = String.format(
                "window.BK.LanSync._handleUpload('%s','%s','%s')",
                base64, requestId, escapeJsString(senderName)
            );
            String resultJson = callJsAndWait("upload", requestId, js);

            Response r = newFixedLengthResponse(Response.Status.OK, "application/json", resultJson);
            addCorsHeaders(r);
            return r;
        }

        // ── JS 桥梁 ─────────────────────────────────────────────────

        private String callJsAndWait(String tag, String requestId, String js) throws Exception {
            CountDownLatch latch = new CountDownLatch(1);
            pendingLatches.put(requestId, latch);
            try {
                if (server != this) throw new Exception("Server stopped");
                bridge.eval(js, null);
                if (!latch.await(JS_TIMEOUT_SECONDS, TimeUnit.SECONDS)) throw new Exception("JS timeout: " + tag);
                String result = pendingResults.get(requestId);
                if (result == null) throw new Exception("Server stopped");
                return result;
            } finally {
                pendingLatches.remove(requestId);
                pendingResults.remove(requestId);
            }
        }

        // ── CORS ─────────────────────────────────────────────────────

        private void addCorsHeaders(Response r) {
            r.setChunkedTransfer(false);
            r.addHeader("Cache-Control", "no-store");
            r.addHeader("Access-Control-Allow-Origin", "*");
            r.addHeader("Access-Control-Allow-Private-Network", "true");
            r.addHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
            r.addHeader("Access-Control-Allow-Headers", "Content-Type");
        }
    }

    // ── 工具方法 ──────────────────────────────────────────────────────────

    private static String getLocalIpAddress() {
        // InetAddress.getLocalHost() 在 Android 上返回 127.0.0.1/localhost，
        // 必须遍历网卡接口取 WiFi/以太网的 site-local IPv4，否则二维码里是 127.0.0.1 根本不可连。
        // 注意：移动数据网（rmnet 等）的 10.x 地址也属于 site-local，多网卡时可能排在 wlan0 前，
        // 必须优先选择 WiFi/以太网接口，否则二维码/本机地址显示的是另一台设备根本连不上的蜂窝 IP。
        String wifiIp = null;
        String otherIp = null;
        String cellularIp = null;
        try {
            java.util.Enumeration<java.net.NetworkInterface> nis =
                java.net.NetworkInterface.getNetworkInterfaces();
            while (nis != null && nis.hasMoreElements()) {
                java.net.NetworkInterface ni = nis.nextElement();
                if (!ni.isUp() || ni.isLoopback()) continue;
                String name = ni.getName() == null ? "" : ni.getName().toLowerCase(java.util.Locale.US);
                boolean cellular = name.startsWith("rmnet") || name.startsWith("ccmni")
                    || name.startsWith("pdp") || name.startsWith("wwan") || name.startsWith("dun");
                boolean wifiLike = name.startsWith("wlan") || name.startsWith("wl")
                    || name.startsWith("eth") || name.startsWith("en") || name.startsWith("ap")
                    || name.startsWith("swlan");
                java.util.Enumeration<InetAddress> addrs = ni.getInetAddresses();
                while (addrs.hasMoreElements()) {
                    InetAddress addr = addrs.nextElement();
                    if (addr.isLoopbackAddress() || !(addr instanceof Inet4Address)) continue;
                    if (!addr.isSiteLocalAddress()) continue;
                    String ip = addr.getHostAddress();
                    if (wifiLike && wifiIp == null) {
                        wifiIp = ip;
                    } else if (!cellular && otherIp == null) {
                        otherIp = ip;
                    } else if (cellularIp == null) {
                        cellularIp = ip;
                    }
                }
            }
        } catch (Exception e) {
            Log.e(TAG, "getLocalIpAddress error: " + e.getMessage());
        }
        if (wifiIp != null) return wifiIp;
        if (otherIp != null) return otherIp;
        if (cellularIp != null) return cellularIp;
        try {
            return InetAddress.getLocalHost().getHostAddress();
        } catch (Exception e) {
            return "unknown";
        }
    }

    private static boolean isPrivateIp(String host) {
        if (host == null) return false;
        if (host.startsWith("/")) host = host.substring(1);
        try {
            InetAddress addr = InetAddress.getByName(host);
            if (addr.isLoopbackAddress() || addr.isSiteLocalAddress() || addr.isLinkLocalAddress()) return true;
            byte[] b = addr.getAddress();
            if (b.length == 4) {
                int b0 = b[0] & 0xff, b1 = b[1] & 0xff;
                return b0 == 10 || (b0 == 192 && b1 == 168) || (b0 == 172 && (b1 & 0xf0) == 16)
                    || (b0 == 169 && b1 == 254);
            }
            if (b.length == 16) {
                // fc00::/7 唯一本地地址（ULA）
                if ((b[0] & 0xfe) == 0xfc) return true;
                // IPv4-mapped IPv6（::ffff:a.b.c.d）
                boolean prefixOk = true;
                for (int i = 0; i < 10; i++) {
                    if (b[i] != 0) { prefixOk = false; break; }
                }
                if (prefixOk && (b[10] & 0xff) == 0xff && (b[11] & 0xff) == 0xff) {
                    int b0 = b[12] & 0xff, b1 = b[13] & 0xff;
                    return b0 == 10 || b0 == 127 || (b0 == 192 && b1 == 168)
                        || (b0 == 172 && (b1 & 0xf0) == 16) || (b0 == 169 && b1 == 254);
                }
            }
        } catch (Exception e) {
            return false;
        }
        return false;
    }

    /** 转义进 JS 单引号字符串字面量（反斜杠必须先转义） */
    private static String escapeJsString(String s) {
        if (s == null) return "";
        return s.replace("\\", "\\\\")
                .replace("'", "\\'")
                .replace("\n", "\\n")
                .replace("\r", "\\r");
    }

    private static String escapeJson(String s) {
        if (s == null) return "";
        return s.replace("\\", "\\\\")
                .replace("\"", "\\\"")
                .replace("\n", "\\n")
                .replace("\r", "\\r")
                .replace("\t", "\\t");
    }
}
