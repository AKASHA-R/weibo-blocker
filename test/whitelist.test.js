'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { buildMyWhitelist } = require('../whitelist.js');
const core = require('../core.js');

// 假 paginate：返回混了 number/string 的关注列表
const fakePaginate = async () => ({ ids: ['100', '200', '300'].map(String), total: 3, endReason: 'exhausted' });

test('白名单含我的全部关注（归一化字符串）', async () => {
  const wl = await buildMyWhitelist({ myUid: '999', paginate: fakePaginate, spec: {} });
  assert.ok(wl.has('100') && wl.has('200') && wl.has('300'));
});

test('白名单强制包含我自己（绝不拉黑自己）', async () => {
  const wl = await buildMyWhitelist({ myUid: '999', paginate: fakePaginate, spec: {} });
  assert.ok(wl.has('999'));
});

test('myUid 缺失时抛错，不返回空集合（防误伤）', async () => {
  await assert.rejects(() => buildMyWhitelist({ myUid: null, paginate: fakePaginate, spec: {} }), /myUid/);
});

test('number 型关注 id 也能被 string 型待查命中', async () => {
  const numPaginate = async () => ({ ids: [12345].map(String), total: 1, endReason: 'exhausted' });
  const wl = await buildMyWhitelist({ myUid: '999', paginate: numPaginate, spec: {} });
  assert.ok(wl.has('12345'));       // 待查方 normalizeUid(12345) === '12345'
});

test('buildMyWhitelist 把 shouldStop 透传给内部 paginate 调用（中断按钮才能接到这一步）', async () => {
  let seenOpts;
  const spyPaginate = async (spec, opts) => { seenOpts = opts; return { ids: [], total: 0, endReason: 'exhausted' }; };
  const shouldStop = () => false;
  await buildMyWhitelist({ myUid: '999', paginate: spyPaginate, spec: {}, shouldStop });
  assert.strictEqual(seenOpts.shouldStop, shouldStop);
});

test('buildMyWhitelist 内部 paginate 调用带上 max: WHITELIST_MAX（绝不能是 Infinity 的兜底上限）', async () => {
  let seenOpts;
  const spyPaginate = async (spec, opts) => { seenOpts = opts; return { ids: [], total: 0, endReason: 'exhausted' }; };
  await buildMyWhitelist({ myUid: '999', paginate: spyPaginate, spec: {} });
  assert.strictEqual(seenOpts.max, core.LIMITS.WHITELIST_MAX);
  assert.notStrictEqual(seenOpts.max, Infinity);
});

test('抓到 WHITELIST_MAX 上限也正常返回已抓到的这些人作为白名单，不报错（宁可不完整也不能卡死）', async () => {
  const cappedPaginate = async () => ({
    ids: ['1', '2', '3'], total: 999999, endReason: 'max', reachedWall: false,
  });
  const wl = await buildMyWhitelist({ myUid: '999', paginate: cappedPaginate, spec: {} });
  assert.ok(wl.has('1') && wl.has('2') && wl.has('3'));
  assert.ok(wl.has('999'));
});
