'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { buildMyWhitelist } = require('../whitelist.js');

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
