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

test('API_SPEC.postLikers.label 读取 user.screen_name（A.6.3 已实测 resp.data[].user.screen_name 存在）', () => {
  const spec = require('../core.js').API_SPEC.postLikers;
  assert.strictEqual(typeof spec.label, 'function');
  assert.strictEqual(spec.label({ user: { id: 8100000012, screen_name: 'sample_user_3' } }), 'sample_user_3');
  assert.strictEqual(spec.label({ user: { id: 1 } }), '');
  assert.strictEqual(spec.label({}), '');
  assert.strictEqual(spec.label(null), '');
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


// ── 2026-12-18 paginate 新策略（A.6.2：最后一页漏出 / 无墙抓全 / 418 部分返回 / 并发确定性）────────

function makeClock() {
  let t = 0; let seq = 0; let scheduled = false; const timers = [];
  function pump() {
    scheduled = false;
    if (!timers.length) return;
    timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
    const tm = timers.shift();
    if (tm.at > t) t = tm.at;
    tm.resolve();
    schedule();
  }
  function schedule() { if (!scheduled && timers.length) { scheduled = true; setImmediate(pump); } }
  const sleep = (ms) => new Promise((resolve) => { timers.push({ at: t + Math.max(0, ms || 0), seq: seq++, resolve }); schedule(); });
  return { sleep, now: () => t };
}

// 模拟"真实墙"：pageCounts[页号] = 该页条数（未列出的页为空）；响应形状同 friendships/friends（扁平 users + total_number）。
// 每页 id = 页号*1000 + 序号，保证跨页唯一、可从 id 反推页号。
function makeWallApi({ total, pageCounts, delay, clock, failPages = {} }) {
  const requested = [];
  const fetchJson = async (url) => {
    const page = Number(new URL('https://x.com' + url).searchParams.get('page'));
    requested.push(page);
    if (clock && delay) await clock.sleep(delay(page));
    if (failPages[page]) throw failPages[page]();
    const n = pageCounts[page] || 0;
    const users = [];
    for (let i = 0; i < n; i++) users.push({ id: page * 1000 + i, screen_name: `u${page}_${i}` });
    return { ok: 1, users, total_number: total };
  };
  return { fetchJson, requested };
}
const flatSpec = {
  url: (p) => `/ajax/friendships/friends?uid=1&count=20&page=${p}`, pageMode: 'page', initial: 1,
  list: (r) => r.users || [], uid: (u) => u.id, label: (u) => u.screen_name || '', total: (r) => r.total_number, next: () => null,
};
function fakeThrottle(clock, extra = {}) {
  const { createThrottle } = require('../core.js');
  return createThrottle({ concurrency: 3, minIntervalMs: 250, sleep: clock.sleep, now: clock.now, ...extra });
}
function range(a, b) { const out = []; for (let i = a; i <= b; i++) out.push(i); return out; }
function full(pages, n = 20) { const o = {}; for (const p of pages) o[p] = n; return o; }

test('paginate 有墙：total=256，第 1–10 页有数据、11/12 空、第 13 页 16 人 → 必须拿到第 13 页（A.6.2 示例博主丁）', async () => {
  const clock = makeClock();
  const api = makeWallApi({ total: 256, pageCounts: { ...full(range(1, 10)), 13: 16 } });
  const res = await paginate(flatSpec, { fetchJson: api.fetchJson, throttle: fakeThrottle(clock) });
  assert.strictEqual(res.ids.length, 216);
  assert.ok(res.ids.includes('13000') && res.ids.includes('13015'), '漏掉了第 13 页的漏出数据');
  assert.strictEqual(res.labels.get('13015'), 'u13_15');
  assert.strictEqual(res.total, 256);
  assert.strictEqual(res.endReason, 'exhausted');
  assert.strictEqual(res.reachedWall, true);
  assert.deepStrictEqual([...new Set(api.requested)].sort((a, b) => a - b), range(1, 14));
});

test('paginate 有墙：total=485，数据在 1–10 和第 25 页 → 必须拿到第 25 页，且不扫 12–23（A.6.2 534 号）', async () => {
  const clock = makeClock();
  const api = makeWallApi({ total: 485, pageCounts: { ...full(range(1, 10)), 25: 2 } });
  const res = await paginate(flatSpec, { fetchJson: api.fetchJson, throttle: fakeThrottle(clock) });
  assert.strictEqual(res.ids.length, 202);
  assert.ok(res.ids.includes('25000') && res.ids.includes('25001'));
  assert.strictEqual(res.reachedWall, true);
  assert.deepStrictEqual([...new Set(api.requested)].sort((a, b) => a - b), [...range(1, 11), 24, 25, 26]);
});

test('paginate 无墙（第 11 页非空，本人列表 total=300）→ 抓全 300，reachedWall=false', async () => {
  const clock = makeClock();
  const api = makeWallApi({ total: 300, pageCounts: full(range(1, 15)) });
  const res = await paginate(flatSpec, { fetchJson: api.fetchJson, throttle: fakeThrottle(clock) });
  assert.strictEqual(res.ids.length, 300);
  assert.strictEqual(res.endReason, 'exhausted');
  assert.strictEqual(res.reachedWall, false);
  assert.deepStrictEqual([...new Set(api.requested)].sort((a, b) => a - b), range(1, 16));
});

test('paginate 并发下结果顺序按页号确定（与慢页先后无关），与串行结果完全一致', async () => {
  const pageCounts = { ...full(range(1, 10)), 13: 16 };
  // 页号越小越慢 → 完成顺序与页号相反
  const c1 = makeClock();
  const apiC = makeWallApi({ total: 256, pageCounts, clock: c1, delay: (p) => (20 - p) * 300 });
  const conc = await paginate(flatSpec, { fetchJson: apiC.fetchJson, throttle: fakeThrottle(c1, { concurrency: 4, minIntervalMs: 0 }) });
  const c2 = makeClock();
  const apiS = makeWallApi({ total: 256, pageCounts });
  const seq = await paginate(flatSpec, { fetchJson: apiS.fetchJson, throttle: fakeThrottle(c2, { concurrency: 1, minIntervalMs: 0 }) });
  assert.deepStrictEqual(conc.ids, seq.ids);
  const pagesOrder = conc.ids.map((id) => Math.floor(Number(id) / 1000));
  assert.deepStrictEqual(pagesOrder, [...pagesOrder].sort((a, b) => a - b));
  assert.deepStrictEqual(conc.ids.slice(0, 3), ['1000', '1001', '1002']);
});

test('paginate 跨页重复 id 按页号升序保留首次出现位置', async () => {
  const clock = makeClock();
  const fetchJson = async (url) => {
    const page = Number(new URL('https://x.com' + url).searchParams.get('page'));
    const users = { 1: [{ id: 1 }, { id: 2 }], 2: [{ id: 3 }, { id: 1 }], 3: [{ id: 2 }, { id: 4 }] }[page] || [];
    return { users, total_number: 60 };
  };
  const res = await paginate(flatSpec, { fetchJson, throttle: fakeThrottle(clock) });
  assert.deepStrictEqual(res.ids, ['1', '2', '3', '4']);
});

test('paginate max 截断：取页号顺序前 max 个，endReason=max，不把后面的页全抓一遍', async () => {
  const clock = makeClock();
  const api = makeWallApi({ total: 300, pageCounts: full(range(1, 15)) });
  const res = await paginate(flatSpec, { fetchJson: api.fetchJson, throttle: fakeThrottle(clock), max: 50 });
  assert.strictEqual(res.ids.length, 50);
  assert.strictEqual(res.endReason, 'max');
  assert.deepStrictEqual(res.ids.slice(40), range(3000, 3009).map(String));
  assert.ok(new Set(api.requested).size <= 6, `max=50 只需 3 页，实际请求了 ${[...new Set(api.requested)]}`);
});

test('paginate 中途某页 418 且 throttle 放弃 → 不抛，返回已抓到的部分，endReason=ratelimited，error=RateLimitedError', async () => {
  const { RateLimitedError } = require('../core.js');
  const clock = makeClock();
  const api = makeWallApi({
    total: 300, pageCounts: full(range(1, 15)),
    failPages: { 4: () => new RateLimitedError('接口限流 HTTP 418', 418) },
  });
  const res = await paginate(flatSpec, {
    fetchJson: api.fetchJson, throttle: fakeThrottle(clock, { cooldownBaseMs: 1000, maxCooldowns: 1 }),
  });
  assert.strictEqual(res.endReason, 'ratelimited');
  assert.ok(res.error instanceof RateLimitedError);
  assert.ok(res.ids.includes('1000') && res.ids.includes('3019'), '418 之前抓到的页被丢掉了');
  assert.ok(!res.ids.some((id) => id.startsWith('4')), '第 4 页根本没拿到');
  assert.ok(res.ids.length < 300);
  assert.strictEqual(res.reachedWall, true);
});

test('paginate 第 1 页就 418 且放弃 → 返回空结果 endReason=ratelimited，不抛', async () => {
  const { RateLimitedError } = require('../core.js');
  const clock = makeClock();
  const fetchJson = async () => { throw new RateLimitedError('418', 418); };
  const res = await paginate(flatSpec, { fetchJson, throttle: fakeThrottle(clock, { cooldownBaseMs: 10, maxCooldowns: 0 }) });
  assert.strictEqual(res.endReason, 'ratelimited');
  assert.deepStrictEqual(res.ids, []);
  assert.strictEqual(res.total, null);
});

test('paginate 抓取中 shouldStop → 返回已抓到的部分，endReason=stopped，不抛', async () => {
  const clock = makeClock();
  const api = makeWallApi({ total: 300, pageCounts: full(range(1, 15)) });
  let done = 0;
  const shouldStop = () => done >= 3;
  const res = await paginate(flatSpec, {
    fetchJson: async (u) => { const r = await api.fetchJson(u); done++; return r; },
    throttle: fakeThrottle(clock, { shouldStop }), shouldStop,
  });
  assert.strictEqual(res.endReason, 'stopped');
  assert.ok(res.ids.length >= 20 && res.ids.length < 300);
  assert.ok(new Set(api.requested).size < 16);
});

test('paginate 中途某页 ok:0 类普通错误仍向上抛（铁律 H5），并发下也不吞', async () => {
  const clock = makeClock();
  const api = makeWallApi({
    total: 300, pageCounts: full(range(1, 15)),
    failPages: { 3: () => new Error('博主设置仅针对粉丝展示全部关注') },
  });
  await assert.rejects(() => paginate(flatSpec, { fetchJson: api.fetchJson, throttle: fakeThrottle(clock) }), /仅针对粉丝展示/);
});

test('paginate onProgress 每完成一页调一次，传 (已抓 ids 数, total)', async () => {
  const clock = makeClock();
  const api = makeWallApi({ total: 256, pageCounts: { ...full(range(1, 10)), 13: 16 } });
  const calls = [];
  await paginate(flatSpec, { fetchJson: api.fetchJson, throttle: fakeThrottle(clock), onProgress: (n, t) => calls.push([n, t]) });
  assert.strictEqual(calls.length, new Set(api.requested).size);
  assert.ok(calls.every(([, t]) => t === 256));
  assert.deepStrictEqual(calls[calls.length - 1], [216, 256]);
});

test('paginate total 缺失 → 退回逐页顺序逻辑，遇空页即止', async () => {
  const clock = makeClock();
  const requested = [];
  const fetchJson = async (url) => {
    const page = Number(new URL('https://x.com' + url).searchParams.get('page'));
    requested.push(page);
    const n = page <= 3 ? 20 : 0;
    const users = []; for (let i = 0; i < n; i++) users.push({ id: page * 1000 + i });
    return { users };   // 无 total_number
  };
  const res = await paginate(flatSpec, { fetchJson, throttle: fakeThrottle(clock) });
  assert.strictEqual(res.ids.length, 60);
  assert.strictEqual(res.total, null);
  assert.strictEqual(res.endReason, 'exhausted');
  assert.strictEqual(res.reachedWall, false);
  assert.deepStrictEqual(requested, [1, 2, 3, 4]);
});

test('paginate 用 throttle 发请求：并发不超过 throttle 的 concurrency', async () => {
  const clock = makeClock();
  let active = 0; let peak = 0;
  const api = makeWallApi({ total: 300, pageCounts: full(range(1, 15)) });
  const fetchJson = async (u) => { active++; peak = Math.max(peak, active); await clock.sleep(500); active--; return api.fetchJson(u); };
  const res = await paginate(flatSpec, { fetchJson, throttle: fakeThrottle(clock, { concurrency: 3, minIntervalMs: 0 }) });
  assert.strictEqual(res.ids.length, 300);
  assert.strictEqual(peak, 3);
});

// ── 2026-12-18 对抗审查：total_number 报少时尾页被漏（实测 friends_count≠total_number 很常见）──
// 白名单（本人关注）漏尾巴 = 已关注的人被当陌生人拉黑，所以计划页抓完后，只要最后一页非空就继续往后探。
function makeUnderReported(realCount, reportedTotal, { wallFrom = Infinity } = {}) {
  const calls = [];
  const fetchJson = async (url) => {
    const page = Number(new URL('https://x.com' + url).searchParams.get('page'));
    calls.push(page);
    const users = [];
    if (page < wallFrom) {
      for (let i = (page - 1) * 20; i < Math.min(page * 20, realCount); i++) users.push({ id: 5000 + i });
    }
    return { data: { users, total_number: reportedTotal } };
  };
  return { fetchJson, calls };
}
const tailSpec = { url: (p) => `/x?page=${p}`, pageMode: 'page', initial: 1,
  list: (r) => r.data.users, uid: (u) => u.id, total: (r) => r.data.total_number, next: () => null };
const instantThrottle = () => require('../core.js').createThrottle({ concurrency: 3, minIntervalMs: 0, sleep: async () => {}, now: () => 0 });

test('total 报少（报 120 实际 125，lastPage≤10）：仍抓到第 7 页的尾巴', async () => {
  const f = makeUnderReported(125, 120);
  const res = await paginate(tailSpec, { fetchJson: f.fetchJson, throttle: instantThrottle() });
  assert.strictEqual(res.ids.length, 125);
  assert.strictEqual(res.endReason, 'exhausted');
});

test('total 报少（报 300 实际 345，无墙本人列表）：抓到 lastPage+1 之后仍继续直到空页', async () => {
  const f = makeUnderReported(345, 300);
  const res = await paginate(tailSpec, { fetchJson: f.fetchJson, throttle: instantThrottle() });
  assert.strictEqual(res.ids.length, 345);
});

test('total 准确时尾页探测只多 1 次请求（lastPage+1 为空即停）', async () => {
  const f = makeUnderReported(120, 120);
  const res = await paginate(tailSpec, { fetchJson: f.fetchJson, throttle: instantThrottle() });
  assert.strictEqual(res.ids.length, 120);
  assert.deepStrictEqual([...new Set(f.calls)].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7]);
});

// ── 2026-12-18 第二轮审查 A：total_number 异常巨大（实测见过 4e8）时请求 1..2000 页、堆涨 807MB；
// 本人列表第 11 页偶然为空被误判"有墙"→只拿 240/1000 且 endReason 仍是 exhausted（绕过白名单完整性检查）。
function makeSparseApi({ total, pageCounts }) {
  const requested = [];
  const fetchJson = async (url) => {
    const page = Number(new URL('https://x.com' + url).searchParams.get('page'));
    requested.push(page);
    const n = pageCounts[page] || 0;
    const users = [];
    for (let i = 0; i < n; i++) users.push({ id: page * 1000 + i });
    return { ok: 1, users, total_number: total };
  };
  return { fetchJson, requested };
}

test('noWall：total=4e8 但真实数据只有 3 页 → 请求数 ≈20（整批全空即停），ids 正确，endReason=exhausted', async () => {
  const api = makeSparseApi({ total: 4e8, pageCounts: full(range(1, 3)) });
  const res = await paginate(flatSpec, { fetchJson: api.fetchJson, throttle: instantThrottle(), noWall: true });
  assert.strictEqual(res.ids.length, 60);
  assert.deepStrictEqual(res.ids.slice(0, 2), ['1000', '1001']);
  assert.ok(res.ids.includes('3019'));
  assert.strictEqual(res.endReason, 'exhausted');
  assert.ok(api.requested.length <= 22, `请求了 ${api.requested.length} 页：${api.requested.slice(0, 30)}…`);
  assert.ok(Math.max(...api.requested) <= 22);
});

test('noWall：本人列表第 11 页偶然为空、12–50 页有数据（total=1000）→ 全部抓到，不误判为有墙', async () => {
  const api = makeSparseApi({ total: 1000, pageCounts: { ...full(range(1, 10)), ...full(range(12, 50)) } });
  const res = await paginate(flatSpec, { fetchJson: api.fetchJson, throttle: instantThrottle(), noWall: true });
  assert.strictEqual(res.ids.length, 49 * 20);
  assert.ok(res.ids.includes('50019') && res.ids.includes('12000'));
  assert.strictEqual(res.endReason, 'exhausted');
});

test('对照：不带 noWall 时同一数据第 11 页为空会按有墙处理（说明 noWall 是必需的）', async () => {
  const api = makeSparseApi({ total: 1000, pageCounts: { ...full(range(1, 10)), ...full(range(12, 50)) } });
  const res = await paginate(flatSpec, { fetchJson: api.fetchJson, throttle: instantThrottle() });
  assert.ok(res.ids.length < 49 * 20);
});

test('noWall：中间某一整批 10 页全空 → 停止（防 total 异常跑飞），不继续往后抓', async () => {
  const api = makeSparseApi({ total: 2000, pageCounts: { ...full(range(1, 11)), ...full(range(30, 40)) } });
  const res = await paginate(flatSpec, { fetchJson: api.fetchJson, throttle: instantThrottle(), noWall: true });
  // 批次：2–11（非空）、12–21（全空）→ 停
  assert.strictEqual(res.ids.length, 11 * 20);
  assert.ok(Math.max(...api.requested) <= 21, `越过全空批次继续请求到了第 ${Math.max(...api.requested)} 页`);
});

test('noWall：每页都满、超过硬顶 → endReason=hardcap，且请求不超过硬顶页数', async () => {
  const core = require('../core.js');
  const originalCap = core.LIMITS.PAGINATE_HARD_PAGE_CAP;
  core.LIMITS.PAGINATE_HARD_PAGE_CAP = 35;
  try {
    const pc = full(range(1, 100));
    const api = makeSparseApi({ total: 4e8, pageCounts: pc });
    const res = await paginate(flatSpec, { fetchJson: api.fetchJson, throttle: instantThrottle(), noWall: true });
    assert.strictEqual(res.endReason, 'hardcap');
    assert.strictEqual(Math.max(...api.requested), 35);
    assert.strictEqual(new Set(api.requested).size, 35);
  } finally {
    core.LIMITS.PAGINATE_HARD_PAGE_CAP = originalCap;
  }
});

test('非 noWall 无墙分支：total=4e8、第 11 页非空但数据只到第 15 页 → 不会把 12..2000 页全抓一遍', async () => {
  const api = makeSparseApi({ total: 4e8, pageCounts: full(range(1, 15)) });
  const res = await paginate(flatSpec, { fetchJson: api.fetchJson, throttle: instantThrottle() });
  assert.strictEqual(res.ids.length, 300);
  assert.ok(api.requested.length <= 40, `请求了 ${api.requested.length} 页`);
});

test('非 noWall 有墙分支：total=4e8 → 漏出页超出硬顶不抓，endReason=hardcap，请求数很少', async () => {
  const api = makeSparseApi({ total: 4e8, pageCounts: full(range(1, 10)) });
  const res = await paginate(flatSpec, { fetchJson: api.fetchJson, throttle: instantThrottle() });
  assert.strictEqual(res.ids.length, 200);
  assert.strictEqual(res.endReason, 'hardcap');
  assert.ok(api.requested.length <= 12);
});

// ── 第二轮审查 F：抓取阶段 418 冷却时状态栏最长静默数分钟——paginate 的默认 throttle 必须带上 opts.onCooldown ──
test('paginate 未注入 throttle 时把 opts.onCooldown 传给默认 throttle：418→冷却→成功，onCooldown 被调用', async () => {
  const core = require('../core.js');
  const originalBase = core.COOLDOWN.baseMs;
  core.COOLDOWN.baseMs = 20;   // 临时调小，避免真实等待数分钟
  try {
    let calls = 0;
    const fetchJson = async () => {
      calls++;
      if (calls === 1) throw new core.RateLimitedError('418', 418);
      return { data: { users: [{ id: 1 }, { id: 2 }], total_number: 2 } };
    };
    const cooldowns = [];
    const res = await paginate(pageSpec, { fetchJson, onCooldown: (ms, nth) => cooldowns.push([ms, nth]) });
    assert.deepStrictEqual(res.ids, ['1', '2']);
    assert.deepStrictEqual(cooldowns, [[20, 1]]);
  } finally {
    core.COOLDOWN.baseMs = originalBase;
  }
});
