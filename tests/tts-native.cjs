// node tests/tts-native.cjs — JDK 11+, no Gradle, Android SDK or emulator required.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {execFileSync} = require('node:child_process');
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'native-tts-'));
const src = path.join(__dirname, '../shared/tts/android');
try {
    const classes = ['TtsDocument', 'TtsPlayback', 'TtsAudio'].map(name => path.join(src, name + '.java'));
    execFileSync('javac', ['-encoding', 'UTF-8', '-d', out, ...classes, path.join(__dirname, 'tts-native/TtsNativeTest.java')], {stdio:'inherit'});
    execFileSync('java', ['-cp', out, 'com.stmn.tts.TtsNativeTest'], {stdio:'inherit'});
} finally {
    fs.rmSync(out, {recursive:true, force:true});
}
