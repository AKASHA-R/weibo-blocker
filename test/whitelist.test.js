'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { buildMyWhitelist } = require('../whitelist.js');
const core = require('../core.js');

// 假 paginate：返回混了 number/string 的关注列表
const fakePaginate = async () => ({ ids: ['100', '200', '300'].map(String), total: 3, endReason: 'exhausted' });

test('白名单含我的全部关注（归一化字符串）', async () => {
  const wl = await buildMyWhitelist({ myUid: '999', paginate: fakePaginate, spec: {} });
  assert.ok(wl.has('100') && wl.has('200') && wl.has('300'));
});

test('白名单强制包含我自己（绝不拉黑自己）', async () => {
  const wl = await buildMyWhitelist({ myUid: '999', paginate: fakePaginate, spec: {} });
  assert.ok(wl.has('999'));
});

test('myUid 缺失时抛错，不返回空集合（防误伤）', async () => {
  await assert.rejects(() => buildMyWhitelist({ myUid: null, paginate: fakePaginate, spec: {} }), /myUid/);
});

test('number 型关注 id 也能被 string 型待查命中', async () => {
  const numPaginate = async () => ({ ids: [12345].map(String), total: 1, endReason: 'exhausted' });
  const wl = await buildMyWhitelist({ myUid: '999', paginate: numPaginate, spec: {} });
  assert.ok(wl.has('12345'));       // 待查方 normalizeUid(12345) === '12345'
});

test('buildMyWhitelist 把 shouldStop 透传给内部 paginate 调用（中断按钮才能接到这一步）', async () => {
  let seenOpts;
  const spyPaginate = async (spec, opts) => { seenOpts = opts; return { ids: [], total: 0, endReason: 'exhausted' }; };
  const shouldStop = () => false;
  await buildMyWhitelist({ myUid: '999', paginate: spyPaginate, spec: {}, shouldStop });
  assert.strictEqual(seenOpts.shouldStop, shouldStop);
});

test('buildMyWhitelist 内部 paginate 调用带上 max: WHITELIST_MAX（绝不能是 Infinity 的兜底上限）', async () => {
  let seenOpts;
  const spyPaginate = async (spec, opts) => { seenOpts = opts; return { ids: [], total: 0, endReason: 'exhausted' }; };
  await buildMyWhitelist({ myUid: '999', paginate: spyPaginate, spec: {} });
  assert.strictEqual(seenOpts.max, core.LIMITS.WHITELIST_MAX);
  assert.notStrictEqual(seenOpts.max, Infinity);
});

test('抓到 WHITELIST_MAX 上限也正常返回已抓到的这些人作为白名单，不报错（宁可不完整也不能卡死）', async () => {
  const cappedPaginate = async () => ({
    ids: ['1', '2', '3'], total: 999999, endReason: 'max', reachedWall: false,
  });
  const wl = await buildMyWhitelist({ myUid: '999', paginate: cappedPaginate, spec: {} });
  assert.ok(wl.has('1') && wl.has('2') && wl.has('3'));
  assert.ok(wl.has('999'));
});

// ── 2026-12-18 对抗审查 Critical：paginate 现在会返回部分结果（限流/中断），白名单不完整 = 已关注的人被拉黑 ──
function memStore() { const m = {}; return { m, get: async (k) => ({ [k]: m[k] }), set: async (o) => { Object.assign(m, o); } }; }
for (const endReason of ['ratelimited', 'stopped', 'hardcap']) {
  test(`白名单抓取 endReason=${endReason}（不完整）时必须中止抛错，且不写缓存`, async () => {
    const store = memStore();
    const partial = async () => ({ ids: ['100'], total: 300, endReason });
    await assert.rejects(() => buildMyWhitelist({ myUid: '999', paginate: partial, spec: {}, store }), /白名单/);
    assert.deepStrictEqual(Object.keys(store.m), [], '不完整的白名单不得被缓存 24 小时');
  });
}

test('白名单抓取完整（exhausted）时照常缓存', async () => {
  const store = memStore();
  await buildMyWhitelist({ myUid: '999', paginate: fakePaginate, spec: {}, store });
  assert.deepStrictEqual(Object.keys(store.m), ['wb_whitelist_999']);
});

// ── 2026-12-18 第二轮审查 A：本人关注列表没有平台墙，第 11 页偶然为空不能被当成"有墙"而只拿一部分 ──
test('buildMyWhitelist 调 paginate 时传 noWall: true（本人列表强制无墙模式）', async () => {
  let seenOpts;
  const spyPaginate = async (spec, opts) => { seenOpts = opts; return { ids: [], total: 0, endReason: 'exhausted' }; };
  await buildMyWhitelist({ myUid: '999', paginate: spyPaginate, spec: {} });
  assert.strictEqual(seenOpts.noWall, true);
});

test('buildMyWhitelist + 真 paginate：本人列表第 11 页为空、12–50 页有数据 → 白名单抓全 980 人', async () => {
  const fetchJson = async (url) => {
    const page = Number(new URL('https://x.com' + url).searchParams.get('page'));
    const users = [];
    if (page !== 11 && page <= 50) for (let i = 0; i < 20; i++) users.push({ id: page * 1000 + i });
    return { ok: 1, users, total_number: 1000 };
  };
  const spec = { url: (p) => `/f?page=${p}`, pageMode: 'page', initial: 1,
    list: (r) => r.users || [], uid: (u) => u.id, total: (r) => r.total_number, next: () => null };
  const throttle = core.createThrottle({ concurrency: 3, minIntervalMs: 0, sleep: async () => {}, now: () => 0 });
  const paginate = (s, o) => core.paginate(s, { ...o, fetchJson });
  const wl = await buildMyWhitelist({ myUid: '999', paginate, spec, throttle, store: memStore(), forceRefresh: true });
  assert.strictEqual(wl.size, 980 + 1);
  assert.ok(wl.has('50019') && wl.has('12000'));
});

// ── 第二轮审查 F：白名单抓取阶段 418 冷却也要能提示 UI；throttle 可注入 ──
test('buildMyWhitelist 透传 onCooldown 与 throttle 给 paginate', async () => {
  let seenOpts;
  const spyPaginate = async (spec, opts) => { seenOpts = opts; return { ids: [], total: 0, endReason: 'exhausted' }; };
  const onCooldown = () => {};
  const throttle = { run: async (fn) => fn() };
  await buildMyWhitelist({ myUid: '999', paginate: spyPaginate, spec: {}, onCooldown, throttle });
  assert.strictEqual(seenOpts.onCooldown, onCooldown);
  assert.strictEqual(seenOpts.throttle, throttle);
});
