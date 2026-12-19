'use strict';
// 主页一键抓取：挑帖 / 扫描 / 估算（docs/superpowers/plans/2026-12-19-profile-sweep.md Task 1）。
// fixture 形状照 docs/observations.md A.6.8：resp.data.list[] = {id, idstr, mblogid, attitudes_count, isTop, retweeted_status, user:{id(number)}}。
const test = require('node:test');
const assert = require('node:assert');
const core = require('../core.js');
const { pickPosts, resolveSweepN, scanRecentPosts, estimateSweep } = require('../likers.js');

const U = '8100000004';      // 「示例博主丙」（A.6.8）
const OTHER = '1111111111';  // TA 赞过的别人的帖子的作者

function post(idstr, uid, likes, extra = {}) {
  const item = {
    id: Number(idstr), idstr: String(idstr), mblogid: 'M' + idstr, attitudes_count: likes,
    user: { id: Number(uid) },
  };
  if (extra.isTop) item.isTop = 1;
  if (extra.repost) item.retweeted_status = { idstr: '999' };
  if (extra.title) item.title = { text: extra.title };
  return item;
}

function page(list) {
  return { ok: 1, data: { list, since_id: 'x', total: 3100 } };
}

// pages[i] = 第 i+1 页的 list；超出的页返回空 list。fail(p, nth) 可让某页抛错。
function pagedGet(pages, fail) {
  const calls = [];
  const hits = new Map();
  const get = async (path) => {
    calls.push(path);
    const p = Number(path.match(/[?&]page=(\d+)/)[1]);
    const nth = (hits.get(p) || 0) + 1;
    hits.set(p, nth);
    if (fail) { const e = fail(p, nth); if (e) throw e; }
    return page(pages[p - 1] || []);
  };
  return { calls, get, pageOf: (c) => Number(c.match(/[?&]page=(\d+)/)[1]) };
}

const passThrough = { run: (fn) => fn() };

// 每页 count 条本人帖，mid 从 base 起连续编号
function ownPage(base, count, likes = 0) {
  return Array.from({ length: count }, (_, i) => post(String(base + i), U, likes));
}

// ── API_SPEC.userPosts ───────────────────────────────────────
test('API_SPEC.userPosts：mymblog 端点与 list 取法（A.6.8）', () => {
  const spec = core.API_SPEC.userPosts;
  assert.strictEqual(spec.url(3, U), `/ajax/statuses/mymblog?uid=${U}&page=3&feature=0`);
  const list = [post('1', U, 0)];
  assert.strictEqual(spec.list(page(list)), list);
  assert.deepStrictEqual(spec.list({ ok: 1, data: {} }), []);
  assert.deepStrictEqual(spec.list({ ok: 1, data: { list: 'x' } }), []);
  assert.deepStrictEqual(spec.list(null), []);
});

// ── pickPosts ───────────────────────────────────────────────
test('pickPosts 丢弃他人帖（含置顶与高赞）', () => {
  const items = [post('1', U, 1570, { isTop: true }), post('2', OTHER, 690), post('3', OTHER, 5, { isTop: true }), post('4', U, 0)];
  const r = pickPosts(items, U, 50);
  assert.deepStrictEqual(r.own.map((p) => p.mid), ['1', '4']);
  assert.deepStrictEqual(r.picked.map((p) => p.mid), ['1']);
});

test('pickPosts：Post 字段形状（mid/mblogid/likes/isTop/isRepost）', () => {
  const r = pickPosts([post('10', U, 7, { isTop: true }), post('11', U, 3, { repost: true })], U, 50);
  assert.deepStrictEqual(r.own, [
    { mid: '10', mblogid: 'M10', likes: 7, isTop: true, isRepost: false },
    { mid: '11', mblogid: 'M11', likes: 3, isTop: false, isRepost: true },
  ]);
});

test('pickPosts：前 n 条之外的置顶帖仍纳入；按 idstr 去重；picked 按点赞降序且稳定', () => {
  const items = [
    post('1', U, 5), post('2', U, 9), post('2', U, 9), post('3', U, 5), post('4', U, 0),
    post('5', U, 100), // 第 5 条本人帖，n=4 之外，非置顶 → 不纳入
    post('6', U, 50, { isTop: true }), // n 之外的置顶 → 纳入
  ];
  const r = pickPosts(items, U, 4);
  assert.deepStrictEqual(r.own.map((p) => p.mid), ['1', '2', '3', '4', '6']);
  // 降序；1 与 3 同为 5 赞，保持列表原序（1 在 3 前）
  assert.deepStrictEqual(r.picked.map((p) => p.mid), ['6', '2', '1', '3']);
});

test('pickPosts：user.id 为数字、uid 带空格也能匹配（normalizeUid）；缺 user 的条目丢弃', () => {
  const items = [
    post('1', U, 2),                                            // user.id 为 number
    { idstr: '2', mblogid: 'M2', attitudes_count: 4, user: { idstr: U } }, // 只有 idstr
    { idstr: '3', mblogid: 'M3', attitudes_count: 9 },          // 缺 user → 丢弃
    { idstr: '4', mblogid: 'M4', attitudes_count: 9, user: null }, // user 为 null → 丢弃
    null,                                                       // 空条目 → 丢弃
  ];
  const r = pickPosts(items, `  ${U} `, 50);
  assert.deepStrictEqual(r.own.map((p) => p.mid), ['1', '2']);
  assert.deepStrictEqual(r.picked.map((p) => p.mid), ['2', '1']);
});

test('pickPosts：idstr 缺失时用 id；mid 不是纯数字的条目丢弃；attitudes_count 缺失按 0', () => {
  const items = [
    { id: 4900000000000003, mblogid: 'A', user: { id: Number(U) } },
    { idstr: 'abc', mblogid: 'B', attitudes_count: 9, user: { id: Number(U) } },
  ];
  const r = pickPosts(items, U, 50);
  assert.deepStrictEqual(r.own, [{ mid: '4900000000000003', mblogid: 'A', likes: 0, isTop: false, isRepost: false }]);
  assert.deepStrictEqual(r.picked, []);
});

test('pickPosts：targetUid 为空时不认任何帖子（不 fail-open）', () => {
  const r = pickPosts([post('1', U, 3)], '', 50);
  assert.deepStrictEqual(r, { own: [], picked: [] });
});

// ── resolveSweepN ───────────────────────────────────────────
test('resolveSweepN：空/非数字/0/负数→50，>200→200，"30"→30', () => {
  for (const raw of [undefined, null, '', '   ', 'abc', '0', 0, '-5', -1, NaN, '0.5']) {
    assert.strictEqual(resolveSweepN(raw), 50, JSON.stringify(raw));
  }
  assert.strictEqual(resolveSweepN('30'), 30);
  assert.strictEqual(resolveSweepN(' 30 '), 30);
  assert.strictEqual(resolveSweepN(30), 30);
  assert.strictEqual(resolveSweepN('1'), 1);
  assert.strictEqual(resolveSweepN('200'), 200);
  assert.strictEqual(resolveSweepN('201'), 200);
  assert.strictEqual(resolveSweepN(99999), 200);
  assert.strictEqual(resolveSweepN('30.9'), 30);
});

// ── scanRecentPosts ─────────────────────────────────────────
test('scanRecentPosts：本人帖够 n 即停，不多翻页', async () => {
  // 每页 20 本人帖 + 7 条别人的帖子（不计入 n），n=30 → 只请求 page 1、2
  const pages = [1, 2, 3, 4].map((p) => [...ownPage(p * 100, 20, 1), ...Array.from({ length: 7 }, (_, i) => post(String(p * 100 + 50 + i), OTHER, 690))]);
  const { calls, get } = pagedGet(pages);
  const progress = [];
  const r = await scanRecentPosts(U, 30, { weiboGet: get, throttle: passThrough, onProgress: (c, p) => progress.push([c, p]) });
  assert.deepStrictEqual(calls, [
    `/ajax/statuses/mymblog?uid=${U}&page=1&feature=0`,
    `/ajax/statuses/mymblog?uid=${U}&page=2&feature=0`,
  ]);
  assert.strictEqual(r.endReason, 'enough');
  assert.strictEqual(r.pages, 2);
  assert.strictEqual(r.own.length, 30);
  assert.ok(r.own.every((p) => p.mid.startsWith('1') || p.mid.startsWith('2')));
  assert.strictEqual(r.picked.length, 30);
  assert.deepStrictEqual(progress, [[20, 1], [40, 2]]);
});

test('scanRecentPosts：别人的帖子不计入 n，会继续翻页', async () => {
  const pages = [
    [...ownPage(100, 10), ...Array.from({ length: 10 }, (_, i) => post(String(150 + i), OTHER, 5))],
    ownPage(200, 20),
  ];
  const { calls, get, pageOf } = pagedGet(pages);
  const r = await scanRecentPosts(U, 20, { weiboGet: get, throttle: passThrough });
  assert.deepStrictEqual(calls.map(pageOf), [1, 2]);
  assert.strictEqual(r.endReason, 'enough');
  assert.strictEqual(r.own.length, 20);
});

test('scanRecentPosts：空页即停；15 页硬顶', async () => {
  {
    const { calls, get, pageOf } = pagedGet([ownPage(100, 5), ownPage(200, 5)]);
    const r = await scanRecentPosts(U, 50, { weiboGet: get, throttle: passThrough });
    assert.deepStrictEqual(calls.map(pageOf), [1, 2, 3]);
    assert.strictEqual(r.endReason, 'empty');
    assert.strictEqual(r.own.length, 10);
    assert.strictEqual(r.pages, 3);
  }
  {
    // 每页只有 1 条本人帖，n=200 永远凑不够 → 第 15 页后停
    const pages = Array.from({ length: 40 }, (_, i) => ownPage((i + 1) * 100, 1, 1));
    const { calls, get, pageOf } = pagedGet(pages);
    const r = await scanRecentPosts(U, 200, { weiboGet: get, throttle: passThrough });
    assert.deepStrictEqual(calls.map(pageOf), Array.from({ length: 15 }, (_, i) => i + 1));
    assert.strictEqual(r.endReason, 'pagecap');
    assert.strictEqual(r.pages, 15);
    assert.strictEqual(r.own.length, 15);
  }
  {
    // 第 15 页刚好凑够：算 enough 不算 pagecap
    const pages = Array.from({ length: 20 }, (_, i) => ownPage((i + 1) * 100, 1));
    const { calls, get } = pagedGet(pages);
    const r = await scanRecentPosts(U, 15, { weiboGet: get, throttle: passThrough });
    assert.strictEqual(calls.length, 15);
    assert.strictEqual(r.endReason, 'enough');
  }
});

test('scanRecentPosts：跨页重复的帖子只算一次（凑够 n 按去重后计）', async () => {
  // 第 2 页重复了第 1 页的 15 条，只新增 5 条（去重后 25 < 30）→ n=30 需要第 3 页
  const pages = [ownPage(100, 20), [...ownPage(100, 15), ...ownPage(200, 5)], ownPage(300, 20)];
  const { calls, get, pageOf } = pagedGet(pages);
  const r = await scanRecentPosts(U, 30, { weiboGet: get, throttle: passThrough });
  assert.deepStrictEqual(calls.map(pageOf), [1, 2, 3]);
  assert.strictEqual(r.own.length, 30);
  assert.strictEqual(new Set(r.own.map((p) => p.mid)).size, 30);
});

test('scanRecentPosts：418 冷却用尽返回已扫部分 ratelimited；shouldStop 返回 stopped', async () => {
  {
    // 真实 throttle：冷却 1 次（sleep 打桩）后第 2 页仍 418 → 放弃，返回第 1 页
    const pages = [ownPage(100, 20, 3), ownPage(200, 20, 3)];
    const { calls, get, pageOf } = pagedGet(pages, (p) => (p === 2 ? new core.RateLimitedError() : null));
    const cooldowns = [];
    const throttle = core.createThrottle({
      concurrency: 1, minIntervalMs: 0, cooldownBaseMs: 1, maxCooldowns: 1, sleep: async () => {},
      onCooldown: (ms, nth) => cooldowns.push(nth),
    });
    const r = await scanRecentPosts(U, 50, { weiboGet: get, throttle });
    assert.strictEqual(r.endReason, 'ratelimited');
    assert.ok(r.error && r.error.code === 'RATE_LIMITED');
    assert.strictEqual(r.own.length, 20);
    assert.strictEqual(r.picked.length, 20);
    assert.strictEqual(r.pages, 1);
    assert.deepStrictEqual(cooldowns, [1]);
    assert.deepStrictEqual(calls.map(pageOf), [1, 2, 2]); // 冷却后重试了一次第 2 页，之后不再请求
  }
  {
    // 第 1 页之后用户点中断 → 不再请求第 2 页，返回第 1 页
    let stop = false;
    const { calls, get, pageOf } = pagedGet([ownPage(100, 20), ownPage(200, 20)]);
    const r = await scanRecentPosts(U, 50, {
      weiboGet: get, throttle: passThrough, shouldStop: () => stop,
      onProgress: () => { stop = true; },
    });
    assert.strictEqual(r.endReason, 'stopped');
    assert.deepStrictEqual(calls.map(pageOf), [1]);
    assert.strictEqual(r.own.length, 20);
  }
  {
    // throttle 在排队/冷却中抛 StoppedError 也按 stopped 处理
    const { get } = pagedGet([ownPage(100, 20)]);
    const throttle = { run: async () => { throw new core.StoppedError(); } };
    const r = await scanRecentPosts(U, 50, { weiboGet: get, throttle });
    assert.strictEqual(r.endReason, 'stopped');
    assert.deepStrictEqual(r.own, []);
    assert.strictEqual(r.pages, 0);
  }
});

test('scanRecentPosts：非限流错误（如 ok:0、HTTP 500）照常上抛，不当成空列表', async () => {
  const { get } = pagedGet([ownPage(100, 20)], (p) => (p === 2 ? new Error('接口返回 HTTP 500') : null));
  await assert.rejects(scanRecentPosts(U, 50, { weiboGet: get, throttle: passThrough }), /HTTP 500/);
});

test('scanRecentPosts：n 在内部按 resolveSweepN 规整（>200 截到 200）', async () => {
  const pages = Array.from({ length: 15 }, (_, i) => ownPage((i + 1) * 1000, 20));
  const { calls, get } = pagedGet(pages);
  const r = await scanRecentPosts(U, 9999, { weiboGet: get, throttle: passThrough });
  assert.strictEqual(calls.length, 10);
  assert.strictEqual(r.endReason, 'enough');
  assert.strictEqual(r.own.length, 200);
});

// ── estimateSweep ───────────────────────────────────────────
test('estimateSweep：关注与每帖都按 200 封顶；friendsCount 为 null 按 200', () => {
  assert.deepStrictEqual(estimateSweep(560, [{ likes: 1570 }, { likes: 340 }, { likes: 16 }]), { follows: 200, likers: 416, total: 616 });
  assert.deepStrictEqual(estimateSweep(null, [{ likes: 10 }]), { follows: 200, likers: 10, total: 210 });
  assert.deepStrictEqual(estimateSweep(undefined, []), { follows: 200, likers: 0, total: 200 });
  assert.deepStrictEqual(estimateSweep(137, []), { follows: 137, likers: 0, total: 137 });
  assert.deepStrictEqual(estimateSweep(0, [{ likes: 3 }]), { follows: 0, likers: 3, total: 3 });
});
