package com.stmn.tts;

import java.io.*;
import java.util.*;

/** Virtual clock, real production transitions (no Android SDK or extracted source). */
public final class TtsNativeTest {
    private static void check(boolean valid, String detail) {
        if (!valid) throw new AssertionError(detail);
    }

    private static TtsDocument doc(String text, int start) {
        return new TtsDocument(text, new int[]{0}, new String[]{"en-US"}, start, 0, 96, 1);
    }

    static class Run extends TtsPlayback {
        final TreeMap<Long, List<Runnable>> tasks = new TreeMap<>();
        final List<Integer> committed = new ArrayList<>();
        final Set<Long> ids = new HashSet<>();
        String result;
        long now, id;
        int terminals, reports, changes;
        Run(TtsDocument doc) { super("session", doc, 1, false, 2); }
        Run() { this(doc("A".repeat(400), 0)); }
        @Override void schedule(Runnable task, long ms) {
            tasks.computeIfAbsent(now + ms, key -> new ArrayList<>()).add(task);
        }
        void elapse(long ms) {
            long stop = now + ms;
            while (!tasks.isEmpty() && tasks.firstKey() <= stop) {
                now = tasks.firstKey();
                tasks.pollFirstEntry().getValue().forEach(Runnable::run);
            }
            now = stop;
        }
        private void issued(long token) {
            check(ids.add(token), "attempt reused");
            id = token;
        }
        @Override void synth(long token) { issued(token); }
        @Override void prepare(long token) { issued(token); }
        @Override void speakDirect(long token) { issued(token); }
        @Override void releaseAttempt() {}
        @Override void pauseMedia() {}
        @Override void resumeMedia(long token) { check(token == id, "lost retained media completion"); }
        @Override void speedMedia(long token) { changes++; }
        @Override void progress() { committed.add(done); }
        @Override void report(long ms) { reports++; }
        @Override void failure(String error) {}
        @Override void terminal(String status, String code, String error) {
            terminals++;
            result = error == null ? status : code;
        }
        void media() { synthesized(id); started(id); }
        void direct() { failed(id, "rejected"); failed(id, "rejected"); }
    }

    private static void rejected() {
        Run p = new Run(); p.ready();
        long stale = p.id;
        p.direct();
        check(p.direct && p.ids.size() == 3 && p.index == 0 && p.current.start == 0, "same block retry budget");
        p.synthesized(stale); p.started(stale); p.played(stale); p.failed(stale, "late");
        check(p.reports == 0 && p.terminals == 0 && p.committed.isEmpty(), "stale callback or early progress");
        p.failed(p.id, "direct rejected");
        p.end("finished", null, null); p.elapse(50000);
        check(p.terminals == 1 && "TTS_DIRECT".equals(p.result) && p.committed.isEmpty(), "false completion");
        Run retry = new Run(); retry.ready(); retry.media(); retry.played(retry.id);
        check(retry.committed.equals(List.of(200)) && !retry.direct, "play after error");
    }

    private static void timeouts() {
        Run p = new Run(); p.ready(); p.elapse(11999);
        check(!p.direct && p.ids.size() == 2, "two synth attempts");
        p.elapse(1); check(p.direct && p.reports == 0, "direct start not confirmed");
        p.elapse(5000); check("TTS_DIRECT".equals(p.result) && p.committed.isEmpty(), "start timeout");
        p = new Run(); p.ready(); p.direct(); p.started(p.id); p.tick(p.id, 99999, 48000); p.elapse(152000);
        check(p.done < 200 && p.committed.isEmpty() && "TTS_DIRECT".equals(p.result), "end timeout");
        p = new Run(); p.ready(); p.direct(); p.played(p.id);
        check("TTS_DIRECT".equals(p.result), "missing direct onStart");
        p = new Run(); p.ready(); p.synthesized(p.id); p.elapse(4000);
        check(p.direct && p.index == 0, "media prepare timeout");
        p = new Run(); p.ready(); p.media(); p.elapse(5000);
        check(p.direct && p.index == 0, "media stall");
    }

    private static void controls() {
        Run p = new Run();
        check(!p.matches("old") && p.matches("session") && p.matches(null), "ownership");
        p.end("stopped", null, null); p.ready(); p.resume();
        check(p.terminals == 1 && p.ids.isEmpty() && !p.matches(null), "late init after stop");
        p = new Run(); p.pause(); p.ready(); p.elapse(20000);
        check(p.ids.isEmpty(), "started while paused during init");
        p.resume(); long synth = p.id; p.pause(); p.elapse(20000); p.resume(); p.synthesized(synth);
        check(p.id != synth && p.stage == TtsPlayback.Stage.SYNTH, "late synthesis after pause");
        p.media(); p.setRate(1.2f); p.pause(); p.setRate(2); p.elapse(20000); p.resume(); p.played(p.id); p.elapse(0);
        check(p.index == 1 && p.changes == 1 && p.rate == 2, "media pause + speed");
        p.direct(); p.started(p.id); long old = p.id; p.tick(old, 500, 1000); p.pause(); p.elapse(200000);
        p.resume(); p.played(old); p.started(p.id); old = p.id; p.setRate(1); p.played(old);
        check(p.current.start == 200 && p.terminals == 0 && p.id != old, "direct resume or speed skipped text");
        p.started(p.id); p.played(p.id); p.elapse(200000);
        check(p.terminals == 1 && "finished".equals(p.result) && p.committed.equals(List.of(200, 400)), "direct completion");
    }

    private static void timeline(int duration) {
        Run p = new Run(); p.ready(); p.media(); long old = p.id;
        for (int ms = 1000; ms <= duration; ms += 1000) {
            p.elapse(1000); p.mediaMoved(old); p.tick(old, ms, duration);
        }
        long first = p.position;
        p.played(old); p.elapse(0); p.media(); p.played(old);
        check(first <= p.position && p.position == 48000 && p.done == 200 && p.index == 1, "cross-chunk drift");
        p.tick(p.id, 500, 48000); check(p.position > 48000, "second chunk lost");
    }

    private static void offsets() {
        String text = "a".repeat(199) + "😀" + "b".repeat(199);
        TtsDocument d = doc(text, 200);
        check(d.start == 199 && d.chunks.get(0).end == 199, "surrogate split");
        Run p = new Run(doc(text, 240)); p.ready();
        check(p.current.start == 240 && p.current.end == 399, "60% offset");
        d = new TtsDocument(text, new int[]{0}, new String[]{"en"}, -1, 60, 100, 1);
        check(d.start == 199, "legacy seconds");
        p = new Run(new TtsDocument(text, new int[]{0}, new String[]{"en"}, -1, 100, 100, 1));
        p.loop = true; p.ready(); check(p.ids.isEmpty() && p.committed.equals(List.of(400)), "end wrapped");
        d = doc("Sentence. " + "z".repeat(220), 0); check(d.chunks.get(0).end == 9, "English boundary");
        d = new TtsDocument("中Hello!한글  ", new int[]{0,1,7,9}, new String[]{"zh", "en-US", "ko", "en"}, 0, 0, 0, 1);
        check(d.chunks.get(1).language.equals(Locale.US) && d.chunks.get(2).text.equals("한글"), "language runs");
        p = new Run(d); p.loop = true; p.ready();
        for (int i = 0; i < 3; i++) { p.media(); p.played(p.id); p.elapse(0); }
        check(p.committed.equals(List.of(1,7,9,11)) && p.cycle == 1 && p.done == 0 && p.index == 0, "whitespace tail loop");
    }

    private static void cache() throws IOException {
        Run p = new Run(); p.ready(); p.media();
        TtsDocument.Chunk c = p.doc.chunks.get(1);
        TtsAudio hint = new TtsAudio(c, "voice", 1);
        check(!hint.complete(null, 0, "rejected") && p.index == 0 && p.committed.isEmpty(), "prefetch advanced");
        hint.file = File.createTempFile("tts-test-", ".wav");
        try (RandomAccessFile f = new RandomAccessFile(hint.file, "rw")) {
            f.writeBytes("bad"); check(!hint.complete(null, 0, null), "three byte file");
            f.seek(0); f.writeBytes("RIFF"); f.writeInt(Integer.reverseBytes(38)); f.writeBytes("WAVEfmt ");
            f.writeInt(Integer.reverseBytes(16)); f.write(new byte[16]); f.writeBytes("data"); f.writeInt(Integer.reverseBytes(2));
            check(!hint.complete(null, 0, null), "truncated payload");
            f.writeShort(1); check(!hint.matches(c, "voice", 1), "unconfirmed cache hit");
            check(hint.complete(null, 0, null) && hint.matches(c, "voice", 1), "confirmed file not reusable");
            check(!hint.matches(c, "other", 1) && !hint.matches(c, "voice", 2)
                    && !hint.matches(new TtsDocument.Chunk(0, c.text, Locale.KOREAN), "voice", 1)
                    && !hint.matches(c.from(c.start + 1), "voice", 1), "mismatched cache");
            f.setLength(3); check(!hint.matches(c, "voice", 1), "file changed after publication");
        } finally { hint.file.delete(); }
        p.played(p.id); check(p.committed.equals(List.of(200)), "prefetch interfered with playback");
    }

    public static void main(String[] args) throws IOException {
        rejected(); timeouts(); controls(); timeline(48000); timeline(56000); offsets(); cache();
        System.out.println("TTS JVM: rejection, deadlines, controls, 48s/56s, offsets, looping, prefetch and cache passed");
    }
}
