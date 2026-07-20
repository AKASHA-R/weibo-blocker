'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { resolveLikerMax, buildReviewList, removeFromReviewList } = require('../ui.js');
const core = require('../core.js');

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

test('resolveLikerMax 超大数字被 clamp 到 LIKERS_HARD_MAX，不原样透传（本人帖子是否有平台墙未经验证）', () => {
  assert.strictEqual(resolveLikerMax('999999999', 500), core.LIMITS.LIKERS_HARD_MAX);
});

test('buildReviewList 排除已在白名单里的人，不呈现给用户', () => {
  const result = buildReviewList(['1', '2', '3'], new Set(['2']));
  assert.deepStrictEqual(result.map((c) => c.uid), ['1', '3']);
});

test('buildReviewList 附带 labels Map 里的显示名', () => {
  const labels = new Map([['1', '张三']]);
  const result = buildReviewList(['1', '2'], new Set(), labels);
  assert.deepStrictEqual(result, [{ uid: '1', label: '张三' }, { uid: '2', label: '' }]);
});

test('buildReviewList 在 labels 缺省时所有 label 回落为空字符串', () => {
  const result = buildReviewList(['1', '2'], new Set());
  assert.deepStrictEqual(result, [{ uid: '1', label: '' }, { uid: '2', label: '' }]);
});

test('buildReviewList 保持 ids 原有顺序', () => {
  const result = buildReviewList(['3', '1', '2'], new Set());
  assert.deepStrictEqual(result.map((c) => c.uid), ['3', '1', '2']);
});

test('removeFromReviewList 移除匹配 uid 的条目', () => {
  const list = [{ uid: '1', label: 'a' }, { uid: '2', label: 'b' }];
  const result = removeFromReviewList(list, '1');
  assert.deepStrictEqual(result, [{ uid: '2', label: 'b' }]);
});

test('removeFromReviewList 对不存在的 uid 是无操作', () => {
  const list = [{ uid: '1', label: 'a' }];
  const result = removeFromReviewList(list, '999');
  assert.deepStrictEqual(result, list);
});

test('removeFromReviewList 不修改原数组（纯函数）', () => {
  const list = [{ uid: '1', label: 'a' }, { uid: '2', label: 'b' }];
  removeFromReviewList(list, '1');
  assert.strictEqual(list.length, 2);
});
