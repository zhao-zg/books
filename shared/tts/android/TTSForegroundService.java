package com.stmn.tts;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.net.Uri;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import android.os.Handler;

/** Only the service launch and notification intents cross Binder. The document,
 * request listener and commands stay in-process on the same serial queue. */
public final class TTSForegroundService extends Service {
    static final String ACTION_SPEAK = "com.stmn.tts.SPEAK";
    static final String ACTION_STOP = "com.stmn.tts.STOP";
    static final String ACTION_PAUSE = "com.stmn.tts.PAUSE";
    static final String ACTION_RESUME = "com.stmn.tts.RESUME";
    static final String ACTION_SET_RATE = "com.stmn.tts.SET_RATE";
    private static final String CHANNEL = "stmn_tts_channel";
    private static final int NOTIFICATION = 8001;
    private static final Handler worker = TtsEngine.worker;
    // Publish the owner and its callback as one unit. Only launch/complete on the
    // worker may replace it; speculative synthesis has no access to this slot.
    private static final class Listener {
        final AndroidPlayback playback;
        final NativeTTSPlugin bridge;
        final PluginCall call;

        Listener(AndroidPlayback playback, NativeTTSPlugin bridge, PluginCall call) {
            this.playback = playback;
            this.bridge = bridge;
            this.call = call;
        }
    }
    private static volatile Listener current;

    static AndroidPlayback active() {
        Listener l = current;
        return l == null ? null : l.playback;
    }

    static AndroidPlayback ownedBy(NativeTTSPlugin bridge) {
        Listener l = current;
        return l != null && l.bridge == bridge ? l.playback : null;
    }

    static void emit(AndroidPlayback p, String name, JSObject data) {
        Listener l = current;
        if (l != null && l.playback == p) l.bridge.emit(name, data.put("sessionId", p.sessionId).put("cycle", p.cycle));
    }

    static void complete(AndroidPlayback p, String status, String code, String error) {
        Listener l = current;
        if (l == null || l.playback != p) return;
        current = null;
        JSObject result = new JSObject().put("sessionId", p.sessionId);
        if (status != null) result.put("status", status);
        l.bridge.complete(l.call, result, code, error);
    }

    private int lastStart;
    private boolean foreground;
    private MediaSession media;
    private AudioManager manager;
    private AudioFocusRequest focus;
    private AudioManager.OnAudioFocusChangeListener listener;
    private PowerManager.WakeLock wake;
    private boolean focusPaused;

    public static void prewarmTts(Context context) {
        Context app = context.getApplicationContext();
        worker.post(() -> { if (active() == null) TtsEngine.instance.ensure(app, null); });
    }

    static void launch(AndroidPlayback next, NativeTTSPlugin bridge, PluginCall call) {
        AndroidPlayback previous = active();
        if (previous != null) previous.end("cancelled", null, null);
        TtsEngine engine = TtsEngine.instance;
        engine.cancel(); // invalidate speculative work, not a completed cache entry
        current = new Listener(next, bridge, call);
        engine.direct = engine.directStarted = engine.firstAdvance = engine.firstPosition = false;
        engine.lastError = engine.failureStage = "";
        engine.playbackInitState = "idle";
        engine.playbackLanguageStatus = "unknown";
        engine.playbackVoice = "";
        engine.sessionId = next.sessionId;
        engine.chunkId = next.index;
        engine.requested = next.doc.chunks.get(Math.min(next.index, next.doc.chunks.size() - 1)).language.toLanguageTag();
        engine.stage = "service";
        if (next.doc.start == next.doc.length) {
            next.ready();
            return;
        }
        Intent start = new Intent(next.app, TTSForegroundService.class).setAction(ACTION_SPEAK).putExtra("ticket", next.ticket);
        try {
            if (Build.VERSION.SDK_INT >= 26) next.app.startForegroundService(start);
            else next.app.startService(start);
            worker.postDelayed(() -> {
                if (active() == next && next.host == null) next.end(null, "TTS_SERVICE", "启动朗读服务超时");
            }, 5000);
        } catch (RuntimeException e) {
            next.end(null, "TTS_SERVICE", "无法启动朗读服务，请返回前台再试");
        }
    }

    @Override public void onCreate() {
        super.onCreate();
        try {
            if (Build.VERSION.SDK_INT >= 26) {
                NotificationChannel channel = new NotificationChannel(CHANNEL, "朗读", NotificationManager.IMPORTANCE_LOW);
                channel.setSound(null, null);
                ((NotificationManager) getSystemService(NOTIFICATION_SERVICE)).createNotificationChannel(channel);
            }
            promote(notification(null)); // meet startForegroundService deadline before any TTS work
            foreground = true;
        } catch (RuntimeException ignored) { foreground = false; }
    }

    private void promote(Notification n) {
        if (Build.VERSION.SDK_INT >= 29) startForeground(NOTIFICATION, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
        else startForeground(NOTIFICATION, n);
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        worker.post(() -> {
            lastStart = startId;
            AndroidPlayback p = active();
            if (p == null) { closeIfIdle(); return; }
            if (intent == null || !p.ticket.equals(intent.getStringExtra("ticket"))) return;
            String action = intent.getAction();
            if (ACTION_SPEAK.equals(action) && p.host == null) attach(p);
            else if (p.host == this) command(p, action, false);
        });
        return START_NOT_STICKY;
    }

    private void attach(AndroidPlayback p) {
        p.host = this;
        try {
            if (!foreground) throw new IllegalStateException();
            media = new MediaSession(this, "NativeTTS");
            media.setFlags(MediaSession.FLAG_HANDLES_MEDIA_BUTTONS | MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS);
            media.setCallback(new MediaSession.Callback() {
                @Override public void onPlay() { command(p, ACTION_RESUME, false); }
                @Override public void onPause() { command(p, ACTION_PAUSE, false); }
                @Override public void onStop() { command(p, ACTION_STOP, false); }
            }, worker);
            media.setMetadata(new MediaMetadata.Builder().putString(MediaMetadata.METADATA_KEY_TITLE, title(p))
                    .putString(MediaMetadata.METADATA_KEY_ARTIST, p.artist)
                    .putLong(MediaMetadata.METADATA_KEY_DURATION, p.doc.duration).build());
            media.setActive(true);
            manager = (AudioManager) getSystemService(AUDIO_SERVICE);
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            if (pm != null) {
                wake = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, getPackageName() + ":NativeTTS");
                wake.setReferenceCounted(false);
            }
            if (!p.paused && !acquire(p)) return;
            update(p);
            p.init();
        } catch (RuntimeException e) {
            p.end(null, "TTS_SERVICE", "无法初始化前台朗读服务");
        }
    }

    static void command(AndroidPlayback p, String action, boolean automatic) {
        if (active() != p) return;
        TTSForegroundService service = p.host;
        if (ACTION_STOP.equals(action)) { p.end("stopped", null, null); return; }
        if (ACTION_PAUSE.equals(action)) {
            if (service != null && !automatic) {
                service.focusPaused = false;
                service.abandon();
            }
            if (p.paused) return;
            p.pause();
            if (service != null) service.unlock();
        } else if (ACTION_RESUME.equals(action) && p.paused) {
            if (service != null) {
                service.focusPaused = false;
                if (!automatic) service.abandon();
                if (!service.acquire(p)) return;
            }
            p.resume();
        } else return;
        if (active() != p) return;
        if (service != null) service.update(p);
        p.event("ttsStateChanged", new JSObject().put("state", p.paused ? "paused" : "playing"));
    }

    private boolean acquire(AndroidPlayback p) {
        try {
            renewWake();
            if (manager == null || listener != null) return true;
            listener = new AudioManager.OnAudioFocusChangeListener() {
                @Override public void onAudioFocusChange(int change) {
                    worker.post(() -> {
                        if (active() != p || listener != this) return;
                        if (change == AudioManager.AUDIOFOCUS_GAIN && focusPaused) command(p, ACTION_RESUME, true);
                        else if (change < 0 && !p.paused) {
                            focusPaused = true;
                            command(p, ACTION_PAUSE, true);
                        }
                    });
                }
            };
            int result;
            if (Build.VERSION.SDK_INT >= 26) {
                focus = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN).setAudioAttributes(TtsEngine.audio)
                        .setOnAudioFocusChangeListener(listener, worker).setWillPauseWhenDucked(true).build();
                result = manager.requestAudioFocus(focus);
            } else result = manager.requestAudioFocus(listener, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN);
            if (result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) return true;
        } catch (RuntimeException ignored) {}
        p.end(null, "TTS_AUDIO_FOCUS", "无法获取音频焦点，请稍后重试");
        return false;
    }

    void renewWake() {
        if (wake != null) wake.acquire(2 * 60 * 60 * 1000L);
    }

    private void unlock() {
        try { if (wake != null && wake.isHeld()) wake.release(); } catch (RuntimeException ignored) {}
    }

    private void abandon() {
        try {
            if (Build.VERSION.SDK_INT >= 26 && focus != null) manager.abandonAudioFocusRequest(focus);
            else if (listener != null) manager.abandonAudioFocus(listener);
        } catch (RuntimeException ignored) {}
        listener = null;
        focus = null;
    }

    private String title(AndroidPlayback p) {
        return p != null && !p.title.isEmpty() ? p.title : getApplicationInfo().loadLabel(getPackageManager()).toString() + " · 朗读";
    }

    private PendingIntent control(AndroidPlayback p, String action, int flags) {
        // Intent extras do not participate in PendingIntent identity. Never update an old control to the new ticket.
        Intent intent = new Intent(this, TTSForegroundService.class).setAction(action)
                .setData(Uri.parse("native-tts://control/" + p.ticket)).putExtra("ticket", p.ticket);
        return PendingIntent.getService(this, 1, intent, flags);
    }

    private Notification notification(AndroidPlayback p) {
        int flags = Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0;
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, CHANNEL)
                : new Notification.Builder(this).setSound(null);
        b.setSmallIcon(getApplicationInfo().icon).setContentTitle(title(p)).setOnlyAlertOnce(true).setOngoing(true);
        Intent open = getPackageManager().getLaunchIntentForPackage(getPackageName());
        if (open != null) b.setContentIntent(PendingIntent.getActivity(this, 0, open.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), flags));
        if (p != null) {
            b.setContentText(p.paused ? "已暂停" : "正在朗读")
                    .setStyle(new Notification.MediaStyle().setMediaSession(media.getSessionToken()).setShowActionsInCompactView(0, 1))
                    .addAction(p.paused ? android.R.drawable.ic_media_play : android.R.drawable.ic_media_pause,
                            p.paused ? "继续" : "暂停", control(p, p.paused ? ACTION_RESUME : ACTION_PAUSE, flags))
                    .addAction(android.R.drawable.ic_delete, "停止", control(p, ACTION_STOP, flags));
        }
        return b.build();
    }

    void playbackState(AndroidPlayback p) {
        if (active() != p || media == null) return;
        try {
            media.setPlaybackState(new PlaybackState.Builder().setActions(PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE
                    | PlaybackState.ACTION_PLAY_PAUSE | PlaybackState.ACTION_STOP)
                    .setState(p.paused ? PlaybackState.STATE_PAUSED : PlaybackState.STATE_PLAYING, p.position, p.paused ? 0f : 1f).build());
        } catch (RuntimeException ignored) {}
    }

    private void update(AndroidPlayback p) {
        playbackState(p);
        try { promote(notification(p)); } catch (RuntimeException e) { p.end(null, "TTS_SERVICE", "无法更新朗读通知"); }
    }

    void detach() {
        focusPaused = false;
        abandon();
        unlock();
        wake = null;
        try { if (media != null) media.release(); } catch (RuntimeException ignored) {}
        media = null;
        // Avoid stopping a service with a newer launch pending in Android's queue.
        worker.post(this::closeIfIdle);
    }

    private void closeIfIdle() {
        if (active() == null && stopSelfResult(lastStart)) stopForeground(true);
    }

    @Override public IBinder onBind(Intent intent) { return null; }
    @Override public void onTaskRemoved(Intent rootIntent) {
        worker.post(() -> {
            AndroidPlayback p = active();
            if (p != null && p.host == this) p.end("stopped", null, null);
        });
        super.onTaskRemoved(rootIntent);
    }
    @Override public void onDestroy() {
        worker.post(() -> {
            AndroidPlayback p = active();
            if (p != null && p.host == this) p.end(null, "TTS_SERVICE", "朗读服务已被系统关闭");
        });
        super.onDestroy();
    }
}
