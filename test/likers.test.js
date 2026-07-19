'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { fetchPostLikers, extractMblogidFromPost, extractPostPermalink, resolveNumericMid } = require('../likers.js');
const core = require('../core.js');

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

test('extractMblogidFromPost 遇到多条候选永久链接（转发/引用博文场景）：仍返回第一条，且打印警告', () => {
  const originalWarn = core.warn;
  const warnCalls = [];
  core.warn = (...args) => { warnCalls.push(args); };
  try {
    const node = {
      // 第一条：当前博文自己的永久链接；第二条：模拟被转发/引用原博内嵌的永久链接
      querySelectorAll: () => [
        { getAttribute: () => 'https://weibo.com/8100000005/Qrs1DefGh' },
        { getAttribute: () => 'https://weibo.com/1234567890/Qzy1AbCdE' },
      ],
    };
    const mid = extractMblogidFromPost(node);
    assert.strictEqual(mid, 'Qrs1DefGh');
    assert.strictEqual(warnCalls.length, 1);
    const warnedText = warnCalls[0].join(' ');
    assert.match(warnedText, /候选/);
    assert.match(warnedText, /2/);
  } finally {
    core.warn = originalWarn;
  }
});

test('extractMblogidFromPost 多个候选但去重后只有 1 个不同的 mblogid（同一博文被多个 <a> 引用）：不打印警告', () => {
  const originalWarn = core.warn;
  const warnCalls = [];
  core.warn = (...args) => { warnCalls.push(args); };
  try {
    const node = {
      // 模拟时间戳链接、"查看详情"链接、转发数链接都指向同一条博文自己的永久链接
      querySelectorAll: () => [
        { getAttribute: () => 'https://weibo.com/8100000005/Qrs1DefGh' },
        { getAttribute: () => 'https://weibo.com/8100000005/Qrs1DefGh' },
        { getAttribute: () => 'https://weibo.com/8100000005/Qrs1DefGh' },
      ],
    };
    const mid = extractMblogidFromPost(node);
    assert.strictEqual(mid, 'Qrs1DefGh');
    assert.strictEqual(warnCalls.length, 0);
  } finally {
    core.warn = originalWarn;
  }
});

test('extractPostPermalink 从同一条永久链接里成对提取 uid 与 mblogid（回归：不再用两次独立 DOM 查询）', () => {
  const node = {
    querySelectorAll: () => [
      { getAttribute: () => '//weibo.com/u/8100000005' },
      { getAttribute: () => 'https://weibo.com/8100000005/Qrs1DefGh' },
    ],
  };
  assert.deepStrictEqual(extractPostPermalink(node), { uid: '8100000005', mblogid: 'Qrs1DefGh' });
});

test('extractPostPermalink 找不到永久链接时返回 null', () => {
  const node = { querySelectorAll: () => [{ getAttribute: () => '//weibo.com/u/8100000005' }] };
  assert.strictEqual(extractPostPermalink(node), null);
});

test('extractPostPermalink 遇到多条不同候选（转发/引用博文场景）：取第一条的 uid+mblogid 配对，且打印警告', () => {
  const originalWarn = core.warn;
  const warnCalls = [];
  core.warn = (...args) => { warnCalls.push(args); };
  try {
    const node = {
      querySelectorAll: () => [
        { getAttribute: () => 'https://weibo.com/8100000005/Qrs1DefGh' },
        { getAttribute: () => 'https://weibo.com/1234567890/Qzy1AbCdE' },
      ],
    };
    const result = extractPostPermalink(node);
    assert.deepStrictEqual(result, { uid: '8100000005', mblogid: 'Qrs1DefGh' });
    assert.strictEqual(warnCalls.length, 1);
  } finally {
    core.warn = originalWarn;
  }
});

test('extractMblogidFromPost 是 extractPostPermalink 的薄包装，只返回 mblogid 字符串', () => {
  const node = {
    querySelectorAll: () => [
      { getAttribute: () => 'https://weibo.com/8100000005/Qrs1DefGh' },
    ],
  };
  assert.strictEqual(extractMblogidFromPost(node), 'Qrs1DefGh');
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
