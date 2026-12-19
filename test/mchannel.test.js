'use strict';
// 点赞者 m.weibo.cn 通道（docs/observations.md A.6.6，2026-12-18 真机）：
// weibo.com 整站 418 时 m.weibo.cn 不受影响；/api/attitudes/show 每页 50 条、同样 ~200 墙、匿名可用。
const test = require('node:test');
const assert = require('node:assert');
const core = require('../core.js');
const { fetchPostLikers, resolveNumericMid } = require('../likers.js');
const bg = require('../background.js');

// 两个通道在真机上返回同一批人、同一顺序（291 赞帖子两边都是 197 人，65 赞两边都是 53 人，首个 uid 相同），
// 只是每页条数不同：m 每页 50，weibo.com 每页 20。fixture 用同一份 ALL 切片，avail = 平台墙内可拿到的人数。
const ALL = Array.from({ length: 400 }, (_, i) => 9000000000 + i);
function slice(avail, size, p) { return ALL.slice(0, avail).slice((p - 1) * size, p * size); }
function mPages(total, avail, calls) {
  return async (path) => {
    if (calls) calls.push(path);
    const p = +path.match(/page=(\d+)/)[1];
    return { ok: 1, data: { total_number: total, data: slice(avail, 50, p).map((id) => ({ user: { id, screen_name: `n${id}` } })) } };
  };
}
function webPages(total, avail, calls) {
  return async (path) => {
    if (calls) calls.push(path);
    const p = +path.match(/page=(\d+)/)[1];
    return { ok: 1, total_number: total, data: slice(avail, 20, p).map((id) => ({ user: { id, screen_name: `n${id}` } })) };
  };
}
const fastThrottle = () => core.createThrottle({ concurrency: 3, minIntervalMs: 0, cooldownBaseMs: 0, maxCooldowns: 0 });

test('API_SPEC.postLikersM：m 通道 URL / 取列表 / uid / label / total / 每页 50、墙 4 页', () => {
  const s = core.API_SPEC.postLikersM;
  assert.strictEqual(s.url(3, '4900000000000004'), '/api/attitudes/show?id=4900000000000004&page=3');
  assert.strictEqual(s.host, 'm');
  assert.strictEqual(s.pageSize, 50);
  assert.strictEqual(s.wallPages, 4);
  const resp = { ok: 1, data: { total_number: 291, data: [{ user: { id: 123, screen_name: '张三' } }] } };
  assert.strictEqual(s.list(resp).length, 1);
  assert.strictEqual(s.uid(s.list(resp)[0]), 123);
  assert.strictEqual(s.label(s.list(resp)[0]), '张三');
  assert.strictEqual(s.total(resp), 291);
  assert.deepStrictEqual(s.list({ ok: 1, data: {} }), []);
});

test('paginate 用 spec.pageSize/wallPages：291 赞帖子 m 通道 50/50/50/47 → 197 人，请求 ≤ 8 次', async () => {
  const calls = [];
  const r = await core.paginate(core.API_SPEC.postLikersM, { arg: '1', fetchJson: mPages(291, 197, calls), throttle: fastThrottle() });
  assert.strictEqual(r.ids.length, 197);
  assert.strictEqual(r.endReason, 'exhausted');
  assert.ok(calls.length <= 7, `请求了 ${calls.length} 次`);
  assert.strictEqual(r.labels.get('9000000000'), 'n9000000000');
});

test('paginate 未注入 fetchJson 时：host=m 的 spec 走 mGet，不走 weiboGet', async () => {
  const orig = { mGet: core.mGet, weiboGet: core.weiboGet };
  // paginate 内部通过 api 对象查找 → 用 _setTransport 注入（测试钩子）
  const calls = [];
  core._setTransport({ mGet: mPages(10, 10, calls), weiboGet: async () => { throw new Error('不应走 weibo.com'); } });
  try {
    const r = await core.paginate(core.API_SPEC.postLikersM, { arg: '1', throttle: fastThrottle() });
    assert.strictEqual(r.ids.length, 10);
    assert.ok(calls.length >= 1);
  } finally { core._setTransport(orig); }
});

test('fetchPostLikers：m 通道成功 → 不再请求 weibo.com', async () => {
  const webCalls = [];
  const r = await fetchPostLikers('1', {
    mGet: mPages(65, 53), weiboGet: webPages(65, 53, webCalls), throttleFactory: fastThrottle,
  });
  assert.strictEqual(r.ids.length, 53);
  assert.strictEqual(r.channel, 'm');
  assert.strictEqual(webCalls.length, 0);
});

test('fetchPostLikers：m 通道抛错（如后台脚本不可用）→ 回落 weibo.com 通道', async () => {
  const r = await fetchPostLikers('1', {
    mGet: async () => { throw new Error('后台通道不可用'); }, weiboGet: webPages(65, 53), throttleFactory: fastThrottle,
  });
  assert.strictEqual(r.ids.length, 53);
  assert.strictEqual(r.channel, 'web');
});

test('fetchPostLikers：m 通道第 2 页起 418 → 不冷却等待，立即回落 weibo.com，结果取并集且不重复', async () => {
  const m = async (path) => {
    if (/page=1\b/.test(path)) return mPages(291, 197)(path);
    throw new core.RateLimitedError();
  };
  const t0 = Date.now();
  const r = await fetchPostLikers('1', {
    mGet: m, weiboGet: webPages(291, 197), throttleFactory: fastThrottle,
  });
  assert.ok(Date.now() - t0 < 5000, 'm 通道 418 不应等 180s 冷却');
  assert.strictEqual(r.ids.length, 197);
  assert.strictEqual(new Set(r.ids).size, 197);
  assert.strictEqual(r.channel, 'm+web');
  assert.notStrictEqual(r.endReason, 'ratelimited');
});

test('fetchPostLikers：两个通道都 418 → 返回 m 已抓部分，endReason=ratelimited（不抛）', async () => {
  const m = async (path) => { if (/page=1\b/.test(path)) return mPages(291, 197)(path); throw new core.RateLimitedError(); };
  const w = async () => { throw new core.RateLimitedError(); };
  const r = await fetchPostLikers('1', { mGet: m, weiboGet: w, throttleFactory: fastThrottle });
  assert.strictEqual(r.ids.length, 50);
  assert.strictEqual(r.endReason, 'ratelimited');
});

test('fetchPostLikers：用户中断（stopped）→ 直接返回，不回落第二通道', async () => {
  const webCalls = [];
  const r = await fetchPostLikers('1', {
    mGet: mPages(291, 197), weiboGet: webPages(291, 197, webCalls), throttleFactory: fastThrottle,
    shouldStop: () => true,
  });
  assert.strictEqual(r.endReason, 'stopped');
  assert.strictEqual(webCalls.length, 0);
});

test('fetchPostLikers：两通道合并后仍遵守 max', async () => {
  const m = async (path) => { if (/page=1\b/.test(path)) return mPages(291, 197)(path); throw new core.RateLimitedError(); };
  const r = await fetchPostLikers('1', { mGet: m, weiboGet: webPages(291, 197), throttleFactory: fastThrottle, max: 120 });
  assert.strictEqual(r.ids.length, 120);
  assert.strictEqual(r.endReason, 'max');
});

test('resolveNumericMid：weibo.com 418 → 回落 m.weibo.cn /statuses/show，作者校验照样生效', async () => {
  const web = async () => { throw new core.RateLimitedError(); };
  const mCalls = [];
  const m = async (path) => { mCalls.push(path); return { ok: 1, data: { id: '4900000000000003', mid: '4900000000000003', user: { id: 8100000006 } } }; };
  assert.strictEqual(await resolveNumericMid('8100000006', 'Qrs2DefGh', { weiboGet: web, mGet: m }), '4900000000000003');
  assert.deepStrictEqual(mCalls, ['/statuses/show?id=Qrs2DefGh']);
  const orig = core.warn; core.warn = () => {};
  try { assert.strictEqual(await resolveNumericMid('1111111111', 'Qrs2DefGh', { weiboGet: web, mGet: m }), null); }
  finally { core.warn = orig; }
});

test('resolveNumericMid：两个通道都失败 → 抛 weibo.com 的原错误', async () => {
  const err = new core.RateLimitedError();
  await assert.rejects(resolveNumericMid('1', 'x', { weiboGet: async () => { throw err; }, mGet: async () => { throw new Error('m 也挂了'); } }), (e) => e === err);
});

// ── mGet：内容脚本 → 后台 service worker 代理请求 m.weibo.cn ──
function withChrome(sendMessage, fn) {
  const had = Object.prototype.hasOwnProperty.call(global, 'chrome');
  const prev = global.chrome;
  global.chrome = { runtime: { sendMessage } };
  return Promise.resolve().then(fn).finally(() => { if (had) global.chrome = prev; else delete global.chrome; });
}

test('mGet：经 chrome.runtime.sendMessage 发 {type:"wb-mget", path}，解析 JSON', async () => {
  let msg;
  await withChrome((m, cb) => { msg = m; cb({ status: 200, text: '{"ok":1,"data":{"data":[]}}' }); }, async () => {
    const r = await core.mGet('/api/attitudes/show?id=1&page=1');
    assert.deepStrictEqual(msg, { type: 'wb-mget', path: '/api/attitudes/show?id=1&page=1' });
    assert.strictEqual(r.ok, 1);
  });
});

test('mGet：418 → RateLimitedError；非 200 / 非 JSON / ok:0 / 后台报错 / 无 chrome.runtime → 普通 Error', async () => {
  const cases = [
    [{ status: 418, text: '' }, 'RATE_LIMITED'],
    [{ status: 403, text: 'x' }, null],
    [{ status: 200, text: '<html>' }, null],
    [{ status: 200, text: '{"ok":0,"msg":"x"}' }, null],
    [{ error: 'path not allowed' }, null],
    [undefined, null],
  ];
  for (const [resp, code] of cases) {
    await withChrome((m, cb) => cb(resp), async () => {
      await assert.rejects(core.mGet('/api/attitudes/show?id=1&page=1'), (e) => (code ? e.code === code : e instanceof Error && e.code !== 'RATE_LIMITED'), JSON.stringify(resp));
    });
  }
  const prev = global.chrome; delete global.chrome;
  try { await assert.rejects(core.mGet('/api/attitudes/show?id=1&page=1')); } finally { if (prev) global.chrome = prev; }
});

// ── background.js：只代理白名单路径、只接受本扩展发来的消息 ──
test('background.isAllowedPath：只放行 /api/attitudes/show 与 /statuses/show', () => {
  assert.ok(bg.isAllowedPath('/api/attitudes/show?id=4900000000000003&page=2'));
  assert.ok(bg.isAllowedPath('/statuses/show?id=Qrs2DefGh'));
  for (const p of ['/api/config', '//evil.com/x', 'https://evil.com/', '/api/attitudes/show/../../x', '/api/statuses/update', '/api/attitudes/showx?id=1', '']) {
    assert.ok(!bg.isAllowedPath(p), p);
  }
});

test('background.handleMessage：转发到 https://m.weibo.cn + path，回传 {status,text}；外来 sender / 非法路径拒绝', async () => {
  const fetched = [];
  const fakeFetch = async (url, init) => { fetched.push([url, init]); return { status: 200, text: async () => '{"ok":1}' }; };
  const self = { id: 'abc' };
  assert.deepStrictEqual(await bg.handleMessage({ type: 'wb-mget', path: '/statuses/show?id=x' }, { id: 'abc' }, { fetch: fakeFetch, selfId: 'abc' }), { status: 200, text: '{"ok":1}' });
  assert.strictEqual(fetched[0][0], 'https://m.weibo.cn/statuses/show?id=x');
  assert.ok((await bg.handleMessage({ type: 'wb-mget', path: '/api/config' }, self, { fetch: fakeFetch, selfId: 'abc' })).error);
  assert.ok((await bg.handleMessage({ type: 'wb-mget', path: '/statuses/show?id=x' }, { id: 'other' }, { fetch: fakeFetch, selfId: 'abc' })).error);
  assert.strictEqual(await bg.handleMessage({ type: 'other' }, self, { fetch: fakeFetch, selfId: 'abc' }), undefined);
  assert.strictEqual(fetched.length, 1);
  const boom = await bg.handleMessage({ type: 'wb-mget', path: '/statuses/show?id=x' }, self, { fetch: async () => { throw new Error('net'); }, selfId: 'abc' });
  assert.match(boom.error, /net/);
});

test('fetchPostLikers：m 通道的 throttle 必须 maxCooldowns:0（撞 418 立刻换通道），weibo.com 通道保留冷却并带 onCooldown', async () => {
  const seenOpts = [];
  const onCooldown = () => {};
  const m = async (path) => { if (/page=1\b/.test(path)) return mPages(291, 197)(path); throw new core.RateLimitedError(); };
  await fetchPostLikers('1', { mGet: m, weiboGet: webPages(291, 197), onCooldown,
    throttleFactory: (o) => { seenOpts.push(o); return fastThrottle(); } });
  assert.strictEqual(seenOpts.length, 2);
  assert.strictEqual(seenOpts[0].maxCooldowns, 0);
  assert.strictEqual(seenOpts[1].maxCooldowns, undefined);
  assert.strictEqual(seenOpts[1].onCooldown, onCooldown);
});

// ── 对抗审查（e4b9de7）修复 ──
test('审查 I4：m 通道不做漏出页探测（A.6.6 实测无漏出）——291 赞只请求第 1..5 页', async () => {
  const calls = [];
  const r = await core.paginate(core.API_SPEC.postLikersM, { arg: '1', fetchJson: mPages(291, 197, calls), throttle: fastThrottle() });
  assert.strictEqual(r.ids.length, 197);
  assert.deepStrictEqual(calls.map((c) => +c.match(/page=(\d+)/)[1]).sort((a, b) => a - b), [1, 2, 3, 4, 5]);
});

test('审查 I4：weibo.com 点赞通道同样不探测漏出页（A.6.3：硬墙 200 无漏出）——291 赞只请求 1..11 页', async () => {
  const calls = [];
  const r = await core.paginate(core.API_SPEC.postLikers, { arg: '1', fetchJson: webPages(291, 197, calls), throttle: fastThrottle() });
  assert.strictEqual(r.ids.length, 197);
  assert.deepStrictEqual(calls.map((c) => +c.match(/page=(\d+)/)[1]).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
});

test('审查 I2：m 通道 ok:1 但 0 条而 total>0（疑似降级响应）→ 回落 weibo.com，不报"0 名点赞者"假成功', async () => {
  const webCalls = [];
  for (const empty of [{ ok: 1, data: { data: [], total_number: 291 } }, { ok: 1, data: null }]) {
    webCalls.length = 0;
    const r = await fetchPostLikers('1', { mGet: async () => empty, weiboGet: webPages(291, 197, webCalls), throttleFactory: fastThrottle });
    assert.strictEqual(r.ids.length, 197, JSON.stringify(empty));
    assert.ok(webCalls.length > 0);
  }
});

test('审查 I2：m 通道 total=0（真的没人点赞）→ 不回落', async () => {
  const webCalls = [];
  const r = await fetchPostLikers('1', { mGet: async () => ({ ok: 1, data: { data: [], total_number: 0 } }), weiboGet: webPages(0, 0, webCalls), throttleFactory: fastThrottle });
  assert.strictEqual(r.ids.length, 0);
  assert.strictEqual(webCalls.length, 0);
});

test('审查 I3：m 通道中途普通错误（通道无响应）→ 保留 m 已抓部分并与 weibo.com 取并集；web 也 418 时不退回 20 人', async () => {
  const m = async (path) => { const p = +path.match(/page=(\d+)/)[1]; if (p >= 3) throw new Error('m.weibo.cn 通道无响应'); return mPages(291, 197)(path); };
  const w = async (path) => { if (/page=1\b/.test(path)) return webPages(291, 197)(path); throw new core.RateLimitedError(); };
  const r = await fetchPostLikers('1', { mGet: m, weiboGet: w, throttleFactory: fastThrottle });
  assert.ok(r.ids.length >= 100, `只剩 ${r.ids.length}`);
  assert.strictEqual(r.endReason, 'ratelimited');
});

test('审查 I3：m 某条记录 user:null 不让整个 m 通道作废', async () => {
  const m = async (path) => { const r = await mPages(65, 53)(path); if (/page=1\b/.test(path)) r.data.data.splice(5, 0, { user: null }, {}); return r; };
  const webCalls = [];
  const r = await fetchPostLikers('1', { mGet: m, weiboGet: webPages(65, 53, webCalls), throttleFactory: fastThrottle });
  assert.strictEqual(r.ids.length, 53);
  assert.strictEqual(r.channel, 'm');
  assert.strictEqual(webCalls.length, 0);
});

test('审查 M1：m 被限流后 weibo.com 抛非限流错误（ok:0）→ 原错误上抛，不伪装成"限流"', async () => {
  const m = async (path) => { if (/page=1\b/.test(path)) return mPages(291, 197)(path); throw new core.RateLimitedError(); };
  const err = new Error('ok:0 权限');
  await assert.rejects(fetchPostLikers('1', { mGet: m, weiboGet: async () => { throw err; }, throttleFactory: fastThrottle }), (e) => e === err);
});

test('审查 M2：跨通道进度不回退', async () => {
  const seen = [];
  const m = async (path) => { const p = +path.match(/page=(\d+)/)[1]; if (p >= 3) throw new core.RateLimitedError(); return mPages(291, 197)(path); };
  await fetchPostLikers('1', { mGet: m, weiboGet: webPages(291, 197), throttleFactory: fastThrottle, onProgress: (n) => seen.push(n) });
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i] >= seen[i - 1], `进度回退：${seen.join(',')}`);
  assert.strictEqual(seen[seen.length - 1], 197);
});

test('审查 M4：resolveNumericMid 的 m 回落——缺 user（无法校验作者）或缺 data → 抛 weibo.com 原错误，不 fail-open', async () => {
  const webErr = new core.RateLimitedError();
  for (const resp of [{ ok: 1, data: { mid: '4900000000000003' } }, { ok: 1 }, { ok: 1, data: { mid: '4900000000000003', user: {} } }]) {
    await assert.rejects(resolveNumericMid('8100000006', 'x', { weiboGet: async () => { throw webErr; }, mGet: async () => resp }), (e) => e === webErr, JSON.stringify(resp));
  }
});

test('审查 M7：background selfId 缺失时一律拒绝', async () => {
  let called = false;
  const r = await bg.handleMessage({ type: 'wb-mget', path: '/statuses/show?id=x' }, {}, { fetch: async () => { called = true; return { status: 200, text: async () => '{}' }; }, selfId: undefined });
  assert.ok(r.error);
  assert.strictEqual(called, false);
});

// ── background.js 接入后台拉黑队列（计划 Task 3）：只接受本扩展、来自标签页的 wb-queue 消息 ──
function fakeQueue(reply) {
  const calls = [];
  return { calls, handle: async (msg, tabId) => { calls.push([msg, tabId]); return reply; }, tabRemoved: () => {} };
}

test('background.handleMessage：wb-queue 转给 deps.queue.handle(msg, sender.tab.id) 并原样回传结果', async () => {
  const q = fakeQueue({ ok: true, state: { status: 'running' } });
  const msg = { type: 'wb-queue', op: 'claim', myUid: '9' };
  const r = await bg.handleMessage(msg, { id: 'abc', url: 'https://weibo.com/u/1', tab: { id: 7 } }, { selfId: 'abc', queue: q, fetch: async () => { throw new Error('不应 fetch'); } });
  assert.deepStrictEqual(r, { ok: true, state: { status: 'running' } });
  assert.strictEqual(q.calls.length, 1);
  assert.strictEqual(q.calls[0][0], msg);
  assert.strictEqual(q.calls[0][1], 7);
});

test('background.handleMessage：wb-queue 外来 sender / selfId 缺失一律拒绝，不调用队列', async () => {
  const q = fakeQueue({ state: {} });
  const msg = { type: 'wb-queue', op: 'pause', myUid: '9' };
  const W = 'https://weibo.com/u/1';
  for (const [sender, selfId] of [[{ id: 'other', url: W, tab: { id: 1 } }, 'abc'], [{ url: W, tab: { id: 1 } }, 'abc'], [{ id: 'abc', url: W, tab: { id: 1 } }, undefined], [undefined, 'abc']]) {
    const r = await bg.handleMessage(msg, sender, { selfId, queue: q });
    assert.ok(r && r.error, JSON.stringify([sender, selfId]));
  }
  assert.strictEqual(q.calls.length, 0);
});

test('background.handleMessage：wb-queue 无 sender.tab（如弹出页、后台自身）拒绝，不调用队列', async () => {
  const q = fakeQueue({ state: {} });
  const W = 'https://weibo.com/u/1';
  for (const sender of [{ id: 'abc', url: W }, { id: 'abc', url: W, tab: {} }, { id: 'abc', url: W, tab: null }]) {
    const r = await bg.handleMessage({ type: 'wb-queue', op: 'get', myUid: '9' }, sender, { selfId: 'abc', queue: q });
    assert.ok(r && r.error, JSON.stringify(sender));
  }
  assert.strictEqual(q.calls.length, 0);
});

test('background.handleMessage：队列服务抛错 → 回 {error}，不让 sendResponse 悬空', async () => {
  const q = { handle: async () => { throw new Error('存储坏了'); } };
  const r = await bg.handleMessage({ type: 'wb-queue', op: 'get', myUid: '9' }, { id: 'abc', url: 'https://weibo.com/u/1', tab: { id: 1 } }, { selfId: 'abc', queue: q });
  assert.match(r.error, /存储坏了/);
});

// 在模拟的 service worker 全局里（无 window、无 module，有 self/importScripts）加载 background.js：
// 验证 core.js / queue.js 的 shim 能挂到 self.WB，监听器、存储、tabs.onRemoved 都接上了。
function loadServiceWorker(opts = {}) {
  const vm = require('node:vm');
  const fs = require('node:fs');
  const path = require('node:path');
  const rootDir = path.join(__dirname, '..');
  const mem = {};
  const listeners = { message: [], removed: [] };
  const sandbox = {
    console, setTimeout: opts.setTimeout || setTimeout, clearTimeout, Promise, URL,
    fetch: async () => { throw new Error('不应 fetch'); },
    chrome: {
      runtime: { id: 'ext-self', onMessage: { addListener: (f) => listeners.message.push(f) } },
      tabs: { onRemoved: { addListener: (f) => listeners.removed.push(f) } },
      storage: { local: {
        get: async (k) => (k in mem ? { [k]: JSON.parse(JSON.stringify(mem[k])) } : {}),
        set: async (o) => { for (const [k, v] of Object.entries(o)) mem[k] = JSON.parse(JSON.stringify(v)); },
      } },
    },
  };
  sandbox.self = sandbox;
  const ctx = vm.createContext(sandbox);
  const imported = [];
  sandbox.importScripts = (...files) => {
    for (const f of files) {
      imported.push(f);
      vm.runInContext(fs.readFileSync(path.join(rootDir, f), 'utf8'), ctx, { filename: f });
    }
  };
  vm.runInContext(fs.readFileSync(path.join(rootDir, 'background.js'), 'utf8'), ctx, { filename: 'background.js' });
  // 模拟 chrome.runtime.onMessage 的派发：返回 true 表示异步回复
  const send = (msg, sender) => new Promise((resolve) => {
    let async = false;
    for (const f of listeners.message) if (f(msg, sender, resolve) === true) async = true;
    if (!async) resolve('(无监听器认领)');
  });
  return { sandbox, mem, listeners, imported, send };
}

test('service worker：importScripts 加载 core.js、queue.js，队列消息走通并落盘到 wb_queue_${myUid}', async () => {
  const sw = loadServiceWorker();
  assert.deepStrictEqual(sw.imported, ['core.js', 'queue.js', 'tasklog.js', 'sweeplog.js']);
  assert.strictEqual(typeof sw.sandbox.WB.normalizeUid, 'function');
  assert.strictEqual(typeof sw.sandbox.WB.createQueueService, 'function');
  assert.strictEqual(sw.listeners.message.length, 1);
  const tab = (id) => ({ id: 'ext-self', url: 'https://weibo.com/u/1', tab: { id } });
  const r = await sw.send({ type: 'wb-queue', op: 'enqueue', myUid: '9', entries: [{ uid: '1' }, { uid: '2' }], source: 's' }, tab(5));
  assert.strictEqual(r.added, 2);
  assert.deepStrictEqual(sw.mem.wb_queue_9.items.map((i) => i.uid), ['1', '2']);
  assert.strictEqual((await sw.send({ type: 'wb-queue', op: 'claim', myUid: '9' }, tab(5))).ok, true);
  assert.deepStrictEqual((await sw.send({ type: 'wb-queue', op: 'next', myUid: '9' }, tab(5))).item.uid, '1');
  // 外来扩展、无标签页的消息被拒
  assert.ok((await sw.send({ type: 'wb-queue', op: 'get', myUid: '9' }, { id: 'evil', url: 'https://weibo.com/u/1', tab: { id: 5 } })).error);
  assert.ok((await sw.send({ type: 'wb-queue', op: 'get', myUid: '9' }, { id: 'ext-self', url: 'https://weibo.com/u/1' })).error);
  // 无关消息不认领
  assert.strictEqual(await sw.send({ type: 'other' }, tab(5)), '(无监听器认领)');
});

test('service worker：持有执行权的标签页关闭（tabs.onRemoved）立即释放，别的标签页可接手', async () => {
  const sw = loadServiceWorker();
  const tab = (id) => ({ id: 'ext-self', url: 'https://weibo.com/u/1', tab: { id } });
  await sw.send({ type: 'wb-queue', op: 'enqueue', myUid: '9', entries: [{ uid: '1' }], source: 's' }, tab(5));
  assert.strictEqual((await sw.send({ type: 'wb-queue', op: 'claim', myUid: '9' }, tab(5))).ok, true);
  assert.strictEqual((await sw.send({ type: 'wb-queue', op: 'claim', myUid: '9' }, tab(6))).ok, false);
  assert.strictEqual(sw.listeners.removed.length, 1);
  sw.listeners.removed[0](5, { windowId: 1, isWindowClosing: false });
  assert.strictEqual((await sw.send({ type: 'wb-queue', op: 'claim', myUid: '9' }, tab(6))).ok, true);
});

test('service worker：sleep 由后台 setTimeout 计时（计时器触发前不回复）', async () => {
  const timers = [];
  const fakeSetTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
  const sw = loadServiceWorker({ setTimeout: fakeSetTimeout });
  const tab = (id) => ({ id: 'ext-self', url: 'https://weibo.com/u/1', tab: { id } });
  await sw.send({ type: 'wb-queue', op: 'enqueue', myUid: '9', entries: [{ uid: '1' }], source: 's' }, tab(5));
  assert.strictEqual((await sw.send({ type: 'wb-queue', op: 'claim', myUid: '9' }, tab(5))).ok, true);
  let reply = null;
  const p = sw.send({ type: 'wb-queue', op: 'sleep', myUid: '9', ms: 1000 }, tab(5)).then((r) => { reply = r; return r; });
  for (let i = 0; i < 20 && !timers.length; i++) await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(timers.map((t) => t.ms), [1000]);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  assert.strictEqual(reply, null, '计时器触发前不应回复');
  timers[0].fn();
  assert.strictEqual((await p).keepGoing, true);
});

test('service worker：sleep 进行中关闭持有标签页 → 醒来不重新授予，别的标签页立即接手', async () => {
  const timers = [];
  const sw = loadServiceWorker({ setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; } });
  const tab = (id) => ({ id: 'ext-self', url: 'https://weibo.com/u/1', tab: { id } });
  await sw.send({ type: 'wb-queue', op: 'enqueue', myUid: '9', entries: [{ uid: '1' }], source: 's' }, tab(5));
  assert.strictEqual((await sw.send({ type: 'wb-queue', op: 'claim', myUid: '9' }, tab(5))).ok, true);
  const p = sw.send({ type: 'wb-queue', op: 'sleep', myUid: '9', ms: 1000 }, tab(5));
  for (let i = 0; i < 20 && !timers.length; i++) await new Promise((r) => setImmediate(r));
  sw.listeners.removed[0](5, { windowId: 1, isWindowClosing: false });
  timers[0].fn();
  assert.strictEqual((await p).keepGoing, false);
  assert.strictEqual((await sw.send({ type: 'wb-queue', op: 'claim', myUid: '9' }, tab(6))).ok, true);
});
