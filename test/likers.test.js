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

// 原「resolveNumericMid 按 mblogid 匹配 / 匹配不到返回 null」两条测试断言的是旧的 mymblog 第 1 页查找，已删改：
// docs/observations.md A.6.3 实测 GET /ajax/statuses/show?id={mblogid} 直接返回 {ok:1, idstr:数字mid, user:{idstr}}，
// 与帖子在博主时间线的位置无关；旧逻辑帖子不在 mymblog 第 1 页就解析失败。
function withWarnSpy(fn) {
  const originalWarn = core.warn;
  const warnCalls = [];
  core.warn = (...args) => { warnCalls.push(args); };
  return Promise.resolve().then(() => fn(warnCalls)).finally(() => { core.warn = originalWarn; });
}

test('resolveNumericMid 改用 statuses/show?id=mblogid，返回 idstr（A.6.3），且不再请求 mymblog', async () => {
  await withWarnSpy(async (warnCalls) => {
    const calls = [];
    const fakeGet = async (path) => {
      calls.push(path);
      return { ok: 1, idstr: '4900000000000002', id: 4900000000000002, user: { idstr: '8100000005' } };
    };
    const mid = await resolveNumericMid('8100000005', 'Qrs1DefGh', { weiboGet: fakeGet });
    assert.strictEqual(mid, '4900000000000002');
    assert.deepStrictEqual(calls, ['/ajax/statuses/show?id=Qrs1DefGh']);
    assert.ok(!calls.some((c) => c.includes('mymblog')));
    assert.strictEqual(warnCalls.length, 0);
  });
});

test('resolveNumericMid：idstr 缺失时用 id', async () => {
  const fakeGet = async () => ({ ok: 1, id: 4900000000000002, user: { idstr: '8100000005' } });
  assert.strictEqual(await resolveNumericMid('8100000005', 'Qrs1DefGh', { weiboGet: fakeGet }), '4900000000000002');
});

// 第二轮审查 E：原测试断言"作者不一致仍返回 mid"，已改为返回 null。旧 mymblog?uid=ownerUid 实现在作者不符时
// 天然返回 null 中止；改用 statuses/show 后若照常返回 mid，可能去拉黑**另一条帖子**的点赞者（拉黑不可逆）。
test('resolveNumericMid：帖子作者与卡片解析的 ownerUid 不一致 → warn 一次并返回 null（中止，防拉黑错帖子的点赞者）', async () => {
  await withWarnSpy(async (warnCalls) => {
    const fakeGet = async () => ({ ok: 1, idstr: '4900000000000002', user: { idstr: '1234567890' } });
    const mid = await resolveNumericMid('8100000005', 'Qrs1DefGh', { weiboGet: fakeGet });
    assert.strictEqual(mid, null);
    assert.strictEqual(warnCalls.length, 1);
  });
});

test('resolveNumericMid：作者不一致判定只看 user.id（idstr 缺失）也生效，且经 normalizeUid', async () => {
  await withWarnSpy(async () => {
    const fakeGet = async () => ({ ok: 1, idstr: '4900000000000002', user: { id: 1234567890 } });
    assert.strictEqual(await resolveNumericMid('8100000005', 'Qrs1DefGh', { weiboGet: fakeGet }), null);
  });
});

test('resolveNumericMid：resp.user 缺失时维持原行为，返回 mid', async () => {
  const fakeGet = async () => ({ ok: 1, idstr: '4900000000000002' });
  assert.strictEqual(await resolveNumericMid('8100000005', 'Qrs1DefGh', { weiboGet: fakeGet }), '4900000000000002');
});

test('resolveNumericMid：owner 比较经 normalizeUid（number 与 string 一致时不 warn）', async () => {
  await withWarnSpy(async (warnCalls) => {
    const fakeGet = async () => ({ ok: 1, idstr: '4900000000000002', user: { id: 8100000005 } });
    assert.strictEqual(await resolveNumericMid(8100000005, 'Qrs1DefGh', { weiboGet: fakeGet }), '4900000000000002');
    assert.strictEqual(warnCalls.length, 0);
  });
});

test('resolveNumericMid：返回非数字 mid / 缺字段 / 空响应 → null（不抛错）', async () => {
  for (const resp of [{ ok: 1, idstr: 'Qrs1DefGh' }, { ok: 1 }, null, { ok: 1, idstr: '' }]) {
    const fakeGet = async () => resp;
    assert.strictEqual(await resolveNumericMid('8100000005', 'Qrs1DefGh', { weiboGet: fakeGet }), null, JSON.stringify(resp));
  }
});

test('resolveNumericMid：mblogid 会被 encodeURIComponent', async () => {
  const calls = [];
  const fakeGet = async (path) => { calls.push(path); return { ok: 1, idstr: '1', user: {} }; };
  await resolveNumericMid('8100000005', 'a b', { weiboGet: fakeGet });
  assert.deepStrictEqual(calls, ['/ajax/statuses/show?id=a%20b']);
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

// ── 第二轮审查 F：点赞者抓取阶段 418 冷却也要能提示 UI；throttle 可注入 ──
test('fetchPostLikers 透传 onCooldown 与 throttle 给 paginate', async () => {
  let seen;
  const fakePaginate = async (spec, opts) => { seen = opts; return { ids: [], total: 0, endReason: 'exhausted' }; };
  const onCooldown = () => {};
  const throttle = { run: async (fn) => fn() };
  await fetchPostLikers('4900000000000002', { paginate: fakePaginate, spec: {}, onCooldown, throttle });
  assert.strictEqual(seen.onCooldown, onCooldown);
  assert.strictEqual(seen.throttle, throttle);
});

// ── 看板（2026-12-19）：点赞任务标题要博主昵称，resolveNumericMid 经 onOwner 把已读到的作者信息交出来 ──
test('resolveNumericMid 调用 onOwner 且返回值不变', async () => {
  const seen = [];
  const fakeGet = async () => ({ ok: 1, idstr: '4900000000000002', user: { idstr: '8100000005', screen_name: '示例博主丁' } });
  const mid = await resolveNumericMid('8100000005', 'Qrs1DefGh', { weiboGet: fakeGet, onOwner: (o) => seen.push(o) });
  assert.strictEqual(mid, '4900000000000002');
  assert.deepStrictEqual(seen, [{ uid: '8100000005', screenName: '示例博主丁' }]);
  // 不传 onOwner 时行为不变
  assert.strictEqual(await resolveNumericMid('8100000005', 'Qrs1DefGh', { weiboGet: fakeGet }), '4900000000000002');
});

test('resolveNumericMid：作者缺 screen_name 时 onOwner 拿到空串', async () => {
  const seen = [];
  const fakeGet = async () => ({ ok: 1, idstr: '4900000000000002', user: { id: 8100000005 } });
  await resolveNumericMid('8100000005', 'Qrs1DefGh', { weiboGet: fakeGet, onOwner: (o) => seen.push(o) });
  assert.deepStrictEqual(seen, [{ uid: '8100000005', screenName: '' }]);
});

test('resolveNumericMid：作者对不上（中止返回 null）时不调用 onOwner；onOwner 抛错不影响返回值', async () => {
  await withWarnSpy(async () => {
    const seen = [];
    const fakeGet = async () => ({ ok: 1, idstr: '4900000000000002', user: { idstr: '1111111111', screen_name: '别人' } });
    assert.strictEqual(await resolveNumericMid('8100000005', 'Qrs1DefGh', { weiboGet: fakeGet, onOwner: (o) => seen.push(o) }), null);
    assert.deepStrictEqual(seen, []);
    const okGet = async () => ({ ok: 1, idstr: '4900000000000002', user: { idstr: '8100000005', screen_name: 'a' } });
    assert.strictEqual(await resolveNumericMid('8100000005', 'Qrs1DefGh', { weiboGet: okGet, onOwner: () => { throw new Error('x'); } }),
      '4900000000000002');
  });
});

test('m 通道回落时也调用 onOwner（data.user.screen_name）', async () => {
  const seen = [];
  const web = async () => { throw new core.RateLimitedError(); };
  const m = async () => ({ ok: 1, data: { id: '4900000000000003', mid: '4900000000000003', user: { id: 8100000006, screen_name: '示例博主戊' } } });
  const mid = await resolveNumericMid('8100000006', 'Qrs2DefGh', { weiboGet: web, mGet: m, onOwner: (o) => seen.push(o) });
  assert.strictEqual(mid, '4900000000000003');
  assert.deepStrictEqual(seen, [{ uid: '8100000006', screenName: '示例博主戊' }]);
});
