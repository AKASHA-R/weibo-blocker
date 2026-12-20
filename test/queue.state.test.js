'use strict';
const test = require('node:test');
const assert = require('node:assert');
const Q = require('../queue.js');

const e = (uid, label = '') => ({ uid, label });
// 在 running 状态下连续上报同一结果 n 次（每次都上报当前队头）
function reportN(s, n, result, t0 = 10) {
  for (let i = 0; i < n; i++) {
    const h = Q.head(s);
    s = Q.applyResult(s, h.uid, result, t0 + i);
  }
  return s;
}
const uids = (n, from = 1) => Array.from({ length: n }, (_, i) => e(String(from + i)));

test('常量与 Global Constraints 一致', () => {
  assert.strictEqual(Q.TRIAL_LIMIT, 300);
  assert.strictEqual(Q.FAIL_STREAK, 30);
  assert.strictEqual(Q.WHITELIST_MAX_AGE_MS, 3600000);
  assert.strictEqual(Q.LEASE_MS, 30000);
});

test('emptyState：空闲、无暂停、计数全 0、试跑未通过', () => {
  assert.deepStrictEqual(Q.emptyState(), {
    items: [], status: 'idle', pause: null,
    counts: { done: 0, already: 0, failed: 0, skipped: 0, gone: 0 },
    failed: [], consecutiveFail: 0, trial: { sent: 0, passed: false }, recent: [], goneOk: false, autoRetries: 0, autoLog: [], lastError: null,
  });
  assert.strictEqual(Q.head(Q.emptyState()), null);
});

test('enqueue：空闲时入队转 running，记来源与时间', () => {
  const { state, added } = Q.enqueue(Q.emptyState(), [e('1', 'a'), e(2)], '@X 的关注', 100);
  assert.strictEqual(added, 2);
  assert.strictEqual(state.status, 'running');
  assert.deepStrictEqual(state.items.map((i) => i.uid), ['1', '2']);   // uid 经 normalizeUid
  assert.deepStrictEqual(state.items[0], { uid: '1', label: 'a', source: '@X 的关注', addedAt: 100 });
  assert.deepStrictEqual(Q.head(state), state.items[0]);
});

test('enqueue：暂停中入队不恢复运行', () => {
  const s = Q.pauseQueue(Q.enqueue(Q.emptyState(), [e('1')], 's', 1).state, 'fails', 2);
  const r = Q.enqueue(s, [e('2')], 's', 3).state;
  assert.strictEqual(r.status, 'paused');
  assert.deepStrictEqual(r.pause, s.pause);                    // 入队不改暂停信息（含自动重试时间）
  assert.strictEqual(r.pause.code, 'fails');
  assert.deepStrictEqual(r.items.map((i) => i.uid), ['1', '2']);
});

test('enqueue：空 uid 被丢弃；全部无效时空闲队列不转 running', () => {
  const r = Q.enqueue(Q.emptyState(), [e(''), e(null), e('  ')], 's', 1);
  assert.strictEqual(r.added, 0);
  assert.strictEqual(r.state.status, 'idle');
  assert.deepStrictEqual(r.state.items, []);
});

// 2026-12-20：失败列表里的人不再被新一批收回（用户：「之前失败的人就不要再拉了」）——原来这里是"从失败列表收回"
test('入队去重；失败列表里的人不收回', () => {
  let s = Q.enqueue(Q.emptyState(), [e('1'), e('2')], 's', 1).state;
  s = Q.applyResult(s, '1', 'fail', 2);                       // 1 进失败列表
  const r = Q.enqueue(s, [e('2'), e(' 2 '), e('1'), e('3')], 's2', 3);
  assert.strictEqual(r.added, 1);  assert.strictEqual(r.dupes, 2);  assert.strictEqual(r.skipped, 1);
  assert.deepStrictEqual(r.state.items.map((i) => i.uid), ['2', '3']);
  assert.deepStrictEqual(r.state.failed.map((f) => f.uid), ['1']);
});

test('applyResult：ok/already 出队计数并清零连续失败；skipped 出队不计请求', () => {
  let s = Q.enqueue(Q.emptyState(), uids(6), 's', 1).state;
  s = Q.applyResult(s, '1', 'fail', 2);                       // 失败：直接出队，算 1 个连续失败的人
  assert.strictEqual(s.consecutiveFail, 1);
  s = Q.applyResult(s, '1', 'ok', 3);                           // 1 已不在队头，迟到的上报被忽略
  assert.strictEqual(s.counts.done, 0);
  s = Q.applyResult(s, '2', 'ok', 3);
  assert.strictEqual(s.consecutiveFail, 0);
  assert.deepStrictEqual(s.items.map((i) => i.uid), ['3', '4', '5', '6']);
  assert.strictEqual(s.counts.done, 1);
  assert.strictEqual(s.trial.sent, 2);                          // fail + ok

  s = Q.applyResult(s, '3', 'fail', 4);
  assert.strictEqual(s.consecutiveFail, 1);
  s = Q.applyResult(s, '3', 'already', 5);                      // 队头已是 4，3 的上报被忽略
  assert.strictEqual(s.counts.already, 0);
  s = Q.applyResult(s, '4', 'already', 6);
  assert.strictEqual(s.counts.already, 1);
  assert.strictEqual(s.counts.done, 2);                         // done = 成功总数（ok + already），already 是其子集
  assert.strictEqual(s.consecutiveFail, 0);                     // 重复拉黑也说明登录和接口是通的：清零
  assert.strictEqual(s.trial.sent, 4);

  s = Q.applyResult(s, '5', 'fail', 7);
  assert.strictEqual(s.consecutiveFail, 1);
  const before = s;
  s = Q.applyResult(s, '6', 'skipped', 8);
  assert.strictEqual(s.counts.skipped, 1);
  assert.strictEqual(s.trial.sent, before.trial.sent);          // skipped 没发请求，不计试跑
  assert.strictEqual(s.consecutiveFail, 1);                     // skipped 不影响连续失败
  assert.deepStrictEqual(s.items, []);
});

test('applyResult：fail 出队进失败列表，计 1 个连续失败的人和 1 次已发请求', () => {
  let s = Q.enqueue(Q.emptyState(), [e('1', 'a'), e('2', 'b')], 'src', 1).state;
  s = Q.applyResult(s, '1', 'fail', 5);
  assert.deepStrictEqual(s.items.map((i) => i.uid), ['2']);
  assert.deepStrictEqual(s.failed, [{ uid: '1', label: 'a', source: 'src', addedAt: 1, failedAt: 5 }]);
  assert.strictEqual(s.counts.failed, 1);
  assert.strictEqual(s.consecutiveFail, 1);
  assert.strictEqual(s.trial.sent, 1);

  const t = Q.applyResult(s, '2', 'fail', 6);
  assert.deepStrictEqual(t.items, []);                          // 不留队头、不重试
  assert.deepStrictEqual(t.failed.map((f) => f.uid), ['1', '2']);
  assert.strictEqual(t.counts.failed, 2);
  assert.strictEqual(t.consecutiveFail, 2);
  assert.strictEqual(t.trial.sent, 2);
  assert.strictEqual(t.status, 'idle');                         // 队列跑空
});

test('applyResult：连续第 30 个人失败时自动暂停 fails', () => {
  let s = Q.enqueue(Q.emptyState(), uids(32), 's', 1).state;
  s = reportN(s, 29, 'fail', 2);
  assert.strictEqual(s.status, 'running');                     // 才 29 个人失败
  s = Q.applyResult(s, '30', 'fail', 50);
  assert.strictEqual(s.status, 'paused');
  assert.deepStrictEqual(s.pause, { code: 'fails', at: 50, retryAt: 50 + 10 * 60 * 1000 });
  assert.deepStrictEqual(s.items.map((i) => i.uid), ['31', '32']);   // 剩下的人保留
});

test('applyResult：用户已暂停时，连续失败不改写暂停原因', () => {
  let s = Q.enqueue(Q.emptyState(), uids(15), 's', 1).state;
  s = Q.pauseQueue(s, 'user', 2);
  s = reportN(s, 12, 'fail');
  assert.deepStrictEqual(s.pause, { code: 'user', at: 2 });
});

test('applyResult：试跑满 300 自动暂停 trial；resume 后 trial.passed=true，再满 300 不再暂停', () => {
  let s = Q.enqueue(Q.emptyState(), uids(700), 's', 1).state;
  s = reportN(s, 299, 'ok');
  assert.strictEqual(s.status, 'running');
  s = reportN(s, 1, 'ok', 1000);
  assert.strictEqual(s.status, 'paused');
  assert.deepStrictEqual(s.pause, { code: 'trial', at: 1000 });
  assert.strictEqual(s.trial.sent, 300);
  assert.strictEqual(s.trial.passed, false);
  assert.strictEqual(s.items.length, 400);

  s = Q.resumeQueue(s);
  assert.strictEqual(s.status, 'running');
  assert.strictEqual(s.pause, null);
  assert.strictEqual(s.trial.passed, true);
  s = reportN(s, 300, 'ok', 2000);
  assert.strictEqual(s.status, 'running');
  assert.strictEqual(s.items.length, 100);
  assert.strictEqual(s.counts.done, 600);
});

test('applyResult：试跑计数含 fail/transient/already，skipped 不算', () => {
  let s = Q.enqueue(Q.emptyState(), uids(400), 's', 1).state;
  s = reportN(s, 50, 'skipped');
  assert.strictEqual(s.trial.sent, 0);
  for (let i = 0; i < 100; i++) {
    if (i % 4 === 0) s = Q.applyResult(s, Q.head(s).uid, 'transient', 10);   // 每 4 人前插 1 个没收到回应的人（排到队尾）
    s = Q.applyResult(s, Q.head(s).uid, i % 2 ? 'already' : 'ok', 11);       // ok 清零连续失败
  }
  assert.strictEqual(s.trial.sent, 125);
  assert.strictEqual(s.status, 'running');
  s = reportN(s, 75, 'ok');
  assert.strictEqual(s.trial.sent, 200);
  for (let i = 0; i < 25; i++) {                                // 每 4 人失败 1 个：不连续，不暂停
    s = Q.applyResult(s, Q.head(s).uid, 'fail', 12);
    for (let k = 0; k < 3; k++) s = Q.applyResult(s, Q.head(s).uid, 'ok', 13);
  }
  assert.strictEqual(s.trial.sent, 300);
  assert.strictEqual(s.status, 'paused');
  assert.strictEqual(s.pause.code, 'trial');
});

test('applyResult：队列跑空转 idle（试跑未满不算通过）', () => {
  let s = Q.enqueue(Q.emptyState(), uids(3), 's', 1).state;
  s = reportN(s, 3, 'ok');
  assert.strictEqual(s.status, 'idle');
  assert.strictEqual(s.pause, null);
  assert.deepStrictEqual(s.items, []);
  assert.strictEqual(s.trial.sent, 3);
  assert.strictEqual(s.trial.passed, false);
  assert.strictEqual(Q.head(s), null);
  // 下次入队接着累计试跑
  s = Q.enqueue(s, uids(2, 10), 's', 50).state;
  assert.strictEqual(s.status, 'running');
  s = reportN(s, 2, 'ok');
  assert.strictEqual(s.trial.sent, 5);
});

test('队头不是该 uid 时上报被忽略', () => {
  const s = Q.enqueue(Q.emptyState(), [e('1'), e('2')], 's', 1).state;
  assert.deepStrictEqual(Q.applyResult(s, '2', 'ok', 2), s);
  assert.deepStrictEqual(Q.applyResult(Q.clearQueue(s), '1', 'ok', 2), Q.clearQueue(s));
});

test('applyResult：uid 经 normalizeUid 与队头比较；未知结果被忽略', () => {
  const s = Q.enqueue(Q.emptyState(), [e('1'), e('2')], 's', 1).state;
  assert.deepStrictEqual(Q.applyResult(s, 1, 'ok', 2).items.map((i) => i.uid), ['2']);
  assert.deepStrictEqual(Q.applyResult(s, ' 1 ', 'ok', 2).items.map((i) => i.uid), ['2']);
  assert.deepStrictEqual(Q.applyResult(s, '1', 'ratelimited', 2), s);
  assert.deepStrictEqual(Q.applyResult(s, '1', 'bogus', 2), s);
});

test('resumeQueue：仅 paused→running（队列空则 idle）；clearQueue 清 items/failed/counts，保留 trial，paused 时保留暂停', () => {
  // running / idle 时 resume 不变
  const running = Q.enqueue(Q.emptyState(), uids(3), 's', 1).state;
  assert.deepStrictEqual(Q.resumeQueue(running), running);
  assert.deepStrictEqual(Q.resumeQueue(Q.emptyState()), Q.emptyState());

  // paused（user）→ running，清零连续失败，不置 trial.passed
  let p = Q.applyResult(running, '1', 'transient', 2);
  p = Q.pauseQueue(p, 'user', 3);
  assert.strictEqual(p.status, 'paused');
  let r = Q.resumeQueue(p);
  assert.strictEqual(r.status, 'running');
  assert.strictEqual(r.pause, null);
  assert.strictEqual(r.consecutiveFail, 0);
  assert.strictEqual(r.trial.passed, false);

  // 队列空的 paused → idle
  const emptyPaused = Q.pauseQueue(Q.emptyState(), 'user', 5);
  assert.strictEqual(emptyPaused.status, 'paused');
  r = Q.resumeQueue(emptyPaused);
  assert.strictEqual(r.status, 'idle');
  assert.strictEqual(r.pause, null);

  // 已暂停时再 pause 不覆盖第一个原因（否则 trial 暂停会被 user 覆盖，继续后试跑不算通过）
  const trialPaused = { ...Q.pauseQueue(running, 'trial', 6) };
  assert.deepStrictEqual(Q.pauseQueue(trialPaused, 'user', 7).pause, { code: 'trial', at: 6 });

  // clearQueue
  let s = Q.enqueue(Q.emptyState(), uids(5), 's', 1).state;
  s = Q.applyResult(s, '1', 'ok', 2);
  s = Q.applyResult(s, '2', 'fail', 3);
  s = Q.applyResult(s, '3', 'skipped', 4);
  // 运行中清空 → idle
  const cr = Q.clearQueue(s);
  assert.deepStrictEqual(cr.items, []);
  assert.deepStrictEqual(cr.failed, []);
  assert.deepStrictEqual(cr.counts, { done: 0, already: 0, failed: 0, skipped: 0, gone: 0 });
  assert.strictEqual(cr.pause, null);
  assert.strictEqual(cr.status, 'idle');
  assert.strictEqual(cr.consecutiveFail, 0);
  assert.deepStrictEqual(cr.trial, { sent: 2, passed: false });
  // 暂停中清空：只清名单与计数，暂停原样保留（暂停只有「继续」能解除）
  s = Q.pauseQueue(s, 'user', 5);
  const c = Q.clearQueue(s);
  assert.deepStrictEqual(c.items, []);
  assert.deepStrictEqual(c.failed, []);
  assert.deepStrictEqual(c.counts, { done: 0, already: 0, failed: 0, skipped: 0, gone: 0 });
  assert.deepStrictEqual(c.pause, { code: 'user', at: 5 });
  assert.strictEqual(c.status, 'paused');
  assert.deepStrictEqual(c.trial, { sent: 2, passed: false });

  const passed = Q.clearQueue(Q.resumeQueue(reportN(Q.enqueue(Q.emptyState(), uids(301), 's', 1).state, 300, 'ok')));
  assert.deepStrictEqual(passed.trial, { sent: 300, passed: true });   // 清空不重置试跑通过标记
});

test('暂停中「清空」不解除暂停：清空后再入队仍 paused，只有继续能解除（含试跑闸门）', () => {
  // fails / ratelimited / whitelist 暂停：清空 + 入队不得变回 running
  let f = Q.enqueue(Q.emptyState(), uids(32), 's', 1).state;
  f = reportN(f, 30, 'fail');
  assert.deepStrictEqual([f.status, f.pause.code], ['paused', 'fails']);
  for (const code of ['ratelimited', 'whitelist']) {
    const p = Q.pauseQueue(Q.enqueue(Q.emptyState(), uids(2), 's', 1).state, code, 2);
    const r = Q.enqueue(Q.clearQueue(p), uids(2, 100), 's', 3).state;
    assert.strictEqual(r.status, 'paused');
    assert.deepStrictEqual(r.pause, p.pause);                  // 清空 + 再入队都不改暂停信息
  }
  const fr = Q.enqueue(Q.clearQueue(f), uids(2, 100), 's', 50).state;
  assert.strictEqual(fr.status, 'paused');
  assert.strictEqual(fr.pause.code, 'fails');

  // 试跑暂停：清空 + 入队不得再发请求；之后点继续才算试跑通过
  let t = reportN(Q.enqueue(Q.emptyState(), uids(301), 's', 1).state, 300, 'ok');
  assert.deepStrictEqual([t.status, t.pause.code], ['paused', 'trial']);
  t = Q.enqueue(Q.clearQueue(t), uids(2, 1000), 's', 400).state;
  assert.strictEqual(t.status, 'paused');
  assert.deepStrictEqual(t.pause.code, 'trial');
  t = Q.resumeQueue(t);
  assert.strictEqual(t.status, 'running');
  assert.deepStrictEqual(t.trial, { sent: 300, passed: true });

  // 暂停中清空到 0 人后点继续 → idle，暂停解除
  const emptyResumed = Q.resumeQueue(Q.clearQueue(Q.pauseQueue(Q.enqueue(Q.emptyState(), uids(2), 's', 1).state, 'trial', 2)));
  assert.strictEqual(emptyResumed.status, 'idle');
  assert.strictEqual(emptyResumed.pause, null);
  assert.strictEqual(emptyResumed.trial.passed, true);
});

test('requeueFailed：失败列表整体追加到队尾并清空失败列表，不改变 paused 状态', () => {
  let s = Q.enqueue(Q.emptyState(), [e('1', 'a'), e('2', 'b'), e('3'), e('4'), e('5')], 'src', 1).state;
  s = Q.applyResult(s, '1', 'fail', 2);
  s = Q.applyResult(s, '2', 'fail', 3);
  s = Q.applyResult(s, '3', 'ok', 4);
  s = Q.pauseQueue(s, 'user', 5);
  const r = Q.requeueFailed(s, 9);
  assert.deepStrictEqual(r.items.map((i) => i.uid), ['4', '5', '1', '2']);
  assert.deepStrictEqual(r.items[2], { uid: '1', label: 'a', source: 'src', addedAt: 9 });   // 去掉 failedAt
  assert.deepStrictEqual(r.failed, []);
  assert.strictEqual(r.status, 'paused');
  assert.deepStrictEqual(r.pause, s.pause);

  // 空闲（已跑完）时重新入队 → running
  let t = Q.enqueue(Q.emptyState(), [e('1'), e('2')], 's', 1).state;
  t = Q.applyResult(t, '1', 'fail', 2);
  t = Q.applyResult(t, '2', 'ok', 3);
  assert.strictEqual(t.status, 'idle');
  const t2 = Q.requeueFailed(t, 4);
  assert.strictEqual(t2.status, 'running');
  assert.deepStrictEqual(t2.items.map((i) => i.uid), ['1']);

  // 失败列表为空时不变
  assert.deepStrictEqual(Q.requeueFailed(Q.emptyState(), 1), Q.emptyState());
});

test('纯函数：不修改入参', () => {
  let s = Q.enqueue(Q.emptyState(), uids(4), 's', 1).state;
  s = Q.applyResult(s, '1', 'fail', 2);
  const snap = JSON.parse(JSON.stringify(s));
  const entries = [e(' 9 ', 'x'), e('1')];
  const entriesSnap = JSON.parse(JSON.stringify(entries));

  const outs = [
    Q.enqueue(s, entries, 's2', 4).state,
    Q.applyResult(s, '2', 'ok', 5),
    Q.applyResult(s, '2', 'fail', 5),
    Q.applyResult(s, '2', 'transient', 5),
    Q.applyResult(s, '2', 'skipped', 5),
    Q.pauseQueue(s, 'user', 6),
    Q.resumeQueue(Q.pauseQueue(s, 'trial', 6)),
    Q.clearQueue(s),
    Q.requeueFailed(s, 7),
  ];
  assert.deepStrictEqual(JSON.parse(JSON.stringify(s)), snap);
  assert.deepStrictEqual(entries, entriesSnap);
  for (const o of outs) assert.notStrictEqual(o, s);
  // 返回值的嵌套对象也不与入参共享（改返回值不会污染入参）
  const o = Q.applyResult(s, '2', 'ok', 5);
  o.counts.done = 999; o.trial.sent = 999; o.items.push('x'); o.failed.push('y');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(s)), snap);
});

// ── 2026-12-19 真机：队头一个人的拉黑请求反复出错，队列永远卡在他身上。先是改成"累计 3 次移入失败列表"，
// 同日用户要求干脆不重试：失败一次就进失败列表（新规则的测试在文件末尾「失败就跳过」一组）。
test('出错的人不会卡住队列：不管是被拒绝还是没收到回应，用户暂停 → 继续后，队头都是下一个人', () => {
  for (const result of ['fail', 'transient']) {
    let s = Q.enqueue(Q.emptyState(), [e('1'), e('2'), e('3')], 's', 1).state;
    s = Q.applyResult(s, '1', result, 2, '接口返回 HTTP 400');
    s = Q.pauseQueue(s, 'user', 4);
    assert.strictEqual(Q.head(Q.resumeQueue(s)).uid, '2', result);
  }
});
test('lastError：失败 / 没收到回应都记下最近错误，成功后清掉', () => {
  let s = Q.enqueue(Q.emptyState(), [e('1'), e('2')], 's', 1).state;
  s = Q.applyResult(s, '1', 'transient', 2, '接口返回 HTTP 403');
  assert.deepStrictEqual(s.lastError, { uid: '1', message: '接口返回 HTTP 403', at: 2 });
  s = Q.applyResult(s, '2', 'ok', 3);
  assert.strictEqual(s.lastError, null);
});
test('重新入队失败列表：不带 reason / failedAt / tries', () => {
  let s = Q.enqueue(Q.emptyState(), [e('1')], 's', 1).state;
  s.items[0] = { ...s.items[0], tries: 2 };                               // 升级前留下的重试计数
  s = Q.applyResult(s, '1', 'fail', 5, 'HTTP 400');
  assert.strictEqual(s.failed[0].tries, undefined);
  s.failed[0] = { ...s.failed[0], tries: 3 };                             // 更早的旧数据：失败条目里也可能带
  s = Q.requeueFailed(s, 20);
  assert.deepStrictEqual(Object.keys(s.items[0]).sort(), ['addedAt', 'label', 'source', 'uid']);
});

test('fail 上报带原因：失败条目记 reason、lastError 更新', () => {
  let s = Q.enqueue(Q.emptyState(), [e('1'), e('2')], 's', 1).state;
  s = Q.applyResult(s, '1', 'fail', 2, '用户不存在');
  assert.strictEqual(s.failed[0].reason, '用户不存在');
  assert.deepStrictEqual(s.lastError, { uid: '1', message: '用户不存在', at: 2 });
});
test('重新入队失败列表：带 reason 的失败条目重新入队后不带 reason', () => {
  let s = Q.enqueue(Q.emptyState(), [e('1'), e('2')], 's', 1).state;
  s = Q.applyResult(s, '1', 'fail', 2, '用户不存在');
  s = Q.requeueFailed(s, 20);
  assert.deepStrictEqual(Object.keys(s.items.find((i) => i.uid === '1')).sort(), ['addedAt', 'label', 'source', 'uid']);
});
test('clearQueue 清掉 lastError', () => {
  let s = Q.enqueue(Q.emptyState(), [e('1'), e('2')], 's', 1).state;
  s = Q.applyResult(s, '1', 'transient', 2, 'Failed to fetch');
  assert.strictEqual(Q.clearQueue(s).lastError, null);
});

// ── 2026-12-19 本批总数（小条进度环的分母，spec §5.3）──
const total = (s) => (s.batch ? s.batch.total : 0);

test('batch：emptyState 不带 batch；空队列入队时 total = 本次加入数', () => {
  assert.strictEqual('batch' in Q.emptyState(), false);
  const { state } = Q.enqueue(Q.emptyState(), uids(3), 's', 1);
  assert.deepStrictEqual(state.batch, { total: 3 });
});

test('batch：非空时再入队累加，只算真正加入的人（重复的不算）', () => {
  let s = Q.enqueue(Q.emptyState(), uids(3), 's', 1).state;
  s = Q.enqueue(s, [e('3'), e('4'), e('5')], 's', 2).state;       // 3 已在队列
  assert.strictEqual(total(s), 5);
});

test('batch：跑空后再入队重新计数（累计 counts 不影响）', () => {
  let s = Q.enqueue(Q.emptyState(), uids(2), 's', 1).state;
  s = reportN(s, 2, 'ok');
  assert.strictEqual(s.items.length, 0);
  assert.strictEqual(s.counts.done, 2);
  s = Q.enqueue(s, uids(4, 10), 's', 9).state;
  assert.strictEqual(total(s), 4);
});

test('batch：失败的重新入队——队列空时重置为收回人数，非空时累加', () => {
  let s = Q.enqueue(Q.emptyState(), uids(2), 's', 1).state;
  s = reportN(s, 2, 'fail');                                       // 两人进失败列表，队列空
  const a = Q.requeueFailed({ ...s, status: 'idle', pause: null }, 5);
  assert.strictEqual(total(a), 2);
  let b = Q.enqueue(Q.emptyState(), uids(3), 's', 1).state;
  b = Q.applyResult(b, '1', 'fail', 2);                            // 剩 2 人 + 1 失败
  assert.strictEqual(total(Q.requeueFailed(b, 3)), 4);
});

test('batch：清空后不再带 batch；不修改入参', () => {
  const s = Q.enqueue(Q.emptyState(), uids(3), 's', 1).state;
  const before = JSON.stringify(s);
  assert.strictEqual('batch' in Q.clearQueue(s), false);
  assert.strictEqual(JSON.stringify(s), before);
});

test('batch：applyResult / pause / resume 原样带着 batch，且不与入参共用对象', () => {
  const s = Q.enqueue(Q.emptyState(), uids(3), 's', 1).state;
  const n = Q.applyResult(s, '1', 'ok', 2);
  assert.deepStrictEqual(n.batch, { total: 3 });
  assert.notStrictEqual(n.batch, s.batch);
  assert.deepStrictEqual(Q.resumeQueue(Q.pauseQueue(s, 'user', 3)).batch, { total: 3 });
});

// ── 2026-12-19 用户反馈「每次失败都要手动点继续」：一个人失败不暂停，队列接着跑。
test('单个人失败：进失败列表但不暂停，队列继续跑下一个人；有人成功即清零连续失败', () => {
  let s = Q.enqueue(Q.emptyState(), [e('1'), e('2'), e('3')], 's', 1).state;
  s = reportN(s, 1, 'fail');
  assert.deepStrictEqual(s.items.map((i) => i.uid), ['2', '3']);
  assert.strictEqual(s.failed.length, 1);
  assert.strictEqual(s.status, 'running');
  assert.strictEqual(s.consecutiveFail, 1);
  s = Q.applyResult(s, '2', 'ok', 20);
  assert.strictEqual(s.consecutiveFail, 0);
});
test('成片失败但夹着成功：不暂停，跑到底', () => {
  let s = Q.enqueue(Q.emptyState(), uids(40), 's', 1).state;
  for (let i = 0; i < 4; i++) { s = reportN(s, 9, 'fail'); s = reportN(s, 1, 'ok'); }
  assert.strictEqual(s.status, 'idle');                  // 跑完了，从未暂停
  assert.strictEqual(s.failed.length, 36);
});

// ── 2026-12-19 用户同意：整体性暂停（限流 / 连续 10 人失败 / 白名单核对失败）自动重试，
// 间隔 10 分钟 → 30 分钟 → 1 小时；连续 3 次自动重试都没有任何人拉黑成功才彻底停下等用户。
const MIN = 60 * 1000;
const three = () => Q.enqueue(Q.emptyState(), uids(30), 's', 1).state;
test('自动重试：ratelimited / whitelist / fails 暂停带 retryAt（首次 10 分钟后）；user / trial 不带', () => {
  assert.deepStrictEqual(Q.AUTO_RETRY_DELAYS_MS, [10 * MIN, 30 * MIN, 60 * MIN]);
  assert.deepStrictEqual(Q.pauseQueue(three(), 'ratelimited', 1000).pause, { code: 'ratelimited', at: 1000, retryAt: 1000 + 10 * MIN });
  assert.deepStrictEqual(Q.pauseQueue(three(), 'whitelist', 1000).pause, { code: 'whitelist', at: 1000, retryAt: 1000 + 10 * MIN });
  assert.deepStrictEqual(Q.pauseQueue(three(), 'user', 1000).pause, { code: 'user', at: 1000 });
  const f = reportN(three(), 30, 'fail', 500);
  assert.deepStrictEqual(f.pause, { code: 'fails', at: 529, retryAt: 529 + 10 * MIN });
  let t = Q.enqueue(Q.emptyState(), uids(400), 's', 1).state;
  t = reportN(t, 300, 'ok');
  assert.deepStrictEqual(Object.keys(t.pause).sort(), ['at', 'code']);          // trial：不自动恢复
});
test('autoResumeDue：没到点原样返回；到点恢复运行并记 1 次自动重试', () => {
  const p = Q.pauseQueue(three(), 'ratelimited', 1000);
  assert.strictEqual(Q.autoResumeDue(p, 1000 + 10 * MIN - 1), p);
  const r = Q.autoResumeDue(p, 1000 + 10 * MIN);
  assert.strictEqual(r.status, 'running');
  assert.strictEqual(r.pause, null);
  assert.strictEqual(r.autoRetries, 1);
  assert.strictEqual(r.consecutiveFail, 0);
  const u = Q.pauseQueue(three(), 'user', 1000);
  assert.strictEqual(Q.autoResumeDue(u, 1e15), u);                              // 用户暂停永不自动恢复
});
test('自动重试间隔递增 10→30→60 分钟；第 3 次重试后再暂停就不再自动恢复', () => {
  let s = Q.pauseQueue(three(), 'ratelimited', 0);
  s = Q.autoResumeDue(s, s.pause.retryAt);
  s = Q.pauseQueue(s, 'ratelimited', 5000);
  assert.strictEqual(s.pause.retryAt, 5000 + 30 * MIN);
  s = Q.autoResumeDue(s, s.pause.retryAt);
  s = Q.pauseQueue(s, 'fails', 9000);
  assert.strictEqual(s.pause.retryAt, 9000 + 60 * MIN);
  s = Q.autoResumeDue(s, s.pause.retryAt);
  assert.strictEqual(s.autoRetries, 3);
  s = Q.pauseQueue(s, 'ratelimited', 20000);
  assert.deepStrictEqual(s.pause, { code: 'ratelimited', at: 20000, exhausted: true });   // 彻底停，等用户
  assert.strictEqual(Q.autoResumeDue(s, 1e15), s);
});
test('自动重试后只要有人拉黑成功就重新计数；用户手动点继续也重新计数', () => {
  let s = Q.pauseQueue(three(), 'ratelimited', 0);
  s = Q.autoResumeDue(s, s.pause.retryAt);
  s = Q.applyResult(s, '1', 'ok', 1);
  assert.strictEqual(s.autoRetries, 0);
  s = Q.pauseQueue(s, 'ratelimited', 100);
  assert.strictEqual(s.pause.retryAt, 100 + 10 * MIN);
  let u = Q.pauseQueue(three(), 'ratelimited', 0);
  u = Q.autoResumeDue(u, u.pause.retryAt);
  u = Q.resumeQueue(Q.pauseQueue(u, 'ratelimited', 50));
  assert.strictEqual(u.autoRetries, 0);
});
test('暂停中入队不恢复，也不改 retryAt；自动恢复时队列已空则转 idle', () => {
  const p = Q.pauseQueue(three(), 'ratelimited', 1000);
  assert.deepStrictEqual(Q.enqueue(p, [e('99')], 's', 2000).state.pause, p.pause);
  const c = Q.clearQueue(p);
  assert.strictEqual(Q.autoResumeDue(c, c.pause.retryAt).status, 'idle');
});

// ── 失败率闸门的沿革：对抗审查 9b99c79 指出"每人重试 3 次 + 按人计"时，微博部分拒绝会让请求数无上限，于是加过
// "最近 10 人里 5 人失败""最近 20 次请求里 10 次失败"两道闸门。用户随后要求失败就跳过、不重试：每人只发 1 次请求，
// 请求总数不超过队列人数，这两道闸门连同重试一起去掉，只留"连续 10 人失败"的整体性故障保险（测试在文件末尾）。
function feed(s, pattern, rounds) {
  // pattern: 'O' 成功 / 'F' 失败 / 'S' 白名单跳过；返回 { s, requests }
  let requests = 0;
  for (let r = 0; r < rounds && s.status === 'running'; r++) {
    for (const ch of pattern) {
      if (s.status !== 'running') break;
      const h = Q.head(s); if (!h) break;
      if (ch === 'S') { s = Q.applyResult(s, h.uid, 'skipped', 1); continue; }
      s = Q.applyResult(s, h.uid, ch === 'O' ? 'ok' : 'fail', 1); requests++;
    }
  }
  return { s, requests };
}
const big = () => { const s = Q.enqueue(Q.emptyState(), uids(2000), 's', 1).state; s.trial.passed = true; return s; };
test('部分失败不暂停、请求数有上限：每 3 人成功 1 个，2000 人跑完恰好 2000 次请求', () => {
  for (const pattern of ['FFO', 'OF', 'OFFFFFFFFF']) {
    const { s, requests } = feed(big(), pattern, 1000);
    assert.strictEqual(s.status, 'idle', pattern);
    assert.strictEqual(s.pause, null, pattern);
    assert.strictEqual(requests, 2000, pattern);
    assert.strictEqual(s.failed.length + s.counts.done, 2000, pattern);
  }
});
test('零星失败不暂停：每 7 人 1 个失败，2000 人跑完；白名单跳过的人不计入', () => {
  for (const pattern of ['OOOOOOF', 'FSSSSSSSSSOOOOOO']) {
    const a = feed(big(), pattern, 1000).s;
    assert.strictEqual(a.status, 'idle', pattern);
    assert.strictEqual(a.pause, null, pattern);
  }
});
test('全部失败：第 30 个人就停，只发 30 次请求，其余 1970 人留在队列里', () => {
  const { s, requests } = feed(big(), 'F', 1000);
  assert.strictEqual(s.pause.code, 'fails');
  assert.strictEqual(requests, 30);
  assert.strictEqual(s.items.length, 1970);
});

// ── 2026-12-19 对抗审查 2c5d8a9（自动重试）──
test('用户点暂停必须压住自动重试：自动暂停后再点暂停 → 去掉 retryAt、标 held，到点也不恢复', () => {
  const p = Q.pauseQueue(three(), 'ratelimited', 1000);
  const u = Q.pauseQueue(p, 'user', 2000);
  assert.strictEqual(u.pause.code, 'ratelimited');              // 原因保留用于显示
  assert.strictEqual(u.pause.retryAt, undefined);
  assert.strictEqual(u.pause.held, true);
  assert.strictEqual(Q.autoResumeDue(u, 1e15), u);
  assert.strictEqual(Q.resumeQueue(u).status, 'running');       // 点继续照常恢复
});
test('autoResumeDue 只认可自动重试的原因：user 暂停即使带脏的 retryAt 也不恢复', () => {
  const s = { ...Q.pauseQueue(three(), 'user', 1), };
  s.pause = { code: 'user', at: 1, retryAt: 5 };
  assert.strictEqual(Q.autoResumeDue(s, 1e15), s);
});
test('重复拉黑成功（already）不算风控解除：不清自动重试计数；新拉黑成功（ok）才清', () => {
  let s = Q.pauseQueue(three(), 'ratelimited', 0);
  s = Q.autoResumeDue(s, s.pause.retryAt);
  s = Q.applyResult(s, '1', 'already', 1);
  assert.strictEqual(s.autoRetries, 1);
  s = Q.applyResult(s, '2', 'ok', 2);
  assert.strictEqual(s.autoRetries, 0);
});
test('每日上限：24 小时内自动恢复满 6 次后不再给 retryAt（即使每轮都有人成功），标 exhausted；过了 24 小时恢复', () => {
  let s = Q.enqueue(Q.emptyState(), uids(50), 's', 1).state; s.trial.passed = true;
  let t = 0;
  for (let i = 0; i < 6; i++) {
    s = Q.pauseQueue(s, 'ratelimited', t);
    assert.ok(Number.isFinite(s.pause.retryAt), `第 ${i + 1} 次应可自动重试`);
    t = s.pause.retryAt;
    s = Q.autoResumeDue(s, t);
    s = Q.applyResult(s, Q.head(s).uid, 'ok', t + 1);           // 每轮成功 1 人 → 计数清零，仍受每日上限约束
  }
  s = Q.pauseQueue(s, 'ratelimited', t + 10);
  assert.strictEqual(s.pause.retryAt, undefined);
  assert.strictEqual(s.pause.exhausted, true);
  let later = Q.resumeQueue(s);
  later = Q.pauseQueue(later, 'ratelimited', t + 25 * 3600 * 1000);
  assert.ok(Number.isFinite(later.pause.retryAt));
});
test('连续 3 次自动重试无人成功后再暂停：标 exhausted', () => {
  let s = Q.pauseQueue(three(), 'ratelimited', 0);
  for (let i = 0; i < 3; i++) { s = Q.autoResumeDue(s, s.pause.retryAt); s = Q.pauseQueue(s, 'ratelimited', s.autoLog[s.autoLog.length - 1] + 5); }
  assert.deepStrictEqual([s.pause.retryAt, s.pause.exhausted], [undefined, true]);
});
test('试跑闸门待确认时不自动重试：第 300 个请求同时触发连续 30 人失败暂停 → 不带 retryAt', () => {
  let s = Q.enqueue(Q.emptyState(), uids(400), 's', 1).state;
  s = reportN(s, 270, 'ok');
  s = reportN(s, 30, 'fail');
  assert.strictEqual(s.trial.sent, 300);
  assert.strictEqual(s.pause.code, 'fails');
  assert.strictEqual(s.pause.retryAt, undefined);
});
test('新一批入队把空闲队列拉起来时，自动重试计数清零（不把上一批的次数带过来）', () => {
  let s = Q.pauseQueue(Q.enqueue(Q.emptyState(), uids(1), 's', 1).state, 'ratelimited', 0);
  s = Q.autoResumeDue(s, s.pause.retryAt);
  s = Q.applyResult(s, '1', 'fail', 5);
  assert.strictEqual(s.status, 'idle');
  assert.strictEqual(Q.enqueue(s, [e('7')], 's', 9).state.autoRetries, 0);
});

test('gone（账号不存在）：直接出队记入 counts.gone，不进失败列表、不算连续失败、不进失败率窗口，但算一次已发请求', () => {
  let s = Q.enqueue(Q.emptyState(), uids(20), 's', 1).state;
  s = Q.applyResult(s, '1', 'fail', 2);
  s = Q.applyResult(s, '2', 'fail', 3);
  const fails = (st) => st.recent.filter((x) => x === 1).length;
  const before = { cf: s.consecutiveFail, fails: fails(s), sent: s.trial.sent };
  s = reportN(s, 5, 'gone');
  assert.strictEqual(s.counts.gone, 5);
  assert.strictEqual(s.failed.length, 2);
  assert.strictEqual(s.consecutiveFail, before.cf);
  assert.strictEqual(fails(s), before.fails);                  // 不算进失败率
  assert.strictEqual(s.trial.sent, before.sent + 5);
  assert.strictEqual(s.status, 'running');
  assert.strictEqual(Q.head(s).uid, '8');
  assert.strictEqual(Q.clearQueue(s).counts.gone, 0);
});

// ── 2026-12-19 合并前终审 ──
// （2026-12-20：「最近 10 人里 8 个 gone 就暂停」那道保险已去掉，改由执行器的对照检查把关，见文件末尾与 test/queuerunner.test.js）
test('零星的账号不存在不触发保险：每 3 人 1 个 gone，跑完不暂停', () => {
  let s = Q.enqueue(Q.emptyState(), uids(300), 's', 1).state; s.trial.passed = true;
  for (let i = 0; i < 100 && s.status === 'running'; i++) { s = reportN(s, 2, 'ok'); s = reportN(s, 1, 'gone'); }
  assert.strictEqual(s.status, 'idle');
});
test('用户点继续后每日自动重试上限重新计（人在场确认过）', () => {
  let s = Q.pauseQueue(three(), 'ratelimited', 0);
  s = Q.autoResumeDue(s, s.pause.retryAt);
  assert.strictEqual(s.autoLog.length, 1);
  s = Q.resumeQueue(Q.pauseQueue(s, 'ratelimited', s.autoLog[0] + 1));
  assert.deepStrictEqual(s.autoLog, []);
});
test('防线：held 的暂停即使残留 retryAt 也不自动恢复', () => {
  const s = Q.pauseQueue(three(), 'ratelimited', 0);
  s.pause = { ...s.pause, held: true };
  assert.strictEqual(Q.autoResumeDue(s, 1e15), s);
});

// ── 2026-12-19 合入 main（auto-retry）：batch.total 在 main 新增 / 改动的状态路径上保持一致 ──
const batchOk = (s) => !s.batch || s.batch.total >= s.items.length;

test('合入 main：emptyState 带 main 的新字段（recent / goneOk / autoRetries / autoLog / counts.gone），仍不带 batch', () => {
  const s = Q.emptyState();
  assert.strictEqual('batch' in s, false);
  assert.deepStrictEqual([s.recent, s.goneOk, s.autoRetries, s.autoLog, s.counts.gone], [[], false, 0, [], 0]);
});

test('合入 main：gone 出队不改 batch.total（算已处理），total 始终不小于剩余人数；不与入参共用对象', () => {
  let s = Q.enqueue(Q.emptyState(), uids(4), 's', 1).state;
  const before = s;
  s = Q.applyResult(s, '1', 'gone', 2, '用户不存在');
  assert.deepStrictEqual(s.batch, { total: 4 });
  assert.notStrictEqual(s.batch, before.batch);
  assert.deepStrictEqual(before.batch, { total: 4 });
  assert.strictEqual(s.items.length, 3);
  assert.strictEqual(s.counts.gone, 1);
  assert.ok(batchOk(s));
});

test('合入 main：连着 8 个 gone 不暂停，batch 不变；旧数据的 gone 暂停点继续后 batch 也不变；清空删掉 batch', () => {
  let s = Q.enqueue(Q.emptyState(), uids(12), 's', 1).state;
  s = reportN(s, 8, 'gone');
  assert.strictEqual(s.status, 'running');
  assert.deepStrictEqual(s.batch, { total: 12 });
  s = Q.resumeQueue({ ...s, status: 'paused', pause: { code: 'gone', at: 9 } });
  assert.strictEqual(s.status, 'running');
  assert.deepStrictEqual(s.batch, { total: 12 });
  const c = Q.clearQueue(s);
  assert.strictEqual('batch' in c, false);
  assert.strictEqual(c.goneOk, false);
});

test('合入 main：整体性暂停带 retryAt，autoResumeDue 到点恢复运行时 batch 与 items 原样（拷贝，不共用对象）', () => {
  let s = Q.enqueue(Q.emptyState(), uids(5), 's', 1).state;
  s = Q.applyResult(s, '1', 'ok', 2);
  s = Q.pauseQueue(s, 'ratelimited', 100);
  assert.ok(Number.isFinite(s.pause.retryAt));
  const r = Q.autoResumeDue(s, s.pause.retryAt);
  assert.strictEqual(r.status, 'running');
  assert.deepStrictEqual(r.batch, { total: 5 });
  assert.notStrictEqual(r.batch, s.batch);
  assert.deepStrictEqual(r.items, s.items);
  // 没到点：原样返回同一引用，batch 当然也不动
  assert.strictEqual(Q.autoResumeDue(s, s.pause.retryAt - 1), s);
});

test('合入 main：待自动重试时用户点暂停 → held、去掉 retryAt，batch 不变；之后补人入队仍累加 batch、不解除暂停、不恢复 retryAt', () => {
  let s = Q.enqueue(Q.emptyState(), uids(3), 's', 1).state;
  s = Q.pauseQueue(s, 'fails', 10);
  s = Q.pauseQueue(s, 'user', 11);
  assert.strictEqual(s.pause.held, true);
  assert.strictEqual('retryAt' in s.pause, false);
  assert.deepStrictEqual(s.batch, { total: 3 });
  const r = Q.enqueue(s, uids(2, 10), 's2', 12).state;
  assert.strictEqual(r.status, 'paused');
  assert.deepStrictEqual(r.pause, s.pause);
  assert.deepStrictEqual(r.batch, { total: 5 });
  assert.strictEqual(Q.autoResumeDue(r, 1e15), r);
});

test('合入 main：idle 入队开新一批时 batch 从本次加入数重新计，main 的窗口与自动重试计数同时清零', () => {
  let s = Q.enqueue(Q.emptyState(), uids(2), 's', 1).state;
  s = Q.applyResult(s, '1', 'gone', 2);
  s = Q.applyResult(s, '2', 'fail', 3);
  assert.strictEqual(s.status, 'idle');
  s = { ...s, autoRetries: 2 };
  const n = Q.enqueue(s, uids(3, 20), 's', 4).state;
  assert.strictEqual(n.status, 'running');
  assert.deepStrictEqual(n.batch, { total: 3 });
  assert.deepStrictEqual([n.autoRetries, n.recent, n.goneOk], [0, [], false]);
});

test('合入 main：随机混合 ok/already/fail/transient/gone/skipped 与暂停/继续/自动恢复/补人，任何时候 batch.total 都不小于剩余人数', () => {
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const results = ['ok', 'already', 'fail', 'transient', 'gone', 'skipped'];
  let s = Q.enqueue(Q.emptyState(), uids(30), 's', 1).state;
  let t = 10, next = 100;
  for (let i = 0; i < 2000; i++) {
    t += 1000;
    const r = rnd();
    if (s.status === 'running' && Q.head(s)) s = Q.applyResult(s, Q.head(s).uid, results[Math.floor(rnd() * results.length)], t, 'x');
    else if (r < 0.3) s = Q.autoResumeDue(s, s.pause && s.pause.retryAt ? s.pause.retryAt : t);
    else if (r < 0.5) s = Q.resumeQueue(s);
    else if (r < 0.6) s = Q.requeueFailed(s, t);
    else if (r < 0.7) s = Q.pauseQueue(s, 'user', t);
    else if (r < 0.75) s = Q.clearQueue(s);
    else { s = Q.enqueue(s, uids(5, next), 's', t).state; next += 5; }
    assert.ok(batchOk(s), `第 ${i} 步：total ${s.batch && s.batch.total} < 剩余 ${s.items.length}`);
    if (s.items.length) assert.ok(s.batch, `第 ${i} 步：队列非空却没有 batch`);
  }
});

// ── 2026-12-19 用户要求：拉黑失败就直接跳过，不对同一个人重试（每失败一次都白占一次请求额度）。
// 微博给了答复的失败（fail：明确拒绝、HTTP 错误、返回看不懂的内容）：这个人只发 1 次请求，立刻进失败列表，队列接着拉下一个。
// 只留一道整体性故障保险：连续 FAIL_STREAK 个人没拉黑成功、中间没有任何人新拉黑成功（ok）才暂停。
test('失败就跳过：常量 FAIL_STREAK = 30（2026-12-20 由 10 调大），与 core.QUEUE_FAIL_STREAK 同源；不再有按人 / 按请求的失败率常量', () => {
  assert.strictEqual(Q.FAIL_STREAK, 30);
  assert.strictEqual(require('../core.js').QUEUE_FAIL_STREAK, 30);
  assert.strictEqual(Q.FAIL_ABORT, undefined);
});
test('失败就跳过：fail 一次就出队进失败列表（带原因），不留队头、不记重试次数', () => {
  let s = Q.enqueue(Q.emptyState(), [e('1', 'a'), e('2')], 's', 1).state;
  s = Q.applyResult(s, '1', 'fail', 2, '接口返回 HTTP 400');
  assert.deepStrictEqual(s.items.map((i) => i.uid), ['2']);
  assert.deepStrictEqual(s.failed, [{ uid: '1', label: 'a', source: 's', addedAt: 1, failedAt: 2, reason: '接口返回 HTTP 400' }]);
  assert.strictEqual(s.counts.failed, 1);
  assert.strictEqual(s.trial.sent, 1);
  assert.strictEqual(s.status, 'running');
  assert.deepStrictEqual(s.lastError, { uid: '1', message: '接口返回 HTTP 400', at: 2 });
});
test('失败就跳过：每人恰好 1 次请求——3 人里 2 人失败，2000 人跑完恰好 2000 次请求，不暂停', () => {
  let s = Q.enqueue(Q.emptyState(), uids(2000), 's', 1).state; s.trial.passed = true;
  const seq = ['ok', 'fail', 'fail'];
  let requests = 0;
  while (s.status === 'running' && Q.head(s)) { s = Q.applyResult(s, Q.head(s).uid, seq[requests % 3], 5); requests++; }
  assert.strictEqual(requests, 2000);
  assert.strictEqual(s.status, 'idle');
  assert.strictEqual(s.pause, null);
  assert.strictEqual(s.failed.length, 1333);
  assert.strictEqual(s.counts.done, 667);
});
test('整体性故障保险：连续 30 个人失败才暂停 fails（带自动重试），第 29 人时还在跑；剩下的人保留', () => {
  let s = Q.enqueue(Q.emptyState(), uids(35), 's', 1).state; s.trial.passed = true;
  s = reportN(s, 29, 'fail', 5);
  assert.strictEqual(s.status, 'running');
  s = Q.applyResult(s, '30', 'fail', 70, '接口返回 HTTP 403');
  assert.strictEqual(s.status, 'paused');
  assert.deepStrictEqual(s.pause, { code: 'fails', at: 70, retryAt: 70 + 10 * 60 * 1000 });
  assert.deepStrictEqual(s.items.map((i) => i.uid), ['31', '32', '33', '34', '35']);
  assert.strictEqual(s.failed.length, 30);
});
test('整体性故障保险按"连续"算：29 人失败 + 1 人新拉黑成功 + 29 人失败不暂停；账号不存在 / 白名单跳过既不清零也不计入', () => {
  let s = Q.enqueue(Q.emptyState(), uids(100), 's', 1).state; s.trial.passed = true;
  s = reportN(s, 29, 'fail'); s = reportN(s, 1, 'ok'); s = reportN(s, 29, 'fail');
  assert.strictEqual(s.status, 'running');
  s = reportN(s, 3, 'gone'); s = reportN(s, 3, 'skipped');
  assert.strictEqual(s.consecutiveFail, 29);
  assert.strictEqual(s.status, 'running');
  s = reportN(s, 1, 'fail');
  assert.strictEqual(s.pause.code, 'fails');
});
// already（重复拉黑）清不清零连续失败，两轮对抗审查意见相反，最后定为**清零**：
//  - 不清零的理由（51c192a 审查）：微博若拒绝所有新拉黑、只对已拉黑过的人回 ok:1 + is_new:false，夹着 already 的失败永远凑不够 10 个。
//    这个场景是推测（文案未采样；带「上限 / 限制 / 频繁」的拒绝本来就走限流路径）。
//  - 清零的理由（80936f9 复审，实测）：看板「继续这个任务」补拉的名单大多已拉黑过、夹着以前就失败的人、没有新拉黑成功——
//    不清零的话 900 个 already + 100 个必败的人 100% 被暂停到停死（平均还剩 552 人没拉）。already 本身就证明登录和接口正常，
//    保险只管"什么都不通"。自动重试计数仍然只有 ok 才清（那是另一回事：风控解没解除）。
test('整体性故障保险：重复拉黑（already）清零连续失败——补拉"大多已拉黑、夹着必败的人"的名单不会被暂停', () => {
  let s = Q.enqueue(Q.emptyState(), uids(1000), 's', 1).state; s.trial.passed = true;
  for (let i = 0; i < 100; i++) { s = reportN(s, 9, 'already'); s = reportN(s, 1, 'fail'); }
  assert.deepStrictEqual([s.status, s.pause, s.failed.length, s.counts.done], ['idle', null, 100, 900]);
  let t = Q.enqueue(Q.emptyState(), uids(100), 's', 1).state; t.trial.passed = true;
  t = reportN(t, 29, 'fail'); t = reportN(t, 1, 'already'); t = reportN(t, 29, 'fail');
  assert.deepStrictEqual([t.status, t.consecutiveFail], ['running', 29]);
  assert.strictEqual(reportN(t, 1, 'fail').pause.code, 'fails');   // 连续 30 个仍然停
});
test('整体性故障保险：手动继续、自动恢复、清空、新一批入队之后连续失败重新计', () => {
  const tripped = () => reportN(big(), 30, 'fail');
  assert.strictEqual(reportN(Q.resumeQueue(tripped()), 29, 'fail').status, 'running');
  const p = tripped();
  assert.strictEqual(reportN(Q.autoResumeDue(p, p.pause.retryAt), 29, 'fail').status, 'running');
  const c = Q.enqueue(Q.clearQueue(reportN(big(), 29, 'fail')), uids(5), 's', 9).state;
  assert.strictEqual(Q.applyResult(c, '1', 'fail', 10).status, 'running');
  // 上一批跑空（idle）时带着 29 个连续失败：新一批不带旧账（对抗审查 51c192a：否则新一批第 1 个人失败就停）
  let idle = Q.enqueue(Q.emptyState(), uids(30), 's', 1).state; idle.trial.passed = true;
  idle = reportN(idle, 1, 'ok'); idle = reportN(idle, 29, 'fail');
  assert.deepStrictEqual([idle.status, idle.consecutiveFail], ['idle', 29]);
  const fresh = Q.enqueue(idle, uids(5, 100), 's', 9).state;
  assert.strictEqual(fresh.consecutiveFail, 0);
  assert.strictEqual(Q.applyResult(fresh, '100', 'fail', 10).status, 'running');
  // 暂停中入队不算新一批：不清
  const paused = Q.pauseQueue(reportN(big(), 29, 'fail'), 'user', 5);
  assert.strictEqual(Q.enqueue(paused, uids(2, 5000), 's', 9).state.consecutiveFail, 29);
});
test('失败的重新入队把空闲队列拉起来时也算新一批：连续失败与自动重试计数清零（80936f9 复审：否则第 1 个人失败就停）', () => {
  let s = Q.enqueue(Q.emptyState(), uids(10), 's', 1).state; s.trial.passed = true;
  s = reportN(s, 1, 'ok'); s = reportN(s, 9, 'fail');
  s = { ...s, autoRetries: 2 };
  assert.deepStrictEqual([s.status, s.consecutiveFail], ['idle', 9]);
  const r = Q.requeueFailed(s, 50);
  assert.deepStrictEqual([r.status, r.items.length, r.consecutiveFail, r.autoRetries], ['running', 9, 0, 0]);
  assert.strictEqual(reportN(r, 9, 'fail').status, 'idle');           // 9 个人又都失败：跑完，不暂停
  // 运行中 / 暂停中点重新入队不算新一批：不清
  let run = Q.enqueue(Q.emptyState(), uids(20), 's', 1).state; run.trial.passed = true;
  run = reportN(run, 5, 'fail');
  assert.strictEqual(Q.requeueFailed(run, 9).consecutiveFail, 5);
  assert.strictEqual(Q.requeueFailed(Q.pauseQueue(run, 'user', 9), 10).consecutiveFail, 5);
});
test('旧存储里按请求算的窗口 recentReq 读出时丢弃；新状态不再带它；升级前卡住的队头再失败一次直接进失败列表', () => {
  assert.strictEqual('recentReq' in Q.emptyState(), false);
  const r = Q.reviveState({ items: [{ uid: '1', label: '', source: 's', addedAt: 1, tries: 2 }], status: 'paused',
    pause: { code: 'fails', at: 1 }, counts: { done: 158, already: 0, failed: 0, skipped: 0 }, failed: [],
    consecutiveFail: 3, trial: { sent: 161, passed: false }, recent: [1, 1, 1], recentReq: [1, 1, 1, 1] });
  assert.strictEqual('recentReq' in r, false);
  const s = Q.resumeQueue(r);                                      // 用户升级后点「继续」
  assert.strictEqual(s.status, 'running');
  const n = Q.applyResult(s, '1', 'fail', 9, 'HTTP 400');
  assert.deepStrictEqual(n.items, []);
  assert.strictEqual(n.failed[0].tries, undefined);
});

// ── 没收到微博的回应（transient：断网、连接中断）不是"这个人失败"：微博没给过答复，也可能其实已经拉黑成功。
// 排到队尾，等别人都拉完再试 1 次；第 2 次仍没回应才进失败列表。所以每人最多 2 次请求，且第 2 次只发生在第 1 次没有回应时。
// 对抗审查 51c192a：用户的网络不稳，直接记失败的话每次短暂掉线都会悄悄丢几个人，还把"其实已拉黑"的人记成失败。
test('没收到回应：第 1 次排到队尾（标 deferred），不进失败列表、不计失败数；计 1 次已发请求和 1 个连续失败', () => {
  let s = Q.enqueue(Q.emptyState(), [e('1', 'a'), e('2'), e('3')], 's', 1).state;
  s = Q.applyResult(s, '1', 'transient', 2, '没收到微博的回应（Failed to fetch）');
  assert.deepStrictEqual(s.items.map((i) => i.uid), ['2', '3', '1']);
  assert.deepStrictEqual(s.items[2], { uid: '1', label: 'a', source: 's', addedAt: 1, deferred: true });
  assert.deepStrictEqual(s.failed, []);
  assert.strictEqual(s.counts.failed, 0);
  assert.deepStrictEqual([s.trial.sent, s.consecutiveFail, s.status], [1, 1, 'running']);
  assert.deepStrictEqual(s.lastError, { uid: '1', message: '没收到微博的回应（Failed to fetch）', at: 2 });
  assert.deepStrictEqual(s.batch, { total: 3 });                   // 人还在队列里，本批总数不变
});
test('没收到回应：第 2 次仍没回应 → 进失败列表（带原因，不带 deferred）；第 2 次成功则照常算成功', () => {
  let s = Q.enqueue(Q.emptyState(), [e('1'), e('2')], 's', 1).state;
  s = Q.applyResult(s, '1', 'transient', 2, 'x');
  s = Q.applyResult(s, '2', 'ok', 3);
  assert.strictEqual(Q.head(s).uid, '1');
  const again = Q.applyResult(s, '1', 'transient', 4, '没收到微博的回应');
  assert.deepStrictEqual(again.items, []);
  assert.deepStrictEqual(again.failed, [{ uid: '1', label: '', source: 's', addedAt: 1, failedAt: 4, reason: '没收到微博的回应' }]);
  assert.strictEqual(again.status, 'idle');
  const fine = Q.applyResult(s, '1', 'already', 4);                // 第 1 次其实已经拉黑成功，只是回应丢了
  assert.deepStrictEqual([fine.items.length, fine.failed.length, fine.counts.done, fine.counts.already], [0, 0, 2, 1]);
});
test('没收到回应：队列里只有 1 个人时也只多试 1 次，不会原地打转', () => {
  let s = Q.enqueue(Q.emptyState(), [e('1')], 's', 1).state;
  s = Q.applyResult(s, '1', 'transient', 2);
  assert.deepStrictEqual([s.status, s.items.length, s.items[0].deferred], ['running', 1, true]);
  s = Q.applyResult(s, '1', 'transient', 3);
  assert.deepStrictEqual([s.status, s.items.length, s.failed.length], ['idle', 0, 1]);
});
// 已知局限（80936f9 复审，接受）：第 2 次和第 1 次之间隔多久取决于后面还剩几个人，没有最短间隔。
// 队列快拉完（剩不到 10 人）时掉线，这几个人两次都赶上断网，会进失败列表且不触发暂停；
// 队列长的时候第 2 次排在几百上千人之后，不受影响。试过"前面也是一串没成功就继续排队尾"的规则，
// 但它分不清"断网"和"这几个人各自就是收不到回应"，后者会让队尾永远转不完——所以保持"最多 2 次"这条简单规则。
test('已知局限：队列只剩 4 个人时断网约 8 秒，4 人都进失败列表（带原因，可一键重新入队），不暂停', () => {
  let s = Q.enqueue(Q.emptyState(), uids(4), 's', 1).state; s.trial.passed = true;
  let requests = 0;
  while (s.status === 'running' && Q.head(s)) { s = Q.applyResult(s, Q.head(s).uid, 'transient', 5, '没收到微博的回应'); requests++; }
  assert.deepStrictEqual([requests, s.status, s.failed.length], [8, 'idle', 4]);
  assert.ok(s.failed.every((x) => x.reason === '没收到微博的回应'));
  const back = Q.requeueFailed(s, 9);                                // 一键找回：重新给 1 次没回应的机会，计数清零
  assert.deepStrictEqual([back.status, back.items.length, back.consecutiveFail, back.items.some((i) => i.deferred)], ['running', 4, 0, false]);
});
test('没回应的人各自有问题（别人都正常）：每人恰好 2 次请求后进失败列表，队列跑完', () => {
  let s = Q.enqueue(Q.emptyState(), uids(60), 's', 1).state; s.trial.passed = true;
  const sent = {};
  while (s.status === 'running' && Q.head(s)) {
    const h = Q.head(s);
    sent[h.uid] = (sent[h.uid] || 0) + 1;
    s = Q.applyResult(s, h.uid, Number(h.uid) % 10 === 0 ? 'transient' : 'ok', 5);
  }
  assert.deepStrictEqual([s.status, s.counts.done, s.failed.length], ['idle', 54, 6]);
  assert.strictEqual(Math.max(...Object.values(sent)), 2);
});
test('断网：连续 30 个人没收到回应 → 暂停 fails（带自动重试），一个人都没进失败列表，全部还在队列里', () => {
  let s = Q.enqueue(Q.emptyState(), uids(60), 's', 1).state; s.trial.passed = true;
  s = reportN(s, 29, 'transient');
  assert.strictEqual(s.status, 'running');
  s = reportN(s, 1, 'transient', 100);
  assert.strictEqual(s.pause.code, 'fails');
  assert.ok(Number.isFinite(s.pause.retryAt));
  assert.strictEqual(s.failed.length, 0);
  assert.strictEqual(s.items.length, 60);
  assert.strictEqual(Q.head(s).uid, '31');
  assert.deepStrictEqual(s.items.slice(-30).map((i) => [i.uid, i.deferred]), uids(30).map((u) => [u.uid, true]));
});
test('没收到回应：请求数有上限——每个人第 1 次都没回应、第 2 次成功，N 人恰好 2N 次请求；全程没回应则在连续 30 次时停', () => {
  let s = Q.enqueue(Q.emptyState(), uids(200), 's', 1).state; s.trial.passed = true;
  let requests = 0;
  while (s.status === 'running' && Q.head(s)) {
    const h = Q.head(s);
    s = Q.applyResult(s, h.uid, h.deferred ? 'ok' : (requests % 2 ? 'transient' : 'ok'), 5); requests++;
  }
  assert.strictEqual(s.status, 'idle');
  assert.strictEqual(s.counts.done, 200);
  assert.ok(requests <= 400, `发了 ${requests} 次请求`);
  let t = Q.enqueue(Q.emptyState(), uids(200), 's', 1).state; t.trial.passed = true;
  let n = 0;
  while (t.status === 'running' && Q.head(t)) { t = Q.applyResult(t, Q.head(t).uid, 'transient', 5); n++; }
  assert.deepStrictEqual([n, t.pause.code, t.items.length, t.failed.length], [30, 'fails', 200, 0]);
});
test('deferred 标记不外泄：进失败列表、失败重新入队后都不带；纯函数不改入参', () => {
  let s = Q.enqueue(Q.emptyState(), [e('1')], 's', 1).state;
  s = Q.applyResult(s, '1', 'transient', 2);
  const snap = JSON.stringify(s);
  const f = Q.applyResult(s, '1', 'fail', 3, '被拒绝');              // 排到队尾后第 2 次被明确拒绝
  assert.strictEqual(JSON.stringify(s), snap);
  assert.deepStrictEqual(Object.keys(f.failed[0]).sort(), ['addedAt', 'failedAt', 'label', 'reason', 'source', 'uid']);
  const back = Q.requeueFailed(f, 20);
  assert.deepStrictEqual(Object.keys(back.items[0]).sort(), ['addedAt', 'label', 'source', 'uid']);   // 重新入队 = 重新给 1 次没回应的机会
});

// ── 2026-12-20：失败的人不再回来 / 取消任务 / 阈值调大 / 去掉 gone 暂停 ─────────────────
// 用户原话：「失败的阈值太小了，动不动就会失败」「之前失败的人就不要再拉了，只要失败一次就直接跳过，
// 把这个人从任务里面删掉，不要再有这个人了」「允许跳过某个任务或者直接取消某个任务」。
test('阈值调大：FAIL_STREAK = 30，与 core.QUEUE_FAIL_STREAK 同源；第 29 人失败还在跑，第 30 人才暂停', () => {
  assert.strictEqual(Q.FAIL_STREAK, 30);
  assert.strictEqual(require('../core.js').QUEUE_FAIL_STREAK, 30);
  let s = Q.enqueue(Q.emptyState(), uids(100), 's', 1).state;
  s = reportN(s, 29, 'fail');
  assert.strictEqual(s.status, 'running');
  s = reportN(s, 1, 'fail');
  assert.strictEqual(s.status, 'paused');
  assert.strictEqual(s.pause.code, 'fails');
  assert.ok(Number.isFinite(s.pause.retryAt));
  assert.strictEqual(s.items.length, 70);
});

test('失败的人不再回来：新一批里有失败列表里的人 → 不入队、留在失败列表，计入 skipped', () => {
  let s = Q.enqueue(Q.emptyState(), [e('1'), e('2')], 's', 1).state;
  s = Q.applyResult(s, '1', 'fail', 2, 'HTTP 400');
  const before = JSON.stringify(s);
  const r = Q.enqueue(s, [e('2'), e('1'), e(' 1 '), e('3')], 's2', 3);
  assert.strictEqual(r.added, 1);
  assert.strictEqual(r.dupes, 1);
  assert.strictEqual(r.skipped, 1, '同一个人在一批里出现两次只算 1 个');
  assert.deepStrictEqual(r.skippedUids, ['1']);
  assert.deepStrictEqual(r.state.items.map((i) => i.uid), ['2', '3']);
  assert.deepStrictEqual(r.state.failed.map((f) => f.uid), ['1']);
  assert.strictEqual(r.state.failed[0].reason, 'HTTP 400');
  assert.strictEqual(JSON.stringify(s), before, '不改入参');
});

test('失败的人不再回来：传入的"不再尝试"名单里的人不入队；全被跳过时空闲队列不转 running、不带 batch', () => {
  const skip = new Set(['2', '3']);
  const r = Q.enqueue(Q.emptyState(), [e('1'), e('2'), e('3')], 's', 1, skip);
  assert.strictEqual(r.added, 1);
  assert.strictEqual(r.skipped, 2);
  assert.deepStrictEqual(r.skippedUids, ['2', '3']);
  assert.deepStrictEqual(r.state.items.map((i) => i.uid), ['1']);
  assert.deepStrictEqual(r.state.batch, { total: 1 });
  const none = Q.enqueue(Q.emptyState(), [e('2'), e('3')], 's', 1, skip);
  assert.strictEqual(none.added, 0);
  assert.strictEqual(none.skipped, 2);
  assert.strictEqual(none.state.status, 'idle');
  assert.strictEqual(none.state.batch, undefined);
  assert.strictEqual(Q.enqueue(Q.emptyState(), [e('1')], 's', 1).skipped, 0, '不传名单 = 没人被跳过');
});

test('已在队列里的人优先算重复，不算跳过（即使也在"不再尝试"名单里）', () => {
  const s = Q.enqueue(Q.emptyState(), [e('1')], 's', 1).state;
  const r = Q.enqueue(s, [e('1')], 's', 2, new Set(['1']));
  assert.strictEqual(r.dupes, 1);
  assert.strictEqual(r.skipped, 0);
});

test('「失败的重新入队」仍是手动的出路：失败列表的人放回队尾，不受"不再尝试"影响', () => {
  let s = Q.enqueue(Q.emptyState(), [e('1'), e('2')], 's', 1).state;
  s = Q.applyResult(s, '1', 'fail', 2);
  s = Q.requeueFailed(s, 3);
  assert.deepStrictEqual(s.items.map((i) => i.uid), ['2', '1']);
  assert.deepStrictEqual(s.failed, []);
});

test('去掉 gone 暂停：连着 200 个账号不存在也不停（可信度由执行器的对照检查把关），都不进失败列表', () => {
  let s = Q.enqueue(Q.emptyState(), uids(300), 's', 1).state; s.trial.passed = true;
  s = reportN(s, 200, 'gone');
  assert.strictEqual(s.status, 'running');
  assert.strictEqual(s.counts.gone, 200);
  assert.strictEqual(s.failed.length, 0);
  assert.strictEqual(s.consecutiveFail, 0);
});

test('旧存储里停在 gone 暂停的队列：点继续照常恢复（之后不再因为 gone 暂停）', () => {
  let s = Q.enqueue(Q.emptyState(), uids(50), 's', 1).state; s.trial.passed = true;
  s = { ...s, status: 'paused', pause: { code: 'gone', at: 5 } };
  assert.strictEqual(Q.autoResumeDue(s, 1e15), s, 'gone 暂停不自动恢复');
  s = Q.resumeQueue(s);
  assert.strictEqual(s.status, 'running');
  s = reportN(s, 40, 'gone');
  assert.strictEqual(s.status, 'running');
});

test('dropUids：把指定的人从队列和失败列表里拿掉，别人不动；batch.total 相应减少；不改入参', () => {
  let s = Q.enqueue(Q.emptyState(), uids(6), 's', 1).state;
  s = Q.applyResult(s, '1', 'fail', 2);                       // 失败：1；队列：2..6
  s = Q.applyResult(s, '2', 'ok', 3);                         // 队列：3..6，batch.total 6
  const before = JSON.stringify(s);
  const r = Q.dropUids(s, ['1', ' 4 ', 5, '99', '', null]);
  assert.strictEqual(r.removed, 2);
  assert.strictEqual(r.removedFailed, 1);
  assert.deepStrictEqual(r.removedUids, ['4', '5']);
  assert.deepStrictEqual(r.state.items.map((i) => i.uid), ['3', '6']);
  assert.deepStrictEqual(r.state.failed, []);
  assert.deepStrictEqual(r.state.batch, { total: 4 });
  assert.strictEqual(r.state.status, 'running');
  assert.strictEqual(r.state.counts.failed, 1, '累计失败数是历史，不往回改');
  assert.strictEqual(JSON.stringify(s), before);
});

test('dropUids：拿空了 → 运行中的队列转 idle、去掉 batch；暂停中的队列保持暂停（暂停只有继续能解除）', () => {
  const run = Q.enqueue(Q.emptyState(), uids(2), 's', 1).state;
  const r = Q.dropUids(run, ['1', '2']);
  assert.strictEqual(r.state.status, 'idle');
  assert.strictEqual(r.state.batch, undefined);
  const paused = Q.pauseQueue(run, 'user', 2);
  const p = Q.dropUids(paused, ['1', '2']);
  assert.strictEqual(p.state.status, 'paused');
  assert.strictEqual(p.state.pause.code, 'user');
  assert.deepStrictEqual(p.state.items, []);
});

test('dropUids：没有命中任何人 → 原样返回同一个引用', () => {
  const s = Q.enqueue(Q.emptyState(), uids(2), 's', 1).state;
  const r = Q.dropUids(s, ['7', '8']);
  assert.strictEqual(r.state, s);
  assert.strictEqual(r.removed, 0);
  assert.strictEqual(r.removedFailed, 0);
  assert.strictEqual(Q.dropUids(s, null).state, s);
  assert.strictEqual(Q.dropUids(s, 'abc').state, s);
});

test('dropUids：batch.total 不小于剩余人数（旧数据 / 缺 batch 时也不出负数）', () => {
  let s = Q.enqueue(Q.emptyState(), uids(5), 's', 1).state;
  s = { ...s, batch: { total: 2 } };                          // 损坏的旧值
  assert.deepStrictEqual(Q.dropUids(s, ['1']).state.batch, { total: 4 });
  const nb = { ...s }; delete nb.batch;
  assert.strictEqual(Q.dropUids(nb, ['1']).state.batch, undefined);
});

// ── 2026-12-20 审查修复：失败条目的 streak 标记（"这次失败是不是他自己的问题还没定"）─────────────────
// 只有"针对这个人的拒绝"（personal：目前只认实测过的 HTTP 400，执行器上报时带上）才打标记；
// 登录失效（403）、微博出错（5xx）、返回非 JSON、没收到回应这类不分人的失败不打——它们永远不进"不再尝试"名单。
// 打了标记的人要等后面有人拉黑成功（证明登录和接口是通的）才算"他自己的问题"，服务层那时把他记进名单。
// 标记在状态机里维护：有人成功时摘掉（服务层据此记名单）；手动继续（首次试跑检查点除外）/ 自动恢复 / 新一批 /
// 重新入队时也摘掉但不记名单（那一串失败可能是整体故障）。
const marks = (s) => s.failed.map((f) => [f.uid, f.streak === true]);
// 连续上报 n 个"针对个人的拒绝"
function failP(s, n, t0 = 10) {
  for (let i = 0; i < n; i++) s = Q.applyResult(s, Q.head(s).uid, 'fail', t0 + i, '接口返回 HTTP 400', true);
  return s;
}
test('streak 标记：只有针对个人的拒绝（personal）才打；不分人的失败、没收到回应第 2 次进失败列表都不打', () => {
  let s = Q.enqueue(Q.emptyState(), uids(6), 's', 1).state;
  s = failP(s, 1);
  s = Q.applyResult(s, '2', 'fail', 5, '接口返回 HTTP 403');
  s = Q.applyResult(s, '3', 'fail', 5, '接口返回 HTTP 403', false);
  s = Q.applyResult(s, '4', 'fail', 5, '接口返回 HTTP 400', 'yes');     // 只认严格的 true
  s = Q.applyResult(s, '5', 'transient', 5);
  s = Q.applyResult(s, '6', 'ok', 6);
  s = Q.applyResult(s, '5', 'transient', 7, '没收到微博的回应', true);  // 没收到回应谈不上"针对个人"
  assert.deepStrictEqual(s.failed.map((f) => f.uid), ['1', '2', '3', '4', '5']);
  assert.ok(s.failed.every((f) => !('streak' in f)), '成功之后都摘了');
  let t = Q.enqueue(Q.emptyState(), uids(6), 's', 1).state;
  t = failP(t, 1);
  t = Q.applyResult(t, '2', 'fail', 5, '接口返回 HTTP 403');
  t = Q.applyResult(t, '3', 'transient', 5); t = Q.applyResult(t, '4', 'ok', 5); t = failP(t, 2);
  assert.deepStrictEqual(marks(t), [['1', false], ['2', false], ['5', true], ['6', true]]);
});

test('streak 标记：失败时打上；之后有人成功（ok 或 already）全部摘掉', () => {
  let s = Q.enqueue(Q.emptyState(), uids(6), 's', 1).state;
  s = failP(s, 2);
  assert.deepStrictEqual(marks(s), [['1', true], ['2', true]]);
  s = reportN(s, 1, 'ok');
  assert.deepStrictEqual(marks(s), [['1', false], ['2', false]]);
  assert.strictEqual('streak' in s.failed[0], false, '摘掉就是没有这个字段');
  s = failP(s, 1);
  assert.deepStrictEqual(marks(s), [['1', false], ['2', false], ['4', true]]);
  s = reportN(s, 1, 'already');
  assert.deepStrictEqual(marks(s), [['1', false], ['2', false], ['4', false]]);
});

test('streak 标记：账号不存在 / 白名单跳过 / 没收到回应排到队尾都不摘（它们不证明拉黑接口是通的）', () => {
  let s = Q.enqueue(Q.emptyState(), uids(6), 's', 1).state;
  s = failP(s, 1);
  s = reportN(s, 1, 'gone'); s = reportN(s, 1, 'skipped'); s = reportN(s, 1, 'transient');
  assert.deepStrictEqual(marks(s), [['1', true]]);
});

test('streak 标记：手动继续、自动恢复、新一批入队、失败的重新入队之后不再带（这一串不算他们自己的问题）', () => {
  const tripped = () => { let s = Q.enqueue(Q.emptyState(), uids(40), 's', 1).state; s.trial.passed = true; return failP(s, 30); };
  assert.ok(tripped().failed.every((f) => f.streak === true));
  assert.ok(Q.resumeQueue(tripped()).failed.every((f) => !('streak' in f)));
  const p = tripped();
  assert.ok(Q.autoResumeDue(p, p.pause.retryAt).failed.every((f) => !('streak' in f)));
  // 跑空（idle）时末尾带着没定论的失败：新一批不带旧账
  let idle = Q.enqueue(Q.emptyState(), uids(3), 's', 1).state;
  idle = reportN(idle, 1, 'ok'); idle = failP(idle, 2);
  assert.deepStrictEqual([idle.status, marks(idle)], ['idle', [['2', true], ['3', true]]]);
  assert.deepStrictEqual(marks(Q.enqueue(idle, uids(2, 100), 's', 9).state), [['2', false], ['3', false]]);
  // 用户暂停中途的失败：暂停本身不摘，点继续时摘；限流 / 白名单暂停后继续同样摘
  for (const code of ['user', 'ratelimited', 'whitelist']) {
    let mid = Q.enqueue(Q.emptyState(), uids(40), 's', 1).state;
    mid = Q.pauseQueue(failP(mid, 5), code, 9);
    assert.ok(mid.failed.every((f) => f.streak === true), code);
    assert.ok(Q.resumeQueue(mid).failed.every((f) => !('streak' in f)), code);
  }
  // 重新入队的条目不带标记
  assert.ok(Q.requeueFailed(idle, 9).items.every((i) => !('streak' in i)));
});

test('streak 标记：首次试跑检查点（trial 暂停）后点继续不摘——那只是个检查点，不是故障（对抗复审 d62c1d0：否则检查点前的失败者永远记不进名单）', () => {
  let s = Q.enqueue(Q.emptyState(), uids(400), 's', 1).state;
  s = reportN(s, 295, 'ok');
  s = failP(s, 5);
  assert.deepStrictEqual([s.status, s.pause.code], ['paused', 'trial']);
  const r = Q.resumeQueue(s);
  assert.strictEqual(r.status, 'running');
  assert.deepStrictEqual(marks(r).map((m) => m[1]), [true, true, true, true, true]);
  assert.ok(reportN(r, 1, 'ok').failed.every((f) => !('streak' in f)), '继续后有人成功 → 照常结算');
});

test('streak 标记：暂停中入队不算新一批，不摘；纯函数不改入参', () => {
  let s = Q.enqueue(Q.emptyState(), uids(5), 's', 1).state;
  s = Q.pauseQueue(failP(s, 2), 'user', 9);
  const before = JSON.stringify(s);
  assert.deepStrictEqual(marks(Q.enqueue(s, uids(2, 100), 's', 9).state), [['1', true], ['2', true]]);
  Q.resumeQueue(s); Q.applyResult({ ...s, status: 'running', pause: null }, '3', 'ok', 5);
  assert.strictEqual(JSON.stringify(s), before);
});

test('dropUids：回报被拿掉的失败者是谁（removedFailedUids，服务层据此记进"不再尝试"）', () => {
  let s = Q.enqueue(Q.emptyState(), uids(4), 's', 1).state;
  s = reportN(s, 2, 'fail');
  const r = Q.dropUids(s, ['1', '2', '3']);
  assert.deepStrictEqual(r.removedFailedUids, ['1', '2']);
  assert.deepStrictEqual(Q.dropUids(s, ['77']).removedFailedUids, []);
});
