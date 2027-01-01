package com.stmn.tts;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.HandlerThread;
import android.provider.Settings;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.speech.tts.Voice;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import java.io.File;
import java.util.Locale;

/** One application-context engine, one worker and one listener for the process.
 * Binder callbacks only enqueue events. No Service or Activity is kept while idle. */
final class TtsEngine {
    static final boolean PRE_SYNTHESIZE = false; // optional idle first-block cache, not playback lookahead
    static final Handler worker;
    static {
        HandlerThread thread = new HandlerThread("NativeTTS");
        thread.start();
        worker = new Handler(thread.getLooper());
    }
    static final TtsEngine instance = new TtsEngine();
    static final AudioAttributes audio = new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build();
    private static final boolean harmony = (Build.MANUFACTURER + " " + Build.BRAND).toLowerCase(Locale.ROOT)
            .matches(".*(huawei|honor).*") || !System.getProperty("hw.sc.build.version.incremental", "").isEmpty();
    static final int MAX_SYNTH = harmony ? 1 : 2;
    private TextToSpeech tts;
    private String state = "idle";
    private String defaultAtInit;
    private long generation, serial;
    private Runnable waiter;
    private Job job;
    private TtsAudio cache;
    String lastError = "", stage = "idle", requested = "zh-CN";
    String sessionId = "", failureStage = "", initError = "";
    String playbackInitState = "idle", playbackLanguageStatus = "unknown", playbackVoice = "";
    int chunkId = -1;
    boolean direct, directStarted, firstPosition, firstAdvance;

    private static String systemDefault(Context app) {
        try { return Settings.Secure.getString(app.getContentResolver(), Settings.Secure.TTS_DEFAULT_SYNTH); }
        catch (RuntimeException ignored) { return null; }
    }

    void ensure(Context app, Runnable whenReady) {
        // getDefaultEngine() describes system preferences, NOT the current connection.
        // After changing the preferred engine in Settings, rebind on the next request.
        String selected = systemDefault(app);
        if (tts != null && selected != null && !selected.equals(defaultAtInit)) reset();
        if (whenReady != null) waiter = whenReady;
        if ("ready".equals(state)) notifyWaiter();
        else if (!"initializing".equals(state)) {
            defaultAtInit = selected;
            initError = "";
            initialize(app, 1);
        }
    }

    private void initialize(Context app, int retries) {
        long id = ++generation;
        state = "initializing";
        try {
            tts = new TextToSpeech(app, status -> worker.post(() -> initialized(app, id, retries, status)));
            worker.postDelayed(() -> initialized(app, id, retries, null), 4000);
        } catch (RuntimeException e) {
            initialized(app, id, retries, TextToSpeech.ERROR);
        }
    }

    private void initialized(Context app, long id, int retries, Integer status) {
        if (id != generation || !"initializing".equals(state)) return;
        if (status != null && status == TextToSpeech.SUCCESS && tts != null) {
            try {
                tts.setAudioAttributes(audio);
                if (tts.setOnUtteranceProgressListener(listener) == TextToSpeech.SUCCESS) state = "ready";
            } catch (RuntimeException ignored) {}
        }
        if (ready()) initError = "";
        else {
            initError = status == null ? "初始化超时（未收到回调）" : "初始化失败（状态 " + status + "）";
            reset();
            if (retries > 0) {
                initialize(app, retries - 1); // explicit failure never waits out the timeout
                return;
            }
            state = "failed";
            lastError = initError;
            failureStage = "init";
        }
        notifyWaiter();
    }

    private void notifyWaiter() {
        Runnable callback = waiter;
        waiter = null;
        if (callback != null) callback.run();
    }

    void reset() {
        generation++;
        // Releasing a connected but unresponsive engine isn't an initialization failure.
        state = "idle";
        discardCache();
        try { if (tts != null) tts.shutdown(); } catch (RuntimeException ignored) {}
        tts = null;
    }

    boolean ready() { return "ready".equals(state); }

    private String available(Locale lang) {
        try { if (ready()) return status(tts.isLanguageAvailable(lang)); }
        catch (RuntimeException ignored) {}
        return "unknown";
    }

    private static String status(int result) {
        if (result == TextToSpeech.LANG_MISSING_DATA) return "missing";
        if (result == TextToSpeech.LANG_NOT_SUPPORTED) return "unsupported";
        return result >= TextToSpeech.LANG_AVAILABLE ? "available" : "unknown";
    }

    // Return a failure status instead of silently substituting the device language.
    private String configure(Locale lang, float speed) {
        String result = available(lang);
        if (!"available".equals(result)) return result;
        try {
            result = status(tts.setLanguage(lang));
            if (!"available".equals(result)) return result;
            if (tts.setSpeechRate(speed) == TextToSpeech.SUCCESS) return null;
        } catch (RuntimeException ignored) {}
        return "unknown";
    }

    private String voice() {
        try {
            Voice v = tts.getVoice();
            if (v != null && v.getName() != null) return v.getName() + "/" + v.getLocale().toLanguageTag();
        } catch (RuntimeException ignored) {}
        return null;
    }

    private static final class Job {
        final String uid;
        final TtsAudio audio;
        final AndroidPlayback owner; // null for speculation, never owns a bridge callback
        final long token;

        Job(long serial, TtsDocument.Chunk chunk, String voice, float rate, AndroidPlayback owner, long token) {
            this.uid = "tts-" + serial;
            this.audio = new TtsAudio(chunk, voice, rate);
            this.owner = owner;
            this.token = token;
        }

    }

    void cancel() {
        waiter = null;
        Job old = job;
        job = null;
        if (old != null) {
            try { tts.stop(); } catch (RuntimeException ignored) {}
            delete(old.audio.file);
        }
    }

    void discardCache() {
        if (cache != null) delete(cache.file);
        cache = null;
    }

    static void delete(File file) {
        if (file != null) file.delete();
    }

    void preSynthesize(Context app, TtsDocument.Chunk chunk, float rate) {
        if (!PRE_SYNTHESIZE || TTSForegroundService.active() != null) return;
        cancel();
        ensure(app, () -> {
            if (ready() && TTSForegroundService.active() == null) submit(app, chunk, rate, null, 0, false);
        });
    }

    /** Android synthesizes at unity speed. Only the player changes speed/preserves pitch. */
    void submit(Context app, TtsDocument.Chunk chunk, float rate, AndroidPlayback owner, long token, boolean speak) {
        if (job != null) cancel();
        if (owner != null) requested = chunk.language.toLanguageTag();
        String problem = configure(chunk.language, speak ? rate : 1f);
        if (owner != null) {
            playbackLanguageStatus = problem == null ? "available" : problem;
            playbackVoice = "";
        }
        if (problem != null) {
            if (owner != null) {
                if ("unknown".equals(problem)) owner.end(null, "TTS_ENGINE", "无法设置语音参数：" + requested);
                else owner.end(null, "missing".equals(problem) ? "TTS_LANGUAGE_MISSING" : "TTS_LANGUAGE_UNSUPPORTED",
                        ("missing".equals(problem) ? "缺少语音数据：" : "不支持朗读语言：") + requested);
            }
            return;
        }
        String voice = voice();
        if (owner != null && voice != null) playbackVoice = voice;
        if (!speak && cache != null && cache.matches(chunk, voice, rate)) {
            if (owner != null) {
                owner.file = cache.file;
                cache = null;
                owner.synthesized(token);
            }
            return;
        }
        discardCache();
        Job j = new Job(++serial, chunk, voice, rate, owner, token);
        job = j;
        if (owner == null) worker.postDelayed(() -> { if (job == j) cancel(); }, 6000);
        int result = TextToSpeech.ERROR;
        try {
            if (speak) {
                result = tts.speak(chunk.text, TextToSpeech.QUEUE_FLUSH, new Bundle(), j.uid);
            } else {
                j.audio.file = File.createTempFile("native-tts-", ".wav", app.getCacheDir());
                result = tts.synthesizeToFile(chunk.text, new Bundle(), j.audio.file, j.uid);
            }
        } catch (Exception ignored) {}
        if (result != TextToSpeech.SUCCESS) finish(j.uid, "提交被拒绝");
    }

    private final UtteranceProgressListener listener = new UtteranceProgressListener() {
        @Override public void onStart(String uid) {
            worker.post(() -> {
                Job j = job;
                if (j != null && j.uid.equals(uid) && j.audio.file == null && j.owner != null) j.owner.directStart(j.token);
            });
        }
        @Override public void onDone(String uid) { worker.post(() -> finish(uid, null)); }
        @Override public void onError(String uid) { worker.post(() -> finish(uid, "引擎报错")); }
        @Override public void onError(String uid, int code) { worker.post(() -> finish(uid, "引擎报错 " + code)); }
        @Override public void onStop(String uid, boolean interrupted) { worker.post(() -> finish(uid, "引擎中断")); }
    };

    private void finish(String uid, String error) {
        Job j = job;
        if (j == null || !j.uid.equals(uid)) return;
        job = null;
        if (!j.audio.complete(j.owner, j.token, error)) {
            delete(j.audio.file);
        } else if (j.owner == null) {
            cache = j.audio;
            worker.postDelayed(() -> { if (cache == j.audio) discardCache(); }, 120000);
        } else if (j.audio.file != null) {
            j.owner.file = j.audio.file;
            j.owner.synthesized(j.token);
        } else j.owner.played(j.token);
    }

    JSObject diagnostics(Context app, String lang) {
        String language = "unknown";
        try { language = available(TtsDocument.locale(lang)); } catch (RuntimeException ignored) {}
        JSObject out = new JSObject().put("protocolVersion", 2).put("manufacturer", Build.MANUFACTURER)
                .put("brand", Build.BRAND).put("model", Build.MODEL).put("sdkVersion", Build.VERSION.SDK_INT)
                .put("isHarmony", harmony).put("harmonyInfo", "isHarmony=" + harmony + ", maxSynthFailures=" + MAX_SYNTH)
                .put("initState", state).put("ttsReady", ready()).put("languageStatus", language)
                .put("requestedLang", lang).put("stage", stage).put("lastError", lastError)
                .put("sessionId", sessionId).put("chunkId", chunkId).put("failureStage", failureStage)
                .put("initError", initError).put("playbackLang", requested)
                .put("playbackInitState", playbackInitState).put("playbackLanguageStatus", playbackLanguageStatus)
                .put("playbackVoice", playbackVoice)
                .put("isSpeakDirect", direct).put("directStarted", directStarted)
                .put("firstPosition", firstPosition).put("firstAdvance", firstAdvance)
                .put("engineName", "").put("engineInfo", "");
        String zh = available(Locale.SIMPLIFIED_CHINESE);
        if (!"unknown".equals(zh)) out.put("zhAvailable", "available".equals(zh));
        JSArray engines = new JSArray();
        String selected = systemDefault(app);
        if (selected != null) out.put("engineName", selected);
        try {
            if (tts != null) {
                String name = tts.getDefaultEngine();
                if (name != null) out.put("engineName", name);
                for (TextToSpeech.EngineInfo info : tts.getEngines())
                    engines.put(new JSObject().put("name", info.name).put("label", info.label));
                Voice v = ready() ? tts.getVoice() : null;
                if (v != null) out.put("engineInfo", v.getLocale().toLanguageTag());
            } else {
                for (android.content.pm.ResolveInfo info : app.getPackageManager().queryIntentServices(
                        new android.content.Intent(TextToSpeech.Engine.INTENT_ACTION_TTS_SERVICE), 0))
                    engines.put(new JSObject().put("name", info.serviceInfo.packageName)
                            .put("label", info.loadLabel(app.getPackageManager()).toString()));
            }
        } catch (RuntimeException ignored) {}
        try {
            AudioManager am = (AudioManager) app.getSystemService(Context.AUDIO_SERVICE);
            out.put("mediaVolume", am.getStreamVolume(AudioManager.STREAM_MUSIC) + "/" + am.getStreamMaxVolume(AudioManager.STREAM_MUSIC));
        } catch (RuntimeException ignored) {}
        return out.put("engines", engines);
    }
}
