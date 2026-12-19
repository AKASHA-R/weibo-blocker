'use strict';
(function (root) {
  const core = (typeof module !== 'undefined' && module.exports) ? require('./core.js') : root;
  const N = core.normalizeUid;

  // 本地记录"我已拉黑过谁"，供审核名单排除、避免重复请求。
  // 存储：chrome.storage.local 键 `wb_blocked_${myUid}`，值 {uid: 写入时间戳}；超过 ttlMs（默认 30 天）视为不存在。
  const DEFAULT_TTL_MS = 30 * 24 * 3600 * 1000;

  function _store(opts) {
    if (opts && opts.store) return opts.store;
    return {
      get: (k) => new Promise((r) => chrome.storage.local.get(k, r)),
      set: (o) => new Promise((r) => chrome.storage.local.set(o, r)),
    };
  }
  const _key = (myUid) => `wb_blocked_${myUid}`;
  const _now = (opts) => ((opts && opts.now) ? opts.now() : Date.now());
  const _ttl = (opts) => ((opts && opts.ttlMs != null) ? opts.ttlMs : DEFAULT_TTL_MS);

  // 读出并丢弃过期/坏条目，返回 {uid: ts} 的干净副本
  async function _readFresh(store, key, now, ttlMs) {
    const rec = (await store.get(key))[key];
    const out = {};
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return out;
    for (const [uid, ts] of Object.entries(rec)) {
      if (typeof ts === 'number' && (now - ts) <= ttlMs) out[uid] = ts;
    }
    return out;
  }

  async function getBlockedCache(myUid, opts) {
    const self = N(myUid);
    if (!self) return new Set();
    const fresh = await _readFresh(_store(opts), _key(self), _now(opts), _ttl(opts));
    return new Set(Object.keys(fresh));
  }

  // 合并写入：保留未过期的已有条目，ids 的 ts 刷新为 now；顺带清掉过期条目
  async function addToBlockedCache(myUid, ids, opts) {
    const self = N(myUid);
    if (!self) throw new Error('addToBlockedCache 需要 myUid，拒绝写入无主缓存');
    const store = _store(opts);
    const now = _now(opts);
    const merged = await _readFresh(store, _key(self), now, _ttl(opts));
    for (const id of ids || []) {
      const u = N(id);
      if (u) merged[u] = now;
    }
    await store.set({ [_key(self)]: merged });
  }

  const api = { getBlockedCache, addToBlockedCache };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
