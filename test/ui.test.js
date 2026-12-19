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

// ── 2026-12-18：提速 + 抓全 + 昵称主页（设计见 docs/superpowers/plans/2026-12-18-speed-completeness-namepage.md）──
const { normalizeSpeed, describeBlockResult } = require('../ui.js');

test('buildReviewList 第 4 参数 blocked：此前已由插件拉黑过的人不再进审核名单', () => {
  const result = buildReviewList(['1', '2', '3'], new Set(['1']), new Map(), new Set(['3']));
  assert.deepStrictEqual(result.map((c) => c.uid), ['2']);
});

test('buildReviewList 不传 blocked 时行为不变（向后兼容）', () => {
  const result = buildReviewList(['1', '2'], new Set());
  assert.deepStrictEqual(result.map((c) => c.uid), ['1', '2']);
});

test('normalizeSpeed 只接受 safe/normal/fast，其余回落 normal', () => {
  assert.strictEqual(normalizeSpeed('safe'), 'safe');
  assert.strictEqual(normalizeSpeed('fast'), 'fast');
  assert.strictEqual(normalizeSpeed('normal'), 'normal');
  assert.strictEqual(normalizeSpeed(undefined), 'normal');
  assert.strictEqual(normalizeSpeed('turbo'), 'normal');
});

test('describeBlockResult 正常完成：报告成功/已拉黑过/跳过/失败', () => {
  const s = describeBlockResult({ success: 5, already: 2, skipped: 1, fail: 0, aborted: false, remaining: [] });
  assert.match(s, /完成/);
  assert.match(s, /成功 5/);
  assert.match(s, /其中原本已拉黑 2/);
  assert.match(s, /跳过（已关注）1/);
});

test('describeBlockResult 限流放弃：说明原因并报告剩余未拉黑人数', () => {
  const s = describeBlockResult({ success: 3, already: 0, skipped: 0, fail: 0, aborted: true, abortReason: 'ratelimited', remaining: ['a', 'b'] });
  assert.match(s, /限流/);
  assert.match(s, /剩余 2 人未拉黑/);
});

test('describeBlockResult 连续失败 / 用户中断 各有对应说明', () => {
  assert.match(describeBlockResult({ success: 0, already: 0, skipped: 0, fail: 3, aborted: true, abortReason: 'fails', remaining: ['x'] }), /连续失败/);
  assert.match(describeBlockResult({ success: 1, already: 0, skipped: 0, fail: 0, aborted: true, abortReason: 'stopped', remaining: [] }), /已中断/);
});

// ── 2026-12-18 对抗审查第二轮（浏览器 I4 / M1）──
const { isSupportedHost, fetchNote } = require('../ui.js');

test('isSupportedHost 只认 weibo.com 主站（子域的单段路径不是个人主页，RESERVED 对子域不适用）', () => {
  assert.strictEqual(isSupportedHost('weibo.com'), true);
  assert.strictEqual(isSupportedHost('www.weibo.com'), true);
  assert.strictEqual(isSupportedHost('s.weibo.com'), false);
  assert.strictEqual(isSupportedHost('m.weibo.cn'), false);
  assert.strictEqual(isSupportedHost('evilweibo.com'), false);
});

test('fetchNote 限流截断时只说限流，不同时说"平台墙"（否则用户以为剩下的人本来就拿不到）', () => {
  const s = fetchNote({ endReason: 'ratelimited', reachedWall: true, total: 256, ids: new Array(40) });
  assert.match(s, /限流/);
  assert.doesNotMatch(s, /平台只开放/);
});

test('fetchNote 正常抓完但少于自报总数 → 说平台墙/自保护', () => {
  assert.match(fetchNote({ endReason: 'exhausted', reachedWall: true, total: 256, ids: new Array(188) }), /平台只开放 188\/256/);
});

test('fetchNote hardcap 不说成平台墙', () => {
  const s = fetchNote({ endReason: 'hardcap', reachedWall: true, total: 99999, ids: new Array(10) });
  assert.doesNotMatch(s, /平台只开放/);
  assert.match(s, /上限/);
});

test('fetchNote 完整抓到 → 空串', () => {
  assert.strictEqual(fetchNote({ endReason: 'exhausted', reachedWall: false, total: 20, ids: new Array(20) }), '');
});

test('whitelistSourceNote：告诉用户白名单这次花了几次请求', () => {
  const { whitelistSourceNote } = require('../ui.js');
  assert.match(whitelistSourceNote({ source: 'cache', size: 300 }), /缓存.*0 次请求/);
  assert.match(whitelistSourceNote({ source: 'verified', size: 300 }), /校验.*1 次请求/);
  assert.match(whitelistSourceNote({ source: 'full', size: 300 }), /全量/);
  assert.strictEqual(whitelistSourceNote(null), '');
});
