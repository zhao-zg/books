# -*- coding: utf-8 -*-
"""
静态站点生成器

生成全局索引、静态资源、PWA 文件等。
"""
import json
import os
import re
import shutil
from datetime import datetime
from pathlib import Path


# 顾念微工：配置归一化 / 中间件生成的通用实现在项目根目录 sponsor_schedule.py（三端共用同一份源码）
from sponsor_schedule import (
    build_middleware_js,
    normalize_sponsor_schedule as _normalize_sponsor_schedule,
    sponsor_images_from_config,
    sync_middleware,
)


def normalize_sponsor_schedule(config: dict) -> dict:
    """把 config.yaml 的 sponsor_schedule 归一化为前端/中间件共用的结构（通用实现见 sponsor_schedule.py）。"""
    raw = (config or {}).get('sponsor_schedule')
    return _normalize_sponsor_schedule(raw)


DEFAULT_USAGE_STATS_ENDPOINT = 'https://usage.1189.dpdns.org/v1/report'
DEFAULT_USAGE_STATS_ENDPOINTS = [
    DEFAULT_USAGE_STATS_ENDPOINT,
    'https://usage.zhaozg.dpdns.org/v1/report',
]
MAX_USAGE_STATS_ENDPOINTS = 8


def _normalize_usage_stats_endpoint(value):
    """校验单个上报地址；非法时返回空字符串。"""
    if not isinstance(value, str):
        return ''
    endpoint = value.strip()
    if (not endpoint or len(endpoint) > 500
            or not (endpoint.startswith('http://') or endpoint.startswith('https://'))
            or any(ch.isspace() for ch in endpoint)):
        return ''
    return endpoint


def normalize_usage_stats_config(config: dict) -> dict:
    """归一化 config.yaml 的 usage_stats（snake_case 构建配置）。"""
    raw = (config or {}).get('usage_stats') or {}
    if not isinstance(raw, dict):
        raw = {}

    enabled_raw = raw.get('enabled', False)
    if isinstance(enabled_raw, str):
        enabled = enabled_raw.strip().lower() in ('1', 'true', 'yes', 'on')
    else:
        enabled = bool(enabled_raw)

    endpoints = []

    def add_endpoint(value):
        endpoint_value = _normalize_usage_stats_endpoint(value)
        if (endpoint_value and len(endpoints) < MAX_USAGE_STATS_ENDPOINTS
                and endpoint_value not in endpoints):
            endpoints.append(endpoint_value)

    raw_endpoint = raw.get('endpoint')
    if isinstance(raw_endpoint, (list, tuple)):
        for item in raw_endpoint:
            add_endpoint(item)
        raw_endpoint = raw_endpoint[0] if raw_endpoint else None
    raw_endpoints = raw.get('endpoints')
    if isinstance(raw_endpoints, (list, tuple)):
        for item in raw_endpoints:
            add_endpoint(item)
    elif raw_endpoints is not None:
        add_endpoint(raw_endpoints)

    endpoint = _normalize_usage_stats_endpoint(raw_endpoint)
    if not endpoint and endpoints:
        endpoint = endpoints[0]
    if not endpoint:
        endpoint = DEFAULT_USAGE_STATS_ENDPOINT
    if not endpoints:
        endpoints = list(DEFAULT_USAGE_STATS_ENDPOINTS)
    if endpoint not in endpoints:
        endpoints.insert(0, endpoint)
        endpoints = endpoints[:MAX_USAGE_STATS_ENDPOINTS]

    try:
        interval_days = int(raw.get('interval_days', 1))
    except (TypeError, ValueError):
        interval_days = 1
    interval_days = max(1, min(30, interval_days))

    try:
        timezone_offset = int(raw.get('timezone_offset', 8))
    except (TypeError, ValueError):
        timezone_offset = 8
    timezone_offset = max(-12, min(14, timezone_offset))

    return {
        'enabled': enabled,
        'endpoint': endpoint,
        'endpoints': endpoints,
        'interval_days': interval_days,
        'timezone_offset': timezone_offset,
    }


def usage_stats_remote_config(usage_cfg: dict) -> dict:
    """把归一化配置转成 remote-config.js 使用的 camelCase 结构。"""
    return {
        'enabled': bool(usage_cfg.get('enabled', False)),
        'endpoint': usage_cfg.get('endpoint', DEFAULT_USAGE_STATS_ENDPOINT),
        'endpoints': list(usage_cfg.get('endpoints') or DEFAULT_USAGE_STATS_ENDPOINTS),
        'intervalDays': usage_cfg.get('interval_days', 1),
        'timezoneOffset': usage_cfg.get('timezone_offset', 8),
    }


class BooksGenerator:
    """电子书静态站点生成器"""

    def __init__(self, output_dir: str, config: dict):
        """
        Args:
            output_dir: 输出目录路径
            config: 配置字典（来自 config.yaml）
        """
        self.output_dir = output_dir
        self.config = config
        os.makedirs(output_dir, exist_ok=True)

    # ------------------------------------------------------------------
    # 静态资源
    # ------------------------------------------------------------------

    def copy_static_assets(self):
        """复制静态资源到 output/"""
        static_dir = os.path.join(os.path.dirname(__file__), 'static')
        if not os.path.isdir(static_dir):
            print("⚠ src/static/ 目录不存在，跳过静态资源复制")
            return

        # 复制整个 static 目录下的子目录和文件
        # 注意：image/ 目录由 main.py 的 copy_static_images() 专门处理
        # （src/static/image/ → output/images/，带 sponsor_enabled 控制）
        _SKIP_DIRS = {'image', 'zl-data'}
        for item in os.listdir(static_dir):
            if item in _SKIP_DIRS:
                continue
            src_path = os.path.join(static_dir, item)
            dst_path = os.path.join(self.output_dir, item)

            if os.path.isdir(src_path):
                # 复制目录（js/, css/, icons/, data/, vendor/ 等）
                if os.path.exists(dst_path):
                    shutil.rmtree(dst_path)
                shutil.copytree(src_path, dst_path)
            else:
                # 复制文件（index.html 等）
                shutil.copy2(src_path, dst_path)

        print("✓ 静态资源已复制到 output/")

    def generate_manifest_and_sw(self, app_config: dict = None):
        """生成 PWA manifest.json 和 sw.js（从 templates 目录复制）"""
        template_dir = os.path.join(os.path.dirname(__file__), 'templates')
        if not os.path.isdir(template_dir):
            return

        app_version = (app_config or {}).get('version', 'dev')

        # manifest.json
        manifest_src = os.path.join(template_dir, 'main_manifest.json')
        if os.path.exists(manifest_src):
            shutil.copy2(manifest_src, os.path.join(self.output_dir, 'manifest.json'))
            print("✓ manifest.json 已生成")

        # sw.js - 缓存名固定为 bk-main；每次构建注入唯一 ID 触发 PWA 更新
        sw_src = os.path.join(template_dir, 'main_sw.js')
        if os.path.exists(sw_src):
            sw_dst = os.path.join(self.output_dir, 'sw.js')
            with open(sw_src, 'r', encoding='utf-8') as f:
                sw_content = f.read()

            # 注入 vendor/cmaps + vendor/standard_fonts 文件列表到 SW 预缓存
            # 确保首次离线打开中文 PDF 时 CJK 字体映射和标准字体可用。
            # 另加入 vendor/fonts 下的 woff2（KaTeX 数学字体）：
            # katex.min.css 引用了 60 个字体文件（woff2/woff/ttf 各一份），
            # 旧逻辑只硬编码 12 个，含 \mathcal 等字形的公式离线会缺字。
            # 浏览器只会用 woff2（@font-face 首选），故只预缓存 woff2，不浪费流量。
            static_dir = os.path.join(os.path.dirname(__file__), 'static')
            vendor_urls = []
            for sub in ('cmaps', 'standard_fonts'):
                sub_dir = os.path.join(static_dir, 'vendor', sub)
                if not os.path.isdir(sub_dir):
                    continue
                for fname in sorted(os.listdir(sub_dir)):
                    fpath = os.path.join(sub_dir, fname)
                    if os.path.isfile(fpath):
                        vendor_urls.append(f"'./vendor/{sub}/{fname}'")
            katex_dir = os.path.join(static_dir, 'vendor', 'fonts')
            if os.path.isdir(katex_dir):
                for fname in sorted(os.listdir(katex_dir)):
                    if fname.lower().endswith('.woff2'):
                        vendor_urls.append(f"'./vendor/fonts/{fname}'")
            vendor_list_str = ',\n  '.join(vendor_urls)
            sw_content = sw_content.replace(
                '/* __VENDOR_PRECACHE_URLS__ */', vendor_list_str
            )

            # 注入「旧模型迁移清单」：这是老用户一次性迁移时 SW 要写的完整资源清单。
            # v5 起日常安装由页面进度条完成，APP_CORE_URLS 只在
            # 「存在活跃 worker 且还没有完成标记的安装包」时使用一次。
            # 必须包含 ./data/（经文数据），否则迁移出的安装包不完整，
            # 新页面会判定缓存缺失并重新走一遍进度条安装。
            html_src = os.path.join(static_dir, 'index.html')
            with open(html_src, 'r', encoding='utf-8') as f:
                html_text = f.read()
            core_m = re.search(
                r'window\.__bkCoreUrls\s*=\s*\[(.*?)\]', html_text, re.DOTALL
            )
            if not core_m:
                raise ValueError(f"未找到 __bkCoreUrls: {html_src}")
            core_urls = re.findall(r"'(\./[^']+)'", core_m.group(1))
            core_urls.extend(re.findall(
                r"window\.__bkCoreUrls\.push\('(\./[^']+)'\)", html_text
            ))
            sw_core_urls = list(dict.fromkeys(core_urls))
            app_urls_str = ',\n  '.join(
                f"'{url}'" for url in sw_core_urls
            )
            sw_content = sw_content.replace(
                '/* __APP_CORE_URLS__ */', app_urls_str
            )

            # vendor 清单同时注入页面：v5 起 SW 不再预缓存，cmaps / standard_fonts /
            # KaTeX 字体必须随「进度条安装包」一起下载，否则首次离线打开中文 PDF 缺字。
            index_dst = os.path.join(self.output_dir, 'index.html')
            vendor_placeholder = '/* BK_VENDOR_URLS_INJECT */'
            if vendor_urls and os.path.exists(index_dst):
                with open(index_dst, 'r', encoding='utf-8') as f:
                    out_html = f.read()
                if vendor_placeholder in out_html:
                    out_html = out_html.replace(
                        vendor_placeholder,
                        'window.__BKVendorUrls = [' + ', '.join(vendor_urls) + '];'
                    )
                    with open(index_dst, 'w', encoding='utf-8') as f:
                        f.write(out_html)
                    print(f"✓ vendor 清单 {len(vendor_urls)} 项已注入 index.html（随安装包下载）")
                else:
                    print("⚠ index.html 中未找到 BK_VENDOR_URLS_INJECT 占位符，vendor 资源将缺失离线缓存")

            # 注入 App 版本号及构建 ID；构建 ID 驱动 SW 字节变化检测
            sw_content = sw_content.replace('{{APP_VERSION}}', app_version)

            # 即使未升级应用版本，每次部署构建也应触发 SW 更新，刷新缓存的静态资源
            build_id = datetime.now().strftime('%Y%m%d%H%M%S%f')
            sw_content = sw_content.replace('{{BUILD_ID}}', build_id)

            with open(sw_dst, 'w', encoding='utf-8') as f:
                f.write(sw_content)
            print(f"✓ sw.js 已生成 (vendor 预缓存: {len(vendor_urls)} 个文件)")

        # 校验旧模型迁移清单：v5 起 SW 不再预缓存，APP_CORE_URLS 只用于一次性迁移，
        # 但必须与 __bkCoreUrls 一致（漏项会导致迁移出的安装包不完整）。
        sw_check = os.path.join(self.output_dir, 'sw.js')
        html_check = os.path.join(self.output_dir, 'index.html')
        if os.path.exists(sw_check) and os.path.exists(html_check):
            try:
                with open(sw_check, 'r', encoding='utf-8') as f:
                    sw_text = f.read()
                with open(html_check, 'r', encoding='utf-8') as f:
                    html_text = f.read()
                app_m = re.search(r'APP_CORE_URLS\s*=\s*\[(.*?)\];', sw_text, re.DOTALL)
                core_m = re.search(r'window\.__bkCoreUrls\s*=\s*\[(.*?)\]', html_text, re.DOTALL)
                if app_m and core_m:
                    app_urls = set(re.findall(r"'(\./[^']+)'", app_m.group(1)))
                    core_urls = set(re.findall(r"'(\./[^']+)'", core_m.group(1)))
                    missing = sorted(core_urls - app_urls)
                    if missing:
                        print(f"⚠ 迁移清单缺少 {len(missing)} 项核心资源: {missing[:5]}")
                    print(f"✓ 迁移清单校验: APP_CORE_URLS {len(app_urls)} 项, __bkCoreUrls {len(core_urls)} 项")
            except Exception as e:
                print(f"⚠ 迁移清单校验失败: {e}")

        # 校验 index.html 的静态引用是否全部进了 __bkCoreUrls。
        # 历史问题：css-mark-panel.css / lazy-renderer.js / mark-panel/* 只被浏览器
        # 运行时缓存，安装桶里没有，离线首屏可能缺样式或脚本。
        # 这是硬性约束：新增 <script>/<link> 时必须同步登记，否则构建失败。
        try:
            index_src = os.path.join(static_dir, 'index.html')
            with open(index_src, 'r', encoding='utf-8') as f:
                index_text = f.read()
            core_m2 = re.search(r'window\.__bkCoreUrls\s*=\s*\[(.*?)\]', index_text, re.DOTALL)
            core_set = set(re.findall(r"'(\./[^']+)'", core_m2.group(1))) if core_m2 else set()
            core_set.update(re.findall(
                r"window\.__bkCoreUrls\.push\('(\./[^']+)'\)", index_text
            ))
            core_paths = {
                u[2:].split('?')[0].split('#')[0] for u in core_set
            }
            refs = re.findall(r'(?:src|href)\s*=\s*["\']([^"\']+)["\']', index_text)
            missing_refs = []
            for ref in refs:
                if re.match(r'^(?:[a-z][a-z0-9+.-]*:)?//', ref, re.I):
                    continue
                if ref.startswith(('data:', 'blob:', '#', 'mailto:', 'javascript:', 'tel:')):
                    continue
                rel = ref[2:] if ref.startswith('./') else ref
                rel = rel.split('?')[0].split('#')[0]
                if rel and rel not in core_paths:
                    missing_refs.append(ref)
            if missing_refs:
                raise ValueError(
                    'index.html 引用了未登记到 __bkCoreUrls 的资源: '
                    + ', '.join(sorted(set(missing_refs))[:10])
                )
            print(f"✓ 安装清单校验: index.html {len(refs)} 项引用全部在 __bkCoreUrls 内")
        except ValueError:
            raise
        except Exception as e:
            print(f"⚠ 安装清单校验失败: {e}")

        # _redirects（Cloudflare Pages）
        redirects_src = os.path.join(template_dir, '_redirects')
        if os.path.exists(redirects_src):
            shutil.copy2(redirects_src, os.path.join(self.output_dir, '_redirects'))
            print("✓ _redirects 已复制")

        # _headers
        headers_src = os.path.join(template_dir, '_headers')
        if os.path.exists(headers_src):
            shutil.copy2(headers_src, os.path.join(self.output_dir, '_headers'))

        # Pages Functions（服务端伪装拦截）
        # 将项目根 functions/ 目录复制到 output/functions/，部署到 CF Pages 后自动生效
        # 先按 sponsor_schedule 生成/清理定时中间件，保证复制到的是最新文件
        self.generate_sponsor_middleware()
        project_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        functions_src = os.path.join(project_root, 'functions')
        functions_dst = os.path.join(self.output_dir, 'functions')
        if os.path.isdir(functions_src):
            # 清理旧副本（防止残留文件）
            if os.path.isdir(functions_dst):
                shutil.rmtree(functions_dst)
            shutil.copytree(functions_src, functions_dst)
            print("✓ functions/ 已复制（服务端伪装拦截）")

    def generate_speedtest_bin(self):
        """生成测速文件（供 download 竞速测带宽）

        部署到 CF 后，race-fastest.js 的 download 竞速直接下载此文件，
        而非对目标 APK 发 Range 请求，避免目标文件不支持 Range 的问题。
        文件大小和名称由 config.yaml 的 speedtest 配置控制。
        """
        import struct
        st_cfg = self.config.get('speedtest', {})
        size_kb = st_cfg.get('size_kb', 100)
        filename = st_cfg.get('filename', 'speedtest.bin')
        size = size_kb * 1024
        bin_path = os.path.join(self.output_dir, filename)
        # 生成确定性内容：用重复 pattern 填充，确保每次构建结果一致
        pattern = struct.pack('>I', 0x53504545)  # "SPEE" magic
        data = (pattern * (size // len(pattern) + 1))[:size]
        with open(bin_path, 'wb') as f:
            f.write(data)
        print(f"✓ {filename} 已生成 ({size_kb}KB)")

    def generate_version_json(self, app_config: dict):
        """生成 version.json（从 app_config.json 读取版本信息）"""
        version_data = {
            'version': app_config.get('version', '1.0.0'),
            'build_time': datetime.now().strftime('%Y-%m-%d %H:%M:%S'),
            'app_name': app_config.get('name', '书报'),
        }

        # 合并其他版本相关字段
        for key in ('min_android_version', 'update_url', 'changelog'):
            if key in app_config:
                version_data[key] = app_config[key]

        # 顾念微工运行时配置：检查更新下发的 version.json 可直接覆盖构建时的配置
        sponsor_cfg = self.get_sponsor_config()
        version_data['sponsor_enabled'] = sponsor_cfg['enabled']
        version_data['sponsor_schedule'] = sponsor_cfg['schedule']
        version_data['usage_stats'] = normalize_usage_stats_config(self.config or {})

        json_path = os.path.join(self.output_dir, 'version.json')
        with open(json_path, 'w', encoding='utf-8') as f:
            json.dump(version_data, f, ensure_ascii=False, indent=2)

        print(f"✓ version.json 已生成 (v{version_data['version']})")

    # ------------------------------------------------------------------
    # 顾念微工配置
    # ------------------------------------------------------------------

    def get_sponsor_config(self) -> dict:
        """归一化顾念微工配置（结构与 cx/bible 保持一致）"""
        cfg = self.config or {}
        images = cfg.get('sponsor_images') or {}
        if not isinstance(images, dict):
            images = {}
        links = cfg.get('sponsor_links') or []
        if not isinstance(links, list):
            links = []
        clean_links = []
        for item in links:
            if not isinstance(item, dict):
                continue
            url = str(item.get('url') or '').strip()
            if not url:
                continue
            clean_links.append({'text': str(item.get('text') or item.get('label') or ''),
                                'url': url})
        try:
            show_minutes = int(cfg.get('sponsor_show_minutes', 30))
        except (TypeError, ValueError):
            show_minutes = 30
        return {
            'enabled': bool(cfg.get('sponsor_enabled', True)),
            'show_minutes': max(0, show_minutes),
            'images': {
                'wx': str(images.get('wx') or 'images/zanzhu-wx.png'),
                'zfb': str(images.get('zfb') or 'images/zanzhu-zfb.jpg'),
            },
            'links': clean_links,
            'schedule': normalize_sponsor_schedule(cfg),
        }

    def generate_sponsor_middleware(self):
        """生成 functions/_middleware.js（仅拦截顾念微工二维码图片）。

        必须在复制 functions/ 到 output/ 之前调用。
        关闭 sponsor_enabled 或定时未开启时删除该文件，恢复为不拦截。
        """
        project_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        sponsor_cfg = self.get_sponsor_config()
        return sync_middleware(
            sponsor_cfg['schedule'],
            [os.path.join(project_root, 'functions', '_middleware.js')],
            image_prefix='/images/',
            image_names=sponsor_images_from_config(self.config or {}),
            sponsor_enabled=sponsor_cfg['enabled'],
        )

    def generate_css(self):
        """从独立 CSS 文件生成 style.css"""
        css_src = os.path.join(os.path.dirname(__file__), 'static', 'css', 'style.css')
        css_dir = os.path.join(self.output_dir, 'css')
        os.makedirs(css_dir, exist_ok=True)
        css_path = os.path.join(css_dir, 'style.css')
        with open(css_src, 'r', encoding='utf-8') as f:
            css_content = f.read()
        with open(css_path, 'w', encoding='utf-8') as f:
            f.write(css_content)
        print(f"  style.css ({len(css_content)} bytes)")

    # ------------------------------------------------------------------
    # 完整生成流程
    # ------------------------------------------------------------------

    def generate_all(self, app_config: dict = None):
        """完整生成流程：静态资源 → PWA → version"""

        # 1. 静态资源（先复制，避免后续生成的文件被覆盖）
        self.copy_static_assets()

        # 2. CSS（split 后由 copy_static_assets 递归复制，无需独立步骤）

        # 3. PWA manifest 和 Service Worker（注入版本号）
        self.generate_manifest_and_sw(app_config)

        # 5. version.json
        if app_config:
            self.generate_version_json(app_config)

        # 6. 复制 app_config.json 到 output/（供前端 loadConfig 回退路径使用）
        app_config_src = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'app_config.json')
        if os.path.exists(app_config_src):
            shutil.copy2(app_config_src, os.path.join(self.output_dir, 'app_config.json'))
            print("✓ app_config.json 已复制到 output/")
        else:
            print("⚠ app_config.json 未找到，跳过复制")

        # 7. .nojekyll（GitHub Pages 兼容）
        nojekyll_path = os.path.join(self.output_dir, '.nojekyll')
        with open(nojekyll_path, 'w') as f:
            f.write('')

        # 8. 生成测速文件 speedtest.bin（300KB 随机数据，供 download 竞速使用）
        self.generate_speedtest_bin()
