'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { blockWithWhitelist } = require('../blocker.js');

const noSleep = async () => {};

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

test('ratelimited 立即退避停机 aborted=true，剩余不再打', async () => {
  let calls = 0;
  const r = await blockWithWhitelist(['1', '2', '3'], new Set(), {
    blockOne: async () => { calls++; return 'ratelimited'; }, sleep: noSleep, blockMs: 0,
  });
  assert.strictEqual(r.aborted, true);
  assert.strictEqual(calls, 1);   // 命中风控即停，不继续轰
});

test('连续失败达到阈值即退避，即便从未被识别为 ratelimited（兜底 A.5 判据不准的风险）', async () => {
  let calls = 0;
  const r = await blockWithWhitelist(['1', '2', '3', '4', '5'], new Set(), {
    blockOne: async () => { calls++; return 'fail'; }, sleep: noSleep, blockMs: 0, consecutiveFailAbort: 3,
  });
  assert.strictEqual(r.aborted, true);
  assert.strictEqual(calls, 3);   // 连续3次fail后停，不打满5个
  assert.strictEqual(r.fail, 3);
});

test('连续失败计数遇到 ok/already 会清零，不会跨越成功中断累加', async () => {
  let calls = 0;
  const sequence = ['fail', 'fail', 'ok', 'fail', 'fail', 'fail'];
  const r = await blockWithWhitelist(['1', '2', '3', '4', '5', '6'], new Set(), {
    blockOne: async () => sequence[calls++], sleep: noSleep, blockMs: 0, consecutiveFailAbort: 3,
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
