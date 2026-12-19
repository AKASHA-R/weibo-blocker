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

  // base62 短码 → 数字 mid。返回数字 mid 字符串；拿不到或不是纯数字返回 null。
  // 先查 weibo.com GET /ajax/statuses/show?id={mblogid}（A.6.3：与帖子在时间线的位置无关、一次请求）；
  // 它抛错（418 限流、帖子不可见等）时回落 m.weibo.cn /statuses/show（A.6.6：weibo.com 整站 418 时 m 站照常）。
  // m 站结果必须带 data.user.id 才采用（否则无法校验作者，不能 fail-open），否则抛 weibo.com 的原错误。
  // opts.onOwner({ uid, screenName })：作者校验通过、即将返回 mid 时调用一次，把已读到的博主信息交给调用方
  // （看板任务标题「@昵称 的一条微博」用，spec §10）。screen_name 缺失时 screenName 为 ''；作者对不上而中止时不调用；
  // 回调抛错只告警，不影响返回值。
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
      if (!d || !d.user || d.user.id == null) throw webErr;
      // data.mid / data.id 都是数字 mid；优先 mid，统一转字符串
      resp = { idstr: String(d.mid != null ? d.mid : d.id), user: { id: d.user.id, screen_name: d.user.screen_name } };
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
    if (postOwner && typeof opts.onOwner === 'function') {
      try { opts.onOwner({ uid: postOwner, screenName: user.screen_name ? String(user.screen_name) : '' }); }
      catch (e) { core.warn('resolveNumericMid: onOwner 回调出错（已忽略）', e); }
    }
    return mid;
  }

  // 双通道抓点赞者（docs/observations.md A.6.6）：
  //  1. 先走 m.weibo.cn（每页 50 条，~200 墙约 5 次请求；与 weibo.com 分开限流）。m 通道 throttle 不做 418 冷却
  //     （maxCooldowns:0），并且 m 通道的任何失败（418、通道无响应、HTTP 错、ok:0）都转成"限流"让 paginate
  //     返回已抓部分——m 只是加速/绕行通道，它的错误不该丢掉已抓到的人（审查 I3）。
  //  2. m 被"限流"、或 0 条但 total 不为 0（疑似降级响应，审查 I2）→ 回落 weibo.com（保留正常 418 冷却），
  //     与 m 已抓部分按"m 在前"取并集去重，按 max 截断。weibo.com 的非限流错误照常上抛（审查 M1，铁律 H5）。
  //  3. 用户中断（stopped）不回落；m 正常抓完不花 weibo.com 的请求额度。进度跨通道不回退（审查 M2）。
  //  opts.spec 存在时走旧的单通道路径（兼容旧调用与单测）。
  async function fetchPostLikers(numericMid, opts = {}) {
    const paginate = opts.paginate || core.paginate;
    const max = opts.max != null ? opts.max : core.LIMITS.LIKERS_DEFAULT_MAX;
    const onProgress = opts.onProgress;
    const base = { arg: numericMid, max, shouldStop: opts.shouldStop, onCooldown: opts.onCooldown };
    if (opts.spec) return paginate(opts.spec, { ...base, onProgress, throttle: opts.throttle });

    const mkThrottle = opts.throttleFactory || ((o) => core.createThrottle({ ...core.FETCH_PACING, ...o }));
    const mget = opts.mGet || core.mGet;
    const mFetch = async (path) => {
      try { return await mget(path); } catch (e) {
        if (e && (e.code === 'RATE_LIMITED' || e.code === 'STOPPED')) throw e;
        const wrapped = new core.RateLimitedError(`m.weibo.cn 通道失败：${(e && e.message) || e}`);
        wrapped.cause = e;
        throw wrapped;
      }
    };
    const mRes = await paginate(core.API_SPEC.postLikersM, {
      ...base, onProgress, fetchJson: mFetch,
      throttle: mkThrottle({ maxCooldowns: 0, shouldStop: opts.shouldStop }),
    });
    const suspiciousEmpty = mRes.ids.length === 0 && mRes.total !== 0 && mRes.endReason !== 'stopped';
    if (mRes.endReason !== 'ratelimited' && !suspiciousEmpty) return { ...mRes, channel: 'm' };
    core.warn(`fetchPostLikers: m.weibo.cn 通道未抓全（${mRes.endReason}，已抓 ${mRes.ids.length}），改走 weibo.com 补齐`, mRes.error && mRes.error.message);

    const mCount = mRes.ids.length;
    const webRes = await paginate(core.API_SPEC.postLikers, {
      ...base, fetchJson: opts.weiboGet,
      onProgress: onProgress && ((n, t) => onProgress(Math.min(max, Math.max(mCount, n)), t)),
      throttle: opts.throttle || mkThrottle({ shouldStop: opts.shouldStop, onCooldown: opts.onCooldown }),
    });
    if (!mCount) return { ...webRes, channel: 'web' };

    const ids = [];
    const seen = new Set();
    for (const id of [...mRes.ids, ...webRes.ids]) {
      if (ids.length >= max) break;
      if (!seen.has(id)) { seen.add(id); ids.push(id); }
    }
    const labels = new Map([...(mRes.labels || []), ...(webRes.labels || [])]);
    const total = webRes.total != null ? webRes.total : mRes.total;
    const endReason = ids.length >= max ? 'max' : webRes.endReason;
    if (onProgress) onProgress(ids.length, total);
    const out = { ids, labels, total, pages: (mRes.pages || 0) + (webRes.pages || 0), endReason,
      reachedWall: total != null && ids.length < total, channel: 'm+web' };
    if (endReason === 'ratelimited') out.error = webRes.error;
    return out;
  }

  const api = { fetchPostLikers, extractMblogidFromPost, extractPostPermalink, resolveNumericMid };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
