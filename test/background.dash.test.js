'use strict';
// 看板计划 Task 2：background.js 的看板消息通道（wb-dash / wb-open-dashboard）、
// wb-queue 来源校验（必须是微博页面）、wb_last_uid 记录，以及 service worker 里任务记录的接线。
const test = require('node:test');
const assert = require('node:assert');
const bg = require('../background.js');

const SELF = 'ext-self';
const DASH_URL = `chrome-extension://${SELF}/dashboard.html`;
const dashSender = (extra = {}) => ({ id: SELF, url: DASH_URL, tab: { id: 42 }, ...extra });
const weiboSender = (url = 'https://weibo.com/u/123', tabId = 5) => ({ id: SELF, url, tab: { id: tabId } });

function fakeQueue(reply = { state: { status: 'running', items: [], failed: [] } }) {
  const calls = [];
  return {
    calls,
    handle: async (msg, tabId) => { calls.push([msg, tabId]); return typeof reply === 'function' ? reply(msg, tabId) : reply; },
    tabRemoved: () => {},
  };
}
// resume：resumeCandidates 的回复（对象或 (...args) => 回复）；调用记在 resumeCalls
function fakeTasklog(result = { removed: true }, resume = { error: '未配置' }) {
  const calls = [];
  const resumeCalls = [];
  return {
    calls, resumeCalls,
    removeTask: async (...a) => { calls.push(a); return result; },
    resumeCandidates: async (...a) => { resumeCalls.push(a); return typeof resume === 'function' ? resume(...a) : resume; },
    onQueueCommit: () => {},
  };
}
function fakeStore() {
  const sets = [];
  return { sets, get: async () => ({}), set: async (o) => { sets.push(o); } };
}
function makeDeps(over = {}) {
  return {
    selfId: SELF,
    dashboardUrl: DASH_URL,
    queue: fakeQueue(),
    tasklog: fakeTasklog(),
    store: fakeStore(),
    openDashboard: async () => {},
    fetch: async () => { throw new Error('不应 fetch'); },
    ...over,
  };
}

// ── isWeiboSender / isDashboardSender ──────────────────────

test('isWeiboSender：https 的 weibo.com 与 *.weibo.com 通过；http、仿冒域名、扩展页面拒绝', () => {
  for (const url of ['https://weibo.com/', 'https://www.weibo.com/u/1', 'https://s.weibo.com/x?q=1', 'https://weibo.com']) {
    assert.strictEqual(bg.isWeiboSender({ url }), true, url);
  }
  for (const url of ['http://weibo.com/', 'https://weibo.com.evil.cn/', 'https://evilweibo.com/', 'https://m.weibo.cn/',
    'https://weibo.com@evil.cn/', DASH_URL, 'not a url', '']) {
    assert.strictEqual(bg.isWeiboSender({ url }), false, url);
  }
  assert.strictEqual(bg.isWeiboSender({}), false);
  assert.strictEqual(bg.isWeiboSender(undefined), false);
  assert.strictEqual(bg.isWeiboSender({ url: 42 }), false);
});

test('isDashboardSender：本扩展的 dashboard.html（可带查询串/锚点）通过，其余拒绝', () => {
  const deps = makeDeps();
  assert.strictEqual(bg.isDashboardSender(dashSender(), deps), true);
  assert.strictEqual(bg.isDashboardSender(dashSender({ url: DASH_URL + '?uid=9' }), deps), true);
  assert.strictEqual(bg.isDashboardSender(dashSender({ url: DASH_URL + '#t' }), deps), true);
  assert.strictEqual(bg.isDashboardSender(dashSender({ tab: undefined }), deps), true);
  const bad = [
    dashSender({ id: 'other' }),
    dashSender({ url: `chrome-extension://${SELF}/popup.html` }),
    dashSender({ url: `chrome-extension://${SELF}/dashboard.html.evil` }),
    dashSender({ url: 'https://weibo.com/' }),
    dashSender({ url: undefined }),
    { url: DASH_URL },
    undefined,
  ];
  for (const s of bad) assert.strictEqual(bg.isDashboardSender(s, deps), false, JSON.stringify(s));
  assert.strictEqual(bg.isDashboardSender(dashSender(), makeDeps({ dashboardUrl: undefined })), false);
  assert.strictEqual(bg.isDashboardSender(dashSender(), makeDeps({ dashboardUrl: '' })), false);
  assert.strictEqual(bg.isDashboardSender(dashSender(), makeDeps({ selfId: undefined })), false);
});

// ── wb-dash ─────────────────────────────────────────────

test('看板不能 claim/next/report/sleep/clear/enqueue', async () => {
  for (const op of ['claim', 'next', 'report', 'sleep', 'clear', 'enqueue', 'autoPause', 'get', 'sleepCheck', undefined, 'removeTaskX']) {
    const deps = makeDeps();
    const r = await bg.handleMessage({ type: 'wb-dash', op, myUid: '9', uid: '1', result: 'ok', entries: [{ uid: '1' }] }, dashSender(), deps);
    assert.ok(r && typeof r.error === 'string' && r.error, `op=${op}`);
    assert.strictEqual(deps.queue.calls.length, 0, `op=${op}`);
    assert.strictEqual(deps.tasklog.calls.length, 0, `op=${op}`);
  }
});

test('wb-dash pause/resume/requeueFailed 以 tabId -1 转给队列服务', async () => {
  for (const op of ['pause', 'resume', 'requeueFailed']) {
    const deps = makeDeps({ queue: fakeQueue({ state: { status: 'paused' } }) });
    // 消息里夹带的其他字段（如 tabId、entries）不得被转给队列
    const r = await bg.handleMessage({ type: 'wb-dash', op, myUid: '9', entries: [{ uid: '1' }], code: 'x' }, dashSender(), deps);
    assert.deepStrictEqual(r, { state: { status: 'paused' } });
    assert.strictEqual(deps.queue.calls.length, 1);
    assert.deepStrictEqual(deps.queue.calls[0][0], { op, myUid: '9' });
    assert.strictEqual(deps.queue.calls[0][1], -1);
  }
  assert.strictEqual(bg.DASHBOARD_TAB_ID, -1);
});

test('wb-dash 只接受 dashboard.html 发来的消息', async () => {
  const senders = [
    { id: SELF, url: `chrome-extension://${SELF}/popup.html` },
    weiboSender(),
    weiboSender('https://www.weibo.com/u/1'),
    { id: 'other', url: DASH_URL, tab: { id: 1 } },
    { url: DASH_URL },
    undefined,
  ];
  for (const s of senders) {
    const deps = makeDeps();
    for (const op of ['pause', 'resume', 'requeueFailed', 'removeTask']) {
      const r = await bg.handleMessage({ type: 'wb-dash', op, myUid: '9', taskId: 'follows:1' }, s, deps);
      assert.ok(r && r.error, `${JSON.stringify(s)} ${op}`);
    }
    assert.strictEqual(deps.queue.calls.length, 0);
    assert.strictEqual(deps.tasklog.calls.length, 0);
  }
});

test('wb-dash 队列服务抛错 → 回 {error}，不悬空', async () => {
  const deps = makeDeps({ queue: { handle: async () => { throw new Error('存储坏了'); } } });
  const r = await bg.handleMessage({ type: 'wb-dash', op: 'pause', myUid: '9' }, dashSender(), deps);
  assert.match(r.error, /存储坏了/);
  const r2 = await bg.handleMessage({ type: 'wb-dash', op: 'pause', myUid: '9' }, dashSender(), makeDeps({ queue: null }));
  assert.ok(r2.error);
});

test('removeTask 经 queue get 取状态再交给 tasklog', async () => {
  const state = { status: 'idle', items: [{ uid: '3' }], failed: [{ uid: '4' }] };
  const deps = makeDeps({ queue: fakeQueue({ state }), tasklog: fakeTasklog({ removed: false, reason: '还有人' }) });
  const r = await bg.handleMessage({ type: 'wb-dash', op: 'removeTask', myUid: '9', taskId: 'follows:7' }, dashSender(), deps);
  assert.deepStrictEqual(r, { removed: false, reason: '还有人' });
  assert.deepStrictEqual(deps.queue.calls, [[{ op: 'get', myUid: '9' }, -1]]);
  assert.strictEqual(deps.tasklog.calls.length, 1);
  assert.deepStrictEqual(deps.tasklog.calls[0], ['9', 'follows:7', state]);   // 完整队列状态（items 与 failed）

  const ok = makeDeps({ tasklog: fakeTasklog({ removed: true }) });
  const r2 = await bg.handleMessage({ type: 'wb-dash', op: 'removeTask', myUid: '9', taskId: 'likers:Qrs1' }, dashSender(), ok);
  assert.deepStrictEqual(r2, { removed: true });
});

test('removeTask：taskId 为空、队列读取失败、tasklog 不可用或抛错时不移除且给出原因', async () => {
  // taskId 为空：不读队列、不调 tasklog
  for (const taskId of [undefined, '', 42]) {
    const deps = makeDeps();
    const r = await bg.handleMessage({ type: 'wb-dash', op: 'removeTask', myUid: '9', taskId }, dashSender(), deps);
    assert.strictEqual(r.removed, false);
    assert.ok(r.reason);
    assert.strictEqual(deps.queue.calls.length, 0);
    assert.strictEqual(deps.tasklog.calls.length, 0);
  }
  // 队列回 error：不调 tasklog
  const errQ = makeDeps({ queue: fakeQueue({ error: 'myUid 为空，拒绝操作队列' }) });
  const r1 = await bg.handleMessage({ type: 'wb-dash', op: 'removeTask', myUid: '', taskId: 'follows:7' }, dashSender(), errQ);
  assert.strictEqual(r1.removed, false);
  assert.match(r1.reason, /myUid 为空/);
  assert.strictEqual(errQ.tasklog.calls.length, 0);
  // tasklog 缺失
  const noLog = makeDeps({ tasklog: null });
  const r2 = await bg.handleMessage({ type: 'wb-dash', op: 'removeTask', myUid: '9', taskId: 'follows:7' }, dashSender(), noLog);
  assert.strictEqual(r2.removed, false);
  assert.ok(r2.reason);
  // tasklog 抛错
  const boom = makeDeps({ tasklog: { removeTask: async () => { throw new Error('坏了'); } } });
  const r3 = await bg.handleMessage({ type: 'wb-dash', op: 'removeTask', myUid: '9', taskId: 'follows:7' }, dashSender(), boom);
  assert.strictEqual(r3.removed, false);
  assert.match(r3.reason, /坏了/);
});

// ── wb-queue 来源校验 ─────────────────────────────────────

test('wb-queue 拒绝非微博页面的发送者（看板在标签页里也不行）', async () => {
  const deps = makeDeps();
  const senders = [
    { id: SELF, url: DASH_URL, tab: { id: 5 } },
    { id: SELF, url: `chrome-extension://${SELF}/popup.html`, tab: { id: 5 } },
    { id: SELF, tab: { id: 5 } },                                         // 无 url
  ];
  for (const s of senders) {
    for (const op of ['get', 'claim', 'next', 'report', 'pause', 'enqueue']) {
      const r = await bg.handleMessage({ type: 'wb-queue', op, myUid: '9' }, s, deps);
      assert.ok(r && r.error, `${JSON.stringify(s)} ${op}`);
    }
  }
  const r = await bg.handleMessage({ type: 'wb-queue', op: 'claim', myUid: '9' }, senders[0], deps);
  assert.strictEqual(r.error, '队列消息必须来自微博页面');
  assert.strictEqual(deps.queue.calls.length, 0);
  assert.strictEqual(deps.store.sets.length, 0);                        // 被拒的消息也不记 wb_last_uid
});

test('wb-queue 接受 https://weibo.com/ 与 https://www.weibo.com/；拒绝 http:// 与 weibo.com.evil.cn', async () => {
  const deps = makeDeps({ queue: fakeQueue({ ok: true }) });
  for (const url of ['https://weibo.com/', 'https://www.weibo.com/u/1']) {
    const r = await bg.handleMessage({ type: 'wb-queue', op: 'claim', myUid: '9' }, weiboSender(url, 7), deps);
    assert.deepStrictEqual(r, { ok: true }, url);
  }
  assert.strictEqual(deps.queue.calls.length, 2);
  assert.strictEqual(deps.queue.calls[0][1], 7);
  for (const url of ['http://weibo.com/', 'https://weibo.com.evil.cn/', 'http://www.weibo.com/u/1']) {
    const r = await bg.handleMessage({ type: 'wb-queue', op: 'claim', myUid: '9' }, weiboSender(url, 7), deps);
    assert.ok(r && r.error, url);
  }
  assert.strictEqual(deps.queue.calls.length, 2);
});

test('wb-queue 记下 wb_last_uid（同一 uid 不重复写）', async () => {
  const deps = makeDeps();
  const send = (myUid) => bg.handleMessage({ type: 'wb-queue', op: 'get', myUid }, weiboSender(), deps);
  await send('9');
  await send(' 9 ');                                                   // normalizeUid 后相同
  await send(9);
  assert.deepStrictEqual(deps.store.sets, [{ wb_last_uid: '9' }]);
  await send('10');
  await send('10');
  assert.deepStrictEqual(deps.store.sets, [{ wb_last_uid: '9' }, { wb_last_uid: '10' }]);
  await send('9');
  assert.deepStrictEqual(deps.store.sets.map((o) => o.wb_last_uid), ['9', '10', '9']);
  // 空 myUid 不写
  await send('');
  await send(undefined);
  assert.strictEqual(deps.store.sets.length, 3);
  // 另一份 deps（另一个后台实例）各记各的
  const other = makeDeps();
  await bg.handleMessage({ type: 'wb-queue', op: 'get', myUid: '9' }, weiboSender(), other);
  assert.deepStrictEqual(other.store.sets, [{ wb_last_uid: '9' }]);
});

test('wb-queue：wb_last_uid 写失败只告警，不影响队列回复；下次同一 uid 会重试', async () => {
  const warned = [];
  const origWarn = console.warn;
  console.warn = (...a) => { warned.push(a); };
  try {
    let fail = true;
    const sets = [];
    const store = { get: async () => ({}), set: async (o) => { sets.push(o); if (fail) throw new Error('quota'); } };
    const deps = makeDeps({ store, queue: fakeQueue({ state: { status: 'idle' } }) });
    const r = await bg.handleMessage({ type: 'wb-queue', op: 'get', myUid: '9' }, weiboSender(), deps);
    assert.deepStrictEqual(r, { state: { status: 'idle' } });
    await new Promise((res) => setImmediate(res));
    assert.strictEqual(warned.length, 1);
    fail = false;
    await bg.handleMessage({ type: 'wb-queue', op: 'get', myUid: '9' }, weiboSender(), deps);
    await new Promise((res) => setImmediate(res));
    assert.strictEqual(sets.length, 2);
    // store 缺失时不写也不报错
    const r2 = await bg.handleMessage({ type: 'wb-queue', op: 'get', myUid: '9' }, weiboSender(), makeDeps({ store: undefined }));
    assert.ok(r2.state);
  } finally {
    console.warn = origWarn;
  }
});

// ── wb-open-dashboard ────────────────────────────────────

test('wb-open-dashboard 只接受本扩展的微博页面', async () => {
  let opened = 0;
  const deps = makeDeps({ openDashboard: async () => { opened++; } });
  assert.deepStrictEqual(await bg.handleMessage({ type: 'wb-open-dashboard' }, weiboSender(), deps), { ok: true });
  assert.deepStrictEqual(await bg.handleMessage({ type: 'wb-open-dashboard' }, weiboSender('https://www.weibo.com/u/1'), deps), { ok: true });
  assert.strictEqual(opened, 2);
  const bad = [
    { id: 'other', url: 'https://weibo.com/', tab: { id: 1 } },
    { id: SELF, url: 'https://evil.cn/', tab: { id: 1 } },
    { id: SELF, url: 'http://weibo.com/', tab: { id: 1 } },
    dashSender(),
    { id: SELF, url: `chrome-extension://${SELF}/popup.html` },
    undefined,
  ];
  for (const s of bad) {
    const r = await bg.handleMessage({ type: 'wb-open-dashboard' }, s, deps);
    assert.ok(r && r.error, JSON.stringify(s));
  }
  assert.strictEqual(opened, 2);
  assert.strictEqual(deps.queue.calls.length, 0);
});

test('wb-open-dashboard：openDashboard 缺失或抛错 → {error}', async () => {
  const r1 = await bg.handleMessage({ type: 'wb-open-dashboard' }, weiboSender(), makeDeps({ openDashboard: undefined }));
  assert.ok(r1.error);
  const r2 = await bg.handleMessage({ type: 'wb-open-dashboard' }, weiboSender(),
    makeDeps({ openDashboard: async () => { throw new Error('tabs 坏了'); } }));
  assert.match(r2.error, /tabs 坏了/);
});

// ── service worker 接线：importScripts、onCommit → 任务记录、看板通道、打开看板 ───────

function loadServiceWorker() {
  const vm = require('node:vm');
  const fs = require('node:fs');
  const path = require('node:path');
  const rootDir = path.join(__dirname, '..');
  const mem = {};
  const removed = [];
  const created = [];
  const listeners = { message: [], removed: [] };
  const read = (k) => {
    const keys = Array.isArray(k) ? k : [k];
    const o = {};
    for (const key of keys) if (key in mem) o[key] = JSON.parse(JSON.stringify(mem[key]));
    return o;
  };
  const sandbox = {
    console, setTimeout, clearTimeout, Promise, URL,
    fetch: async () => { throw new Error('不应 fetch'); },
    chrome: {
      runtime: {
        id: SELF,
        getURL: (p) => `chrome-extension://${SELF}/${p}`,
        onMessage: { addListener: (f) => listeners.message.push(f) },
      },
      tabs: {
        onRemoved: { addListener: (f) => listeners.removed.push(f) },
        create: async (o) => { created.push(JSON.parse(JSON.stringify(o))); return { id: 99 }; },
      },
      storage: { local: {
        get: async (k) => read(k),
        set: async (o) => { for (const [k, v] of Object.entries(o)) mem[k] = JSON.parse(JSON.stringify(v)); },
        remove: async (k) => { removed.push(k); for (const key of (Array.isArray(k) ? k : [k])) delete mem[key]; },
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
  // 回复转成本 realm 的普通对象（vm 沙箱里的对象原型不同，deepStrictEqual 会判不等）
  const plain = (v) => (v && typeof v === 'object' ? JSON.parse(JSON.stringify(v)) : v);
  const send = (msg, sender) => new Promise((resolve) => {
    let async = false;
    const done = (r) => resolve(plain(r));
    for (const f of listeners.message) if (f(msg, sender, done) === true) async = true;
    if (!async) resolve('(无监听器认领)');
  });
  // 等任务记录的后台链跑完：轮询若干轮宏任务
  const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };
  return { sandbox, mem, removed, created, listeners, imported, send, settle };
}

test('service worker：importScripts 顺序 core.js, queue.js, tasklog.js, sweeplog.js；入队与上报写入任务记录', async () => {
  const sw = loadServiceWorker();
  assert.deepStrictEqual(sw.imported, ['core.js', 'queue.js', 'tasklog.js', 'sweeplog.js']);
  assert.strictEqual(typeof sw.sandbox.WB.createTaskLog, 'function');
  const tab = weiboSender('https://weibo.com/u/7', 5);
  const task = { kind: 'follows', targetUid: '7', targetName: 'T', title: '@T 的关注', fetchedCount: 2 };
  const r = await sw.send({ type: 'wb-queue', op: 'enqueue', myUid: '9', entries: [{ uid: '1', label: 'a' }, { uid: '2', label: 'b' }], source: 's', task }, tab);
  assert.strictEqual(r.added, 2);
  await sw.settle();
  assert.strictEqual(sw.mem.wb_last_uid, '9');
  assert.deepStrictEqual(sw.mem.wb_tasks_9.tasks.map((t) => t.id), ['follows:7']);
  assert.deepStrictEqual({ ...sw.mem.wb_tasks_9.owner }, { 1: 'follows:7', 2: 'follows:7' });
  assert.strictEqual(sw.mem['wb_task_9_follows:7'].people['1'].status, 'queued');

  assert.strictEqual((await sw.send({ type: 'wb-queue', op: 'claim', myUid: '9' }, tab)).ok, true);
  assert.strictEqual((await sw.send({ type: 'wb-queue', op: 'next', myUid: '9' }, tab)).item.uid, '1');
  await sw.send({ type: 'wb-queue', op: 'report', myUid: '9', uid: '1', result: 'ok' }, tab);
  await sw.settle();
  assert.strictEqual(sw.mem['wb_task_9_follows:7'].people['1'].status, 'done');
  assert.deepStrictEqual({ ...sw.mem.wb_tasks_9.owner }, { 2: 'follows:7' });
});

test('service worker：看板经 wb-dash 暂停/继续；有人待拉时不能移除，拉完后移除并删人员键', async () => {
  const sw = loadServiceWorker();
  const tab = weiboSender('https://weibo.com/u/7', 5);
  const dash = dashSender();
  const task = { kind: 'follows', targetUid: '7', title: '@T 的关注' };
  await sw.send({ type: 'wb-queue', op: 'enqueue', myUid: '9', entries: [{ uid: '1' }], source: 's', task }, tab);
  await sw.settle();

  // 看板不能直接以标签页身份发 wb-queue
  assert.strictEqual((await sw.send({ type: 'wb-queue', op: 'claim', myUid: '9' }, dash)).error, '队列消息必须来自微博页面');
  assert.ok((await sw.send({ type: 'wb-dash', op: 'claim', myUid: '9' }, dash)).error);

  const p = await sw.send({ type: 'wb-dash', op: 'pause', myUid: '9' }, dash);
  assert.strictEqual(p.state.status, 'paused');
  assert.strictEqual(sw.mem.wb_queue_9.status, 'paused');
  const rm1 = await sw.send({ type: 'wb-dash', op: 'removeTask', myUid: '9', taskId: 'follows:7' }, dash);
  assert.strictEqual(rm1.removed, false);
  assert.ok(rm1.reason);
  const g = await sw.send({ type: 'wb-dash', op: 'resume', myUid: '9' }, dash);
  assert.strictEqual(g.state.status, 'running');

  assert.strictEqual((await sw.send({ type: 'wb-queue', op: 'claim', myUid: '9' }, tab)).ok, true);
  await sw.send({ type: 'wb-queue', op: 'next', myUid: '9' }, tab);
  await sw.send({ type: 'wb-queue', op: 'report', myUid: '9', uid: '1', result: 'ok' }, tab);
  await sw.settle();
  const rm2 = await sw.send({ type: 'wb-dash', op: 'removeTask', myUid: '9', taskId: 'follows:7' }, dash);
  assert.deepStrictEqual(rm2, { removed: true });
  assert.strictEqual(sw.mem.wb_tasks_9.tasks.length, 0);
  assert.ok(!('wb_task_9_follows:7' in sw.mem));
  assert.deepStrictEqual(sw.removed, ['wb_task_9_follows:7']);
});

test('service worker：微博标签页持有执行权时看板暂停 → 吊销；继续后原标签页须重新 claim', async () => {
  const sw = loadServiceWorker();
  const tab = weiboSender('https://weibo.com/u/7', 5);
  const dash = dashSender();
  await sw.send({ type: 'wb-queue', op: 'enqueue', myUid: '9', entries: [{ uid: '1' }, { uid: '2' }], source: 's' }, tab);
  assert.strictEqual((await sw.send({ type: 'wb-queue', op: 'claim', myUid: '9' }, tab)).ok, true);
  assert.strictEqual((await sw.send({ type: 'wb-queue', op: 'next', myUid: '9' }, tab)).item.uid, '1');

  const p = await sw.send({ type: 'wb-dash', op: 'pause', myUid: '9' }, dash);
  assert.strictEqual(p.state.status, 'paused');
  assert.deepStrictEqual(await sw.send({ type: 'wb-queue', op: 'next', myUid: '9' }, tab), { stop: 'not-running' });

  const g = await sw.send({ type: 'wb-dash', op: 'resume', myUid: '9' }, dash);
  assert.strictEqual(g.state.status, 'running');
  // 执行权已被吊销，且看板（-1）不会因 resume 拿到执行权：原标签页 next 被锁、sleep 不再继续
  assert.deepStrictEqual(await sw.send({ type: 'wb-queue', op: 'next', myUid: '9' }, tab), { stop: 'lock' });
  assert.deepStrictEqual(await sw.send({ type: 'wb-queue', op: 'sleep', myUid: '9', ms: 0 }, tab), { keepGoing: false });
  // 经正常 claim 恢复
  assert.strictEqual((await sw.send({ type: 'wb-queue', op: 'claim', myUid: '9' }, tab)).ok, true);
  const n = await sw.send({ type: 'wb-queue', op: 'next', myUid: '9' }, tab);
  assert.ok(n.item, JSON.stringify(n));
  assert.strictEqual(n.stop, undefined);
});

test('service worker：wb-open-dashboard 用 runtime.getURL 打开 dashboard.html', async () => {
  const sw = loadServiceWorker();
  const r = await sw.send({ type: 'wb-open-dashboard' }, weiboSender());
  assert.deepStrictEqual(r, { ok: true });
  assert.deepStrictEqual(sw.created, [{ url: DASH_URL }]);
  assert.ok((await sw.send({ type: 'wb-open-dashboard' }, dashSender())).error);
  assert.strictEqual(sw.created.length, 1);
});

// ── wb-dash resumeTask（spec 2026-12-19-dashboard-v2-and-resume §5.4）─────────────
// 看板只给 taskId；名单由后台从任务记录取。消息里夹带的名单一律不读。

const resumeMsg = (extra = {}) => ({ type: 'wb-dash', op: 'resumeTask', myUid: '9', taskId: 'follows:7', ...extra });
const META_7 = { id: 'follows:7', kind: 'follows', title: '@T 的关注', targetUid: '7', targetName: 'T', postId: null };

test('resumeTask：先 get 再 enqueue，入队的只有任务记录里的人；消息里夹带的 entries / uids / source / task 一律不读', async () => {
  const getState = { status: 'paused', items: [{ uid: '9' }], failed: [] };
  const queue = fakeQueue((m) => (m.op === 'get'
    ? { state: getState }
    : { state: { status: 'paused', items: [] }, added: 2, dupes: 0 }));
  const meta = { id: 'follows:77', kind: 'follows', title: '@X 的关注', targetUid: '77', targetName: 'X', postId: null };
  const resumeArgs = [];
  const tasklog = { ...fakeTasklog(), resumeCandidates: async (...a) => { resumeArgs.push(a); return { meta, entries: [{ uid: '1', label: 'a' }, { uid: '2', label: 'b' }] }; } };
  const r = await bg.handleMessage({ type: 'wb-dash', op: 'resumeTask', myUid: ' 100 ', taskId: 'follows:77',
    entries: [{ uid: '666' }], uids: ['666'], source: 'evil', task: { kind: 'follows', targetUid: '666' } }, dashSender(), makeDeps({ queue, tasklog }));
  assert.deepStrictEqual(r, { added: 2, dupes: 0, status: 'paused' });
  assert.deepStrictEqual(queue.calls.map(([m]) => m.op), ['get', 'enqueue']);
  assert.deepStrictEqual(queue.calls[0], [{ op: 'get', myUid: '100' }, bg.DASHBOARD_TAB_ID]);
  // 交给任务记录的是 normalize 后的账号、看板给的 taskId 与 get 到的完整队列状态
  assert.deepStrictEqual(resumeArgs, [['100', 'follows:77', getState]]);
  const [enq, tabId] = queue.calls[1];
  assert.strictEqual(tabId, bg.DASHBOARD_TAB_ID);
  assert.deepStrictEqual(enq, { op: 'enqueue', myUid: '100', entries: [{ uid: '1', label: 'a' }, { uid: '2', label: 'b' }],
    source: '@X 的关注', task: { kind: 'follows', targetUid: '77', targetName: 'X', postId: null, title: '@X 的关注' } });
});

test('resumeTask：kind 为 source 的任务入队时不带 task，source 取 taskId 去掉前缀', async () => {
  const queue = fakeQueue((m) => (m.op === 'get'
    ? { state: { status: 'idle', items: [], failed: [] } }
    : { state: { status: 'idle', items: [{ uid: '1' }] }, added: 1, dupes: 0 }));
  const meta = { id: 'source:手动名单', kind: 'source', title: '手动名单' };
  const tasklog = fakeTasklog(undefined, { meta, entries: [{ uid: '1', label: 'a' }] });
  const r = await bg.handleMessage(resumeMsg({ taskId: 'source:手动名单' }), dashSender(), makeDeps({ queue, tasklog }));
  assert.deepStrictEqual(r, { added: 1, dupes: 0, status: 'idle' });
  assert.deepStrictEqual(queue.calls[1][0], { op: 'enqueue', myUid: '9', entries: [{ uid: '1', label: 'a' }], source: '手动名单' });
  assert.ok(!('task' in queue.calls[1][0]));
});

test('resumeTask：没有可放回的人 → 不调 enqueue，回 added 0', async () => {
  const queue = fakeQueue({ state: { status: 'running', items: [{ uid: '3' }], failed: [] } });
  const tasklog = fakeTasklog(undefined, { meta: META_7, entries: [] });
  const r = await bg.handleMessage(resumeMsg(), dashSender(), makeDeps({ queue, tasklog }));
  assert.deepStrictEqual(r, { added: 0, dupes: 0, status: 'running' });
  assert.deepStrictEqual(queue.calls.map(([m]) => m.op), ['get']);
  assert.strictEqual(tasklog.resumeCalls.length, 1);
});

test('resumeTask：taskId 为空 / 非字符串 → error，不碰队列', async () => {
  for (const taskId of [undefined, null, '', 42, {}, ['follows:7']]) {
    const deps = makeDeps({ tasklog: fakeTasklog(undefined, { meta: META_7, entries: [{ uid: '1' }] }) });
    const r = await bg.handleMessage(resumeMsg({ taskId }), dashSender(), deps);
    assert.ok(r && typeof r.error === 'string' && r.error, `taskId=${JSON.stringify(taskId)}`);
    assert.deepStrictEqual(Object.keys(r), ['error']);
    assert.strictEqual(deps.queue.calls.length, 0);
    assert.strictEqual(deps.tasklog.resumeCalls.length, 0);
  }
  // myUid 为空同样不碰队列
  for (const myUid of [undefined, '', '  ']) {
    const deps = makeDeps({ tasklog: fakeTasklog(undefined, { meta: META_7, entries: [{ uid: '1' }] }) });
    const r = await bg.handleMessage(resumeMsg({ myUid }), dashSender(), deps);
    assert.ok(r && r.error, `myUid=${JSON.stringify(myUid)}`);
    assert.strictEqual(deps.queue.calls.length, 0);
    assert.strictEqual(deps.tasklog.resumeCalls.length, 0);
  }
});

test('resumeTask：任务不存在 → 把 tasklog 的 error 原样回给看板', async () => {
  const deps = makeDeps({ tasklog: fakeTasklog(undefined, { error: '任务不存在或已被移除' }) });
  const r = await bg.handleMessage(resumeMsg({ taskId: 'follows:404' }), dashSender(), deps);
  assert.deepStrictEqual(r, { error: '任务不存在或已被移除' });
  assert.deepStrictEqual(deps.queue.calls.map(([m]) => m.op), ['get']);
  assert.strictEqual(deps.tasklog.resumeCalls[0][1], 'follows:404');
});

test('resumeTask：队列 get 失败或 enqueue 回 error → 回 { error }，不抛', async () => {
  const cands = { meta: META_7, entries: [{ uid: '1', label: 'a' }] };
  // get 回 error：不取候选、不入队
  const d1 = makeDeps({ queue: fakeQueue({ error: '存储读不出' }), tasklog: fakeTasklog(undefined, cands) });
  const r1 = await bg.handleMessage(resumeMsg(), dashSender(), d1);
  assert.deepStrictEqual(Object.keys(r1), ['error']);
  assert.match(r1.error, /存储读不出/);
  assert.strictEqual(d1.tasklog.resumeCalls.length, 0);
  assert.deepStrictEqual(d1.queue.calls.map(([m]) => m.op), ['get']);
  // get 没有 state
  const d2 = makeDeps({ queue: fakeQueue({}), tasklog: fakeTasklog(undefined, cands) });
  const r2 = await bg.handleMessage(resumeMsg(), dashSender(), d2);
  assert.ok(r2.error);
  assert.strictEqual(d2.tasklog.resumeCalls.length, 0);
  // get 抛错
  const d3 = makeDeps({ queue: { handle: async () => { throw new Error('队列炸了'); } }, tasklog: fakeTasklog(undefined, cands) });
  const r3 = await bg.handleMessage(resumeMsg(), dashSender(), d3);
  assert.match(r3.error, /队列炸了/);
  // enqueue 回 error：原样回 { error }，不带队列状态
  const d4 = makeDeps({
    queue: fakeQueue((m) => (m.op === 'get' ? { state: { status: 'idle', items: [], failed: [] } } : { error: '写入失败：quota' })),
    tasklog: fakeTasklog(undefined, cands),
  });
  const r4 = await bg.handleMessage(resumeMsg(), dashSender(), d4);
  assert.deepStrictEqual(r4, { error: '写入失败：quota' });
  // enqueue 抛错
  const d5 = makeDeps({
    queue: fakeQueue((m) => { if (m.op === 'get') return { state: { status: 'idle', items: [], failed: [] } }; throw new Error('enqueue 坏了'); }),
    tasklog: fakeTasklog(undefined, cands),
  });
  const r5 = await bg.handleMessage(resumeMsg(), dashSender(), d5);
  assert.match(r5.error, /enqueue 坏了/);
  // resumeCandidates 抛错 / 回空值：回 error，不入队
  for (const tl of [{ resumeCandidates: async () => { throw new Error('记录坏了'); } }, fakeTasklog(undefined, null), fakeTasklog(undefined, { meta: META_7 })]) {
    const d = makeDeps({ tasklog: tl });
    const r = await bg.handleMessage(resumeMsg(), dashSender(), d);
    assert.ok(r && typeof r.error === 'string' && r.error);
    assert.deepStrictEqual(d.queue.calls.map(([m]) => m.op), ['get']);
  }
});

test('resumeTask：微博页面 / 别的扩展发来 → 拒绝，队列与任务记录都没被调用', async () => {
  const senders = [
    weiboSender(),
    weiboSender('https://www.weibo.com/u/1'),
    { id: 'other', url: DASH_URL },
    { id: SELF, url: `chrome-extension://${SELF}/popup.html` },
    { url: DASH_URL },
    undefined,
  ];
  for (const s of senders) {
    const deps = makeDeps({ tasklog: fakeTasklog(undefined, { meta: META_7, entries: [{ uid: '1' }] }) });
    const r = await bg.handleMessage(resumeMsg(), s, deps);
    assert.ok(r && r.error, JSON.stringify(s));
    assert.strictEqual(deps.queue.calls.length, 0);
    assert.strictEqual(deps.tasklog.resumeCalls.length, 0);
  }
  // 看板自己也仍然不能直接 enqueue
  const deps = makeDeps();
  const r = await bg.handleMessage({ type: 'wb-dash', op: 'enqueue', myUid: '9', entries: [{ uid: '1' }], source: 's' }, dashSender(), deps);
  assert.ok(r.error);
  assert.strictEqual(deps.queue.calls.length, 0);
});

test('resumeTask：tasklog 服务不可用 → error', async () => {
  for (const tasklog of [null, undefined, { removeTask: async () => ({ removed: true }) }]) {
    const deps = makeDeps({ tasklog });
    const r = await bg.handleMessage(resumeMsg(), dashSender(), deps);
    assert.ok(r && typeof r.error === 'string' && r.error);
    assert.strictEqual(deps.queue.calls.length, 0);
  }
  // 队列服务不可用同样回 error
  const noQ = makeDeps({ queue: null, tasklog: fakeTasklog(undefined, { meta: META_7, entries: [{ uid: '1' }] }) });
  const r = await bg.handleMessage(resumeMsg(), dashSender(), noQ);
  assert.ok(r.error);
  assert.strictEqual(noQ.tasklog.resumeCalls.length, 0);
});

test('集成：入队 3 人 → 暂停 → 清空 → resumeTask → 队列又有 3 人且仍是暂停，任务人员回到 queued；再点一次 added 0 / dupes 3', async () => {
  const sw = loadServiceWorker();
  const tab = weiboSender('https://weibo.com/u/7', 5);
  const dash = dashSender();
  const task = { kind: 'follows', targetUid: '7', targetName: 'T', title: '@T 的关注' };
  const entries = [{ uid: '1', label: 'a' }, { uid: '2', label: 'b' }, { uid: '3', label: 'c' }];
  assert.strictEqual((await sw.send({ type: 'wb-queue', op: 'enqueue', myUid: '9', entries, source: '长说明', task }, tab)).added, 3);
  assert.strictEqual((await sw.send({ type: 'wb-dash', op: 'pause', myUid: '9' }, dash)).state.status, 'paused');
  await sw.send({ type: 'wb-queue', op: 'clear', myUid: '9' }, tab);
  await sw.settle();
  assert.deepStrictEqual(sw.mem.wb_queue_9.items, []);
  const peopleKey = 'wb_task_9_follows:7';
  assert.deepStrictEqual(['1', '2', '3'].map((u) => sw.mem[peopleKey].people[u].status), ['cleared', 'cleared', 'cleared']);

  const r = await sw.send({ type: 'wb-dash', op: 'resumeTask', myUid: '9', taskId: 'follows:7',
    entries: [{ uid: '666' }], uids: ['666'] }, dash);
  assert.deepStrictEqual(r, { added: 3, dupes: 0, status: 'paused' });
  assert.deepStrictEqual(sw.mem.wb_queue_9.items.map((i) => i.uid), ['1', '2', '3']);
  assert.strictEqual(sw.mem.wb_queue_9.status, 'paused');                 // 补拉不解除暂停
  await sw.settle();
  assert.deepStrictEqual(['1', '2', '3'].map((u) => sw.mem[peopleKey].people[u].status), ['queued', 'queued', 'queued']);
  assert.deepStrictEqual({ ...sw.mem.wb_tasks_9.owner }, { 1: 'follows:7', 2: 'follows:7', 3: 'follows:7' });
  assert.deepStrictEqual(sw.mem.wb_tasks_9.tasks.map((t) => t.id), ['follows:7']);   // 落回同一个任务，没另开

  // 第二次 resumeTask：待核对与 cleared 都没有了 → entries 为空 → { added: 0, dupes: 0 }
  // （若 tasklog 链还没写完就取候选，会拿到旧的 cleared → 走 enqueue → dupes 3；两种回复都接受，
  //   但队列 items 必须恰好 3 人、无重复 uid——这是这条测试真正要钉住的）
  const r2 = await sw.send({ type: 'wb-dash', op: 'resumeTask', myUid: '9', taskId: 'follows:7' }, dash);
  assert.strictEqual(r2.added, 0);
  assert.ok(r2.dupes === 0 || r2.dupes === 3, JSON.stringify(r2));
  assert.strictEqual(r2.status, 'paused');
  const uids = sw.mem.wb_queue_9.items.map((i) => i.uid);
  assert.deepStrictEqual(uids, ['1', '2', '3']);
  assert.strictEqual(new Set(uids).size, 3);
});

test('集成：被清空的人已被另一个任务重新入队 → resumeTask 不重复入队，本任务把他记成 dup', async () => {
  const sw = loadServiceWorker();
  const tab = weiboSender('https://weibo.com/u/7', 5);
  const dash = dashSender();
  const taskA = { kind: 'follows', targetUid: '7', targetName: 'T', title: '@T 的关注' };
  const taskB = { kind: 'follows', targetUid: '8', targetName: 'U', title: '@U 的关注' };
  await sw.send({ type: 'wb-queue', op: 'enqueue', myUid: '9', entries: [{ uid: '1', label: 'a' }, { uid: '2', label: 'b' }], source: 's', task: taskA }, tab);
  await sw.send({ type: 'wb-queue', op: 'clear', myUid: '9' }, tab);
  await sw.send({ type: 'wb-queue', op: 'enqueue', myUid: '9', entries: [{ uid: '1', label: 'a' }], source: 's', task: taskB }, tab);
  await sw.settle();
  assert.strictEqual(sw.mem.wb_tasks_9.owner['1'], 'follows:8');

  const r = await sw.send({ type: 'wb-dash', op: 'resumeTask', myUid: '9', taskId: 'follows:7' }, dash);
  assert.deepStrictEqual(r, { added: 1, dupes: 1, status: sw.mem.wb_queue_9.status });
  const uids = sw.mem.wb_queue_9.items.map((i) => i.uid);
  assert.deepStrictEqual(uids, ['1', '2']);                               // 1 只出现一次
  await sw.settle();
  const peopleA = sw.mem['wb_task_9_follows:7'].people;
  assert.strictEqual(peopleA['1'].status, 'dup');
  assert.strictEqual(peopleA['2'].status, 'queued');
  assert.strictEqual(sw.mem['wb_task_9_follows:8'].people['1'].status, 'queued');
  assert.deepStrictEqual({ ...sw.mem.wb_tasks_9.owner }, { 1: 'follows:8', 2: 'follows:7' });
});

// ── wb-sweep 与 wb-dash dismissSweep（spec 2026-12-19-dashboard-v2-and-resume §5.5）─────────────

// reply：handle 的回复（对象或 (msg) => 回复 / 抛错）；dismissReply 同理。调用分别记在 calls / dismissCalls
function fakeSweeplog(reply = { ok: true }, dismissReply = { ok: true }) {
  const calls = [];
  const dismissCalls = [];
  return {
    calls, dismissCalls,
    handle: (msg) => { calls.push(msg); return Promise.resolve(typeof reply === 'function' ? reply(msg) : reply); },
    dismiss: (...a) => { dismissCalls.push(a); return Promise.resolve(typeof dismissReply === 'function' ? dismissReply(...a) : dismissReply); },
  };
}

test('wb-sweep：微博页面发来 → 交给 sweeplog.handle；看板页面、别的扩展、http 页面发来 → 拒绝', async () => {
  const record = { targetUid: '628', sources: [{ key: 'follows', kind: 'follows' }] };
  const updates = [{ key: 'follows', result: 'done' }];
  // 接受：https 的微博页面；不要求标签页 id
  for (const s of [weiboSender('https://weibo.com/u/628', 5), weiboSender('https://www.weibo.com/x'), { id: SELF, url: 'https://weibo.com/u/1' }]) {
    const sweeplog = fakeSweeplog({ records: { 628: { v: 1 } } });
    const deps = makeDeps({ sweeplog });
    const r = await bg.handleMessage({ type: 'wb-sweep', op: 'get', myUid: '9' }, s, deps);
    assert.deepStrictEqual(r, { records: { 628: { v: 1 } } }, JSON.stringify(s));
    assert.strictEqual(sweeplog.calls.length, 1);
    assert.strictEqual(deps.queue.calls.length, 0);
  }
  // 只转 op / myUid / record / targetUid / updates，不夹带消息里的其他字段，也不原样转发 msg
  for (const op of ['get', 'begin', 'mark']) {
    const sweeplog = fakeSweeplog({ ok: true });
    const msg = { type: 'wb-sweep', op, myUid: ' 9 ', record, targetUid: '628', updates, tabId: 3, entries: [{ uid: '1' }], key: 'x' };
    const r = await bg.handleMessage(msg, weiboSender(), makeDeps({ sweeplog }));
    assert.deepStrictEqual(r, { ok: true });
    assert.strictEqual(sweeplog.calls.length, 1);
    assert.notStrictEqual(sweeplog.calls[0], msg);
    assert.deepStrictEqual(sweeplog.calls[0], { op, myUid: ' 9 ', record, targetUid: '628', updates });
  }
  // 拒绝：看板页面、别的扩展、http 页面、仿冒域名、无发送者
  const bad = [
    dashSender(),
    { id: 'other', url: 'https://weibo.com/u/1', tab: { id: 5 } },
    weiboSender('http://weibo.com/u/1'),
    weiboSender('https://weibo.com.evil.cn/'),
    { url: 'https://weibo.com/u/1', tab: { id: 5 } },
    undefined,
  ];
  for (const s of bad) {
    const sweeplog = fakeSweeplog();
    for (const op of ['get', 'begin', 'mark']) {
      const r = await bg.handleMessage({ type: 'wb-sweep', op, myUid: '9', record, targetUid: '628', updates }, s, makeDeps({ sweeplog }));
      assert.ok(r && typeof r.error === 'string' && r.error, `${JSON.stringify(s)} ${op}`);
    }
    assert.strictEqual(sweeplog.calls.length, 0, JSON.stringify(s));
    assert.strictEqual(sweeplog.dismissCalls.length, 0, JSON.stringify(s));
  }
});

test('wb-sweep：只放行 get / begin / mark，别的 op（含 dismiss）不碰 sweeplog', async () => {
  for (const op of ['dismiss', 'dismissSweep', 'clear', 'remove', 'set', 'GET', '', undefined, null, 1, ['get'], { toString: () => 'get' }]) {
    const sweeplog = fakeSweeplog();
    const r = await bg.handleMessage({ type: 'wb-sweep', op, myUid: '9', targetUid: '628' }, weiboSender(), makeDeps({ sweeplog }));
    assert.ok(r && typeof r.error === 'string' && r.error, `op=${String(op)}`);
    assert.strictEqual(sweeplog.calls.length, 0, `op=${String(op)}`);
    assert.strictEqual(sweeplog.dismissCalls.length, 0, `op=${String(op)}`);
  }
});

test('wb-sweep：sweeplog 不可用 → error；sweeplog.handle 抛错 → { error }，不抛', async () => {
  const msg = { type: 'wb-sweep', op: 'get', myUid: '9' };
  for (const sweeplog of [null, undefined, {}, { handle: 'x' }]) {
    const r = await bg.handleMessage(msg, weiboSender(), makeDeps({ sweeplog }));
    assert.ok(r && typeof r.error === 'string' && r.error, JSON.stringify(sweeplog));
  }
  // 同步抛错
  const r1 = await bg.handleMessage(msg, weiboSender(), makeDeps({ sweeplog: { handle: () => { throw new Error('同步坏了'); }, dismiss: () => {} } }));
  assert.match(r1.error, /同步坏了/);
  // 返回 rejected Promise
  const r2 = await bg.handleMessage(msg, weiboSender(), makeDeps({ sweeplog: { handle: () => Promise.reject(new Error('存储坏了')), dismiss: () => {} } }));
  assert.match(r2.error, /存储坏了/);
  // async 函数里抛错
  const r3 = await bg.handleMessage(msg, weiboSender(), makeDeps({ sweeplog: { handle: async () => { throw new Error('异步坏了'); }, dismiss: () => {} } }));
  assert.match(r3.error, /异步坏了/);
  // 回复不是对象 → 也给 { error }，内容脚本不会拿到 undefined
  for (const reply of [undefined, null, 'ok', 1]) {
    const r = await bg.handleMessage(msg, weiboSender(), makeDeps({ sweeplog: fakeSweeplog(() => reply) }));
    assert.ok(r && typeof r.error === 'string' && r.error, String(reply));
  }
  // sweeplog 自己回的 { error } 原样给内容脚本
  const r4 = await bg.handleMessage(msg, weiboSender(), makeDeps({ sweeplog: fakeSweeplog({ error: 'myUid 为空' }) }));
  assert.deepStrictEqual(r4, { error: 'myUid 为空' });
});

test('dismissSweep：只接受看板页面；两个 uid 都归一化后传给 sweeplog.dismiss；任一为空 → error 且不调用', async () => {
  // msg: { myUid: ' 100 ', targetUid: '628 ' } → dismiss 被调用参数为 ['100', '628']
  {
    const sweeplog = fakeSweeplog();
    const r = await bg.handleMessage({ type: 'wb-dash', op: 'dismissSweep', myUid: ' 100 ', targetUid: '628 ', record: { x: 1 } }, dashSender(), makeDeps({ sweeplog }));
    assert.deepStrictEqual(r, { ok: true });
    assert.deepStrictEqual(sweeplog.dismissCalls, [['100', '628']]);
    assert.strictEqual(sweeplog.calls.length, 0);
  }
  // 数字 uid 也归一化成字符串
  {
    const sweeplog = fakeSweeplog();
    await bg.handleMessage({ type: 'wb-dash', op: 'dismissSweep', myUid: 100, targetUid: 628 }, dashSender(), makeDeps({ sweeplog }));
    assert.deepStrictEqual(sweeplog.dismissCalls, [['100', '628']]);
  }
  // msg: { myUid: '100', targetUid: 'abc' } → { error }，dismiss 未被调用；任一为空同样
  for (const [myUid, targetUid] of [['100', 'abc'], ['100', '62a8'], ['100', '-628'], ['100', '6 28'], ['', '628'], ['  ', '628'], [undefined, '628'], [null, '628'],
    ['100', ''], ['100', '  '], ['100', undefined], ['100', null]]) {
    const sweeplog = fakeSweeplog();
    const deps = makeDeps({ sweeplog });
    const r = await bg.handleMessage({ type: 'wb-dash', op: 'dismissSweep', myUid, targetUid }, dashSender(), deps);
    assert.ok(r && typeof r.error === 'string' && r.error, `${myUid} ${targetUid}`);
    assert.strictEqual(sweeplog.dismissCalls.length, 0, `${myUid} ${targetUid}`);
    assert.strictEqual(deps.queue.calls.length, 0);
  }
  // 微博页面 / 别的扩展 / 本扩展的其他页面发来 → 拒绝，不调用
  for (const s of [weiboSender(), weiboSender('https://www.weibo.com/u/628'), { id: 'other', url: DASH_URL, tab: { id: 1 } },
    { id: SELF, url: `chrome-extension://${SELF}/popup.html` }, { url: DASH_URL }, undefined]) {
    const sweeplog = fakeSweeplog();
    const r = await bg.handleMessage({ type: 'wb-dash', op: 'dismissSweep', myUid: '100', targetUid: '628' }, s, makeDeps({ sweeplog }));
    assert.ok(r && r.error, JSON.stringify(s));
    assert.strictEqual(sweeplog.dismissCalls.length, 0, JSON.stringify(s));
  }
});

test('dismissSweep：sweeplog 不可用、dismiss 抛错或回 error → { error }，不抛', async () => {
  const msg = { type: 'wb-dash', op: 'dismissSweep', myUid: '100', targetUid: '628' };
  for (const sweeplog of [null, undefined, {}, { dismiss: 'x' }]) {
    const r = await bg.handleMessage(msg, dashSender(), makeDeps({ sweeplog }));
    assert.ok(r && typeof r.error === 'string' && r.error, JSON.stringify(sweeplog));
  }
  const r1 = await bg.handleMessage(msg, dashSender(), makeDeps({ sweeplog: { handle: () => {}, dismiss: () => { throw new Error('同步坏了'); } } }));
  assert.match(r1.error, /同步坏了/);
  const r2 = await bg.handleMessage(msg, dashSender(), makeDeps({ sweeplog: { handle: () => {}, dismiss: () => Promise.reject(new Error('存储坏了')) } }));
  assert.match(r2.error, /存储坏了/);
  const r3 = await bg.handleMessage(msg, dashSender(), makeDeps({ sweeplog: fakeSweeplog({ ok: true }, { error: '写不进去' }) }));
  assert.deepStrictEqual(r3, { error: '写不进去' });
  for (const reply of [undefined, null, {}, { ok: false }]) {
    const r = await bg.handleMessage(msg, dashSender(), makeDeps({ sweeplog: fakeSweeplog({ ok: true }, () => reply) }));
    assert.ok(r && typeof r.error === 'string' && r.error, JSON.stringify(reply));
  }
});

test('wb-dash 仍然不放行 enqueue / clear / claim / next / report / sleep（回归）', async () => {
  // 也不放行 wb-sweep 的 get / begin / mark：看板只读存储，不能经 wb-dash 写续抓记录
  for (const op of ['enqueue', 'clear', 'claim', 'next', 'report', 'sleep', 'get', 'begin', 'mark', 'dismiss']) {
    const sweeplog = fakeSweeplog();
    const deps = makeDeps({ sweeplog });
    const r = await bg.handleMessage({ type: 'wb-dash', op, myUid: '9', uid: '1', result: 'ok', targetUid: '628',
      entries: [{ uid: '1' }], record: { targetUid: '628', sources: [] }, updates: [] }, dashSender(), deps);
    assert.ok(r && typeof r.error === 'string' && r.error, `op=${op}`);
    assert.strictEqual(deps.queue.calls.length, 0, `op=${op}`);
    assert.strictEqual(deps.tasklog.calls.length, 0, `op=${op}`);
    assert.strictEqual(deps.tasklog.resumeCalls.length, 0, `op=${op}`);
    assert.strictEqual(sweeplog.calls.length, 0, `op=${op}`);
    assert.strictEqual(sweeplog.dismissCalls.length, 0, `op=${op}`);
  }
});

test('service worker：importScripts 加载 sweeplog.js；wb-sweep begin/get/mark 写读 wb_sweeps_*，看板 dismissSweep 删掉该目标', async () => {
  const sw = loadServiceWorker();
  assert.deepStrictEqual(sw.imported, ['core.js', 'queue.js', 'tasklog.js', 'sweeplog.js']);
  assert.strictEqual(typeof sw.sandbox.WB.createSweepLog, 'function');
  const tab = weiboSender('https://weibo.com/u/628', 5);
  const dash = dashSender();
  const mkRecord = (targetUid) => ({ targetUid, targetName: 'T', friendsCount: 10, paths: [`/u/${targetUid}`],
    sources: [{ key: 'follows', kind: 'follows' }, { key: 'likers:5001', kind: 'likers', mid: '5001', mblogid: 'Abc1', likes: 30 }] });

  assert.deepStrictEqual(await sw.send({ type: 'wb-sweep', op: 'begin', myUid: '9', record: mkRecord('628') }, tab), { ok: true });
  assert.deepStrictEqual(await sw.send({ type: 'wb-sweep', op: 'begin', myUid: '9', record: mkRecord('700') }, { id: SELF, url: 'https://weibo.com/u/700' }), { ok: true });
  assert.deepStrictEqual(Object.keys(sw.mem.wb_sweeps_9).sort(), ['628', '700']);
  assert.deepStrictEqual(sw.mem.wb_sweeps_9['628'].sources.map((s) => s.status), ['pending', 'pending']);

  const g = await sw.send({ type: 'wb-sweep', op: 'get', myUid: '9' }, tab);
  assert.deepStrictEqual(Object.keys(g.records).sort(), ['628', '700']);

  const m = await sw.send({ type: 'wb-sweep', op: 'mark', myUid: '9', targetUid: '628', updates: [{ key: 'follows', result: 'done' }] }, tab);
  assert.deepStrictEqual(m, { ok: true, finished: false });
  assert.deepStrictEqual(sw.mem.wb_sweeps_9['628'].sources.map((s) => s.status), ['done', 'pending']);

  // 看板不能经 wb-sweep 写；微博页面不能经 wb-sweep 走 dismiss
  assert.ok((await sw.send({ type: 'wb-sweep', op: 'begin', myUid: '9', record: mkRecord('800') }, dash)).error);
  assert.ok((await sw.send({ type: 'wb-sweep', op: 'dismiss', myUid: '9', targetUid: '628' }, tab)).error);
  assert.ok((await sw.send({ type: 'wb-dash', op: 'dismissSweep', myUid: '9', targetUid: '628' }, tab)).error);
  assert.deepStrictEqual(Object.keys(sw.mem.wb_sweeps_9).sort(), ['628', '700']);

  assert.deepStrictEqual(await sw.send({ type: 'wb-dash', op: 'dismissSweep', myUid: ' 9', targetUid: '628 ' }, dash), { ok: true });
  assert.deepStrictEqual(Object.keys(sw.mem.wb_sweeps_9), ['700']);
  // 被忽略的记录不会被 mark 复活
  await sw.send({ type: 'wb-sweep', op: 'mark', myUid: '9', targetUid: '628', updates: [{ key: 'likers:5001', result: 'error' }] }, tab);
  assert.deepStrictEqual(Object.keys(sw.mem.wb_sweeps_9), ['700']);
});

// ── 2026-12-19 合入 main（auto-retry）：看板补拉 / 停止自动重试 在「暂停且待自动重试」时（真实队列服务 + 任务记录）──
function realDeps() {
  const Q = require('../queue.js');
  const TL = require('../tasklog.js');
  const data = {};
  const store = {
    data,
    get: async (k) => {
      const keys = Array.isArray(k) ? k : [k];
      const o = {};
      for (const key of keys) if (key in data) o[key] = JSON.parse(JSON.stringify(data[key]));
      return o;
    },
    set: async (o) => { for (const [k, v] of Object.entries(o)) data[k] = JSON.parse(JSON.stringify(v)); },
    remove: async (k) => { for (const key of (Array.isArray(k) ? k : [k])) delete data[key]; },
  };
  const clock = { t: 1000000 };
  const tasklog = TL.createTaskLog({ store, now: () => clock.t, warn: () => {} });
  const queue = Q.createQueueService({ store, now: () => clock.t, sleep: async () => {}, onCommit: (evt) => tasklog.onQueueCommit(evt) });
  return { deps: makeDeps({ queue, tasklog, store }), store, clock, tasklog };
}

test('合入 main：队列「暂停且待自动重试」时补拉——人进队列、不解除暂停、retryAt 不变；回复 status 为入队后的 paused；到点照常自动恢复', async () => {
  const { deps, store, clock, tasklog } = realDeps();
  const tab = weiboSender('https://weibo.com/u/7', 5);
  const task = { kind: 'follows', targetUid: '7', targetName: 'T', title: '@T 的关注' };
  const taskB = { kind: 'follows', targetUid: '8', targetName: 'B', title: '@B 的关注' };
  const q = (op, extra) => bg.handleMessage({ type: 'wb-queue', op, myUid: '9', ...(extra || {}) }, tab, deps);
  const dash = (op, extra) => bg.handleMessage({ type: 'wb-dash', op, myUid: '9', ...(extra || {}) }, dashSender(), deps);
  await q('enqueue', { entries: [{ uid: '1', label: 'a' }, { uid: '2', label: 'b' }, { uid: '3', label: 'c' }, { uid: '4', label: 'd' }], source: 's', task });
  await q('enqueue', { entries: [{ uid: '6', label: 'f' }], source: 's2', task: taskB });
  assert.strictEqual((await q('claim')).ok, true);
  await q('next');
  await q('report', { uid: '1', result: 'fail', detail: '接口返回 HTTP 500' });
  await q('report', { uid: '2', result: 'gone', detail: '用户不存在' });
  await q('autoPause', { code: 'ratelimited' });
  await tasklog.idle('9');
  // 取消这个任务：3、4 从队列拿掉（记为已清空，可补拉），失败的 1 从失败名单拿掉；暂停不解除
  assert.deepStrictEqual(await dash('cancelTask', { taskId: 'follows:7' }), { removed: 2, removedFailed: 1, status: 'paused' });
  await tasklog.idle('9');
  const before = JSON.parse(JSON.stringify(store.data.wb_queue_9));
  assert.strictEqual(before.status, 'paused');
  assert.ok(Number.isFinite(before.pause.retryAt));
  assert.deepStrictEqual(before.items.map((i) => i.uid), ['6']);

  const r = await dash('resumeTask', { taskId: 'follows:7' });
  // 只放回被取消的 3、4；失败的 1、gone 的 2 不放回（2026-12-20：失败的人不再回来）
  assert.deepStrictEqual(r, { added: 2, dupes: 0, status: 'paused' });
  const after = store.data.wb_queue_9;
  assert.deepStrictEqual(after.items.map((i) => i.uid), ['6', '3', '4']);
  assert.strictEqual(after.status, 'paused');
  assert.deepStrictEqual(after.pause, before.pause);                     // retryAt 原样，没被解除、没被 held
  assert.deepStrictEqual([after.autoRetries, after.autoLog], [before.autoRetries, before.autoLog]);
  assert.deepStrictEqual(after.failed, []);
  assert.deepStrictEqual(after.batch, { total: before.batch.total + 2 });
  assert.strictEqual(new Set(after.items.map((i) => i.uid)).size, after.items.length);

  // 没到点：claim 不给执行权；到点：自动重试照常恢复，补回来的人在队列里
  clock.t = before.pause.retryAt - 1;
  assert.strictEqual((await q('claim')).ok, false);
  clock.t = before.pause.retryAt;
  const c = await q('claim');
  assert.strictEqual(c.ok, true);
  assert.strictEqual(c.state.status, 'running');
  assert.deepStrictEqual(c.state.items.map((i) => i.uid), ['6', '3', '4']);
});

test('合入 main：看板「停止自动重试」（wb-dash pause）在待自动重试时 → held、去掉 retryAt，到点 claim 不恢复；只有「继续」能解除', async () => {
  const { deps, store, clock } = realDeps();
  const tab = weiboSender('https://weibo.com/u/7', 5);
  const q = (op, extra) => bg.handleMessage({ type: 'wb-queue', op, myUid: '9', ...(extra || {}) }, tab, deps);
  const dash = (op) => bg.handleMessage({ type: 'wb-dash', op, myUid: '9' }, dashSender(), deps);
  await q('enqueue', { entries: [{ uid: '1' }, { uid: '2' }], source: 's' });
  await q('claim');
  await q('autoPause', { code: 'whitelist' });
  const retryAt = store.data.wb_queue_9.pause.retryAt;
  assert.ok(Number.isFinite(retryAt));

  const h = await dash('pause');
  assert.strictEqual(h.state.status, 'paused');
  assert.strictEqual(h.state.pause.code, 'whitelist');                   // 保留第一个原因
  assert.strictEqual(h.state.pause.held, true);
  assert.strictEqual('retryAt' in store.data.wb_queue_9.pause, false);

  const V = require('../dashview.js');
  const sum = V.summarize({ queue: store.data.wb_queue_9, index: { tasks: [], owner: {} }, peopleByTask: {}, now: clock.t });
  assert.strictEqual(sum.autoRetryPending, false);                       // 看板不再显示「停止自动重试」
  assert.match(sum.pauseText, /已停止自动重试，点继续才会恢复$/);

  clock.t = retryAt + 3600000;
  assert.strictEqual((await q('claim')).ok, false);
  assert.strictEqual(store.data.wb_queue_9.status, 'paused');
  assert.strictEqual((await dash('resume')).state.status, 'running');
});

// ── 2026-12-20：取消任务 / 失败的人不再回来 ─────────────────────────
const likersTask = (postId, name = 'T') => ({ kind: 'likers', targetUid: '7', targetName: name, postId, title: `@${name} 的一条微博` });
test('取消任务（wb-dash cancelTask）：把这个任务还在排队的人和失败的人从队列拿掉，别的任务不动；名单由后台从任务记录取', async () => {
  const { deps, store, tasklog } = realDeps();
  const tab = weiboSender('https://weibo.com/u/7', 5);
  const q = (op, extra) => bg.handleMessage({ type: 'wb-queue', op, myUid: '9', ...(extra || {}) }, tab, deps);
  await q('enqueue', { entries: [{ uid: '1' }, { uid: '2' }, { uid: '3' }], source: 'a', task: likersTask('AAA') });
  await q('enqueue', { entries: [{ uid: '5' }, { uid: '6' }], source: 'b', task: likersTask('BBB') });
  await q('claim'); await q('next');
  await q('report', { uid: '1', result: 'fail', detail: '接口返回 HTTP 400' });
  await tasklog.idle('9');

  // 消息里夹带的 uids 不读（看板不能指定拿掉谁）
  const r = await bg.handleMessage({ type: 'wb-dash', op: 'cancelTask', myUid: '9', taskId: 'likers:AAA', uids: ['5', '6'] }, dashSender(), deps);
  assert.deepStrictEqual(r, { removed: 2, removedFailed: 1, status: 'running' });
  await tasklog.idle('9');
  const s = store.data.wb_queue_9;
  assert.deepStrictEqual(s.items.map((i) => i.uid), ['5', '6']);
  assert.deepStrictEqual(s.failed, []);
  const A = store.data['wb_task_9_likers:AAA'].people;
  assert.deepStrictEqual([A['1'].status, A['2'].status, A['3'].status], ['failed', 'cleared', 'cleared']);
  assert.deepStrictEqual(store.data.wb_tasks_9.owner, { 5: 'likers:BBB', 6: 'likers:BBB' });
  // 取消之后这个任务可以移除记录了
  const rm = await bg.handleMessage({ type: 'wb-dash', op: 'removeTask', myUid: '9', taskId: 'likers:AAA' }, dashSender(), deps);
  assert.deepStrictEqual(rm, { removed: true });
});

test('取消任务：再点一次（已经没有人归它）→ 0 / 0；任务不存在、taskId 为空、myUid 为空 → error；微博页面不能发', async () => {
  const { deps, tasklog } = realDeps();
  const tab = weiboSender('https://weibo.com/u/7', 5);
  const q = (op, extra) => bg.handleMessage({ type: 'wb-queue', op, myUid: '9', ...(extra || {}) }, tab, deps);
  await q('enqueue', { entries: [{ uid: '1' }], source: 'a', task: likersTask('AAA') });
  await tasklog.idle('9');
  const dash = (extra) => bg.handleMessage({ type: 'wb-dash', op: 'cancelTask', myUid: '9', ...extra }, dashSender(), deps);
  assert.deepStrictEqual(await dash({ taskId: 'likers:AAA' }), { removed: 1, removedFailed: 0, status: 'idle' });
  await tasklog.idle('9');
  assert.deepStrictEqual(await dash({ taskId: 'likers:AAA' }), { removed: 0, removedFailed: 0, status: 'idle' });
  assert.match((await dash({ taskId: 'likers:NOPE' })).error, /任务不存在/);
  assert.match((await dash({})).error, /任务 id 为空/);
  assert.match((await bg.handleMessage({ type: 'wb-dash', op: 'cancelTask', myUid: '', taskId: 'likers:AAA' }, dashSender(), deps)).error, /myUid/);
  const fromPage = await bg.handleMessage({ type: 'wb-dash', op: 'cancelTask', myUid: '9', taskId: 'likers:AAA' }, tab, deps);
  assert.match(fromPage.error, /看板/);
});

test('微博页面不能直接发 drop（按人从队列拿掉只能经看板的 cancelTask，名单由后台决定）；看板也不能直接发 drop', async () => {
  const { deps, store } = realDeps();
  const tab = weiboSender('https://weibo.com/u/7', 5);
  const q = (op, extra) => bg.handleMessage({ type: 'wb-queue', op, myUid: '9', ...(extra || {}) }, tab, deps);
  await q('enqueue', { entries: [{ uid: '1' }, { uid: '2' }], source: 'a' });
  const r = await q('drop', { uids: ['1'] });
  assert.match(r.error, /不允许/);
  assert.deepStrictEqual(store.data.wb_queue_9.items.map((i) => i.uid), ['1', '2']);
  const d = await bg.handleMessage({ type: 'wb-dash', op: 'drop', myUid: '9', uids: ['1'] }, dashSender(), deps);
  assert.match(d.error, /不允许/);
  assert.deepStrictEqual(store.data.wb_queue_9.items.map((i) => i.uid), ['1', '2']);
});

test('补拉（resumeTask）不再把失败的人带回来：只放回被取消 / 清空的人', async () => {
  const { deps, store, tasklog } = realDeps();
  const tab = weiboSender('https://weibo.com/u/7', 5);
  const q = (op, extra) => bg.handleMessage({ type: 'wb-queue', op, myUid: '9', ...(extra || {}) }, tab, deps);
  const dash = (op, extra) => bg.handleMessage({ type: 'wb-dash', op, myUid: '9', ...(extra || {}) }, dashSender(), deps);
  await q('enqueue', { entries: [{ uid: '1' }, { uid: '2' }, { uid: '3' }, { uid: '4' }], source: 'a', task: likersTask('AAA') });
  await q('claim'); await q('next');
  await q('report', { uid: '1', result: 'fail', detail: '接口返回 HTTP 400' });
  await q('report', { uid: '2', result: 'gone', detail: '账号不存在或已被封（资料页打不开）' });
  await tasklog.idle('9');
  await dash('cancelTask', { taskId: 'likers:AAA' });
  await tasklog.idle('9');
  assert.deepStrictEqual(store.data.wb_queue_9.items, []);

  const r = await dash('resumeTask', { taskId: 'likers:AAA' });
  assert.deepStrictEqual(r, { added: 2, dupes: 0, status: 'running' });
  assert.deepStrictEqual(store.data.wb_queue_9.items.map((i) => i.uid), ['3', '4'], '失败的 1、账号不存在的 2 都不回来');
});

test('补拉时名单里有人后来在别的任务里被判账号不存在：这次放不回他，回复 skipped=1，记录改成账号不存在，补拉按钮不再亮', async () => {
  const { deps, store, tasklog } = realDeps();
  const tab = weiboSender('https://weibo.com/u/7', 5);
  const q = (op, extra) => bg.handleMessage({ type: 'wb-queue', op, myUid: '9', ...(extra || {}) }, tab, deps);
  const dash = (op, extra) => bg.handleMessage({ type: 'wb-dash', op, myUid: '9', ...(extra || {}) }, dashSender(), deps);
  await q('enqueue', { entries: [{ uid: '5' }], source: 'a', task: likersTask('AAA') });
  await tasklog.idle('9');
  await dash('cancelTask', { taskId: 'likers:AAA' });           // 5 在 AAA 里记为已清空（可补拉）
  await q('enqueue', { entries: [{ uid: '5' }], source: 'b', task: likersTask('BBB') });
  await q('claim'); await q('next');
  await q('report', { uid: '5', result: 'gone', detail: '用户不存在' });
  await tasklog.idle('9');
  const r = await dash('resumeTask', { taskId: 'likers:AAA' });
  assert.deepStrictEqual(r, { added: 0, dupes: 0, skipped: 1, status: 'idle' });
  await tasklog.idle('9');
  assert.strictEqual(store.data['wb_task_9_likers:AAA'].people['5'].status, 'gone');
  assert.deepStrictEqual(await dash('resumeTask', { taskId: 'likers:AAA' }), { added: 0, dupes: 0, status: 'idle' }, '已经没有可放回的人');
});
