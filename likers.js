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
  // 返回数字 mid 字符串；拿不到或不是纯数字返回 null。
  // weibo.com 先查；它抛错（418 限流等）时回落 m.weibo.cn /statuses/show（A.6.6：weibo.com 整站 418 时 m 站照常可用），
  // 两边都失败则抛 weibo.com 的原错误。作者校验对两条通道一视同仁。
  async function resolveNumericMid(ownerUid, mblogid, opts = {}) {
    const get = opts.weiboGet || core.weiboGet;
    let resp;
    try {
      resp = await get(`/ajax/statuses/show?id=${encodeURIComponent(mblogid)}`);
    } catch (webErr) {
      const mget = opts.mGet || core.mGet;
      let m;
      try { m = await mget(`/statuses/show?id=${encodeURIComponent(mblogid)}`); } catch (_) { throw webErr; }
      const d = m && m.data;
      // m 站 data.mid / data.id 都是数字 mid；优先 mid（字符串，避免大整数精度问题）
      resp = d ? { idstr: d.mid != null ? String(d.mid) : d.id, user: d.user ? { id: d.user.id } : undefined } : null;
    }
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

  // 双通道抓点赞者（docs/observations.md A.6.6）：
  //  1. 先走 m.weibo.cn（每页 50 条，同样 ~200 墙只需约 5 次请求；与 weibo.com 分开限流）。
  //     m 通道的 throttle 不做 418 冷却（maxCooldowns:0）——撞了就立刻换通道，不在这里干等 3 分钟。
  //  2. m 通道抛错（后台不可用/HTTP 错/ok:0）或被限流（endReason=ratelimited）→ 回落 weibo.com 通道，
  //     结果与 m 已抓部分按"m 在前"取并集去重，再按 max 截断。weibo.com 通道保留正常的 418 冷却重试。
  //  3. 用户中断（stopped）不回落；m 正常抓完（exhausted/max/hardcap）不再花 weibo.com 的请求额度。
  //  opts.spec 存在时走旧的单通道路径（兼容旧调用与单测）。
  async function fetchPostLikers(numericMid, opts = {}) {
    const paginate = opts.paginate || core.paginate;
    const max = opts.max != null ? opts.max : core.LIMITS.LIKERS_DEFAULT_MAX;
    const base = { arg: numericMid, max, shouldStop: opts.shouldStop, onProgress: opts.onProgress, onCooldown: opts.onCooldown };
    if (opts.spec) return paginate(opts.spec, { ...base, throttle: opts.throttle });

    const mkThrottle = opts.throttleFactory || ((o) => core.createThrottle({ ...core.FETCH_PACING, ...o }));
    let mRes = null;
    try {
      mRes = await paginate(core.API_SPEC.postLikersM, {
        ...base, fetchJson: opts.mGet || core.mGet,
        throttle: mkThrottle({ maxCooldowns: 0, shouldStop: opts.shouldStop }),
      });
    } catch (e) {
      core.warn('fetchPostLikers: m.weibo.cn 通道失败，改走 weibo.com', e && e.message);
    }
    if (mRes && mRes.endReason !== 'ratelimited') return { ...mRes, channel: 'm' };
    if (mRes) core.warn(`fetchPostLikers: m.weibo.cn 通道限流（已抓 ${mRes.ids.length}），改走 weibo.com 补齐`);

    let webRes;
    try {
      webRes = await paginate(core.API_SPEC.postLikers, {
        ...base, fetchJson: opts.weiboGet,
        throttle: opts.throttle || mkThrottle({ shouldStop: opts.shouldStop, onCooldown: opts.onCooldown }),
      });
    } catch (e) {
      if (mRes && mRes.ids.length) return { ...mRes, channel: 'm', error: e };
      throw e;
    }
    if (!mRes || !mRes.ids.length) return { ...webRes, channel: 'web' };

    const ids = [];
    const seen = new Set();
    for (const id of [...mRes.ids, ...webRes.ids]) {
      if (ids.length >= max) break;
      if (!seen.has(id)) { seen.add(id); ids.push(id); }
    }
    const labels = new Map([...(mRes.labels || []), ...(webRes.labels || [])]);
    const total = webRes.total != null ? webRes.total : mRes.total;
    const endReason = ids.length >= max ? 'max' : webRes.endReason;
    const out = { ids, labels, total, pages: (mRes.pages || 0) + (webRes.pages || 0), endReason,
      reachedWall: total != null && ids.length < total, channel: 'm+web' };
    if (endReason === 'ratelimited') out.error = webRes.error;
    return out;
  }

  const api = { fetchPostLikers, extractMblogidFromPost, extractPostPermalink, resolveNumericMid };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
