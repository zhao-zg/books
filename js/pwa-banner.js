/* PWA 安装横幅 — Soft Nordic（Ardot 设计稿 22:4）
   beforeinstallprompt 触发时在底部展示可关闭的安装提示条。
   与「我的」共用首页捕获的安装事件，不保留第二份引用。 */
(function () {
  'use strict';
  var DISMISS_KEY = 'bk_pwa_banner_dismissed';
  var banner = null;

  function dismissed() { try { return localStorage.getItem(DISMISS_KEY) === '1'; } catch (e) { return false; } }
  function ready(fn) { if (document.readyState !== 'loading') fn(); else document.addEventListener('DOMContentLoaded', fn); }

  function build() {
    banner = document.createElement('div');
    banner.id = 'bkPwaBanner';
    banner.className = 'bk-pwa-banner';
    banner.setAttribute('role', 'dialog');
    banner.setAttribute('aria-label', '安装书报到主屏幕');
    banner.style.display = 'none';
    banner.innerHTML =
      '<div class="bk-pwa-banner-icon" aria-hidden="true">' +
        '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/></svg>' +
      '</div>' +
      '<div class="bk-pwa-banner-text">' +
        '<div class="bk-pwa-banner-title">安装书报到主屏幕</div>' +
        '<div class="bk-pwa-banner-sub">随时离线阅读，体验更佳</div>' +
      '</div>' +
      '<button class="bk-pwa-banner-install" type="button">安装</button>' +
      '<button class="bk-pwa-banner-close" type="button" aria-label="关闭">' +
        '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>' +
      '</button>';
    document.body.appendChild(banner);
    banner.querySelector('.bk-pwa-banner-install').addEventListener('click', window.BK.installPWA);
    banner.querySelector('.bk-pwa-banner-close').addEventListener('click', dismiss);
  }

  function setBodyVisible(on) {
    if (on) document.body.classList.add('bk-pwa-banner-visible');
    else document.body.classList.remove('bk-pwa-banner-visible');
  }
  function show() { if (banner) { banner.style.display = 'flex'; setBodyVisible(true); } }
  function hide() { if (banner) { banner.style.display = 'none'; setBodyVisible(false); } }

  function dismiss() { try { localStorage.setItem(DISMISS_KEY, '1'); } catch (e) {} hide(); }

  ready(function () {
    if (!window.BK || !window.BK.hasInstallPrompt) return;
    window.BK.refreshInstallBanner = function() {
      if (dismissed() || !window.BK.hasInstallPrompt()) return hide();
      if (!banner) build();
      show();
    };
    window.BK.refreshInstallBanner();
  });
})();
