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
