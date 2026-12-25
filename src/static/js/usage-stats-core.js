/**
 * Anonymous usage statistics client for bible / cx / books.
 *
 * This file must stay byte-identical in all three apps. App-specific behavior is
 * supplied through start() options (app, servers, version, root); there is no
 * build step or external dependency.
 *
 * - native Android uses @capacitor/device Device.getId() (ANDROID_ID), which
 *   survives clearing app data and usually survives reinstall with the same
 *   signing key;
 * - web/PWA falls back to a locally generated anonymous UUID;
 * - active foreground time plus native TTS background playback is buffered per
 *   local day as totals and per-session records, then sent for previous days
 *   only; background time with no TTS playback is never counted.
 * - network work is asynchronous: start() initializes immediately and never
 *   waits for config or report requests; failures are silent and retried later;
 * - report requests try endpoint first, then endpoints[] in order until one
 *   returns a 2xx response.
 * - client probes public IPv4 echo services (best effort, silent on failure)
 *   and sends client_ipv4 as an untrusted geo hint; it never blocks reporting.
 */
(function(root) {
  'use strict';

  var V1 = 1;
  var REMOTE_CACHE_KEY = 'usage_v1_remote_cache';
  var MAX_USAGE_DAYS = 60;
  var MAX_PAYLOAD_BYTES = 131072;
  var PAYLOAD_BUDGET_BYTES = 120000;
  var RETRY_MS = 30 * 60 * 1000;
  var HEARTBEAT_MS = 60 * 1000;
  var REMOTE_TIMEOUT_MS = 4000;
  var REPORT_TIMEOUT_MS = 15000;
  var HOT_MIN_GAP_MS = 60 * 1000;
  var HOT_DEBOUNCE_MS = 3000;
  var DEFAULT_ENDPOINT = 'https://usage.1189.dpdns.org/v1/report';
  var DEFAULT_ENDPOINTS = [
    DEFAULT_ENDPOINT,
    'https://usage.zhaozg.dpdns.org/v1/report'
  ];
  var MAX_ENDPOINTS = 8;
  var MAX_SESSIONS_PER_DAY = 1000;
  // Public IPv4 echo services used to learn the client's own IPv4 address.
  // Best effort: failures and timeouts are silent and never block reporting.
  var IPV4_ENDPOINTS = [
    'https://myip.ipip.net/json',
    'https://ipv4.icanhazip.com',
    'https://api-ipv4.ip.sb/ip'
  ];
  var IPV4_TIMEOUT_MS = 3500;
  var DEFAULTS = {
    enabled: false,
    endpoint: DEFAULT_ENDPOINT,
    endpoints: DEFAULT_ENDPOINTS.slice(),
    intervalDays: 1,
    timezoneOffset: 8
  };
  var ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
  var DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

  function noop() {}

  function hasOwn(object, key) {
    return Object.prototype.hasOwnProperty.call(object, key);
  }

  function assign(target) {
    target = target || {};
    for (var i = 1; i < arguments.length; i++) {
      var source = arguments[i];
      if (!source || typeof source !== 'object') continue;
      for (var key in source) {
        if (hasOwn(source, key) && source[key] !== undefined) target[key] = source[key];
      }
    }
    return target;
  }

  function pad2(value) {
    return String(value).padStart(2, '0');
  }

  function sanitizeText(value, maxLength) {
    if (typeof value !== 'string') return '';
    return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLength);
  }

  function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  var IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

  /** Return a normalized public IPv4 string, or '' for anything else. */
  function validPublicIpv4(value) {
    if (typeof value !== 'string') return '';
    var text = value.trim();
    if (!IPV4_RE.test(text)) return '';
    var parts = text.split('.');
    var a = Number(parts[0]);
    var b = Number(parts[1]);
    var c = Number(parts[2]);
    if (a === 0 || a === 10 || a === 127 || a >= 224) return '';
    if (a === 100 && b >= 64 && b <= 127) return '';
    if (a === 169 && b === 254) return '';
    if (a === 172 && b >= 16 && b <= 31) return '';
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return '';
    if (a === 192 && b === 88 && c === 99) return '';
    if (a === 192 && b === 168) return '';
    if (a === 198 && (b === 18 || b === 19)) return '';
    if (a === 198 && b === 51 && c === 100) return '';
    if (a === 203 && b === 0 && c === 113) return '';
    return text;
  }

  /** Extract a public IPv4 from plain-text echo or JSON ({ip} / {data:{ip}}). */
  function parseIpv4Text(text) {
    var raw = typeof text === 'string' ? text.trim() : '';
    if (!raw) return '';
    if (raw.charAt(0) === '{') {
      try {
        var parsed = JSON.parse(raw);
        if (!isObject(parsed)) return '';
        if (isObject(parsed.data) && typeof parsed.data.ip === 'string') raw = parsed.data.ip;
        else if (typeof parsed.ip === 'string') raw = parsed.ip;
        else return '';
      } catch (e) {
        return '';
      }
    }
    return validPublicIpv4(raw);
  }

  function isValidDay(day) {
    if (typeof day !== 'string' || !DAY_RE.test(day)) return false;
    var parts = day.split('-').map(Number);
    var dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
    return dt.getUTCFullYear() === parts[0]
      && dt.getUTCMonth() === parts[1] - 1
      && dt.getUTCDate() === parts[2];
  }

  function dayKey(ts, offsetHours) {
    var offset = Number.isFinite(Number(offsetHours)) ? Number(offsetHours) : 8;
    var date = new Date(Number(ts) + offset * 3600000);
    return date.getUTCFullYear() + '-' + pad2(date.getUTCMonth() + 1) + '-' + pad2(date.getUTCDate());
  }

  function dayStartTs(day, offsetHours) {
    if (!isValidDay(day)) return NaN;
    var parts = day.split('-').map(Number);
    var offset = Number.isFinite(Number(offsetHours)) ? Number(offsetHours) : 8;
    return Date.UTC(parts[0], parts[1] - 1, parts[2]) - offset * 3600000;
  }

  function addDays(day, delta) {
    var parts = day.split('-').map(Number);
    var dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + Number(delta)));
    return dt.getUTCFullYear() + '-' + pad2(dt.getUTCMonth() + 1) + '-' + pad2(dt.getUTCDate());
  }

  function diffDays(fromDay, toDay) {
    if (!isValidDay(fromDay) || !isValidDay(toDay)) return NaN;
    var a = fromDay.split('-').map(Number);
    var b = toDay.split('-').map(Number);
    return Math.floor((Date.UTC(b[0], b[1] - 1, b[2]) - Date.UTC(a[0], a[1] - 1, a[2])) / 86400000);
  }

  function byteLength(text) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length;
    try {
      return encodeURIComponent(text).replace(/%[0-9A-F]{2}/g, 'x').length;
    } catch (e) {
      return text.length * 3;
    }
  }

  function firstDefined(object, keys) {
    for (var i = 0; i < keys.length; i++) {
      if (object[keys[i]] !== undefined && object[keys[i]] !== null) return object[keys[i]];
    }
    return undefined;
  }

  function validEndpoint(value) {
    if (typeof value !== 'string') return '';
    var endpoint = value.trim();
    if (endpoint.length === 0 || endpoint.length > 500) return '';
    if (!/^https?:\/\/\S+$/i.test(endpoint)) return '';
    return endpoint;
  }

  /** Normalize a partial usage-config object (snake_case or camelCase). */
  function normalizeConfig(raw) {
    if (!isObject(raw)) return null;
    var patch = {};
    if (raw.enabled !== undefined) {
      if (typeof raw.enabled === 'boolean') patch.enabled = raw.enabled;
      else if (raw.enabled === 'true' || raw.enabled === '1') patch.enabled = true;
      else if (raw.enabled === 'false' || raw.enabled === '0') patch.enabled = false;
    }
    var rawEndpoint = firstDefined(raw, ['endpoint', 'url']);
    var rawEndpoints = raw.endpoints;
    var endpointList = [];
    function addEndpoint(value) {
      var cleaned = validEndpoint(value);
      if (cleaned && endpointList.length < MAX_ENDPOINTS && endpointList.indexOf(cleaned) === -1) {
        endpointList.push(cleaned);
      }
    }
    if (Array.isArray(rawEndpoint)) {
      rawEndpoint.forEach(addEndpoint);
      rawEndpoint = rawEndpoint.length ? rawEndpoint[0] : '';
    }
    if (Array.isArray(rawEndpoints)) {
      rawEndpoints.forEach(addEndpoint);
    } else if (rawEndpoints !== undefined) {
      addEndpoint(rawEndpoints);
    }
    var endpoint = validEndpoint(rawEndpoint);
    if (!endpoint && endpointList.length) endpoint = endpointList[0];
    if (endpoint) {
      patch.endpoint = endpoint;
      if (endpointList.length) patch.endpoints = endpointList;
    } else if (endpointList.length) {
      patch.endpoint = endpointList[0];
      patch.endpoints = endpointList;
    }
    var interval = firstDefined(raw, ['interval_days', 'intervalDays']);
    if (interval !== undefined) {
      var days = Number(interval);
      if (Number.isInteger(days) && days >= 1 && days <= 30) patch.intervalDays = days;
    }
    var tz = firstDefined(raw, ['timezone_offset', 'timezoneOffset']);
    if (tz !== undefined) {
      var offset = Number(tz);
      if (Number.isInteger(offset) && offset >= -12 && offset <= 14) patch.timezoneOffset = offset;
    }
    return Object.keys(patch).length ? patch : null;
  }

  function mergeConfig(base, patch) {
    var out = assign({}, base || {});
    if (patch && typeof patch === 'object') {
      for (var key in patch) {
        if (hasOwn(patch, key) && patch[key] !== undefined) out[key] = patch[key];
      }
    }
    return out;
  }

  function isUsagePatchTarget(object) {
    return isObject(object) && (
      'usage_stats' in object || 'usageStats' in object
      || 'enabled' in object || 'endpoint' in object || 'endpoints' in object || 'url' in object
      || 'interval_days' in object || 'intervalDays' in object
      || 'timezone_offset' in object || 'timezoneOffset' in object
    );
  }

  function usageConfigFromData(data) {
    if (!isUsagePatchTarget(data)) return null;
    if (data.usage_stats !== undefined) return normalizeConfig(data.usage_stats);
    if (data.usageStats !== undefined) return normalizeConfig(data.usageStats);
    return normalizeConfig(data);
  }

  function validIdentity(id, source) {
    return typeof id === 'string' && ID_RE.test(id) && (source === 'android_id' || source === 'uuid');
  }

  function makeUuid(cryptoObject) {
    if (cryptoObject && typeof cryptoObject.randomUUID === 'function') {
      try {
        var direct = cryptoObject.randomUUID();
        if (validIdentity(direct, 'uuid')) return direct;
      } catch (e) { /* fall through */ }
    }
    var bytes = new Uint8Array(16);
    var filled = false;
    if (cryptoObject && typeof cryptoObject.getRandomValues === 'function') {
      try {
        cryptoObject.getRandomValues(bytes);
        filled = true;
      } catch (e) { filled = false; }
    }
    if (!filled) {
      for (var i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    var hex = '';
    for (var j = 0; j < bytes.length; j++) hex += pad2(bytes[j].toString(16));
    return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16)
      + '-' + hex.slice(16, 20) + '-' + hex.slice(20, 32);
  }

  function makeMemoryStorage() {
    var map = {};
    return {
      getItem: function(key) { return hasOwn(map, key) ? map[key] : null; },
      setItem: function(key, value) { map[key] = String(value); },
      removeItem: function(key) { delete map[key]; }
    };
  }

  function pickStorage(win) {
    try {
      var storage = win && win.localStorage;
      if (!storage) return null;
      if (typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function') return null;
      var probe = '__usage_probe__';
      storage.setItem(probe, '1');
      storage.removeItem(probe);
      return storage;
    } catch (e) {
      return null;
    }
  }

  function resolveDeps(options, memory) {
    var win = options.window || root;
    var nav = options.navigator || win.navigator || {};
    var doc = options.document || win.document || null;
    var loc = options.location || win.location || {};
    var scr = options.screen || win.screen || {};
    var timerHost = win;
    return {
      win: win,
      doc: doc,
      nav: nav,
      loc: loc,
      screen: scr,
      storage: options.storage || pickStorage(win) || memory,
      fetch: typeof options.fetch === 'function' ? options.fetch
        : (typeof win.fetch === 'function' ? win.fetch.bind(win) : null),
      now: typeof options.now === 'function' ? options.now : function() { return Date.now(); },
      setTimeout: typeof options.setTimeout === 'function' ? options.setTimeout
        : (typeof win.setTimeout === 'function' ? win.setTimeout.bind(win) : setTimeout),
      clearTimeout: typeof options.clearTimeout === 'function' ? options.clearTimeout
        : (typeof win.clearTimeout === 'function' ? win.clearTimeout.bind(win) : clearTimeout),
      setInterval: typeof options.setInterval === 'function' ? options.setInterval
        : (typeof win.setInterval === 'function' ? win.setInterval.bind(win) : setInterval),
      clearInterval: typeof options.clearInterval === 'function' ? options.clearInterval
        : (typeof win.clearInterval === 'function' ? win.clearInterval.bind(win) : clearInterval),
      Capacitor: options.Capacitor !== undefined ? options.Capacitor : win.Capacitor,
      crypto: options.crypto !== undefined ? options.crypto : (win.crypto || (typeof crypto !== 'undefined' ? crypto : null)),
      AbortController: options.AbortController !== undefined ? options.AbortController
        : (win.AbortController || (typeof AbortController !== 'undefined' ? AbortController : null)),
      Intl: options.Intl !== undefined ? options.Intl : (win.Intl || (typeof Intl !== 'undefined' ? Intl : null)),
      console: options.console !== undefined ? options.console : (win.console || (typeof console !== 'undefined' ? console : null)),
      TextEncoder: options.TextEncoder !== undefined ? options.TextEncoder
        : (win.TextEncoder || (typeof TextEncoder !== 'undefined' ? TextEncoder : null)),
      timerHost: timerHost
    };
  }

  function getFetch(deps) {
    return deps.fetch || null;
  }

  function createUsage(baseOptions) {
    var base = baseOptions || {};
    var memoryStorage = makeMemoryStorage();
    var deps = resolveDeps(base, memoryStorage);
    var state = null;

    function storageGet(key) {
      try { return deps.storage.getItem(key); } catch (e) { return null; }
    }
    function storageSet(key, value) {
      try { deps.storage.setItem(key, String(value)); return true; } catch (e) { return false; }
    }
    function storageRemove(key) {
      try { deps.storage.removeItem(key); } catch (e) { /* ignore */ }
    }
    function key(name) {
      return 'usage_v1_' + ((state && state.app) || 'app') + '_' + name;
    }

    function isNativeDetected(cap) {
      if (!cap) return false;
      if (typeof cap.isNativePlatform === 'function') {
        try { return !!cap.isNativePlatform(); } catch (e) { return false; }
      }
      var platform = typeof cap.getPlatform === 'function' ? cap.getPlatform() : '';
      return !!platform && platform !== 'web';
    }

    function detectedPlatform(cap, native) {
      var platform = '';
      if (cap && typeof cap.getPlatform === 'function') {
        try { platform = cap.getPlatform() || ''; } catch (e) { platform = ''; }
      }
      if (platform !== 'android' && platform !== 'ios' && platform !== 'web') {
        platform = native ? 'android' : 'web';
      }
      return platform;
    }

    function isStandalonePwaDeps(win) {
      try {
        if (win.navigator && win.navigator.standalone === true) return true;
        if (typeof win.matchMedia === 'function') {
          return !!win.matchMedia('(display-mode: standalone)').matches;
        }
      } catch (e) { /* ignore */ }
      return false;
    }

    function isLocalDebugState() {
      if (!state || state.isNative) return false;
      var loc = deps.loc || {};
      var protocol = String(loc.protocol || '');
      var host = String(loc.hostname || '');
      return protocol === 'file:' || host === 'localhost' || host === '127.0.0.1'
        || host === '::1' || host === '[::1]';
    }

    function makeState(opts) {
      var cap = deps.Capacitor;
      var native = isNativeDetected(cap);
      var platform = detectedPlatform(cap, native);
      if (!native) platform = 'web';
      var actualNative = native && platform !== 'web';
      return {
        app: opts.app || '',
        servers: opts.servers || (deps.win && (deps.win.CX_SERVERS || deps.win.BK_SERVERS)) || null,
        root: opts.root || (deps.win && (deps.win.CX_ROOT || deps.win.BK_ROOT)) || './',
        versionOption: opts.version,
        remoteVersion: '',
        isNative: actualNative,
        platform: platform,
        isPwa: actualNative ? false : isStandalonePwaDeps(deps.win),
        debug: opts.debug === true,
        started: false,
        initialized: false,
        destroyed: false,
        localDebug: false,
        settings: mergeConfig({}, DEFAULTS),
        days: {},
        tracking: false,
        activeStart: null,
        activeMode: null,
        speechPlaying: false,
        session: null,
        timerId: null,
        listenersBound: false,
        reporting: false,
        hotReporting: false,
        hotTimerId: null,
        identity: null,
        identityPromise: null,
        deviceInfoPromise: null,
        clientIpv4: '',
        clientIpv4Promise: null,
        lastError: null,
        remoteTimeoutMs: typeof opts.remoteTimeoutMs === 'number' ? opts.remoteTimeoutMs : REMOTE_TIMEOUT_MS,
        retryMs: typeof opts.retryMs === 'number' ? opts.retryMs : RETRY_MS,
        reportTimeoutMs: typeof opts.reportTimeoutMs === 'number' ? opts.reportTimeoutMs : REPORT_TIMEOUT_MS,
        heartbeatMs: typeof opts.heartbeatMs === 'number' ? opts.heartbeatMs : HEARTBEAT_MS,
        ipv4TimeoutMs: typeof opts.ipv4TimeoutMs === 'number' ? opts.ipv4TimeoutMs : IPV4_TIMEOUT_MS
      };
    }

    function setError(error) {
      state.lastError = error && error.message ? String(error.message) : String(error || '');
    }

    function logWarning(message, error) {
      if (!state || !state.debug) return;
      if (deps.console && typeof deps.console.warn === 'function') {
        deps.console.warn('[usage-stats] ' + message, error && error.message ? error.message : (error || ''));
      }
    }

    function readCachedPatch() {
      var raw = storageGet(REMOTE_CACHE_KEY);
      if (!raw) return null;
      try {
        return normalizeConfig(JSON.parse(raw));
      } catch (e) {
        return null;
      }
    }

    function writeCachedPatch(patch) {
      if (!patch) return;
      var cached = readCachedPatch() || {};
      var merged = mergeConfig(cached, patch);
      storageSet(REMOTE_CACHE_KEY, JSON.stringify(merged));
    }

    function readBuildPatch(servers) {
      if (!servers || typeof servers !== 'object') return null;
      return normalizeConfig(servers.usageStats || servers.usage_stats);
    }

    function readIdentityFromStorage() {
      var id = storageGet(key('install_id'));
      var source = storageGet(key('id_source'));
      if (validIdentity(id, source)) return { id: id, source: source };
      return null;
    }

    function saveIdentity(identity) {
      if (!identity) return;
      storageSet(key('install_id'), identity.id);
      storageSet(key('id_source'), identity.source);
    }

    function fallbackIdentity() {
      var stored = readIdentityFromStorage();
      if (stored) {
        state.identity = stored;
        return Promise.resolve(stored);
      }
      var id = makeUuid(deps.crypto);
      var identity = { id: id, source: 'uuid' };
      saveIdentity(identity);
      state.identity = identity;
      return Promise.resolve(identity);
    }

    function pluginId() {
      var cap = deps.Capacitor;
      var plugin = cap && cap.Plugins && cap.Plugins.Device;
      if (!plugin || typeof plugin.getId !== 'function') return Promise.resolve(null);
      try {
        return Promise.resolve(plugin.getId()).then(function(result) {
          var id = result && typeof result.uuid === 'string' ? result.uuid.trim() : '';
          return validIdentity(id, 'android_id') ? id : null;
        }).catch(function() { return null; });
      } catch (e) {
        return Promise.resolve(null);
      }
    }

    function resolveIdentity() {
      if (state.identity) return Promise.resolve(state.identity);
      if (state.identityPromise) return state.identityPromise;
      if (state.isNative && state.platform === 'android') {
        state.identityPromise = pluginId().then(function(id) {
          if (id) {
            state.identity = { id: id, source: 'android_id' };
            saveIdentity(state.identity);
            return state.identity;
          }
          return fallbackIdentity();
        }, fallbackIdentity);
      } else {
        state.identityPromise = fallbackIdentity();
      }
      return state.identityPromise;
    }

    function parseUa(ua) {
      ua = String(ua || '');
      var result = { os_name: '', os_version: '', device_model: '', webview_version: '' };
      var m;
      if ((m = /Android\s+([\d.]+)/i.exec(ua))) {
        result.os_name = 'Android'; result.os_version = m[1];
      } else if ((m = /(?:iPhone|iPad|iPod).*?OS\s+([\d_]+)/i.exec(ua))) {
        result.os_name = 'iOS'; result.os_version = m[1].replace(/_/g, '.');
      } else if (/Windows/i.test(ua)) {
        result.os_name = 'Windows';
        if ((m = /Windows NT\s+([\d.]+)/i.exec(ua))) result.os_version = m[1];
      } else if (/Mac OS X/i.test(ua)) {
        result.os_name = 'macOS';
        if ((m = /Mac OS X\s+([\d_]+)/i.exec(ua))) result.os_version = m[1].replace(/_/g, '.');
      } else if (/Linux/i.test(ua)) {
        result.os_name = 'Linux';
      }
      if ((m = /(?:Chrome|CriOS)\/([\d.]+)/i.exec(ua))) result.webview_version = m[1];
      else if ((m = /(?:Version|Firefox)\/([\d.]+)/i.exec(ua))) result.webview_version = m[1];
      if ((m = /Android\s+[\d.]+;\s*([^;)]+?)\s+Build\//i.exec(ua))) result.device_model = m[1];
      return result;
    }

    function normalizeOsName(value) {
      var raw = String(value || '');
      var lower = raw.toLowerCase();
      if (lower.indexOf('android') !== -1) return 'Android';
      if (lower.indexOf('ipad') !== -1) return 'iOS';
      if (lower.indexOf('ios') !== -1 || lower.indexOf('iphone') !== -1) return 'iOS';
      if (lower.indexOf('windows') !== -1) return 'Windows';
      if (lower.indexOf('mac') !== -1) return 'macOS';
      if (lower.indexOf('linux') !== -1) return 'Linux';
      return sanitizeText(raw, 32);
    }

    function collectDeviceInfo(fromNative) {
      var ua = deps.nav && deps.nav.userAgent ? String(deps.nav.userAgent) : '';
      var parsed = parseUa(ua);
      var osName = parsed.os_name;
      var osVersion = parsed.os_version;
      var model = parsed.device_model;
      var manufacturer = '';
      var webview = parsed.webview_version;
      if (fromNative && fromNative.operatingSystem) osName = normalizeOsName(fromNative.operatingSystem);
      if (fromNative && fromNative.osVersion) osVersion = sanitizeText(fromNative.osVersion, 32);
      if (fromNative && fromNative.device_model) model = sanitizeText(fromNative.device_model, 64);
      if (fromNative && fromNative.model) model = sanitizeText(fromNative.model, 64);
      if (fromNative && fromNative.manufacturer) manufacturer = sanitizeText(fromNative.manufacturer, 32);
      if (fromNative && fromNative.webViewVersion) webview = sanitizeText(fromNative.webViewVersion, 64);
      var width = null;
      var height = null;
      var dpr = null;
      if (deps.screen && Number.isFinite(Number(deps.screen.width))) {
        var w = Math.round(Number(deps.screen.width));
        var h = Math.round(Number(deps.screen.height));
        if (w >= 1 && w <= 10000) width = w;
        if (h >= 1 && h <= 10000) height = h;
      }
      if (Number.isFinite(Number(deps.win.devicePixelRatio))) {
        var ratio = Number(deps.win.devicePixelRatio);
        if (ratio >= 0.1 && ratio <= 10) dpr = Math.round(ratio * 1000) / 1000;
      }
      var connection = deps.nav.connection || {};
      var network = sanitizeText(connection.type || connection.effectiveType || '', 24);
      var locale = '';
      if (deps.nav.languages && deps.nav.languages.length) locale = deps.nav.languages[0];
      locale = sanitizeText(locale || deps.nav.language || '', 32);
      var language = sanitizeText(deps.nav.language || locale, 32);
      var timezone = '';
      try {
        if (deps.Intl && deps.Intl.DateTimeFormat) {
          timezone = deps.Intl.DateTimeFormat().resolvedOptions().timeZone || '';
        }
      } catch (e) { timezone = ''; }
      return {
        os_name: sanitizeText(osName, 32),
        os_version: sanitizeText(osVersion, 32),
        device_model: sanitizeText(model, 64),
        device_manufacturer: sanitizeText(manufacturer, 32),
        webview_version: sanitizeText(webview, 64),
        screen: { width: width, height: height, dpr: dpr },
        locale: locale,
        language: language,
        timezone: sanitizeText(timezone, 64),
        network: network,
        is_native: !!state.isNative,
        is_pwa: !!(!state.isNative && state.isPwa)
      };
    }

    function resolveDeviceInfo() {
      if (state.deviceInfoPromise) return state.deviceInfoPromise;
      if (state.isNative && state.platform === 'android') {
        var cap = deps.Capacitor;
        var plugin = cap && cap.Plugins && cap.Plugins.Device;
        if (plugin && typeof plugin.getInfo === 'function') {
          try {
            state.deviceInfoPromise = Promise.resolve(plugin.getInfo()).then(function(info) {
              return collectDeviceInfo(info || {});
            }).catch(function() {
              return collectDeviceInfo(null);
            });
            return state.deviceInfoPromise;
          } catch (e) { /* fall back to UA */ }
        }
      }
      state.deviceInfoPromise = Promise.resolve(collectDeviceInfo(null));
      return state.deviceInfoPromise;
    }

    function readCachedIpv4(today) {
      var raw = storageGet(key('client_ipv4'));
      if (!raw) return '';
      try {
        var parsed = JSON.parse(raw);
        if (isObject(parsed) && parsed.day === today) return validPublicIpv4(parsed.ip);
      } catch (e) { /* ignore */ }
      return '';
    }

    function saveCachedIpv4(today, ip) {
      if (!today || !ip) return;
      storageSet(key('client_ipv4'), JSON.stringify({ day: today, ip: ip }));
    }

    function fetchIpv4From(url, timeoutMs) {
      var fetchFn = getFetch(deps);
      if (!fetchFn) return Promise.resolve('');
      var controller = null;
      try {
        if (deps.AbortController) controller = new deps.AbortController();
      } catch (e) { controller = null; }
      return new Promise(function(resolve) {
        var settled = false;
        var timer = deps.setTimeout(function() {
          if (settled) return;
          settled = true;
          if (controller) { try { controller.abort(); } catch (e) { /* ignore */ } }
          resolve('');
        }, timeoutMs);
        function finish(value) {
          if (settled) return;
          settled = true;
          deps.clearTimeout(timer);
          resolve(value || '');
        }
        Promise.resolve().then(function() {
          return fetchFn(url, {
            cache: 'no-store',
            credentials: 'omit',
            signal: controller ? controller.signal : undefined
          });
        }).then(function(response) {
          if (!response || !response.ok) throw new Error('HTTP ' + (response ? response.status : 'error'));
          return response.text();
        }).then(function(text) {
          finish(parseIpv4Text(text));
        }).catch(function() {
          finish('');
        });
      });
    }

    function resolveClientIpv4() {
      if (state.clientIpv4) return Promise.resolve(state.clientIpv4);
      if (state.clientIpv4Promise) return state.clientIpv4Promise;
      var today = dayKey(deps.now(), state.settings.timezoneOffset);
      var cached = readCachedIpv4(today);
      if (cached) {
        state.clientIpv4 = cached;
        state.clientIpv4Promise = Promise.resolve(cached);
        return state.clientIpv4Promise;
      }
      state.clientIpv4Promise = new Promise(function(resolve) {
        var pending = IPV4_ENDPOINTS.length;
        var done = false;
        function finish(ip) {
          if (done) return;
          if (ip) {
            done = true;
            state.clientIpv4 = ip;
            saveCachedIpv4(today, ip);
            resolve(ip);
            return;
          }
          pending -= 1;
          if (pending === 0) {
            done = true;
            resolve(null);
          }
        }
        IPV4_ENDPOINTS.forEach(function(url) {
          fetchIpv4From(url, state.ipv4TimeoutMs).then(finish);
        });
      });
      return state.clientIpv4Promise;
    }

    function getVersion() {
      var version = '';
      if (state && state.remoteVersion) version = state.remoteVersion;
      if (!version && state && state.versionOption) {
        try {
          version = typeof state.versionOption === 'function'
            ? state.versionOption() : state.versionOption;
        } catch (e) { version = ''; }
      }
      if (!version) version = deps.win.CX_APP_VERSION || deps.win.BK_APP_VERSION || '';
      return sanitizeText(version, 64);
    }

    function normalizeSessionRecord(raw) {
      if (!isObject(raw)) return null;
      var startedAt = Number(raw.started_at);
      var endedAt = Number(raw.ended_at);
      var durationMs = Number(raw.duration_ms);
      var backgroundMs = Number(raw.background_ms);
      if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt)
          || !Number.isFinite(durationMs) || !Number.isFinite(backgroundMs)) return null;
      startedAt = Math.round(startedAt);
      endedAt = Math.round(endedAt);
      durationMs = Math.round(durationMs);
      backgroundMs = Math.round(backgroundMs);
      if (startedAt <= 0 || endedAt < startedAt || durationMs < 0
          || durationMs > 86400000 || backgroundMs < 0 || backgroundMs > durationMs) return null;
      return {
        started_at: startedAt,
        ended_at: endedAt,
        duration_ms: durationMs,
        background_ms: backgroundMs
      };
    }

    function normalizeSessionList(list) {
      if (!Array.isArray(list)) return [];
      var out = [];
      for (var i = 0; i < list.length; i++) {
        var record = normalizeSessionRecord(list[i]);
        if (record) out.push(record);
      }
      out.sort(function(a, b) { return a.started_at - b.started_at; });
      if (out.length > MAX_SESSIONS_PER_DAY) out = out.slice(out.length - MAX_SESSIONS_PER_DAY);
      return out;
    }

    function loadDays() {
      var raw = storageGet(key('days'));
      if (!raw) return {};
      try {
        var parsed = JSON.parse(raw);
        if (!isObject(parsed)) return {};
        var out = {};
        for (var day in parsed) {
          if (!hasOwn(parsed, day) || !isValidDay(day)) continue;
          var item = parsed[day];
          if (!isObject(item)) continue;
          var activeMs = Number(item.active_ms);
          var sessions = Number(item.session_count);
          if (!Number.isFinite(activeMs) || activeMs < 0) activeMs = 0;
          if (!Number.isFinite(sessions) || sessions < 0) sessions = 0;
          out[day] = {
            active_ms: Math.min(86400000, Math.round(activeMs)),
            session_count: Math.min(MAX_SESSIONS_PER_DAY, Math.round(sessions)),
            sessions: normalizeSessionList(item.sessions)
          };
        }
        return out;
      } catch (e) {
        return {};
      }
    }

    function upsertSessionRecord(entry, record) {
      if (!entry || !record) return;
      var existing = -1;
      for (var i = 0; i < entry.sessions.length; i++) {
        if (entry.sessions[i] && entry.sessions[i].started_at === record.started_at) {
          existing = i;
          break;
        }
      }
      if (existing >= 0) entry.sessions[existing] = record;
      else entry.sessions.push(record);
      if (entry.sessions.length > MAX_SESSIONS_PER_DAY) {
        entry.sessions.splice(0, entry.sessions.length - MAX_SESSIONS_PER_DAY);
      }
    }

    function saveDays() {
      var today = dayKey(deps.now(), state.settings.timezoneOffset);
      var oldest = addDays(today, -MAX_USAGE_DAYS);
      var changed = false;
      for (var day in state.days) {
        if (!hasOwn(state.days, day) || !isValidDay(day) || day < oldest || day > today) {
          delete state.days[day];
          changed = true;
        }
      }
      if (state.session && isValidDay(state.session.day)) {
        var session = state.session;
        var startedAt = Math.max(1, Math.round(session.started_at));
        var durationMs = Math.min(86400000, Math.max(0, Math.round(session.duration_ms)));
        var endedAt = deps.now();
        endedAt = Math.max(startedAt, Math.round(endedAt));
        var entry = getDayEntry(session.day);
        upsertSessionRecord(entry, {
          started_at: startedAt,
          ended_at: endedAt,
          duration_ms: durationMs,
          background_ms: Math.min(durationMs, Math.max(0, Math.round(session.background_ms)))
        });
      }
      var keys = Object.keys(state.days);
      if (!keys.length) storageRemove(key('days'));
      else storageSet(key('days'), JSON.stringify(state.days));
      return changed;
    }

    function clearUsageBuffer() {
      state.days = {};
      storageRemove(key('days'));
    }

    function getDayEntry(day) {
      if (!state.days[day]) state.days[day] = { active_ms: 0, session_count: 0, sessions: [] };
      if (!Array.isArray(state.days[day].sessions)) state.days[day].sessions = [];
      return state.days[day];
    }

    function startSession(day, at) {
      var entry = getDayEntry(day);
      entry.session_count = Math.min(MAX_SESSIONS_PER_DAY, entry.session_count + 1);
      state.session = {
        day: day,
        started_at: Math.max(1, Math.round(at)),
        duration_ms: 0,
        background_ms: 0
      };
    }

    function finishSession(endedAt) {
      if (!state || !state.session) return;
      var session = state.session;
      state.session = null;
      var day = session.day;
      if (!isValidDay(day)) return;
      var startedAt = Math.max(1, Math.round(session.started_at));
      var durationMs = Math.min(86400000, Math.max(0, Math.round(session.duration_ms)));
      var backgroundMs = Math.min(durationMs, Math.max(0, Math.round(session.background_ms)));
      var ended = Number(endedAt);
      if (!Number.isFinite(ended)) ended = startedAt + durationMs;
      ended = Math.max(startedAt, Math.round(ended));
      var entry = getDayEntry(day);
      upsertSessionRecord(entry, {
        started_at: startedAt,
        ended_at: ended,
        duration_ms: durationMs,
        background_ms: backgroundMs
      });
      saveDays();
    }

    function accumulateActivity(startMs, endMs, mode) {
      if (!(endMs > startMs)) return;
      var offsetMs = state.settings.timezoneOffset * 3600000;
      var cursor = startMs;
      var guard = 0;
      while (cursor < endMs && guard++ < 8) {
        var day = dayKey(cursor, state.settings.timezoneOffset);
        var local = cursor + offsetMs;
        var nextMidnightLocal = (Math.floor(local / 86400000) + 1) * 86400000;
        var boundary = nextMidnightLocal - offsetMs;
        var segmentEnd = Math.min(endMs, boundary);
        var entry = getDayEntry(day);
        entry.active_ms = Math.min(86400000, entry.active_ms + Math.max(0, segmentEnd - cursor));
        if (!state.session) {
          startSession(day, cursor);
        } else if (state.session.day !== day) {
          finishSession(cursor);
          startSession(day, cursor);
        }
        if (state.session) {
          var segmentMs = Math.max(0, segmentEnd - cursor);
          state.session.duration_ms = Math.min(86400000, state.session.duration_ms + segmentMs);
          if (mode === 'background_tts') {
            state.session.background_ms = Math.min(86400000, state.session.background_ms + segmentMs);
          }
        }
        cursor = segmentEnd;
      }
      saveDays();
    }

    function settleActive(now) {
      if (!state || !state.tracking || state.activeStart === null) return;
      var end = Math.max(state.activeStart, now);
      accumulateActivity(state.activeStart, end, state.activeMode || 'foreground');
      state.activeStart = end;
    }

    function flushActive() {
      settleActive(deps.now());
    }

    function isHidden() {
      var doc = deps.doc;
      if (!doc) return false;
      return doc.visibilityState === 'hidden' || doc.hidden === true;
    }

    function currentActivityMode() {
      if (!isHidden()) return 'foreground';
      return state.speechPlaying ? 'background_tts' : '';
    }

    function startActivity(now, mode) {
      if (!state || !state.tracking) return;
      var day = dayKey(now, state.settings.timezoneOffset);
      if (!isValidDay(day)) return;
      state.activeStart = now;
      state.activeMode = mode;
      if (!state.session || state.session.day !== day) {
        if (state.session) finishSession(now);
        startSession(day, now);
      }
      saveDays();
    }

    function endActivity(now) {
      if (!state) return;
      if (state.activeStart !== null) settleActive(now);
      finishSession(now);
      state.activeStart = null;
      state.activeMode = null;
      saveDays();
    }

    function refreshActivity(now) {
      if (!state || !state.tracking || state.destroyed) return;
      var mode = currentActivityMode();
      if (!mode) {
        if (state.activeStart !== null || state.session) endActivity(now);
        return;
      }
      if (state.activeStart === null) {
        startActivity(now, mode);
        return;
      }
      if (state.activeMode !== mode) {
        settleActive(now);
        state.activeStart = now;
        state.activeMode = mode;
        saveDays();
      }
    }

    function onVisibilityChange() {
      if (!state || !state.tracking || state.destroyed) return;
      refreshActivity(deps.now());
      if (!isHidden()) {
        requestReport();
        kickHotReport();
      }
    }

    function onPageHide() {
      if (!state || !state.tracking || state.destroyed) return;
      endActivity(deps.now());
      kickHotReport();
    }

    function kickHotReport() {
      try {
        var pending = flushHotReport();
        if (pending && typeof pending.catch === 'function') pending.catch(noop);
      } catch (error) {
        setError(error);
      }
    }

    function bindListeners() {
      if (!state || state.listenersBound) return;
      var doc = deps.doc;
      if (doc && typeof doc.addEventListener === 'function') {
        doc.addEventListener('visibilitychange', onVisibilityChange);
      }
      if (deps.win && typeof deps.win.addEventListener === 'function') {
        deps.win.addEventListener('pagehide', onPageHide);
        deps.win.addEventListener('beforeunload', onPageHide);
      }
      state.listenersBound = true;
    }

    function unbindListeners() {
      if (!state || !state.listenersBound) return;
      var doc = deps.doc;
      if (doc && typeof doc.removeEventListener === 'function') {
        doc.removeEventListener('visibilitychange', onVisibilityChange);
      }
      if (deps.win && typeof deps.win.removeEventListener === 'function') {
        deps.win.removeEventListener('pagehide', onPageHide);
        deps.win.removeEventListener('beforeunload', onPageHide);
      }
      state.listenersBound = false;
    }

    function startTracking() {
      if (!state || state.tracking) return;
      state.days = loadDays();
      state.tracking = true;
      refreshActivity(deps.now());
      state.timerId = deps.setInterval(function() {
        if (state && state.tracking) settleActive(deps.now());
      }, state.heartbeatMs);
    }

    function stopTracking(clearBuffer) {
      if (!state) return;
      if (state.tracking) {
        var stoppedAt = deps.now();
        if (state.activeStart !== null) settleActive(stoppedAt);
        finishSession(stoppedAt);
      }
      if (state.timerId !== null) {
        try { deps.clearInterval(state.timerId); } catch (e) { /* ignore */ }
        state.timerId = null;
      }
      state.tracking = false;
      state.activeStart = null;
      state.activeMode = null;
      state.session = null;
      if (clearBuffer) clearUsageBuffer();
    }

    function candidateEndpoints() {
      if (!state || !state.settings) return [];
      var list = [];
      function add(value) {
        var cleaned = validEndpoint(value);
        if (cleaned && list.indexOf(cleaned) === -1) list.push(cleaned);
      }
      add(state.settings.endpoint);
      if (Array.isArray(state.settings.endpoints)) {
        state.settings.endpoints.forEach(add);
      }
      return list;
    }

    function isEnabledNow() {
      return !!(state && !state.destroyed && state.initialized && !state.localDebug
        && state.settings.enabled === true && candidateEndpoints().length > 0);
    }

    function syncTracking() {
      if (!state || !state.initialized || state.destroyed) return;
      if (isEnabledNow()) {
        state.clearedWhileDisabled = false;
        if (!state.tracking) startTracking();
      } else {
        if (state.tracking) stopTracking(false);
        if (!state.clearedWhileDisabled) {
          clearUsageBuffer();
          state.clearedWhileDisabled = true;
        }
      }
    }

    function buildPayload(identity, deviceInfo, today, now, clientIpv4) {
      if (state.tracking) settleActive(now);
      var days = [];
      var tz = state.settings.timezoneOffset;
      var oldest = addDays(today, -MAX_USAGE_DAYS);
      var changed = false;
      for (var day in state.days) {
        if (!hasOwn(state.days, day) || !isValidDay(day)) continue;
        if (day >= today || day < oldest || day > today) {
          if (day < oldest || day > today) { delete state.days[day]; changed = true; }
          continue;
        }
        var item = state.days[day];
        var sessions = item ? normalizeSessionList(item.sessions) : [];
        if (item && (item.active_ms > 0 || item.session_count > 0 || sessions.length)) {
          var dayTs = dayStartTs(day, tz);
          if (!Number.isFinite(dayTs)) continue;
          var dayPayload = {
            day_ts: dayTs,
            active_ms: Math.min(86400000, Math.max(0, Math.round(Number(item.active_ms) || 0))),
            session_count: Math.min(MAX_SESSIONS_PER_DAY, Math.max(0, Math.round(Number(item.session_count) || 0)))
          };
          if (sessions.length) dayPayload.sessions = sessions;
          days.push(dayPayload);
        }
      }
      if (changed) saveDays();
      days.sort(function(a, b) { return a.day_ts - b.day_ts; });
      var payload = {
        v: V1,
        app: state.app,
        type: 'open',
        install_id: identity.id,
        id_source: identity.source,
        ts: now,
        app_version: getVersion(),
        platform: state.platform,
        data: deviceInfo,
        usage: days
      };
      if (clientIpv4) payload.client_ipv4 = clientIpv4;
      while (payload.usage.length && byteLength(JSON.stringify(payload)) > PAYLOAD_BUDGET_BYTES) {
        payload.usage.shift();
      }
      return payload;
    }

    function clearSentUsage(payload) {
      var changed = false;
      for (var i = 0; i < payload.usage.length; i++) {
        var dayTs = payload.usage[i].day_ts;
        if (!Number.isFinite(Number(dayTs))) continue;
        var day = dayKey(dayTs, state.settings.timezoneOffset);
        if (state.days[day]) {
          delete state.days[day];
          changed = true;
        }
      }
      if (changed) saveDays();
    }

    function postReport(endpoint, body) {
      var fetchFn = getFetch(deps);
      if (!fetchFn) return Promise.resolve(false);
      var controller = null;
      try {
        if (deps.AbortController) controller = new deps.AbortController();
      } catch (e) { controller = null; }
      var settled = false;
      var timer = null;
      return new Promise(function(resolve) {
        function finish(ok) {
          if (settled) return;
          settled = true;
          if (timer !== null) deps.clearTimeout(timer);
          resolve(!!ok);
        }
        timer = deps.setTimeout(function() {
          if (controller) { try { controller.abort(); } catch (e) { /* ignore */ } }
          finish(false);
        }, state.reportTimeoutMs);
        Promise.resolve().then(function() {
          return fetchFn(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: body,
            credentials: 'omit',
            cache: 'no-store',
            signal: controller ? controller.signal : undefined
          });
        }).then(function(response) {
          finish(!!(response && response.ok));
        }).catch(function() {
          finish(false);
        });
      });
    }

    function sendReport(payload) {
      var fetchFn = getFetch(deps);
      if (!fetchFn) return Promise.resolve(false);
      var endpoints = candidateEndpoints();
      if (!endpoints.length) return Promise.resolve(false);
      var body;
      try {
        body = JSON.stringify(payload);
      } catch (e) {
        return Promise.resolve(false);
      }
      var index = 0;
      function attemptNext() {
        if (index >= endpoints.length) return Promise.resolve(false);
        var endpoint = endpoints[index++];
        return postReport(endpoint, body).then(function(ok) {
          return ok ? true : attemptNext();
        });
      }
      return attemptNext();
    }

    function checkAndReport() {
      if (!state || state.destroyed) return Promise.resolve();
      if (!isEnabledNow()) return Promise.resolve();
      if (state.reporting) return Promise.resolve();
      var now = deps.now();
      var today = dayKey(now, state.settings.timezoneOffset);
      if (!isValidDay(today)) return Promise.resolve();
      var lastDay = storageGet(key('last_report_day')) || '';
      if (lastDay && isValidDay(lastDay)) {
        var diff = diffDays(lastDay, today);
        if (!(diff >= state.settings.intervalDays)) return Promise.resolve();
      }
      var lastAttempt = Number(storageGet(key('last_attempt_ms'))) || 0;
      if (lastAttempt && now - lastAttempt < state.retryMs) return Promise.resolve();
      state.reporting = true;
      storageSet(key('last_attempt_ms'), String(now));
      return Promise.all([resolveIdentity(), resolveDeviceInfo(), resolveClientIpv4()]).then(function(results) {
        var payload = buildPayload(results[0], results[1], today, now, results[2]);
        return sendReport(payload).then(function(ok) {
          if (ok) {
            storageSet(key('last_report_day'), today);
            clearSentUsage(payload);
          }
          return ok;
        });
      }).catch(function(error) {
        setError(error);
        logWarning('report preparation failed', error);
        return false;
      }).then(function(result) {
        state.reporting = false;
        return result;
      }, function(error) {
        state.reporting = false;
        setError(error);
        return false;
      });
    }

    function requestReport() {
      try {
        var pending = checkAndReport();
        if (pending && typeof pending.catch === 'function') pending.catch(noop);
      } catch (error) {
        setError(error);
        logWarning('report check failed', error);
      }
    }

    function hotInt(value, max) {
      var number = Number(value);
      if (!Number.isFinite(number) || number < 0) return 0;
      var rounded = Math.floor(number);
      return rounded > max ? max : rounded;
    }

    function sanitizeHot(raw) {
      if (!isObject(raw)) return null;
      var dayTs = Number(raw.day_ts);
      if (!Number.isFinite(dayTs) || dayTs <= 0 || Math.floor(dayTs) !== dayTs) {
        var now = deps.now();
        var tz = state && state.settings ? state.settings.timezoneOffset : 8;
        dayTs = dayStartTs(dayKey(now, tz), tz);
      }
      if (!Number.isFinite(dayTs)) return null;
      return {
        day_ts: dayTs,
        content_checks: hotInt(raw.content_checks, 10000000),
        content_updates: hotInt(raw.content_updates, 10000000),
        content_failures: hotInt(raw.content_failures, 10000000),
        shell_checks: hotInt(raw.shell_checks, 10000000),
        shell_installs: hotInt(raw.shell_installs, 10000000),
        shell_failures: hotInt(raw.shell_failures, 10000000),
        shell_rollbacks: hotInt(raw.shell_rollbacks, 10000000),
        shell_version: sanitizeText(raw.shell_version || '', 64),
        content_version: sanitizeText(raw.content_version || '', 64),
        storage_bytes: hotInt(raw.storage_bytes, 10 * 1024 * 1024 * 1024),
        shell_pending: raw.shell_pending ? 1 : 0
      };
    }

    function scheduleHotReport(delayMs) {
      if (!state || state.destroyed) return;
      if (state.hotTimerId !== null) {
        try { deps.clearTimeout(state.hotTimerId); } catch (e) { /* ignore */ }
        state.hotTimerId = null;
      }
      var delay = typeof delayMs === 'number' && delayMs >= 0 ? delayMs : HOT_DEBOUNCE_MS;
      state.hotTimerId = deps.setTimeout(function() {
        if (!state) return;
        state.hotTimerId = null;
        try {
          var pending = flushHotReport();
          if (pending && typeof pending.catch === 'function') pending.catch(noop);
        } catch (error) {
          setError(error);
        }
      }, delay);
    }

    function flushHotReport() {
      if (!state || state.destroyed) return Promise.resolve(false);
      if (!isEnabledNow()) return Promise.resolve(false);
      if (state.hotReporting) {
        scheduleHotReport(HOT_DEBOUNCE_MS);
        return Promise.resolve(false);
      }
      var raw = storageGet(key('hot_pending'));
      if (!raw) return Promise.resolve(false);
      var hot = null;
      try { hot = sanitizeHot(JSON.parse(raw)); } catch (e) { hot = null; }
      if (!hot) {
        storageRemove(key('hot_pending'));
        return Promise.resolve(false);
      }
      var now = deps.now();
      var lastOk = Number(storageGet(key('hot_last_ok_ms'))) || 0;
      var lastFail = Number(storageGet(key('hot_last_fail_ms'))) || 0;
      if (lastFail > lastOk && now - lastFail < state.retryMs) return Promise.resolve(false);
      if (lastOk && now - lastOk < HOT_MIN_GAP_MS) {
        scheduleHotReport(HOT_MIN_GAP_MS - (now - lastOk));
        return Promise.resolve(false);
      }
      state.hotReporting = true;
      storageSet(key('hot_attempt_ms'), String(now));
      return Promise.all([resolveIdentity(), resolveDeviceInfo()]).then(function(results) {
        var payload = {
          v: V1,
          app: state.app,
          type: 'hot',
          install_id: results[0].id,
          id_source: results[0].source,
          ts: now,
          app_version: getVersion(),
          platform: state.platform,
          data: results[1],
          hot: hot
        };
        return sendReport(payload).then(function(ok) {
          if (ok) {
            storageSet(key('hot_last_ok_ms'), String(now));
            storageRemove(key('hot_attempt_ms'));
            var current = null;
            try { current = sanitizeHot(JSON.parse(storageGet(key('hot_pending')) || 'null')); } catch (e) { current = null; }
            if (current && JSON.stringify(current) === JSON.stringify(hot)) {
              storageRemove(key('hot_pending'));
            } else if (current) {
              // 发送期间又有新计数，等最小间隔后补发最新快照
              scheduleHotReport(HOT_MIN_GAP_MS);
            }
          } else {
            storageSet(key('hot_last_fail_ms'), String(now));
          }
          return ok;
        });
      }).catch(function(error) {
        storageSet(key('hot_last_fail_ms'), String(now));
        setError(error);
        logWarning('hot report failed', error);
        return false;
      }).then(function(result) {
        if (state) state.hotReporting = false;
        return result;
      }, function(error) {
        if (state) state.hotReporting = false;
        setError(error);
        return false;
      });
    }

    // 热更观测上报入口：存入最新当日快照并排队发送（由 usage-stats 安装ID/端点/开关统一控制）。
    function reportHotStats(hot) {
      if (!state || state.destroyed) return false;
      var clean = sanitizeHot(hot);
      if (!clean) return false;
      storageSet(key('hot_pending'), JSON.stringify(clean));
      scheduleHotReport(HOT_DEBOUNCE_MS);
      return true;
    }

    function fetchJson(url, timeoutMs) {
      var fetchFn = getFetch(deps);
      if (!fetchFn) return Promise.reject(new Error('fetch unavailable'));
      var controller = null;
      try {
        if (deps.AbortController) controller = new deps.AbortController();
      } catch (e) { controller = null; }
      return new Promise(function(resolve, reject) {
        var settled = false;
        var timer = deps.setTimeout(function() {
          if (settled) return;
          settled = true;
          if (controller) { try { controller.abort(); } catch (e) { /* ignore */ } }
          reject(new Error('timeout'));
        }, timeoutMs);
        Promise.resolve().then(function() {
          return fetchFn(url, { cache: 'no-store', signal: controller ? controller.signal : undefined });
        }).then(function(response) {
          if (!response || !response.ok) throw new Error('HTTP ' + (response ? response.status : 'error'));
          return response.json();
        }).then(function(data) {
          if (!isObject(data)) throw new Error('invalid config');
          if (settled) return;
          settled = true;
          deps.clearTimeout(timer);
          resolve(data);
        }).catch(function(error) {
          if (settled) return;
          settled = true;
          deps.clearTimeout(timer);
          reject(error);
        });
      });
    }

    function firstValidJson(candidates, timeoutMs) {
      return new Promise(function(resolve, reject) {
        if (!candidates.length) {
          reject(new Error('no config candidate'));
          return;
        }
        var pending = candidates.length;
        var settled = false;
        candidates.forEach(function(url) {
          fetchJson(url, timeoutMs).then(function(data) {
            if (!settled) { settled = true; resolve(data); }
          }, function() {
            pending -= 1;
            if (pending === 0 && !settled) reject(new Error('all config candidates failed'));
          });
        });
      });
    }

    function withTimeout(promise, timeoutMs) {
      return new Promise(function(resolve) {
        var settled = false;
        var timer = deps.setTimeout(function() {
          if (settled) return;
          settled = true;
          resolve(null);
        }, timeoutMs);
        Promise.resolve(promise).then(function(value) {
          if (settled) return;
          settled = true;
          deps.clearTimeout(timer);
          resolve(value);
        }, function() {
          if (settled) return;
          settled = true;
          deps.clearTimeout(timer);
          resolve(null);
        });
      });
    }

    function handleRemoteData(data) {
      if (!state || !isObject(data)) return;
      var version = data.version || data.apk_version || '';
      if (version) state.remoteVersion = sanitizeText(version, 64);
      applyConfig(state.servers, data);
    }

    function fetchRemoteConfig() {
      var servers = (state.servers && state.servers.cloudflare) || [];
      if (!Array.isArray(servers)) servers = [];
      var bases = [];
      servers.forEach(function(base) {
        if (typeof base === 'string' && base.trim()) bases.push(base.trim());
      });
      bases.push(state.root || './');
      var uniqueBases = [];
      bases.forEach(function(base) {
        if (uniqueBases.indexOf(base) === -1) uniqueBases.push(base);
      });
      var files = state.app === 'books' ? ['config.json', 'version.json'] : ['version.json'];
      var tasks = files.map(function(file) {
        var candidates = uniqueBases.map(function(base) {
          return base.replace(/\/+$/, '') + '/' + file + '?t=' + deps.now();
        });
        return firstValidJson(candidates, state.remoteTimeoutMs).then(function(data) {
          handleRemoteData(data);
          return data;
        }, function() { return null; });
      });
      return Promise.all(tasks).catch(function() { return null; });
    }

    function applyConfig(servers, data) {
      if (!data || typeof data !== 'object') return null;
      if (state) {
        var version = data.version || data.apk_version || '';
        if (version) state.remoteVersion = sanitizeText(version, 64);
      }
      var patch = usageConfigFromData(data);
      if (!patch) return null;
      if (servers && typeof servers === 'object') {
        var current = normalizeConfig(servers.usageStats || servers.usage_stats) || {};
        var next = mergeConfig(current, patch);
        servers.usageStats = next;
        servers.usage_stats = next;
      }
      writeCachedPatch(patch);
      if (state) {
        state.settings = mergeConfig(state.settings, patch);
        if (state.initialized) {
          syncTracking();
          requestReport();
          kickHotReport();
        }
      }
      return patch;
    }

    function start(options) {
      if (state && state.started) return state.startPromise;
      var opts = assign({}, base, options || {});
      deps = resolveDeps(opts, memoryStorage);
      state = makeState(opts);
      state.started = true;
      state.clearedWhileDisabled = false;
      if (isLocalDebugState()) {
        state.localDebug = true;
        state.startPromise = Promise.resolve(false);
        return state.startPromise;
      }
      var cached = readCachedPatch();
      var build = readBuildPatch(state.servers);
      state.settings = mergeConfig(mergeConfig(mergeConfig({}, DEFAULTS), build || {}), cached || {});
      state.startPromise = Promise.resolve(true);
      initializeRuntime();
      var remote;
      try {
        remote = fetchRemoteConfig();
      } catch (e) {
        remote = Promise.resolve(null);
      }
      withTimeout(remote, state.remoteTimeoutMs).then(function() {
        if (!state || state.destroyed) return;
        requestReport();
        kickHotReport();
      }).catch(noop);
      if (queuedHot) {
        try { reportHotStats(queuedHot); } catch (e) {}
        queuedHot = null;
      }
      return state.startPromise;
    }

    function initializeRuntime() {
      if (!state || state.initialized || state.destroyed) return;
      state.initialized = true;
      bindListeners();
      syncTracking();
    }

    function destroy() {
      if (!state || state.destroyed) return;
      state.destroyed = true;
      stopTracking(false);
      unbindListeners();
    }

    function getStatus() {
      if (!state) return { started: false };
      return {
        started: state.started,
        initialized: state.initialized,
        enabled: isEnabledNow(),
        tracking: state.tracking,
        localDebug: state.localDebug,
        pendingDays: Object.keys(state.days || {}).length,
        lastReportDay: storageGet(key('last_report_day')) || '',
        identitySource: state.identity ? state.identity.source : '',
        clientIpv4: state.clientIpv4 || '',
        hotPending: !!storageGet(key('hot_pending')),
        lastError: state.lastError || ''
      };
    }

    function setSpeechPlaying(playing) {
      if (!state || state.destroyed) return false;
      var active = !!playing;
      if (state.speechPlaying === active) return true;
      state.speechPlaying = active;
      if (state.tracking) refreshActivity(deps.now());
      return true;
    }

    return {
      start: start,
      applyUsageStatsConfig: applyConfig,
      applyConfig: applyConfig,
      getStatus: getStatus,
      setSpeechPlaying: setSpeechPlaying,
      reportHotStats: reportHotStats,
      destroy: destroy
    };
  }

  var defaultInstance = null;
  var queuedHot = null;
  function start(options) {
    if (!defaultInstance) defaultInstance = createUsage(options || {});
    return defaultInstance.start(options || {});
  }
  function applyUsageStatsConfig(servers, data) {
    if (!defaultInstance) defaultInstance = createUsage({});
    return defaultInstance.applyUsageStatsConfig(servers, data);
  }
  function setSpeechPlaying(playing) {
    if (!defaultInstance) return false;
    return defaultInstance.setSpeechPlaying(playing);
  }
  function reportHotStats(hot) {
    if (!defaultInstance) defaultInstance = createUsage({});
    var accepted = defaultInstance.reportHotStats(hot);
    if (accepted) return true;
    var status = defaultInstance.getStatus();
    if (status && status.started) return false;
    // 尚未 start 时先缓存最新快照，start 初始化后补报
    queuedHot = hot;
    return true;
  }

  var exported = {
    version: V1,
    defaults: {
      enabled: false,
      endpoint: DEFAULT_ENDPOINT,
      endpoints: DEFAULT_ENDPOINTS.slice(),
      intervalDays: 1,
      timezoneOffset: 8
    },
    start: start,
    applyUsageStatsConfig: applyUsageStatsConfig,
    setSpeechPlaying: setSpeechPlaying,
    reportHotStats: reportHotStats,
    createUsage: createUsage,
    _internal: {
      normalizeConfig: normalizeConfig,
      mergeConfig: mergeConfig,
      dayKey: dayKey,
      addDays: addDays,
      diffDays: diffDays,
      validIdentity: validIdentity,
      validPublicIpv4: validPublicIpv4,
      parseIpv4Text: parseIpv4Text
    }
  };
  root.CXUsage = exported;
  root.CX_HOT_STATS_REPORT = reportHotStats;
})(typeof window !== 'undefined' ? window : this);
