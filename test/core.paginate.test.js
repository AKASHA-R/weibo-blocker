'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { paginate } = require('../core.js');

// 造一个 page 分页的假接口：3 页，每页 20 人，第 4 页空
function makePageFetcher(totalUsers) {
  return async (url) => {
    const page = Number(new URL('https://x.com' + url).searchParams.get('page'));
    const start = (page - 1) * 20;
    const users = [];
    for (let i = start; i < Math.min(start + 20, totalUsers); i++) users.push({ id: 1000 + i });
    return { data: { users, total_number: totalUsers } };
  };
}
const pageSpec = {
  url: (p) => `/x?page=${p}`, pageMode: 'page', initial: 1,
  list: (r) => r.data.users, uid: (u) => u.id, total: (r) => r.data.total_number, next: () => null,
};

test('page 分页翻过第一页，抓全 55 人（回归 §3：不再停在 20）', async () => {
  const res = await paginate(pageSpec, { fetchJson: makePageFetcher(55) });
  assert.strictEqual(res.ids.length, 55);
  assert.ok(res.pages >= 3);
  assert.strictEqual(res.endReason, 'exhausted');
});

test('抓取上限 max 生效且标记 endReason=max', async () => {
  const res = await paginate(pageSpec, { fetchJson: makePageFetcher(1000), max: 40 });
  assert.strictEqual(res.ids.length, 40);
  assert.strictEqual(res.endReason, 'max');
});

test('shouldStop 中断，endReason=stopped', async () => {
  let n = 0;
  const res = await paginate(pageSpec, { fetchJson: makePageFetcher(1000), shouldStop: () => (++n > 1) });
  assert.ok(res.ids.length <= 40);
  assert.strictEqual(res.endReason, 'stopped');
});

test('去重：跨页重复 id 不计两次', async () => {
  const dupFetch = async () => ({ data: { users: [{ id: 7 }, { id: 7 }, { id: 8 }], total_number: 2 } });
  // list 恒返回同 3 人；第二页应因无新增 + 无推进而终止
  const spec = { ...pageSpec, url: () => '/x?page=1' };
  const res = await paginate(spec, { fetchJson: dupFetch, max: 100 });
  assert.deepStrictEqual(res.ids.sort(), ['7', '8']);
});

test('cursor 分页按 next 推进，next 无效即止（回归 H2 终止语义）', async () => {
  const pages = [
    { data: { users: [{ id: 1 }], total_number: 2, next_cursor: 99 } },
    { data: { users: [{ id: 2 }], total_number: 2, next_cursor: 0 } }, // 0 = 到底
  ];
  let i = 0;
  const spec = { url: () => '/c', pageMode: 'cursor', initial: 0,
    list: (r) => r.data.users, uid: (u) => u.id, total: (r) => r.data.total_number, next: (r) => r.data.next_cursor };
  const res = await paginate(spec, { fetchJson: async () => pages[i++] });
  assert.deepStrictEqual(res.ids, ['1', '2']);
});

test('平台墙：翻到空但 total 更大时 reachedWall=true（回归 H4）', async () => {
  // 手工构造 total 虚高：包一层，实到40但 total_number 报5000
  const wallFetch = async (url) => { const r = await makePageFetcher(40)(url); r.data.total_number = 5000; return r; };
  const res2 = await paginate(pageSpec, { fetchJson: wallFetch });
  assert.strictEqual(res2.reachedWall, true);
});

// ── API_SPEC 专属回归测试（防止手滑改回已证伪的旧假设）────────────

test('API_SPEC.following.list/uid/total 对真实响应形状解析正确（回归：不能改回 resp.data.users 嵌套假设）', () => {
  const realShapeResp = {
    users: [
      { id: 3100000010, idstr: '3100000010', screen_name: '示例用户一' },
      { id: 8100000011, idstr: '8100000011', screen_name: '示例用户二' },
    ],
    total_number: 568,
    next_cursor: 60,
    previous_cursor: 40,
    ok: 1,
  };
  const spec = require('../core.js').API_SPEC.following;
  assert.strictEqual(spec.list(realShapeResp).length, 2);
  assert.strictEqual(spec.uid(realShapeResp.users[0]), 3100000010);
  assert.strictEqual(spec.total(realShapeResp), 568);
  assert.strictEqual(spec.pageMode, 'page');
  assert.strictEqual(spec.url(1, '8100000005'), '/ajax/friendships/friends?uid=8100000005&count=20&page=1');
  assert.ok(!spec.url(1, '1').includes('cursor='), 'url 不应该带 cursor 参数——服务端已实测忽略这个参数');
});

test('API_SPEC.postLikers.list/uid/total 对真实响应形状解析正确（回归：不能改回 attitude=heart）', () => {
  const realShapeResp = {
    ok: 1,
    data: [
      { user: { id: 8100000012, idstr: '8100000012', screen_name: 'sample_user_3' } },
    ],
    total_number: 422,
  };
  const spec = require('../core.js').API_SPEC.postLikers;
  assert.strictEqual(spec.list(realShapeResp).length, 1);
  assert.strictEqual(spec.uid(realShapeResp.data[0]), 8100000012);
  assert.strictEqual(spec.total(realShapeResp), 422);
  const url = spec.url(1, '4900000000000002');
  assert.ok(url.includes('attitude_type=0'), 'url 必须带 attitude_type=0（实测确认的真实参数）');
  assert.ok(url.includes('attitude_enable=1'), 'url 必须带 attitude_enable=1（实测确认的真实参数，缺了这个接口返回空data）');
  assert.ok(!url.includes('attitude=heart'), 'url 不应该出现 attitude=heart——这是已被证伪的 spec 猜测值');
});

test('API_SPEC 不应包含 commentLikers（已确认接口不存在，从范围移除）', () => {
  assert.strictEqual(require('../core.js').API_SPEC.commentLikers, undefined);
});

// ── weiboGet 静默失败零容忍回归测试 ────────────────────────────

test('weiboGet 遇到非JSON响应（HTML降级）必须抛错，不能吞掉', async () => {
  const { weiboGet } = require('../core.js');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    text: async () => '<html><body>重定向到登录页</body></html>',
  });
  try {
    await assert.rejects(() => weiboGet('/ajax/whatever'), /非JSON/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('weiboGet 遇到非2xx HTTP状态必须抛错，即便body是合法JSON（回归：粉丝墙404场景）', async () => {
  const { weiboGet } = require('../core.js');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: false,
    status: 404,
    text: async () => JSON.stringify({ ok: 0, message: '你访问的地址不存在' }),
  });
  try {
    await assert.rejects(() => weiboGet('/ajax/whatever'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('weiboPost 遇到非2xx HTTP状态必须抛错，即便body是合法JSON（回归：filterUser返回403/XSRF失效场景）', async () => {
  const { weiboPost } = require('../core.js');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: false,
    status: 403,
    text: async () => JSON.stringify({ ok: 0, message: '你没有权限执行此操作' }),
  });
  try {
    await assert.rejects(() => weiboPost('/ajax/statuses/filterUser', { uid: '1' }));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('weiboGet 遇到 HTTP 200 但 body 是 {ok:0} 的接口级错误必须抛错，不能当空列表吞掉（回归：2026-07-20 真机实测「目标账号仅粉丝可见关注列表」场景，此前被 paginate 静默当成「TA 没有关注任何人」）', async () => {
  const { weiboGet } = require('../core.js');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ ok: 0, msg: '博主设置仅针对粉丝展示全部关注', relation_display: 1, error_type: 'none' }),
  });
  try {
    await assert.rejects(() => weiboGet('/ajax/friendships/friends?uid=8100000007&count=20&page=1'), /仅针对粉丝展示/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('weiboGet 遇到正常 {ok:1, ...} 响应不受影响，原样返回解析后的 JSON', async () => {
  const { weiboGet } = require('../core.js');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ ok: 1, users: [{ id: 1 }], total_number: 1 }),
  });
  try {
    const json = await weiboGet('/ajax/whatever');
    assert.strictEqual(json.ok, 1);
    assert.strictEqual(json.users.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('paginate 遇到 fetchJson 抛错（接口级错误）必须原样往上抛，不能吞掉后当空列表返回', async () => {
  const errorFetch = async () => { throw new Error('博主设置仅针对粉丝展示全部关注'); };
  await assert.rejects(() => paginate(pageSpec, { fetchJson: errorFetch }), /仅针对粉丝展示/);
});

// ── paginate 绝对页数硬顶回归测试 ────────────────────────────

test('paginate 达到硬性页数上限时强制终止（endReason=hardcap），防止服务端异常数据导致无限翻页', async () => {
  const core = require('../core.js');
  const originalCap = core.LIMITS.PAGINATE_HARD_PAGE_CAP;
  core.LIMITS.PAGINATE_HARD_PAGE_CAP = 5; // 临时调小，避免测试真实等待数千次 sleep
  try {
    let page = 0;
    // 模拟服务端异常：每页都返回一个"看似新"的 id，addedThisPage 永远 > 0，
    // 靠"整页零新增"这唯一的既有终止判据永远不会触发——必须靠硬顶兜底才能停下来。
    const neverEndingFetch = async () => {
      page++;
      return { data: { users: [{ id: page }], total_number: 999999 } };
    };
    const spec = {
      url: (p) => `/x?page=${p}`, pageMode: 'page', initial: 1,
      list: (r) => r.data.users, uid: (u) => u.id, total: (r) => r.data.total_number, next: () => null,
    };
    const res = await core.paginate(spec, { fetchJson: neverEndingFetch });
    assert.strictEqual(res.endReason, 'hardcap');
    assert.strictEqual(res.pages, 5);
    assert.strictEqual(page, 5); // 恰好在硬顶处停，没有多翻一页
  } finally {
    core.LIMITS.PAGINATE_HARD_PAGE_CAP = originalCap;
  }
});

// ── labels（显示名）收集回归测试 ────────────────────────────

test('paginate 在 spec.label 存在时收集 uid→显示名 的 labels Map（用于拉黑前人工审核名单展示）', async () => {
  const fetchWithNames = async (url) => {
    const page = Number(new URL('https://x.com' + url).searchParams.get('page'));
    if (page > 1) return { data: { users: [], total_number: 2 } };
    return { data: { users: [{ id: 1, screen_name: '张三' }, { id: 2, screen_name: '' }], total_number: 2 } };
  };
  const specWithLabel = { ...pageSpec, label: (u) => u.screen_name || '' };
  const res = await paginate(specWithLabel, { fetchJson: fetchWithNames });
  assert.strictEqual(res.labels.get('1'), '张三');
  assert.strictEqual(res.labels.has('2'), false); // 空字符串显示名不写入，调用方回退展示 UID
});

test('paginate 在 spec 未定义 label 时仍返回空的 labels Map（向后兼容，不因缺失 label 崩溃）', async () => {
  const res = await paginate(pageSpec, { fetchJson: makePageFetcher(3) });
  assert.ok(res.labels instanceof Map);
  assert.strictEqual(res.labels.size, 0);
});

test('API_SPEC.following.label 读取 screen_name 作为显示名（字段来自 docs/observations.md A.2 实测）', () => {
  const spec = require('../core.js').API_SPEC.following;
  assert.strictEqual(spec.label({ id: 1, screen_name: '示例用户一' }), '示例用户一');
});

test('API_SPEC.postLikers 不应定义 label（user.screen_name 字段未经真机实测确认，禁止凭空假设，见 docs/observations.md A.3 附注）', () => {
  const spec = require('../core.js').API_SPEC.postLikers;
  assert.strictEqual(spec.label, undefined);
});

// ── 418 限流识别（A.6.4：限流时 /ajax/* 返回 HTTP 418 + 空 body）────────────

async function withFetch(fake, fn) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fake;
  try { return await fn(); } finally { globalThis.fetch = originalFetch; }
}

test('weiboGet 遇到 HTTP 418 抛 RateLimitedError（code=RATE_LIMITED, status=418），不是普通 HTTP 错误', async () => {
  const { weiboGet, RateLimitedError } = require('../core.js');
  await withFetch(async () => ({ ok: false, status: 418, text: async () => '' }), async () => {
    await assert.rejects(() => weiboGet('/ajax/statuses/likeShow?id=1'), (err) => {
      assert.ok(err instanceof RateLimitedError);
      assert.strictEqual(err.code, 'RATE_LIMITED');
      assert.strictEqual(err.status, 418);
      return true;
    });
  });
});

test('weiboPost 遇到 HTTP 418 抛 RateLimitedError', async () => {
  const { weiboPost, RateLimitedError } = require('../core.js');
  await withFetch(async () => ({ ok: false, status: 418, text: async () => '' }), async () => {
    await assert.rejects(() => weiboPost('/ajax/statuses/filterUser', { uid: '1' }), (err) => {
      assert.ok(err instanceof RateLimitedError);
      assert.strictEqual(err.status, 418);
      return true;
    });
  });
});

test('weiboGet 遇到非 418 的 HTTP 错误（404）仍是普通错误，不被当成限流', async () => {
  const { weiboGet } = require('../core.js');
  await withFetch(async () => ({ ok: false, status: 404, text: async () => '{}' }), async () => {
    await assert.rejects(() => weiboGet('/ajax/x'), (err) => {
      assert.notStrictEqual(err.code, 'RATE_LIMITED');
      assert.match(err.message, /HTTP 404/);
      return true;
    });
  });
});
