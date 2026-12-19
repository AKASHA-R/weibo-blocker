'use strict';
// 白名单增量校验（2026-12-19）：缓存长期保留，复用前只拉"我的关注"第 1 页做 1 次校验，
// total_number 不变且第 1 页的人全在缓存里 → 复用；否则全量重拉。
const test = require('node:test');
const assert = require('node:assert');
const { buildMyWhitelist, saveWhitelistCache, WL_FRESH_MS, WL_MAX_AGE_MS } = require('../whitelist.js');

const HOUR = 3600 * 1000;
function memStore() {
  const db = {};
  return { db, get: async (k) => ({ [k]: db[k] }), set: async (o) => { Object.assign(db, o); } };
}
const SPEC = { url: (page, uid) => `/friends?uid=${uid}&page=${page}`, list: (r) => r.users, uid: (u) => u.id, total: (r) => r.total_number };
const ALL = Array.from({ length: 60 }, (_, i) => String(1000 + i));

// 预置一条"全量抓取于 ageMs 之前"的缓存（新格式带 total）
function seed(store, { ageMs, ids = ALL, total = 60, checkedAgoMs }) {
  const now = Date.now();
  store.db.wb_whitelist_999 = { ts: now - ageMs, checkedAt: now - (checkedAgoMs ?? ageMs), ids, total };
}
function fetchSpy(page1Ids, total) {
  const calls = [];
  const fn = async (path) => { calls.push(path); return { users: page1Ids.map((id) => ({ id: Number(id) })), total_number: total }; };
  return { fn, calls };
}
function paginateSpy(ids = ['7', '8'], total = 2) {
  const s = { called: 0 };
  s.fn = async () => { s.called++; return { ids, total, endReason: 'exhausted' }; };
  return s;
}

test('导出常量：10 分钟内免校验、7 天强制全量', () => {
  assert.strictEqual(WL_FRESH_MS, 10 * 60 * 1000);
  assert.strictEqual(WL_MAX_AGE_MS, 7 * 24 * HOUR);
});

test('刚校验过（10 分钟内）：零请求直接用缓存', async () => {
  const store = memStore(); seed(store, { ageMs: 2 * HOUR, checkedAgoMs: 60 * 1000 });
  const f = fetchSpy([], 0); const p = paginateSpy();
  const wl = await buildMyWhitelist({ myUid: '999', spec: SPEC, store, fetchJson: f.fn, paginate: p.fn });
  assert.strictEqual(f.calls.length, 0); assert.strictEqual(p.called, 0);
  assert.ok(wl.has('1000') && wl.has('999'));
});

test('缓存 3 天、总数和第 1 页都对得上：只发 1 次请求，不全量', async () => {
  const store = memStore(); seed(store, { ageMs: 72 * HOUR });
  const f = fetchSpy(ALL.slice(0, 20), 60); const p = paginateSpy();
  const sources = [];
  const wl = await buildMyWhitelist({ myUid: '999', spec: SPEC, store, fetchJson: f.fn, paginate: p.fn, onSource: (s) => sources.push(s) });
  assert.deepStrictEqual(f.calls, ['/friends?uid=999&page=1']);
  assert.strictEqual(p.called, 0);
  assert.strictEqual(wl.size, 61);
  assert.strictEqual(sources[0].source, 'verified');
  // 校验时间被刷新，下一次 10 分钟内零请求
  assert.ok(Date.now() - store.db.wb_whitelist_999.checkedAt < 5000);
  assert.ok(Date.now() - store.db.wb_whitelist_999.ts > 71 * HOUR, '全量时间 ts 不能被校验刷新（7 天兜底靠它）');
});

test('总数变了（新关注/取关）：全量重拉并覆盖缓存', async () => {
  const store = memStore(); seed(store, { ageMs: 2 * HOUR });
  const f = fetchSpy(ALL.slice(0, 20), 61); const p = paginateSpy(['7', '8'], 2);
  const wl = await buildMyWhitelist({ myUid: '999', spec: SPEC, store, fetchJson: f.fn, paginate: p.fn });
  assert.strictEqual(p.called, 1);
  assert.ok(wl.has('7') && !wl.has('1000'));
  assert.strictEqual(store.db.wb_whitelist_999.total, 2);
});

test('总数没变但第 1 页出现缓存里没有的人（关注一个+取关一个）：全量重拉', async () => {
  const store = memStore(); seed(store, { ageMs: 2 * HOUR });
  const f = fetchSpy(['5555', ...ALL.slice(0, 19)], 60); const p = paginateSpy();
  await buildMyWhitelist({ myUid: '999', spec: SPEC, store, fetchJson: f.fn, paginate: p.fn });
  assert.strictEqual(p.called, 1);
});

test('超过 7 天：不校验，直接全量', async () => {
  const store = memStore(); seed(store, { ageMs: 8 * 24 * HOUR });
  const f = fetchSpy(ALL.slice(0, 20), 60); const p = paginateSpy();
  await buildMyWhitelist({ myUid: '999', spec: SPEC, store, fetchJson: f.fn, paginate: p.fn });
  assert.strictEqual(f.calls.length, 0); assert.strictEqual(p.called, 1);
});

test('校验请求失败（如 418）且全量不足 24 小时：沿用缓存（不劣于旧的 24h 行为）', async () => {
  const store = memStore(); seed(store, { ageMs: 5 * HOUR });
  const p = paginateSpy();
  const wl = await buildMyWhitelist({ myUid: '999', spec: SPEC, store, paginate: p.fn,
    fetchJson: async () => { const e = new Error('418'); e.code = 'RATE_LIMITED'; throw e; } });
  assert.strictEqual(p.called, 0); assert.ok(wl.has('1000'));
});

test('校验请求失败且全量超过 24 小时：走全量（不拿旧数据冒险）', async () => {
  const store = memStore(); seed(store, { ageMs: 30 * HOUR });
  const p = paginateSpy();
  await buildMyWhitelist({ myUid: '999', spec: SPEC, store, paginate: p.fn, fetchJson: async () => { throw new Error('x'); } });
  assert.strictEqual(p.called, 1);
});

test('校验响应没有 total_number：视为对不上，全量', async () => {
  const store = memStore(); seed(store, { ageMs: 2 * HOUR });
  const p = paginateSpy();
  await buildMyWhitelist({ myUid: '999', spec: SPEC, store, paginate: p.fn,
    fetchJson: async () => ({ users: ALL.slice(0, 20).map((id) => ({ id })) }) });
  assert.strictEqual(p.called, 1);
});

test('旧格式缓存（无 total）且不足 24h：按旧语义直接用，零请求', async () => {
  const store = memStore();
  await saveWhitelistCache('999', new Set(['1', '2']), { store });   // 旧签名不带 total
  delete store.db.wb_whitelist_999.total; delete store.db.wb_whitelist_999.checkedAt;
  store.db.wb_whitelist_999.ts = Date.now() - 2 * HOUR;
  const f = fetchSpy([], 0); const p = paginateSpy();
  const wl = await buildMyWhitelist({ myUid: '999', spec: SPEC, store, fetchJson: f.fn, paginate: p.fn });
  assert.strictEqual(f.calls.length + p.called, 0); assert.ok(wl.has('1'));
});

test('旧格式缓存超过 24h：全量，并写入带 total 的新格式', async () => {
  const store = memStore();
  store.db.wb_whitelist_999 = { ts: Date.now() - 30 * HOUR, ids: ['1'] };
  const p = paginateSpy(['7'], 1);
  await buildMyWhitelist({ myUid: '999', spec: SPEC, store, fetchJson: async () => { throw new Error('不该校验'); }, paginate: p.fn });
  assert.strictEqual(p.called, 1);
  assert.strictEqual(store.db.wb_whitelist_999.total, 1);
});

test('全量结果 endReason=max（达 WHITELIST_MAX，不完整）：不写 total，下次不能靠校验复用', async () => {
  const store = memStore();
  const p = { fn: async () => ({ ids: ['1', '2'], total: 99999, endReason: 'max' }) };
  await buildMyWhitelist({ myUid: '999', spec: SPEC, store, paginate: p.fn });
  assert.strictEqual(store.db.wb_whitelist_999.total, undefined);
});

test('全量抓取 onSource 报 full；缓存直用报 cache', async () => {
  const store = memStore(); const sources = [];
  await buildMyWhitelist({ myUid: '999', spec: SPEC, store, paginate: paginateSpy().fn, onSource: (s) => sources.push(s.source) });
  await buildMyWhitelist({ myUid: '999', spec: SPEC, store, paginate: paginateSpy().fn, onSource: (s) => sources.push(s.source) });
  assert.deepStrictEqual(sources, ['full', 'cache']);
});

test('扩展被重载（Extension context invalidated）：明确报错让用户刷新页面，不静默全量', async () => {
  const p = paginateSpy();
  const store = { get: async () => { throw new Error('Extension context invalidated.'); }, set: async () => {} };
  await assert.rejects(() => buildMyWhitelist({ myUid: '999', spec: SPEC, store, paginate: p.fn }), /刷新/);
  assert.strictEqual(p.called, 0);
});

test('旧页面残留脚本（chrome.runtime.id 为空）：报"刷新页面"，不静默全量', async () => {
  const p = paginateSpy();
  global.chrome = { runtime: {}, storage: { local: { get: () => { throw new TypeError('x'); } } } };
  try {
    await assert.rejects(() => buildMyWhitelist({ myUid: '999', spec: SPEC, paginate: p.fn }), /刷新/);
    assert.strictEqual(p.called, 0);
  } finally { delete global.chrome; }
});

// ── strict 模式（2026-12-19，后台队列执行器用）：执行器拉黑时没有人工审核兜底，
// 校验失败不能沿用旧缓存（fail-closed），全量最长 24 小时（"关注一个+取关一个"的漏网窗口从 7 天缩到 1 天）。
test('strict：校验请求失败（418 等）直接抛错，不沿用缓存、也不退回全量', async () => {
  const store = memStore(); seed(store, { ageMs: 2 * HOUR, checkedAgoMs: HOUR });
  const p = paginateSpy();
  const boom = async () => { const e = new Error('接口限流 HTTP 418'); e.code = 'RATE_LIMITED'; throw e; };
  await assert.rejects(buildMyWhitelist({ myUid: '999', spec: SPEC, store, fetchJson: boom, paginate: p.fn, strict: true }), /白名单校验/);
  assert.strictEqual(p.called, 0);
});
test('strict：全量超过 24 小时即使刚校验过也全量', async () => {
  const store = memStore(); seed(store, { ageMs: 25 * HOUR, checkedAgoMs: 60 * 1000 });
  const f = fetchSpy(ALL.slice(0, 20), 60); const p = paginateSpy();
  await buildMyWhitelist({ myUid: '999', spec: SPEC, store, fetchJson: f.fn, paginate: p.fn, strict: true });
  assert.strictEqual(p.called, 1);
});
test('strict：旧格式缓存（无 total）一律全量', async () => {
  const store = memStore(); const now = Date.now();
  store.db.wb_whitelist_999 = { ts: now - HOUR, ids: ALL };
  const p = paginateSpy();
  await buildMyWhitelist({ myUid: '999', spec: SPEC, store, fetchJson: fetchSpy([], 60).fn, paginate: p.fn, strict: true });
  assert.strictEqual(p.called, 1);
});
test('strict：24 小时内、校验一致 → 1 次请求复用', async () => {
  const store = memStore(); seed(store, { ageMs: 20 * HOUR, checkedAgoMs: HOUR });
  const f = fetchSpy(ALL.slice(0, 20), 60); const p = paginateSpy();
  const wl = await buildMyWhitelist({ myUid: '999', spec: SPEC, store, fetchJson: f.fn, paginate: p.fn, strict: true });
  assert.strictEqual(f.calls.length, 1); assert.strictEqual(p.called, 0); assert.ok(wl.has('1000'));
});
test('total_number 以字符串返回也按数值比较（不因类型不同每次退回全量）', async () => {
  const store = memStore(); seed(store, { ageMs: 2 * HOUR, checkedAgoMs: HOUR });
  const f = fetchSpy(ALL.slice(0, 20), '60'); const p = paginateSpy();
  await buildMyWhitelist({ myUid: '999', spec: SPEC, store, fetchJson: f.fn, paginate: p.fn });
  assert.strictEqual(p.called, 0);
});
