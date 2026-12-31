// 四个应用是独立仓库，发布时不依赖同级目录。仅更新明确列出的运行文件。
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const books = path.resolve(__dirname, '..');
const files = [
    'shared/sync/index.js', 'shared/sync/records.js', 'shared/sync/sync.css',
    'src/static/js/shared/sync/dav.js',
    'src/static/js/sync/lan-sync-panel.js', 'src/static/js/sync/lan-sync-webrtc.js',
    'src/static/js/sync/lan-sync-webrtc-ui.js', 'src/static/css/style/css-lan-sync.css',
    'src/static/vendor/qrcode.min.js', 'src/static/vendor/lz-string.min.js', 'src/static/vendor/jsqr.min.js'
];
const check = process.argv.includes('--check');
for (const name of ['sg', 'bible', 'cx']) {
    const js = path.join(books, '..', name, 'src/static/js');
    if (!fs.existsSync(js)) throw new Error('缺少同级项目：' + name);
    const dir = path.join(js, 'shared/sync');
    if (!check) fs.mkdirSync(dir, { recursive: true });
    for (const file of files) {
        const target = path.join(dir, path.basename(file));
        const data = fs.readFileSync(path.join(books, file), 'utf8');
        if (fs.existsSync(target) && fs.readFileSync(target, 'utf8').replace(/\r\n/g, '\n') === data.replace(/\r\n/g, '\n')) continue;
        if (check) { console.error('同步模块不一致：' + target); process.exitCode = 1; }
        else { fs.writeFileSync(target, data, 'utf8'); console.log('已更新 ' + target); }
    }
}
