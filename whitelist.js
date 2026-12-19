'use strict';
(function (root) {
  const core = (typeof module !== 'undefined' && module.exports) ? require('./core.js') : root;
  const N = core.normalizeUid;
  const WHITELIST_MAX = core.LIMITS.WHITELIST_MAX;

  function _store(opts) {
    if (opts && opts.store) return opts.store;
    // 扩展重载后，旧页面上残留的内容脚本 chrome.runtime.id 为空、storage 调用失败——以前被吞成"没缓存"，
    // 于是每次都静默全量重抓且永远写不进缓存。这里显式识别出来，交给 _tryCache 报"请刷新页面"。
    if (typeof chrome !== 'undefined' && !(chrome.runtime && chrome.runtime.id)) {
      throw new Error('Extension context invalidated');
    }
    return {
      get: (k) => new Promise((r) => chrome.storage.local.get(k, r)),
      set: (o) => new Promise((r) => chrome.storage.local.set(o, r)),
    };
  }
  const _key = (myUid) => `wb_whitelist_${myUid}`;

  // 缓存策略（2026-12-19，用户反馈"每次拉黑都重抓白名单"）：
  //  - 全量抓一次后长期保留，记录 ts（全量时间）、checkedAt（最近一次校验通过）、total（全量那次的 total_number）。
  //  - checkedAt 在 WL_FRESH_MS 内：零请求直接用（连续拉黑多条微博）。
  //  - 否则若 ts 在 WL_MAX_AGE_MS 内：只拉"我的关注"第 1 页（1 次请求）校验——total_number 与全量时一致
  //    且第 1 页每个人都已在缓存里 → 复用；任一不符 → 全量。比对的是"全量那次的 total_number"而不是缓存人数，
  //    因为 total_number 与实际能翻到的人数常有出入（observations A.6.2 表），拿人数比会永远对不上。
  //  - 不依赖"关注列表按关注时间倒序"这一未经实测的假设：只靠总数变化就能抓住单纯新增/取关；
  //    若真是倒序，第 1 页比对还能抓住"关注一个+取关一个"。剩余漏网（总数不变且新关注不在第 1 页）靠 7 天强制全量 + 审核弹窗兜底。
  //  - 校验请求本身失败（418 等）：全量不足 24h 沿用缓存（与旧的 24h TTL 语义持平，不退化），否则走全量。
  const WL_FRESH_MS = 10 * 60 * 1000;
  const WL_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
  const WL_LEGACY_TTL_MS = 24 * 3600 * 1000;
  // strict（后台队列执行器用，2026-12-19 对抗审查）：执行器拉黑没有人工审核兜底，所以
  //  - 校验请求失败（418/网络）直接抛错让执行器暂停，不沿用旧缓存，也不在限流墙上硬跑全量；
  //  - 全量最长 WL_STRICT_MAX_AGE_MS（24h）：把"关注一个+取关一个、新关注不在第 1 页"的漏网窗口从 7 天缩到 1 天；
  //  - 旧格式（无 total）一律全量。
  const WL_STRICT_MAX_AGE_MS = 24 * 3600 * 1000;

  async function saveWhitelistCache(myUid, set, opts) {
    const store = _store(opts);
    const now = Date.now();
    const rec = { ts: now, checkedAt: now, ids: Array.from(set) };
    if (opts && Number.isFinite(opts.total)) rec.total = opts.total;
    await store.set({ [_key(myUid)]: rec });
  }
  async function _readRecord(myUid, opts) {
    const store = _store(opts);
    return (await store.get(_key(myUid)))[_key(myUid)] || null;
  }
  async function getCachedWhitelist(myUid, opts) {
    const ttlMs = (opts && opts.ttlMs != null) ? opts.ttlMs : WL_LEGACY_TTL_MS;
    const rec = await _readRecord(myUid, opts);
    if (!rec || (Date.now() - rec.ts) > ttlMs) return null;
    return new Set(rec.ids);
  }
  const _isContextGone = (e) => /Extension context invalidated/i.test(String(e && e.message));

  // 返回 Set（命中）或 null（需要全量）
  async function _tryCache(self, opts) {
    let rec;
    try { rec = await _readRecord(self, opts); } catch (e) {
      if (_isContextGone(e)) throw new Error('插件已更新或重载，本页面上的旧脚本已失效：请刷新本页面后再试');
      return null;
    }
    if (!rec || !Array.isArray(rec.ids)) return null;
    const now = Date.now();
    const fullAge = now - rec.ts;
    const set = new Set(rec.ids.map(N));
    const report = (source) => { if (opts.onSource) opts.onSource({ source, size: set.size + (set.has(self) ? 0 : 1), fullAgeMs: fullAge }); };
    const strict = !!opts.strict;
    if (!Number.isFinite(rec.total)) {             // 旧格式（无 total）：保持旧的 24h 语义（strict 一律全量）
      if (!strict && fullAge <= WL_LEGACY_TTL_MS) { report('cache'); return set; }
      return null;
    }
    if (fullAge > (strict ? WL_STRICT_MAX_AGE_MS : WL_MAX_AGE_MS)) return null;
    if (now - (rec.checkedAt || rec.ts) <= WL_FRESH_MS) { report('cache'); return set; }

    const fetchJson = opts.fetchJson || core.weiboGet;
    let resp;
    try { resp = await fetchJson(opts.spec.url(1, self)); } catch (e) {
      if (strict) {
        const err = new Error(`白名单校验请求失败（${(e && e.message) || e}），为防误伤已停止，请稍后再继续`);
        err.code = e && e.code; err.cause = e;
        throw err;
      }
      if (fullAge <= WL_LEGACY_TTL_MS) { report('cache'); return set; }
      return null;
    }
    const total = opts.spec.total(resp);
    const head = (opts.spec.list(resp) || []).map((u) => N(opts.spec.uid(u)));
    // total_number 统一按数值比（paginate 存的是 Number(t)；接口若返回字符串，!== 会让每次校验都判不一致退回全量）
    if (Number(total) !== Number(rec.total) || !head.every((id) => set.has(id))) return null;
    try { await _store(opts).set({ [_key(self)]: { ...rec, checkedAt: now } }); } catch (e) { /* 写失败只影响下次多校验一次 */ }
    report('verified');
    return set;
  }

  // 依赖注入：paginate/spec 由调用方传入（浏览器传 WB.paginate/WB.API_SPEC.following）
  async function buildMyWhitelist(opts) {
    const { myUid, paginate, spec, onProgress, shouldStop } = opts;
    const self = N(myUid);
    if (!self) throw new Error('无法获取我的 UID（myUid 为空），拒绝构建空白名单以防误伤');

    if (!opts.forceRefresh) {
      const cached = await _tryCache(self, opts);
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
    // total 只在完整抓取（exhausted）时记录；'max' 截断的结果不能参与"总数一致即复用"的校验。
    const total = (res.endReason === 'exhausted' && Number.isFinite(res.total)) ? res.total : undefined;
    await saveWhitelistCache(self, set, { ...opts, total }).catch(() => {});
    if (opts.onSource) opts.onSource({ source: 'full', size: set.size, fullAgeMs: 0 });
    return set;
  }

  const api = { buildMyWhitelist, getCachedWhitelist, saveWhitelistCache, WL_FRESH_MS, WL_MAX_AGE_MS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
