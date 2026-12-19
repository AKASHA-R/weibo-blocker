'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createThrottle, RateLimitedError, StoppedError } = require('../core.js');

// 虚拟时钟：sleep 只登记定时器，等当前微任务全部跑完后（setImmediate）把时间推进到最早的定时器。
// 这样并发/间隔/冷却全部在虚拟时间里发生，测试不真等。
function makeClock() {
  let t = 0;
  let seq = 0;
  let scheduled = false;
  const timers = [];
  function pump() {
    scheduled = false;
    if (!timers.length) return;
    timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
    const tm = timers.shift();
    if (tm.at > t) t = tm.at;
    tm.resolve();
    schedule();
  }
  function schedule() {
    if (!scheduled && timers.length) { scheduled = true; setImmediate(pump); }
  }
  const sleep = (ms) => new Promise((resolve) => {
    timers.push({ at: t + Math.max(0, ms || 0), seq: seq++, resolve });
    schedule();
  });
  return { sleep, now: () => t };
}

test('throttle：同时在跑的 fn 不超过 concurrency，结果按各自 run 返回', async () => {
  const clock = makeClock();
  const th = createThrottle({ concurrency: 2, minIntervalMs: 0, sleep: clock.sleep, now: clock.now });
  let active = 0;
  let peak = 0;
  const results = await Promise.all([1, 2, 3, 4, 5, 6].map((i) => th.run(async () => {
    active++; peak = Math.max(peak, active);
    await clock.sleep(100);
    active--;
    return i * 10;
  })));
  assert.deepStrictEqual(results, [10, 20, 30, 40, 50, 60]);
  assert.strictEqual(peak, 2);
});

test('throttle：任意两次 fn 启动间隔 ≥ minIntervalMs（全局，跨 worker）', async () => {
  const clock = makeClock();
  const th = createThrottle({ concurrency: 5, minIntervalMs: 100, sleep: clock.sleep, now: clock.now });
  const starts = [];
  await Promise.all([1, 2, 3, 4, 5].map(() => th.run(async () => {
    starts.push(clock.now());
    await clock.sleep(30);
  })));
  assert.strictEqual(starts.length, 5);
  const sorted = [...starts].sort((a, b) => a - b);
  for (let i = 1; i < sorted.length; i++) {
    assert.ok(sorted[i] - sorted[i - 1] >= 100, `启动间隔 ${sorted[i] - sorted[i - 1]} < 100：${sorted}`);
  }
});

test('throttle：fn 抛 418 → 全局冷却 cooldownBaseMs 后重试同一个 fn，成功返回；onCooldown(ms, nth)', async () => {
  const clock = makeClock();
  const cooldowns = [];
  const th = createThrottle({
    concurrency: 1, minIntervalMs: 0, cooldownBaseMs: 60000, maxCooldowns: 3,
    sleep: clock.sleep, now: clock.now, onCooldown: (ms, nth) => cooldowns.push([ms, nth]),
  });
  let calls = 0;
  const v = await th.run(async () => {
    calls++;
    if (calls === 1) throw new RateLimitedError('418', 418);
    return 'ok';
  });
  assert.strictEqual(v, 'ok');
  assert.strictEqual(calls, 2);
  assert.deepStrictEqual(cooldowns, [[60000, 1]]);
  assert.ok(clock.now() >= 60000, `冷却未真正等待：now=${clock.now()}`);
  assert.strictEqual(th.snapshot().cooldowns, 1);
});

test('throttle：冷却期间其他排队任务也要等（全局冷却）', async () => {
  const clock = makeClock();
  const th = createThrottle({ concurrency: 2, minIntervalMs: 0, cooldownBaseMs: 1000, sleep: clock.sleep, now: clock.now });
  let first = true;
  const startTimes = [];
  const a = th.run(async () => {
    if (first) { first = false; throw new RateLimitedError('418', 418); }
    return 'a';
  });
  // b 在 a 撞 418 之后才进来
  await clock.sleep(10);
  const b = th.run(async () => { startTimes.push(clock.now()); return 'b'; });
  assert.deepStrictEqual(await Promise.all([a, b]), ['a', 'b']);
  assert.ok(startTimes[0] >= 1000, `b 没等冷却就启动了：${startTimes[0]}`);
});

test('throttle：多个在途任务同时撞 418 只算一次冷却（不重复计数）', async () => {
  const clock = makeClock();
  const cooldowns = [];
  const th = createThrottle({
    concurrency: 3, minIntervalMs: 0, cooldownBaseMs: 1000, maxCooldowns: 1,
    sleep: clock.sleep, now: clock.now, onCooldown: (ms, nth) => cooldowns.push([ms, nth]),
  });
  const seen = new Set();
  const out = await Promise.all([1, 2, 3].map((i) => th.run(async () => {
    await clock.sleep(5);
    if (!seen.has(i)) { seen.add(i); throw new RateLimitedError('418', 418); }
    return i;
  })));
  assert.deepStrictEqual(out, [1, 2, 3]);
  assert.deepStrictEqual(cooldowns, [[1000, 1]]);
});

test('throttle：连续冷却次数超过 maxCooldowns → reject 原 RateLimitedError；冷却时长指数增长', { timeout: 5000 }, async () => {
  const clock = makeClock();
  const cooldowns = [];
  const th = createThrottle({
    concurrency: 1, minIntervalMs: 0, cooldownBaseMs: 60000, maxCooldowns: 3,
    sleep: clock.sleep, now: clock.now, onCooldown: (ms, nth) => cooldowns.push([ms, nth]),
  });
  let calls = 0;
  let last;
  await assert.rejects(() => th.run(async () => {
    calls++;
    last = new RateLimitedError('418 #' + calls, 418);
    throw last;
  }), (err) => {
    assert.strictEqual(err, last);
    assert.strictEqual(err.code, 'RATE_LIMITED');
    return true;
  });
  assert.strictEqual(calls, 4); // 首次 + 3 次冷却后重试
  assert.deepStrictEqual(cooldowns, [[60000, 1], [120000, 2], [240000, 3]]);
});

test('throttle：任一 fn 成功即清零连续冷却计数', async () => {
  const clock = makeClock();
  const cooldowns = [];
  const th = createThrottle({
    concurrency: 1, minIntervalMs: 0, cooldownBaseMs: 1000, maxCooldowns: 1,
    sleep: clock.sleep, now: clock.now, onCooldown: (ms, nth) => cooldowns.push([ms, nth]),
  });
  const failOnce = () => { let n = 0; return async () => { if (n++ === 0) throw new RateLimitedError('418', 418); return 'ok'; }; };
  assert.strictEqual(await th.run(failOnce()), 'ok');
  // 若计数没清零，这次第 2 次冷却会超过 maxCooldowns=1 而 reject
  assert.strictEqual(await th.run(failOnce()), 'ok');
  assert.deepStrictEqual(cooldowns, [[1000, 1], [1000, 1]]);
  assert.strictEqual(th.snapshot().cooldowns, 2);
});

test('throttle：冷却中 shouldStop() 为真 → 按 ≤1000ms 分片检查，reject StoppedError，不等满冷却', async () => {
  const clock = makeClock();
  const th = createThrottle({
    concurrency: 1, minIntervalMs: 0, cooldownBaseMs: 60000,
    sleep: clock.sleep, now: clock.now, shouldStop: () => clock.now() >= 5000,
  });
  let calls = 0;
  await assert.rejects(() => th.run(async () => { calls++; throw new RateLimitedError('418', 418); }),
    (err) => { assert.ok(err instanceof StoppedError); assert.strictEqual(err.code, 'STOPPED'); return true; });
  assert.strictEqual(calls, 1);
  assert.ok(clock.now() <= 6000, `停止响应太慢：now=${clock.now()}`);
});

test('throttle：排队等待中 shouldStop() 为真 → reject StoppedError，fn 不被调用', async () => {
  const clock = makeClock();
  let stop = false;
  const th = createThrottle({ concurrency: 1, minIntervalMs: 0, sleep: clock.sleep, now: clock.now, shouldStop: () => stop });
  const a = th.run(async () => { await clock.sleep(100); stop = true; return 'a'; });
  let bCalled = false;
  const b = th.run(async () => { bCalled = true; return 'b'; });
  assert.strictEqual(await a, 'a');
  await assert.rejects(b, (err) => err instanceof StoppedError);
  assert.strictEqual(bCalled, false);
});

test('throttle：每次冷却后乘性降速（间隔×2、并发减半，最低 1），且新参数实际生效', async () => {
  const clock = makeClock();
  const th = createThrottle({ concurrency: 4, minIntervalMs: 100, cooldownBaseMs: 1000, maxCooldowns: 5, sleep: clock.sleep, now: clock.now });
  assert.deepStrictEqual(th.snapshot(), { concurrency: 4, minIntervalMs: 100, cooldowns: 0 });
  const failOnce = () => { let n = 0; return async () => { if (n++ === 0) throw new RateLimitedError('418', 418); return 'ok'; }; };
  await th.run(failOnce());
  assert.deepStrictEqual(th.snapshot(), { concurrency: 2, minIntervalMs: 200, cooldowns: 1 });
  await th.run(failOnce());
  assert.deepStrictEqual(th.snapshot(), { concurrency: 1, minIntervalMs: 400, cooldowns: 2 });
  await th.run(failOnce());
  assert.deepStrictEqual(th.snapshot(), { concurrency: 1, minIntervalMs: 800, cooldowns: 3 });

  // 降速后的参数实际生效：并发 1、间隔 ≥ 800
  let active = 0; let peak = 0; const starts = [];
  await Promise.all([1, 2, 3].map(() => th.run(async () => {
    active++; peak = Math.max(peak, active); starts.push(clock.now());
    await clock.sleep(10);
    active--;
  })));
  assert.strictEqual(peak, 1);
  for (let i = 1; i < starts.length; i++) assert.ok(starts[i] - starts[i - 1] >= 800, `间隔未生效：${starts}`);
});

test('throttle：非限流错误原样 reject，不重试、不冷却', async () => {
  const clock = makeClock();
  const cooldowns = [];
  const th = createThrottle({ concurrency: 2, minIntervalMs: 0, sleep: clock.sleep, now: clock.now, onCooldown: (ms) => cooldowns.push(ms) });
  let calls = 0;
  const boom = new Error('博主设置仅针对粉丝展示全部关注');
  await assert.rejects(() => th.run(async () => { calls++; throw boom; }), (err) => err === boom);
  assert.strictEqual(calls, 1);
  assert.deepStrictEqual(cooldowns, []);
  // 出错后 slot 已释放，后续任务正常
  assert.strictEqual(await th.run(async () => 'next'), 'next');
});

test('throttle：默认值取 COOLDOWN（baseMs=180000，A.6.4 实测 182s 才恢复）', async () => {
  const clock = makeClock();
  const cooldowns = [];
  const th = createThrottle({ concurrency: 1, minIntervalMs: 0, sleep: clock.sleep, now: clock.now, onCooldown: (ms, nth) => cooldowns.push([ms, nth]) });
  let n = 0;
  await th.run(async () => { if (n++ === 0) throw new RateLimitedError('418', 418); });
  assert.deepStrictEqual(cooldowns, [[180000, 1]]);
  assert.ok(clock.now() >= 180000, `冷却未真正等满 180s：now=${clock.now()}`);
});

test('throttle：默认 maxCooldowns=2 → 冷却 180s、360s 后仍 418 则 reject（最坏约 9 分钟）', { timeout: 5000 }, async () => {
  const clock = makeClock();
  const cooldowns = [];
  const th = createThrottle({ concurrency: 1, minIntervalMs: 0, sleep: clock.sleep, now: clock.now, onCooldown: (ms, nth) => cooldowns.push([ms, nth]) });
  let calls = 0;
  await assert.rejects(() => th.run(async () => { calls++; throw new RateLimitedError('418', 418); }),
    (err) => err instanceof RateLimitedError);
  assert.deepStrictEqual(cooldowns, [[180000, 1], [360000, 2]]);
  assert.strictEqual(calls, 3);
  assert.strictEqual(clock.now(), 540000);
});

test('throttle：冷却开始前就已发出、冷却结束后才返回 418 的请求只重试，不再触发新冷却', { timeout: 5000 }, async () => {
  const clock = makeClock();
  const cooldowns = [];
  const th = createThrottle({
    concurrency: 2, minIntervalMs: 0, cooldownBaseMs: 1000, maxCooldowns: 3,
    sleep: clock.sleep, now: clock.now, onCooldown: (ms, nth) => cooldowns.push([ms, nth]),
  });
  let aFirst = true;
  let bFirst = true;
  const a = th.run(async () => { if (aFirst) { aFirst = false; throw new RateLimitedError('418', 418); } return 'a'; });
  const b = th.run(async () => {
    if (bFirst) { bFirst = false; await clock.sleep(2000); throw new RateLimitedError('418', 418); } // 慢请求，冷却(1000ms)结束后才回 418
    return 'b';
  });
  assert.deepStrictEqual(await Promise.all([a, b]), ['a', 'b']);
  assert.deepStrictEqual(cooldowns, [[1000, 1]]);
});

test('throttle：先提交先启动（FIFO），等间隔的排队任务不会被后来者插队饿死', async () => {
  const clock = makeClock();
  const th = createThrottle({ concurrency: 3, minIntervalMs: 250, sleep: clock.sleep, now: clock.now });
  // 模拟 paginate 的 worker 池：3 个 worker 按顺序领号提交，fn 瞬间完成后立刻领下一个号
  const order = [];
  let next = 0;
  await Promise.all([0, 1, 2].map(async () => {
    while (next < 12) { const i = next++; await th.run(async () => { order.push(i); }); }
  }));
  assert.deepStrictEqual(order, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
});
