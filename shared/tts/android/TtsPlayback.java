package com.stmn.tts;

/** Single-looper state machine. Only played() commits a non-empty chunk. */
abstract class TtsPlayback {
    enum Stage { WAITING, SYNTH, PREPARING, MEDIA, DIRECT_START, DIRECT, ENDED }
    final TtsDocument doc;
    final String sessionId;
    final int maxSynth;
    int index, cycle, done;
    long position;
    float rate;
    boolean paused, loop, direct;
    Stage stage = Stage.WAITING;
    TtsDocument.Chunk current;
    private int tries;
    private long attempt, timer;
    private boolean ready;

    TtsPlayback(String id, TtsDocument doc, float rate, boolean loop, int maxSynth) {
        sessionId = id;
        this.doc = doc;
        this.rate = rate;
        this.loop = loop;
        this.maxSynth = maxSynth;
        index = doc.index(doc.start);
        done = doc.start;
        position = Math.round(doc.duration * ((double) done / doc.length));
    }

    abstract void schedule(Runnable task, long ms);
    abstract void synth(long token);
    abstract void prepare(long token);
    abstract void speakDirect(long token);
    abstract void releaseAttempt();
    abstract void pauseMedia();
    abstract void resumeMedia(long token);
    abstract void speedMedia(long token);
    abstract void progress();
    abstract void report(long chunkMs);
    abstract void failure(String error);
    abstract void terminal(String status, String code, String error);

    boolean matches(String id) { return stage != Stage.ENDED && (id == null || sessionId.equals(id)); }
    boolean owns(long token) { return stage != Stage.ENDED && !paused && attempt == token; }

    void ready() {
        if (ready || stage == Stage.ENDED) return;
        ready = true;
        if (!paused) next();
    }

    private void next() {
        if (index == doc.chunks.size()) {
            progress(); // explicit start at 100%, even when looping
            end("finished", null, null);
            return;
        }
        current = doc.chunks.get(index).from(done);
        // Separators have offsets but no voice; never submit a whitespace-only utterance.
        if (current.text.trim().isEmpty()) {
            advance();
            return;
        }
        begin();
    }

    private void begin() {
        if (direct) {
            stage = Stage.DIRECT_START;
            arm(5000, "直读启动超时");
            speakDirect(++attempt);
        } else {
            stage = Stage.SYNTH;
            tries++;
            arm(6000, "合成超时");
            synth(++attempt);
        }
    }

    void synthesized(long token) {
        if (!owns(token) || stage != Stage.SYNTH) return;
        stage = Stage.PREPARING;
        arm(4000, "音频准备超时");
        prepare(++attempt);
    }

    void started(long token) {
        if (!owns(token)) return;
        if (stage == Stage.PREPARING) {
            stage = Stage.MEDIA;
            arm(5000, "音频启动超时");
        } else if (stage == Stage.DIRECT_START) {
            stage = Stage.DIRECT;
            arm(Math.max(12000, Math.round(current.text.length() * 720.0 / rate) + 8000), "直读完成超时");
        } else return;
        tick(token, 0, 1);
    }

    void tick(long token, long ms, long duration) {
        if (!owns(token) || (stage != Stage.MEDIA && stage != Stage.DIRECT)) return;
        // Normalize within each block. Measured audio can run longer than its share
        // of the display timeline. Never report a completed boundary prematurely.
        double fraction = Math.max(0, Math.min(1, (double) ms / Math.max(1, duration)));
        double offset = current.start + fraction * current.text.length();
        done = Math.max(done, Math.min(current.end - 1, (int) offset));
        position = Math.max(position, Math.min(doc.duration - 1, (long) (doc.duration * (offset / doc.length))));
        report(ms);
    }

    void mediaMoved(long token) {
        if (owns(token) && stage == Stage.MEDIA) arm(5000, "音频播放停滞");
    }

    void played(long token) {
        if (!owns(token)) return;
        if (stage == Stage.DIRECT_START) failed(token, "未收到直读启动回调");
        else if (stage == Stage.MEDIA || stage == Stage.DIRECT) advance();
    }

    private void advance() {
        invalidate();
        done = current.end;
        position = Math.round(doc.duration * ((double) done / doc.length));
        progress();
        if (++index == doc.chunks.size()) {
            if (!loop) {
                end("finished", null, null);
                return;
            }
            cycle++;
            index = done = 0;
            position = 0;
        }
        current = null;
        tries = 0;
        stage = Stage.WAITING;
        long pending = attempt;
        schedule(() -> { if (owns(pending)) next(); }, 0);
    }

    void failed(long token, String error) {
        if (!owns(token)) return;
        failure(error);
        if (direct) {
            end(null, "TTS_DIRECT", error + "，请检查系统语音引擎及语言包");
            return;
        }
        direct = stage != Stage.SYNTH || tries >= maxSynth;
        invalidate();
        begin(); // same current, fresh attempt; never advance on failure
    }

    private void arm(long delay, String message) {
        long expected = ++timer;
        schedule(() -> { if (expected == timer) failed(attempt, message); }, delay);
    }

    void pause() {
        if (paused || stage == Stage.ENDED) return;
        paused = true;
        timer++;
        if (stage == Stage.MEDIA) pauseMedia();
        else {
            invalidate();
            stage = Stage.WAITING;
            tries = 0;
        }
    }

    void resume() {
        if (!paused || stage == Stage.ENDED) return;
        paused = false;
        if (stage == Stage.MEDIA) {
            arm(5000, "音频恢复超时");
            resumeMedia(attempt); // retained player keeps its completion token
        } else if (ready) {
            if (current != null) begin(); // restart unconfirmed direct speech conservatively
            else next();
        }
    }

    void setRate(float value) {
        if (rate == value || stage == Stage.ENDED) return;
        rate = value;
        if (paused) return;
        if (stage == Stage.MEDIA) speedMedia(attempt);
        else if (stage == Stage.DIRECT || stage == Stage.DIRECT_START) {
            invalidate();
            begin();
        }
    }

    private void invalidate() {
        attempt++;
        timer++;
        releaseAttempt();
    }

    void end(String status, String code, String error) {
        if (stage == Stage.ENDED) return;
        stage = Stage.ENDED;
        invalidate();
        terminal(status, code, error);
    }
}
