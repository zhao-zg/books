package com.stmn.tts;

import java.io.File;
import java.io.RandomAccessFile;

/** A speculative file is consumable only after its own successful onDone.
 * One engine generation owns the cache; replacing the engine discards it. */
final class TtsAudio {
    private final TtsDocument.Chunk chunk;
    private final String voice;
    private final float rate;
    private long size;
    File file;

    TtsAudio(TtsDocument.Chunk chunk, String voice, float rate) {
        this.chunk = chunk;
        this.voice = voice;
        this.rate = rate;
    }

    /** A speculative attempt has no owner: a failure cannot advance or retry playback. */
    boolean complete(TtsPlayback owner, long token, String error) {
        if (owner != null && !owner.owns(token)) return false;
        if (error == null && file != null && !publish()) error = "音频文件不完整";
        if (error == null) return true;
        if (owner != null) owner.failed(token, error);
        return false;
    }

    private boolean publish() {
        size = valid(file) ? file.length() : 0;
        return size > 0;
    }

    boolean matches(TtsDocument.Chunk c, String v, float speed) {
        return voice != null && voice.equals(v) && rate == speed && chunk.text.equals(c.text)
                && chunk.language.equals(c.language) && size > 0 && file.length() == size && valid(file);
    }

    // Android writes RIFF PCM. A complete header with missing payload is not playable.
    private static boolean valid(File file) {
        try (RandomAccessFile f = new RandomAccessFile(file, "r")) {
            long n = f.length();
            if (n <= 44 || f.readInt() != 0x52494646 || Integer.reverseBytes(f.readInt()) != n - 8
                    || f.readInt() != 0x57415645) return false;
            boolean format = false;
            while (f.getFilePointer() <= n - 8) {
                int tag = f.readInt(), size = Integer.reverseBytes(f.readInt());
                if (size < 0 || size > n - f.getFilePointer()) return false;
                if (tag == 0x666d7420) format = size >= 16;
                if (tag == 0x64617461) return format && size > 0;
                f.seek(f.getFilePointer() + size + (size & 1));
            }
        } catch (Exception ignored) {}
        return false;
    }
}
