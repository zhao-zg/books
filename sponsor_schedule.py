# -*- coding: utf-8 -*-
"""顾念微工（赞助）后端通用逻辑 —— cx / bible / books 三端共用同一份源码

本文件在三个仓库中逐字节一致，项目差异只通过参数传入：
    图片路径前缀（image_prefix）、文件名前缀规则（name_prefix）、输出路径、赞助图文件名列表。

包含：
    1. normalize_sponsor_schedule()：把 config.yaml 的 sponsor_schedule 规整成前端 / 中间件共用的字典
    2. build_middleware_js()：生成 Cloudflare Pages Functions 的 _middleware.js 文本
    3. sync_middleware()：按配置写入 / 删除中间件文件，并输出统一日志

注意：时间窗只拦截「顾念微工」二维码图片，站点其余请求（含 version.json 等检查更新接口）一律放行。
APK 内的二维码是本地资源，服务端中间件管不到，由前端读取 version.json 下发的 sponsor_schedule 自行判断。
"""
import json
import os


DEFAULT_START = 8
DEFAULT_END = 24
DEFAULT_TZ = 8


def _int(value, default):
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def normalize_sponsor_schedule(schedule):
    """把 config.yaml 的 sponsor_schedule 规整成前端 / 中间件共用的字典。

    enabled=False 时前端视为「不限制」；缺省时间为 08:00-24:00（北京时间）。
    allow_days 留空表示每天；daily_schedule 按星期覆盖统一时间；start > end 表示跨零点窗口。
    """
    raw = schedule if isinstance(schedule, dict) else {}

    start = _int(raw.get('allow_start', DEFAULT_START), DEFAULT_START)
    end = _int(raw.get('allow_end', DEFAULT_END), DEFAULT_END)
    tz_offset = _int(raw.get('timezone_offset', DEFAULT_TZ), DEFAULT_TZ)

    days = []
    raw_days = raw.get('allow_days')
    if isinstance(raw_days, (list, tuple)):
        for d in raw_days:
            d = _int(d, -1)
            if 0 <= d <= 6 and d not in days:
                days.append(d)

    daily = {}
    raw_daily = raw.get('daily_schedule')
    if isinstance(raw_daily, dict):
        for k, v in raw_daily.items():
            d = _int(k, -1)
            if not (0 <= d <= 6) or not isinstance(v, dict):
                continue
            daily[str(d)] = {
                'start': _int(v.get('start', start), start),
                'end': _int(v.get('end', end), end),
            }

    return {
        'enabled': bool(raw.get('enabled', False)),
        'timezone_offset': tz_offset,
        'allow_start': start,
        'allow_end': end,
        'allow_days': days,
        'daily_schedule': daily,
    }


def sponsor_images_from_config(config):
    """从 config 的 sponsor_images 取二维码文件名（小写 basename，去重排序）。"""
    names = set()
    for v in (config.get('sponsor_images') or {}).values():
        name = (v or '').strip().replace('\\', '/').split('/')[-1].lower()
        if name:
            names.add(name)
    return sorted(names)


def build_middleware_js(schedule, image_prefix='/images/', image_names=(), name_prefix=''):
    """生成 _middleware.js 文本；三个项目调用同一函数，只有前缀/文件名参数不同。"""
    daily_js = json.dumps(
        {int(k): [v['start'], v['end']]
         for k, v in sorted(schedule['daily_schedule'].items(), key=lambda kv: int(kv[0]))},
        ensure_ascii=False,
        separators=(',', ':'),
    )
    days_js = json.dumps(schedule['allow_days'])
    images_js = json.dumps(sorted(set(n.lower() for n in (image_names or ()))), ensure_ascii=False)

    return (
        '// Cloudflare Pages Functions - 顾念微工定时开放\n'
        '// 由构建脚本根据 config.yaml sponsor_schedule 配置自动生成，请勿手动编辑\n'
        '// 仅拦截赞助二维码图片；站点其余请求（含 version.json 等检查更新接口）一律放行。\n'
        f"const TZ_OFFSET = {schedule['timezone_offset']};\n"
        f"const ALLOW_START = {schedule['allow_start']};\n"
        f"const ALLOW_END = {schedule['allow_end']};\n"
        f"const ALLOW_DAYS = {days_js};\n"
        f"const DAILY_SCHEDULE = {daily_js};\n"
        f"const IMAGE_PREFIX = {json.dumps(image_prefix)};\n"
        f"const NAME_PREFIX = {json.dumps(name_prefix or '')};\n"
        f"const SPONSOR_IMAGES = {images_js};\n"
        '\n'
        'function isSponsorImage(path) {\n'
        '  if (!path.startsWith(IMAGE_PREFIX)) return false;\n'
        '  let name = path.slice(IMAGE_PREFIX.length);\n'
        '  try { name = decodeURIComponent(name); } catch (e) { /* 非法编码按原样比对 */ }\n'
        '  name = name.toLowerCase();\n'
        '  if (!name || name.includes("/")) return false;\n'
        '  if (NAME_PREFIX && name.startsWith(NAME_PREFIX)) return true;\n'
        '  return SPONSOR_IMAGES.includes(name);\n'
        '}\n'
        '\n'
        'function inSponsorWindow(now) {\n'
        '  // 换算到配置时区（默认北京时间 UTC+8），再用 UTC getter 取当地星期/小时\n'
        '  const local = new Date(now.getTime() + TZ_OFFSET * 3600000);\n'
        '  const day = local.getUTCDay();\n'
        '  const hour = local.getUTCHours();\n'
        '  if (ALLOW_DAYS.length && !ALLOW_DAYS.includes(day)) return false;\n'
        '  const entry = DAILY_SCHEDULE[day];\n'
        '  const start = entry ? entry[0] : ALLOW_START;\n'
        '  const end = entry ? entry[1] : ALLOW_END;\n'
        '  if (start === end) return false;  // 空窗口\n'
        '  if (start < end) return hour >= start && hour < end;\n'
        '  return hour >= start || hour < end;  // 跨零点窗口，如 22:00-02:00\n'
        '}\n'
        '\n'
        'export async function onRequest(context) {\n'
        '  const path = new URL(context.request.url).pathname;\n'
        '  if (!isSponsorImage(path)) return context.next();\n'
        '  if (inSponsorWindow(new Date())) return context.next();\n'
        '  // 时间窗外：二维码不可取（前端此时也不会显示顾念微工入口）\n'
        '  return new Response(null, {\n'
        '    status: 404,\n'
        '    headers: { "Cache-Control": "no-store", "X-Sponsor-Window": "closed" },\n'
        '  });\n'
        '}\n'
    )


def describe_window(schedule):
    """人读的开放时间摘要（构建日志用）。"""
    tz = schedule['timezone_offset']
    tz_text = 'UTC+%d' % tz if tz >= 0 else 'UTC%d' % tz
    start, end = schedule['allow_start'], schedule['allow_end']
    if start == end:
        window_text = '全天关闭'
    elif start < end:
        window_text = '%02d:00-%02d:00' % (start, end)
    else:
        window_text = '%02d:00-次日%02d:00' % (start, end)
    names = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']
    days = schedule['allow_days']
    days_text = '每天' if len(days) == 7 or not days else '、'.join(names[d] for d in days)
    daily = schedule['daily_schedule']
    if daily:
        parts = []
        for d in sorted(daily, key=int):
            item = daily[d]
            parts.append('%s %02d:00-%02d:00' % (names[int(d)], item['start'], item['end']))
        daily_text = '；按天配置: ' + '，'.join(parts)
    else:
        daily_text = ''
    return '%s（%s，开放日: %s）%s' % (window_text, tz_text, days_text, daily_text)


def sync_middleware(schedule, paths, image_prefix='/images/', image_names=(), name_prefix='',
                    sponsor_enabled=True):
    """按配置写入 / 删除 _middleware.js，返回写入的文件路径列表（删除时为空列表）。

    schedule['enabled'] 为 False 或赞助整体关闭时删除已有文件，避免残留。
    """
    targets = [p for p in (paths or []) if p]

    if not sponsor_enabled:
        removed = False
        for path in targets:
            if os.path.exists(path):
                os.remove(path)
                removed = True
        if removed:
            print('✓ 顾念微工已关闭，定时中间件已移除')
        return []

    if not schedule['enabled']:
        removed = False
        for path in targets:
            if os.path.exists(path):
                os.remove(path)
                removed = True
        if removed:
            print('✓ 顾念微工定时未开启，定时中间件已移除（全天开放）')
        return []

    middleware_js = build_middleware_js(
        schedule,
        image_prefix=image_prefix,
        image_names=image_names,
        name_prefix=name_prefix,
    )
    for path in targets:
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(path, 'w', encoding='utf-8', newline='\n') as f:
            f.write(middleware_js)

    print('✓ 顾念微工定时中间件已生成：仅二维码图片受时间窗限制 %s' % describe_window(schedule))
    return targets
