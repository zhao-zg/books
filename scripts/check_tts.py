# -*- coding: utf-8 -*-
"""Standalone TTS build gate. Edit in books/scripts, distribute with distribute-tts.js."""
import hashlib
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CORE = 'js/shared/tts/tts-core.js'


def check_tts():
    lock = json.loads((ROOT / 'tts-lock.json').read_text(encoding='utf-8'))
    app_id = json.loads((ROOT / 'capacitor.config.json').read_text(encoding='utf-8'))['appId']
    java = 'android/app/src/main/java/' + app_id.replace('.', '/') + '/'
    required = {'src/static/' + CORE, java + 'NativeTTSPlugin.java', java + 'TTSForegroundService.java'}
    if (lock['protocolVersion'] != 2 or lock['appId'] != app_id or not required.issubset(lock['files'])
            or not re.fullmatch('[a-f0-9]{64}', lock['version'])):
        raise ValueError('Invalid TTS lock for ' + app_id)
    for rel, digest in lock['files'].items():
        # Universal newlines: Windows autocrlf and Linux CI must agree.
        data = (ROOT / rel).read_text(encoding='utf-8').encode('utf-8')
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError('TTS hash mismatch: ' + rel + '; re-run books/scripts/distribute-tts.js')
    if app_id == 'com.books.app':
        source = ROOT / 'shared/tts'
        paths = [source / 'tts-core.js', source / 'tts-diagnostics.js',
                 *sorted((source / 'android').glob('*.java'), key=lambda p: p.name)]
        texts = {p.relative_to(source).as_posix(): p.read_text(encoding='utf-8') for p in paths}
        version = hashlib.sha256(json.dumps(texts, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()
        if version != lock['version']:
            raise ValueError('Shared TTS sources changed; run node scripts/distribute-tts.js')
    print('TTS protocol 2: ' + lock['version'])


def check_tts_bundle(output):
    root = Path(output)
    html = (root / 'index.html').read_text(encoding='utf-8')
    scripts = re.findall(r'<script\b[^>]*\bsrc=["\'](js/(?:shared/tts/tts-core|speech)\.js)["\']', html)
    if scripts != [CORE, 'js/speech.js'] or "'./" + CORE + "'" not in html:
        raise ValueError('Check TTS script order and offline cache list in index.html')
    manifest = json.loads((root / 'hot/manifest.json').read_text(encoding='utf-8'))
    hashes = {entry['path']: entry['sha256'] for entry in manifest['files']}
    for rel in ('index.html', CORE, 'js/speech.js'):
        data = (root / rel).read_bytes()
        if not data or hashes.get(rel) != hashlib.sha256(data).hexdigest():
            raise ValueError('Missing or stale TTS bundle entry: ' + rel)


if __name__ == '__main__':
    import sys
    check_tts()
    if len(sys.argv) > 1:
        check_tts_bundle(sys.argv[1])
