'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { resolveLikerMax } = require('../ui.js');

test('resolveLikerMax 空字符串回落到默认值', () => {
  assert.strictEqual(resolveLikerMax('', 500), 500);
});

test('resolveLikerMax 非数字字符串回落到默认值', () => {
  assert.strictEqual(resolveLikerMax('abc', 500), 500);
});

test('resolveLikerMax 负数回落到默认值（核心 bug：负数在 JS 中是 truthy，"|| 默认值" 写法会失效）', () => {
  assert.strictEqual(resolveLikerMax('-5', 500), 500);
});

test('resolveLikerMax "0" 回落到默认值', () => {
  assert.strictEqual(resolveLikerMax('0', 500), 500);
});

test('resolveLikerMax 合法正整数字符串按输入采用', () => {
  assert.strictEqual(resolveLikerMax('20', 500), 20);
});

test('resolveLikerMax null 回落到默认值（函数自身健壮性；实际调用点 raw===null 已提前 return）', () => {
  assert.strictEqual(resolveLikerMax(null, 500), 500);
});

test('resolveLikerMax 带小数部分的正数字符串按 parseInt 截断规则采用整数部分', () => {
  assert.strictEqual(resolveLikerMax('20.5', 500), 20);
});
