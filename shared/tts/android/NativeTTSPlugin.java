package com.stmn.tts;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;
import android.speech.tts.TextToSpeech;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import org.json.JSONArray;
import org.json.JSONObject;

/** Protocol 2. Each speak holds its own one-shot PluginCall, never a mutable global callback. */
@CapacitorPlugin(name = "NativeTTS")
public class NativeTTSPlugin extends Plugin {
    private volatile boolean destroyed;

    @Override protected void handleOnDestroy() {
        destroyed = true;
        TtsEngine.worker.post(() -> {
            AndroidPlayback p = TTSForegroundService.ownedBy(this);
            if (p != null) p.end("cancelled", null, null);
        });
        super.handleOnDestroy();
    }

    void emit(String event, JSObject data) {
        if (destroyed) return;
        // Capacitor stores listeners in a mutable map. Serialize notification with
        // addListener/removeListener and the final result on its own task queue.
        execute(() -> { if (!destroyed) notifyListeners(event, data); });
    }

    void complete(PluginCall call, JSObject result, String code, String error) {
        if (destroyed) return;
        execute(() -> {
            if (destroyed) return;
            if (error != null) call.reject(error, code, result);
            else call.resolve(result);
        });
    }

    @PluginMethod public void getCapabilities(PluginCall call) {
        call.resolve(new JSObject().put("protocolVersion", 2).put("sessionId", true)
                .put("langRuns", true).put("setLoop", true).put("preSynthesize", TtsEngine.PRE_SYNTHESIZE));
    }

    private static float rate(PluginCall call) {
        float value = call.getFloat("rate", 1f);
        return value > 0 ? Math.min(4f, Math.max(0.1f, value)) : 1f;
    }

    private static TtsDocument document(PluginCall call) throws Exception {
        String language = call.getString("lang", "zh-CN");
        JSONArray runs = call.getData().optJSONArray("langRuns");
        int count = runs == null ? 0 : runs.length();
        int[] starts = new int[Math.max(1, count)];
        String[] languages = new String[starts.length];
        languages[0] = language;
        for (int i = 0; i < count; i++) {
            JSONObject run = runs.getJSONObject(i);
            starts[i] = run.getInt("start");
            languages[i] = run.getString("lang");
        }
        if (!TtsDocument.locale(language).equals(TtsDocument.locale(languages[0])))
            throw new IllegalArgumentException("首段语言不匹配");
        return new TtsDocument(call.getString("text", ""), starts, languages, call.getInt("startChar", -1),
                call.getData().optDouble("startSecs", 0), call.getData().optDouble("totalSecs", 0), rate(call));
    }

    @PluginMethod public void speak(PluginCall call) {
        TtsEngine.worker.post(() -> {
            if (destroyed) { call.reject("朗读页面已关闭", "TTS_SERVICE"); return; }
            AndroidPlayback p;
            try { p = new AndroidPlayback(this, call, document(call), rate(call)); }
            catch (Exception e) {
                call.reject("文本为空或语言区间无效", "TTS_DOCUMENT", new JSObject().put("sessionId", call.getString("sessionId", "")));
                return;
            }
            TTSForegroundService.launch(p, this, call);
        });
    }

    @PluginMethod public void warmup(PluginCall call) {
        TTSForegroundService.prewarmTts(getContext());
        call.resolve();
    }

    @PluginMethod public void preSynthesize(PluginCall call) {
        if (TtsEngine.PRE_SYNTHESIZE) {
            Context app = getContext().getApplicationContext();
            TtsEngine.worker.post(() -> {
                if (destroyed || TTSForegroundService.active() != null) return;
                try {
                    TtsDocument doc = document(call);
                    TtsEngine.instance.preSynthesize(app, doc.chunks.get(0), rate(call));
                } catch (Exception ignored) {} // optional hint, never rejects playback
            });
        }
        call.resolve();
    }

    @PluginMethod public void stop(PluginCall call) { command(call, TTSForegroundService.ACTION_STOP); }
    @PluginMethod public void pause(PluginCall call) { command(call, TTSForegroundService.ACTION_PAUSE); }
    @PluginMethod public void resume(PluginCall call) { command(call, TTSForegroundService.ACTION_RESUME); }
    @PluginMethod public void setRate(PluginCall call) { command(call, TTSForegroundService.ACTION_SET_RATE); }
    @PluginMethod public void setLoop(PluginCall call) { command(call, "setLoop"); }

    private void command(PluginCall call, String action) {
        TtsEngine.worker.post(() -> {
            AndroidPlayback p = TTSForegroundService.ownedBy(this);
            String id = call.getString("sessionId");
            if (p != null && p.matches(id)) {
                if (TTSForegroundService.ACTION_SET_RATE.equals(action)) p.setRate(rate(call));
                else if ("setLoop".equals(action)) p.loop = call.getBoolean("loop", false);
                else TTSForegroundService.command(p, action, false);
            } else if (TTSForegroundService.active() == null && TTSForegroundService.ACTION_STOP.equals(action)) {
                if (id == null) TtsEngine.instance.cancel();
                emit("ttsStopped", new JSObject().put("sessionId", id == null ? "" : id));
            }
            call.resolve();
        });
    }

    @PluginMethod public void checkEngine(PluginCall call) {
        Context app = getContext().getApplicationContext();
        TtsEngine.worker.post(() -> {
            TtsEngine e = TtsEngine.instance;
            // A later run may have failed before its first position reached JS.
            String id = call.getString("sessionId");
            String lang = !e.sessionId.isEmpty() && e.sessionId.equals(id) ? e.requested : call.getString("lang", e.requested);
            call.resolve(e.diagnostics(app, lang));
        });
    }

    private boolean ignored() {
        PowerManager pm = (PowerManager) getContext().getSystemService(Context.POWER_SERVICE);
        return Build.VERSION.SDK_INT < 23 || pm == null || pm.isIgnoringBatteryOptimizations(getContext().getPackageName());
    }

    @PluginMethod public void isBatteryOptimizationIgnored(PluginCall call) {
        call.resolve(new JSObject().put("ignored", ignored()));
    }

    private boolean open(Intent intent) {
        try {
            getContext().startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            return true;
        } catch (RuntimeException e) { return false; }
    }

    private Intent settings(String action) {
        return new Intent(action, Uri.parse("package:" + getContext().getPackageName()));
    }

    @PluginMethod public void requestIgnoreBatteryOptimization(PluginCall call) {
        if (Build.VERSION.SDK_INT >= 23 && !ignored() && !open(settings(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)))
            open(settings(Settings.ACTION_APPLICATION_DETAILS_SETTINGS));
        call.resolve();
    }

    @PluginMethod public void openTtsSettings(PluginCall call) {
        if (open(new Intent("com.android.settings.TTS_SETTINGS")) || open(new Intent("android.settings.TTS_SETTINGS"))
                || open(new Intent(TextToSpeech.Engine.ACTION_INSTALL_TTS_DATA))) call.resolve();
        else if (open(settings(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)))
            call.reject("只能打开应用详情，请在系统设置中搜索“文字转语音”并试听");
        else call.reject("无法打开系统语音设置");
    }

    @PluginMethod public void openEngineDownload(PluginCall call) {
        String url = call.getString("url", "");
        Uri uri = Uri.parse(url.isEmpty() ? "https://www.iflyrec.com/html/yujifluency.html" : url);
        if (("https".equals(uri.getScheme()) || "http".equals(uri.getScheme())) && open(new Intent(Intent.ACTION_VIEW, uri))) call.resolve();
        else call.reject("无法打开下载页");
    }
}
