'use strict';
const test = require('node:test');
const assert = require('node:assert');
const ST = require('../dashstage.js');

const row = (id, over) => ({ id, title: '任务' + id, percent: 50, tone: 'blue', state: 'waiting', pending: 0, resumable: 0, ...(over || {}) });

test('stageNodes：最多 6 个，纵向等距；1 个时居中；more 是多出来的数量', () => {
  const r = ST.stageNodes(Array.from({ length: 9 }, (_, i) => row('t' + i)), 1000, 440);
  assert.strictEqual(r.nodes.length, 6);
  assert.strictEqual(r.more, 3);
  assert.deepStrictEqual([r.nodes[0].x, r.nodes[0].y, r.nodes[5].y], [168, 56, 384]);
  assert.strictEqual(ST.stageNodes([row('a')], 1000, 440).nodes[0].y, 220);
  assert.deepStrictEqual(ST.stageNodes([], 1000, 440), { nodes: [], more: 0 });
  assert.deepStrictEqual(ST.stageNodes(null, 1000, 440), { nodes: [], more: 0 });
});

test('stageNodes：6 个节点、画布高 440 时，相邻节点的 y 间距 ≥ 2×28 + 8（绕行圈半径封顶 28，互不相交）', () => {
  const { nodes } = ST.stageNodes(Array.from({ length: 6 }, (_, i) => row('t' + i)), 1000, 440);
  assert.strictEqual(nodes.length, 6);
  for (let i = 1; i < nodes.length; i++) {
    assert.ok(nodes[i].y - nodes[i - 1].y >= 2 * 28 + 8, `第 ${i - 1}、${i} 个节点间距 ${nodes[i].y - nodes[i - 1].y}`);
    assert.strictEqual(nodes[i].x, 168);
  }
});

test('orbitCount：每 4 人一个点，封顶 46，字段缺失按 0', () => {
  assert.strictEqual(ST.orbitCount(row('a', { pending: 96, resumable: 0 })), 24);
  assert.strictEqual(ST.orbitCount(row('a', { pending: 1, resumable: 0 })), 1);
  assert.strictEqual(ST.orbitCount(row('a', { pending: 0, resumable: 120 })), 30);
  assert.strictEqual(ST.orbitCount(row('a', { pending: 5000 })), 46);
  assert.strictEqual(ST.orbitCount({}), 0);
  assert.strictEqual(ST.orbitCount(row('a', { pending: -100, resumable: 3 })), 0);
});

test('newEvents：第一次不回放历史；之后只给更新的 done / already / failed，旧的在前', () => {
  const ev = (uid, status, at) => ({ uid, status, at, taskId: 't' });
  const first = ST.newEvents([ev('1', 'done', 100), ev('2', 'done', 90)], null);
  assert.deepStrictEqual(first, { fresh: [], seenAt: 100 });
  const next = ST.newEvents([ev('5', 'skipped', 130), ev('4', 'failed', 120), ev('3', 'already', 110), ev('1', 'done', 100)], 100);
  assert.deepStrictEqual(next.fresh.map((e) => e.uid), ['3', '4']);
  assert.strictEqual(next.seenAt, 130);
  assert.deepStrictEqual(ST.newEvents([], null), { fresh: [], seenAt: 0 });
  assert.deepStrictEqual(ST.newEvents(null, 50), { fresh: [], seenAt: 50 });
});

test('newEvents：一次积压超过 20 个只留最新的 20 个', () => {
  const many = Array.from({ length: 50 }, (_, i) => ({ uid: String(i), status: 'done', at: 1000 + i, taskId: 't' }));
  const r = ST.newEvents(many, 999);
  assert.strictEqual(r.fresh.length, ST.MAX_BURST);
  assert.strictEqual(r.fresh[0].uid, '30');
  assert.strictEqual(r.seenAt, 1049);
});

test('curvePoint：u=0 在节点、u=1 在黑洞；truncate 超长加省略号', () => {
  const n = { x: 120, y: 56 }, v = { x: 520, y: 220 };
  assert.deepStrictEqual(ST.curvePoint(n, v, 0), [120, 56]);
  assert.deepStrictEqual(ST.curvePoint(n, v, 1), [520, 220]);
  assert.strictEqual(ST.truncate('@一二三四五六七八九十 的关注'), '@一二三四五六七八九十 …');
  assert.strictEqual(ST.truncate('短'), '短');
  assert.strictEqual(ST.truncate(null), '');
});

test('fitTitle：最多 10 个字；量出来比可用宽度宽就再往少里截（左边不出画布）；量不出宽度时只按字数截', () => {
  const m = (t) => Array.from(t).length * 12; // 每个字 12px（含省略号）
  assert.strictEqual(ST.fitTitle('@某博主 的关注', 10, 120, m), '@某博主 的关注');
  // 10 个字 + 省略号 = 132px > 120 → 截到 9 个字 + 省略号 = 120px
  assert.strictEqual(ST.fitTitle('@示例很长的长昵称们 的关注', 10, 120, m), '@示例很长的长昵称…');
  assert.ok(m(ST.fitTitle('@示例很长的长昵称们 的关注', 10, 120, m)) <= 120);
  // 没超 10 个字但仍太宽：也截
  assert.strictEqual(ST.fitTitle('一二三四五六七八九十', 10, 60, m), '一二三四…');
  // 量不出宽度（桩画布）：只按字数截
  assert.strictEqual(ST.fitTitle('@示例很长的长昵称们 的关注', 10, 120, () => undefined), '@示例很长的长昵称们…');
  assert.strictEqual(ST.fitTitle(null, 10, 120, m), '');
});

// ───────── 引擎（桩画布） ─────────

function makeEnv(extra) {
  const grad = { addColorStop() {} };
  const calls = {};
  const ctx = new Proxy({}, {
    get: (t, k) => (k in t ? t[k] : (t[k] = (...a) => { calls[k] = (calls[k] || 0) + 1; return grad; })),
    set: (t, k, v) => ((t[k] = v), true),
  });
  const listeners = {};
  const removed = [];
  const canvas = {
    getContext: () => ctx,
    getBoundingClientRect: () => ({ width: 1000, height: 440 }),
    addEventListener(type, fn) { listeners[type] = fn; },
    removeEventListener(type, fn) { removed.push(type); if (listeners[type] === fn) delete listeners[type]; },
    style: {},
  };
  const frames = [];
  let rafCalls = 0, cafCalls = 0, now = 0;
  const opts = {
    reducedMotion: false,
    onPick() {},
    raf: (cb) => { rafCalls++; frames.push(cb); return frames.length; },
    caf: () => { cafCalls++; },
    dpr: 1,
    ...(extra || {}),
  };
  const stage = ST.createStage(canvas, opts);
  // 逐个调用已排队的帧回调；每帧 1/60 秒
  const tick = (n) => {
    for (let i = 0; i < n; i++) {
      const cb = frames.shift();
      if (!cb) return;
      now += 1000 / 60;
      cb(now);
    }
  };
  return { stage, canvas, ctx, calls, listeners, removed, frames, tick, get rafCalls() { return rafCalls; }, get cafCalls() { return cafCalls; } };
}

const ev = (uid, status, at, taskId) => ({ uid, status, at, taskId });
const counts = (d) => ({ particles: d.particles, real: d.real });

test('createStage：空模型、没有任务、行里缺字段时 update 与逐帧绘制都不抛', () => {
  const env = makeEnv({ dpr: 3 });
  assert.doesNotThrow(() => {
    env.stage.update(undefined);
    env.stage.update(null);
    env.stage.update({});
    env.stage.update({ status: 'running', rows: [], events: [] });
    env.stage.update({ status: 'running', rows: [{}, { id: 'x' }, null, { id: 'y', state: 'running', percent: 'abc', tone: 'pink' }], events: [null, {}, ev('1', 'done', 5, 'y')] });
    env.stage.update({ status: 'running', rows: Array.from({ length: 9 }, (_, i) => row('t' + i, { state: i === 0 ? 'running' : 'waiting', pending: 80, resumable: 3 })), selectedId: 't2', events: [ev('2', 'failed', 9, 't0'), ev('3', 'done', 10, 't1')] });
    env.tick(200);
    env.stage.resize();
    env.tick(5);
  });
  assert.ok(env.calls.clearRect > 0, '逐帧绘制确实画了');
  // 设备像素比封顶 2：1000×440 的画布按 2000×880 渲染
  assert.strictEqual(env.canvas.width, 2000);
  assert.strictEqual(env.canvas.height, 880);
  const v = env.stage.vortex();
  assert.deepStrictEqual([v.x, v.y], [520, 220]);
});

test('createStage：reducedMotion 时 update 只同步画一帧，从不调用 raf', () => {
  const env = makeEnv({ reducedMotion: true });
  env.stage.update({ status: 'running', rows: [row('a', { state: 'running' })], events: [ev('1', 'done', 10, 'a')] });
  assert.strictEqual(env.calls.clearRect, 1, '第一次 update 同步画了一帧');
  env.stage.update({ status: 'running', rows: [row('a', { state: 'running' })], events: [ev('2', 'done', 20, 'a'), ev('1', 'done', 10, 'a')] });
  assert.strictEqual(env.calls.clearRect, 2, '每次 update 再画一帧');
  env.stage.resize();
  assert.strictEqual(env.calls.clearRect, 3, 'resize 也只重画一帧');
  assert.strictEqual(env.rafCalls, 0);
  assert.strictEqual(env.stage._debug().particles, 0, '静止画面不发粒子（新事件也不发）');
});

test('createStage：新来的 done 事件生成实粒子，粒子总数不超过 MAX_PARTICLES；事件的 taskId 不在节点里时不发粒子', () => {
  const env = makeEnv();
  const rows = [row('a'), row('b')];
  // 第一次：历史不回放
  env.stage.update({ status: 'idle', rows, events: [ev('h1', 'done', 100, 'a'), ev('h2', 'failed', 90, 'b')] });
  assert.deepStrictEqual(counts(env.stage._debug()), { particles: 0, real: 0 });
  // 新的 done / already / failed 各发一个；skipped 不发
  env.stage.update({ status: 'idle', rows, events: [ev('4', 'skipped', 140, 'a'), ev('3', 'failed', 130, 'b'), ev('2', 'already', 120, 'a'), ev('1', 'done', 110, 'a')] });
  assert.deepStrictEqual(counts(env.stage._debug()), { particles: 3, real: 3 });
  // 每个实粒子从它所属任务的节点出发；失败的是 bad（按 at 升序发出）
  assert.deepStrictEqual(env.stage._debug().list, [
    { from: 'a', real: true, bad: false },
    { from: 'a', real: true, bad: false },
    { from: 'b', real: true, bad: true },
  ]);
  // 同一批数据再 update 一次不重复发
  env.stage.update({ status: 'idle', rows, events: [ev('3', 'failed', 130, 'b'), ev('2', 'already', 120, 'a'), ev('1', 'done', 110, 'a')] });
  assert.strictEqual(env.stage._debug().real, 3);
  // taskId 不在节点里：不发
  env.stage.update({ status: 'idle', rows, events: [ev('5', 'done', 150, 'zzz')] });
  assert.strictEqual(env.stage._debug().real, 3);
  // 不跑帧、持续灌入新事件：总数封顶
  let at = 1000;
  for (let k = 0; k < 30; k++) {
    const batch = Array.from({ length: 20 }, () => ev(String(at), 'done', ++at, 'a'));
    env.stage.update({ status: 'idle', rows, events: batch });
  }
  const d = env.stage._debug();
  assert.strictEqual(d.particles, ST.MAX_PARTICLES);
  assert.ok(d.real <= ST.MAX_PARTICLES);
  // 粒子会飞完、被回收
  env.tick(600);
  assert.strictEqual(env.stage._debug().particles, 0);
});

test('createStage：状态不是 running 时不产生装饰粒子（跑 120 帧后 _debug().particles 仍为 0）', () => {
  for (const status of ['paused', 'idle', undefined]) {
    const env = makeEnv();
    env.stage.update({ status, rows: [row('a', { state: 'running' }), row('b')], events: [] });
    env.tick(120);
    assert.strictEqual(env.stage._debug().particles, 0, String(status));
  }
  // running 但没有 state==='running' 的节点：也不发
  const none = makeEnv();
  none.stage.update({ status: 'running', rows: [row('a'), row('b', { state: 'paused' })], events: [] });
  none.tick(120);
  assert.strictEqual(none.stage._debug().particles, 0);
  // 对照：running 且有在跑的节点 → 有装饰粒子，且都不是实粒子
  const on = makeEnv();
  on.stage.update({ status: 'running', rows: [row('a'), row('b', { state: 'running' })], events: [] });
  on.tick(120);
  const d = on.stage._debug();
  assert.ok(d.particles > 0, '运行中会发装饰粒子');
  assert.strictEqual(d.real, 0);
  // 装饰粒子全部来自 state==='running' 的节点 b，不是第一个节点 a
  assert.ok(d.list.every((p) => p.from === 'b' && p.real === false && p.bad === false), JSON.stringify(d.list.slice(0, 3)));
});

test('createStage：装饰粒子进洞不炸光环；实粒子进洞恰好炸一圈；失败折返不算进洞光环', () => {
  const env = makeEnv();
  const rows = [row('a', { state: 'running' })];
  env.stage.update({ status: 'running', rows, events: [] });
  env.tick(360); // 6 秒：最早发出的装饰粒子早已进洞
  const d1 = env.stage._debug();
  assert.ok(d1.absorbed > 0, '确有装饰粒子飞完进洞');
  // rings 在 pulse() 里按「进洞光环」计数：装饰粒子一个都不能炸，场上也不能有任何光环
  assert.strictEqual(d1.rings, 0, '装饰粒子不触发进洞光环');
  assert.strictEqual(d1.pulses, 0, '场上没有任何光环');
  // 停发装饰粒子，再来一个真实的 done：恰好一圈
  env.stage.update({ status: 'idle', rows, events: [ev('1', 'done', 10, 'a')] });
  env.tick(600);
  const d2 = env.stage._debug();
  assert.strictEqual(d2.particles, 0);
  assert.strictEqual(d2.rings, 1, '一个实粒子进洞 = 一圈光环');
  // already 同样恰好一圈
  env.stage.update({ status: 'idle', rows, events: [ev('2', 'already', 20, 'a')] });
  env.tick(600);
  assert.strictEqual(env.stage._debug().rings, 2);
  // failed：中途折返炸红圈（bounces），不进洞、不算进洞光环
  env.stage.update({ status: 'idle', rows, events: [ev('3', 'failed', 30, 'a')] });
  env.tick(600);
  const d3 = env.stage._debug();
  assert.strictEqual(d3.particles, 0);
  assert.strictEqual(d3.bounces, 1, '失败粒子确实折返了');
  assert.strictEqual(d3.rings, 2, '折返不增加进洞光环');
});

test('createStage：reset() 清空粒子并让下一次 update 视为第一次（换账号不回放历史）', () => {
  // (a) A → reset → B 带历史：不回放；之后 B 真正的新结果发 1 个，从 B 的节点出发
  const env = makeEnv();
  env.stage.update({ status: 'idle', rows: [row('a')], events: [ev('x', 'done', 100, 'a')] });
  env.stage.reset();
  const hist = Array.from({ length: 8 }, (_, i) => ev('h' + i, 'done', 200 + i, 'b'));
  env.stage.update({ status: 'idle', rows: [row('b')], events: hist });
  assert.deepStrictEqual(counts(env.stage._debug()), { particles: 0, real: 0 });
  env.stage.update({ status: 'idle', rows: [row('b')], events: [ev('n', 'done', 300, 'b'), ...hist] });
  assert.deepStrictEqual(env.stage._debug().list, [{ from: 'b', real: true, bad: false }]);
  // reset 不永久停掉帧循环：之后照常逐帧飞完
  env.tick(600);
  assert.strictEqual(env.stage._debug().particles, 0);
  assert.strictEqual(env.stage._debug().rings, 1);

  // (b) reset 丢掉还在排队（错开发射）的实粒子，以及装饰粒子与光环
  const q = makeEnv();
  q.stage.update({ status: 'running', rows: [row('a', { state: 'running' })], events: [] });
  q.tick(200);
  q.stage.update({ status: 'running', rows: [row('a', { state: 'running' })], events: Array.from({ length: 20 }, (_, i) => ev('q' + i, 'done', 10 + i, 'a')) });
  q.tick(1);
  assert.ok(q.stage._debug().real === 20);
  const before = q.stage._debug().rings;
  q.stage.reset();
  assert.deepStrictEqual(counts(q.stage._debug()), { particles: 0, real: 0 });
  assert.strictEqual(q.stage._debug().pulses, 0);
  q.stage.update({ status: 'idle', rows: [row('a')], events: [] });
  q.tick(600);
  assert.strictEqual(q.stage._debug().rings, before, '排队的实粒子没有在 reset 之后冒出来');

  // (c) reducedMotion：reset 后 update 仍不调度帧
  const r = makeEnv({ reducedMotion: true });
  r.stage.update({ status: 'running', rows: [row('a')], events: [] });
  r.stage.reset();
  r.stage.update({ status: 'running', rows: [row('a')], events: [ev('1', 'done', 5, 'a')] });
  assert.strictEqual(r.rafCalls, 0);

  // (d) reset 同时丢掉当前模型与节点：下一次 update 之前画的是空场——不发装饰粒子、点不中旧账号的节点
  const picked = [];
  const e2 = makeEnv({ onPick: (id) => picked.push(id) });
  e2.stage.update({ status: 'running', rows: [row('a', { state: 'running' })], selectedId: 'a', events: [] });
  e2.tick(30);
  e2.listeners.click({ clientX: 168, clientY: 220 });
  assert.deepStrictEqual(picked, ['a'], '对照：reset 前点得中');
  e2.stage.reset();
  e2.tick(120);
  assert.deepStrictEqual(counts(e2.stage._debug()), { particles: 0, real: 0 });
  e2.listeners.click({ clientX: 168, clientY: 220 });
  assert.deepStrictEqual(picked, ['a'], 'reset 后旧节点点不中');
  // reset 与下一次 update 之间来一次 resize：也不能按旧模型把旧节点重新排出来
  e2.stage.resize();
  e2.tick(120);
  assert.deepStrictEqual(counts(e2.stage._debug()), { particles: 0, real: 0 });
  e2.listeners.click({ clientX: 168, clientY: 220 });
  assert.deepStrictEqual(picked, ['a'], 'reset + resize 后旧节点仍点不中');

  // destroy 之后 reset 安全
  env.stage.destroy();
  assert.doesNotThrow(() => { env.stage.reset(); env.stage.update({ status: 'idle', rows: [row('b')], events: [] }); });
});

test('createStage：点击落在节点半径 26px 内 → onPick(该任务 id)；落在空白处不调用', () => {
  const picked = [];
  const env = makeEnv({ onPick: (id) => picked.push(id) });
  // 两个节点：(168, 56) 与 (168, 384)
  env.stage.update({ status: 'idle', rows: [row('a'), row('b')], events: [] });
  const click = env.listeners.click;
  assert.strictEqual(typeof click, 'function');
  click({ clientX: 168 + 25, clientY: 56 });
  click({ clientX: 168, clientY: 384 - 18 });
  assert.deepStrictEqual(picked, ['a', 'b']);
  click({ clientX: 600, clientY: 20 });
  click({ clientX: 168 + 30, clientY: 56 });
  click({ clientX: 168, clientY: 220 });
  assert.deepStrictEqual(picked, ['a', 'b']);
});

test('createStage：destroy 之后不再调用 raf，再 update 不抛', () => {
  const env = makeEnv();
  env.stage.update({ status: 'running', rows: [row('a', { state: 'running' })], events: [] });
  env.tick(3);
  assert.ok(env.rafCalls > 0);
  const stale = env.frames.slice();
  env.stage.destroy();
  assert.ok(env.cafCalls >= 1, '取消了挂着的帧');
  assert.ok(env.removed.includes('click'), '解绑了点击');
  const before = env.rafCalls;
  for (const cb of stale) cb(99999); // 已排队的旧回调被调用也不再续帧
  assert.doesNotThrow(() => {
    env.stage.update({ status: 'running', rows: [row('a', { state: 'running' })], events: [ev('1', 'done', 5, 'a')] });
    env.stage.resize();
    env.stage.destroy();
  });
  assert.strictEqual(env.rafCalls, before);
});

test('合入 main：newEvents 对 gone（账号不存在，跳过）不发粒子，但推进 seenAt', () => {
  const S = require('../dashstage.js');
  const first = S.newEvents([{ uid: '1', status: 'done', at: 10 }], null);
  const r = S.newEvents([{ uid: '2', status: 'gone', at: 20 }, { uid: '3', status: 'skipped', at: 25 }, { uid: '4', status: 'failed', at: 30 }], first.seenAt);
  assert.deepStrictEqual(r.fresh.map((e) => e.uid), ['4']);
  assert.strictEqual(r.seenAt, 30);
});
