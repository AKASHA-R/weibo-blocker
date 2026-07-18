'use strict';
(function (root) {
  const RATE = { PAGE_MS: 800, BLOCK_MS: 1500 };
  const LIMITS = { LIKERS_DEFAULT_MAX: 500, BLOCK_WARN_THRESHOLD: 200 };

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function getXsrfToken(cookieStr) {
    const src = cookieStr != null
      ? cookieStr
      : (typeof document !== 'undefined' ? document.cookie : '');
    const m = src.match(/(?:^|;\s*)XSRF-TOKEN=([^;]+)/);
    return m ? decodeURIComponent(m[1]) : '';
  }

  function normalizeUid(uid) {
    if (uid == null) return '';
    return String(uid).trim();
  }

  function log(...args) { console.log('[WB]', ...args); }
  function warn(...args) { console.warn('[WB]', ...args); }

  const api = { RATE, LIMITS, sleep, getXsrfToken, normalizeUid, log, warn };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
