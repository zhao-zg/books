package com.stmn.tts;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/** Immutable coordinates into the original JavaScript string, including separators. */
final class TtsDocument {
    static final int CHUNK_SIZE = 200;

    static final class Chunk {
        final int start, end;
        final String text;
        final Locale language;

        Chunk(int start, String text, Locale language) {
            this.start = start;
            this.end = start + text.length();
            this.text = text;
            this.language = language;
        }

        Chunk from(int offset) {
            return offset <= start ? this : new Chunk(offset, text.substring(offset - start), language);
        }
    }

    final List<Chunk> chunks = new ArrayList<>();
    final int length;
    final long duration;
    final int start;

    static Locale locale(String tag) {
        Locale locale = Locale.forLanguageTag(tag.replace('_', '-'));
        if (locale.getLanguage().isEmpty()) throw new IllegalArgumentException("语言标记无效");
        return locale;
    }

    TtsDocument(String text, int[] offsets, String[] languages, int startChar,
                double startSecs, double totalSecs, float rate) {
        length = text.length();
        if (text.trim().isEmpty()) throw new IllegalArgumentException("文本为空");
        if (offsets.length == 0 || offsets.length != languages.length || offsets[0] != 0)
            throw new IllegalArgumentException("语言区间无效");
        duration = Math.max(1, Math.round(totalSecs > 0 ? totalSecs * 1000 : length * 240.0 / rate));
        for (int i = 0; i < offsets.length; i++) {
            int begin = offsets[i], end = i + 1 < offsets.length ? offsets[i + 1] : length;
            if (end <= begin || end > length || boundary(text, end) != end)
                throw new IllegalArgumentException("语言区间无效");
            Locale language = locale(languages[i]);
            while (begin < end) {
                int cut = end - begin > CHUNK_SIZE ? split(text, begin) : end;
                chunks.add(new Chunk(begin, text.substring(begin, cut), language));
                begin = cut;
            }
        }
        if (startChar >= 0) {
            start = boundary(text, Math.min(length, startChar));
        } else if (totalSecs > 0 && startSecs >= totalSecs) {
            start = length;
        } else {
            // Legacy seconds locate the containing chunk, not a substring of a word.
            int offset = totalSecs > 0 ? (int) (length * Math.max(0, startSecs) / totalSecs) : 0;
            start = chunks.get(index(Math.min(length - 1, offset))).start;
        }
    }

    int index(int offset) {
        int lo = 0, hi = chunks.size();
        while (lo < hi) {
            int mid = (lo + hi) >>> 1;
            if (chunks.get(mid).end <= offset) lo = mid + 1;
            else hi = mid;
        }
        return lo;
    }

    private static int boundary(String text, int at) {
        return at > 0 && at < text.length() && Character.isSurrogatePair(text.charAt(at - 1), text.charAt(at))
                ? at - 1 : at;
    }

    private static int split(String text, int begin) {
        int limit = boundary(text, begin + CHUNK_SIZE), space = -1;
        for (int i = limit - 1; i >= begin; i--) {
            char c = text.charAt(i);
            if ("。！？；…\n!?;".indexOf(c) >= 0 || (c == '.' && Character.isWhitespace(text.charAt(i + 1)))) {
                if (i > begin && !text.substring(begin, i + 1).trim().isEmpty()) return i + 1;
            }
            if (space < 0 && Character.isWhitespace(c)) space = i + 1;
        }
        return space > begin + CHUNK_SIZE / 2 ? space : limit;
    }
}
