'use strict';
(function (root) {
  const core = (typeof module !== 'undefined' && module.exports) ? require('./core.js') : root;

  // 卡片内永久链接形如 https://weibo.com/{uid}/{mblogid}（区别于 /u/{uid} 这种主页链接）
  // 同时捕获 uid 和 mblogid 两个分组，确保二者来自同一条链接，不会出现两次独立查询对不上的风险。
  const PERMALINK_RE = /weibo\.com\/(\d{7,12})\/([A-Za-z0-9]{6,})/;

  // 从帖子节点里提取 {uid, mblogid} 对，二者成对来自同一条永久链接。
  function extractPostPermalink(node) {
    if (!node || !node.querySelectorAll) return null;
    const links = node.querySelectorAll('a');
    const candidates = [];
    for (const a of links) {
      const href = (a.getAttribute && a.getAttribute('href')) || '';
      const m = href.match(PERMALINK_RE);
      if (m) candidates.push({ uid: m[1], mblogid: m[2] });
    }
    // 同一条博文的永久链接常被多个 <a>（时间戳链接、"查看详情"链接等）重复引用，
    // 命中多条候选不代表歧义——只有候选去重后指向不同 mblogid，才是真正的转发/引用博文场景。
    const seenMblogid = new Set();
    const uniqueCandidates = [];
    for (const c of candidates) {
      if (!seenMblogid.has(c.mblogid)) { seenMblogid.add(c.mblogid); uniqueCandidates.push(c); }
    }
    if (uniqueCandidates.length > 1) {
      // 转发/引用博文会在卡片内嵌入原博的永久链接，导致命中不止一个不同的候选。
      // 没有真机 DOM 数据支撑"选哪条更对"，因此不改变现有的"取第一条"行为，
      // 只是把潜在的静默取错 mblogid 的风险变成可发现的信号。
      core.warn(`extractPostPermalink: 检测到 ${uniqueCandidates.length} 个不同的候选永久链接，可能是转发/引用博文，已选取第一条，如遇拉黑错误请反馈`);
    }
    return candidates.length ? candidates[0] : null;
  }

  function extractMblogidFromPost(node) {
    return extractPostPermalink(node)?.mblogid ?? null;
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

  const api = { fetchPostLikers, extractMblogidFromPost, extractPostPermalink, resolveNumericMid };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
