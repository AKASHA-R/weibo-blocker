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
function fakeTasklog(result = { removed: true }) {
  const calls = [];
  return { calls, removeTask: async (...a) => { calls.push(a); return result; }, onQueueCommit: () => {} };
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

test('service worker：importScripts 顺序 core.js, queue.js, tasklog.js；入队与上报写入任务记录', async () => {
  const sw = loadServiceWorker();
  assert.deepStrictEqual(sw.imported, ['core.js', 'queue.js', 'tasklog.js']);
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
