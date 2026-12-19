'use strict';
(function (root) {
  const core = (typeof module !== 'undefined' && module.exports) ? require('./core.js') : root;
  const N = core.normalizeUid;
  const WHITELIST_MAX = core.LIMITS.WHITELIST_MAX;

  function _store(opts) {
    if (opts && opts.store) return opts.store;
    return {
      get: (k) => new Promise((r) => chrome.storage.local.get(k, r)),
      set: (o) => new Promise((r) => chrome.storage.local.set(o, r)),
    };
  }
  const _key = (myUid) => `wb_whitelist_${myUid}`;

  async function saveWhitelistCache(myUid, set, opts) {
    const store = _store(opts);
    await store.set({ [_key(myUid)]: { ts: Date.now(), ids: Array.from(set) } });
  }
  async function getCachedWhitelist(myUid, opts) {
    const store = _store(opts);
    const ttlMs = (opts && opts.ttlMs != null) ? opts.ttlMs : 24 * 3600 * 1000;
    const rec = (await store.get(_key(myUid)))[_key(myUid)];
    if (!rec || (Date.now() - rec.ts) > ttlMs) return null;
    return new Set(rec.ids);
  }

  // 依赖注入：paginate/spec 由调用方传入（浏览器传 WB.paginate/WB.API_SPEC.following）
  async function buildMyWhitelist(opts) {
    const { myUid, paginate, spec, onProgress, shouldStop } = opts;
    const self = N(myUid);
    if (!self) throw new Error('无法获取我的 UID（myUid 为空），拒绝构建空白名单以防误伤');

    if (!opts.forceRefresh) {
      const cached = await getCachedWhitelist(self, opts).catch(() => null);
      if (cached) { cached.add(self); return cached; }
    }

    // max: WHITELIST_MAX 是绝不能是 Infinity 的最后一道防线（本人关注数极大时也不能卡死，
    // 宁可白名单不完整也要正常返回）；shouldStop 透传给中断按钮，让用户能在这一步就喊停。
    // noWall：本人关注列表没有平台墙（A.6.2 的墙只对非本人生效）。不传的话第 11 页偶然为空会被误判
    // "有墙"→只抓到一部分却报 exhausted，绕过下面的完整性检查（第二轮审查 A）。
    // onCooldown/throttle 透传：抓取阶段 418 冷却时 UI 能显示倒计时，测试/调用方可注入 throttle（第二轮审查 F）。
    const res = await paginate(spec, {
      arg: self, onProgress, shouldStop, max: WHITELIST_MAX, noWall: true,
      onCooldown: opts.onCooldown, throttle: opts.throttle,
    });
    // 2026-12-18：paginate 遇限流/中断/硬顶会返回"部分结果"而不是抛错。白名单不完整 = 我关注的人
    // 会被当成陌生人拉黑，而且会被缓存 24 小时——所以这里必须中止，且绝不写缓存。
    // 'max'（达 WHITELIST_MAX）是既有的已知权衡（宁可不全也不能卡死），保持原行为。
    if (res.endReason === 'ratelimited' || res.endReason === 'stopped' || res.endReason === 'hardcap') {
      const why = { ratelimited: '触发微博限流', stopped: '被中断', hardcap: '翻页达到硬性上限' }[res.endReason];
      throw new Error(`白名单（我的关注）${why}，只拉到 ${res.ids.length} 人，不完整，已中止以防误伤你关注的人；请稍后重试`);
    }
    const { ids } = res;
    const set = new Set(ids.map(N));
    set.add(self);   // 防御性：绝不拉黑自己
    await saveWhitelistCache(self, set, opts).catch(() => {});
    return set;
  }

  const api = { buildMyWhitelist, getCachedWhitelist, saveWhitelistCache };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
