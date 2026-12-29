#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""开发版通道地址配置（四端共用，构建期生成，写入 remote-config 的加密字段）。

开发版地址集合不写进明文 hot-update.js，也不以明文形式散落在页面/配置文件：
各端 main.py 构建期调用 dev_channel_config_enc() 生成 RC4(口令) + BASE64 的 devCfg，
写入既有地址集合通道：
  - cx / bible / books : remote-config.js 的 CX_SERVERS.devCfg / BK_SERVERS.devCfg
                         （cx、books 的 remote-config.js 仍会经过既有 CI javascript-obfuscator 混淆）
  - sg                  : index.html 内 window.CX_SERVERS.devCfg（RC4+BASE64，不落明文地址）
客户端 hot-update.js 运行时按同一口令解密 devCfg 后解析出地址集合。

运行时解析出的结构与 hot-update.js devChannelConfig() 一致：
{repo, branch, tag, apk, mirrors, hotBaseUrls, apkMetaUrls, apkUrls, apkUrl}
"""

from __future__ import annotations

import base64
import json
from typing import Any, Dict, List, Optional

# devCfg 的 RC4 加密口令：必须与 hot-update.js 中 DEV_CFG_KEY 保持一致
DEV_CFG_KEY = 'tg-dev-cfg-20261228-k9'

DEV_CHANNELS: Dict[str, Dict[str, str]] = {
    'sg': {
        'repo': 'zhao-zg/sg',
        'branch': 'dev-site',
        'tag': 'dev',
        'apk': 'Hymn-dev.apk',
    },
    'bible': {
        'repo': 'zhao-zg/bible',
        'branch': 'dev-site',
        'tag': 'dev',
        'apk': 'bible-dev.apk',
    },
    'cx': {
        'repo': 'zhao-zg/cx',
        'branch': 'dev-site',
        'tag': 'dev',
        'apk': 'TeHui-dev.apk',
    },
    'books': {
        'repo': 'zhao-zg/books',
        'branch': 'dev-site',
        'tag': 'dev',
        'apk': 'Books-dev.apk',
    },
}

RAW_HOST = 'https://raw.githubusercontent.com/'
GH_HOST = 'https://github.com/'
DEV_APK_META_NAME = 'dev-apk.json'


def _ensure_slash(url: str) -> str:
    u = str(url or '').strip()
    if not u:
        return ''
    return u if u.endswith('/') else u + '/'


def _clean_mirrors(mirrors: Optional[List[str]]) -> List[str]:
    out: List[str] = []
    seen = set()
    for m in mirrors or []:
        raw = str(m or '').strip()
        if not raw:
            continue
        if not raw.lower().startswith(('http://', 'https://')):
            continue
        mm = _ensure_slash(raw)
        if mm in seen:
            continue
        seen.add(mm)
        out.append(mm)
    return out


def _dedupe(urls: List[str]) -> List[str]:
    out: List[str] = []
    seen = set()
    for u in urls:
        if not u or u in seen:
            continue
        seen.add(u)
        out.append(u)
    return out


def dev_channel_config(app: str, mirrors: Optional[List[str]] = None) -> Dict[str, Any]:
    """生成指定应用的开发版通道地址配置（完整 URL 列表，明文结构，仅供构建期使用）。"""
    base = DEV_CHANNELS.get(app)
    if not base:
        raise ValueError('未知应用的开发版通道配置: %s' % app)
    cleaned_mirrors = _clean_mirrors(mirrors)

    raw_base = RAW_HOST + base['repo'] + '/' + base['branch'] + '/'
    hot_base_urls = [raw_base] + [m + raw_base for m in cleaned_mirrors]

    gh_base = GH_HOST + base['repo'] + '/releases/download/' + base['tag'] + '/'
    meta_url = gh_base + DEV_APK_META_NAME
    apk_url = gh_base + base['apk']
    apk_meta_urls = [meta_url] + [m + meta_url for m in cleaned_mirrors]
    apk_urls = [apk_url] + [m + apk_url for m in cleaned_mirrors]

    return {
        'repo': base['repo'],
        'branch': base['branch'],
        'tag': base['tag'],
        'apk': base['apk'],
        'mirrors': cleaned_mirrors,
        'hotBaseUrls': _dedupe(hot_base_urls),
        'apkMetaUrls': _dedupe(apk_meta_urls),
        'apkUrls': _dedupe(apk_urls),
        'apkUrl': apk_urls[0],
    }


def rc4_crypt(data: bytes, key: bytes) -> bytes:
    """纯 Python RC4（加密/解密同一运算），与 hot-update.js 的 rc4Bytes 保持一致。"""
    if not key:
        raise ValueError('RC4 key 不能为空')
    s = list(range(256))
    j = 0
    for i in range(256):
        j = (j + s[i] + key[i % len(key)]) & 255
        s[i], s[j] = s[j], s[i]
    out = bytearray(len(data))
    i = j = 0
    for idx, ch in enumerate(data):
        i = (i + 1) & 255
        j = (j + s[i]) & 255
        s[i], s[j] = s[j], s[i]
        out[idx] = ch ^ s[(s[i] + s[j]) & 255]
    return bytes(out)


def dev_channel_config_enc(app: str, mirrors: Optional[List[str]] = None) -> str:
    """生成加密的开发版通道配置：BASE64(RC4(JSON, DEV_CFG_KEY))，可直接写入 remote-config。"""
    cfg = dev_channel_config(app, mirrors)
    payload = json.dumps(cfg, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    cipher = rc4_crypt(payload, DEV_CFG_KEY.encode('utf-8'))
    return base64.b64encode(cipher).decode('ascii')


if __name__ == '__main__':
    import sys
    app = sys.argv[1] if len(sys.argv) > 1 else 'cx'
    print(dev_channel_config(app))