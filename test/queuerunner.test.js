'use strict';
const test = require('node:test');
const assert = require('node:assert');
const core = require('../core.js');
const Q = require('../queue.js');
const R = require('../queuerunner.js');

// 内存版 store，形状同 chrome.storage.local（get(k) -> {[k]: v}）
function memStore() {
  const data = {};
  return {
    data,
    get: async (k) => (k in data ? { [k]: JSON.parse(JSON.stringify(data[k])) } : {}),
    async set(o) { for (const k of Object.keys(o)) data[k] = JSON.parse(JSON.stringify(o[k])); },
  };
}
// 可推进的时钟
function clock(t = 1000) {
  const c = () => c.t;
  c.t = t;
  c.advance = (ms) => { c.t += ms; };
  return c;
}

const MY = '9';
const ents = (...ids) => ids.map((uid) => ({ uid: String(uid), label: `u${uid}` }));

// 假后台：用真实的 createQueueService 内存实例；后台"睡眠"立即返回但推进时钟，
// 所以 throttle 的 1 秒间隔、418 冷却切片全部经 call('sleep') 走后台，且不真等。
function setup(opts = {}) {
  const store = memStore();
  const now = clock();
  const hooks = { onSleep: null };
  const svc = Q.createQueueService({
    store, now,
    sleep: async (ms) => { now.advance(ms); if (hooks.onSleep) await hooks.onSleep(ms); },
  });
  const ops = [];
  const makeCall = (tabId) => async (op, args = {}) => {
    ops.push({ tabId, op, args });
    const r = await svc.handle({ op, myUid: MY, ...args }, tabId);
    if (r && r.error) throw new Error(r.error);
    return r;
  };
  const blocked = [];
  const blockResult = opts.blockResult || (() => 'ok');
  const blockOne = async (uid) => { blocked.push(uid); return blockResult(uid, blocked.length); };
  const wlCalls = [];
  const whitelist = opts.whitelist || new Set([MY]);
  const buildWhitelist = opts.buildWhitelist || (async (o) => { wlCalls.push(o); return whitelist; });
  const saved = [];
  const saveBlocked = async (uids) => { saved.push(...uids); };
  const getState = async () => (await svc.handle({ op: 'get', myUid: MY }, 0)).state;
  const enqueue = (ids) => svc.handle({ op: 'enqueue', myUid: MY, entries: ents(...ids), source: 's' }, 0);
  const deps = (tabId = 1, extra = {}) => ({
    // checkGone 缺省给桩：不注入的话失败的人会走真实的 blocker.checkGone → 真的向 weibo.com 发请求（单测不得联网）
    call: makeCall(tabId), blockOne, buildWhitelist, saveBlocked, now, hostname: 'weibo.com', myUid: MY,
    checkGone: async () => '', checkAlive: async () => true, lastPersonal: () => false, ...extra,
  });
  return { store, now, hooks, svc, ops, makeCall, blocked, blockOne, wlCalls, buildWhitelist, saved, saveBlocked, getState, enqueue, deps };
}

test('跑完整个队列：按顺序拉黑、ok 写已拉黑缓存、结束时队列 idle', async () => {
  const h = setup({ blockResult: (uid) => (uid === '2' ? 'already' : 'ok') });
  await h.enqueue([1, 2, 3]);
  let throttleOpts = null;
  const createThrottle = (o) => { throttleOpts = o; return core.createThrottle(o); };
  const r = await R.runQueue(h.deps(1, { createThrottle }));
  assert.deepStrictEqual(h.blocked, ['1', '2', '3']);
  assert.deepStrictEqual(h.saved, ['1', '2', '3']);          // ok 与 already 都写已拉黑缓存
  const s = await h.getState();
  assert.strictEqual(s.status, 'idle');
  assert.deepStrictEqual(s.items, []);
  assert.strictEqual(s.counts.done, 3);
  assert.strictEqual(s.counts.already, 1);
  assert.strictEqual(r.stopReason, 'empty');
  // 固定最安全档：并发 1、间隔 1 秒；两次请求之间的等待经后台计时（call('sleep')）
  assert.strictEqual(throttleOpts.concurrency, core.SPEED_PRESETS.safe.concurrency);
  assert.strictEqual(throttleOpts.minIntervalMs, core.SPEED_PRESETS.safe.minIntervalMs);
  const sleeps = h.ops.filter((o) => o.op === 'sleep');
  assert.ok(sleeps.length >= 2, `至少 2 次后台计时，实际 ${sleeps.length}`);
  assert.ok(sleeps.every((o) => o.args.ms > 0 && o.args.ms <= 1000));
});

test('执行时白名单里的人被跳过且不发拉黑请求', async () => {
  // 白名单里的 uid 是 number：比较必须经 normalizeUid，不能 number/string 混比
  const h = setup({ whitelist: new Set([MY, 2]) });
  await h.enqueue([1, 2, 3]);
  await R.runQueue(h.deps());
  assert.deepStrictEqual(h.blocked, ['1', '3']);
  assert.deepStrictEqual(h.saved, ['1', '3']);
  const s = await h.getState();
  assert.strictEqual(s.counts.skipped, 1);
  assert.strictEqual(s.counts.done, 2);
  assert.strictEqual(s.status, 'idle');
});

test('开跑与运行超 1 小时前各取一次白名单，都走增量校验、不强制全量（关注 3180 人时全量约 159 次请求，开跑即 418）', async () => {
  const h = setup();
  // 第一个人拉黑时时钟推进 1 小时多一点
  const blockOne = async (uid) => { h.blocked.push(uid); if (uid === '1') h.now.advance(3600001); return 'ok'; };
  const blockedAtRefresh = [];
  const buildWhitelist = async (o) => { h.wlCalls.push(o); blockedAtRefresh.push(h.blocked.length); return new Set([MY]); };
  await h.enqueue([1, 2, 3]);
  await R.runQueue(h.deps(1, { blockOne, buildWhitelist }));
  assert.strictEqual(h.wlCalls.length, 2);
  assert.ok(!h.wlCalls[0].forceRefresh);
  assert.ok(!h.wlCalls[1].forceRefresh);
  assert.strictEqual(h.wlCalls[0].strict, true);   // 执行器无人工审核兜底：校验失败即停、全量最长 24 小时
  assert.strictEqual(h.wlCalls[1].strict, true);
  assert.deepStrictEqual(h.blocked, ['1', '2', '3']);
  // 开跑时一个都没拉；刷新发生在第二个人之前
  assert.deepStrictEqual(blockedAtRefresh, [0, 1]);
});

test('运行未超 1 小时不重复刷新白名单', async () => {
  const h = setup();
  await h.enqueue([1, 2, 3, 4, 5]);
  await R.runQueue(h.deps());
  assert.strictEqual(h.wlCalls.length, 1);
  assert.strictEqual(h.blocked.length, 5);
});

test('运行中白名单刷新的结果生效：新关注的人被跳过', async () => {
  const h = setup();
  let n = 0;
  const buildWhitelist = async () => { n++; return n === 1 ? new Set([MY]) : new Set([MY, '2']); };
  const blockOne = async (uid) => { h.blocked.push(uid); if (uid === '1') h.now.advance(3600001); return 'ok'; };
  await h.enqueue([1, 2, 3]);
  await R.runQueue(h.deps(1, { blockOne, buildWhitelist }));
  assert.strictEqual(n, 2);
  assert.deepStrictEqual(h.blocked, ['1', '3']);
  assert.strictEqual((await h.getState()).counts.skipped, 1);
});

test('白名单拉取失败 → 暂停 whitelist，不发任何拉黑请求', async () => {
  const h = setup({ buildWhitelist: async () => { throw new Error('白名单不完整'); } });
  await h.enqueue([1, 2]);
  const r = await R.runQueue(h.deps());
  assert.strictEqual(r.stopReason, 'whitelist');
  assert.deepStrictEqual(h.blocked, []);
  const s = await h.getState();
  assert.strictEqual(s.status, 'paused');
  assert.strictEqual(s.pause.code, 'whitelist');
  assert.strictEqual(s.items.length, 2);
});

test('运行中白名单刷新失败 → 暂停 whitelist，不再拉黑下一个人', async () => {
  const h = setup();
  let n = 0;
  const buildWhitelist = async () => { n++; if (n > 1) throw new Error('限流'); return new Set([MY]); };
  const blockOne = async (uid) => { h.blocked.push(uid); h.now.advance(3600001); return 'ok'; };
  await h.enqueue([1, 2, 3]);
  const r = await R.runQueue(h.deps(1, { blockOne, buildWhitelist }));
  assert.strictEqual(r.stopReason, 'whitelist');
  assert.deepStrictEqual(h.blocked, ['1']);
  const s = await h.getState();
  assert.strictEqual(s.pause.code, 'whitelist');
  assert.deepStrictEqual(s.items.map((i) => i.uid), ['2', '3']);
});

// 运行中 1 小时刷新白名单期间（真实环境里隐藏标签页可能刷很久）发生的事，刷新完必须重新问后台：
// 刷新本身不经后台、不续约，也看不到暂停/清空；拿刷新前领到的队头直接拉黑就会越权。
function refreshHook(h, during) {
  let n = 0;
  const buildWhitelist = async (o) => { h.wlCalls.push(o); if (++n === 2) await during(); return new Set([MY]); };
  const blockOne = async (uid) => { h.blocked.push(uid); if (uid === '1') h.now.advance(3600001); return 'ok'; };
  return { buildWhitelist, blockOne };
}

test('运行中刷新白名单期间用户点暂停：刷新完不再发拉黑请求', async () => {
  const h = setup();
  await h.enqueue([1, 2, 3]);
  const d = refreshHook(h, async () => { h.now.advance(300000); await h.svc.handle({ op: 'pause', myUid: MY }, 2); });
  const r = await R.runQueue(h.deps(1, d));
  assert.strictEqual(h.wlCalls.length, 2);
  assert.deepStrictEqual(h.blocked, ['1']);
  assert.strictEqual(r.stopReason, 'not-running');
  const s = await h.getState();
  assert.strictEqual(s.pause.code, 'user');
  assert.deepStrictEqual(s.items.map((i) => i.uid), ['2', '3']);
});

test('运行中刷新白名单期间用户点清空：被清掉的人不得再被拉黑', async () => {
  const h = setup();
  await h.enqueue([1, 2, 3]);
  const d = refreshHook(h, async () => { await h.svc.handle({ op: 'clear', myUid: MY }, 2); });
  await R.runQueue(h.deps(1, d));
  assert.deepStrictEqual(h.blocked, ['1']);
  assert.deepStrictEqual(h.saved, ['1']);
});

test('运行中刷新白名单超过租约、被另一标签页接手：本标签页刷新完不再发拉黑请求', async () => {
  const h = setup();
  await h.enqueue([1, 2, 3, 4]);
  const byTab = [];
  const tag = (tab, blockOne) => async (uid) => { byTab.push([tab, uid]); return blockOne(uid); };
  let tab2 = null;
  const d = refreshHook(h, async () => {
    h.now.advance(31000);
    // 第二个标签页在租约过期后接手并跑完整个队列
    tab2 = await R.runQueue(h.deps(2, { blockOne: tag('tab2', h.blockOne) }));
  });
  const r1 = await R.runQueue(h.deps(1, { ...d, blockOne: tag('tab1', d.blockOne) }));
  assert.strictEqual(tab2.stopReason, 'empty');
  assert.deepStrictEqual(byTab, [['tab1', '1'], ['tab2', '2'], ['tab2', '3'], ['tab2', '4']]);
  assert.ok(['lock', 'not-running', 'empty'].includes(r1.stopReason), r1.stopReason);
});

test('blockOne 持续 ratelimited → 冷却用尽后暂停 ratelimited', async () => {
  const h = setup({ blockResult: () => 'ratelimited' });
  await h.enqueue([1, 2]);
  const t0 = h.now();
  const r = await R.runQueue(h.deps());
  assert.strictEqual(r.stopReason, 'ratelimited');
  // COOLDOWN.maxCooldowns = 2：首次 + 2 次冷却后各重试一次 = 3 次请求，不放宽
  assert.strictEqual(h.blocked.length, core.COOLDOWN.maxCooldowns + 1);
  assert.deepStrictEqual(h.blocked, ['1', '1', '1']);
  // 冷却 180s + 360s 全部经后台计时（切片 ≤1s）
  assert.ok(h.now() - t0 >= core.COOLDOWN.baseMs * 3, `冷却总时长不足：${h.now() - t0}`);
  assert.ok(h.ops.filter((o) => o.op === 'sleep').every((o) => o.args.ms <= 1000));
  const s = await h.getState();
  assert.strictEqual(s.status, 'paused');
  assert.strictEqual(s.pause.code, 'ratelimited');
  assert.deepStrictEqual(s.items.map((i) => i.uid), ['1', '2']);   // 不丢人
  assert.strictEqual(s.trial.sent, 0);                             // 限流不上报，不计数
});

test('一个人拉黑出错：只发 1 次请求就移入失败列表（带错误原因），不重试、不暂停，接着拉下一个人', async () => {
  const h = setup({ blockResult: (uid) => (uid === '1' ? 'fail' : 'ok') });
  await h.enqueue([1, 2, 3]);
  const r = await R.runQueue(h.deps(1, { lastError: () => '接口返回 HTTP 400' }));
  assert.deepStrictEqual(h.blocked, ['1', '2', '3']);             // 每人恰好 1 次请求
  assert.strictEqual(r.stopReason, 'empty');                    // 正常跑空结束，不是被暂停
  const s = await h.getState();
  assert.strictEqual(s.status, 'idle');                         // 跑完了，中途没有暂停
  assert.strictEqual(s.pause, null);
  assert.deepStrictEqual(s.items, []);
  assert.strictEqual(s.failed[0].uid, '1');
  assert.strictEqual(s.failed[0].reason, '接口返回 HTTP 400');
  assert.strictEqual(s.lastError, null);                        // 后面的人成功后清掉
  assert.deepStrictEqual(h.saved, ['2', '3']);
});

// 不用 9：那是测试里"我自己"的 uid，在白名单里
const manyIds = (n) => Array.from({ length: n }, (_, i) => 100 + i);
test('所有人都被拒绝（登录失效等全局性故障）：连续 FAIL_STREAK（30）个人失败后暂停 fails，共发 30 次请求，不再往下打', async () => {
  const h = setup({ blockResult: () => 'fail' });
  const ids = manyIds(Q.FAIL_STREAK + 2);
  await h.enqueue(ids);
  const r = await R.runQueue(h.deps(1, { lastError: () => '接口返回 HTTP 403' }));
  assert.deepStrictEqual(h.blocked, ids.slice(0, Q.FAIL_STREAK).map(String));
  assert.strictEqual(h.blocked.length, 30);
  const s = await h.getState();
  assert.strictEqual(s.pause.code, 'fails');
  assert.ok(Number.isFinite(s.pause.retryAt));                  // 整体性暂停：到点自动重试
  assert.notStrictEqual(r.stopReason, 'empty');
  assert.deepStrictEqual(s.items.map((i) => i.uid), ids.slice(-2).map(String));
  assert.strictEqual(s.failed.length, Q.FAIL_STREAK);
  assert.strictEqual(s.lastError.message, '接口返回 HTTP 403');
});

test('断网（谁都没收到回应）：发 30 次请求后暂停 fails，没有人进失败列表，所有人都还在队列里；不去查账号是否存在', async () => {
  const h = setup({ blockResult: () => 'transient' });
  const ids = manyIds(Q.FAIL_STREAK + 2);
  await h.enqueue(ids);
  const checked = [];
  await R.runQueue(h.deps(1, { lastError: () => '没收到微博的回应（Failed to fetch）', checkGone: async (uid) => { checked.push(uid); return ''; } }));
  assert.deepStrictEqual(h.blocked, ids.slice(0, Q.FAIL_STREAK).map(String));
  const s = await h.getState();
  assert.strictEqual(s.pause.code, 'fails');
  assert.deepStrictEqual(s.failed, []);
  assert.strictEqual(s.items.length, ids.length);
  assert.deepStrictEqual(checked, []);                          // 网都不通，再发读请求没有意义
  assert.strictEqual(s.lastError.message, '没收到微博的回应（Failed to fetch）');
});

test('短暂掉线：没收到回应的人排到队尾，别人拉完后再试 1 次——网络恢复后成功，谁也没进失败列表', async () => {
  const h = setup({ blockResult: (uid, nth) => ((uid === '1' || uid === '2') && nth <= 2 ? 'transient' : 'ok') });
  await h.enqueue([1, 2, 3, 4]);
  const r = await R.runQueue(h.deps());
  assert.deepStrictEqual(h.blocked, ['1', '2', '3', '4', '1', '2']);
  assert.strictEqual(r.stopReason, 'empty');
  const s = await h.getState();
  assert.deepStrictEqual([s.status, s.counts.done, s.failed.length], ['idle', 4, 0]);
  assert.deepStrictEqual(h.saved, ['3', '4', '1', '2']);
});

test('同一个人两次都没收到回应：第 2 次进失败列表（带原因），一共只发 2 次', async () => {
  const h = setup({ blockResult: (uid) => (uid === '1' ? 'transient' : 'ok') });
  await h.enqueue([1, 2, 3]);
  await R.runQueue(h.deps(1, { lastError: () => '没收到微博的回应' }));
  assert.deepStrictEqual(h.blocked, ['1', '2', '3', '1']);
  const s = await h.getState();
  assert.deepStrictEqual(s.failed.map((x) => [x.uid, x.reason]), [['1', '没收到微博的回应']]);
  assert.strictEqual(s.status, 'idle');
});

test('fail 出队进失败列表，不写已拉黑缓存，继续下一个', async () => {
  const h = setup({ blockResult: (uid) => (uid === '1' ? 'fail' : 'ok') });
  await h.enqueue([1, 2]);
  await R.runQueue(h.deps());
  assert.deepStrictEqual(h.blocked, ['1', '2']);
  assert.deepStrictEqual(h.saved, ['2']);
  const s = await h.getState();
  assert.deepStrictEqual(s.failed.map((f) => f.uid), ['1']);
  assert.strictEqual(s.status, 'idle');
});

test('已拉黑缓存写入失败只告警，不影响队列前进', async () => {
  const h = setup();
  await h.enqueue([1, 2]);
  const saveBlocked = async () => { throw new Error('storage 满了'); };
  const r = await R.runQueue(h.deps(1, { saveBlocked }));
  assert.strictEqual(r.stopReason, 'empty');
  assert.deepStrictEqual(h.blocked, ['1', '2']);
  assert.strictEqual((await h.getState()).counts.done, 2);
});

test('blockOne 抛出意外错误按 fail 上报：这个人直接进失败列表（带这次错误自己的原因），不重试', async () => {
  const h = setup();
  await h.enqueue([1]);
  const blockOne = async (uid) => { h.blocked.push(uid); throw new Error('意外'); };
  await R.runQueue(h.deps(1, { blockOne }));
  assert.deepStrictEqual(h.blocked, ['1']);
  const s = await h.getState();
  assert.strictEqual(s.status, 'idle');                         // 只有 1 人失败：不暂停，队列跑空
  assert.deepStrictEqual(s.items, []);
  assert.deepStrictEqual(s.failed.map((f) => [f.uid, f.reason]), [['1', '意外']]);
});

test('冷却中被暂停则停下且不改写暂停原因', async () => {
  const h = setup({ blockResult: () => 'ratelimited' });
  await h.enqueue([1, 2]);
  let sleepsInCooldown = 0;
  let pausedAtCall = null;
  h.hooks.onSleep = async () => {
    // 首个 blockOne 已返回 ratelimited → 冷却切片中；第 5 片时用户点暂停（另一个标签页发来）
    if (h.blocked.length === 1 && ++sleepsInCooldown === 5) {
      await h.svc.handle({ op: 'pause', myUid: MY }, 2);
      pausedAtCall = h.ops.length;
    }
  };
  const r = await R.runQueue(h.deps());
  assert.strictEqual(r.stopReason, 'stopped');
  assert.strictEqual(h.blocked.length, 1);
  const s = await h.getState();
  assert.strictEqual(s.status, 'paused');
  assert.strictEqual(s.pause.code, 'user');
  // 约 1 秒内停下：暂停之后不再发任何后台消息（这一片 sleep 的回复就是 keepGoing:false）
  assert.strictEqual(h.ops.length, pausedAtCall);
  assert.ok(!h.ops.some((o) => o.op === 'autoPause' || o.op === 'report'));
});

test('两次请求之间的 1 秒等待中被暂停：不再发下一个拉黑请求', async () => {
  const h = setup();
  await h.enqueue([1, 2, 3]);
  h.hooks.onSleep = async () => {
    if (h.blocked.length === 1) await h.svc.handle({ op: 'pause', myUid: MY }, 2);
  };
  const r = await R.runQueue(h.deps());
  assert.strictEqual(r.stopReason, 'stopped');
  assert.deepStrictEqual(h.blocked, ['1']);
  const s = await h.getState();
  assert.strictEqual(s.pause.code, 'user');
  assert.deepStrictEqual(s.items.map((i) => i.uid), ['2', '3']);
});

test('后台不可达时立即退出且不再拉黑', async () => {
  const h = setup();
  await h.enqueue([1, 2, 3]);
  const real = h.makeCall(1);
  let nexts = 0;
  const call = async (op, args) => {
    if (op === 'next' && ++nexts === 2) throw new Error('Extension context invalidated.');
    return real(op, args);
  };
  const r = await R.runQueue(h.deps(1, { call }));
  assert.strictEqual(r.stopReason, 'bg-unavailable');
  assert.deepStrictEqual(h.blocked, ['1']);
  assert.strictEqual(nexts, 2);                            // 不空转重试
});

test('后台在计时睡眠中失联：立即退出且不再拉黑', async () => {
  const h = setup();
  await h.enqueue([1, 2, 3]);
  const real = h.makeCall(1);
  let sleeps = 0;
  const call = async (op, args) => {
    if (op === 'sleep') { sleeps++; throw new Error('Extension context invalidated.'); }
    return real(op, args);
  };
  const r = await R.runQueue(h.deps(1, { call }));
  assert.strictEqual(r.stopReason, 'bg-unavailable');
  assert.deepStrictEqual(h.blocked, ['1']);
  assert.strictEqual(sleeps, 1);
});

test('后台在 claim 时就不可达：不刷白名单、不拉黑', async () => {
  const h = setup();
  await h.enqueue([1]);
  const call = async () => { throw new Error('Extension context invalidated.'); };
  const r = await R.runQueue(h.deps(1, { call }));
  assert.strictEqual(r.stopReason, 'bg-unavailable');
  assert.strictEqual(h.wlCalls.length, 0);
  assert.deepStrictEqual(h.blocked, []);
});

test('另一个标签页持有执行权时不发任何请求', async () => {
  const h = setup();
  await h.enqueue([1, 2]);
  assert.strictEqual((await h.svc.handle({ op: 'claim', myUid: MY }, 7)).ok, true);
  const r = await R.runQueue(h.deps(1));
  assert.strictEqual(r.stopReason, 'not-claimed');
  assert.deepStrictEqual(h.blocked, []);
  assert.strictEqual(h.wlCalls.length, 0);
  assert.strictEqual((await h.getState()).items.length, 2);
});

test('队列为空或已暂停时 claim 失败，不刷白名单', async () => {
  const h = setup();
  let r = await R.runQueue(h.deps());
  assert.strictEqual(r.stopReason, 'not-claimed');
  await h.enqueue([1]);
  await h.svc.handle({ op: 'pause', myUid: MY }, 0);
  r = await R.runQueue(h.deps());
  assert.strictEqual(r.stopReason, 'not-claimed');
  assert.strictEqual(h.wlCalls.length, 0);
  assert.deepStrictEqual(h.blocked, []);
});

test('试跑满 300 停下', async () => {
  const h = setup();
  await h.enqueue(Array.from({ length: 305 }, (_, i) => 100000 + i));
  const r = await R.runQueue(h.deps());
  assert.strictEqual(h.blocked.length, Q.TRIAL_LIMIT);
  assert.strictEqual(r.stopReason, 'not-running');
  const s = await h.getState();
  assert.strictEqual(s.status, 'paused');
  assert.strictEqual(s.pause.code, 'trial');
  assert.strictEqual(s.items.length, 5);
});

test('执行器的白名单刷新间隔与 queue.js 常量一致', () => {
  assert.strictEqual(R.WHITELIST_MAX_AGE_MS, Q.WHITELIST_MAX_AGE_MS);
});

test('queueCall：带上 type/op/myUid 发消息；error / lastError / 抛错 / 无 chrome.runtime 一律 reject', async () => {
  const saved = global.chrome;
  try {
    let sent = null;
    global.chrome = { runtime: { lastError: null, sendMessage: (m, cb) => { sent = m; cb({ state: 'x' }); } } };
    const r = await R.queueCall('get', { a: 1 }, { myUid: '123' });
    assert.deepStrictEqual(r, { state: 'x' });
    assert.deepStrictEqual(sent, { type: 'wb-queue', op: 'get', myUid: '123', a: 1 });

    global.chrome = { runtime: { sendMessage: (m, cb) => cb({ error: '坏' }) } };
    await assert.rejects(R.queueCall('get', {}, { myUid: '123' }), /坏/);

    const rt = { lastError: null, sendMessage: (m, cb) => { rt.lastError = { message: 'Receiving end does not exist.' }; cb(undefined); rt.lastError = null; } };
    global.chrome = { runtime: rt };
    await assert.rejects(R.queueCall('get', {}, { myUid: '123' }), /Receiving end/);

    global.chrome = { runtime: { sendMessage: () => { throw new Error('Extension context invalidated.'); } } };
    await assert.rejects(R.queueCall('get', {}, { myUid: '123' }), /invalidated/);

    global.chrome = { runtime: { sendMessage: (m, cb) => cb(undefined) } };
    await assert.rejects(R.queueCall('get', {}, { myUid: '123' }));       // 空回复视为后台不可达

    global.chrome = {};
    await assert.rejects(R.queueCall('get', {}, { myUid: '123' }));
    delete global.chrome;
    await assert.rejects(R.queueCall('get', {}, { myUid: '123' }));
  } finally {
    if (saved === undefined) delete global.chrome; else global.chrome = saved;
  }
});

test('maybeRunQueue：myUid 为空什么都不做；本标签页已有执行器在跑时不重复启动', async () => {
  const h = setup();
  await h.enqueue([1, 2]);
  let claims = 0;
  const real = h.makeCall(1);
  const call = async (op, args) => { if (op === 'claim') claims++; return real(op, args); };

  R.maybeRunQueue(h.deps(1, { call, myUid: '' }));
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(claims, 0);

  // 第一次启动后在同一 tick 再调两次：只应有一个执行器
  let release;
  const gate = new Promise((r) => { release = r; });
  const buildWhitelist = async () => { await gate; return new Set([MY]); };
  const d = h.deps(1, { call, myUid: MY, buildWhitelist });
  R.maybeRunQueue(d);
  R.maybeRunQueue(d);
  await new Promise((r) => setImmediate(r));
  R.maybeRunQueue(d);
  release();
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(claims, 1);
  assert.deepStrictEqual(h.blocked, ['1', '2']);

  // 跑完之后可以再次启动
  await h.enqueue([3]);
  R.maybeRunQueue(d);
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(claims, 2);
  assert.deepStrictEqual(h.blocked, ['1', '2', '3']);
});

test('maybeRunQueue：只在 weibo.com 主站标签页领执行权；子域（s.weibo.com 等）与未知域名一律不 claim', async () => {
  const h = setup();
  await h.enqueue([1, 2]);
  let claims = 0;
  const real = h.makeCall(1);
  const call = async (op, args) => { if (op === 'claim') claims++; return real(op, args); };
  for (const hostname of ['s.weibo.com', 'm.weibo.com', 'passport.weibo.com', 'card.weibo.com', '', undefined]) {
    R.maybeRunQueue(h.deps(1, { call, myUid: MY, hostname }));
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.strictEqual(claims, 0);
  assert.deepStrictEqual(h.blocked, []);
  assert.strictEqual((await h.getState()).status, 'running');   // 子域没去拉白名单失败、没把队列暂停

  R.maybeRunQueue(h.deps(1, { call, myUid: MY, hostname: 'www.weibo.com' }));
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(claims, 1);
  assert.deepStrictEqual(h.blocked, ['1', '2']);
});

test('isQueueHost 与 ui.isSupportedHost 判据一致（执行器与主页面板同只认主站）', () => {
  const ui = require('../ui.js');
  for (const h of ['weibo.com', 'www.weibo.com', 's.weibo.com', 'm.weibo.cn', 'weibo.com.evil.com', '']) {
    assert.strictEqual(R.isQueueHost(h), ui.isSupportedHost(h), h);
  }
});

// ── 白名单刷新期间的执行权续约（2026-12-19 对抗审查：多标签页互抢执行权的活锁）──
// 慢白名单：逐页经注入的 throttle 抓取（每页推进 perPageMs），每页回调 onProgress；
// shouldStop 为真即按 buildMyWhitelist 的语义抛"被中断"。onPage(p) 供测试在翻页间插入别的标签页/用户操作。
function slowWhitelist(h, { pages, perPageMs, onPage }) {
  return async (o) => {
    h.wlCalls.push(o);
    const run = (o.throttle && o.throttle.run) ? o.throttle.run : (fn) => fn();
    for (let p = 1; p <= pages; p++) {
      if (o.shouldStop && o.shouldStop()) throw new Error('白名单（我的关注）被中断');
      await run(async () => { h.now.advance(perPageMs); });
      if (o.onProgress) o.onProgress(p * 20, pages * 20);
      await new Promise((r) => setImmediate(r));
      if (onPage) await onPage(p);
    }
    if (o.shouldStop && o.shouldStop()) throw new Error('白名单（我的关注）被中断');
    return new Set([MY]);
  };
}

test('白名单刷新超过租约且开着两个标签页：刷新期间持续续约，另一标签页领不到执行权，队列照常推进', async () => {
  const h = setup();
  await h.enqueue([1, 2, 3]);
  const tab2Results = [];
  let lastPoll = h.now();
  // 刷新 45 页 × 1 秒 = 45 秒 > LEASE_MS；另一标签页按 content.js 的 10 秒轮询尝试接手
  const buildWhitelist = slowWhitelist(h, {
    pages: 45, perPageMs: 1000,
    onPage: async () => {
      if (h.now() - lastPoll < 10000) return;
      lastPoll = h.now();
      tab2Results.push((await R.runQueue(h.deps(2, { buildWhitelist: async () => new Set([MY]) }))).stopReason);
    },
  });
  assert.ok(45 * 1000 > Q.LEASE_MS);
  const r = await R.runQueue(h.deps(1, { buildWhitelist }));
  assert.ok(tab2Results.length >= 4, `另一标签页轮询次数 ${tab2Results.length}`);
  assert.ok(tab2Results.every((x) => x === 'not-claimed'), JSON.stringify(tab2Results));
  assert.strictEqual(r.stopReason, 'empty');
  assert.deepStrictEqual(h.blocked, ['1', '2', '3']);
  assert.strictEqual(h.wlCalls.length, 1);                      // 白名单没有被反复全量重拉
  assert.ok(!h.ops.some((o) => o.op === 'autoPause'));
});

test('白名单刷新的翻页等待经后台计时（FETCH_PACING 节奏，绕开隐藏标签页节流）', async () => {
  const h = setup();
  await h.enqueue([1]);
  let throttleOpts = null;
  const createThrottle = (o) => { if (!throttleOpts) throttleOpts = o; return core.createThrottle(o); };
  let sleepsDuringRefresh = null;
  const buildWhitelist = async (o) => {
    h.wlCalls.push(o);
    for (let i = 0; i < 3; i++) await o.throttle.run(async () => {});   // 不推进时钟：后两次须等满间隔
    sleepsDuringRefresh = h.ops.filter((x) => x.op === 'sleep').map((x) => x.args.ms);
    return new Set([MY]);
  };
  await R.runQueue(h.deps(1, { buildWhitelist, createThrottle }));
  assert.strictEqual(throttleOpts.concurrency, core.FETCH_PACING.concurrency);
  assert.strictEqual(throttleOpts.minIntervalMs, core.FETCH_PACING.minIntervalMs);
  assert.ok(sleepsDuringRefresh.length >= 2, `刷新期间后台计时 ${sleepsDuringRefresh.length} 次`);
  assert.ok(sleepsDuringRefresh.every((ms) => ms > 0 && ms <= core.FETCH_PACING.minIntervalMs));
  assert.deepStrictEqual(h.blocked, ['1']);
});

test('白名单刷新期间用户点暂停：经续约回执及时停下，按 stopped 结束，不改写为「白名单拉取失败」', async () => {
  const h = setup();
  await h.enqueue([1, 2]);
  const buildWhitelist = slowWhitelist(h, {
    pages: 20, perPageMs: 1000,
    onPage: async (p) => { if (p === 3) await h.svc.handle({ op: 'pause', myUid: MY }, 2); },
  });
  const r = await R.runQueue(h.deps(1, { buildWhitelist }));
  assert.strictEqual(r.stopReason, 'stopped');
  assert.deepStrictEqual(h.blocked, []);
  assert.ok(!h.ops.some((o) => o.op === 'autoPause'));
  const s = await h.getState();
  assert.strictEqual(s.status, 'paused');
  assert.strictEqual(s.pause.code, 'user');
  assert.strictEqual(s.items.length, 2);
  // 暂停后最多再翻一两页就停，不会把 20 页翻完
  assert.ok(h.now() - 1000 < 10 * 1000, `刷新多跑了 ${h.now() - 1000}ms`);
});

test('运行中 1 小时刷新白名单期间被另一标签页抢走执行权：按 stopped 结束，不暂停队列', async () => {
  const h = setup();
  await h.enqueue([1, 2, 3]);
  let n = 0;
  const slow = slowWhitelist(h, {
    pages: 5, perPageMs: 1000,
    onPage: async (p) => {
      if (p !== 2) return;
      // 模拟执行权被收走（例如本标签页被吊销）：另一标签页领走执行权
      await h.svc.handle({ op: 'pause', myUid: MY }, 2);
      await h.svc.handle({ op: 'resume', myUid: MY }, 2);
      assert.strictEqual((await h.svc.handle({ op: 'claim', myUid: MY }, 2)).ok, true);
    },
  });
  const buildWhitelist = async (o) => (++n === 1 ? (h.wlCalls.push(o), new Set([MY])) : slow(o));
  const blockOne = async (uid) => { h.blocked.push(uid); if (uid === '1') h.now.advance(3600001); return 'ok'; };
  const r = await R.runQueue(h.deps(1, { buildWhitelist, blockOne }));
  assert.strictEqual(r.stopReason, 'stopped');
  assert.deepStrictEqual(h.blocked, ['1']);
  assert.ok(!h.ops.some((o) => o.op === 'autoPause'));
  const s = await h.getState();
  assert.strictEqual(s.status, 'running');
  assert.deepStrictEqual(s.items.map((i) => i.uid), ['2', '3']);
});

test('白名单刷新期间后台失联：返回 bg-unavailable，不暂停、不拉黑', async () => {
  const h = setup();
  await h.enqueue([1]);
  const real = h.makeCall(1);
  const call = async (op, args) => {
    if (op === 'sleep') throw new Error('Extension context invalidated.');
    return real(op, args);
  };
  const buildWhitelist = slowWhitelist(h, { pages: 5, perPageMs: 1000 });
  const r = await R.runQueue(h.deps(1, { call, buildWhitelist }));
  assert.strictEqual(r.stopReason, 'bg-unavailable');
  assert.deepStrictEqual(h.blocked, []);
  assert.ok(!h.ops.some((o) => o.op === 'autoPause'));
});

// 2026-12-19 真机：用户关注 3180 人，执行器开跑强制全量重拉白名单（约 159 次 GET）叠加刚做完的抓取，开跑即 418。
// 用真实 buildMyWhitelist + 10 分钟内校验过的缓存：开跑不应发出任何关注列表请求。
test('真实白名单模块：缓存新鲜时开跑零请求', async () => {
  const h = setup();
  const WL = require('../whitelist.js');
  const mem = {};
  const store = { get: async (k) => ({ [k]: mem[k] }), set: async (o) => { Object.assign(mem, o); } };
  const t = Date.now();
  mem[`wb_whitelist_${MY}`] = { ts: t, checkedAt: t, total: 3180, ids: [MY, '777'] };
  let pages = 0;
  const paginate = async () => { pages++; return { ids: [], endReason: 'exhausted' }; };
  const fetchJson = async () => { pages++; return { users: [], total_number: 3180 }; };
  const buildWhitelist = (o) => WL.buildMyWhitelist({ myUid: MY, paginate, spec: core.API_SPEC.following, store, fetchJson, ...o });
  await h.enqueue([1, '777', 2]);
  await R.runQueue(h.deps(1, { buildWhitelist }));
  assert.strictEqual(pages, 0);
  assert.deepStrictEqual(h.blocked, ['1', '2']);   // 777 在白名单里被跳过
});

test('blockOne 抛意外错误时，上报的原因是这次错误自己的 message，不是上一个人的旧错误', async () => {
  const h = setup();
  await h.enqueue([1]);
  const blockOne = async (uid) => { h.blocked.push(uid); throw new Error('这次的意外'); };
  await R.runQueue(h.deps(1, { blockOne, lastError: () => '上一个人的旧错误' }));
  const s = await h.getState();
  assert.strictEqual(s.failed[0].reason, '这次的意外');
  assert.strictEqual(s.lastError.message, '这次的意外');
});

test('端到端：限流暂停 → 10 分钟内再开跑不发请求 → 到点后自动恢复并接着拉黑', async () => {
  let limited = true;
  const h = setup({ blockResult: () => (limited ? 'ratelimited' : 'ok') });
  await h.enqueue([1, 2]);
  await R.runQueue(h.deps());                                   // 冷却用尽 → 自动暂停 ratelimited
  let s = await h.getState();
  assert.strictEqual(s.pause.code, 'ratelimited');
  assert.ok(Number.isFinite(s.pause.retryAt));
  const sent = h.blocked.length;
  const r1 = await R.runQueue(h.deps());                        // 还没到点：拿不到执行权
  assert.strictEqual(r1.stopReason, 'not-claimed');
  assert.strictEqual(h.blocked.length, sent);
  limited = false;
  h.now.advance(s.pause.retryAt - h.now() + 1);
  await R.runQueue(h.deps());                                   // 到点：自动恢复
  s = await h.getState();
  assert.strictEqual(s.status, 'idle');
  assert.strictEqual(s.counts.done, 2);
  assert.strictEqual(s.autoRetries, 0);                         // 有人成功后清零
});

test('拉黑失败的人若账号不存在：只查 1 次资料接口，直接跳过（不进失败列表），接着拉下一个', async () => {
  const h = setup({ blockResult: (uid) => (uid === '1' ? 'fail' : 'ok') });
  await h.enqueue([1, 2]);
  const checked = [];
  const checkGone = async (uid) => { checked.push(uid); return uid === '1' ? '用户不存在' : ''; };
  await R.runQueue(h.deps(1, { checkGone }));
  assert.deepStrictEqual(h.blocked, ['1', '2']);                 // 1 只发了 1 次
  assert.deepStrictEqual(checked, ['1']);
  const s = await h.getState();
  assert.strictEqual(s.counts.gone, 1);
  assert.deepStrictEqual(s.failed, []);
  assert.strictEqual(s.counts.done, 1);
  assert.strictEqual(s.status, 'idle');
});
test('拉黑失败但账号存在：资料接口每人只查 1 次，拉黑请求也只发 1 次，直接进失败列表', async () => {
  const h = setup({ blockResult: () => 'fail' });
  await h.enqueue([1, 2]);
  const checked = [];
  await R.runQueue(h.deps(1, { checkGone: async (uid) => { checked.push(uid); return ''; }, lastError: () => 'HTTP 500' }));
  assert.deepStrictEqual(h.blocked, ['1', '2']);
  assert.deepStrictEqual(checked, ['1', '2']);
  assert.strictEqual((await h.getState()).failed[0].reason, 'HTTP 500');
});
test('资料接口本身出错：不影响队列，按原来的失败流程走', async () => {
  const h = setup({ blockResult: () => 'fail' });
  await h.enqueue([1]);
  await R.runQueue(h.deps(1, { checkGone: async () => { throw new Error('boom'); } }));
  assert.strictEqual((await h.getState()).failed.length, 1);
});

test('查账号是否存在时撞限流：本次开跑不再查（不拿 GET 去放大限流），其余人照原失败流程', async () => {
  const h = setup({ blockResult: () => 'fail' });
  await h.enqueue([1, 2, 3]);
  let checks = 0;
  const checkGone = async () => { checks++; throw Object.assign(new Error('接口限流 HTTP 418'), { code: 'RATE_LIMITED' }); };
  await R.runQueue(h.deps(1, { checkGone }));
  assert.strictEqual(checks, 1);
  assert.strictEqual((await h.getState()).failed.length, 3);
});

// 对抗审查 51c192a：每个失败的人查 1 次资料接口（GET，不经节流器）。失败就跳过之后，高失败率时最多约每秒 1 次，
// 5 分钟 270 次，叠加白名单全量（约 159 次）会自己撞上 418（A.6.4：约 300 次 GET / 5 分钟）。给它一个预算。
test('查账号是否存在有预算：5 分钟内最多 100 次；用完时等窗口腾出位置再查，不把人直接记成失败', async () => {
  assert.deepStrictEqual(R.GONE_CHECK_BUDGET, { max: 100, windowMs: 5 * 60 * 1000 });
  const h = setup({ blockResult: (uid) => (Number(uid) % 2 ? 'fail' : 'ok') });   // 一半人失败，夹着成功，不触发连续失败保险
  const ids = Array.from({ length: 900 }, (_, i) => 1000 + i);
  await h.enqueue(ids);
  const s0 = await h.getState(); s0.trial.passed = true; await h.store.set({ [`wb_queue_${MY}`]: s0 });
  const checkedAt = [];
  await R.runQueue(h.deps(1, { checkGone: async () => { checkedAt.push(h.now()); return ''; } }));
  const s = await h.getState();
  assert.strictEqual(s.status, 'idle');
  assert.strictEqual(s.failed.length, 450);
  for (const t of checkedAt) {
    const inWindow = checkedAt.filter((x) => x <= t && t - x < 5 * 60 * 1000).length;
    assert.ok(inWindow <= 100, `5 分钟窗口内查了 ${inWindow} 次`);
  }
  assert.strictEqual(checkedAt.length, 450, '每个失败的人都查到了（等位置，不跳过）');
  assert.ok(checkedAt[100] - checkedAt[0] >= 5 * 60 * 1000, '第 101 次查询与第 1 次至少隔 5 分钟');
});

// 2026-12-20 真机：队头连着 92 + 35 = 127 个资料页打不开的账号。预算用完就把剩下的人记成失败的话，
// 连续 30 个"失败"又会触发整体暂停，暂停原因还写成"断网、登录失效或风控"（对抗审查 edade45 第 2 条）。
test('队头连着 200 个账号不存在的人：预算用完后等窗口，全部记成账号不存在，不暂停、没有人进失败列表', async () => {
  const h = setup({ blockResult: () => 'fail' });
  const ids = Array.from({ length: 200 }, (_, i) => 1000 + i);
  await h.enqueue(ids);
  let gets = 0; const at = [];
  const r = await R.runQueue(h.deps(1, {
    checkGone: async () => { gets++; at.push(h.now()); return '账号不存在或已被封（资料页打不开）'; },
    checkAlive: async () => { gets++; at.push(h.now()); return true; },
  }));
  const s = await h.getState();
  assert.strictEqual(r.stopReason, 'empty');
  assert.deepStrictEqual([s.status, s.pause, s.counts.gone, s.failed.length], ['idle', null, 200, 0]);
  for (const t of at) assert.ok(at.filter((x) => x <= t && t - x < 5 * 60 * 1000).length <= 100, '任何 5 分钟窗口内 GET 不超过 100 次');
});

test('预算满了是在发下一个人的拉黑请求之前等，不是之后：等待期间没有"发过请求还没上报"的人（对抗复审 d62c1d0：否则暂停再继续时别的标签页会对同一个人重发）', async () => {
  const h = setup({ blockResult: () => 'fail' });
  await h.enqueue(Array.from({ length: 150 }, (_, i) => 1000 + i));
  let gets = 0, waits = 0;
  h.hooks.onSleep = async () => {
    if (gets < 99) return;
    waits++;
    const head = (await h.getState()).items[0];
    assert.ok(head && !h.blocked.includes(head.uid), `等预算时队头 ${head && head.uid} 的拉黑请求已经发出去了`);
  };
  await R.runQueue(h.deps(1, { checkGone: async () => { gets++; return '用户不存在'; }, checkAlive: async () => { gets++; return true; } }));
  const s = await h.getState();
  assert.ok(waits > 50, `应当等过预算（等了 ${waits} 次）`);
  assert.deepStrictEqual([s.status, s.counts.gone, s.failed.length], ['idle', 150, 0]);
  assert.strictEqual(h.blocked.length, 150, '每人只发 1 次拉黑请求');
});

test('等预算期间用户点了暂停：直接结束本次开跑，队头那个人还没发过请求、不上报、留在队列里', async () => {
  const h = setup({ blockResult: () => 'fail' });
  await h.enqueue(Array.from({ length: 150 }, (_, i) => 1000 + i));
  let gets = 0, sleepsAfterFull = 0;
  h.hooks.onSleep = async () => { if (gets >= 99 && ++sleepsAfterFull === 5) await h.svc.handle({ op: 'pause', myUid: MY }, 0); };
  const r = await R.runQueue(h.deps(1, { checkGone: async () => { gets++; return '用户不存在'; }, checkAlive: async () => { gets++; return true; } }));
  const s = await h.getState();
  assert.strictEqual(r.stopReason, 'stopped');
  assert.strictEqual(s.status, 'paused');
  assert.strictEqual(s.failed.length, 0);
  assert.strictEqual(h.blocked.length, s.counts.gone, '发过拉黑请求的人都已上报');
  assert.ok(!h.blocked.includes(s.items[0].uid));
});

test('blockOne 返回不认识的结果：按 fail 上报，只发 1 次、直接进失败列表（不当成"没收到回应"再试）', async () => {
  const h = setup({ blockResult: (uid) => (uid === '1' ? 'weird' : 'ok') });
  await h.enqueue([1, 2, 3]);
  await R.runQueue(h.deps());
  assert.deepStrictEqual(h.blocked, ['1', '2', '3']);
  const s = await h.getState();
  assert.deepStrictEqual([s.status, s.failed.map((x) => x.uid)], ['idle', ['1']]);
});


// ── 2026-12-20：相信"账号不存在"之前先做对照检查 ─────────────────────────
// 真机：队头连着 92 个资料页打不开的账号。旧的保险是"最近 10 人里 8 个不存在就暂停等人确认"——正好每次都停。
// 换成对照检查：先确认资料接口对一个肯定存在的账号（刚拉黑成功的人，没有就用我自己）能正常返回，再相信"不存在"。
test('对照检查：本次开跑第一次判"不存在"之前查一次对照账号（还没人成功 → 查我自己），通过才记 gone', async () => {
  const h = setup({ blockResult: () => 'fail' });
  await h.enqueue([1, 2, 3]);
  const order = [];
  await R.runQueue(h.deps(1, {
    checkGone: async (uid) => { order.push(`gone?${uid}`); return '用户不存在'; },
    checkAlive: async (uid) => { order.push(`alive?${uid}`); return true; },
  }));
  assert.deepStrictEqual(order, ['gone?1', `alive?${MY}`, 'gone?2', 'gone?3']);
  const s = await h.getState();
  assert.strictEqual(s.counts.gone, 3);
  assert.strictEqual(s.failed.length, 0);
});

test('对照检查：有人拉黑成功过就拿最近成功的那个人当对照（他的资料页刚才还在）', async () => {
  const h = setup({ blockResult: (uid) => (uid === '1' || uid === '2' ? 'ok' : 'fail') });
  await h.enqueue([1, 2, 3]);
  const alive = [];
  await R.runQueue(h.deps(1, { checkGone: async () => '用户不存在', checkAlive: async (uid) => { alive.push(uid); return true; } }));
  assert.deepStrictEqual(alive, ['2']);
  assert.strictEqual((await h.getState()).counts.gone, 1);
});

test('对照检查没通过：这个人按普通失败记（不是 gone），本次开跑不再查"是否存在"', async () => {
  const h = setup({ blockResult: () => 'fail' });
  await h.enqueue([1, 2, 3, 4]);
  const goneChecks = [], aliveChecks = [];
  await R.runQueue(h.deps(1, {
    checkGone: async (uid) => { goneChecks.push(uid); return '用户不存在'; },
    checkAlive: async (uid) => { aliveChecks.push(uid); return false; },
    lastError: () => '接口返回 HTTP 400',
  }));
  assert.deepStrictEqual(goneChecks, ['1'], '对照没过之后不再查');
  assert.deepStrictEqual(aliveChecks, [MY]);
  const s = await h.getState();
  assert.strictEqual(s.counts.gone, 0, '一个都不能记成账号不存在');
  assert.deepStrictEqual(s.failed.map((f) => f.uid), ['1', '2', '3', '4']);
  assert.strictEqual(s.failed[0].reason, '接口返回 HTTP 400');
});

test('对照检查撞限流 / 抛错：同样不相信，这个人按普通失败记，本次开跑不再查', async () => {
  for (const err of [Object.assign(new Error('接口限流 HTTP 418'), { code: 'RATE_LIMITED' }), new Error('boom')]) {
    const h = setup({ blockResult: () => 'fail' });
    await h.enqueue([1, 2]);
    let goneChecks = 0;
    await R.runQueue(h.deps(1, { checkGone: async () => { goneChecks++; return '用户不存在'; }, checkAlive: async () => { throw err; } }));
    const s = await h.getState();
    assert.strictEqual(s.counts.gone, 0);
    assert.strictEqual(s.failed.length, 2);
    assert.strictEqual(goneChecks, 1);
  }
});

test('对照检查每 GONE_CONTROL_EVERY（25）个"不存在"重做一次：51 个连着的"不存在"恰好查 3 次（第 1、26、51 个之前）', async () => {
  assert.strictEqual(R.GONE_CONTROL_EVERY, 25);
  const h = setup({ blockResult: () => 'fail' });
  await h.enqueue(Array.from({ length: 51 }, (_, i) => 100 + i));
  let alive = 0;
  await R.runQueue(h.deps(1, {
    checkGone: async () => '用户不存在', checkAlive: async () => { alive++; return true; },
    createThrottle: () => ({ run: (fn) => fn() }),              // 不走节拍：时间不动，排除"信任过期"的影响
  }));
  assert.strictEqual((await h.getState()).counts.gone, 51);
  assert.strictEqual(alive, 3);
});

test('对照检查的信任有时限（GONE_CONTROL_TTL_MS = 60 秒）：恰好 60 秒还算数，多 1 毫秒就重新查，不沿用几小时前的结论', async () => {
  assert.strictEqual(R.GONE_CONTROL_TTL_MS, 60000);
  const h = setup({ blockResult: (uid) => (['101', '103', '105'].includes(uid) ? 'fail' : 'ok') });
  await h.enqueue([101, 102, 103, 104, 105]);
  const alive = [];
  let passedAt = 0;
  await R.runQueue(h.deps(1, {
    // 103：把时钟拨到"对照通过后恰好 60 秒"；105：拨到"上次对照通过后 60 秒零 1 毫秒"
    checkGone: async (uid) => {
      if (uid === '103') h.now.t = passedAt + R.GONE_CONTROL_TTL_MS;
      if (uid === '105') h.now.t = passedAt + R.GONE_CONTROL_TTL_MS + 1;
      return '用户不存在';
    },
    checkAlive: async (uid) => { alive.push(uid); passedAt = h.now(); return true; },
  }));
  // 101：第一次，查（还没人成功 → 查我自己）；103：恰好 60 秒，不查；105：超过 60 秒，重新查（对照是刚成功的 104）
  assert.deepStrictEqual(alive, [MY, '104']);
  assert.strictEqual((await h.getState()).counts.gone, 3);
});

test('执行器上报失败时带上"是不是针对这个人的拒绝"（personal）：只有 blocker 说是才带 true；账号不存在 / 没收到回应 / 意外错误不带', async () => {
  const h = setup({ blockResult: (uid) => (uid === '3' ? 'transient' : 'fail') });
  await h.enqueue([1, 2, 3]);
  let n = 0;
  await R.runQueue(h.deps(1, { lastPersonal: () => (++n === 1), lastError: () => 'x' }));
  const reps = h.ops.filter((o) => o.op === 'report').map((o) => [o.args.uid, o.args.result, o.args.personal]);
  assert.deepStrictEqual(reps.slice(0, 3), [['1', 'fail', true], ['2', 'fail', undefined], ['3', 'transient', undefined]]);
  const g = setup({ blockResult: () => 'fail' });
  await g.enqueue([1]);
  await R.runQueue(g.deps(1, { lastPersonal: () => true, checkGone: async () => '用户不存在' }));
  assert.deepStrictEqual(g.ops.filter((o) => o.op === 'report').map((o) => [o.args.result, o.args.personal]), [['gone', undefined]]);
  const u = setup({ blockResult: () => { throw new Error('boom'); } });
  await u.enqueue([1]);
  await R.runQueue(u.deps(1, { lastPersonal: () => true }));
  assert.deepStrictEqual(u.ops.filter((o) => o.op === 'report').map((o) => [o.args.result, o.args.personal]), [['fail', undefined]]);
});

test('对照账号：重复拉黑成功（already）的人也算"肯定存在"', async () => {
  const h = setup({ blockResult: (uid) => (uid === '1' ? 'already' : 'fail') });
  await h.enqueue([1, 2]);
  const alive = [];
  await R.runQueue(h.deps(1, { checkGone: async () => '用户不存在', checkAlive: async (uid) => { alive.push(uid); return true; } }));
  assert.deepStrictEqual(alive, ['1']);
});

test('对照检查轮不到预算（等满一个窗口还是没位置）：不相信"不存在"，这个人按普通失败记', async () => {
  const saved = R.GONE_CHECK_BUDGET.max;
  R.GONE_CHECK_BUDGET.max = 1;                                  // 只够查这个人自己，对照检查没有位置
  try {
    const h = setup({ blockResult: () => 'fail' });
    await h.enqueue([1]);
    let alive = 0;
    await R.runQueue(h.deps(1, {
      checkGone: async () => '用户不存在', checkAlive: async () => { alive++; return true; },
      now: () => 5000,                                          // 时间不走：窗口永远腾不出位置
    }));
    const s = await h.getState();
    assert.strictEqual(alive, 0);
    assert.strictEqual(s.counts.gone, 0);
    assert.deepStrictEqual(s.failed.map((f) => f.uid), ['1']);
  } finally { R.GONE_CHECK_BUDGET.max = saved; }
});

test('对照检查也记进"查账号是否存在"的 5 分钟预算', async () => {
  const h = setup({ blockResult: () => 'fail' });
  const n = R.GONE_CHECK_BUDGET.max + 20;
  await h.enqueue(Array.from({ length: n }, (_, i) => 1000 + i));
  let gets = 0;
  await R.runQueue(h.deps(1, {
    checkGone: async () => { gets++; return '用户不存在'; },
    checkAlive: async () => { gets++; return true; },
    now: (() => { const t = 5000; return () => t; })(),          // 时间不走：全落在同一个 5 分钟窗口里
    createThrottle: () => ({ run: (fn) => fn() }),
  }));
  assert.ok(gets <= R.GONE_CHECK_BUDGET.max, `两种 GET 合计 ${gets} 次，不得超过预算 ${R.GONE_CHECK_BUDGET.max}`);
  assert.ok(gets >= R.GONE_CHECK_BUDGET.max - 1);
});
