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
  assert.strictEqual(pt('fails'), '连续 30 个人没拉黑成功（中间没有人成功），可能是断网、登录失效或触发了风控，已暂停');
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


test('进度口径：skipped/dup 不进 reachable，cleared 进（spec 2026-12-19-dashboard-v2 §5.1）', () => {
  const index = IDX(meta('follows:A'));
  const people = {
    1: P('queued'), 2: P('done'), 3: P('already'), 4: P('failed'),
    5: P('skipped'), 6: P('cleared'), 7: P('dup'), 8: P('queued'),   // 8 不在队列 → 待核对
  };
  const s = V.summarize({ queue: Q(['1'], 'paused', { pause: { code: 'user', at: 1 } }), index, peopleByTask: { 'follows:A': people }, now: NOW });
  const r = row(s, 'follows:A');
  assert.deepStrictEqual(
    { blocked: r.blocked, reachable: r.reachable, pending: r.pending, unverified: r.unverified, failed: r.failed, skipped: r.skipped, cleared: r.cleared, dup: r.dup },
    { blocked: 2, reachable: 6, pending: 1, unverified: 1, failed: 1, skipped: 1, cleared: 1, dup: 1 });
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

// ── 2026-12-19 看板改版（spec 2026-12-19-dashboard-v2-and-resume-design.md §5.1 / §5.2 / §5.5）──
const many = (n, status, at, from) => {
  const out = {};
  for (let i = 0; i < n; i++) out[String((from || 0) + i + 1)] = P(status, at);
  return out;
};

test('口径 §5.1：被清空的人进分母——拉 61 清 120 显示 61/181，percent 34，resumable 120', () => {
  const index = IDX(meta('follows:A'));
  const people = { ...many(61, 'done'), ...many(120, 'cleared', NOW, 1000) };
  const r = row(V.summarize({ queue: Q([]), index, peopleByTask: { 'follows:A': people }, now: NOW }), 'follows:A');
  assert.strictEqual(r.blocked, 61);
  assert.strictEqual(r.reachable, 181);
  assert.strictEqual(r.percent, 34);
  assert.strictEqual(r.resumable, 120);
  // 任务状态判定不变
  assert.strictEqual(r.state, 'cleared');
  assert.strictEqual(r.stateText, '已清空，120 人未拉');
});

test('resumable = 已清空 + 待核对；失败的人不补拉（2026-12-20）；待拉、已拉、跳过、dup 不算', () => {
  const index = IDX(meta('follows:A'));
  const people = {
    ...many(2, 'failed', NOW, 0),       // 1-2
    ...many(3, 'cleared', NOW, 10),     // 11-13
    ...many(4, 'queued', NOW, 20),      // 21-24：不在队列 → 待核对
    ...many(5, 'queued', NOW, 30),      // 31-35：在队列 → 待拉
    ...many(6, 'done', NOW, 40), ...many(1, 'already', NOW, 50),
    ...many(7, 'skipped', NOW, 60), ...many(8, 'dup', NOW, 70),
    99: P('weird-status'),
  };
  const queue = Q(['31', '32', '33', '34', '35'], 'paused', { pause: { code: 'user', at: 1 } });
  const r = row(V.summarize({ queue, index, peopleByTask: { 'follows:A': people }, now: NOW }), 'follows:A');
  assert.deepStrictEqual({ failed: r.failed, cleared: r.cleared, unverified: r.unverified, pending: r.pending },
    { failed: 2, cleared: 3, unverified: 4, pending: 5 });
  assert.strictEqual(r.resumable, 7);
  // 没有可补拉的人 → 0
  const r0 = row(V.summarize({ queue: Q([]), index, peopleByTask: { 'follows:A': many(3, 'done') }, now: NOW }), 'follows:A');
  assert.strictEqual(r0.resumable, 0);
});

test('percent / tone：可拉为 0 时 percent 0 不是 NaN；failed→red，cleared / unverified / paused→amber，其余 blue', () => {
  // 全被跳过 / 全是 dup / 没有人员：可拉为 0
  const idx0 = IDX(meta('follows:S'), meta('follows:D'), meta('follows:E'));
  const s0 = V.summarize({ queue: Q([]), index: idx0, peopleByTask: { 'follows:S': many(4, 'skipped'), 'follows:D': many(2, 'dup') }, now: NOW });
  for (const id of ['follows:S', 'follows:D', 'follows:E']) {
    const r = row(s0, id);
    assert.strictEqual(r.reachable, 0, id);
    assert.strictEqual(r.percent, 0, id);
    assert.strictEqual(r.tone, 'blue', id);   // 状态 done
  }
  // 四舍五入：1/3 → 33，2/3 → 67，全拉完 → 100
  const idxP = IDX(meta('follows:A'), meta('follows:B'), meta('follows:C'));
  const sP = V.summarize({ queue: Q([]), index: idxP, peopleByTask: {
    'follows:A': { 1: P('done'), 2: P('failed'), 3: P('failed') },
    'follows:B': { 1: P('done'), 2: P('already'), 3: P('cleared') },
    'follows:C': { 1: P('done'), 2: P('already'), 3: P('skipped') },
  }, now: NOW });
  assert.strictEqual(row(sP, 'follows:A').percent, 33);
  assert.strictEqual(row(sP, 'follows:B').percent, 67);
  assert.strictEqual(row(sP, 'follows:C').percent, 100);

  // 各状态的色调
  const index = IDX(meta('follows:R'), meta('follows:W'), meta('follows:F'), meta('follows:U'), meta('follows:C'), meta('follows:D'));
  const peopleByTask = {
    'follows:R': { 1: P('queued') }, 'follows:W': { 2: P('queued') },
    'follows:F': { 3: P('failed') }, 'follows:U': { 4: P('queued') },   // 4 不在队列 → 待核对
    'follows:C': { 5: P('cleared') }, 'follows:D': { 6: P('done') },
  };
  const tone = (sum) => Object.fromEntries(sum.tasks.map((t) => [t.state, t.tone]));
  assert.deepStrictEqual(tone(V.summarize({ queue: Q(['1', '2'], 'running'), index, peopleByTask, now: NOW })),
    { running: 'blue', waiting: 'blue', failed: 'red', unverified: 'amber', cleared: 'amber', done: 'blue' });
  const paused = V.summarize({ queue: Q(['1', '2'], 'paused', { pause: { code: 'user', at: 1 } }), index, peopleByTask, now: NOW });
  assert.strictEqual(row(paused, 'follows:R').state, 'paused');
  assert.strictEqual(row(paused, 'follows:R').tone, 'amber');
  assert.strictEqual(row(paused, 'follows:W').tone, 'amber');
  for (const t of paused.tasks.concat(s0.tasks, sP.tasks)) assert.ok(Number.isFinite(t.percent), t.id);
});

test('segments：顺序与文案固定，0 人的段不出现；全空任务返回 []', () => {
  const index = IDX(meta('follows:A'), meta('follows:B'), meta('follows:E'));
  const people = {
    1: P('done'), 2: P('already'), 3: P('queued'), 4: P('queued'), 5: P('failed'),
    6: P('queued'), 7: P('cleared'), 8: P('cleared'), 9: P('skipped'), 10: P('dup'), 11: P('dup'), 12: P('dup'),
  };
  const sum = V.summarize({ queue: Q(['3', '4'], 'running'), index, peopleByTask: {
    'follows:A': people,
    'follows:B': { 1: P('done'), 2: P('skipped') },
  }, now: NOW });
  assert.deepStrictEqual(V.segments(row(sum, 'follows:A')), [
    { key: 'blocked', label: '已拉黑', count: 2 },
    { key: 'pending', label: '待拉', count: 2 },
    { key: 'failed', label: '失败', count: 1 },
    { key: 'unverified', label: '待核对', count: 1 },
    { key: 'cleared', label: '已清空未拉', count: 2 },
    { key: 'skipped', label: '跳过', count: 1 },
    { key: 'dup', label: '已在其他任务', count: 3 },
  ]);
  assert.deepStrictEqual(V.segments(row(sum, 'follows:B')), [
    { key: 'blocked', label: '已拉黑', count: 1 },
    { key: 'skipped', label: '跳过', count: 1 },
  ]);
  assert.deepStrictEqual(V.segments(row(sum, 'follows:E')), []);
  // 行缺字段 / 坏值 / null 不抛错，坏值的段不出现
  assert.deepStrictEqual(V.segments(null), []);
  assert.deepStrictEqual(V.segments({}), []);
  assert.deepStrictEqual(V.segments({ blocked: NaN, pending: -2, failed: 'x', dup: 1 }), [{ key: 'dup', label: '已在其他任务', count: 1 }]);
});

test('rateSeries：按分钟分桶、最旧在前、长度固定；同一 uid 在两个任务里只算一次', () => {
  // NOW 前 30 秒 2 人、前 90 秒 1 人、前 31 分钟 1 人（落在窗口外）
  // → 最后一格 2、倒数第二格 1、其余 0、总和 3
  const peopleByTask = {
    'follows:A': { 1: P('done', NOW - 30000), 2: P('already', NOW - 30000), 4: P('done', NOW - 31 * 60000) },
    'likers:B': { 1: P('done', NOW - 30000), 3: P('done', NOW - 90000) },   // 1 与 A 重复
  };
  const snap = JSON.stringify(peopleByTask);
  const s = V.rateSeries(peopleByTask, NOW);
  assert.strictEqual(s.length, 30);
  assert.strictEqual(s[29], 2);
  assert.strictEqual(s[28], 1);
  assert.strictEqual(s.slice(0, 28).every((x) => x === 0), true);
  assert.strictEqual(s.reduce((a, b) => a + b, 0), 3);
  assert.strictEqual(JSON.stringify(peopleByTask), snap);

  // 区间边界：[now - (minutes - i) 分钟, now - (minutes - i - 1) 分钟)
  const edge = V.rateSeries({ A: { 1: P('done', NOW - 60000), 2: P('done', NOW - 30 * 60000), 3: P('done', NOW - 30 * 60000 - 1) } }, NOW);
  assert.strictEqual(edge[29], 1);   // 恰好 1 分钟前落在最后一格
  assert.strictEqual(edge[0], 1);    // 恰好 30 分钟前落在第一格；再早 1 毫秒在窗口外
  assert.strictEqual(edge.reduce((a, b) => a + b, 0), 2);

  // 自定义窗口长度
  const s5 = V.rateSeries(peopleByTask, NOW, 5);
  assert.deepStrictEqual(s5, [0, 0, 0, 1, 2]);
  // 同一 uid（带空格）在两个任务、不同分钟：只算一次
  const once = V.rateSeries({ A: { 7: P('done', NOW - 90000) }, B: { ' 7': P('already', NOW - 30000) } }, NOW);
  assert.strictEqual(once.reduce((a, b) => a + b, 0), 1);
});

test('rateSeries：at 缺失 / 0 / 非数字 / 在未来的记录不计；failed / skipped / queued 不计；peopleByTask 为 null 返回全 0', () => {
  const zeros = Array(30).fill(0);
  assert.deepStrictEqual(V.rateSeries(null, NOW), zeros);
  assert.deepStrictEqual(V.rateSeries(undefined, NOW), zeros);
  assert.deepStrictEqual(V.rateSeries('garbage', NOW), zeros);
  const peopleByTask = {
    A: {
      1: { label: 'x', status: 'done' },              // 没有 at
      2: P('done', 0), 3: P('already', 'abc'), 4: P('done', NaN), 5: P('done', null),
      6: P('done', NOW + 1000),                      // 未来
      7: P('failed', NOW - 1000), 8: P('skipped', NOW - 1000), 9: P('queued', NOW - 1000),
      10: P('dup', NOW - 1000), 11: P('cleared', NOW - 1000), 12: null, 13: 'junk',
    },
    B: null,
    C: 'junk',
  };
  assert.deepStrictEqual(V.rateSeries(peopleByTask, NOW), zeros);
  // 存储原样 { people: {...} } 也能读
  assert.strictEqual(V.rateSeries({ A: { people: { 1: P('done', NOW - 1000) } } }, NOW)[29], 1);
});

test('recentEvents：只含四种结果，按时间降序截到 limit；空 label 原样给空串', () => {
  const peopleByTask = {
    'follows:A': {
      1: P('done', 100, '甲'), 2: P('already', 500, ''), 3: P('failed', 300, '丙'), 4: P('skipped', 400, '丁'),
      5: P('queued', 900), 6: P('dup', 800), 7: P('cleared', 700), 8: P('done', 0, '零'), 9: { status: 'done', label: '无时间' },
      10: P('weird', 999),
    },
    'likers:B': { 11: P('done', 300, '同时间后遍历'), 12: { status: 'done', at: 600, label: null } },
    'likers:C': null,
  };
  const snap = JSON.stringify(peopleByTask);
  const ev = V.recentEvents(peopleByTask);
  assert.deepStrictEqual(ev.map((e) => e.uid), ['12', '2', '4', '3', '11', '1']);
  assert.deepStrictEqual(ev[1], { uid: '2', label: '', status: 'already', statusText: '已拉黑（此前已拉）', at: 500, taskId: 'follows:A' });
  assert.deepStrictEqual(ev[0], { uid: '12', label: '', status: 'done', statusText: '已拉黑', at: 600, taskId: 'likers:B' });
  assert.deepStrictEqual(ev.map((e) => e.statusText), ['已拉黑', '已拉黑（此前已拉）', '跳过 · 我关注的', '失败', '已拉黑', '已拉黑']);
  // 同一时间保持遍历顺序：3（A）在 11（B）之前
  assert.deepStrictEqual(ev.filter((e) => e.at === 300).map((e) => e.taskId), ['follows:A', 'likers:B']);
  assert.deepStrictEqual(V.recentEvents(peopleByTask, 2).map((e) => e.uid), ['12', '2']);
  assert.strictEqual(JSON.stringify(peopleByTask), snap);

  // 默认最多 8 条
  const big = { A: {} };
  for (let i = 1; i <= 12; i++) big.A[i] = P('done', i * 10);
  assert.deepStrictEqual(V.recentEvents(big).map((e) => e.uid), ['12', '11', '10', '9', '8', '7', '6', '5']);
  assert.deepStrictEqual(V.recentEvents(null), []);
  assert.deepStrictEqual(V.recentEvents('junk'), []);
});

test('summarize：todayPercent 在「今天 0 且队列空」时为 null；todaySkipped 只算今天；rateNow 等于 rateSeries 最后一格', () => {
  const empty = V.summarize({ queue: Q([]), index: IDX(meta('follows:A')), peopleByTask: { 'follows:A': { 1: P('done', YESTERDAY) } }, now: NOW });
  assert.strictEqual(empty.todayBlocked, 0);
  assert.strictEqual(empty.remaining, 0);
  assert.strictEqual(empty.todayPercent, null);
  const nothing = V.summarize({ now: NOW });
  assert.deepStrictEqual([nothing.todayPercent, nothing.todaySkipped, nothing.rateNow], [null, 0, 0]);

  const index = IDX(meta('follows:A'), meta('likers:B'));
  const peopleByTask = {
    'follows:A': {
      1: P('done', NOW - 20000), 2: P('already', NOW - 40000), 3: P('done', TODAY),
      4: P('queued'),
      5: P('skipped', NOW), 6: P('skipped', YESTERDAY), 7: P('skipped', TODAY),
    },
    'likers:B': { 5: P('skipped', NOW - 5), ' 8': P('skipped', NOW), 9: P('done', NOW - 70000) },
    'follows:GONE': { 50: P('skipped', NOW), 51: P('done', NOW - 1000) },   // 不在索引
  };
  const s = V.summarize({ queue: Q(['4'], 'running'), index, peopleByTask, now: NOW });
  assert.strictEqual(s.todayBlocked, 4);       // 1、2、3、9
  assert.strictEqual(s.remaining, 1);
  assert.strictEqual(s.todayPercent, 80);      // 4 / (4 + 1)
  assert.strictEqual(s.todaySkipped, 3);       // 5（A、B 各一条只算一次）、7、8；6 是昨天
  assert.strictEqual(s.rateNow, 2);            // 1、2；9 在倒数第二格
  const live = { 'follows:A': peopleByTask['follows:A'], 'likers:B': peopleByTask['likers:B'] };
  assert.strictEqual(s.rateNow, V.rateSeries(live, NOW)[29]);
  // 只有队列、今天还没拉：0%（不是 null）
  assert.strictEqual(V.summarize({ queue: Q(['1', '2']), index: IDX(), peopleByTask: {}, now: NOW }).todayPercent, 0);
});

const DAY = 86400000;
const SW = (uid, over) => ({
  v: 1, targetUid: uid, targetName: '甲', friendsCount: 560, paths: ['/u/' + uid], createdAt: NOW - 1000, updatedAt: NOW - 1000,
  sources: [
    { key: 'follows', kind: 'follows', mid: null, mblogid: null, likes: null, status: 'done', fails: 0 },
    { key: 'likers:1', kind: 'likers', mid: '1', mblogid: 'B1', likes: 10, status: 'done', fails: 0 },
    { key: 'likers:2', kind: 'likers', mid: '2', mblogid: 'B2', likes: 20, status: 'pending', fails: 1 },
    { key: 'likers:3', kind: 'likers', mid: '3', mblogid: 'B3', likes: 30, status: 'pending', fails: 0 },
  ],
  ...(over || {}),
});
const srcs = (...st) => st.map(([kind, status], i) => (kind === 'follows'
  ? { key: 'follows', kind, status, fails: 0 }
  : { key: 'likers:' + i, kind, mid: String(i), status, fails: 0 }));

test('sweepRows：过期、全部完成、坏数据不返回；给出已完成/总数与关注、帖子两段文字', () => {
  const sweeps = {
    100: SW('100'),
    200: SW('200', { updatedAt: NOW - 5000, sources: srcs(['follows', 'pending'], ['likers', 'done']) }),
    // 过期按 createdAt（扫描时间）算，与 sweeplog.js 一致；排序仍按 updatedAt
    300: SW('300', { createdAt: NOW - 7 * DAY, updatedAt: NOW - 7 * DAY, sources: srcs(['likers', 'pending'], ['likers', 'pending']) }),   // 刚好 7 天：还在
    400: SW('400', { createdAt: NOW - 7 * DAY - 1, updatedAt: NOW }),                                       // 扫描超过 7 天：过期，哪怕刚更新过
    401: SW('401', { createdAt: undefined, updatedAt: NOW }),                                               // 没有扫描时间，判不了是否过期
    500: SW('500', { sources: srcs(['follows', 'done'], ['likers', 'done'], ['likers', 'given-up']) }),          // 全部完成
    600: SW('600', { sources: srcs(['follows', 'given-up'], ['likers', 'given-up']) }),                          // 全部放弃
    700: null, 701: 'junk', 702: [1, 2],
    703: SW('703', { sources: 'nope' }),
    704: SW('abc'),                                         // uid 不是数字
    705: SW('705', { updatedAt: undefined, createdAt: undefined }),   // 没有时间，判不了是否过期
    706: SW('706', { sources: [null, 'x', { key: 'evil', kind: 'evil', status: 'pending' }, { key: 'follows', kind: 'follows', status: 'odd' }] }),
  };
  const snap = JSON.stringify(sweeps);
  const rows = V.sweepRows(sweeps, NOW);
  assert.deepStrictEqual(rows.map((r) => r.targetUid), ['100', '200', '300']);   // updatedAt 降序
  assert.deepStrictEqual(rows[0], {
    targetUid: '100', title: '@甲 的受众', done: 2, total: 4, followsText: '关注已抓 ✓',
    postsDone: 1, postsTotal: 3, url: 'https://weibo.com/u/100',
  });
  assert.deepStrictEqual(
    { done: rows[1].done, total: rows[1].total, followsText: rows[1].followsText, postsDone: rows[1].postsDone, postsTotal: rows[1].postsTotal },
    { done: 1, total: 2, followsText: '关注没抓', postsDone: 1, postsTotal: 1 });
  // 没有关注来源：关注那段文字为空
  assert.deepStrictEqual([rows[2].followsText, rows[2].done, rows[2].total, rows[2].postsTotal], ['', 0, 2, 2]);
  assert.strictEqual(JSON.stringify(sweeps), snap);

  assert.deepStrictEqual(V.sweepRows(null, NOW), []);
  assert.deepStrictEqual(V.sweepRows('junk', NOW), []);
  assert.deepStrictEqual(V.sweepRows({}, NOW), []);
});

test('sweepRows：没有昵称用 UID 兜底；given-up 的来源不进 total', () => {
  const sweeps = {
    123: SW(' 123 ', { targetName: '', sources: srcs(['follows', 'given-up'], ['likers', 'given-up'], ['likers', 'done'], ['likers', 'pending']) }),
    456: SW('456', { targetName: null, updatedAt: NOW - 9000, sources: srcs(['follows', 'done'], ['likers', 'pending']) }),
    789: SW('789', { targetName: '   ', updatedAt: NOW - 9500, sources: srcs(['follows', 'pending']) }),
  };
  const rows = V.sweepRows(sweeps, NOW);
  assert.deepStrictEqual(rows.map((r) => [r.targetUid, r.title]),
    [['123', 'UID 123 的受众'], ['456', 'UID 456 的受众'], ['789', 'UID 789 的受众']]);
  const r = rows[0];
  // 关注已放弃：不写关注那段；放弃的帖子不进分母
  assert.deepStrictEqual({ done: r.done, total: r.total, followsText: r.followsText, postsDone: r.postsDone, postsTotal: r.postsTotal, url: r.url },
    { done: 1, total: 2, followsText: '', postsDone: 1, postsTotal: 2, url: 'https://weibo.com/u/123' });
  assert.deepStrictEqual([rows[2].followsText, rows[2].postsDone, rows[2].postsTotal, rows[2].done, rows[2].total], ['关注没抓', 0, 0, 0, 1]);
});

test('recentEvents(now)：给了 now 时 at > now 的不进流水，at === now 保留；不给 now 时行为不变；先过滤再排序截断', () => {
  const peopleByTask = {
    A: { 1: P('done', NOW + 60000, '未来'), 2: P('done', NOW, '正好'), 3: P('failed', NOW - 1000, '早一秒'), 4: P('skipped', NOW - 2000, '早两秒') },
    B: { 5: P('already', NOW + 1, '未来 1 毫秒') },
  };
  const snap = JSON.stringify(peopleByTask);
  // 最新的两条都在未来：limit 2 返回的是不在未来的最新两条
  assert.deepStrictEqual(V.recentEvents(peopleByTask, 2, NOW).map((e) => e.uid), ['2', '3']);
  assert.deepStrictEqual(V.recentEvents(peopleByTask, 8, NOW).map((e) => e.uid), ['2', '3', '4']);
  // 不给 now（或 undefined）：与原来一样，未来的照样在
  assert.deepStrictEqual(V.recentEvents(peopleByTask, 2).map((e) => e.uid), ['1', '5']);
  assert.deepStrictEqual(V.recentEvents(peopleByTask, 8, undefined).map((e) => e.uid), ['1', '5', '2', '3', '4']);
  // now 不是有限数：当作没给
  assert.deepStrictEqual(V.recentEvents(peopleByTask, 8, NaN).map((e) => e.uid), ['1', '5', '2', '3', '4']);
  assert.strictEqual(JSON.stringify(peopleByTask), snap);
});

// ── Task 7 审查修正第 1 轮 ──
test('sweepRows：判活与 sweeplog 一致——键必须是数字 uid 且等于归一化后的 targetUid；createdAt 必须是数字；数组容器不认', () => {
  // 键与 targetUid 不一致：后台与面板都当它不存在，「忽略」也删不掉 → 不显示
  assert.deepStrictEqual(V.sweepRows({ 999: SW('100') }, NOW), []);
  // 同一目标两条（一条键带空格）：只认键与 targetUid 严格相等的那条，不出现两行同一 targetUid
  const dup = V.sweepRows({ 100: SW('100'), ' 100': SW(' 100 ') }, NOW);
  assert.deepStrictEqual(dup.map((r) => r.targetUid), ['100']);
  // 键不是数字 uid
  assert.deepStrictEqual(V.sweepRows({ abc: SW('abc'), '': SW('') }, NOW), []);
  // 数组容器
  assert.deepStrictEqual(V.sweepRows([SW('0')], NOW), []);
  assert.deepStrictEqual(V.sweepRows(Object.assign([], { 100: SW('100') }), NOW), []);
  // createdAt 是数字串 / 非有限数
  assert.deepStrictEqual(V.sweepRows({ 100: SW('100', { createdAt: String(NOW - 1000) }) }, NOW), []);
  assert.deepStrictEqual(V.sweepRows({ 100: SW('100', { createdAt: Infinity }) }, NOW), []);
  assert.deepStrictEqual(V.sweepRows({ 100: SW('100', { createdAt: NaN }) }, NOW), []);
  // 对照：同样的记录、键对得上、createdAt 是数字 → 显示
  assert.deepStrictEqual(V.sweepRows({ 100: SW('100') }, NOW).map((r) => r.targetUid), ['100']);
});

test('sweepRows：没有 updatedAt 的记录按 createdAt 参与排序', () => {
  const rows = V.sweepRows({
    1: SW('1', { createdAt: NOW - 9000, updatedAt: NOW - 1000 }),
    2: SW('2', { createdAt: NOW - 5000, updatedAt: undefined }),
    3: SW('3', { createdAt: NOW - 9000, updatedAt: NOW - 7000 }),
  }, NOW);
  assert.deepStrictEqual(rows.map((r) => r.targetUid), ['1', '2', '3']);
});

test('percent：中间值钳到 1–99——还有人没拉完不显示 100%，拉过人不显示 0%；两端精确', () => {
  const pct = (people) => row(V.summarize({ queue: Q([]), index: IDX(meta('follows:A')), peopleByTask: { 'follows:A': people }, now: NOW }), 'follows:A');
  const r1 = pct({ ...many(199, 'done'), ...many(1, 'failed', NOW, 1000) });
  assert.deepStrictEqual([r1.percent, r1.state], [99, 'failed']);
  assert.strictEqual(pct({ ...many(1, 'done'), ...many(299, 'cleared', NOW, 1000) }).percent, 1);
  assert.strictEqual(pct(many(5, 'done')).percent, 100);
  assert.strictEqual(pct(many(5, 'failed')).percent, 0);
  assert.strictEqual(pct(many(5, 'skipped')).percent, 0);
  assert.strictEqual(pct({ ...many(61, 'done'), ...many(120, 'cleared', NOW, 1000) }).percent, 34);
});

test('todayPercent：中间值钳到 1–99；两端精确；没有数据为 null', () => {
  const tp = (doneN, queuedN) => {
    const uids = Array.from({ length: queuedN }, (_, i) => String(5000 + i));
    return V.summarize({ queue: Q(uids), index: IDX(meta('follows:A')), peopleByTask: { 'follows:A': many(doneN, 'done', NOW - 1000) }, now: NOW }).todayPercent;
  };
  assert.strictEqual(tp(199, 1), 99);
  assert.strictEqual(tp(1, 249), 1);
  assert.strictEqual(tp(3, 0), 100);
  assert.strictEqual(tp(0, 3), 0);
  assert.strictEqual(tp(0, 0), null);
  assert.strictEqual(tp(61, 120), 34);
});

test('审查补测：todaySkipped 不算明天；rateSeries 跨任务取最晚的 at；recentEvents limit 0 为空；minutes 钳到 1–1440', () => {
  const TOMORROW = new Date(2026, 11, 20).getTime();
  assert.strictEqual(V.todaySkipped({ A: { 1: P('skipped', TOMORROW), 2: P('skipped', TOMORROW - 1) } }, NOW), 1);

  for (const order of [['A', 'B'], ['B', 'A']]) {
    const byTask = {};
    byTask[order[0]] = { 7: P('done', NOW - 90000) };
    byTask[order[1]] = { 7: P('already', NOW - 30000) };
    const s = V.rateSeries(byTask, NOW);
    assert.deepStrictEqual([s[28], s[29]], [0, 1], order.join());
  }

  assert.deepStrictEqual(V.recentEvents({ A: { 1: P('done', 5) } }, 0), []);

  for (const bad of [Infinity, 1e9, -5, 0, NaN, 'x']) {
    const s = V.rateSeries({}, NOW, bad);
    assert.strictEqual(s.length, 30, String(bad));
  }
  assert.strictEqual(V.rateSeries({}, NOW, 1440).length, 1440);
  assert.strictEqual(V.rateSeries({}, NOW, 1).length, 1);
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

// ── 2026-12-19 合入 main（auto-retry）：账号不存在（gone）在本分支新视图函数里的口径 ──
// main 的规则（dashview._taskRow / _matches、dashboard 的 PERSON_PILL 与「跳过（我关注的 / 账号不存在）」）：
// gone 是「跳过」的一种——计入跳过、不进可拉分母、「跳过」筛选能筛出。本分支的新函数照同一规则。

test('合入 main：gone 不进可拉分母，任务行 percent 与可补拉人数都不算 gone', () => {
  const people = { 'follows:A': { 1: P('done'), 2: P('gone'), 3: P('failed'), 4: P('gone') } };
  const r = row(V.summarize({ queue: Q([]), index: IDX(meta('follows:A')), peopleByTask: people, now: NOW }), 'follows:A');
  assert.strictEqual(r.reachable, 2);          // done + failed
  assert.strictEqual(r.percent, 50);
  assert.strictEqual(r.resumable, 0);          // failed 与 gone 都不补拉
  assert.strictEqual(r.skipped, 2);
  assert.strictEqual(r.state, 'failed');
});

test('合入 main：只剩 gone 的任务读作「可见部分已拉完」，percent 100（不把 gone 当待拉）', () => {
  const people = { 'follows:A': { 1: P('done'), 2: P('gone') } };
  const r = row(V.summarize({ queue: Q([]), index: IDX(meta('follows:A')), peopleByTask: people, now: NOW }), 'follows:A');
  assert.strictEqual(r.state, 'done');
  assert.strictEqual(r.percent, 100);
  assert.strictEqual(r.resumable, 0);
});

test('合入 main：分段条把 gone 并入「跳过」段（与任务行 skipped 同口径），不另开一段', () => {
  const people = { 'follows:A': { 1: P('done'), 2: P('gone'), 3: P('skipped') } };
  const r = row(V.summarize({ queue: Q([]), index: IDX(meta('follows:A')), peopleByTask: people, now: NOW }), 'follows:A');
  assert.deepStrictEqual(V.segments(r), [
    { key: 'blocked', label: '已拉黑', count: 1 },
    { key: 'skipped', label: '跳过', count: 2 },
  ]);
});

test('合入 main：recentEvents 收 gone（与 skipped 同为「跳过」），statusText 用 main 的「跳过 · 账号不存在或已注销」', () => {
  const peopleByTask = { 'follows:A': { 1: P('done', 100), 2: P('gone', 300, '注销号'), 3: P('skipped', 200) } };
  const ev = V.recentEvents(peopleByTask, 8, NOW);
  assert.deepStrictEqual(ev.map((e) => e.uid), ['2', '3', '1']);
  assert.deepStrictEqual(ev[0], { uid: '2', label: '注销号', status: 'gone', statusText: '跳过 · 账号不存在或已注销', at: 300, taskId: 'follows:A' });
});

test('合入 main：todaySkipped 含今天的 gone（与任务行「跳过 = 我关注的 + 账号不存在」同口径），按 uid 去重、只算今天', () => {
  const peopleByTask = {
    A: { 1: P('skipped', NOW), 2: P('gone', NOW - 1000), 3: P('gone', YESTERDAY) },
    B: { 2: P('gone', NOW - 5), 4: P('gone', TODAY) },
  };
  assert.strictEqual(V.todaySkipped(peopleByTask, NOW), 3);   // 1、2（两任务只算一次）、4；3 是昨天
  const s = V.summarize({ queue: Q([]), index: IDX(meta('follows:A')), peopleByTask: { 'follows:A': peopleByTask.A }, now: NOW });
  assert.strictEqual(s.todaySkipped, 2);
});

test('合入 main：filterCounts 的「跳过」计入 gone，「全部」也算 gone', () => {
  const c = V.filterCounts({ 1: P('gone'), 2: P('skipped'), 3: P('done') }, []);
  assert.strictEqual(c.skipped, 2);
  assert.strictEqual(c.all, 3);
  assert.strictEqual(c.blocked, 1);
});

test('合入 main：看板暂停提示与小条同源——每种暂停原因（含 gone、待自动重试、已停止、已用完）看板 pauseText 都是小条 line2 的一段', () => {
  const ui = require('../ui.js');
  const at = new Date(2026, 11, 19, 3, 5).getTime();
  const pauses = [
    { code: 'user', at }, { code: 'trial', at }, { code: 'gone', at }, { code: 'whitelist', at },
    { code: 'ratelimited', at, retryAt: at + 600000 }, { code: 'fails', at, retryAt: at + 1800000 },
    { code: 'ratelimited', at, held: true }, { code: 'fails', at, exhausted: true }, { code: '???', at },
  ];
  for (const pause of pauses) {
    const q = Q(['1'], 'paused', { pause, autoRetries: 1 });
    const sum = V.summarize({ queue: q, index: IDX(), peopleByTask: {}, now: at });
    const d = ui.describeQueue(q);
    assert.ok(sum.pauseText, JSON.stringify(pause));
    assert.ok(d.line2.includes(sum.pauseText), `${JSON.stringify(pause)}\n看板：${sum.pauseText}\n小条：${d.line2}`);
    assert.strictEqual(sum.autoRetryPending, d.buttons.includes('hold'), JSON.stringify(pause));
  }
});
