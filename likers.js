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

  // base62短码 -> 数字mid：docs/observations.md A.6.3 实测 GET /ajax/statuses/show?id={mblogid}
  // 直接返回整条微博 {ok:1, idstr:数字mid, user:{idstr}}，与帖子在博主时间线的位置无关、只需一次请求。
  // （旧实现只查博主 mymblog 第 1 页，帖子不在最新一页就解析失败。）
  // 返回数字 mid 字符串；拿不到或不是纯数字返回 null。weiboGet 的异常（418、ok:0 等）向上抛。
  async function resolveNumericMid(ownerUid, mblogid, opts = {}) {
    const get = opts.weiboGet || core.weiboGet;
    const resp = await get(`/ajax/statuses/show?id=${encodeURIComponent(mblogid)}`);
    if (!resp) return null;
    const mid = String(resp.idstr || resp.id || '');
    if (!/^\d+$/.test(mid)) return null;
    const user = resp.user;
    const postOwner = user ? core.normalizeUid(user.idstr || user.id) : '';
    const expected = core.normalizeUid(ownerUid);
    if (postOwner && expected && postOwner !== expected) {
      // 作者对不上 = 卡片解析出的永久链接可能不是用户点的那条帖子（转发/引用卡片等）。拉黑不可逆，
      // 宁可中止也不能去拉黑另一条帖子的点赞者（第二轮审查 E；旧 mymblog?uid=ownerUid 实现在此情形同样返回 null）。
      core.warn(`resolveNumericMid: 帖子 ${mblogid} 的作者 ${postOwner} 与卡片解析的 ${expected} 不一致（可能是转发/引用卡片），已中止`);
      return null;
    }
    return mid;
  }

  async function fetchPostLikers(numericMid, opts = {}) {
    const paginate = opts.paginate || core.paginate;
    const spec = opts.spec || core.API_SPEC.postLikers;
    return paginate(spec, {
      arg: numericMid, max: opts.max != null ? opts.max : core.LIMITS.LIKERS_DEFAULT_MAX,
      shouldStop: opts.shouldStop, onProgress: opts.onProgress,
      // 透传给 paginate：抓取阶段 418 冷却时 UI 能提示；可注入 throttle（第二轮审查 F）。
      onCooldown: opts.onCooldown, throttle: opts.throttle,
    });
  }

  const api = { fetchPostLikers, extractMblogidFromPost, extractPostPermalink, resolveNumericMid };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
