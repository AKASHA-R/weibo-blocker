'use strict';
// 续抓记录：主页「一键抓取 TA 的受众」每个来源（TA 的关注 / 每条有赞帖子的点赞者）是否已抓完整，
// 供被限流 / 熔断打断后在 TA 主页「续抓」只抓没完成的来源。设计见
// docs/superpowers/specs/2026-12-19-dashboard-v2-and-resume-design.md §5.5。
// 本文件上半是纯状态迁移（不修改入参，返回新对象）；下半是后台服务包装。
//
// 归属：记录只由后台（background.js 经 importScripts 加载本文件）独占写入，本文件不进内容脚本列表；
// 内容脚本一律经 {type:'wb-sweep'} 消息读写（get / begin / mark），看板只读存储键，
// 「忽略」走 wb-dash 的 dismissSweep → 本服务的 dismiss。
//
// 存储：单键 wb_sweeps_${myUid} = { [targetUid]: Record }
//   Record = { v:1, targetUid, targetName, friendsCount, paths, createdAt, updatedAt,
//              sources:[{ key:'follows'|'likers:<mid>', kind, mid, mblogid, likes, status, fails }] }
//   status: 'pending' | 'done' | 'given-up'。超过 7 天（按 createdAt）的记录视为不存在，下次写入时顺带清掉。
(function (root) {
  const core = (typeof module !== 'undefined' && module.exports) ? require('./core.js') : root;
  const N = core.normalizeUid;

  const SWEEP_TTL_MS = 604800000;   // 7 天：帖子与点赞会变，过期记录不再续抓
  const MAX_FAILS = 2;              // 同一来源抓取抛错累计到这个数记 given-up（例如关注仅粉丝可见，重试也没用）
  const MAX_SOURCES = 201;          // 1 个关注来源 + SWEEP.N_MAX 条帖子
  const MAX_PATHS = 5;
  const LEN_NAME = 60;
  const LEN_ID = 40;
  const LEN_PATH = 200;
  const MBLOGID_RE = new RegExp(`^[A-Za-z0-9]{1,${LEN_ID}}$`);

  const isUid = (u) => /^\d+$/.test(u);
  const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const nonNegNum = (v) => {
    if (v == null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const cut = (v, len) => (v == null ? null : String(v).slice(0, len));

  function cleanPaths(list) {
    const out = [];
    for (const p of Array.isArray(list) ? list : []) {
      if (typeof p !== 'string' || !p.startsWith('/')) continue;
      const s = p.slice(0, LEN_PATH);
      if (!out.includes(s)) out.push(s);
      if (out.length >= MAX_PATHS) break;
    }
    return out;
  }

  // 单个来源：key 必须与 kind / mid 对得上，否则丢弃（返回 null）。
  // mid 决定续抓时抓哪条帖子的点赞者，只收原样的纯数字字符串（scanRecentPosts 产出的就是字符串；同 likers.js）：
  // 不强转（数组 / 带 toString 的对象 / 超过 2^53 已丢精度的数字都会变成别的帖子）、不 trim、超过 40 位不截断，一律丢弃。
  // mblogid 不参与抓取：只收 1–40 位字母数字的字符串，原样保存；不合规给 null，来源照留（2026-12-19 Task 4 审查，
  // 推翻 brief 的「mblogid 截断到 40」——记录里不能存一个与提交值不同的帖子 id）。
  function cleanSource(s) {
    if (!s || typeof s !== 'object' || typeof s.key !== 'string') return null;
    if (s.kind === 'follows' && s.key === 'follows') {
      return { key: 'follows', kind: 'follows', mid: null, mblogid: null, likes: null, status: 'pending', fails: 0 };
    }
    if (s.kind === 'likers') {
      const mid = s.mid;
      if (typeof mid !== 'string' || !/^\d+$/.test(mid) || mid.length > LEN_ID || s.key !== `likers:${mid}`) return null;
      const mblogid = (typeof s.mblogid === 'string' && MBLOGID_RE.test(s.mblogid)) ? s.mblogid : null;
      return { key: s.key, kind: 'likers', mid, mblogid, likes: nonNegNum(s.likes), status: 'pending', fails: 0 };
    }
    return null;
  }

  // 清洗内容脚本发来的 begin 记录：uid 归一化、来源去重 + 上限、字符串截断；来源一律从 pending / 0 开始
  function sanitizeRecord(raw, now) {
    if (!raw || typeof raw !== 'object') return null;
    const targetUid = N(raw.targetUid);
    if (!isUid(targetUid)) return null;
    const sources = [];
    const seen = new Set();
    for (const s of Array.isArray(raw.sources) ? raw.sources : []) {
      const c = cleanSource(s);
      if (!c || seen.has(c.key)) continue;
      seen.add(c.key);
      sources.push(c);
      if (sources.length >= MAX_SOURCES) break;
    }
    if (!sources.length) return null;
    return {
      v: 1, targetUid, targetName: raw.targetName == null ? null : cut(raw.targetName, LEN_NAME),
      friendsCount: nonNegNum(raw.friendsCount), paths: cleanPaths(raw.paths),
      createdAt: now, updatedAt: now, sources,
    };
  }

  function pendingSources(record) {
    if (!record || !Array.isArray(record.sources)) return [];
    return record.sources.filter((s) => s && s.status === 'pending');
  }

  function isUnfinished(record) {
    return pendingSources(record).length > 0;
  }

  // 存储里读出的记录是否可用：形状对、键与 targetUid 一致、未过期、还有 pending 来源
  function isLive(key, rec, now) {
    if (!rec || typeof rec !== 'object' || !Array.isArray(rec.sources)) return false;
    if (!isUid(key) || N(rec.targetUid) !== key) return false;
    if (!Number.isFinite(rec.createdAt) || now - rec.createdAt > SWEEP_TTL_MS) return false;
    return isUnfinished(rec);
  }

  // 去掉过期的、已完成的与坏数据；返回新对象（记录本身按引用保留）
  function liveRecords(map, now) {
    const out = {};
    if (!map || typeof map !== 'object') return out;
    for (const k of Object.keys(map)) if (isLive(k, map[k], now)) out[k] = map[k];
    return out;
  }

  // 新建 / 覆盖该目标的记录；paths 与旧记录取并集（新的在前，最多 5 个）。坏记录原样返回 map
  function beginRecord(map, raw, now) {
    const rec = sanitizeRecord(raw, now);
    const base = (map && typeof map === 'object') ? map : {};
    if (!rec) return map;
    const old = hasOwn(base, rec.targetUid) ? base[rec.targetUid] : null;
    if (old && Array.isArray(old.paths)) rec.paths = cleanPaths(rec.paths.concat(old.paths));
    return { ...base, [rec.targetUid]: rec };
  }

  // 更新来源状态：只动 pending 的来源（done / given-up 不会被改回）。
  // done → done；error → fails+1，累计到 MAX_FAILS 记 given-up。未知 key / result 忽略。
  // 记录不存在时什么都不做（不复活已被忽略的记录）；没有 pending 来源后删掉该目标。
  // 没有任何改动时原样返回 map。
  function markSources(map, targetUid, updates, now) {
    const u = N(targetUid);
    if (!map || typeof map !== 'object' || !u || !hasOwn(map, u) || !Array.isArray(updates)) return map;
    const rec = map[u];
    if (!rec || !Array.isArray(rec.sources)) return map;
    const sources = rec.sources.slice();
    let changed = false;
    for (const up of updates) {
      if (!up || (up.result !== 'done' && up.result !== 'error')) continue;
      const i = sources.findIndex((s) => s && s.key === up.key);
      if (i < 0 || sources[i].status !== 'pending') continue;
      const s = sources[i];
      if (up.result === 'done') {
        sources[i] = { ...s, status: 'done' };
      } else {
        const fails = (Number.isFinite(s.fails) ? s.fails : 0) + 1;
        sources[i] = { ...s, fails, status: fails >= MAX_FAILS ? 'given-up' : 'pending' };
      }
      changed = true;
    }
    if (!changed) return map;
    const next = { ...map };
    const updated = { ...rec, sources, updatedAt: now };
    if (isUnfinished(updated)) next[u] = updated;
    else delete next[u];
    return next;
  }

  function dismissRecord(map, targetUid) {
    const u = N(targetUid);
    if (!map || typeof map !== 'object' || !u || !hasOwn(map, u)) return map;
    const next = { ...map };
    delete next[u];
    return next;
  }

  // ── 后台服务（本文件下半）─────────────────────────────────
  // 只在扩展后台实例化一份。同一账号的读写串行处理（照 tasklog.js 的 serial），
  // 内容脚本的 begin / mark 与看板的 dismiss 因此不会互相覆盖。

  const sweepKey = (myUid) => `wb_sweeps_${myUid}`;

  function createSweepLog(opts) {
    const store = opts.store;
    const warn = opts.warn || ((...a) => console.warn(...a));
    const clock = opts.now || (() => Date.now());
    const chains = new Map();   // myUid -> Promise

    function serial(myUid, fn) {
      const prev = chains.get(myUid) || Promise.resolve();
      const run = prev.then(fn, fn);
      chains.set(myUid, run.catch(() => {}));
      return run;
    }

    async function load(myUid) {
      const k = sweepKey(myUid);
      const v = ((await store.get(k)) || {})[k];
      return (v && typeof v === 'object') ? v : {};
    }
    async function save(myUid, map) {
      await store.set({ [sweepKey(myUid)]: map });
    }
    const sameKeys = (a, b) => Object.keys(a).length === Object.keys(b).length;

    function fail(e) {
      warn('续抓记录读写失败', e);
      return { error: String((e && e.message) || e) };
    }

    function handle(msg) {
      try {
        const op = msg && msg.op;
        if (op !== 'get' && op !== 'begin' && op !== 'mark') return Promise.resolve({ error: `未知操作：${op}` });
        const myUid = N(msg.myUid);
        if (!myUid) return Promise.resolve({ error: 'myUid 为空' });
        if (op === 'mark' && !N(msg.targetUid)) return Promise.resolve({ error: 'targetUid 为空' });
        return serial(myUid, async () => {
          const now = clock();
          const stored = await load(myUid);
          const live = liveRecords(stored, now);
          if (op === 'get') return { records: live };
          if (op === 'begin') {
            const next = beginRecord(live, msg.record, now);
            if (next === live) return { error: '续抓记录无效' };
            await save(myUid, next);
            return { ok: true };
          }
          const targetUid = N(msg.targetUid);
          const next = markSources(live, targetUid, msg.updates, now);
          // 有改动，或存储里有过期 / 坏记录可清时才写
          if (next !== live || !sameKeys(live, stored)) await save(myUid, next);
          return { ok: true, finished: !hasOwn(next, targetUid) };
        }).catch(fail);
      } catch (e) {
        return Promise.resolve(fail(e));
      }
    }

    // 看板「忽略」（wb-dash dismissSweep）：从该账号的记录里删掉这一个目标
    function dismiss(myUid, targetUid) {
      const u = N(myUid);
      const t = N(targetUid);
      if (!u) return Promise.resolve({ error: 'myUid 为空' });
      if (!t) return Promise.resolve({ error: 'targetUid 为空' });
      return serial(u, async () => {
        const stored = await load(u);
        const live = liveRecords(stored, clock());
        const next = dismissRecord(live, t);
        if (next !== live || !sameKeys(live, stored)) await save(u, next);
        return { ok: true };
      }).catch(fail);
    }

    return { handle, dismiss };
  }

  const api = {
    SWEEP_TTL_MS, MAX_FAILS, MAX_SOURCES,
    sanitizeRecord, liveRecords, beginRecord, markSources, dismissRecord, pendingSources, isUnfinished,
    createSweepLog,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : (typeof self !== 'undefined' ? (self.WB = self.WB || {}) : {}));
