package com.stmn.tts;

import android.content.Context;
import android.media.MediaPlayer;
import android.media.PlaybackParams;
import android.os.Build;
import android.os.SystemClock;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import java.io.File;
import java.util.UUID;

/** All methods, including MediaPlayer callbacks, run on TtsEngine.worker. */
final class AndroidPlayback extends TtsPlayback {
    final Context app;
    final String title, artist;
    final String ticket = UUID.randomUUID().toString();
    private final TtsEngine engine = TtsEngine.instance;
    TTSForegroundService host;
    File file;
    private MediaPlayer player;
    private int duration, lastMs;
    private long directStart, lastUpdate;
    private Runnable pulse;
    private boolean completeWhilePaused;

    AndroidPlayback(NativeTTSPlugin bridge, PluginCall call, TtsDocument doc, float rate) {
        super(call.getString("sessionId", UUID.randomUUID().toString()), doc, rate,
                call.getBoolean("loop", false), TtsEngine.MAX_SYNTH);
        app = bridge.getContext().getApplicationContext();
        title = call.getString("title", "");
        artist = call.getString("artist", "");
    }

    void init() {
        if (stage == Stage.ENDED) return;
        engine.stage = "init";
        engine.playbackInitState = "initializing";
        engine.ensure(app, () -> {
            if (TTSForegroundService.active() != this) return;
            engine.playbackInitState = engine.ready() ? "ready" : "failed";
            if (engine.ready()) ready();
            else end(null, "TTS_ENGINE", engine.initError + "，请检查系统语音引擎");
        });
    }

    @Override void schedule(Runnable task, long ms) {
        TtsEngine.worker.postAtTime(task, this, SystemClock.uptimeMillis() + ms);
    }

    @Override void synth(long token) {
        engine.chunkId = index;
        engine.stage = "synth";
        engine.submit(app, current, rate, this, token, false);
    }

    @Override void prepare(long token) {
        engine.stage = "prepare";
        try {
            player = new MediaPlayer();
            player.setAudioAttributes(TtsEngine.audio);
            player.setOnErrorListener((mp, what, extra) -> {
                if (mp == player) {
                    if (paused) { releaseAttempt(); stage = Stage.WAITING; direct = true; }
                    else failed(token, "音频播放错误 " + what);
                }
                return true;
            });
            player.setOnCompletionListener(mp -> {
                if (mp != player) return;
                if (paused) completeWhilePaused = true;
                else played(token);
            });
            player.setOnPreparedListener(mp -> {
                if (mp != player || !owns(token)) return;
                try {
                    duration = mp.getDuration();
                    if (duration <= 0) { failed(token, "音频时长无效"); return; }
                    lastMs = 0;
                    startMedia();
                } catch (RuntimeException e) { failed(token, "音频启动失败"); return; }
                engine.stage = "media";
                started(token);
                startPulse(token);
                if (index + 1 < doc.chunks.size()) {
                    TtsDocument.Chunk next = doc.chunks.get(index + 1);
                    if (!next.text.trim().isEmpty()) engine.submit(app, next, rate, null, 0, false);
                }
            });
            player.setDataSource(file.getAbsolutePath());
            player.prepareAsync();
        } catch (Exception e) { failed(token, "音频准备失败"); }
    }

    private void startMedia() {
        if (Build.VERSION.SDK_INT >= 23) player.setPlaybackParams(new PlaybackParams().setPitch(1f).setSpeed(rate));
        else if (rate != 1f) throw new IllegalStateException(); // use speech-rate control on API 22
        player.start();
    }

    @Override void pauseMedia() {
        stopPulse();
        try { player.pause(); }
        catch (RuntimeException e) { releaseAttempt(); stage = Stage.WAITING; direct = true; }
    }

    @Override void resumeMedia(long token) {
        if (completeWhilePaused) { played(token); return; }
        try { startMedia(); startPulse(token); }
        catch (RuntimeException e) { failed(token, "音频恢复失败"); }
    }

    @Override void speedMedia(long token) {
        try {
            if (Build.VERSION.SDK_INT >= 23) player.setPlaybackParams(new PlaybackParams().setPitch(1f).setSpeed(rate));
            else failed(token, "播放器不支持变速");
        } catch (RuntimeException e) { failed(token, "播放器变速失败"); }
    }

    @Override void speakDirect(long token) {
        engine.chunkId = index;
        engine.direct = true;
        engine.directStarted = false;
        engine.stage = "direct-start";
        engine.submit(app, current, rate, this, token, true);
    }

    void directStart(long token) {
        if (!owns(token) || stage != Stage.DIRECT_START) return;
        engine.directStarted = true;
        engine.stage = "direct";
        directStart = SystemClock.elapsedRealtime();
        started(token);
        startPulse(token);
    }

    private void startPulse(long token) {
        stopPulse();
        pulse = new Runnable() {
            @Override public void run() {
                if (this != pulse || !owns(token)) return;
                if (stage == Stage.DIRECT) {
                    tick(token, SystemClock.elapsedRealtime() - directStart, Math.round(current.text.length() * 240.0 / rate));
                } else if (stage == Stage.MEDIA) {
                    try {
                        int ms = player.getCurrentPosition();
                        if (ms > lastMs) { mediaMoved(token); lastMs = ms; }
                        tick(token, lastMs, duration);
                    } catch (RuntimeException e) { failed(token, "无法读取音频位置"); return; }
                } else return;
                schedule(this, 250);
            }
        };
        schedule(pulse, 250);
    }

    private void stopPulse() {
        if (pulse != null) TtsEngine.worker.removeCallbacks(pulse);
        pulse = null;
    }

    @Override void releaseAttempt() {
        stopPulse();
        TtsEngine.worker.removeCallbacksAndMessages(this);
        // Waiting for init is not an utterance: pause must retain its completion callback.
        if (stage != Stage.WAITING) engine.cancel();
        MediaPlayer old = player;
        player = null;
        completeWhilePaused = false;
        try { if (old != null) old.release(); } catch (RuntimeException ignored) {}
        TtsEngine.delete(file);
        file = null;
    }

    void event(String name, JSObject data) {
        TTSForegroundService.emit(this, name, data);
    }

    @Override void progress() {
        if (engine.firstPosition && !engine.firstAdvance) {
            engine.firstAdvance = true;
            log("first-advance " + engine.stage);
        }
        event("ttsProgress", new JSObject().put("done", done).put("total", doc.length).put("chunkId", index));
        if (host != null && !paused) host.renewWake();
    }

    @Override void report(long chunkMs) {
        if (!engine.firstPosition) log("first-position " + engine.stage);
        engine.firstPosition = true;
        if (!direct && chunkMs > 0 && !engine.firstAdvance) {
            engine.firstAdvance = true;
            log("first-advance media");
        }
        event("ttsPosition", new JSObject().put("posMs", position).put("totalMs", doc.duration)
                .put("done", done).put("confirmed", current.start).put("chunkId", index)
                .put("chunkPosMs", chunkMs).put("mode", direct ? "direct" : "media"));
        long now = SystemClock.elapsedRealtime();
        if (chunkMs == 0 || now - lastUpdate >= 2000) {
            host.playbackState(this);
            lastUpdate = now;
        }
    }

    private void log(String message) { event("ttsLog", new JSObject().put("msg", message)); }

    @Override void failure(String error) {
        engine.failureStage = engine.stage;
        engine.lastError = engine.stage + ": " + error;
        log(engine.lastError + " chunk=" + index);
    }

    @Override void terminal(String status, String code, String error) {
        if (error != null) {
            failure(error);
            if (engine.ready() && ("TTS_DIRECT".equals(code) || "TTS_ENGINE".equals(code))) engine.reset();
        } else engine.stage = status;
        engine.discardCache();
        if (host != null) host.detach();
        if ("stopped".equals(status)) {
            event("ttsStateChanged", new JSObject().put("state", "stopped"));
            event("ttsStopped", new JSObject());
        }
        TTSForegroundService.complete(this, status, code, error);
    }
}
