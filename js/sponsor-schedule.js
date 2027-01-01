/**
 * 顾念微工定时开放 —— 前端时间窗判断
 *
 * 规则与 Cloudflare Pages Functions 的 _middleware.js 完全一致（同一份配置来源）：
 *   - schedule.enabled !== true  → 不限制，恒为开放
 *   - timezone_offset            → 配置时区偏移（默认 8，北京时间）；用 UTC getter 取当地星期/小时
 *   - allow_days                 → 允许的星期（0=周日），空/缺省表示每天
 *   - allow_start / allow_end    → 每日开放小时区间 [start, end)；start > end 视为跨零点窗口
 *   - daily_schedule             → 按天覆盖，如 {0: {start: 1, end: 23}}（优先级最高）
 *
 * 配置来源优先级：version.json（检查更新下发，覆盖本地）> remote-config.js（构建时写入）。
 * 该文件无 DOM 依赖，可被 node 测试直接 require。
 */
(function (root) {
    'use strict';

    function toNum(v, d) {
        var n = Number(v);
        return isFinite(n) ? n : d;
    }

    /**
     * 判断指定时刻是否处于顾念微工开放时间窗内。
     * @param {Object|null} schedule  sponsor_schedule 配置
     * @param {number}      [nowMs]   时间戳（毫秒），缺省为当前时间
     * @returns {boolean} true=开放，false=关闭
     */
    function sponsorWindowOpen(schedule, nowMs) {
        if (!schedule || typeof schedule !== 'object' || schedule.enabled !== true) return true;

        var tzOffset = toNum(schedule.timezone_offset, 8);
        var now = new Date(toNum(nowMs, Date.now()) + tzOffset * 3600000);
        var day = now.getUTCDay();
        var hour = now.getUTCHours();

        var days = schedule.allow_days;
        if (Array.isArray(days) && days.length) {
            var dayOk = false;
            for (var i = 0; i < days.length; i++) {
                if (toNum(days[i], -1) === day) { dayOk = true; break; }
            }
            if (!dayOk) return false;
        }

        var start = toNum(schedule.allow_start, 0);
        var end = toNum(schedule.allow_end, 24);

        var daily = schedule.daily_schedule;
        if (daily && typeof daily === 'object') {
            var entry = daily[day];
            if (entry && typeof entry === 'object') {
                start = toNum(entry.start, start);
                end = toNum(entry.end, end);
            }
        }

        if (start === end) return false;                       // 空窗口
        if (start < end) return hour >= start && hour < end;   // 常规窗口
        return hour >= start || hour < end;                    // 跨零点窗口，如 22:00-02:00
    }

    /** 从 CX_SERVERS 中取 sponsorSchedule（兼容 sponsor_schedule 写法） */
    function sponsorScheduleOf(cfg) {
        if (!cfg || typeof cfg !== 'object') return null;
        return cfg.sponsorSchedule || cfg.sponsor_schedule || null;
    }

    root.CX = root.CX || {};
    root.CX.sponsorWindowOpen = sponsorWindowOpen;
    root.CX.sponsorScheduleOf = sponsorScheduleOf;
})(typeof window !== 'undefined' ? window : this);
