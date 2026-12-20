'use strict';
const test = require('node:test');
const assert = require('node:assert');
const Q = require('../queue.js');
const { createQueueService } = Q;

// 内存版 store，形状同 chrome.storage.local（get(k) -> {[k]: v}）
function memStore() {
  const data = {};
  return {
    data,
    sets: 0,
    get: async (k) => (k in data ? { [k]: JSON.parse(JSON.stringify(data[k])) } : {}),
    async set(o) { this.sets++; for (const k of Object.keys(o)) data[k] = JSON.parse(JSON.stringify(o[k])); },
  };
}
// 可推进的时钟
function clock(t = 1000) {
  const c = () => c.t;
  c.t = t;
  c.advance = (ms) => { c.t += ms; };
  return c;
}
function setup() {
  const store = memStore();
  const now = clock();
  const slept = [];
  const sleep = async (ms) => { slept.push(ms); };
  const svc = createQueueService({ store, now, sleep });
  return { store, now, slept, sleep, svc };
}
const ents = (...ids) => ids.map((uid) => ({ uid: String(uid), label: `u${uid}` }));
const KEY = 'wb_queue_9';

test('claim/next/report：持有者逐个取人并出队，状态落盘', async () => {
  const { store, svc } = setup();
  const r0 = await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1, 2), source: 's' }, 1);
  assert.strictEqual(r0.added, 2);
  assert.strictEqual(r0.dupes, 0);
  assert.strictEqual(r0.state.status, 'running');
  assert.deepStrictEqual(store.data[KEY].items.map((i) => i.uid), ['1', '2']);

  const c = await svc.handle({ op: 'claim', myUid: '9' }, 1);
  assert.strictEqual(c.ok, true);
  assert.strictEqual(c.state.items.length, 2);

  const n = await svc.handle({ op: 'next', myUid: '9' }, 1);
  assert.strictEqual(n.item.uid, '1');
  assert.strictEqual(n.stop, undefined);

  const rep = await svc.handle({ op: 'report', myUid: '9', uid: '1', result: 'ok' }, 1);
  assert.deepStrictEqual(rep.state.items.map((i) => i.uid), ['2']);
  assert.deepStrictEqual(store.data[KEY].items.map((i) => i.uid), ['2']);
  assert.strictEqual(store.data[KEY].counts.done, 1);
  assert.strictEqual(store.data[KEY].trial.sent, 1);

  assert.strictEqual((await svc.handle({ op: 'next', myUid: '9' }, 1)).item.uid, '2');
  await svc.handle({ op: 'report', myUid: '9', uid: '2', result: 'already' }, 1);
  assert.strictEqual(store.data[KEY].status, 'idle');
  assert.deepStrictEqual(await svc.handle({ op: 'next', myUid: '9' }, 1), { stop: 'empty' });

  const g = await svc.handle({ op: 'get', myUid: '9' }, 5);
  assert.deepStrictEqual(g.state, store.data[KEY]);
});

test('第二个标签页在租约内 claim 失败、next 得 stop:lock；租约过期后可接手', async () => {
  const { now, svc } = setup();
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1, 2), source: 's' }, 1);
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '9' }, 1)).ok, true);

  const c2 = await svc.handle({ op: 'claim', myUid: '9' }, 2);
  assert.strictEqual(c2.ok, false);
  assert.strictEqual(c2.state.status, 'running');
  assert.deepStrictEqual(await svc.handle({ op: 'next', myUid: '9' }, 2), { stop: 'lock' });

  // 持有者自己重复 claim 仍成功
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '9' }, 1)).ok, true);

  now.advance(30000);                                        // 恰好 30 秒：租约仍有效
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '9' }, 2)).ok, false);
  now.advance(1);                                            // 30001 ms 无续约：过期
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '9' }, 2)).ok, true);
  assert.strictEqual((await svc.handle({ op: 'next', myUid: '9' }, 2)).item.uid, '1');
  // 原持有者回来已拿不到
  assert.deepStrictEqual(await svc.handle({ op: 'next', myUid: '9' }, 1), { stop: 'lock' });
});

test('持有者的 next/report/sleep 续约；get/enqueue 不续约', async () => {
  const { now, svc } = setup();
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1, 2, 3), source: 's' }, 1);
  await svc.handle({ op: 'claim', myUid: '9' }, 1);
  now.advance(20000);
  await svc.handle({ op: 'next', myUid: '9' }, 1);           // 续约到 now+30000
  now.advance(20000);
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '9' }, 2)).ok, false);
  await svc.handle({ op: 'report', myUid: '9', uid: '1', result: 'ok' }, 1);
  now.advance(20000);
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '9' }, 2)).ok, false);
  assert.strictEqual((await svc.handle({ op: 'sleep', myUid: '9', ms: 1000 }, 1)).keepGoing, true);
  now.advance(20000);
  // 持有者发 get/enqueue 不续约
  await svc.handle({ op: 'get', myUid: '9' }, 1);
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(4), source: 's' }, 1);
  now.advance(10001);
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '9' }, 2)).ok, true);
});

test('tabRemoved 立即释放执行权', async () => {
  const { svc } = setup();
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1), source: 's' }, 1);
  await svc.handle({ op: 'claim', myUid: '9' }, 1);
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '9' }, 2)).ok, false);
  svc.tabRemoved(3);                                         // 非持有者关闭：无影响
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '9' }, 2)).ok, false);
  svc.tabRemoved(1);
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '9' }, 2)).ok, true);
});

test('持有者在 sleep 进行中关闭：醒来的 sleep 不得把执行权还给已关闭的标签页，别的标签页立即可接手', async () => {
  const store = memStore();
  const now = clock();
  let wake;
  const sleep = () => new Promise((r) => { wake = r; });
  const svc = createQueueService({ store, now, sleep });
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1, 2), source: 's' }, 5);
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '9' }, 5)).ok, true);
  const pending = svc.handle({ op: 'sleep', myUid: '9', ms: 1000 }, 5);
  await new Promise((r) => setImmediate(r));
  svc.tabRemoved(5);                                           // 睡眠中标签页被关
  wake();
  assert.deepStrictEqual(await pending, { keepGoing: false });
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '9' }, 6)).ok, true);
  assert.strictEqual((await svc.handle({ op: 'next', myUid: '9' }, 6)).item.uid, '1');
  // 已关闭标签页迟到的消息一律拿不到执行权
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '9' }, 5)).ok, false);
  assert.deepStrictEqual(await svc.handle({ op: 'next', myUid: '9' }, 5), { stop: 'lock' });
});

test('已关闭标签页迟到的 report/next/claim 在无人持有时也不重新取得执行权', async () => {
  const { svc } = setup();
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1, 2, 3), source: 's' }, 5);
  await svc.handle({ op: 'claim', myUid: '9' }, 5);
  svc.tabRemoved(5);
  await svc.handle({ op: 'report', myUid: '9', uid: '1', result: 'ok' }, 5);   // 迟到的上报照收（applyResult 防重）
  assert.deepStrictEqual(await svc.handle({ op: 'next', myUid: '9' }, 5), { stop: 'lock' });
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '9' }, 5)).ok, false);
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '9' }, 6)).ok, true);
});

test('sleep：持有者且 running 回 keepGoing:true 并续约；被 pause 后回 false', async () => {
  const { slept, svc } = setup();
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1, 2), source: 's' }, 1);
  await svc.handle({ op: 'claim', myUid: '9' }, 1);
  assert.deepStrictEqual(await svc.handle({ op: 'sleep', myUid: '9', ms: 1000 }, 1), { keepGoing: true });
  assert.deepStrictEqual(await svc.handle({ op: 'sleep', myUid: '9', ms: 5000 }, 1), { keepGoing: true });
  assert.deepStrictEqual(slept, [1000, 1000]);              // 单次最多睡 1000ms
  // 非持有者 sleep：不睡满也照样回 false
  assert.deepStrictEqual(await svc.handle({ op: 'sleep', myUid: '9', ms: 300 }, 2), { keepGoing: false });
  assert.strictEqual(slept[2], 300);

  await svc.handle({ op: 'pause', myUid: '9' }, 5);
  assert.deepStrictEqual(await svc.handle({ op: 'sleep', myUid: '9', ms: 1000 }, 1), { keepGoing: false });
});

test('sleep 期间不阻塞其他消息：睡眠中到达的 pause 立即生效，醒来后回 keepGoing:false', async () => {
  const store = memStore();
  const now = clock();
  let wake;
  const sleep = () => new Promise((r) => { wake = r; });
  const svc = createQueueService({ store, now, sleep });
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1), source: 's' }, 1);
  await svc.handle({ op: 'claim', myUid: '9' }, 1);
  const pending = svc.handle({ op: 'sleep', myUid: '9', ms: 1000 }, 1);
  await new Promise((r) => setImmediate(r));
  const p = await svc.handle({ op: 'pause', myUid: '9' }, 2);   // 不等 sleep 醒来就处理完
  assert.strictEqual(p.state.status, 'paused');
  assert.deepStrictEqual(p.state.pause, { code: 'user', at: 1000 });
  wake();
  assert.deepStrictEqual(await pending, { keepGoing: false });
});

test('pause/clear 释放执行权；paused 时 claim 失败、next 得 stop:not-running', async () => {
  const { store, svc } = setup();
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1, 2), source: 's' }, 1);
  await svc.handle({ op: 'claim', myUid: '9' }, 1);
  const p = await svc.handle({ op: 'pause', myUid: '9' }, 2);
  assert.strictEqual(p.state.status, 'paused');
  assert.strictEqual(p.state.pause.code, 'user');
  assert.strictEqual(store.data[KEY].status, 'paused');

  // pause 释放了执行权：原持有者还没发任何消息，继续后另一个标签页即可立即接手（不必等 30 秒）
  const r = await svc.handle({ op: 'resume', myUid: '9' }, 2);
  assert.strictEqual(r.state.status, 'running');
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '9' }, 2)).ok, true);

  // clear 同样释放：清空后立即再入队，原持有者（tab 2）未发消息，tab 3 即可接手
  const c = await svc.handle({ op: 'clear', myUid: '9' }, 3);
  assert.deepStrictEqual(c.state.items, []);
  assert.strictEqual(c.state.status, 'idle');
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(3), source: 's' }, 3);
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '9' }, 3)).ok, true);
  assert.deepStrictEqual(await svc.handle({ op: 'next', myUid: '9' }, 2), { stop: 'lock' });

  // paused 时 claim 失败、next 得 stop:not-running；清空后 next 得 stop:empty
  await svc.handle({ op: 'pause', myUid: '9' }, 3);
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '9' }, 3)).ok, false);
  assert.deepStrictEqual(await svc.handle({ op: 'next', myUid: '9' }, 3), { stop: 'not-running' });
  await svc.handle({ op: 'resume', myUid: '9' }, 3);
  await svc.handle({ op: 'clear', myUid: '9' }, 3);
  assert.deepStrictEqual(await svc.handle({ op: 'next', myUid: '9' }, 3), { stop: 'empty' });
});

test('autoPause/clear 由非持有者发出也会释放执行权', async () => {
  const { svc } = setup();
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1, 2), source: 's' }, 1);
  await svc.handle({ op: 'claim', myUid: '9' }, 1);
  await svc.handle({ op: 'autoPause', myUid: '9', code: 'whitelist' }, 1);
  await svc.handle({ op: 'resume', myUid: '9' }, 2);
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '9' }, 2)).ok, true);
});

test('autoPause：ratelimited/whitelist 暂停并释放执行权；其他 code 报错', async () => {
  const { store, svc } = setup();
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1), source: 's' }, 1);
  await svc.handle({ op: 'claim', myUid: '9' }, 1);
  const bad = await svc.handle({ op: 'autoPause', myUid: '9', code: 'user' }, 1);
  assert.ok(bad.error);
  assert.strictEqual(store.data[KEY].status, 'running');

  const a = await svc.handle({ op: 'autoPause', myUid: '9', code: 'ratelimited' }, 1);
  assert.strictEqual(a.state.status, 'paused');
  assert.strictEqual(a.state.pause.code, 'ratelimited');
  assert.strictEqual(store.data[KEY].pause.code, 'ratelimited');
  await svc.handle({ op: 'resume', myUid: '9' }, 1);
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '9' }, 2)).ok, true);
  const w = await svc.handle({ op: 'autoPause', myUid: '9', code: 'whitelist' }, 2);
  assert.strictEqual(w.state.pause.code, 'whitelist');
});

test('暂停只有继续能解除：paused 时入队、换标签页都不恢复运行', async () => {
  const { svc } = setup();
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1), source: 's' }, 1);
  await svc.handle({ op: 'autoPause', myUid: '9', code: 'ratelimited' }, 1);
  const e = await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(2), source: 's' }, 2);
  assert.strictEqual(e.state.status, 'paused');
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '9' }, 2)).ok, false);
  // 用户 pause 不覆盖已有的自动暂停原因
  const p = await svc.handle({ op: 'pause', myUid: '9' }, 2);
  assert.strictEqual(p.state.pause.code, 'ratelimited');
});

test('requeueFailed：失败的人回到队尾', async () => {
  const { svc } = setup();
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1, 2), source: 's' }, 1);
  await svc.handle({ op: 'claim', myUid: '9' }, 1);
  await svc.handle({ op: 'next', myUid: '9' }, 1);
  const f = await svc.handle({ op: 'report', myUid: '9', uid: '1', result: 'fail' }, 1);
  assert.deepStrictEqual(f.state.failed.map((i) => i.uid), ['1']);
  const r = await svc.handle({ op: 'requeueFailed', myUid: '9' }, 1);
  assert.deepStrictEqual(r.state.items.map((i) => i.uid), ['2', '1']);
  assert.deepStrictEqual(r.state.failed, []);
});

test('新实例从存储恢复并允许原标签页续跑', async () => {
  const store = memStore();
  const now = clock();
  const sleep = async () => {};
  const a = createQueueService({ store, now, sleep });
  await a.handle({ op: 'enqueue', myUid: '9', entries: [{ uid: '1' }, { uid: '2' }], source: 's' }, 1);
  await a.handle({ op: 'claim', myUid: '9' }, 1);
  const b = createQueueService({ store, now, sleep });      // 模拟后台被休眠重启
  assert.deepStrictEqual((await b.handle({ op: 'next', myUid: '9' }, 1)).item.uid, '1');
  // 恢复后原标签页成为持有者：别的标签页拿不到
  assert.deepStrictEqual(await b.handle({ op: 'next', myUid: '9' }, 2), { stop: 'lock' });
  const rep = await b.handle({ op: 'report', myUid: '9', uid: '1', result: 'ok' }, 1);
  assert.deepStrictEqual(rep.state.items.map((i) => i.uid), ['2']);
});

test('后台重启后原持有者先到的 report/sleep 也能被接受并重新取得执行权', async () => {
  const store = memStore();
  const now = clock();
  const sleep = async () => {};
  const a = createQueueService({ store, now, sleep });
  await a.handle({ op: 'enqueue', myUid: '9', entries: ents(1, 2), source: 's' }, 1);
  await a.handle({ op: 'claim', myUid: '9' }, 1);
  await a.handle({ op: 'next', myUid: '9' }, 1);
  const b = createQueueService({ store, now, sleep });
  const rep = await b.handle({ op: 'report', myUid: '9', uid: '1', result: 'ok' }, 1);
  assert.deepStrictEqual(rep.state.items.map((i) => i.uid), ['2']);
  assert.deepStrictEqual(await b.handle({ op: 'sleep', myUid: '9', ms: 1000 }, 1), { keepGoing: true });
  assert.deepStrictEqual(await b.handle({ op: 'next', myUid: '9' }, 2), { stop: 'lock' });
});

test('非持有者 report 被拒且不改状态', async () => {
  const { store, svc } = setup();
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1, 2), source: 's' }, 1);
  await svc.handle({ op: 'claim', myUid: '9' }, 1);
  const before = JSON.parse(JSON.stringify(store.data[KEY]));
  const setsBefore = store.sets;
  const rep = await svc.handle({ op: 'report', myUid: '9', uid: '1', result: 'ok' }, 2);
  assert.deepStrictEqual(rep, { stop: 'lock' });
  assert.deepStrictEqual(store.data[KEY], before);
  assert.strictEqual(store.sets, setsBefore);
  assert.deepStrictEqual((await svc.handle({ op: 'get', myUid: '9' }, 2)).state, before);
});

test('report 不在队头的 uid 被忽略、不落盘', async () => {
  const { store, svc } = setup();
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1, 2), source: 's' }, 1);
  await svc.handle({ op: 'claim', myUid: '9' }, 1);
  const setsBefore = store.sets;
  const rep = await svc.handle({ op: 'report', myUid: '9', uid: '2', result: 'ok' }, 1);
  assert.deepStrictEqual(rep.state.items.map((i) => i.uid), ['1', '2']);
  assert.strictEqual(store.sets, setsBefore);
});

test('myUid 为空或未知 op 返回 error', async () => {
  const { store, svc } = setup();
  for (const myUid of [undefined, null, '', '  ']) {
    const r = await svc.handle({ op: 'enqueue', myUid, entries: ents(1), source: 's' }, 1);
    assert.ok(r.error, `myUid=${JSON.stringify(myUid)} 应报错`);
  }
  assert.deepStrictEqual(store.data, {});
  assert.ok((await svc.handle({ op: 'nope', myUid: '9' }, 1)).error);
  assert.ok((await svc.handle({ myUid: '9' }, 1)).error);
  assert.ok((await svc.handle(null, 1)).error);
  assert.deepStrictEqual(store.data, {});
});

test('首次访问从 store 读取已有队列；读不到用空队列', async () => {
  const store = memStore();
  const st = Q.enqueue(Q.emptyState(), ents(7), 's', 1).state;
  store.data[KEY] = JSON.parse(JSON.stringify(st));
  const svc = createQueueService({ store, now: clock(), sleep: async () => {} });
  assert.deepStrictEqual((await svc.handle({ op: 'get', myUid: '9' }, 1)).state, st);
  assert.deepStrictEqual((await svc.handle({ op: 'get', myUid: '8' }, 1)).state, Q.emptyState());
  // myUid 经 normalizeUid：' 9 ' 与 9 指向同一队列
  assert.deepStrictEqual((await svc.handle({ op: 'get', myUid: ' 9 ' }, 1)).state, st);
  assert.deepStrictEqual((await svc.handle({ op: 'get', myUid: 9 }, 1)).state, st);
});

test('两个账号的队列互不干扰（键 wb_queue_${myUid}）', async () => {
  const { store, svc } = setup();
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1, 2), source: 's' }, 1);
  await svc.handle({ op: 'enqueue', myUid: '8', entries: ents(3), source: 's' }, 1);
  assert.deepStrictEqual(store.data.wb_queue_9.items.map((i) => i.uid), ['1', '2']);
  assert.deepStrictEqual(store.data.wb_queue_8.items.map((i) => i.uid), ['3']);
  // 执行权按账号独立：tab 1 持有 9 不妨碍 tab 2 持有 8
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '9' }, 1)).ok, true);
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '8' }, 2)).ok, true);
  await svc.handle({ op: 'pause', myUid: '8' }, 2);
  assert.strictEqual(store.data.wb_queue_9.status, 'running');
  assert.strictEqual(store.data.wb_queue_8.status, 'paused');
});

test('并发到达的 enqueue 不丢人（串行处理）', async () => {
  // store 读写都异步让出，放大交错窗口
  const store = memStore();
  const rawGet = store.get, rawSet = store.set;
  store.get = async (k) => { await new Promise((r) => setTimeout(r, 5)); return rawGet(k); };
  store.set = async function (o) { await new Promise((r) => setTimeout(r, 5)); return rawSet.call(this, o); };
  const svc = createQueueService({ store, now: clock(), sleep: async () => {} });
  const [a, b] = await Promise.all([
    svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1, 2), source: 'a' }, 1),
    svc.handle({ op: 'enqueue', myUid: '9', entries: ents(3, 4), source: 'b' }, 2),
  ]);
  assert.strictEqual(a.added + b.added, 4);
  assert.deepStrictEqual(store.data[KEY].items.map((i) => i.uid), ['1', '2', '3', '4']);
  assert.deepStrictEqual((await svc.handle({ op: 'get', myUid: '9' }, 1)).state.items.length, 4);
});

test('store.set 失败时返回 error，内存状态不前进', async () => {
  const store = memStore();
  const svc = createQueueService({ store, now: clock(), sleep: async () => {} });
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1), source: 's' }, 1);
  store.set = async () => { throw new Error('quota'); };
  const r = await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(2), source: 's' }, 1);
  assert.ok(r.error);
  assert.deepStrictEqual((await svc.handle({ op: 'get', myUid: '9' }, 1)).state.items.map((i) => i.uid), ['1']);
});

// ── 对抗审查补充：sleep 续约、旧执行器吊销、停止型操作落盘失败 ─────────────

test('冷却期间只靠 sleep 续约：连续 40 秒只发 sleep，别的标签页仍接不了手', async () => {
  const { now, svc } = setup();
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1, 2), source: 's' }, 1);
  await svc.handle({ op: 'claim', myUid: '9' }, 1);
  for (let i = 0; i < 40; i++) {
    now.advance(1000);
    assert.deepStrictEqual(await svc.handle({ op: 'sleep', myUid: '9', ms: 1000 }, 1), { keepGoing: true });
  }
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '9' }, 2)).ok, false);
  assert.strictEqual((await svc.handle({ op: 'next', myUid: '9' }, 1)).item.uid, '1');
});

// 可手动唤醒的 sleep，用来模拟"睡眠期间发生了别的事"
function setupWakeable() {
  const store = memStore();
  const now = clock();
  const wakers = [];
  const sleep = () => new Promise((r) => { wakers.push(r); });
  const svc = createQueueService({ store, now, sleep });
  const tick = () => new Promise((r) => setImmediate(r));
  return { store, now, svc, wakers, tick };
}

test('睡眠期间被暂停又继续：旧执行器醒来回 keepGoing:false，不能接着跑；别的标签页可立即 claim', async () => {
  const { svc, wakers, tick } = setupWakeable();
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1, 2), source: 's' }, 1);
  await svc.handle({ op: 'claim', myUid: '9' }, 1);
  const pending = svc.handle({ op: 'sleep', myUid: '9', ms: 1000 }, 1);
  await tick();
  await svc.handle({ op: 'pause', myUid: '9' }, 2);
  await svc.handle({ op: 'resume', myUid: '9' }, 2);
  wakers[0]();
  assert.deepStrictEqual(await pending, { keepGoing: false });
  assert.deepStrictEqual(await svc.handle({ op: 'next', myUid: '9' }, 1), { stop: 'lock' });
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '9' }, 2)).ok, true);
});

test('被吊销的标签页重新 claim（新一次开跑）后可正常取人', async () => {
  const { now, svc } = setup();
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1, 2), source: 's' }, 1);
  await svc.handle({ op: 'claim', myUid: '9' }, 1);
  await svc.handle({ op: 'pause', myUid: '9' }, 1);
  await svc.handle({ op: 'resume', myUid: '9' }, 1);
  assert.deepStrictEqual(await svc.handle({ op: 'sleep', myUid: '9', ms: 1000 }, 1), { keepGoing: false });
  assert.deepStrictEqual(await svc.handle({ op: 'next', myUid: '9' }, 1), { stop: 'lock' });
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '9' }, 1)).ok, true);
  assert.strictEqual((await svc.handle({ op: 'next', myUid: '9' }, 1)).item.uid, '1');
  assert.deepStrictEqual(await svc.handle({ op: 'sleep', myUid: '9', ms: 1000 }, 1), { keepGoing: true });
  // 吊销已随新 claim 解除：租约过期后（例如请求卡住超过 30 秒）原标签页的下一条消息仍可重新取得执行权
  now.advance(30001);
  assert.strictEqual((await svc.handle({ op: 'next', myUid: '9' }, 1)).item.uid, '1');
});

test('租约过期被接手的旧执行器，在暂停+继续后同样不能复活', async () => {
  const { now, svc } = setup();
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1, 2), source: 's' }, 1);
  await svc.handle({ op: 'claim', myUid: '9' }, 1);
  await svc.handle({ op: 'next', myUid: '9' }, 1);          // tab 1 发出请求后卡住
  now.advance(30001);
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '9' }, 2)).ok, true);
  await svc.handle({ op: 'pause', myUid: '9' }, 3);
  await svc.handle({ op: 'resume', myUid: '9' }, 3);
  // tab 1 的旧执行器终于回来：上报照记，但不能取得执行权
  await svc.handle({ op: 'report', myUid: '9', uid: '1', result: 'ok' }, 1);
  assert.deepStrictEqual(await svc.handle({ op: 'next', myUid: '9' }, 1), { stop: 'lock' });
  assert.deepStrictEqual(await svc.handle({ op: 'next', myUid: '9' }, 2), { stop: 'lock' });
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '9' }, 3)).ok, true);
});

test('在途请求期间被暂停又继续：结果照记，但旧执行器不再取得执行权', async () => {
  const { svc } = setup();
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1, 2), source: 's' }, 1);
  await svc.handle({ op: 'claim', myUid: '9' }, 1);
  await svc.handle({ op: 'next', myUid: '9' }, 1);
  await svc.handle({ op: 'pause', myUid: '9' }, 2);
  await svc.handle({ op: 'resume', myUid: '9' }, 2);
  const rep = await svc.handle({ op: 'report', myUid: '9', uid: '1', result: 'ok' }, 1);
  assert.deepStrictEqual(rep.state.items.map((i) => i.uid), ['2']);   // 拉黑确实发生了，照记
  assert.deepStrictEqual(await svc.handle({ op: 'next', myUid: '9' }, 1), { stop: 'lock' });
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '9' }, 2)).ok, true);
});

test('睡眠期间被清空又重新入队：旧执行器停下，新名单由新一次 claim 开跑', async () => {
  const { svc, wakers, tick } = setupWakeable();
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1), source: 's' }, 1);
  await svc.handle({ op: 'claim', myUid: '9' }, 1);
  const pending = svc.handle({ op: 'sleep', myUid: '9', ms: 1000 }, 1);
  await tick();
  await svc.handle({ op: 'clear', myUid: '9' }, 2);
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(50), source: 'new' }, 2);
  wakers[0]();
  assert.deepStrictEqual(await pending, { keepGoing: false });
  assert.deepStrictEqual(await svc.handle({ op: 'next', myUid: '9' }, 1), { stop: 'lock' });
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '9' }, 2)).ok, true);
});

test('report 触发连续失败自动暂停：立即释放执行权，继续后旧执行器不能接着跑', async () => {
  const { svc } = setup();
  const streak = Array.from({ length: Q.FAIL_STREAK }, (_, i) => String(i + 1));
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(...streak, 999), source: 's' }, 1);
  await svc.handle({ op: 'claim', myUid: '9' }, 1);
  let last;
  for (const uid of streak) {   // 连续 FAIL_STREAK 个不同的人被微博拒绝 → 暂停
    await svc.handle({ op: 'next', myUid: '9' }, 1);
    last = await svc.handle({ op: 'report', myUid: '9', uid, result: 'fail' }, 1);
  }
  assert.strictEqual(last.state.pause.code, 'fails');
  await svc.handle({ op: 'resume', myUid: '9' }, 2);
  assert.deepStrictEqual(await svc.handle({ op: 'next', myUid: '9' }, 1), { stop: 'lock' });
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '9' }, 2)).ok, true);
});

test('report 让队列跑空转 idle：释放执行权，之后新入队由新一次 claim 开跑', async () => {
  const { svc } = setup();
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1), source: 's' }, 1);
  await svc.handle({ op: 'claim', myUid: '9' }, 1);
  await svc.handle({ op: 'next', myUid: '9' }, 1);
  const rep = await svc.handle({ op: 'report', myUid: '9', uid: '1', result: 'ok' }, 1);
  assert.strictEqual(rep.state.status, 'idle');
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(2), source: 's' }, 2);
  assert.deepStrictEqual(await svc.handle({ op: 'next', myUid: '9' }, 1), { stop: 'lock' });
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '9' }, 2)).ok, true);
});

test('store.set 失败时 pause 仍立即生效：执行器 sleep 回 false、next 得 not-running', async () => {
  const { store, svc } = setup();
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1, 2), source: 's' }, 1);
  await svc.handle({ op: 'claim', myUid: '9' }, 1);
  store.set = async () => { throw new Error('QUOTA_BYTES quota exceeded'); };
  const p = await svc.handle({ op: 'pause', myUid: '9' }, 2);
  assert.strictEqual(p.state.status, 'paused');
  assert.strictEqual(p.state.pause.code, 'user');
  assert.match(p.persistError, /QUOTA_BYTES/);
  assert.deepStrictEqual(await svc.handle({ op: 'sleep', myUid: '9', ms: 1000 }, 1), { keepGoing: false });
  assert.deepStrictEqual(await svc.handle({ op: 'next', myUid: '9' }, 1), { stop: 'not-running' });
  assert.strictEqual((await svc.handle({ op: 'get', myUid: '9' }, 1)).state.status, 'paused');
});

test('store.set 失败时 autoPause 仍立即生效并释放执行权', async () => {
  const { store, svc } = setup();
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1, 2), source: 's' }, 1);
  await svc.handle({ op: 'claim', myUid: '9' }, 1);
  store.set = async () => { throw new Error('QUOTA_BYTES quota exceeded'); };
  const a = await svc.handle({ op: 'autoPause', myUid: '9', code: 'ratelimited' }, 1);
  assert.strictEqual(a.state.pause.code, 'ratelimited');
  assert.ok(a.persistError);
  assert.deepStrictEqual(await svc.handle({ op: 'next', myUid: '9' }, 1), { stop: 'not-running' });
  assert.deepStrictEqual(await svc.handle({ op: 'sleep', myUid: '9', ms: 1000 }, 1), { keepGoing: false });
});

test('store.set 失败时 clear 仍立即生效：执行器取不到人', async () => {
  const { store, svc } = setup();
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1, 2), source: 's' }, 1);
  await svc.handle({ op: 'claim', myUid: '9' }, 1);
  store.set = async () => { throw new Error('QUOTA_BYTES quota exceeded'); };
  const c = await svc.handle({ op: 'clear', myUid: '9' }, 2);
  assert.deepStrictEqual(c.state.items, []);
  assert.ok(c.persistError);
  assert.deepStrictEqual(await svc.handle({ op: 'next', myUid: '9' }, 1), { stop: 'empty' });
  assert.deepStrictEqual(await svc.handle({ op: 'sleep', myUid: '9', ms: 1000 }, 1), { keepGoing: false });
});

// ── 看板计划 Task 2：提交后回调 onCommit（任务记录旁路，不改变队列语义）─────────────

function setupCommit(onCommitImpl) {
  const store = memStore();
  const now = clock();
  const calls = [];
  const onCommit = (evt) => { calls.push(evt); if (onCommitImpl) return onCommitImpl(evt); };
  const svc = createQueueService({ store, now, sleep: async () => {}, onCommit });
  return { store, now, calls, svc };
}

test('onCommit：enqueue/report/clear/requeueFailed/pause 各调用一次，带 before/after', async () => {
  const { store, calls, svc } = setupCommit();
  const enqMsg = { op: 'enqueue', myUid: '9', entries: ents(1, 2), source: 's', task: { kind: 'follows', targetUid: '7' } };
  await svc.handle(enqMsg, 1);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].op, 'enqueue');
  assert.strictEqual(calls[0].myUid, '9');
  assert.strictEqual(calls[0].msg, enqMsg);                       // 原消息原样转入（含 task 字段）
  assert.strictEqual(calls[0].before.items.length, 0);
  assert.deepStrictEqual(calls[0].after.items.map((i) => i.uid), ['1', '2']);
  // 回调时状态已落盘：after 与存储一致
  assert.deepStrictEqual(store.data[KEY].items.map((i) => i.uid), ['1', '2']);

  await svc.handle({ op: 'claim', myUid: '9' }, 1);
  await svc.handle({ op: 'next', myUid: '9' }, 1);
  await svc.handle({ op: 'report', myUid: '9', uid: '1', result: 'fail' }, 1);
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(calls[1].op, 'report');
  assert.strictEqual(calls[1].msg.uid, '1');
  assert.deepStrictEqual(calls[1].before.items.map((i) => i.uid), ['1', '2']);
  assert.deepStrictEqual(calls[1].after.items.map((i) => i.uid), ['2']);
  assert.deepStrictEqual(calls[1].after.failed.map((f) => f.uid), ['1']);

  await svc.handle({ op: 'requeueFailed', myUid: '9' }, -1);
  assert.strictEqual(calls.length, 3);
  assert.strictEqual(calls[2].op, 'requeueFailed');
  assert.deepStrictEqual(calls[2].before.failed.map((f) => f.uid), ['1']);
  assert.deepStrictEqual(calls[2].after.items.map((i) => i.uid), ['2', '1']);
  assert.deepStrictEqual(calls[2].after.failed, []);

  await svc.handle({ op: 'pause', myUid: '9' }, -1);
  assert.strictEqual(calls.length, 4);
  assert.strictEqual(calls[3].op, 'pause');
  assert.strictEqual(calls[3].before.status, 'running');
  assert.strictEqual(calls[3].after.status, 'paused');

  await svc.handle({ op: 'clear', myUid: '9' }, 1);
  assert.strictEqual(calls.length, 5);
  assert.strictEqual(calls[4].op, 'clear');
  assert.strictEqual(calls[4].before.items.length, 2);
  assert.strictEqual(calls[4].after.items.length, 0);

  // 回复也随事件交出，与 handle 的返回一致
  assert.strictEqual(calls[0].reply.added, 2);
  assert.deepStrictEqual(calls.map((c) => c.op), ['enqueue', 'report', 'requeueFailed', 'pause', 'clear']);
});

test('onCommit：resume 与 autoPause 也在提交后调用', async () => {
  const { calls, svc } = setupCommit();
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1), source: 's' }, 1);
  await svc.handle({ op: 'autoPause', myUid: '9', code: 'ratelimited' }, 1);
  await svc.handle({ op: 'resume', myUid: '9' }, -1);
  assert.deepStrictEqual(calls.map((c) => c.op), ['enqueue', 'autoPause', 'resume']);
  assert.strictEqual(calls[2].before.status, 'paused');
  assert.strictEqual(calls[2].after.status, 'running');
  // 未知的 autoPause 原因不提交，不回调
  await svc.handle({ op: 'autoPause', myUid: '9', code: 'nope' }, 1);
  assert.strictEqual(calls.length, 3);
});

test('onCommit：get/claim/next/sleep 与被忽略的 report 不调用', async () => {
  const { calls, svc } = setupCommit();
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1, 2), source: 's' }, 1);
  calls.length = 0;
  await svc.handle({ op: 'get', myUid: '9' }, 1);
  await svc.handle({ op: 'claim', myUid: '9' }, 1);
  await svc.handle({ op: 'next', myUid: '9' }, 1);
  await svc.handle({ op: 'sleep', myUid: '9', ms: 1000 }, 1);
  // 不在队头的 uid：applyResult 返回原对象，不提交
  const ignored = await svc.handle({ op: 'report', myUid: '9', uid: '2', result: 'ok' }, 1);
  assert.deepStrictEqual(ignored.state.items.map((i) => i.uid), ['1', '2']);
  // 未知结果：同样忽略
  await svc.handle({ op: 'report', myUid: '9', uid: '1', result: 'weird' }, 1);
  // 非持有者上报被拒
  await svc.handle({ op: 'report', myUid: '9', uid: '1', result: 'ok' }, 2);
  assert.strictEqual(calls.length, 0);
});

test('onCommit：store.set 失败时 commit 不回调；commitStop（pause）照样回调', async () => {
  const { store, calls, svc } = setupCommit();
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1), source: 's' }, 1);
  calls.length = 0;
  store.set = async () => { throw new Error('quota'); };
  const r = await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(2), source: 's' }, 1);
  assert.ok(r.error);
  assert.strictEqual(calls.length, 0);                              // 内存未前进，不通知
  const p = await svc.handle({ op: 'pause', myUid: '9' }, 1);
  assert.ok(p.persistError);
  assert.strictEqual(calls.length, 1);                              // 内存已停，照样通知
  assert.strictEqual(calls[0].op, 'pause');
  assert.strictEqual(calls[0].after.status, 'paused');
});

test('onCommit 抛错不影响队列回复', async () => {
  const warned = [];
  const origWarn = console.warn;
  console.warn = (...a) => { warned.push(a); };
  try {
    const { store, svc } = setupCommit(() => { throw new Error('x'); });
    const r = await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1), source: 's' }, 1);
    assert.strictEqual(r.added, 1);
    assert.strictEqual(r.error, undefined);
    assert.deepStrictEqual(store.data[KEY].items.map((i) => i.uid), ['1']);
    // 后续操作照常
    const g = await svc.handle({ op: 'get', myUid: '9' }, 1);
    assert.deepStrictEqual(g.state.items.map((i) => i.uid), ['1']);
    const p = await svc.handle({ op: 'pause', myUid: '9' }, 1);
    assert.strictEqual(p.state.status, 'paused');
    assert.strictEqual(p.error, undefined);
    assert.ok(warned.length >= 2);
  } finally {
    console.warn = origWarn;
  }
});

test('onCommit 返回被拒绝的 promise：只告警，回复不变', async () => {
  const warned = [];
  const origWarn = console.warn;
  console.warn = (...a) => { warned.push(a); };
  try {
    const { svc } = setupCommit(() => Promise.reject(new Error('async-x')));
    const r = await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1), source: 's' }, 1);
    assert.strictEqual(r.added, 1);
    await new Promise((res) => setImmediate(res));
    assert.strictEqual(warned.length, 1);
  } finally {
    console.warn = origWarn;
  }
});

test('onCommit：在串行链内按提交顺序调用（并发 enqueue）', async () => {
  const store = memStore();
  const rawSet = store.set;
  const log = [];
  store.set = async function (o) {
    // 在调用时（而非完成时）记录：链外通知的变异里，第二次落盘会在第一次 onCommit 之前就开始
    log.push('set:' + o[KEY].items.map((i) => i.uid).join(','));
    await new Promise((r) => setTimeout(r, 5));
    return rawSet.call(this, o);
  };
  const calls = [];
  const svc = createQueueService({
    store, now: clock(), sleep: async () => {},
    onCommit: (e) => { log.push('onCommit:' + e.msg.source); calls.push(e); },
  });
  await Promise.all([
    svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1, 2), source: 'a' }, 1),
    svc.handle({ op: 'enqueue', myUid: '9', entries: ents(3), source: 'b' }, 2),
  ]);
  assert.deepStrictEqual(calls.map((c) => c.msg.source), ['a', 'b']);
  // 「在链内」：第二次落盘开始之前，第一次的 onCommit 必须已经调用（严格交替）
  assert.deepStrictEqual(log, ['set:1,2', 'onCommit:a', 'set:1,2,3', 'onCommit:b']);
  // 第二次的 before 就是第一次的 after
  assert.strictEqual(calls[1].before, calls[0].after);
});

test('report：没收到回应（transient）第 1 次排到队尾，onCommit 收到的仍是 transient（任务记录不动）；第 2 次进失败列表时是 fail，并带 detail', async () => {
  const evts = [];
  const store = memStore();
  const svc = createQueueService({ store, now: () => 1000, sleep: async () => {}, onCommit: (e) => { evts.push(e); } });
  await svc.handle({ op: 'enqueue', myUid: '9', entries: [{ uid: '1' }, { uid: '2' }], source: 's' }, 1);
  await svc.handle({ op: 'claim', myUid: '9' }, 1);
  const first = await svc.handle({ op: 'report', myUid: '9', uid: '1', result: 'transient', detail: '没收到微博的回应' }, 1);
  assert.deepStrictEqual(first.state.items.map((i) => i.uid), ['2', '1']);
  assert.deepStrictEqual(first.state.failed, []);
  // 同一个人迟到的重复上报：已不在队头，被忽略、不提交
  await svc.handle({ op: 'report', myUid: '9', uid: '1', result: 'transient', detail: '没收到微博的回应' }, 1);
  await svc.handle({ op: 'report', myUid: '9', uid: '2', result: 'ok' }, 1);
  const last = await svc.handle({ op: 'report', myUid: '9', uid: '1', result: 'transient', detail: '没收到微博的回应' }, 1);
  assert.deepStrictEqual(last.state.items, []);
  assert.strictEqual(last.state.failed[0].reason, '没收到微博的回应');
  const reports = evts.filter((e) => e.op === 'report');
  assert.deepStrictEqual(reports.map((e) => [e.msg.uid, e.msg.result]), [['1', 'transient'], ['2', 'ok'], ['1', 'fail']]);
  assert.strictEqual(reports[2].msg.detail, '没收到微博的回应');
});

test('旧数据没有 batch：读出后补成当前剩余人数；空队列不补', async () => {
  const { store, svc } = setup();
  store.data.wb_queue_8 = {
    items: [
      { uid: '1', label: 'a', source: 's', addedAt: 1 },
      { uid: '2', label: 'b', source: 's', addedAt: 1 },
      { uid: '3', label: 'c', source: 's', addedAt: 1 },
    ],
    status: 'paused', pause: { code: 'user', at: 1 },
  };
  store.data.wb_queue_9 = { items: [] };
  const r8 = await svc.handle({ op: 'get', myUid: '8' }, 1);
  assert.deepStrictEqual(r8.state.batch, { total: 3 });
  assert.strictEqual(r8.state.items.length, 3);
  assert.strictEqual(r8.state.status, 'paused');
  const r9 = await svc.handle({ op: 'get', myUid: '9' }, 1);
  assert.strictEqual('batch' in r9.state, false);
});

test('存储里合法的 batch 原样读回（后台重启不把分母缩成剩余人数）', async () => {
  const { store, svc } = setup();
  store.data.wb_queue_8 = {
    items: [
      { uid: '1', label: 'a', source: 's', addedAt: 1 },
      { uid: '2', label: 'b', source: 's', addedAt: 1 },
    ],
    status: 'running', pause: null, batch: { total: 5 },
  };
  const r = await svc.handle({ op: 'get', myUid: '8' }, 1);
  assert.deepStrictEqual(r.state.batch, { total: 5 });
});

test('存储里不合法的 batch（负数 / 字符串 / NaN / Infinity）按剩余人数补', async () => {
  // 不经 JSON 往返的 store：NaN / Infinity 原样交给 reviveState（JSON 往返会把它们变成 null）
  const data = {
    wb_queue_1: { items: ents(1, 2), batch: { total: -1 } },
    wb_queue_2: { items: ents(1, 2, 3), batch: { total: '3' } },
    wb_queue_3: { items: ents(1), batch: { total: NaN } },
    wb_queue_4: { items: ents(1, 2), batch: { total: Infinity } },
  };
  const store = { get: async (k) => (k in data ? { [k]: data[k] } : {}), set: async () => {} };
  const svc = createQueueService({ store, now: () => 1, sleep: async () => {} });
  const expected = { 1: 2, 2: 3, 3: 1, 4: 2 };
  for (const [uid, n] of Object.entries(expected)) {
    const r = await svc.handle({ op: 'get', myUid: uid }, 1);
    assert.deepStrictEqual(r.state.batch, { total: n }, `wb_queue_${uid}`);
  }
});

test('claim：自动重试时间没到 → 不给执行权；到点 → 自动恢复并给执行权，状态落盘', async () => {
  let t = 1000;
  const store = memStore();
  const svc = createQueueService({ store, now: () => t, sleep: async () => {} });
  await svc.handle({ op: 'enqueue', myUid: '9', entries: [{ uid: '1' }, { uid: '2' }], source: 's' }, 1);
  await svc.handle({ op: 'claim', myUid: '9' }, 1);
  await svc.handle({ op: 'autoPause', myUid: '9', code: 'ratelimited' }, 1);
  t += 10 * 60 * 1000 - 1;
  assert.strictEqual((await svc.handle({ op: 'claim', myUid: '9' }, 1)).ok, false);
  assert.strictEqual((await svc.handle({ op: 'get', myUid: '9' }, 1)).state.status, 'paused');   // get 不触发恢复
  t += 1;
  const c = await svc.handle({ op: 'claim', myUid: '9' }, 1);
  assert.strictEqual(c.ok, true);
  assert.strictEqual(c.state.status, 'running');
  assert.strictEqual(c.state.autoRetries, 1);
  assert.strictEqual(store.db ? store.db.wb_queue_9.status : (await store.get('wb_queue_9')).wb_queue_9.status, 'running');
});

// ── 2026-12-19 合入 main（auto-retry）：服务层的 batch 与 main 的新字段 ──
test('合入 main：main 形状的旧存储（有 autoRetries / recent / pause.retryAt，没有 batch）读出后补 batch，main 字段原样', async () => {
  const { store, svc } = setup();
  store.data.wb_queue_8 = {
    items: [{ uid: '1', label: 'a', source: 's', addedAt: 1 }, { uid: '2', label: 'b', source: 's', addedAt: 1 }],
    status: 'paused', pause: { code: 'ratelimited', at: 1, retryAt: 600001 },
    counts: { done: 3, already: 0, failed: 0, skipped: 0, gone: 2 },
    failed: [], consecutiveFail: 0, trial: { sent: 5, passed: false },
    recent: [0, 2, 2], recentReq: [0], goneOk: false, autoRetries: 1, autoLog: [5], lastError: null,   // recentReq：旧版字段，读出时丢弃
  };
  const r = (await svc.handle({ op: 'get', myUid: '8' }, 1)).state;
  assert.deepStrictEqual(r.batch, { total: 2 });
  assert.deepStrictEqual(r.pause, { code: 'ratelimited', at: 1, retryAt: 600001 });
  assert.deepStrictEqual([r.autoRetries, r.autoLog, r.recent, r.counts.gone], [1, [5], [0, 2, 2], 2]);
});

test('合入 main：claim 到点自动恢复时落盘的 batch 与剩余名单不变', async () => {
  const { store, now, svc } = setup();
  await svc.handle({ op: 'enqueue', myUid: '9', entries: ents(1, 2, 3), source: 's' }, 1);
  await svc.handle({ op: 'claim', myUid: '9' }, 1);
  await svc.handle({ op: 'next', myUid: '9' }, 1);
  await svc.handle({ op: 'report', myUid: '9', uid: '1', result: 'ok' }, 1);
  await svc.handle({ op: 'autoPause', myUid: '9', code: 'ratelimited' }, 1);
  const paused = store.data[KEY];
  assert.strictEqual(paused.status, 'paused');
  assert.deepStrictEqual(paused.batch, { total: 3 });
  now.t = paused.pause.retryAt;
  const c = await svc.handle({ op: 'claim', myUid: '9' }, 2);
  assert.strictEqual(c.ok, true);
  assert.strictEqual(store.data[KEY].status, 'running');
  assert.deepStrictEqual(store.data[KEY].batch, { total: 3 });
  assert.deepStrictEqual(store.data[KEY].items.map((i) => i.uid), ['2', '3']);
});

// ── 2026-12-20："不再尝试"名单（wb_skip_${myUid}）与按人拿掉（drop）─────────────────
// 用户原话：「之前失败的人就不要再拉了，只要失败一次就直接跳过，把这个人从任务里面删掉，不要再有这个人了」。
const SKIP = 'wb_skip_9';
const U = { myUid: '9' };
// 失败默认按"针对这个人的拒绝"上报（personal，实测形态是 HTTP 400）；要测不分人的失败传 personal=false
async function runOne(svc, uid, result, detail, personal) {
  await svc.handle({ op: 'claim', ...U }, 1);
  const n = await svc.handle({ op: 'next', ...U }, 1);
  assert.strictEqual(n.item && n.item.uid, String(uid), `队头应是 ${uid}`);
  const msg = { op: 'report', ...U, uid: String(uid), result, detail };
  if (result === 'fail' && personal !== false) msg.personal = true;
  return svc.handle(msg, 1);
}

test('不再尝试：失败 / 账号不存在的人记进 wb_skip；之后入队（哪怕清空过）都跳过他们，回复带 skipped', async () => {
  const { store, svc, now } = setup();
  await svc.handle({ op: 'enqueue', ...U, entries: ents(1, 2, 3), source: 's' }, 1);
  await runOne(svc, 1, 'fail', 'HTTP 400');
  assert.strictEqual(store.data[SKIP], undefined, '刚失败时还没定论：要等后面有人成功才记');
  await runOne(svc, 2, 'gone', '用户不存在');
  assert.deepStrictEqual(store.data[SKIP], { 2: { at: now(), k: 'g' } }, '账号不存在（已过对照检查）当场记');
  await runOne(svc, 3, 'ok');
  assert.deepStrictEqual(store.data[SKIP], { 1: { at: now(), k: 'f' }, 2: { at: now(), k: 'g' } });
  assert.ok(store.data[KEY].failed.every((f) => !('streak' in f)), '记进名单后失败条目上的标记已摘掉');
  await svc.handle({ op: 'clear', ...U }, 1);
  assert.deepStrictEqual(Object.keys(store.data[SKIP]).sort(), ['1', '2'], '清空不清"不再尝试"名单');
  const r = await svc.handle({ op: 'enqueue', ...U, entries: ents(1, 2, 3, 4), source: 's2' }, 1);
  assert.strictEqual(r.added, 2);
  assert.strictEqual(r.skipped, 2);
  assert.deepStrictEqual(r.state.items.map((i) => i.uid), ['3', '4']);
});

test('不再尝试：后台重启（内存丢失）后仍然记得', async () => {
  const { store, now, sleep, svc } = setup();
  await svc.handle({ op: 'enqueue', ...U, entries: ents(1, 2), source: 's' }, 1);
  await runOne(svc, 1, 'gone', '用户不存在');
  await runOne(svc, 2, 'ok');
  const svc2 = createQueueService({ store, now, sleep });
  const r = await svc2.handle({ op: 'enqueue', ...U, entries: ents(1, 5), source: 's' }, 1);
  assert.strictEqual(r.skipped, 1);
  assert.deepStrictEqual(r.state.items.map((i) => i.uid), ['5']);
});

test('不再尝试：被跳过的人不会出现在给任务记录的入队消息里（onCommit 看到的 entries 已剔除），重复的人仍在', async () => {
  const store = memStore(); const now = clock();
  const events = [];
  const svc = createQueueService({ store, now, sleep: async () => {}, onCommit: (e) => events.push(e) });
  await svc.handle({ op: 'enqueue', ...U, entries: ents(1, 2), source: 's' }, 1);
  await runOne(svc, 1, 'fail');
  events.length = 0;
  await svc.handle({ op: 'enqueue', ...U, entries: ents(1, 2, 3), source: 's2' }, 1);
  assert.strictEqual(events.length, 1);
  assert.deepStrictEqual(events[0].msg.entries.map((x) => x.uid), ['2', '3'], '1 被跳过；2 是重复，照旧交给任务记录判断');
  assert.strictEqual(events[0].reply.skipped, 1);
  assert.deepStrictEqual(events[0].msg.skipped, [{ uid: '1', status: 'failed' }], '附上被跳过的人和该记成的状态');
  // 账号不存在的人被跳过时标 gone
  await runOne(svc, 2, 'gone');
  await runOne(svc, 3, 'ok');
  events.length = 0;
  await svc.handle({ op: 'enqueue', ...U, entries: ents(2, 4), source: 's3' }, 1);
  assert.deepStrictEqual(events[0].msg.skipped, [{ uid: '2', status: 'gone' }]);
  assert.deepStrictEqual(events[0].msg.entries.map((x) => x.uid), ['4']);
});

test('不再尝试：没收到回应的人永远不记——第 1 次只是排到队尾；第 2 次仍没回应进了失败列表，之后有人成功也不记（没收到回应谈不上针对个人）', async () => {
  const { store, svc } = setup();
  await svc.handle({ op: 'enqueue', ...U, entries: ents(1, 2, 3, 4), source: 's' }, 1);
  await runOne(svc, 1, 'transient');                         // 队列：2 3 4 1
  await runOne(svc, 2, 'ok');
  await runOne(svc, 3, 'transient');                         // 队列：4 1 3
  await runOne(svc, 4, 'ok');
  const rep = await runOne(svc, 1, 'transient');             // 1 第 2 次没回应 → 失败列表
  assert.deepStrictEqual(rep.state.failed.map((f) => f.uid), ['1']);
  await runOne(svc, 3, 'ok');
  assert.strictEqual(store.data[SKIP], undefined);
  // 留在失败列表里的他，新一批照样不带回来
  assert.strictEqual((await svc.handle({ op: 'enqueue', ...U, entries: ents(1), source: 's2' }, 1)).skipped, 1);
});

test('不再尝试：连续 30 人失败触发整体暂停，这一串人不记进名单——继续之后有人成功也不补记（多半是登录失效 / 断网，不是他们的问题）', async () => {
  const { store, svc } = setup();
  const ids = Array.from({ length: 40 }, (_, i) => 100 + i);
  await svc.handle({ op: 'enqueue', ...U, entries: ents(...ids), source: 's' }, 1);
  await runOne(svc, 100, 'ok');
  let rep;
  for (let i = 1; i <= Q.FAIL_STREAK; i++) rep = await runOne(svc, 100 + i, 'fail', 'HTTP 403');
  assert.strictEqual(rep.state.pause.code, 'fails');
  assert.strictEqual(store.data[SKIP], undefined);
  assert.strictEqual(rep.state.failed.length, Q.FAIL_STREAK, '他们在失败列表里（可手动重新入队）');
  // 在失败列表里的人照样不会被新一批带回来
  const again = await svc.handle({ op: 'enqueue', ...U, entries: ents(101, 102), source: 's2' }, 1);
  assert.strictEqual(again.added, 0);
  assert.strictEqual(again.skipped, 2);
  // 用户重新登录后点继续，下一个人成功：之前那一串不补记
  await svc.handle({ op: 'resume', ...U }, 1);
  await runOne(svc, 100 + Q.FAIL_STREAK + 1, 'ok');
  assert.strictEqual(store.data[SKIP], undefined, '继续之前的失败不因为继续之后的成功而记进名单');
  // 清空之后（失败列表没了），他们可以被重新入队——没被永久拉进"不再尝试"
  await svc.handle({ op: 'clear', ...U }, 1);
  const fresh = await svc.handle({ op: 'enqueue', ...U, entries: ents(101, 102), source: 's3' }, 1);
  assert.strictEqual(fresh.added, 2);
});

test('不再尝试：用户中途点暂停（登录失效，才失败了 5 个）→ 在途的上报照收，但这几个人都不记；继续后有人成功也不补记', async () => {
  const { store, svc } = setup();
  await svc.handle({ op: 'enqueue', ...U, entries: ents(1, 2, 3, 4, 5, 6, 7), source: 's' }, 1);
  for (const u of [1, 2, 3, 4]) await runOne(svc, u, 'fail', 'HTTP 403');
  await svc.handle({ op: 'claim', ...U }, 1);
  await svc.handle({ op: 'next', ...U }, 1);                 // 5 正在发请求
  await svc.handle({ op: 'pause', ...U }, 1);                // 用户点暂停
  const rep = await svc.handle({ op: 'report', ...U, uid: '5', result: 'fail', detail: 'HTTP 400', personal: true }, 1);   // 在途的失败上报到达
  assert.strictEqual(rep.state.failed.length, 5);
  assert.strictEqual(store.data[SKIP], undefined);
  await svc.handle({ op: 'resume', ...U }, 1);
  await runOne(svc, 6, 'ok');
  assert.strictEqual(store.data[SKIP], undefined);
  await svc.handle({ op: 'clear', ...U }, 1);
  assert.strictEqual((await svc.handle({ op: 'enqueue', ...U, entries: ents(1, 2, 3, 4, 5), source: 's2' }, 1)).added, 5, '清空后这 5 个人还能再拉');
});

test('不再尝试：夹着"没收到回应"的整体暂停不会把更早、已定论的失败者从名单里拿掉（对抗审查 edade45 第 1 条）', async () => {
  const { store, svc } = setup();
  const ids = Array.from({ length: 80 }, (_, i) => 100 + i);
  await svc.handle({ op: 'enqueue', ...U, entries: ents(...ids), source: 's' }, 1);
  for (let i = 0; i < 10; i++) await runOne(svc, 100 + i, 'fail', 'HTTP 400');   // 10 个真失败
  await runOne(svc, 110, 'ok');                                                  // 有人成功 → 这 10 个记进名单
  assert.strictEqual(Object.keys(store.data[SKIP]).length, 10);
  let rep;
  for (let i = 0; i < Q.FAIL_STREAK; i++) rep = await runOne(svc, 111 + i, 'transient');   // 断网：30 人排到队尾
  assert.strictEqual(rep.state.pause.code, 'fails');
  assert.strictEqual(Object.keys(store.data[SKIP]).length, 10, '那 10 个真失败者还在名单里');
  // 取消 / 清空之后，他们也不会被新一批带回来
  await svc.handle({ op: 'clear', ...U }, 1);
  const again = await svc.handle({ op: 'enqueue', ...U, entries: ents(100, 101, 102), source: 's2' }, 1);
  assert.strictEqual(again.added, 0);
  assert.strictEqual(again.skipped, 3);
});

test('不再尝试：零星失败（后面有人成功）的人留在名单里；之后触发的整体暂停不影响他', async () => {
  const { store, svc } = setup();
  const ids = Array.from({ length: 50 }, (_, i) => 100 + i);
  await svc.handle({ op: 'enqueue', ...U, entries: ents(...ids), source: 's' }, 1);
  await runOne(svc, 100, 'fail');                            // 零星失败
  await runOne(svc, 101, 'ok');                              // 有人成功：上面那个是他自己的问题
  for (let i = 0; i < Q.FAIL_STREAK; i++) await runOne(svc, 102 + i, 'fail');
  assert.deepStrictEqual(Object.keys(store.data[SKIP]), ['100']);
});

test('不再尝试：手动「失败的重新入队」把这些人从名单里拿掉（用户明确要再试）；再失败、之后有人成功会重新记上', async () => {
  const { store, svc } = setup();
  await svc.handle({ op: 'enqueue', ...U, entries: ents(1, 2, 3), source: 's' }, 1);
  await runOne(svc, 1, 'fail');
  await runOne(svc, 2, 'gone');
  await runOne(svc, 3, 'ok');
  assert.deepStrictEqual(Object.keys(store.data[SKIP]).sort(), ['1', '2']);
  const r = await svc.handle({ op: 'requeueFailed', ...U }, 1);
  assert.deepStrictEqual(r.state.items.map((i) => i.uid), ['1']);
  assert.deepStrictEqual(Object.keys(store.data[SKIP]), ['2'], '只拿掉被重新入队的人，账号不存在的人不动');
  await svc.handle({ op: 'enqueue', ...U, entries: ents(4), source: 's' }, 1);
  await runOne(svc, 1, 'fail');
  await runOne(svc, 4, 'ok');
  assert.deepStrictEqual(Object.keys(store.data[SKIP]).sort(), ['1', '2']);
});

test('不再尝试：条目 30 天后过期；写入时顺手清掉过期的', async () => {
  const { store, svc, now } = setup();
  await svc.handle({ op: 'enqueue', ...U, entries: ents(1, 2), source: 's' }, 1);
  await runOne(svc, 1, 'gone');
  await runOne(svc, 2, 'ok');
  now.advance(Q.SKIP_TTL_MS - 1);
  assert.strictEqual((await svc.handle({ op: 'enqueue', ...U, entries: ents(1), source: 's' }, 1)).skipped, 1, '差 1 毫秒没过期');
  now.advance(2);
  const r = await svc.handle({ op: 'enqueue', ...U, entries: ents(1, 3), source: 's' }, 1);
  assert.strictEqual(r.skipped, 0);
  assert.deepStrictEqual(r.state.items.map((i) => i.uid), ['1', '3']);
  await runOne(svc, 1, 'ok');
  await runOne(svc, 3, 'gone');
  assert.deepStrictEqual(Object.keys(store.data[SKIP]), ['3'], '过期的 1 在这次写入时被清掉');
});

test('不再尝试：名单损坏（不是对象 / 值不是数字）当成没有，不让入队崩；名单写失败只告警，不影响上报与队列', async () => {
  const { store, svc } = setup();
  store.data[SKIP] = ['1', '2'];
  const r = await svc.handle({ op: 'enqueue', ...U, entries: ents(1, 2), source: 's' }, 1);
  assert.strictEqual(r.added, 2);
  const h2 = setup();
  h2.store.data[SKIP] = { 1: 'abc', 2: null, 3: { at: Infinity, k: 'g' }, 4: 12345, 5: { k: 'g' } };
  assert.strictEqual((await h2.svc.handle({ op: 'enqueue', ...U, entries: ents(1, 2, 3), source: 's' }, 1)).added, 3);

  const h3 = setup();
  await h3.svc.handle({ op: 'enqueue', ...U, entries: ents(1, 2), source: 's' }, 1);
  const origSet = h3.store.set.bind(h3.store);
  h3.store.set = async (o) => { if (SKIP in o) throw new Error('QUOTA_BYTES'); return origSet(o); };
  const origWarn = console.warn; console.warn = () => {};
  let warned = 0; console.warn = () => { warned++; };
  try {
    const rep = await runOne(h3.svc, 1, 'gone');
    assert.strictEqual(rep.error, undefined);
    assert.deepStrictEqual(rep.state.items.map((i) => i.uid), ['2']);
    assert.strictEqual(h3.store.data[KEY].counts.gone, 1, '队列状态照常落盘');
    assert.ok(warned >= 1, '写失败要告警');
  } finally { console.warn = origWarn; }

  // 名单读失败：入队照常进行，一个人都不跳过
  const h4 = setup();
  h4.store.data[SKIP] = { 1: { at: h4.now(), k: 'g' } };
  const origGet = h4.store.get.bind(h4.store);
  h4.store.get = async (k) => { if (k === SKIP) throw new Error('storage broken'); return origGet(k); };
  console.warn = () => {};
  try {
    const r4 = await h4.svc.handle({ op: 'enqueue', ...U, entries: ents(1, 2), source: 's' }, 1);
    assert.strictEqual(r4.error, undefined);
    assert.strictEqual(r4.added, 2);
    assert.strictEqual(r4.skipped, 0);
  } finally { console.warn = origWarn; }
});

test('不再尝试：不同账号各有各的名单', async () => {
  const { store, svc } = setup();
  await svc.handle({ op: 'enqueue', ...U, entries: ents(1), source: 's' }, 1);
  await runOne(svc, 1, 'gone');
  const r = await svc.handle({ op: 'enqueue', myUid: '8', entries: ents(1), source: 's' }, 2);
  assert.strictEqual(r.added, 1);
  assert.strictEqual(store.data.wb_skip_8, undefined);
});

test('drop：把指定的人从队列与失败列表拿掉并落盘；回复带人数；通知 onCommit；不记进"不再尝试"', async () => {
  const store = memStore(); const now = clock();
  const events = [];
  const svc = createQueueService({ store, now, sleep: async () => {}, onCommit: (e) => events.push(e) });
  await svc.handle({ op: 'enqueue', ...U, entries: ents(1, 2, 3, 4), source: 's' }, 1);
  await runOne(svc, 1, 'fail');
  events.length = 0;
  const r = await svc.handle({ op: 'drop', ...U, uids: ['1', '3', '99'] }, -1);
  assert.strictEqual(r.removed, 1);
  assert.strictEqual(r.removedFailed, 1);
  assert.deepStrictEqual(r.state.items.map((i) => i.uid), ['2', '4']);
  assert.deepStrictEqual(store.data[KEY].items.map((i) => i.uid), ['2', '4']);
  assert.deepStrictEqual(store.data[KEY].failed, []);
  assert.deepStrictEqual(events.map((e) => e.op), ['drop']);
  // 被取消的失败者记进"不再尝试"（看板的确认框说的是「失败的 N 人不再处理」）；被拿掉的排队者不记（之后可补拉）
  assert.deepStrictEqual(store.data[SKIP], { 1: { at: now(), k: 'f' } });
  await svc.handle({ op: 'clear', ...U }, -1);
  const back = await svc.handle({ op: 'enqueue', ...U, entries: ents(1, 3), source: 's9' }, 1);
  assert.deepStrictEqual([back.added, back.skipped], [1, 1], '取消后失败的 1 不再回来，被拿掉的排队者 3 可以再入队');
  await svc.handle({ op: 'drop', ...U, uids: ['3'] }, -1);
  // 没命中任何人：不落盘、不通知
  events.length = 0; const sets = store.sets;
  const none = await svc.handle({ op: 'drop', ...U, uids: ['77'] }, -1);
  assert.strictEqual(none.removed, 0);
  assert.strictEqual(store.sets, sets);
  assert.deepStrictEqual(events, []);
});

test('drop：队头正在拉的人被拿掉 → 他的上报被忽略，执行器接着拿到新的队头；拿空则本次运行结束', async () => {
  const { svc, store } = setup();
  await svc.handle({ op: 'enqueue', ...U, entries: ents(1, 2), source: 's' }, 1);
  await svc.handle({ op: 'claim', ...U }, 1);
  assert.strictEqual((await svc.handle({ op: 'next', ...U }, 1)).item.uid, '1');
  await svc.handle({ op: 'drop', ...U, uids: ['1'] }, -1);
  const rep = await svc.handle({ op: 'report', ...U, uid: '1', result: 'ok' }, 1);
  assert.strictEqual(rep.state.counts.done, 0, '已不在队头的人：上报不计数');
  assert.strictEqual((await svc.handle({ op: 'next', ...U }, 1)).item.uid, '2');
  await svc.handle({ op: 'drop', ...U, uids: ['2'] }, -1);
  assert.strictEqual(store.data[KEY].status, 'idle');
  assert.deepStrictEqual(await svc.handle({ op: 'next', ...U }, 1), { stop: 'empty' });
});

test('drop：暂停中的队列拿空后仍是暂停；uids 不是数组 → 什么都不做', async () => {
  const { svc } = setup();
  await svc.handle({ op: 'enqueue', ...U, entries: ents(1), source: 's' }, 1);
  await svc.handle({ op: 'pause', ...U }, 1);
  const r = await svc.handle({ op: 'drop', ...U, uids: ['1'] }, -1);
  assert.strictEqual(r.state.status, 'paused');
  const bad = await svc.handle({ op: 'drop', ...U, uids: '1' }, -1);
  assert.strictEqual(bad.removed, 0);
});


test('不再尝试：名单超过上限时丢最旧的、留最新的（上限可注入，默认 SKIP_MAX）', async () => {
  assert.strictEqual(Q.SKIP_MAX, 5000);
  const store = memStore(); const now = clock();
  const svc = createQueueService({ store, now, sleep: async () => {}, skipMax: 3 });
  await svc.handle({ op: 'enqueue', ...U, entries: ents(1, 2, 3, 4, 5), source: 's' }, 1);
  for (const u of [1, 2, 3, 4, 5]) { now.advance(1000); await runOne(svc, u, 'gone'); }
  assert.deepStrictEqual(Object.keys(store.data[SKIP]).sort(), ['3', '4', '5']);
});

test('enqueue：消息里夹带的 skipped 一律不读（只有队列服务自己算出来的才交给任务记录）', async () => {
  const store = memStore(); const now = clock();
  const events = [];
  const svc = createQueueService({ store, now, sleep: async () => {}, onCommit: (e) => events.push(e) });
  await svc.handle({ op: 'enqueue', ...U, entries: ents(1), source: 's', skipped: [{ uid: '7', status: 'gone' }] }, 1);
  assert.strictEqual(events.length, 1);
  assert.strictEqual('skipped' in events[0].msg, false);
});


test('不再尝试：不分人的失败（登录失效 403、微博 5xx 等，上报不带 personal）之后即使有人成功也不记——只留在失败列表里', async () => {
  const { store, svc } = setup();
  await svc.handle({ op: 'enqueue', ...U, entries: ents(1, 2, 3, 4), source: 's' }, 1);
  await runOne(svc, 1, 'fail', '接口返回 HTTP 403', false);
  await runOne(svc, 2, 'fail', '接口返回 HTTP 400');          // 针对个人的
  await runOne(svc, 3, 'fail', '接口返回 HTTP 502', false);
  await runOne(svc, 4, 'ok');
  assert.deepStrictEqual(Object.keys(store.data[SKIP]), ['2']);
  assert.deepStrictEqual(store.data[KEY].failed.map((f) => f.uid), ['1', '2', '3']);
  // personal 只认严格的 true（消息里别的真值不算）
  const h = setup();
  await h.svc.handle({ op: 'enqueue', ...U, entries: ents(1, 2), source: 's' }, 1);
  await h.svc.handle({ op: 'claim', ...U }, 1);
  await h.svc.handle({ op: 'report', ...U, uid: '1', result: 'fail', personal: 'true' }, 1);
  await runOne(h.svc, 2, 'ok');
  assert.strictEqual(h.store.data[SKIP], undefined);
});

test('不再尝试：重复拉黑成功（already）同样算"有人成功"，把此前针对个人的失败者记上', async () => {
  const { store, svc } = setup();
  await svc.handle({ op: 'enqueue', ...U, entries: ents(1, 2), source: 's' }, 1);
  await runOne(svc, 1, 'fail', '接口返回 HTTP 400');
  await runOne(svc, 2, 'already');
  assert.deepStrictEqual(Object.keys(store.data[SKIP]), ['1']);
});

test('不再尝试：已记成账号不存在（g）的条目不会被后来的失败结算或取消任务改写成 f，记入时刻也不动', async () => {
  const { store, svc, now } = setup();
  await svc.handle({ op: 'enqueue', ...U, entries: ents(1, 2), source: 's' }, 1);
  await runOne(svc, 1, 'gone');
  const at = now();
  now.advance(5000);
  // 构造：同一个人又出现在失败列表里（例如名单读失败那次入队放进来的）
  const st = store.data[KEY];
  st.failed.push({ uid: '1', label: '', source: 's', addedAt: 1, failedAt: 2, streak: true });
  await store.set({ [KEY]: st });
  const svc2 = createQueueService({ store, now, sleep: async () => {} });
  await runOne(svc2, 2, 'ok');                               // 结算：1 带标记
  assert.deepStrictEqual(store.data[SKIP], { 1: { at, k: 'g' } });
  await svc2.handle({ op: 'drop', ...U, uids: ['1'] }, -1);  // 取消：1 在失败列表里
  assert.deepStrictEqual(store.data[SKIP], { 1: { at, k: 'g' } });
});
