'use strict';
(function (root) {
  const N = (typeof module !== 'undefined' && module.exports)
    ? require('./core.js').normalizeUid
    : (root.normalizeUid);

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
    const { myUid, paginate, spec, onProgress } = opts;
    const self = N(myUid);
    if (!self) throw new Error('无法获取我的 UID（myUid 为空），拒绝构建空白名单以防误伤');

    if (!opts.forceRefresh) {
      const cached = await getCachedWhitelist(self, opts).catch(() => null);
      if (cached) { cached.add(self); return cached; }
    }

    const { ids } = await paginate(spec, { arg: self, onProgress });
    const set = new Set(ids.map(N));
    set.add(self);   // 防御性：绝不拉黑自己
    await saveWhitelistCache(self, set, opts).catch(() => {});
    return set;
  }

  const api = { buildMyWhitelist, getCachedWhitelist, saveWhitelistCache };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
