'use strict';
const test = require('node:test');
const assert = require('node:assert');
const V = require('../dashview.js');

// ── 构造工具 ────────────────────────────────────────────────
const NOW = new Date(2026, 11, 19, 14, 30).getTime();
const TODAY = new Date(2026, 11, 19).getTime();
const YESTERDAY = TODAY - 3600 * 1000;      // 昨天 23:00

// 队列状态：只用到 items / status / pause / failed
const Q = (uids, status, extra) => ({
  items: uids.map((uid) => ({ uid: String(uid), label: 'n' + uid, source: 's', addedAt: 1 })),
  status: status || (uids.length ? 'running' : 'idle'),
  pause: null,
  counts: { done: 0, already: 0, failed: 0, skipped: 0, gone: 0 },
  failed: [],
  consecutiveFail: 0,
  trial: { sent: 0, passed: false },
  ...(extra || {}),
});
const P = (status, at, label) => ({ label: label == null ? 'x' : label, status, at: at == null ? NOW : at });
const meta = (id, over) => ({
  id, kind: id.split(':')[0], title: '任务 ' + id, targetUid: null, targetName: null, postId: null,
  totalCount: null, fetchedCount: null, excludedWhitelist: 0, excludedBlocked: 0,
  createdAt: 1, updatedAt: 1, ...(over || {}),
});
const IDX = (...tasks) => ({ tasks, owner: {} });
const row = (sum, id) => sum.tasks.find((t) => t.id === id);

// ── 格式化 ─────────────────────────────────────────────────
test('formatCount / formatEta', () => {
  assert.strictEqual(V.formatCount(2840), '2,840');
  assert.strictEqual(V.formatCount(1834), '1,834');
  assert.strictEqual(V.formatCount(192), '192');
  assert.strictEqual(V.formatCount(0), '0');
  assert.strictEqual(V.formatCount(1234567), '1,234,567');
  assert.strictEqual(V.formatCount(1000), '1,000');
  assert.strictEqual(V.formatEta(0), '');
  assert.strictEqual(V.formatEta(1834), '约 31 分钟');
  assert.strictEqual(V.formatEta(30), '不到 1 分钟');
  assert.strictEqual(V.formatEta(60), '约 1 分钟');
  assert.strictEqual(V.formatEta(61), '约 2 分钟');
  assert.strictEqual(V.formatEta(3700), '约 1 小时 2 分钟');
});

test('formatEta：整小时与跨小时进位不出现「60 分钟」', () => {
  assert.strictEqual(V.formatEta(3600), '约 1 小时');
  assert.strictEqual(V.formatEta(7199), '约 2 小时');   // 119.98 分钟向上取整为 120 分钟
  assert.strictEqual(V.formatEta(7260), '约 2 小时 1 分钟');
});

test('todayStart：本地零点', () => {
  const n = new Date(2026, 11, 19, 14, 30).getTime();
  assert.strictEqual(V.todayStart(n), new Date(2026, 11, 19).getTime());
  assert.strictEqual(V.todayStart(new Date(2026, 11, 19).getTime()), new Date(2026, 11, 19).getTime());
  assert.strictEqual(V.todayStart(new Date(2026, 11, 19, 23, 59, 59, 999).getTime()), new Date(2026, 11, 19).getTime());
});

// ── 顶栏 ───────────────────────────────────────────────────
test('summarize：顶栏数字（剩余、今天已拉只算今天的 done/already、预计时间）', () => {
  const queue = Q(['1', '2', '3'], 'running', { failed: [{ uid: '9', label: 'n9', source: 's', at: 1 }, { uid: '8', label: '', source: 's', at: 1 }] });
  const index = IDX(meta('follows:100'), meta('likers:Qrs1'));
  const peopleByTask = {
    'follows:100': {
      1: P('queued'), 2: P('queued'),
      10: P('done', TODAY), 11: P('already', NOW), 12: P('done', YESTERDAY),
      13: P('skipped', NOW), 14: P('failed', NOW), 9: P('failed', NOW),
    },
    'likers:Qrs1': {
      3: P('queued'), 20: P('done', NOW - 60000), 21: P('already', YESTERDAY - 86400000),
      1: P('dup', NOW), 22: P('cleared', NOW), 8: P('failed', NOW),
    },
  };
  const s = V.summarize({ queue, index, peopleByTask, now: NOW });
  assert.strictEqual(s.status, 'running');
  assert.strictEqual(s.pauseText, '');
  assert.strictEqual(s.remaining, 3);
  assert.strictEqual(s.failedTotal, 2);
  // 今天：10(零点整)、11、20 → 3；12 与 21 是昨天及更早，dup/skipped/cleared/failed 不算
  assert.strictEqual(s.todayBlocked, 3);
  assert.strictEqual(s.etaText, '不到 1 分钟');
  assert.strictEqual(s.tasks.length, 2);
});

test('summarize：预计时间按剩余人数×1 秒；非运行状态不显示', () => {
  const uids = Array.from({ length: 1834 }, (_, i) => String(i + 1));
  const running = V.summarize({ queue: Q(uids, 'running'), index: IDX(), peopleByTask: {}, now: NOW });
  assert.strictEqual(running.etaText, '约 31 分钟');
  assert.strictEqual(running.remaining, 1834);
  const paused = V.summarize({ queue: Q(uids, 'paused', { pause: { code: 'user', at: 1 } }), index: IDX(), peopleByTask: {}, now: NOW });
  assert.strictEqual(paused.status, 'paused');
  assert.strictEqual(paused.etaText, '');
  assert.strictEqual(paused.pauseText, '已暂停');
});

test('summarize：队列或任务记录缺失（存储里还没有）时返回空闲、全零、空列表', () => {
  const s = V.summarize({ queue: undefined, index: undefined, peopleByTask: undefined, now: NOW });
  assert.deepStrictEqual(
    { status: s.status, pauseText: s.pauseText, remaining: s.remaining, todayBlocked: s.todayBlocked, etaText: s.etaText, failedTotal: s.failedTotal, tasks: s.tasks },
    { status: 'idle', pauseText: '', remaining: 0, todayBlocked: 0, etaText: '', failedTotal: 0, tasks: [] });
});

test('暂停文案逐字沿用 ui.js 的 QUEUE_PAUSE_TEXT', () => {
  const pt = (code) => V.summarize({ queue: Q(['1'], 'paused', { pause: { code, at: 1 } }), index: IDX(), peopleByTask: {}, now: NOW }).pauseText;
  assert.strictEqual(pt('user'), '已暂停');
  assert.strictEqual(pt('trial'), '首次试跑已满 300 人：请到微博抽查几个人是否真被拉黑、有无异常提示，没问题再点继续');
  assert.strictEqual(pt('ratelimited'), '触发微博限流，冷却后仍未恢复，已暂停');
  assert.strictEqual(pt('fails'), '失败的人太多（连续 3 人，或最近 10 人里 5 人），可能触发了风控或登录失效，已暂停');
  assert.strictEqual(pt('whitelist'), '白名单（我的关注）拉取失败，已暂停以防误伤');
});

test('未知暂停原因用「已暂停」', () => {
  const pt = (pause) => V.summarize({ queue: Q(['1'], 'paused', { pause }), index: IDX(), peopleByTask: {}, now: NOW }).pauseText;
  assert.strictEqual(pt({ code: 'somethingNew', at: 1 }), '已暂停');
  assert.strictEqual(pt({ code: 'toString', at: 1 }), '已暂停');   // 原型链上的键不能当成文案
  assert.strictEqual(pt(null), '已暂停');
});

// ── 任务状态 ───────────────────────────────────────────────
test('任务状态：队头属于本任务且运行中 → running；队列暂停 → paused；其余有 pending → waiting', () => {
  const index = IDX(meta('follows:A'), meta('follows:B'));
  const peopleByTask = {
    'follows:A': { 1: P('queued'), 2: P('queued'), 5: P('done') },
    // B 名下的 1 是 dup：队头 1 不属于 B 的 queued
    'follows:B': { 1: P('dup'), 3: P('queued') },
  };
  const run = V.summarize({ queue: Q(['1', '2', '3'], 'running'), index, peopleByTask, now: NOW });
  assert.strictEqual(row(run, 'follows:A').state, 'running');
  assert.strictEqual(row(run, 'follows:A').stateText, '进行中');
  assert.strictEqual(row(run, 'follows:B').state, 'waiting');
  assert.strictEqual(row(run, 'follows:B').stateText, '排队中');

  const pau = V.summarize({ queue: Q(['1', '2', '3'], 'paused', { pause: { code: 'user', at: 1 } }), index, peopleByTask, now: NOW });
  assert.strictEqual(row(pau, 'follows:A').state, 'paused');
  assert.strictEqual(row(pau, 'follows:A').stateText, '已暂停');
  assert.strictEqual(row(pau, 'follows:B').state, 'paused');

  // 队头属于 B 时 B 才是进行中
  const run2 = V.summarize({ queue: Q(['3', '1', '2'], 'running'), index, peopleByTask, now: NOW });
  assert.strictEqual(row(run2, 'follows:B').state, 'running');
  assert.strictEqual(row(run2, 'follows:A').state, 'waiting');
});

test('有失败时不显示已拉完', () => {
  const index = IDX(meta('follows:A'));
  const s = V.summarize({ queue: Q([]), index, peopleByTask: { 'follows:A': { 1: P('done'), 2: P('failed'), 3: P('cleared') } }, now: NOW });
  const r = row(s, 'follows:A');
  assert.strictEqual(r.pending, 0);
  assert.strictEqual(r.state, 'failed');           // 失败优先于清空
  assert.strictEqual(r.stateText, '有 1 人失败');
  assert.notStrictEqual(r.stateText, '可见部分已拉完');
});

test('清空过的任务 → cleared「已清空，N 人未拉」', () => {
  const index = IDX(meta('follows:A'));
  const s = V.summarize({ queue: Q([]), index, peopleByTask: { 'follows:A': { 1: P('done'), 2: P('cleared'), 3: P('cleared'), 4: P('skipped') } }, now: NOW });
  const r = row(s, 'follows:A');
  assert.strictEqual(r.state, 'cleared');
  assert.strictEqual(r.stateText, '已清空，2 人未拉');
  assert.strictEqual(r.cleared, 2);
});

test('全部处理完、无失败无清空 → done「可见部分已拉完」（skipped/dup 不挡）', () => {
  const index = IDX(meta('follows:A'));
  const s = V.summarize({ queue: Q([]), index, peopleByTask: { 'follows:A': { 1: P('done'), 2: P('already'), 3: P('skipped'), 4: P('dup') } }, now: NOW });
  const r = row(s, 'follows:A');
  assert.strictEqual(r.state, 'done');
  assert.strictEqual(r.stateText, '可见部分已拉完');
});

test('待核对的人不计入待拉也不计入已拉', () => {
  const index = IDX(meta('follows:A'));
  // 1 记录为 queued 但已不在队列（后台在两次写之间被终止）；队列里剩的是别的任务的人
  const s = V.summarize({ queue: Q(['77'], 'running'), index, peopleByTask: { 'follows:A': { 1: P('queued'), 2: P('done') } }, now: NOW });
  const r = row(s, 'follows:A');
  assert.strictEqual(r.pending, 0);
  assert.strictEqual(r.unverified, 1);
  assert.strictEqual(r.blocked, 1);               // 只有 2
  assert.strictEqual(r.reachable, 2);             // 待核对的人仍在分母里
  // 没有 pending，但还有没确定处理完的人：不能写「已拉完」（spec §2「全部处理完」才写；反目标 2）
  assert.strictEqual(r.state, 'unverified');
  assert.strictEqual(r.stateText, '有 1 人待核对');
});


test('进度口径：skipped/cleared/dup 不进 reachable', () => {
  const index = IDX(meta('follows:A'));
  const people = {
    1: P('queued'), 2: P('done'), 3: P('already'), 4: P('failed'),
    5: P('skipped'), 6: P('cleared'), 7: P('dup'), 8: P('queued'),   // 8 不在队列 → 待核对
  };
  const s = V.summarize({ queue: Q(['1'], 'paused', { pause: { code: 'user', at: 1 } }), index, peopleByTask: { 'follows:A': people }, now: NOW });
  const r = row(s, 'follows:A');
  assert.deepStrictEqual(
    { blocked: r.blocked, reachable: r.reachable, pending: r.pending, unverified: r.unverified, failed: r.failed, skipped: r.skipped, cleared: r.cleared, dup: r.dup },
    { blocked: 2, reachable: 5, pending: 1, unverified: 1, failed: 1, skipped: 1, cleared: 1, dup: 1 });
});

test('UID 比较归一化：人员键与队列 uid 带空格/数字也能对上', () => {
  const index = IDX(meta('follows:A'));
  const queue = Q([], 'running');
  queue.items = [{ uid: 123, label: '', source: 's', addedAt: 1 }];
  const s = V.summarize({ queue, index, peopleByTask: { 'follows:A': { ' 123 ': P('queued') } }, now: NOW });
  const r = row(s, 'follows:A');
  assert.strictEqual(r.pending, 1);
  assert.strictEqual(r.state, 'running');
});

test('TaskRow 基本字段：id、title、kindLabel、updatedAt', () => {
  const index = IDX(
    meta('follows:A', { title: '@甲 的关注', updatedAt: 5 }),
    meta('likers:P', { title: '@乙 的一条微博', updatedAt: 6 }),
    meta('source:旧', { title: '旧', updatedAt: 7 }));
  const s = V.summarize({ queue: Q([]), index, peopleByTask: {}, now: NOW });
  assert.deepStrictEqual(
    s.tasks.map((t) => [t.id, t.title, t.kindLabel, t.updatedAt]).sort(),
    [['follows:A', '@甲 的关注', '关注', 5], ['likers:P', '@乙 的一条微博', '点赞者', 6], ['source:旧', '旧', '来源', 7]].sort());
  // 没有人员记录的任务：全零、视为已拉完
  assert.strictEqual(row(s, 'follows:A').reachable, 0);
  assert.strictEqual(row(s, 'follows:A').state, 'done');
});

test('wallText：关注类与点赞类文案；total<=fetched 或缺失时为 null', () => {
  const index = IDX(
    meta('follows:A', { totalCount: 2840, fetchedCount: 192 }),
    meta('likers:P', { totalCount: 1834, fetchedCount: 200 }),
    meta('follows:B', { totalCount: 150, fetchedCount: 150 }),
    meta('follows:C', { totalCount: 100, fetchedCount: 192 }),
    meta('follows:D', { totalCount: null, fetchedCount: 192 }),
    meta('likers:E', { totalCount: 5000, fetchedCount: undefined }),
    meta('source:F', { totalCount: 5000, fetchedCount: 10 }));
  const s = V.summarize({ queue: Q([]), index, peopleByTask: {}, now: NOW });
  assert.strictEqual(row(s, 'follows:A').wallText, 'TA 共 2,840 个关注，平台只开放 192 个，其余无法获取');
  assert.strictEqual(row(s, 'likers:P').wallText, '这条微博共 1,834 个赞，平台只开放 200 个，其余无法获取');
  assert.strictEqual(row(s, 'follows:B').wallText, null);
  assert.strictEqual(row(s, 'follows:C').wallText, null);
  assert.strictEqual(row(s, 'follows:D').wallText, null);
  assert.strictEqual(row(s, 'likers:E').wallText, null);
  assert.strictEqual(row(s, 'source:F').wallText, null);
});

test('排序：running→waiting→paused→failed→cleared→done，同组按 updatedAt 倒序', () => {
  // 队列运行中，队头 1 属于 R；W1/W2 有 pending 但不是队头 → waiting
  const index = IDX(
    meta('follows:D1', { updatedAt: 10 }),
    meta('follows:C1', { updatedAt: 20 }),
    meta('follows:F1', { updatedAt: 30 }),
    meta('follows:W1', { updatedAt: 40 }),
    meta('follows:D2', { updatedAt: 50 }),
    meta('follows:W2', { updatedAt: 60 }),
    meta('follows:R', { updatedAt: 1 }));
  const peopleByTask = {
    'follows:R': { 1: P('queued') },
    'follows:W1': { 2: P('queued') },
    'follows:W2': { 3: P('queued') },
    'follows:F1': { 4: P('failed') },
    'follows:C1': { 5: P('cleared') },
    'follows:D1': { 6: P('done') },
    'follows:D2': { 7: P('already') },
  };
  const s = V.summarize({ queue: Q(['1', '2', '3'], 'running'), index, peopleByTask, now: NOW });
  assert.deepStrictEqual(s.tasks.map((t) => t.id),
    ['follows:R', 'follows:W2', 'follows:W1', 'follows:F1', 'follows:C1', 'follows:D2', 'follows:D1']);

  // paused 组排在 waiting 之后、failed 之前（队列暂停时所有有 pending 的任务都是 paused）
  const s2 = V.summarize({ queue: Q(['1', '2', '3'], 'paused', { pause: { code: 'user', at: 1 } }), index, peopleByTask, now: NOW });
  assert.deepStrictEqual(s2.tasks.map((t) => t.state),
    ['paused', 'paused', 'paused', 'failed', 'cleared', 'done', 'done']);
  assert.deepStrictEqual(s2.tasks.slice(0, 3).map((t) => t.id), ['follows:W2', 'follows:W1', 'follows:R']);
});

test('summarize 不修改入参', () => {
  const queue = Q(['1', '2'], 'running', { failed: [{ uid: '9', label: '', source: 's', at: 1 }] });
  const index = IDX(meta('follows:A', { totalCount: 10, fetchedCount: 2 }), meta('follows:B'));
  const peopleByTask = { 'follows:A': { 1: P('queued'), 3: P('queued'), 9: P('failed') }, 'follows:B': { 2: P('queued') } };
  const snap = JSON.stringify({ queue, index, peopleByTask });
  V.summarize({ queue, index, peopleByTask, now: NOW });
  V.personRows(peopleByTask['follows:A'], ['1', '2'], '1', 'all');
  V.filterCounts(peopleByTask['follows:A'], ['1', '2']);
  assert.strictEqual(JSON.stringify({ queue, index, peopleByTask }), snap);
});

// ── 人员名单 ───────────────────────────────────────────────
const PEOPLE = {
  1: P('queued', 100, '甲'),
  2: P('queued', 600, '乙'),
  3: P('done', 300, '丙'),
  4: P('already', 400, '丁'),
  5: P('skipped', 500, '戊'),
  6: P('failed', 200, '己'),
  7: P('dup', 700, '庚'),
  8: P('cleared', 800, '辛'),
  9: P('queued', 900, '壬'),        // 不在队列 → 待核对
};
const INQ = ['1', '2', '55'];

test('personRows：状态文案、队头为处理中、筛选、按 at 倒序', () => {
  const all = V.personRows(PEOPLE, INQ, '1', 'all');
  assert.deepStrictEqual(all.map((r) => r.uid), ['9', '8', '7', '2', '5', '4', '3', '6', '1']);
  const byUid = Object.fromEntries(all.map((r) => [r.uid, r]));
  assert.deepStrictEqual(byUid['1'], { uid: '1', label: '甲', status: 'queued', statusText: '处理中', at: 100 });
  assert.strictEqual(byUid['2'].statusText, '待拉');
  assert.strictEqual(byUid['3'].statusText, '已拉黑');
  assert.strictEqual(byUid['4'].statusText, '已拉黑（此前已拉）');
  assert.strictEqual(byUid['5'].statusText, '跳过 · 我关注的');
  assert.strictEqual(byUid['6'].statusText, '失败');
  assert.strictEqual(byUid['7'].statusText, '已在其他任务');
  assert.strictEqual(byUid['8'].statusText, '已清空');
  assert.strictEqual(byUid['9'].status, 'unverified');
  assert.strictEqual(byUid['9'].statusText, '待核对');

  const ids = (f) => V.personRows(PEOPLE, INQ, '1', f).map((r) => r.uid);
  assert.deepStrictEqual(ids('pending'), ['2', '1']);
  assert.deepStrictEqual(ids('blocked'), ['4', '3']);
  assert.deepStrictEqual(ids('skipped'), ['5']);
  assert.deepStrictEqual(ids('failed'), ['6']);
  assert.deepStrictEqual(ids('cleared'), ['8']);
  assert.deepStrictEqual(ids('dup'), ['7']);
  assert.deepStrictEqual(ids('unverified'), ['9']);
  assert.deepStrictEqual(ids(undefined), ids('all'));

  // 队头不属于本任务（或没有队头）时，没人显示「处理中」
  assert.ok(V.personRows(PEOPLE, INQ, '55', 'all').every((r) => r.statusText !== '处理中'));
  assert.ok(V.personRows(PEOPLE, INQ, null, 'all').every((r) => r.statusText !== '处理中'));
  // 待核对的人即使 uid 等于传入的 headUid（数据不一致）也不显示「处理中」
  assert.strictEqual(V.personRows(PEOPLE, INQ, '9', 'all').find((r) => r.uid === '9').statusText, '待核对');
});

test('personRows：空人员、队列 uid 可传 Set、昵称缺失给空串', () => {
  assert.deepStrictEqual(V.personRows(undefined, [], null, 'all'), []);
  const rows = V.personRows({ 5: { status: 'queued', at: 1 } }, new Set(['5']), null, 'pending');
  assert.deepStrictEqual(rows, [{ uid: '5', label: '', status: 'queued', statusText: '待拉', at: 1 }]);
});

test('filterCounts 各项计数', () => {
  assert.deepStrictEqual(V.filterCounts(PEOPLE, INQ),
    { all: 9, pending: 2, blocked: 2, skipped: 1, failed: 1, cleared: 1, dup: 1, unverified: 1 });
  assert.deepStrictEqual(V.filterCounts({}, []),
    { all: 0, pending: 0, blocked: 0, skipped: 0, failed: 0, cleared: 0, dup: 0, unverified: 0 });
  // 与 personRows 的筛选结果一致
  const c = V.filterCounts(PEOPLE, INQ);
  for (const f of Object.keys(c)) assert.strictEqual(V.personRows(PEOPLE, INQ, '1', f).length, c[f], f);
});

// ── 对抗审查补充 ───────────────────────────────────────────
test('只剩待核对的人：state unverified，进度 0/3 时也不写「可见部分已拉完」', () => {
  const index = IDX(meta('follows:A'));
  const s = V.summarize({ queue: Q([]), index, peopleByTask: { 'follows:A': { 1: P('queued'), 2: P('queued'), 3: P('queued') } }, now: NOW });
  const r = row(s, 'follows:A');
  assert.deepStrictEqual({ state: r.state, stateText: r.stateText, blocked: r.blocked, reachable: r.reachable },
    { state: 'unverified', stateText: '有 3 人待核对', blocked: 0, reachable: 3 });
});

test('待核对的优先级：失败优先于待核对，待核对优先于清空', () => {
  const index = IDX(meta('follows:A'), meta('follows:B'));
  const s = V.summarize({ queue: Q([]), index, peopleByTask: {
    'follows:A': { 1: P('queued'), 2: P('failed') },
    'follows:B': { 3: P('queued'), 4: P('cleared') },
  }, now: NOW });
  assert.strictEqual(row(s, 'follows:A').state, 'failed');
  assert.strictEqual(row(s, 'follows:B').state, 'unverified');
  assert.strictEqual(row(s, 'follows:B').stateText, '有 1 人待核对');
});

test('排序：待核对排在有失败之后、已清空之前', () => {
  const index = IDX(
    meta('follows:D', { updatedAt: 100 }), meta('follows:C', { updatedAt: 90 }),
    meta('follows:U', { updatedAt: 1 }), meta('follows:F', { updatedAt: 0 }));
  const peopleByTask = {
    'follows:D': { 1: P('done') }, 'follows:C': { 2: P('cleared') },
    'follows:U': { 3: P('queued') }, 'follows:F': { 4: P('failed') },
  };
  const s = V.summarize({ queue: Q([]), index, peopleByTask, now: NOW });
  assert.deepStrictEqual(s.tasks.map((t) => t.id), ['follows:F', 'follows:U', 'follows:C', 'follows:D']);
});

test('还有待拉的人时，状态取决于队列，不被失败/清空抢先（spec §10.1 优先级）', () => {
  for (const other of ['failed', 'cleared']) {
    const index = IDX(meta('follows:A'), meta('follows:B'));
    const peopleByTask = { 'follows:A': { 1: P('queued'), 2: P(other) }, 'follows:B': { 3: P('queued') } };
    const st = (queue) => {
      const r = row(V.summarize({ queue, index, peopleByTask, now: NOW }), 'follows:A');
      assert.ok(!/失败|清空/.test(r.stateText), other + ': ' + r.stateText);
      return r.state;
    };
    assert.strictEqual(st(Q(['1', '3'], 'running')), 'running', other);
    assert.strictEqual(st(Q(['1', '3'], 'paused', { pause: { code: 'user', at: 1 } })), 'paused', other);
    assert.strictEqual(st(Q(['3', '1'], 'running')), 'waiting', other);
  }
});

test('summarize：untracked = 队列里不是任何任务待拉的人数（看板上线前入队的残留等）', () => {
  const uids = Array.from({ length: 68 }, (_, i) => String(i + 100));
  const index = IDX(meta('follows:A'), meta('follows:B'));
  const s = V.summarize({ queue: Q(['1', ...uids, '2'], 'running'), index, peopleByTask: {
    'follows:A': { 1: P('queued'), 5: P('done') },
    'follows:B': { 2: P('queued'), 100: P('dup') },   // dup 不算认领
    'follows:GONE': { 101: P('queued') },              // 不在索引里的任务不算
  }, now: NOW });
  assert.strictEqual(s.remaining, 70);
  assert.strictEqual(s.untracked, 68);
  assert.strictEqual(V.summarize({ queue: Q([]), index, peopleByTask: {}, now: NOW }).untracked, 0);
  assert.strictEqual(V.summarize({ now: NOW }).untracked, 0);
});

test('summarize：activeHeadUid 只在队列运行中给出队头，暂停/空闲为 null', () => {
  const index = IDX(meta('follows:A'));
  const peopleByTask = { 'follows:A': { 1: P('queued'), 2: P('queued') } };
  assert.strictEqual(V.summarize({ queue: Q([' 1', '2'], 'running'), index, peopleByTask, now: NOW }).activeHeadUid, '1');
  assert.strictEqual(V.summarize({ queue: Q(['1', '2'], 'paused', { pause: { code: 'user', at: 1 } }), index, peopleByTask, now: NOW }).activeHeadUid, null);
  assert.strictEqual(V.summarize({ queue: Q([]), index, peopleByTask, now: NOW }).activeHeadUid, null);
});

test('todayBlocked：只算索引里的任务、不算未来时间、同一人只算一次', () => {
  const index = IDX(meta('follows:A'), meta('follows:B'));
  const TOMORROW = new Date(2026, 11, 20).getTime();
  const s = V.summarize({ queue: Q([]), index, peopleByTask: {
    'follows:A': { 1: P('done', NOW), 2: P('done', TOMORROW), 3: P('done', TOMORROW - 1) },
    'follows:B': { 1: P('already', NOW), ' 3': P('already', NOW) },
    'follows:GONE': { 9: P('done', NOW) },
  }, now: NOW });
  // 1（A、B 各一条）与 3（A、B 各一条）→ 2 人；2 在明天零点不算；GONE 不在索引
  assert.strictEqual(s.todayBlocked, 2);
});

test('summarize：不传 now 时按当前时间算今天', () => {
  const index = IDX(meta('follows:A'));
  const s = V.summarize({ queue: Q([]), index, peopleByTask: { 'follows:A': { 1: P('done', Date.now()) } } });
  assert.strictEqual(s.todayBlocked, 1);
});

test('人员键的存储原样 { people: {...} } 也能读（wb_task_* 的值形状）', () => {
  const index = IDX(meta('follows:A'));
  const s = V.summarize({ queue: Q(['1'], 'running'), index, peopleByTask: { 'follows:A': { people: { 1: P('queued'), 2: P('done') } } }, now: NOW });
  const r = row(s, 'follows:A');
  assert.deepStrictEqual({ state: r.state, pending: r.pending, reachable: r.reachable }, { state: 'running', pending: 1, reachable: 2 });
  assert.deepStrictEqual(V.personRows({ people: { 1: P('queued', 5, '甲') } }, ['1'], '1', 'all').map((x) => x.uid), ['1']);
  assert.strictEqual(V.filterCounts({ people: { 1: P('done') } }, []).blocked, 1);
});

test('无法识别的人员状态：名单与筛选计数里同样排除，「全部」等于各类之和', () => {
  const people = { 1: P('transient', 5), 2: P('done', 4), 3: { label: '', at: 0 }, 4: P('queued', 3) };
  const rows = V.personRows(people, ['4'], null, 'all');
  assert.deepStrictEqual(rows.map((r) => r.uid), ['2', '4']);
  const c = V.filterCounts(people, ['4']);
  assert.strictEqual(c.all, 2);
  assert.strictEqual(c.all, c.pending + c.blocked + c.skipped + c.failed + c.cleared + c.dup + c.unverified);
});

test('todayBlocked：索引的当日名单与人员记录取并集；任务被移除后仍计入；昨天的当日名单不计', () => {
  const idx = { tasks: [meta('follows:A')], owner: {}, today: { day: TODAY, uids: ['1', '9'] } };
  const sum = V.summarize({ queue: Q([], 'idle'), index: idx, peopleByTask: { 'follows:A': { 1: P('done', NOW), 2: P('already', NOW) } }, now: NOW });
  assert.strictEqual(sum.todayBlocked, 3);   // 1、2、9
  const old = { tasks: [], owner: {}, today: { day: TODAY - 86400000, uids: ['1', '9'] } };
  assert.strictEqual(V.summarize({ queue: Q([], 'idle'), index: old, peopleByTask: {}, now: NOW }).todayBlocked, 0);
});

test('类型标签：关注类为「关注」', () => {
  const sum = V.summarize({ queue: Q([], 'idle'), index: IDX(meta('follows:A')), peopleByTask: { 'follows:A': {} }, now: NOW });
  assert.strictEqual(row(sum, 'follows:A').kindLabel, '关注');
});

test('看板暂停说明带自动重试信息，并标出是否可「停止自动重试」（与小条同源 core.queueRetryNote）', () => {
  const V = require('../dashview.js');
  const at = new Date(2026, 11, 19, 3, 5).getTime();
  const q = { items: [{ uid: '1' }], status: 'paused', failed: [], autoRetries: 1, pause: { code: 'ratelimited', at: at - 1, retryAt: at } };
  const sum = V.summarize({ queue: q, index: { tasks: [], owner: {} }, peopleByTask: {}, now: at - 1 });
  assert.match(sum.pauseText, /；03:05 自动重试（第 2\/3 次）$/);
  assert.strictEqual(sum.autoRetryPending, true);
  const held = V.summarize({ queue: { ...q, pause: { code: 'ratelimited', at: 0, held: true } }, index: { tasks: [], owner: {} }, peopleByTask: {}, now: at });
  assert.strictEqual(held.autoRetryPending, false);
});

test('看板：gone 的人算进「跳过」、不进可拉分母，名单里显示「跳过 · 账号不存在或已注销」，「跳过」筛选能筛出', () => {
  const V = require('../dashview.js');
  assert.strictEqual(V.PERSON_STATUS_TEXT.gone, '跳过 · 账号不存在或已注销');
  const index = { tasks: [{ id: 'follows:9', kind: 'follows', title: 't', updatedAt: 1 }], owner: {} };
  const people = { 'follows:9': { 1: { label: '', status: 'done', at: 1 }, 2: { label: '', status: 'gone', at: 1 }, 3: { label: '', status: 'skipped', at: 1 } } };
  const sum = V.summarize({ queue: { items: [], status: 'idle', failed: [] }, index, peopleByTask: people, now: 5 });
  const row = sum.tasks[0];
  assert.strictEqual(row.skipped, 2);
  assert.strictEqual(row.reachable, 1);
  const rows = V.personRows(people['follows:9'], [], null, 'skipped');
  assert.deepStrictEqual(rows.map((r) => r.uid).sort(), ['2', '3']);
  assert.strictEqual(rows.find((r) => r.uid === '2').statusText, '跳过 · 账号不存在或已注销');
});
