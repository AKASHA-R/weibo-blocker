'use strict';
(function (root) {
  function extractTargetUid(doc, loc) {
    doc = doc || (typeof document !== 'undefined' ? document : null);
    loc = loc || (typeof location !== 'undefined' ? location : { pathname: '' });

    const urlMatch = loc.pathname.match(/\/u\/(\d{7,12})/);
    if (urlMatch) return urlMatch[1];

    try {
      const cfg = (typeof window !== 'undefined' ? window.$CONFIG : null);
      if (cfg && cfg.oid && /^\d{7,12}$/.test(String(cfg.oid))) return String(cfg.oid);
      if (cfg && cfg.page_id) {
        const stripped = String(cfg.page_id).replace(/^\d{6}/, '');
        if (/^\d{7,12}$/.test(stripped)) return stripped;
      }
    } catch (e) {}

    if (doc) {
      for (const s of doc.querySelectorAll('script:not([src])')) {
        const m = s.textContent.match(/"oid":"?(\d{7,12})"?/);
        if (m) return m[1];
      }
      const node = doc.querySelector('[data-uid]');
      if (node) return node.dataset.uid;
    }
    return null;
  }

  // 我的 UID（登录用户）——主来源以 docs/observations.md A.1 实测为准
  function extractMyUid(win, doc) {
    win = win || (typeof window !== 'undefined' ? window : {});
    doc = doc || (typeof document !== 'undefined' ? document : null);

    // 1. 主来源：$CONFIG.uid（A.1 实测；注意 oid 是目标博主，不能用）
    try {
      const cfg = win.$CONFIG;
      if (cfg && cfg.uid && /^\d{7,12}$/.test(String(cfg.uid))) return String(cfg.uid);
    } catch (e) {}

    // 2. 兜底：右上角"我的主页"链接 /u/<uid>
    if (doc) {
      const a = doc.querySelector('a[href*="/u/"]');
      if (a) {
        const m = (a.getAttribute('href') || '').match(/\/u\/(\d{7,12})/);
        if (m) return m[1];
      }
    }
    return null;
  }

  const api = { extractTargetUid, extractMyUid };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
