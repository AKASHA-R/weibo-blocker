'use strict';
const test = require('node:test');
const assert = require('node:assert');
const T = require('../tasklog.js');
const Q = require('../queue.js');

const task = { kind: 'follows', targetUid: 8100000003, targetName: '示例博主乙', title: '@示例博主乙 的关注',
  totalCount: 2840, fetchedCount: 192, excludedWhitelist: 1, excludedBlocked: 0 };
const taskB = { kind: 'likers', postId: 'Qrs1', targetUid: '123', targetName: '博主', title: '@博主 的一条微博',
  totalCount: 500, fetchedCount: 180, excludedWhitelist: 0, excludedBlocked: 2 };
const A_ID = 'follows:8100000003';
const B_ID = 'likers:Qrs1';
const ent = (...u) => u.map((uid) => ({ uid, label: 'n' + uid }));
const deepCopy = (o) => JSON.parse(JSON.stringify(o));

// 依次执行入队，返回 { index, peopleByTask }
function enq(index, peopleByTask, t, entries, inQueueBefore, now) {
  const id = T.taskIdFor(t, 's');
  const r = T.recordEnqueue(index, peopleByTask[id] || {}, { task: t, source: 's', entries, inQueueBefore }, now);
  return { index: r.index, peopleByTask: { ...peopleByTask, [r.taskId]: r.people }, r };
}

test('taskIdFor：关注/点赞/旧消息', () => {
  assert.strictEqual(T.taskIdFor(task, 's'), 'follows:8100000003');
  assert.strictEqual(T.taskIdFor({ kind: 'likers', postId: 'Qrs1' }, 's'), 'likers:Qrs1');
  assert.strictEqual(T.taskIdFor(null, '@X 的关注'), 'source:@X 的关注');
  // 任务信息不完整（缺 targetUid / postId）时退回 source，不生成 'follows:' 这种空 id
  assert.strictEqual(T.taskIdFor({ kind: 'follows' }, 'src'), 'source:src');
  assert.strictEqual(T.taskIdFor({ kind: 'likers' }, 'src'), 'source:src');
  assert.strictEqual(T.taskIdFor({ kind: 'follows', targetUid: ' 42 ' }, 'src'), 'follows:42');
});

test('emptyIndex：每次返回新对象', () => {
  const a = T.emptyIndex();
  assert.deepStrictEqual(a, { tasks: [], owner: {} });
  a.owner.x = 1;
  assert.deepStrictEqual(T.emptyIndex(), { tasks: [], owner: {} });
});

test('recordEnqueue：新任务，人员 queued，owner 登记', () => {
  const r = T.recordEnqueue(T.emptyIndex(), {}, { task, source: 's', entries: ent('1', 2), inQueueBefore: [] }, 100);
  assert.strictEqual(r.taskId, 'follows:8100000003');
  assert.deepStrictEqual(r.people['2'], { label: 'n2', status: 'queued', at: 100 });
  assert.deepStrictEqual(r.index.owner, { 1: r.taskId, 2: r.taskId });
  assert.strictEqual(r.index.tasks[0].createdAt, 100);
  assert.strictEqual(r.index.tasks[0].fetchedCount, 192);
  const m = r.index.tasks[0];
  assert.strictEqual(m.id, A_ID);
  assert.strictEqual(m.kind, 'follows');
  assert.strictEqual(m.title, '@示例博主乙 的关注');
  assert.strictEqual(m.targetUid, '8100000003');
  assert.strictEqual(m.targetName, '示例博主乙');
  assert.strictEqual(m.totalCount, 2840);
  assert.strictEqual(m.excludedWhitelist, 1);
  assert.strictEqual(m.excludedBlocked, 0);
  assert.strictEqual(m.updatedAt, 100);
});

test('recordEnqueue：没带任务信息的旧消息按 source 建任务', () => {
  const r = T.recordEnqueue(T.emptyIndex(), {}, { task: undefined, source: '@X 的关注', entries: ent('1'), inQueueBefore: [] }, 5);
  assert.strictEqual(r.taskId, 'source:@X 的关注');
  assert.strictEqual(r.index.tasks[0].kind, 'source');
  assert.strictEqual(r.index.tasks[0].title, '@X 的关注');
  assert.strictEqual(r.index.tasks[0].totalCount, null);
});

test('recordEnqueue：空 uid 丢弃、同批重复只记一次；全部无效时不建任务', () => {
  const r = T.recordEnqueue(T.emptyIndex(), {}, { task, source: 's',
    entries: [{ uid: '' }, { uid: null }, { uid: '1', label: 'a' }, { uid: 1, label: 'b' }], inQueueBefore: [] }, 1);
  assert.deepStrictEqual(Object.keys(r.people), ['1']);
  assert.strictEqual(r.people['1'].label, 'a');
  const idx = T.emptyIndex();
  const r2 = T.recordEnqueue(idx, {}, { task, source: 's', entries: [{ uid: '' }], inQueueBefore: [] }, 1);
  assert.strictEqual(r2.index.tasks.length, 0);
});

test('别的任务名下还在队列里的人记 dup，owner 不变', () => {
  let st = enq(T.emptyIndex(), {}, task, ent('1'), [], 10);
  st = enq(st.index, st.peopleByTask, taskB, ent('1', '3'), ['1'], 20);
  const B = st.peopleByTask[B_ID];
  assert.deepStrictEqual(B['1'], { label: 'n1', status: 'dup', at: 20 });
  assert.strictEqual(B['3'].status, 'queued');
  assert.strictEqual(st.index.owner['1'], A_ID);
  assert.strictEqual(st.index.owner['3'], B_ID);
  assert.strictEqual(st.index.tasks.length, 2);
});

test('同来源重抓不把自己的人改成 dup', () => {
  let st = enq(T.emptyIndex(), {}, task, ent('1', '2'), [], 10);
  st = enq(st.index, st.peopleByTask, { ...task, fetchedCount: 195, totalCount: null }, ent('1', '3'), ['1', '2'], 20);
  const A = st.peopleByTask[A_ID];
  assert.strictEqual(A['1'].status, 'queued');
  assert.strictEqual(A['1'].at, 10, '仍在排队的人不改时间戳');
  assert.strictEqual(A['2'].status, 'queued');
  assert.strictEqual(A['3'].status, 'queued');
  assert.strictEqual(st.index.tasks.length, 1);
  const m = st.index.tasks[0];
  assert.strictEqual(m.fetchedCount, 195);
  assert.strictEqual(m.totalCount, 2840, '新值为 null 时保留旧值');
  assert.strictEqual(m.createdAt, 10);
  assert.strictEqual(m.updatedAt, 20);
  assert.deepStrictEqual(st.index.owner, { 1: A_ID, 2: A_ID, 3: A_ID });
});

test('在队列里但 owner 里没有（看板上线前入队的）→ 认领为 queued', () => {
  const r = T.recordEnqueue(T.emptyIndex(), {}, { task, source: 's', entries: ent('7'), inQueueBefore: [7] }, 30);
  assert.deepStrictEqual(r.people['7'], { label: 'n7', status: 'queued', at: 30 });
  assert.strictEqual(r.index.owner['7'], A_ID);
});

test('recordEnqueue：别的任务里失败的人被本任务重新入队 → 归本任务，原任务记为 dup', () => {
  let st = enq(T.emptyIndex(), {}, taskB, ent('1'), [], 10);
  const rep = T.recordReport(st.index, st.peopleByTask[B_ID], '1', 'fail', 11);
  st = { index: rep.index, peopleByTask: { [B_ID]: rep.people } };
  assert.strictEqual(st.index.owner['1'], B_ID);
  // 队列 enqueue 会把失败列表里的人收回队列（不在 items 里，所以 inQueueBefore 不含他）
  st = enq(st.index, st.peopleByTask, task, ent('1'), [], 20);
  assert.strictEqual(st.peopleByTask[A_ID]['1'].status, 'queued');
  assert.strictEqual(st.index.owner['1'], A_ID);
  assert.deepStrictEqual(st.r.moved, { 1: B_ID });
});

test('recordEnqueue：本任务已拉黑的人此刻在别的任务名下排队 → 保留 done，不改成 dup', () => {
  let st = enq(T.emptyIndex(), {}, task, ent('1'), [], 10);
  const rep = T.recordReport(st.index, st.peopleByTask[A_ID], '1', 'ok', 11);
  st = { index: rep.index, peopleByTask: { [A_ID]: rep.people } };
  st = enq(st.index, st.peopleByTask, taskB, ent('1'), [], 12);           // B 把 1 又入队
  st = enq(st.index, st.peopleByTask, task, ent('1'), ['1'], 13);         // A 重抓
  assert.strictEqual(st.peopleByTask[A_ID]['1'].status, 'done');
  assert.strictEqual(st.index.owner['1'], B_ID);
});

test('recordReport：ok→done / already→already / skipped→skipped 并移出 owner；fail→failed 保留 owner；transient 不变', () => {
  const st = enq(T.emptyIndex(), {}, task, ent('1', '2', '3', '4', '5'), [], 10);
  const P = st.peopleByTask[A_ID];
  const cases = [['1', 'ok', 'done', false], ['2', 'already', 'already', false], ['3', 'skipped', 'skipped', false],
    ['4', 'fail', 'failed', true]];
  for (const [uid, result, status, keepOwner] of cases) {
    const r = T.recordReport(st.index, P, uid, result, 50);
    assert.deepStrictEqual(r.people[uid], { label: 'n' + uid, status, at: 50 }, result);
    assert.strictEqual(uid in r.index.owner, keepOwner, result);
    assert.strictEqual(r.index.tasks[0].updatedAt, 50);
  }
  const t = T.recordReport(st.index, P, '5', 'transient', 50);
  assert.strictEqual(t.people, P);
  assert.strictEqual(t.index, st.index);
  assert.deepStrictEqual(t.people['5'], { label: 'n5', status: 'queued', at: 10 });
  // 数字 uid 也能对上
  const n = T.recordReport(st.index, P, 1, 'ok', 60);
  assert.strictEqual(n.people['1'].status, 'done');
});

test('recordReport：uid 不在 owner 里时原样返回', () => {
  const st = enq(T.emptyIndex(), {}, task, ent('1'), [], 10);
  const P = st.peopleByTask[A_ID];
  const r = T.recordReport(st.index, P, '999', 'ok', 50);
  assert.strictEqual(r.index, st.index);
  assert.strictEqual(r.people, P);
  assert.strictEqual(T.ownerOf(st.index, '999'), null);
  assert.strictEqual(T.ownerOf(st.index, 1), A_ID);
});

test('recordClear：queued 改为 cleared；failed 保持 failed（失败过的人不再放回队列）；owner 清空，其余状态不动', () => {
  let st = enq(T.emptyIndex(), {}, task, ent('1', '2', '3', '4'), [], 10);
  st = enq(st.index, st.peopleByTask, taskB, ent('5', '1'), ['1', '2', '3', '4'], 11);   // B: 5 queued, 1 dup
  let r = T.recordReport(st.index, st.peopleByTask[A_ID], '1', 'ok', 12);
  st = { index: r.index, peopleByTask: { ...st.peopleByTask, [A_ID]: r.people } };
  r = T.recordReport(st.index, st.peopleByTask[A_ID], '2', 'fail', 13);
  st = { index: r.index, peopleByTask: { ...st.peopleByTask, [A_ID]: r.people } };
  const c = T.recordClear(st.index, st.peopleByTask, 99);
  const A = c.peopleByTask[A_ID], B = c.peopleByTask[B_ID];
  assert.deepStrictEqual(c.index.owner, {});
  assert.strictEqual(A['1'].status, 'done');
  assert.strictEqual(A['1'].at, 12);
  assert.deepStrictEqual(A['2'], { label: 'n2', status: 'failed', at: 13 });
  assert.deepStrictEqual(A['3'], { label: 'n3', status: 'cleared', at: 99 });
  assert.strictEqual(A['4'].status, 'cleared');
  assert.strictEqual(B['5'].status, 'cleared');
  assert.strictEqual(B['1'].status, 'dup');
  assert.strictEqual(c.index.tasks.length, 2);
  assert.ok(c.index.tasks.every((m) => m.updatedAt === 99));
});

test('recordRequeue：指定 uid 由 failed 改回 queued，owner 保留', () => {
  let st = enq(T.emptyIndex(), {}, task, ent('1', '2', '3'), [], 10);
  for (const uid of ['1', '2']) {
    const r = T.recordReport(st.index, st.peopleByTask[A_ID], uid, 'fail', 20);
    st = { index: r.index, peopleByTask: { [A_ID]: r.people } };
  }
  const q = T.recordRequeue(st.index, st.peopleByTask, ['1', 999], 30);
  const A = q.peopleByTask[A_ID];
  assert.deepStrictEqual(A['1'], { label: 'n1', status: 'queued', at: 30 });
  assert.strictEqual(A['2'].status, 'failed', '未被收回的失败者不变');
  assert.strictEqual(A['3'].status, 'queued');
  assert.strictEqual(A['3'].at, 10);
  assert.deepStrictEqual(q.index.owner, { 1: A_ID, 2: A_ID, 3: A_ID });
  assert.strictEqual(q.index.tasks[0].updatedAt, 30);
});

test('removeTask 只看仍在队列里的 queued', () => {
  let st = enq(T.emptyIndex(), {}, task, ent('1'), [], 10);
  st = enq(st.index, st.peopleByTask, taskB, ent('5'), ['1'], 11);
  // A 有 '1' queued 但 queueItemUids=[] → removed:true，tasks 与 owner 中 A 的条目都删除
  const ok = T.removeTask(st.index, A_ID, []);
  assert.strictEqual(ok.removed, true);
  assert.deepStrictEqual(ok.index.tasks.map((m) => m.id), [B_ID]);
  assert.deepStrictEqual(ok.index.owner, { 5: B_ID });
  // A 有 '1' queued 且 queueItemUids=['1'] → removed:false，reason 为非空中文
  const no = T.removeTask(st.index, A_ID, ['1']);
  assert.strictEqual(no.removed, false);
  assert.ok(typeof no.reason === 'string' && /[\u4e00-\u9fa5]/.test(no.reason));
  assert.strictEqual(no.index, st.index);
  // 数字 uid 的队列也能对上
  assert.strictEqual(T.removeTask(st.index, A_ID, [1]).removed, false);
  // 别的任务的人在队列里不挡本任务
  assert.strictEqual(T.removeTask(st.index, A_ID, ['5']).removed, true);
  // 不存在的任务
  const none = T.removeTask(st.index, 'follows:0', []);
  assert.strictEqual(none.removed, false);
  assert.ok(none.reason);
});

test('纯函数：不修改入参', () => {
  let st = enq(T.emptyIndex(), {}, task, ent('1', '2', '3'), [], 10);
  st = enq(st.index, st.peopleByTask, taskB, ent('4', '1'), ['1', '2', '3'], 11);
  const r1 = T.recordReport(st.index, st.peopleByTask[A_ID], '2', 'fail', 12);
  st = { index: r1.index, peopleByTask: { ...st.peopleByTask, [A_ID]: r1.people } };
  const snapIndex = deepCopy(st.index);
  const snapPeople = deepCopy(st.peopleByTask);
  const snapTask = deepCopy(task);
  const entries = ent('1', '5');
  const snapEntries = deepCopy(entries);
  const inQ = ['1', '3', '4'];

  T.recordEnqueue(st.index, st.peopleByTask[A_ID], { task, source: 's', entries, inQueueBefore: inQ }, 20);
  T.recordEnqueue(st.index, st.peopleByTask[B_ID], { task: taskB, source: 's', entries, inQueueBefore: inQ }, 20);
  T.recordReport(st.index, st.peopleByTask[A_ID], '1', 'ok', 20);
  T.recordReport(st.index, st.peopleByTask[A_ID], '3', 'fail', 20);
  T.recordClear(st.index, st.peopleByTask, 20);
  T.recordRequeue(st.index, st.peopleByTask, ['2'], 20);
  T.removeTask(st.index, A_ID, []);

  assert.deepStrictEqual(st.index, snapIndex);
  assert.deepStrictEqual(st.peopleByTask, snapPeople);
  assert.deepStrictEqual(task, snapTask);
  assert.deepStrictEqual(entries, snapEntries);
  assert.deepStrictEqual(inQ, ['1', '3', '4']);
});

// ── createTaskLog ─────────────────────────────────────────

// 内存版 store，形状同 chrome.storage.local：get(字符串|数组) -> {[k]: v}
function memStore() {
  const data = {};
  return {
    data,
    sets: 0,
    async get(keys) {
      const out = {};
      for (const k of [].concat(keys)) if (k in data) out[k] = JSON.parse(JSON.stringify(data[k]));
      return out;
    },
    async set(o) { this.sets++; for (const k of Object.keys(o)) data[k] = JSON.parse(JSON.stringify(o[k])); },
    async remove(keys) { for (const k of [].concat(keys)) delete data[k]; },
  };
}
const IDX = 'wb_tasks_9';
const PK = (id) => `wb_task_9_${id}`;

// 用 queue.js 的纯函数构造一次 enqueue 提交的 before/after
function qEnqueue(before, t, entries, source = 's') {
  const after = Q.enqueue(before, entries, source, 1).state;
  return { evt: { op: 'enqueue', myUid: '9', msg: { op: 'enqueue', myUid: '9', task: t, source, entries }, before, after }, after };
}
function qReport(before, uid, result) {
  const after = Q.applyResult(before, uid, result, 2);
  return { evt: { op: 'report', myUid: '9', msg: { op: 'report', myUid: '9', uid, result }, before, after }, after };
}

test('createTaskLog：enqueue→report 两次提交后，存储里索引与人员键正确（假 store）', async () => {
  const store = memStore();
  const warns = [];
  const log = T.createTaskLog({ store, warn: (...a) => warns.push(a) });
  let s = Q.emptyState();
  const e1 = qEnqueue(s, task, ent('1', '2')); s = e1.after;
  assert.strictEqual(log.onQueueCommit(e1.evt), undefined, 'onQueueCommit 同步返回');
  const r1 = qReport(s, '1', 'ok'); s = r1.after;
  log.onQueueCommit(r1.evt);
  await log.idle('9');
  assert.deepStrictEqual(warns, []);
  assert.deepStrictEqual(store.data[IDX].owner, { 2: A_ID });
  assert.strictEqual(store.data[IDX].tasks.length, 1);
  assert.strictEqual(store.data[IDX].tasks[0].id, A_ID);
  assert.strictEqual(store.data[PK(A_ID)].people['1'].status, 'done');
  assert.strictEqual(store.data[PK(A_ID)].people['2'].status, 'queued');

  // 第二个任务里同一个人 → dup；失败 → requeueFailed → queued；clear → cleared
  const e2 = qEnqueue(s, taskB, ent('2', '3')); s = e2.after;
  log.onQueueCommit(e2.evt);
  const r2 = qReport(s, '2', 'fail'); s = r2.after;
  log.onQueueCommit(r2.evt);
  const before = s; s = Q.requeueFailed(s, 3);
  log.onQueueCommit({ op: 'requeueFailed', myUid: '9', msg: { op: 'requeueFailed', myUid: '9' }, before, after: s });
  await log.idle();
  assert.strictEqual(store.data[PK(B_ID)].people['2'].status, 'dup');
  assert.strictEqual(store.data[PK(A_ID)].people['2'].status, 'queued');
  assert.strictEqual(store.data[IDX].owner['2'], A_ID);
  const b2 = s; s = Q.clearQueue(s);
  log.onQueueCommit({ op: 'clear', myUid: '9', msg: { op: 'clear', myUid: '9' }, before: b2, after: s });
  await log.idle('9');
  assert.deepStrictEqual(store.data[IDX].owner, {});
  assert.strictEqual(store.data[PK(A_ID)].people['2'].status, 'cleared');
  assert.strictEqual(store.data[PK(B_ID)].people['3'].status, 'cleared');
  assert.strictEqual(store.data[PK(A_ID)].people['1'].status, 'done');
  assert.deepStrictEqual(warns, []);
});

test('createTaskLog：别的任务失败的人被重新入队，原任务的人员键也改为 dup', async () => {
  const store = memStore();
  const log = T.createTaskLog({ store, warn: () => {} });
  let s = Q.emptyState();
  const e1 = qEnqueue(s, taskB, ent('1')); s = e1.after; log.onQueueCommit(e1.evt);
  const r1 = qReport(s, '1', 'fail'); s = r1.after; log.onQueueCommit(r1.evt);
  const e2 = qEnqueue(s, task, ent('1')); s = e2.after; log.onQueueCommit(e2.evt);
  await log.idle('9');
  assert.strictEqual(store.data[PK(B_ID)].people['1'].status, 'dup');
  assert.strictEqual(store.data[PK(A_ID)].people['1'].status, 'queued');
  assert.strictEqual(store.data[IDX].owner['1'], A_ID);
});

test('createTaskLog：store.set 抛错只调用 warn，不抛出', async () => {
  const store = memStore();
  const origSet = store.set;
  store.set = async () => { throw new Error('quota'); };
  const warns = [];
  const log = T.createTaskLog({ store, warn: (...a) => warns.push(a) });
  const e1 = qEnqueue(Q.emptyState(), task, ent('1'));
  assert.doesNotThrow(() => log.onQueueCommit(e1.evt));
  await log.idle('9');
  assert.strictEqual(warns.length, 1);
  assert.strictEqual(warns[0][0], '任务记录写入失败');
  // 链没有被卡死：之后的提交照常处理（store 恢复后能写入）
  store.set = origSet;
  log.onQueueCommit(e1.evt);
  await log.idle('9');
  assert.strictEqual(store.data[PK(A_ID)].people['1'].status, 'queued');
  // store.get 抛错同样只 warn
  store.get = async () => { throw new Error('gone'); };
  log.onQueueCommit(e1.evt);
  await log.idle('9');
  assert.strictEqual(warns.length, 2);
});

test('createTaskLog：op 为 pause/resume/autoPause/claim 时不写存储', async () => {
  const store = memStore();
  const log = T.createTaskLog({ store, warn: () => {} });
  const s = Q.enqueue(Q.emptyState(), ent('1'), 's', 1).state;
  for (const op of ['pause', 'resume', 'autoPause', 'claim', 'get', 'next', 'sleep']) {
    log.onQueueCommit({ op, myUid: '9', msg: { op, myUid: '9' }, before: s, after: s });
  }
  await log.idle();
  assert.strictEqual(store.sets, 0);
  assert.deepStrictEqual(store.data, {});
});

test('createTaskLog：myUid 为空时不写存储；不同账号键隔离', async () => {
  const store = memStore();
  const log = T.createTaskLog({ store, warn: () => {} });
  const e1 = qEnqueue(Q.emptyState(), task, ent('1'));
  log.onQueueCommit({ ...e1.evt, myUid: '' });
  log.onQueueCommit({ ...e1.evt, myUid: 77 });
  await log.idle();
  assert.deepStrictEqual(Object.keys(store.data).sort(), ['wb_task_77_' + A_ID, 'wb_tasks_77']);
});

test('createTaskLog.removeTask：队列里还有本任务的人时拒绝，否则删索引与人员键', async () => {
  const store = memStore();
  const log = T.createTaskLog({ store, warn: () => {} });
  let s = Q.emptyState();
  const e1 = qEnqueue(s, task, ent('1')); s = e1.after; log.onQueueCommit(e1.evt);
  const e2 = qEnqueue(s, taskB, ent('2')); s = e2.after; log.onQueueCommit(e2.evt);
  await log.idle('9');
  const no = await log.removeTask('9', A_ID, s);
  assert.strictEqual(no.removed, false);
  assert.ok(no.reason);
  assert.ok(store.data[PK(A_ID)]);
  const r = qReport(s, '1', 'ok'); s = r.after; log.onQueueCommit(r.evt);
  const yes = await log.removeTask(9, A_ID, s);
  assert.deepStrictEqual(yes, { removed: true });
  assert.ok(!(PK(A_ID) in store.data));
  assert.deepStrictEqual(store.data[IDX].tasks.map((m) => m.id), [B_ID]);
  assert.deepStrictEqual(store.data[IDX].owner, { 2: B_ID });
});

// ── 对抗审查补充 ─────────────────────────────────────────

// 照 background.js 的 store 包装：只有 get/set，没有 remove
function getSetOnlyStore() {
  const s = memStore();
  delete s.remove;
  return s;
}

test('createTaskLog：移除任务后同来源再入队，人员从空开始，不复活旧记录（store 无 remove）', async () => {
  const store = getSetOnlyStore();
  const warns = [];
  const log = T.createTaskLog({ store, warn: (...a) => warns.push(a) });
  let s = Q.emptyState();
  const e1 = qEnqueue(s, task, ent('1', '2', '3')); s = e1.after; log.onQueueCommit(e1.evt);
  for (const uid of ['1', '2', '3']) { const r = qReport(s, uid, 'ok'); s = r.after; log.onQueueCommit(r.evt); }
  await log.idle('9');
  const yes = await log.removeTask('9', A_ID, s);
  assert.strictEqual(yes.removed, true);
  assert.ok(warns.length >= 1, 'store 没有 remove 时要告警');
  const e2 = qEnqueue(s, task, ent('4')); s = e2.after; log.onQueueCommit(e2.evt);
  await log.idle('9');
  assert.deepStrictEqual(Object.keys(store.data[PK(A_ID)].people), ['4']);
  assert.strictEqual(store.data[IDX].tasks.length, 1);
});

test('recordEnqueue：已存在任务再入队且没带 title 时保留旧 title，不被 source 覆盖', () => {
  let st = enq(T.emptyIndex(), {}, task, ent('1'), [], 10);
  const r = T.recordEnqueue(st.index, st.peopleByTask[A_ID],
    { task: { kind: 'follows', targetUid: 8100000003 }, source: '旧来源串', entries: ent('2'), inQueueBefore: ['1'] }, 20);
  assert.strictEqual(r.index.tasks[0].title, '@示例博主乙 的关注');
});

test('uid 带空格/数字：entries、inQueueBefore、removeTask 的队列 uid 都过 normalizeUid', () => {
  // entries 带空格 → 人员键与 owner 都是 '7'
  const r = T.recordEnqueue(T.emptyIndex(), {}, { task, source: 's', entries: [{ uid: ' 7 ', label: 'a' }], inQueueBefore: [] }, 1);
  assert.deepStrictEqual(Object.keys(r.people), ['7']);
  assert.deepStrictEqual(r.index.owner, { 7: A_ID });
  // inQueueBefore 带空格：别的任务名下在队列里的 7 → dup
  const r2 = T.recordEnqueue(r.index, {}, { task: taskB, source: 's', entries: ent('7'), inQueueBefore: [' 7'] }, 2);
  assert.strictEqual(r2.people['7'].status, 'dup');
  assert.strictEqual(r2.index.owner['7'], A_ID);
  // removeTask 的队列 uid 带空格也能对上 → 拒绝移除
  assert.strictEqual(T.removeTask(r.index, A_ID, [' 7 ']).removed, false);
});

test('recordEnqueue：本任务 already 的人此刻在别的任务名下排队 → 保留 already，不改成 dup', () => {
  let st = enq(T.emptyIndex(), {}, task, ent('1'), [], 10);
  const rep = T.recordReport(st.index, st.peopleByTask[A_ID], '1', 'already', 11);
  st = { index: rep.index, peopleByTask: { [A_ID]: rep.people } };
  st = enq(st.index, st.peopleByTask, taskB, ent('1'), [], 12);
  st = enq(st.index, st.peopleByTask, task, ent('1'), ['1'], 13);
  assert.strictEqual(st.peopleByTask[A_ID]['1'].status, 'already');
});

test('createTaskLog.removeTask：store.set 抛错时解析为 removed:false 与非空 reason，不 reject', async () => {
  const store = memStore();
  const warns = [];
  const log = T.createTaskLog({ store, warn: (...a) => warns.push(a) });
  let s = Q.emptyState();
  const e1 = qEnqueue(s, task, ent('1')); s = e1.after; log.onQueueCommit(e1.evt);
  const r = qReport(s, '1', 'ok'); s = r.after; log.onQueueCommit(r.evt);
  await log.idle('9');
  store.set = async () => { throw new Error('quota'); };
  const res = await log.removeTask('9', A_ID, s);
  assert.strictEqual(res.removed, false);
  assert.ok(typeof res.reason === 'string' && res.reason.length > 0);
  assert.strictEqual(warns.length, 1);
  assert.ok(store.data[IDX].tasks.some((m) => m.id === A_ID), '写失败时索引不变');
});

test('removeTask：本任务还有失败的人（仍在队列失败列表里）时拒绝移除，提示先取消这个任务', () => {
  let s = enq(T.emptyIndex(), {}, task, ent('1', '2'), [], 1);
  let rep = T.recordReport(s.index, s.peopleByTask[A_ID], '1', 'fail', 2);
  rep = T.recordReport(rep.index, rep.people, '2', 'ok', 3);
  const r = T.removeTask(rep.index, A_ID, [], [' 1 ']);
  assert.strictEqual(r.removed, false);
  assert.match(r.reason, /失败/);
  assert.match(r.reason, /取消这个任务/);
  assert.doesNotMatch(r.reason, /重新入队/, '不再引导用户把失败的人放回队列');
  // 失败列表里已经没有他（例如被清空）时可以移除
  assert.strictEqual(T.removeTask(rep.index, A_ID, [], []).removed, true);
});

test('createTaskLog.removeTask：用队列状态的 failed 判断失败者', async () => {
  const data = {};
  const store = { get: async (k) => { const o = {}; for (const x of [].concat(k)) if (x in data) o[x] = data[x]; return o; },
    set: async (o) => { Object.assign(data, o); } };
  const log = T.createTaskLog({ store, warn: () => {} });
  let q = Q.emptyState();
  const e = Q.enqueue(q, ent('1'), 's', 1);
  log.onQueueCommit({ op: 'enqueue', myUid: '9', msg: { task, source: 's', entries: ent('1') }, before: q, after: e.state });
  const after = Q.applyResult(e.state, '1', 'fail', 2);
  log.onQueueCommit({ op: 'report', myUid: '9', msg: { uid: '1', result: 'fail' }, before: e.state, after });
  await log.idle('9');
  const r = await log.removeTask('9', A_ID, after);
  assert.strictEqual(r.removed, false);
  assert.match(r.reason, /失败/);
});

test('recordToday：ok/already 记入当日名单并去重，跨天重置，其他结果不记，不修改入参', () => {
  const t0 = new Date(2026, 11, 19, 9).getTime();
  const base = T.emptyIndex();
  let idx = T.recordToday(base, ' 7 ', 'ok', t0);
  assert.deepStrictEqual(base, { tasks: [], owner: {} });
  idx = T.recordToday(idx, 7, 'already', t0 + 1000);
  idx = T.recordToday(idx, '8', 'fail', t0 + 2000);
  idx = T.recordToday(idx, '9', 'skipped', t0 + 2000);
  assert.deepStrictEqual(idx.today, { day: new Date(2026, 11, 19).getTime(), uids: ['7'] });
  const next = T.recordToday(idx, '10', 'ok', new Date(2026, 11, 20, 0, 5).getTime());
  assert.deepStrictEqual(next.today, { day: new Date(2026, 11, 20).getTime(), uids: ['10'] });
});

test('当日名单随 recordEnqueue / removeTask 等操作保留', () => {
  const t0 = new Date(2026, 11, 19, 9).getTime();
  let idx = T.recordToday(T.emptyIndex(), '7', 'ok', t0);
  const r = T.recordEnqueue(idx, {}, { task, source: 's', entries: ent('1'), inQueueBefore: [] }, t0);
  assert.deepStrictEqual(r.index.today.uids, ['7']);
  const rm = T.removeTask(r.index, A_ID, [], []);
  assert.strictEqual(rm.removed, true);
  assert.deepStrictEqual(rm.index.today.uids, ['7']);
});

test('createTaskLog：不属于任何任务的人被拉黑也记入今日名单；移除任务后今日名单不变', async () => {
  const data = {};
  const store = { get: async (k) => { const o = {}; for (const x of [].concat(k)) if (x in data) o[x] = data[x]; return o; },
    set: async (o) => { Object.assign(data, o); }, remove: async (k) => { delete data[k]; } };
  const t0 = new Date(2026, 11, 19, 9).getTime();
  const log = T.createTaskLog({ store, warn: () => {}, now: () => t0 });
  const q0 = Q.emptyState();
  const q1 = Q.enqueue(q0, ent('1', '2'), 's', 1).state;
  log.onQueueCommit({ op: 'enqueue', myUid: '9', msg: { task, source: 's', entries: ent('1') }, before: q0, after: q1 });
  const q2 = Q.applyResult(q1, '1', 'ok', 2);
  log.onQueueCommit({ op: 'report', myUid: '9', msg: { uid: '1', result: 'ok' }, before: q1, after: q2 });
  const q3 = Q.applyResult(q2, '2', 'ok', 3);   // 2 不属于任何任务
  log.onQueueCommit({ op: 'report', myUid: '9', msg: { uid: '2', result: 'ok' }, before: q2, after: q3 });
  await log.idle('9');
  assert.deepStrictEqual(data.wb_tasks_9.today.uids.sort(), ['1', '2']);
  assert.strictEqual((await log.removeTask('9', A_ID, q3)).removed, true);
  assert.deepStrictEqual(data.wb_tasks_9.today.uids.sort(), ['1', '2']);
});

test('recordEnqueue：同来源再入队没带昵称时，不用空昵称与兜底标题覆盖已有昵称与标题', () => {
  const t1 = { kind: 'likers', postId: 'P', targetUid: '2002', targetName: '博主甲', title: '@博主甲 的一条微博' };
  const r1 = T.recordEnqueue(T.emptyIndex(), {}, { task: t1, source: 's', entries: ent('1'), inQueueBefore: [] }, 1);
  const t2 = { kind: 'likers', postId: 'P', targetUid: '2002', targetName: null, title: null, fetchedCount: 3 };
  const r2 = T.recordEnqueue(r1.index, r1.people, { task: t2, source: 's2', entries: ent('2'), inQueueBefore: ['1'] }, 2);
  const m = r2.index.tasks[0];
  assert.strictEqual(m.title, '@博主甲 的一条微博');
  assert.strictEqual(m.targetName, '博主甲');
  const t3 = { ...t2, targetName: '' };
  const r3 = T.recordEnqueue(r2.index, r2.people, { task: t3, source: 's3', entries: ent('3'), inQueueBefore: [] }, 3);
  assert.strictEqual(r3.index.tasks[0].targetName, '博主甲');
});

// ── 2026-12-19 补拉：取出一个任务里没拉成的人（spec §5.4）──
test('resumeCandidates：cleared / 记为 queued 但不在队列里的人入选；failed（失败过的人）与其余状态不选', () => {
  const index = { tasks: [{ id: A_ID, kind: 'follows', title: '@X 的关注', targetUid: '8100000003' }], owner: {} };
  const people = {
    1: { label: 'a', status: 'failed', at: 1 }, 2: { label: 'b', status: 'cleared', at: 1 },
    3: { label: 'c', status: 'queued', at: 1 }, 4: { label: 'd', status: 'queued', at: 1 },
    5: { label: 'e', status: 'done', at: 1 }, 6: { label: 'f', status: 'already', at: 1 },
    7: { label: 'g', status: 'skipped', at: 1 }, 8: { label: 'h', status: 'dup', at: 1 }, 9: { label: 'i', status: 'weird', at: 1 },
  };
  const r = T.resumeCandidates(index, people, A_ID, ['4']);          // 4 仍在队列里
  assert.deepStrictEqual(r.entries, [{ uid: '2', label: 'b' }, { uid: '3', label: 'c' }]);
  assert.strictEqual(r.meta.id, A_ID);
});

test('resumeCandidates：任务不存在 → error；人员为空 → entries 为空；不修改入参', () => {
  assert.deepStrictEqual(T.resumeCandidates(T.emptyIndex(), {}, A_ID, []), { error: '任务不存在或已被移除' });
  const index = { tasks: [{ id: A_ID, kind: 'follows', title: 't', targetUid: '1' }], owner: {} };
  const snap = deepCopy(index);
  assert.deepStrictEqual(T.resumeCandidates(index, null, A_ID, []).entries, []);
  assert.deepStrictEqual(index, snap);
});

test('resumeCandidates：队列 uid 过 normalizeUid；缺 label 给空串；返回的 meta 不是索引里的同一对象', () => {
  const index = { tasks: [{ id: A_ID, kind: 'follows', title: 't', targetUid: '1' }], owner: {} };
  const people = { 3: { status: 'queued', at: 1 }, 4: { label: 'd', status: 'queued', at: 1 } };
  const snapPeople = deepCopy(people);
  const q = [' 4 '];
  const r = T.resumeCandidates(index, people, A_ID, q);
  assert.deepStrictEqual(r.entries, [{ uid: '3', label: '' }]);
  assert.notStrictEqual(r.meta, index.tasks[0]);
  r.meta.title = 'changed';
  assert.strictEqual(index.tasks[0].title, 't');
  assert.deepStrictEqual(people, snapPeople);
  assert.deepStrictEqual(q, [' 4 ']);
  // 数字 uid 的队列也能对上
  assert.deepStrictEqual(T.resumeCandidates(index, people, A_ID, [4]).entries.map((e) => e.uid), ['3']);
});

test('resumeEnqueueArgs：三种任务都落回同一个任务 id', () => {
  const metas = [
    { id: 'follows:8100000003', kind: 'follows', title: '@示例 的关注', targetUid: '8100000003', targetName: '示例', postId: null },
    { id: 'likers:Qrs1', kind: 'likers', title: '@博主 的一条微博', targetUid: '123', targetName: '博主', postId: 'Qrs1' },
    { id: 'source:@X 的关注', kind: 'source', title: '@X 的关注', targetUid: null, targetName: null, postId: null },
  ];
  for (const m of metas) {
    const a = T.resumeEnqueueArgs(m);
    assert.strictEqual(T.taskIdFor(a.task, a.source), m.id, m.id);
  }
  assert.strictEqual(T.resumeEnqueueArgs(metas[2]).task, undefined);
  assert.strictEqual(T.resumeEnqueueArgs(metas[2]).source, '@X 的关注');
  assert.strictEqual(T.resumeEnqueueArgs(metas[0]).source, '@示例 的关注');
  // 计数字段不带，mergeMeta 才会保留旧值
  for (const k of ['totalCount', 'fetchedCount', 'excludedWhitelist', 'excludedBlocked']) {
    assert.strictEqual(k in T.resumeEnqueueArgs(metas[0]).task, false, k);
  }
});

test('补拉走一遍真实链路：入队 → 清空 → 取候选 → 再入队，人回到 queued 且 owner 归本任务，元数据计数不被改小', () => {
  let { index, peopleByTask } = enq(T.emptyIndex(), {}, task, ent('1', '2', '3'), [], 10);
  ({ index, peopleByTask } = T.recordClear(index, peopleByTask, 20));
  const c = T.resumeCandidates(index, peopleByTask[A_ID], A_ID, []);
  assert.deepStrictEqual(c.entries.map((x) => x.uid), ['1', '2', '3']);
  const a = T.resumeEnqueueArgs(c.meta);
  const r = T.recordEnqueue(index, peopleByTask[A_ID], { task: a.task, source: a.source, entries: c.entries, inQueueBefore: [] }, 30);
  assert.strictEqual(r.taskId, A_ID);
  assert.deepStrictEqual(Object.values(r.people).map((p) => p.status), ['queued', 'queued', 'queued']);
  assert.strictEqual(r.people['1'].label, 'n1');
  assert.strictEqual(T.ownerOf(r.index, '2'), A_ID);
  const m = r.index.tasks.find((x) => x.id === A_ID);
  assert.strictEqual(m.totalCount, 2840);
  assert.strictEqual(m.fetchedCount, 192);
});

test('服务 resumeCandidates：读存储、按队列状态判断待核对，不写存储', async () => {
  const store = memStore();
  store.data[IDX] = { tasks: [{ id: A_ID, kind: 'follows', title: '@X 的关注', targetUid: '8100000003' }],
    owner: { 1: A_ID, 2: A_ID, 3: A_ID } };
  store.data[PK(A_ID)] = { people: {
    1: { label: 'a', status: 'failed', at: 1 }, 2: { label: 'b', status: 'queued', at: 1 }, 3: { label: 'c', status: 'queued', at: 1 },
  } };
  const snap = deepCopy(store.data);
  const warns = [];
  const log = T.createTaskLog({ store, warn: (...a) => warns.push(a) });
  const r = await log.resumeCandidates(' 9 ', A_ID, { items: [{ uid: 3 }], failed: [{ uid: '1' }] });
  assert.deepStrictEqual(r.entries.map((e) => e.uid), ['2']);
  assert.deepStrictEqual(r.entries[0], { uid: '2', label: 'b' });
  assert.strictEqual(r.meta.id, A_ID);
  // 队列状态缺失时按空队列处理：3 也入选
  const r2 = await log.resumeCandidates('9', A_ID, null);
  assert.deepStrictEqual(r2.entries.map((e) => e.uid), ['2', '3']);
  // 任务不存在
  assert.deepStrictEqual(await log.resumeCandidates('9', B_ID, { items: [] }), { error: '任务不存在或已被移除' });
  // myUid 为空
  assert.deepStrictEqual(await log.resumeCandidates('', A_ID, { items: [] }), { error: 'myUid 为空' });
  assert.deepStrictEqual(await log.resumeCandidates(null, A_ID, { items: [] }), { error: 'myUid 为空' });
  assert.strictEqual(store.sets, 0);
  assert.deepStrictEqual(store.data, snap);
  assert.deepStrictEqual(warns, []);
  // 读存储抛错：回 error 并告警，不 reject
  store.get = async () => { throw new Error('gone'); };
  const bad = await log.resumeCandidates('9', A_ID, { items: [] });
  assert.match(bad.error, /^读取任务记录失败：/);
  assert.match(bad.error, /gone/);
  assert.strictEqual(warns.length, 1);
  assert.strictEqual(store.sets, 0);
});

test('recordReport：gone → 状态 gone 并移出 owner（看板归到「跳过」）', () => {
  const st = T.recordEnqueue(T.emptyIndex(), {}, { task: { kind: 'follows', targetUid: '9' }, source: 's', entries: [{ uid: '5', label: 'a' }], inQueueBefore: [] }, 1);
  const r = T.recordReport(st.index, st.people, '5', 'gone', 50);
  assert.strictEqual(r.people['5'].status, 'gone');
  assert.strictEqual(T.ownerOf(r.index, '5'), null);
});

// ── 2026-12-19 合入 main（auto-retry）：gone 不是补拉候选 ──
test('合入 main：resumeCandidates 不把 gone（账号不存在，已跳过）当候选；上报 gone 后再补拉也取不到他', () => {
  const index = { tasks: [{ id: A_ID, kind: 'follows', title: 't', targetUid: '8100000003' }], owner: {} };
  const people = { 1: { label: 'a', status: 'gone', at: 1 }, 2: { label: 'b', status: 'cleared', at: 1 } };
  assert.deepStrictEqual(T.resumeCandidates(index, people, A_ID, []).entries, [{ uid: '2', label: 'b' }]);

  const st = T.recordEnqueue(T.emptyIndex(), {}, { task: { kind: 'follows', targetUid: '8100000003' }, source: 's', entries: ent('5', '6'), inQueueBefore: [] }, 1);
  const r = T.recordReport(st.index, st.people, '5', 'gone', 2);
  const id = r.index.tasks[0].id;
  // 6 仍在队列里（不是候选）；5 是 gone（不是候选）
  assert.deepStrictEqual(T.resumeCandidates(r.index, r.people, id, ['6']).entries, []);
});


// ── 2026-12-20：失败的人不再回来 / 取消任务 ─────────────────────────
test('失败后清空再补拉：失败的人不回来（清空前他是 failed，清空后还是 failed，不是可补拉的 cleared）', () => {
  let st = enq(T.emptyIndex(), {}, task, ent('1', '2', '3'), [], 10);
  let r = T.recordReport(st.index, st.peopleByTask[A_ID], '1', 'fail', 11);
  const c = T.recordClear(r.index, { [A_ID]: r.people }, 20);
  assert.strictEqual(c.peopleByTask[A_ID]['1'].status, 'failed');
  assert.deepStrictEqual(T.resumeCandidates(c.index, c.peopleByTask[A_ID], A_ID, []).entries.map((x) => x.uid), ['2', '3']);
});

test('ownedUids：一个任务此刻负责的人（排队中的 + 失败的），不含已拉完 / 别的任务的人', () => {
  let st = enq(T.emptyIndex(), {}, task, ent('1', '2', '3'), [], 10);
  st = enq(st.index, st.peopleByTask, taskB, ent('5'), ['1', '2', '3'], 11);
  let r = T.recordReport(st.index, st.peopleByTask[A_ID], '1', 'ok', 12);
  r = T.recordReport(r.index, r.people, '2', 'fail', 13);
  assert.deepStrictEqual(T.ownedUids(r.index, A_ID).sort(), ['2', '3']);
  assert.deepStrictEqual(T.ownedUids(r.index, B_ID), ['5']);
  assert.deepStrictEqual(T.ownedUids(r.index, 'nope'), []);
  assert.deepStrictEqual(T.ownedUids(null, A_ID), []);
});

test('recordDrop：从队列拿掉的人 queued → cleared，从失败列表拿掉的人保持 failed；两类人的 owner 都删；别人不动；不改入参', () => {
  let st = enq(T.emptyIndex(), {}, task, ent('1', '2', '3', '4'), [], 10);
  st = enq(st.index, st.peopleByTask, taskB, ent('5'), ['1', '2', '3', '4'], 11);
  const r = T.recordReport(st.index, st.peopleByTask[A_ID], '1', 'fail', 12);
  const pbt = { ...st.peopleByTask, [A_ID]: r.people };
  const snap = deepCopy({ index: r.index, pbt });
  const d = T.recordDrop(r.index, pbt, [' 2 ', '3'], ['1'], 99);
  const A = d.peopleByTask[A_ID];
  assert.deepStrictEqual(A['2'], { label: 'n2', status: 'cleared', at: 99 });
  assert.deepStrictEqual(A['3'], { label: 'n3', status: 'cleared', at: 99 });
  assert.strictEqual(A['1'].status, 'failed');
  assert.strictEqual(A['1'].at, 12);
  assert.strictEqual(A['4'].status, 'queued');
  assert.deepStrictEqual(d.index.owner, { 4: A_ID, 5: B_ID });
  assert.deepStrictEqual(d.changed, [A_ID]);
  assert.strictEqual(d.index.tasks.find((m) => m.id === A_ID).updatedAt, 99);
  assert.strictEqual(d.peopleByTask[B_ID], pbt[B_ID], '没动的任务不拷贝');
  assert.deepStrictEqual({ index: r.index, pbt }, snap);
  // 没有 owner 的人 / 空名单：原样返回
  assert.strictEqual(T.recordDrop(r.index, pbt, ['77'], [], 99).index, r.index);
  assert.strictEqual(T.recordDrop(r.index, pbt, null, null, 99).index, r.index);
});

test('服务：队列 drop 提交后，任务记录把被拿掉的人改成 cleared / 保持 failed，并清 owner；ownedUids 读得到', async () => {
  const store = memStore();
  const warns = [];
  const log = T.createTaskLog({ store, warn: (...a) => warns.push(a), now: () => 50 });
  let s = Q.emptyState();
  const e1 = qEnqueue(s, task, ent('1', '2', '3')); s = e1.after;
  log.onQueueCommit(e1.evt);
  const r1 = qReport(s, '1', 'fail'); s = r1.after;
  log.onQueueCommit(r1.evt);
  await log.idle('9');
  assert.deepStrictEqual((await log.ownedUids('9', A_ID)).uids.sort(), ['1', '2', '3']);
  assert.deepStrictEqual(await log.ownedUids('9', 'nope'), { error: '任务不存在或已被移除' });
  assert.deepStrictEqual(await log.ownedUids('', A_ID), { error: 'myUid 为空' });
  const before = s;
  s = Q.dropUids(s, ['1', '2']).state;
  log.onQueueCommit({ op: 'drop', myUid: '9', msg: { op: 'drop', myUid: '9', uids: ['1', '2'] }, before, after: s });
  await log.idle('9');
  assert.deepStrictEqual(warns, []);
  const P = store.data[PK(A_ID)].people;
  assert.strictEqual(P['1'].status, 'failed');
  assert.strictEqual(P['2'].status, 'cleared');
  assert.strictEqual(P['3'].status, 'queued');
  assert.deepStrictEqual(store.data[IDX].owner, { 3: A_ID });
  assert.deepStrictEqual((await log.ownedUids('9', A_ID)).uids, ['3']);
});

test('recordEnqueue：入队时被跳过的人（之前失败过 / 账号不存在）——本任务里原本可补拉的记录改成对应状态，不再可补拉；没记录的人不新建', () => {
  const index = { tasks: [{ id: A_ID, kind: 'follows', title: '@X 的关注', targetUid: '8100000003', createdAt: 1, updatedAt: 1 }], owner: { 3: A_ID } };
  const people = {
    1: { label: 'a', status: 'cleared', at: 1 }, 2: { label: 'b', status: 'cleared', at: 1 },
    3: { label: 'c', status: 'queued', at: 1 },                 // 记为待拉但已不在队列里（待核对）
    4: { label: 'd', status: 'done', at: 1 },
  };
  const r = T.recordEnqueue(index, people, {
    task, source: 's', entries: [], inQueueBefore: [],
    skipped: [{ uid: '1', status: 'gone' }, { uid: ' 2 ', status: 'failed' }, { uid: '3', status: 'gone' },
      { uid: '4', status: 'gone' }, { uid: '5', status: 'gone' }, { uid: '6', status: 'weird' }, null],
  }, 50);
  assert.deepStrictEqual(r.people['1'], { label: 'a', status: 'gone', at: 50 });
  assert.deepStrictEqual(r.people['2'], { label: 'b', status: 'failed', at: 50 });
  assert.deepStrictEqual(r.people['3'], { label: 'c', status: 'gone', at: 50 });
  assert.deepStrictEqual(r.people['4'], { label: 'd', status: 'done', at: 1 }, '已拉黑的人不改');
  assert.strictEqual(r.people['5'], undefined, '没记录的人不新建');
  assert.strictEqual(r.people['6'], undefined);
  assert.deepStrictEqual(r.index.owner, {}, '待核对的 3 不再归这个任务负责');
  assert.deepStrictEqual(T.resumeCandidates(r.index, r.people, A_ID, []).entries, []);
  assert.strictEqual(people['1'].status, 'cleared', '不改入参');
});

test('recordEnqueue：仍在队列里的人即使出现在 skipped 里也不改（防御：队列说了算）', () => {
  let st = enq(T.emptyIndex(), {}, task, ent('1'), [], 10);
  const r = T.recordEnqueue(st.index, st.peopleByTask[A_ID], { task, source: 's', entries: [], inQueueBefore: ['1'], skipped: [{ uid: '1', status: 'gone' }] }, 20);
  assert.strictEqual(r.people['1'].status, 'queued');
  assert.strictEqual(r.index.owner['1'], A_ID);
});
