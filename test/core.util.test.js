'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { normalizeUid, getXsrfToken, RATE, LIMITS } = require('../core.js');

test('normalizeUid 把数字和字符串归一为 trim 字符串', () => {
  assert.strictEqual(normalizeUid(1234567890), '1234567890');
  assert.strictEqual(normalizeUid('1234567890'), '1234567890');
  assert.strictEqual(normalizeUid('  1234567890  '), '1234567890');
});

test('normalizeUid 对 null/undefined 返回空串（不抛错）', () => {
  assert.strictEqual(normalizeUid(null), '');
  assert.strictEqual(normalizeUid(undefined), '');
});

test('normalizeUid 让 number 与 string 同值相等（防误伤核心）', () => {
  assert.strictEqual(normalizeUid(12345) === normalizeUid('12345'), true);
});

test('getXsrfToken 从 cookie 串解析并 URL 解码', () => {
  assert.strictEqual(getXsrfToken('a=1; XSRF-TOKEN=abc%2D123; b=2'), 'abc-123');
  assert.strictEqual(getXsrfToken('no=token'), '');
});

test('常量取值符合 Global Constraints', () => {
  assert.strictEqual(RATE.PAGE_MS, 800);
  assert.strictEqual(RATE.BLOCK_MS, 1500);
  assert.strictEqual(LIMITS.LIKERS_DEFAULT_MAX, 500);
  assert.strictEqual(LIMITS.BLOCK_WARN_THRESHOLD, 200);
});

// ── 2026-12-18 提速/抓全：错误类型、常量（契约见 docs/superpowers/plans/2026-12-18-speed-completeness-namepage.md）──

test('RateLimitedError 带 code=RATE_LIMITED 与 status，是 Error 子类', () => {
  const { RateLimitedError } = require('../core.js');
  const e = new RateLimitedError('限流了', 418);
  assert.ok(e instanceof Error);
  assert.ok(e instanceof RateLimitedError);
  assert.strictEqual(e.code, 'RATE_LIMITED');
  assert.strictEqual(e.status, 418);
  assert.strictEqual(e.message, '限流了');
});

test('StoppedError 带 code=STOPPED，是 Error 子类', () => {
  const { StoppedError } = require('../core.js');
  const e = new StoppedError();
  assert.ok(e instanceof Error);
  assert.strictEqual(e.code, 'STOPPED');
});

test('LIMITS.PAGE_SIZE=20（服务端强制，A.6.2 #3）、WALL_PAGES=10（A.6.2 #1）', () => {
  assert.strictEqual(LIMITS.PAGE_SIZE, 20);
  assert.strictEqual(LIMITS.WALL_PAGES, 10);
});

test('SPEED_PRESETS / FETCH_PACING / COOLDOWN 取值与契约一致', () => {
  const { SPEED_PRESETS, FETCH_PACING, COOLDOWN } = require('../core.js');
  assert.deepStrictEqual(SPEED_PRESETS, {
    safe: { concurrency: 1, minIntervalMs: 1000 },
    normal: { concurrency: 4, minIntervalMs: 150 },
    fast: { concurrency: 6, minIntervalMs: 60 },
  });
  assert.deepStrictEqual(FETCH_PACING, { concurrency: 3, minIntervalMs: 250 });
  // A.6.4：418 后第 60s/120s 仍 418、第 182s 恢复 → 首次冷却 180s，最多 2 次（180s+360s，最坏约 9 分钟）。
  assert.deepStrictEqual(COOLDOWN, { baseMs: 180000, maxCooldowns: 2 });
});
