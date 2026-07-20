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
  // 2026-07-20 真机实测发现：content script 跑在隔离世界，读不到页面主世界声明的
  // window.$CONFIG（isolated world 下 typeof window.$CONFIG === 'undefined'）。
  // config-bridge.js 以 world:"MAIN" 注入页面主世界，把同一个 $CONFIG.uid 转写到
  // document.documentElement 的 data-wb-my-uid 属性上——兜底读的还是同一个权威来源，
  // 不是靠"页面第一个 /u/ 链接"之类的猜测选择器（那类兜底在 Task 13 §8 审查中因误伤风险被否决，
  // 结论依然成立，不要重新加回）。两个来源都拿不到才返回 null，调用方会中止防误伤。
  function extractMyUid(win, doc) {
    win = win || (typeof window !== 'undefined' ? window : {});
    doc = doc || (typeof document !== 'undefined' ? document : null);

    // 主来源：$CONFIG.uid（A.1 实测；注意 oid 是目标博主，不能用）
    try {
      const cfg = win.$CONFIG;
      if (cfg && cfg.uid && /^\d{7,12}$/.test(String(cfg.uid))) return String(cfg.uid);
    } catch (e) {}

    // 兜底：config-bridge.js 桥接过来的同源数据（见上方注释）
    try {
      if (doc && doc.documentElement) {
        const bridged = doc.documentElement.getAttribute('data-wb-my-uid');
        if (bridged && /^\d{7,12}$/.test(bridged)) return bridged;
      }
    } catch (e) {}

    return null;
  }

  const api = { extractTargetUid, extractMyUid };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
