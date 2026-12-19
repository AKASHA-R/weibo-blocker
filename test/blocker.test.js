'use strict';
const test = require('node:test');
const assert = require('node:assert');
const core = require('../core.js');
const { blockWithWhitelist, blockUid } = require('../blocker.js');

const noSleep = async () => {};

// ── 测试用假 throttle：按 docs/superpowers/plans/2026-12-18-speed-completeness-namepage.md 的
// createThrottle 契约写的最小实现（不测间隔，只测并发上限/冷却重试/放弃/中断）：
// - 同时在跑的 fn ≤ concurrency；排队按 FIFO。
// - fn 抛 err.code==='RATE_LIMITED' → 连续冷却计数+1，回调 onCooldown(ms, nth)、sleep(ms)，然后**重试同一个 fn**；
//   连续冷却次数 > maxCooldowns → reject 原错误。任一 fn 成功即清零连续计数（全局）。
// - 每次（重新）启动 fn 前若 shouldStop() 为真 → reject {code:'STOPPED'}。
// - 其他错误原样 reject，不重试。
function fakeThrottle(o = {}) {
  const concurrency = o.concurrency || 1;
  const maxCooldowns = o.maxCooldowns != null ? o.maxCooldowns : 3;
  const shouldStop = o.shouldStop || (() => false);
  const onCooldown = o.onCooldown || (() => {});
  const sleep = o.sleep || noSleep;
  const stats = { active: 0, maxActive: 0, cooldowns: 0, starts: 0, opts: o };
  let consecutive = 0;
  const queue = [];
  const pump = () => {
    while (stats.active < concurrency && queue.length) {
      const job = queue.shift();
      stats.active++;
      stats.maxActive = Math.max(stats.maxActive, stats.active);
      job().finally(() => { stats.active--; pump(); });
    }
  };
  function run(fn) {
    return new Promise((resolve, reject) => {
      queue.push(async () => {
        for (;;) {
          if (shouldStop()) { reject(Object.assign(new Error('stopped'), { code: 'STOPPED' })); return; }
          try {
            stats.starts++;
            const v = await fn();
            consecutive = 0;
            resolve(v);
            return;
          } catch (e) {
            if (e && e.code === 'RATE_LIMITED') {
              consecutive++;
              stats.cooldowns++;
              if (consecutive > maxCooldowns) { reject(e); return; }
              const ms = 60000 * 2 ** (consecutive - 1);
              onCooldown(ms, consecutive);
              await sleep(ms);
              continue;
            }
            reject(e);
            return;
          }
        }
      });
      pump();
    });
  }
  return { run, snapshot: () => ({ concurrency, minIntervalMs: o.minIntervalMs || 0, cooldowns: stats.cooldowns }), stats };
}

// 本分支的 core.js 还没有 createThrottle / SPEED_PRESETS（另一个子代理并行实现中）。
// 未注入 throttle 的旧测试走 blocker 的默认路径（core.createThrottle），缺失时用假实现顶上；
// 合并后这里不再生效，旧测试就会直接跑真实 createThrottle——顺带做一次集成对拍。
if (typeof core.createThrottle !== 'function') core.createThrottle = (o) => fakeThrottle(o);

// 临时替换 core 上的若干属性，跑完恢复
async function withCore(patch, fn) {
  const saved = {};
  for (const k of Object.keys(patch)) { saved[k] = core[k]; core[k] = patch[k]; }
  try { return await fn(); } finally { for (const k of Object.keys(saved)) core[k] = saved[k]; }
}

// 可控的 blockOne：每个 uid 返回一个 deferred，测试决定何时、以何结果完成（用于模拟并发完成顺序）
function deferredBlockOne() {
  const pending = new Map();
  const calls = [];
  const blockOne = (u) => new Promise((resolve) => { calls.push(u); pending.set(u, resolve); });
  const settle = (u, status) => { const r = pending.get(u); pending.delete(u); r(status); };
  return { blockOne, settle, calls, pending };
}
const tick = () => new Promise((r) => setImmediate(r));

// 账目恒等式：每个 id 恰好落在一类里
function assertAccounting(r, total) {
  assert.strictEqual(r.success + r.fail + r.skipped + r.remaining.length, total, '每个 id 必须恰好归入 success/fail/skipped/remaining 之一');
}

// ───────────────────────── blockUid ─────────────────────────

test('blockUid: {ok:1,is_new:false} → already（A.6.5 实测：重复拉黑是 ok:1 + is_new:false）', async () => {
  const r = await blockUid('1', { weiboPost: async () => ({ ok: 1, is_new: false, is_delete: false, result: 'xxxx' }) });
  assert.strictEqual(r, 'already');
});

test('blockUid: {ok:1} → ok；{ok:1,is_new:true} → ok', async () => {
  assert.strictEqual(await blockUid('1', { weiboPost: async () => ({ ok: 1 }) }), 'ok');
  assert.strictEqual(await blockUid('1', { weiboPost: async () => ({ ok: 1, is_new: true }) }), 'ok');
});

// 2026-12-18 对抗审查（并发 I1）推翻旧语义"任何抛错都按限流"：XSRF 失效（403）/非 JSON 等会被冷却 7 分钟后
// 才以"限流"名义中止，掩盖真实原因。现在只有真 418（code=RATE_LIMITED）走冷却。
// 2026-12-18 后台队列：其余抛错（HTTP 错误/非 JSON/网络错误）是临时性失败 → 'transient'（队列里留在队头重试，
// 仍计入连续失败 3 次停机）；接口有响应且明确拒绝的才是确定性失败 'fail'（见下方 ok:0 未知）。
test('blockUid: 只有 RATE_LIMITED（HTTP 418）→ ratelimited；其他抛错 → transient', async () => {
  assert.strictEqual(await blockUid('1', { weiboPost: async () => { throw new Error('接口返回 HTTP 403'); } }), 'transient');
  assert.strictEqual(await blockUid('1', { weiboPost: async () => { throw new Error('拉黑接口返回非JSON'); } }), 'transient');
  assert.strictEqual(await blockUid('1', { weiboPost: async () => { throw Object.assign(new Error('418'), { code: 'RATE_LIMITED', status: 418 }); } }), 'ratelimited');
});

test('blockUid: 请求体与 A.5 一致，uid 经 normalizeUid', async () => {
  let seen;
  await blockUid(123, { weiboPost: async (path, body) => { seen = { path, body }; return { ok: 1 }; } });
  assert.deepStrictEqual(seen, { path: '/ajax/statuses/filterUser', body: { uid: '123', status: '1', interact: '1', follow: '1' } });
});

test('blockUid: 文本正则兜底仍保留（ok 非 1 时）', async () => {
  assert.strictEqual(await blockUid('1', { weiboPost: async () => ({ ok: 0, message: '已经屏蔽过了' }) }), 'already');
  assert.strictEqual(await blockUid('1', { weiboPost: async () => ({ ok: 0, msg: '操作频繁' }) }), 'ratelimited');
  assert.strictEqual(await blockUid('1', { weiboPost: async () => ({ ok: 0, message: '未知' }) }), 'fail');
});

// ─────────────── blockWithWhitelist：旧测试（兼容 blockMs/sleep） ───────────────

test('命中白名单的跳过，不调用拉黑', async () => {
  const called = [];
  const wl = new Set(['200', '999']);
  const r = await blockWithWhitelist(['100', '200', '300'], wl, {
    blockOne: async (u) => { called.push(u); return 'ok'; }, sleep: noSleep, blockMs: 0,
  });
  assert.deepStrictEqual(called.sort(), ['100', '300']);
  assert.strictEqual(r.skipped, 1);
  assert.strictEqual(r.success, 2);
});

test('自己（在白名单里）绝不被拉黑', async () => {
  const called = [];
  const wl = new Set(['999']);
  await blockWithWhitelist(['999'], wl, { blockOne: async (u) => { called.push(u); return 'ok'; }, sleep: noSleep, blockMs: 0 });
  assert.strictEqual(called.length, 0);
});

test('already 计入 success，不算失败', async () => {
  const r = await blockWithWhitelist(['1', '2'], new Set(), {
    blockOne: async () => 'already', sleep: noSleep, blockMs: 0,
  });
  assert.strictEqual(r.success, 2);
  assert.strictEqual(r.fail, 0);
});

test('fail 被收集进 failedIds', async () => {
  const r = await blockWithWhitelist(['1', '2', '3'], new Set(), {
    blockOne: async (u) => (u === '2' ? 'fail' : 'ok'), sleep: noSleep, blockMs: 0,
  });
  assert.deepStrictEqual(r.failedIds, ['2']);
  assert.strictEqual(r.fail, 1);
});

// 2026-12-18 改：旧断言「ratelimited 立即停、只打 1 次」被新契约推翻——ratelimited 现在交给 throttle
// 冷却+重试，throttle 放弃后才 aborted（依据 A.6.4 418 冷却 2–3 分钟可恢复、A.6.5 吞吐实测）。
test('ratelimited 经 throttle 冷却重试，throttle 放弃后 aborted=true、abortReason=ratelimited，剩余不再打', async () => {
  const th = fakeThrottle({ concurrency: 1, maxCooldowns: 3 });
  let calls = 0;
  const r = await blockWithWhitelist(['1', '2', '3'], new Set(), {
    blockOne: async () => { calls++; return 'ratelimited'; }, sleep: noSleep, blockMs: 0, throttle: th,
  });
  assert.strictEqual(r.aborted, true);
  assert.strictEqual(r.abortReason, 'ratelimited');
  assert.strictEqual(calls, 4);   // 1 次 + 3 次冷却后重试，之后放弃；'2'/'3' 一次都不打
});

// 2026-12-18 改：加 speed:'safe'（concurrency 1）。默认 normal 是 4 并发，「已在途的允许跑完」，
// 打满 4 个才停，断言 calls===3 只在串行下成立；并发下的同一语义见下方新测试。
test('连续失败达到阈值即退避，即便从未被识别为 ratelimited（兜底 A.5 判据不准的风险）', async () => {
  let calls = 0;
  const r = await blockWithWhitelist(['1', '2', '3', '4', '5'], new Set(), {
    blockOne: async () => { calls++; return 'fail'; }, sleep: noSleep, blockMs: 0, consecutiveFailAbort: 3, speed: 'safe',
  });
  assert.strictEqual(r.aborted, true);
  assert.strictEqual(calls, 3);   // 连续3次fail后停，不打满5个
  assert.strictEqual(r.fail, 3);
});

// 2026-12-18 改：同上，加 speed:'safe' 固定串行，否则 6 个同批进入 4 并发，完成顺序决定的计数不再是 6。
test('连续失败计数遇到 ok/already 会清零，不会跨越成功中断累加', async () => {
  let calls = 0;
  const sequence = ['fail', 'fail', 'ok', 'fail', 'fail', 'fail'];
  const r = await blockWithWhitelist(['1', '2', '3', '4', '5', '6'], new Set(), {
    blockOne: async () => sequence[calls++], sleep: noSleep, blockMs: 0, consecutiveFailAbort: 3, speed: 'safe',
  });
  assert.strictEqual(r.aborted, true);
  assert.strictEqual(calls, 6);   // 前2次fail被第3次ok清零，后3次fail才触发退避，共打了6次
});

test('whitelist 传 null/undefined 时抛错，不静默降级成空 Set（否则谁都不会被跳过，包括自己）', async () => {
  await assert.rejects(
    () => blockWithWhitelist(['1', '2'], null, { blockOne: async () => 'ok', sleep: noSleep, blockMs: 0 }),
    /whitelist/
  );
  await assert.rejects(
    () => blockWithWhitelist(['1', '2'], undefined, { blockOne: async () => 'ok', sleep: noSleep, blockMs: 0 }),
    /whitelist/
  );
});

test('shouldStop 中途中断，已拉黑的不回滚', async () => {
  let n = 0;
  const r = await blockWithWhitelist(['1', '2', '3', '4'], new Set(), {
    blockOne: async () => 'ok', shouldStop: () => (++n > 2), sleep: noSleep, blockMs: 0,
  });
  assert.ok(r.success <= 2);
  assert.strictEqual(r.aborted, true);
});

// ─────────────── blockWithWhitelist：新契约（并发） ───────────────

test('白名单是数组/对象（非 Set）也 throw', async () => {
  await assert.rejects(() => blockWithWhitelist(['1'], ['1'], { blockOne: async () => 'ok', throttle: fakeThrottle() }), /whitelist/);
  await assert.rejects(() => blockWithWhitelist(['1'], {}, { blockOne: async () => 'ok', throttle: fakeThrottle() }), /whitelist/);
});

test('并发下：白名单（含自己）不发请求；uid 经 normalizeUid 比较', async () => {
  const th = fakeThrottle({ concurrency: 4 });
  const called = [];
  const r = await blockWithWhitelist([1, '2', 999, ' 3 ', '4'], new Set(['999', '3']), {
    blockOne: async (u) => { called.push(u); return 'ok'; }, throttle: th,
  });
  assert.deepStrictEqual(called.sort(), ['1', '2', '4']);
  assert.strictEqual(r.skipped, 2);
  assert.strictEqual(r.success, 3);
  assert.deepStrictEqual(r.blockedIds, ['1', '2', '4']);
  assert.strictEqual(th.stats.maxActive > 1, true, '确实并发跑了');
  assertAccounting(r, 5);
});

test('并发上限交给 throttle：在途数不超过 concurrency', async () => {
  const th = fakeThrottle({ concurrency: 3 });
  const d = deferredBlockOne();
  const p = blockWithWhitelist(['1', '2', '3', '4', '5', '6'], new Set(), { blockOne: d.blockOne, throttle: th });
  await tick();
  assert.deepStrictEqual(d.calls, ['1', '2', '3']);
  d.settle('2', 'ok'); await tick();
  assert.deepStrictEqual(d.calls, ['1', '2', '3', '4']);
  for (const u of ['1', '3', '4']) d.settle(u, 'ok');
  await tick();
  for (const u of ['5', '6']) d.settle(u, 'ok');
  const r = await p;
  assert.strictEqual(th.stats.maxActive, 3);
  assert.strictEqual(r.success, 6);
  assert.strictEqual(r.aborted, false);
  assert.strictEqual(r.abortReason, null);
  assert.deepStrictEqual(r.remaining, []);
});

test('ratelimited 经 throttle 冷却后重试成功 → 计入 success，不 abort；onCooldown 被调用', async () => {
  const cooldowns = [];
  const th = fakeThrottle({ concurrency: 2, onCooldown: (ms, nth) => cooldowns.push([ms, nth]) });
  const tries = {};
  const r = await blockWithWhitelist(['1', '2', '3'], new Set(), {
    blockOne: async (u) => { tries[u] = (tries[u] || 0) + 1; return (u === '2' && tries[u] === 1) ? 'ratelimited' : 'ok'; },
    throttle: th,
  });
  assert.strictEqual(tries['2'], 2);
  assert.strictEqual(r.success, 3);
  assert.strictEqual(r.fail, 0);
  assert.strictEqual(r.aborted, false);
  assert.deepStrictEqual(r.blockedIds, ['1', '2', '3']);
  assert.deepStrictEqual(cooldowns, [[60000, 1]]);
});

test('传给 throttle.run 的 fn 在 ratelimited 时抛 code=RATE_LIMITED 的错误（throttle 只认 err.code）', async () => {
  const seen = [];
  const th = {
    run: async (fn) => { try { return await fn(); } catch (e) { seen.push(e); throw e; } },
    snapshot: () => ({}),
  };
  await blockWithWhitelist(['1'], new Set(), { blockOne: async () => 'ratelimited', throttle: th });
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0].code, 'RATE_LIMITED');
  assert.ok(seen[0] instanceof Error);
});

test('throttle 放弃 → aborted、abortReason=ratelimited，remaining = 未拉成的 id（含被限流放弃的那个，不含白名单）', async () => {
  const th = fakeThrottle({ concurrency: 1, maxCooldowns: 2 });
  const called = [];
  const r = await blockWithWhitelist(['1', '2', 'w', '3', '4'], new Set(['w']), {
    blockOne: async (u) => { called.push(u); return u === '1' ? 'ok' : 'ratelimited'; },
    throttle: th,
  });
  assert.strictEqual(r.aborted, true);
  assert.strictEqual(r.abortReason, 'ratelimited');
  assert.deepStrictEqual(called, ['1', '2', '2', '2']);  // '2' 1 次 + 2 次重试后放弃；'3'/'4' 从未发出
  assert.strictEqual(r.success, 1);
  assert.strictEqual(r.fail, 0);
  assert.strictEqual(r.skipped, 1);
  assert.deepStrictEqual(r.blockedIds, ['1']);
  assert.deepStrictEqual(r.remaining, ['2', '3', '4']);
  assertAccounting(r, 5);
});

test('并发下连续 fail（按完成顺序）达阈值 → abortReason=fails，不再发新请求，在途的跑完并计数', async () => {
  const th = fakeThrottle({ concurrency: 4 });
  const d = deferredBlockOne();
  const p = blockWithWhitelist(['1', '2', '3', '4', '5', '6', '7'], new Set(), {
    blockOne: d.blockOne, throttle: th, consecutiveFailAbort: 3,
  });
  await tick();
  assert.deepStrictEqual(d.calls, ['1', '2', '3', '4']);
  // 完成顺序：4 fail, 2 fail, 1 fail → 连续 3 次 fail（与输入顺序无关）
  d.settle('4', 'fail'); await tick();
  d.settle('2', 'fail'); await tick();
  d.settle('1', 'fail'); await tick();
  // 达阈值后，即便有空位也不再发新请求；'5'/'6' 已因前两次完成而发出，属于在途
  const inflight = d.calls.filter((u) => !['1', '2', '4'].includes(u));
  for (const u of inflight) d.settle(u, 'ok');
  const r = await p;
  assert.strictEqual(r.aborted, true);
  assert.strictEqual(r.abortReason, 'fails');
  assert.ok(!d.calls.includes('7'), `阈值触发后不应再发新请求，实际发了 ${d.calls}`);
  assert.deepStrictEqual(r.failedIds, ['1', '2', '4']);
  assert.strictEqual(r.fail, 3);
  assert.strictEqual(r.success, inflight.length, '在途的跑完并计数');
  assert.deepStrictEqual(r.remaining, ['1', '2', '3', '4', '5', '6', '7'].filter((u) => !d.calls.includes(u)));
  assertAccounting(r, 7);
});

test('并发下 ok/already 清零连续 fail 计数（按完成顺序）', async () => {
  const th = fakeThrottle({ concurrency: 4 });
  const d = deferredBlockOne();
  const p = blockWithWhitelist(['1', '2', '3', '4'], new Set(), { blockOne: d.blockOne, throttle: th, consecutiveFailAbort: 3 });
  await tick();
  d.settle('1', 'fail'); await tick();
  d.settle('2', 'fail'); await tick();
  d.settle('3', 'already'); await tick();
  d.settle('4', 'fail');
  const r = await p;
  assert.strictEqual(r.aborted, false);
  assert.strictEqual(r.fail, 3);
  assert.strictEqual(r.already, 1);
  assert.strictEqual(r.success, 1);
});

test('shouldStop → aborted、abortReason=stopped，不再发新请求，remaining 是没发出的', async () => {
  const th = fakeThrottle({ concurrency: 2 });
  const d = deferredBlockOne();
  let stop = false;
  const p = blockWithWhitelist(['1', '2', '3', '4', '5'], new Set(), {
    blockOne: d.blockOne, throttle: th, shouldStop: () => stop,
  });
  await tick();
  assert.deepStrictEqual(d.calls, ['1', '2']);
  stop = true;
  d.settle('1', 'ok'); d.settle('2', 'ok');
  const r = await p;
  assert.deepStrictEqual(d.calls, ['1', '2']);
  assert.strictEqual(r.aborted, true);
  assert.strictEqual(r.abortReason, 'stopped');
  assert.strictEqual(r.success, 2);
  assert.deepStrictEqual(r.remaining, ['3', '4', '5']);
  assertAccounting(r, 5);
});

test('throttle 以 StoppedError 拒绝（排队/冷却中被中断）→ abortReason=stopped，该 id 进 remaining', async () => {
  const th = {
    run: async () => { throw Object.assign(new Error('stopped'), { code: 'STOPPED' }); },
    snapshot: () => ({}),
  };
  const r = await blockWithWhitelist(['1', '2'], new Set(), { blockOne: async () => 'ok', throttle: th });
  assert.strictEqual(r.aborted, true);
  assert.strictEqual(r.abortReason, 'stopped');
  assert.deepStrictEqual(r.remaining, ['1', '2']);
});

test('already 同时计入 success 和 already；blockedIds = ok+already（按输入顺序）', async () => {
  const th = fakeThrottle({ concurrency: 3 });
  const st = { a: 'ok', b: 'already', c: 'fail', d: 'already' };
  const r = await blockWithWhitelist(['a', 'b', 'c', 'd'], new Set(), { blockOne: async (u) => st[u], throttle: th });
  assert.strictEqual(r.success, 3);
  assert.strictEqual(r.already, 2);
  assert.strictEqual(r.fail, 1);
  assert.deepStrictEqual(r.blockedIds, ['a', 'b', 'd']);
  assert.deepStrictEqual(r.failedIds, ['c']);
  assert.deepStrictEqual(r.remaining, []);
});

test('blockOne 意外抛错（非限流）→ 计为 fail，不中断整体', async () => {
  const th = fakeThrottle({ concurrency: 2 });
  const r = await blockWithWhitelist(['1', '2'], new Set(), {
    blockOne: async (u) => { if (u === '1') throw new Error('boom'); return 'ok'; }, throttle: th,
  });
  assert.strictEqual(r.fail, 1);
  assert.deepStrictEqual(r.failedIds, ['1']);
  assert.strictEqual(r.success, 1);
  assert.strictEqual(r.aborted, false);
});

test('onProgress：done 单调递增，未中断时最终等于总数，计数与回调参数一致', async () => {
  const th = fakeThrottle({ concurrency: 3 });
  const st = { 1: 'ok', 2: 'fail', 3: 'already', 5: 'ok' };
  const events = [];
  const r = await blockWithWhitelist(['1', '2', '3', 'w', '5'], new Set(['w']), {
    blockOne: async (u) => st[u], throttle: th, onProgress: (...a) => events.push(a),
  });
  assert.strictEqual(events.length, 5);
  for (let i = 0; i < events.length; i++) {
    assert.strictEqual(events[i][0], i + 1, 'done 每次 +1');
    assert.strictEqual(events[i][1], 5, 'total 恒为 ids.length');
  }
  const last = events[events.length - 1];
  assert.deepStrictEqual(last, [5, 5, r.success, r.skipped, r.fail]);
  assert.deepStrictEqual([r.success, r.skipped, r.fail], [3, 1, 1]);
});

test('onProgress：中断时 done 停在已处理数，不把 remaining 算进 done', async () => {
  const th = fakeThrottle({ concurrency: 1 });
  let n = 0;
  const events = [];
  const r = await blockWithWhitelist(['1', '2', '3', '4'], new Set(), {
    blockOne: async () => 'ok', throttle: th, shouldStop: () => (++n > 2), onProgress: (...a) => events.push(a),
  });
  const last = events[events.length - 1];
  assert.strictEqual(last[0], r.success + r.fail + r.skipped);
  assert.strictEqual(last[0] + r.remaining.length, 4);
});

// ─────────────── 默认 throttle 构造（speed / blockMs 兼容） ───────────────

const PRESETS = {
  safe: { concurrency: 1, minIntervalMs: 1000 },
  normal: { concurrency: 4, minIntervalMs: 150 },
  fast: { concurrency: 6, minIntervalMs: 60 },
};

function captureCreate() {
  const seen = [];
  return { seen, createThrottle: (o) => { seen.push(o); return fakeThrottle(o); } };
}

test('默认 speed=normal，查 core.SPEED_PRESETS 构造 throttle；sleep/now/onCooldown 透传', async () => {
  const cap = captureCreate();
  const sleep = async () => {}; const now = () => 42; const onCooldown = () => {};
  await withCore({ createThrottle: cap.createThrottle, SPEED_PRESETS: PRESETS }, () =>
    blockWithWhitelist(['1'], new Set(), { blockOne: async () => 'ok', sleep, now, onCooldown }));
  assert.strictEqual(cap.seen.length, 1);
  const o = cap.seen[0];
  assert.strictEqual(o.concurrency, 4);
  assert.strictEqual(o.minIntervalMs, 150);
  assert.strictEqual(o.sleep, sleep);
  assert.strictEqual(o.now, now);
  assert.strictEqual(o.onCooldown, onCooldown);
  assert.strictEqual(typeof o.shouldStop, 'function');
});

test('speed=fast / safe 取对应预设；未知 speed 退回 normal', async () => {
  const cap = captureCreate();
  await withCore({ createThrottle: cap.createThrottle, SPEED_PRESETS: PRESETS }, async () => {
    await blockWithWhitelist(['1'], new Set(), { blockOne: async () => 'ok', speed: 'fast' });
    await blockWithWhitelist(['1'], new Set(), { blockOne: async () => 'ok', speed: 'safe' });
    await blockWithWhitelist(['1'], new Set(), { blockOne: async () => 'ok', speed: 'turbo' });
  });
  assert.deepStrictEqual(cap.seen.map((o) => [o.concurrency, o.minIntervalMs]), [[6, 60], [1, 1000], [4, 150]]);
});

test('兼容：给了 blockMs → 覆盖 minIntervalMs（并发仍按 speed）', async () => {
  const cap = captureCreate();
  await withCore({ createThrottle: cap.createThrottle, SPEED_PRESETS: PRESETS }, () =>
    blockWithWhitelist(['1'], new Set(), { blockOne: async () => 'ok', blockMs: 777 }));
  assert.strictEqual(cap.seen[0].minIntervalMs, 777);
  assert.strictEqual(cap.seen[0].concurrency, 4);
});

test('注入 throttle 时优先使用，不调用 core.createThrottle', async () => {
  const cap = captureCreate();
  const th = fakeThrottle({ concurrency: 2 });
  await withCore({ createThrottle: cap.createThrottle, SPEED_PRESETS: PRESETS }, () =>
    blockWithWhitelist(['1', '2'], new Set(), { blockOne: async () => 'ok', throttle: th }));
  assert.strictEqual(cap.seen.length, 0);
  assert.strictEqual(th.stats.starts, 2);
});

test('全部命中白名单时不构造 throttle 也能正常返回', async () => {
  const r = await blockWithWhitelist(['1', '2'], new Set(['1', '2']), { blockOne: async () => 'ok', throttle: fakeThrottle() });
  assert.deepStrictEqual([r.success, r.skipped, r.aborted, r.remaining.length], [0, 2, false, 0]);
});

test('默认 throttle 的 shouldStop 在 fails 中止后也返回 true（让冷却中的任务尽快退出）', async () => {
  const cap = captureCreate();
  const r = await withCore({ createThrottle: cap.createThrottle, SPEED_PRESETS: PRESETS }, () =>
    blockWithWhitelist(['1', '2', '3'], new Set(), { blockOne: async () => 'fail', consecutiveFailAbort: 1, speed: 'safe' }));
  assert.strictEqual(cap.seen[0].shouldStop(), true);
  assert.strictEqual(r.abortReason, 'fails', '内部中止导致的 StoppedError 不能把 abortReason 改写成 stopped');
  assert.deepStrictEqual(r.remaining, ['2', '3']);
});

// ── 2026-12-18 对抗审查 Critical：/已/ 宽正则把"已达到今日屏蔽上限"等失败判成 already（计入成功、清零连续失败计数）──
const { blockUid: blockUid2 } = require('../blocker.js');
for (const msg of ['已达到今日屏蔽上限', '你的操作已被限制', '已触发安全验证', '操作过于频繁']) {
  test(`blockUid：ok:0 + "${msg}" → ratelimited，不是 already`, async () => {
    const r = await blockUid2('123', { weiboPost: async () => ({ ok: 0, msg }) });
    assert.strictEqual(r, 'ratelimited');
  });
}
test('blockUid：ok:0 + 含"已"但与拉黑无关的未知错误 → fail，不是 already', async () => {
  const r = await blockUid2('123', { weiboPost: async () => ({ ok: 0, msg: '参数已失效' }) });
  assert.strictEqual(r, 'fail');
});
test('blockUid：ok:0 + 明确"已拉黑/已屏蔽" → already', async () => {
  assert.strictEqual(await blockUid2('1', { weiboPost: async () => ({ ok: 0, msg: '你已经拉黑了该用户' }) }), 'already');
  assert.strictEqual(await blockUid2('1', { weiboPost: async () => ({ ok: 0, message: '已屏蔽' }) }), 'already');
});
