'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { fetchPostLikers, extractMblogidFromPost, resolveNumericMid } = require('../likers.js');

test('extractMblogidFromPost 从永久链接 href 提取 base62 短码', () => {
  const node = {
    querySelectorAll: () => [
      { getAttribute: () => '//weibo.com/u/8100000005' },
      { getAttribute: () => 'https://weibo.com/8100000005/Qrs1DefGh' },
    ],
  };
  assert.strictEqual(extractMblogidFromPost(node), 'Qrs1DefGh');
});

test('extractMblogidFromPost 找不到永久链接时返回 null（不抛错）', () => {
  const node = { querySelectorAll: () => [{ getAttribute: () => '//weibo.com/u/8100000005' }] };
  assert.strictEqual(extractMblogidFromPost(node), null);
});

test('resolveNumericMid 按 mblogid 匹配返回数字 id', async () => {
  const fakeGet = async () => ({
    data: { list: [
      { id: 1111111111111111, mblogid: 'AAAAAAAAA' },
      { id: 4900000000000002, mblogid: 'Qrs1DefGh' },
    ] },
  });
  const mid = await resolveNumericMid('8100000005', 'Qrs1DefGh', { weiboGet: fakeGet });
  assert.strictEqual(mid, '4900000000000002');
});

test('resolveNumericMid 匹配不到时返回 null（不抛错）', async () => {
  const fakeGet = async () => ({ data: { list: [{ id: 1, mblogid: 'other' }] } });
  const mid = await resolveNumericMid('8100000005', 'Qrs1DefGh', { weiboGet: fakeGet });
  assert.strictEqual(mid, null);
});

test('fetchPostLikers 默认套用 LIKERS_DEFAULT_MAX 上限', async () => {
  const fakePaginate = async (spec, opts) => { assert.strictEqual(opts.max, 500); return { ids: [], total: 0, endReason: 'max' }; };
  await fetchPostLikers('4900000000000002', { paginate: fakePaginate, spec: {} });
});

test('fetchPostLikers 透传 shouldStop 与自定义 max', async () => {
  let seen;
  const fakePaginate = async (spec, opts) => { seen = opts; return { ids: ['1'], total: 1, endReason: 'exhausted' }; };
  await fetchPostLikers('4900000000000002', { paginate: fakePaginate, spec: {}, max: 50, shouldStop: () => true });
  assert.strictEqual(seen.max, 50);
  assert.strictEqual(typeof seen.shouldStop, 'function');
});
