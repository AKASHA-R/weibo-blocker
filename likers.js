'use strict';
(function (root) {
  const core = (typeof module !== 'undefined' && module.exports) ? require('./core.js') : root;

  // 卡片内永久链接形如 https://weibo.com/{uid}/{mblogid}（区别于 /u/{uid} 这种主页链接）
  const PERMALINK_RE = /weibo\.com\/\d{7,12}\/([A-Za-z0-9]{6,})/;

  function extractMblogidFromPost(node) {
    if (!node || !node.querySelectorAll) return null;
    const links = node.querySelectorAll('a');
    for (const a of links) {
      const href = (a.getAttribute && a.getAttribute('href')) || '';
      const m = href.match(PERMALINK_RE);
      if (m) return m[1];
    }
    return null;
  }

  // base62短码 -> 数字mid：mymblog 接口返回的每条微博同时带 mblogid 与数字 id，按 mblogid 匹配
  async function resolveNumericMid(uid, mblogid, opts = {}) {
    const get = opts.weiboGet || core.weiboGet;
    const resp = await get(`/ajax/statuses/mymblog?uid=${uid}&page=1&feature=0`);
    const list = (resp && resp.data && resp.data.list) || [];
    const hit = list.find((s) => s.mblogid === mblogid);
    return hit ? String(hit.id) : null;
  }

  async function fetchPostLikers(numericMid, opts = {}) {
    const paginate = opts.paginate || core.paginate;
    const spec = opts.spec || core.API_SPEC.postLikers;
    return paginate(spec, {
      arg: numericMid, max: opts.max != null ? opts.max : core.LIMITS.LIKERS_DEFAULT_MAX,
      shouldStop: opts.shouldStop, onProgress: opts.onProgress,
    });
  }

  const api = { fetchPostLikers, extractMblogidFromPost, resolveNumericMid };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
