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
  assert.strictEqual(Q.FAIL_ABORT, 3);
  assert.strictEqual(Q.WHITELIST_MAX_AGE_MS, 3600000);
  assert.strictEqual(Q.LEASE_MS, 30000);
});

test('emptyState：空闲、无暂停、计数全 0、试跑未通过', () => {
  assert.deepStrictEqual(Q.emptyState(), {
    items: [], status: 'idle', pause: null,
    counts: { done: 0, already: 0, failed: 0, skipped: 0, gone: 0 },
    failed: [], consecutiveFail: 0, trial: { sent: 0, passed: false }, recent: [], recentReq: [], goneOk: false, autoRetries: 0, autoLog: [], lastError: null,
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

test('入队去重并从失败列表收回', () => {
  let s = Q.enqueue(Q.emptyState(), [e('1'), e('2')], 's', 1).state;
  s = Q.applyResult(s, '1', 'fail', 2);                       // 1 进失败列表
  const r = Q.enqueue(s, [e('2'), e(' 2 '), e('1'), e('3')], 's2', 3);
  assert.strictEqual(r.added, 2);  assert.strictEqual(r.dupes, 2);
  assert.deepStrictEqual(r.state.items.map((i) => i.uid), ['2', '1', '3']);
  assert.deepStrictEqual(r.state.failed, []);
});

test('applyResult：ok/already 出队计数并清零连续失败；skipped 出队不计请求', () => {
  let s = Q.enqueue(Q.emptyState(), uids(5), 's', 1).state;
  s = Q.applyResult(s, '1', 'transient', 2);                  // 留在队头重试：一次出错不算"连续失败人数"
  assert.strictEqual(s.consecutiveFail, 0);
  s = Q.applyResult(s, '1', 'ok', 3);
  assert.strictEqual(s.consecutiveFail, 0);
  assert.deepStrictEqual(s.items.map((i) => i.uid), ['2', '3', '4', '5']);
  assert.strictEqual(s.counts.done, 1);
  assert.strictEqual(s.trial.sent, 2);                          // transient + ok

  s = Q.applyResult(s, '2', 'fail', 4);
  assert.strictEqual(s.consecutiveFail, 1);
  s = Q.applyResult(s, '2', 'already', 5);                      // 队头已是 3，2 的上报被忽略
  assert.strictEqual(s.counts.already, 0);
  s = Q.applyResult(s, '3', 'already', 6);
  assert.strictEqual(s.counts.already, 1);
  assert.strictEqual(s.counts.done, 2);                         // done = 成功总数（ok + already），already 是其子集
  assert.strictEqual(s.consecutiveFail, 0);
  assert.strictEqual(s.trial.sent, 4);

  s = Q.applyResult(s, '4', 'fail', 7);
  assert.strictEqual(s.consecutiveFail, 1);
  const before = s;
  s = Q.applyResult(s, '5', 'skipped', 8);
  assert.strictEqual(s.counts.skipped, 1);
  assert.strictEqual(s.trial.sent, before.trial.sent);          // skipped 没发请求，不计试跑
  assert.strictEqual(s.consecutiveFail, 1);                     // skipped 不影响连续失败
  assert.deepStrictEqual(s.items, []);
});

test('applyResult：fail 出队进失败列表并计 1 个连续失败的人；transient 留在队头只计试跑请求数', () => {
  let s = Q.enqueue(Q.emptyState(), [e('1', 'a'), e('2', 'b')], 'src', 1).state;
  s = Q.applyResult(s, '1', 'fail', 5);
  assert.deepStrictEqual(s.items.map((i) => i.uid), ['2']);
  assert.deepStrictEqual(s.failed, [{ uid: '1', label: 'a', source: 'src', addedAt: 1, failedAt: 5 }]);
  assert.strictEqual(s.counts.failed, 1);
  assert.strictEqual(s.consecutiveFail, 1);
  assert.strictEqual(s.trial.sent, 1);

  const t = Q.applyResult(s, '2', 'transient', 6);
  assert.deepStrictEqual(t.items, [{ ...s.items[0], tries: 1 }]);   // 留在队头，记 1 次尝试（满 3 次才移入失败列表）
  assert.deepStrictEqual(t.failed, s.failed);                   // 不进失败列表
  assert.deepStrictEqual(t.counts, s.counts);                   // 不计 failed
  assert.strictEqual(t.consecutiveFail, 1);                    // 还在重试的人不算进连续失败人数
  assert.strictEqual(t.trial.sent, 2);
  assert.strictEqual(t.status, 'running');
});

test('applyResult：连续第 3 个人失败时自动暂停 fails', () => {
  let s = Q.enqueue(Q.emptyState(), uids(5), 's', 1).state;
  s = Q.applyResult(s, '1', 'fail', 2);
  s = Q.applyResult(s, '2', 'transient', 3);
  s = Q.applyResult(s, '2', 'fail', 4);
  assert.strictEqual(s.status, 'running');                     // 才 2 个人失败
  s = Q.applyResult(s, '3', 'fail', 5);
  assert.strictEqual(s.status, 'paused');
  assert.deepStrictEqual(s.pause, { code: 'fails', at: 5, retryAt: 5 + 10 * 60 * 1000 });
  assert.deepStrictEqual(s.items.map((i) => i.uid), ['4', '5']);   // 剩下的人保留
});

test('applyResult：用户已暂停时，连续失败不改写暂停原因', () => {
  let s = Q.enqueue(Q.emptyState(), uids(5), 's', 1).state;
  s = Q.pauseQueue(s, 'user', 2);
  s = reportN(s, 3, 'transient');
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
    const h = Q.head(s);
    if (i % 4 === 0) s = Q.applyResult(s, h.uid, 'transient', 10);   // 每 4 人里 1 个先 transient（留队头）——不触发按请求的失败率闸门
    s = Q.applyResult(s, h.uid, 'already', 11);                 // 再 already 出队、清零连续失败
  }
  assert.strictEqual(s.trial.sent, 125);
  assert.strictEqual(s.status, 'running');
  s = reportN(s, 75, 'ok');
  assert.strictEqual(s.trial.sent, 200);
  for (let i = 0; i < 25; i++) {                                // 每 4 人失败 1 个：不触发失败率闸门（10 人里 ≥5 才停）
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
  let f = Q.enqueue(Q.emptyState(), uids(5), 's', 1).state;
  f = reportN(f, 3, 'fail');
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
  s = Q.applyResult(s, '2', 'transient', 3);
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

// ── 2026-12-19 真机：队头一个人的拉黑请求反复出错（transient 留在队头），队列永远卡在他身上，
// 每次点「继续」都对同一个人再打 3 次再停。同一个人累计 3 次临时失败 → 移进失败列表，让后面的人继续。
test('同一队头累计 3 次 transient → 移入失败列表（带原因），队列不再卡死', () => {
  let s = Q.enqueue(Q.emptyState(), [e('1', 'a'), e('2')], 's', 1).state;
  s = Q.applyResult(s, '1', 'transient', 2, '接口返回 HTTP 400');
  s = Q.applyResult(s, '1', 'transient', 3, '接口返回 HTTP 400');
  assert.deepStrictEqual(s.items.map((i) => i.uid), ['1', '2']);       // 前两次仍留在队头
  s = Q.applyResult(s, '1', 'transient', 4, '接口返回 HTTP 400');
  assert.deepStrictEqual(s.items.map((i) => i.uid), ['2']);
  assert.strictEqual(s.failed.length, 1);
  assert.strictEqual(s.failed[0].uid, '1');
  assert.strictEqual(s.failed[0].reason, '接口返回 HTTP 400');
  assert.strictEqual(s.failed[0].tries, undefined);                       // 计数不带进失败列表
  assert.strictEqual(s.counts.failed, 1);
  assert.strictEqual(s.status, 'running');                                // 一个人失败不暂停
  assert.strictEqual(Q.head(s).uid, '2');                                 // 直接轮到下一个人
});
test('transient 计数跨「暂停→继续」保留：暂停前 2 次 + 继续后 1 次 = 移入失败列表', () => {
  let s = Q.enqueue(Q.emptyState(), [e('1'), e('2'), e('3')], 's', 1).state;
  s = Q.applyResult(s, '1', 'fail', 2);
  s = Q.applyResult(s, '2', 'transient', 3);
  s = Q.applyResult(s, '2', 'transient', 4);
  s = Q.pauseQueue(s, 'user', 4);                                         // 用户暂停时 2 已试了 2 次
  assert.strictEqual(Q.head(s).uid, '2');
  s = Q.applyResult(Q.resumeQueue(s), '2', 'transient', 5);
  assert.deepStrictEqual(s.items.map((i) => i.uid), ['3']);
});
test('lastError：失败/临时失败记下最近错误，成功后清掉', () => {
  let s = Q.enqueue(Q.emptyState(), [e('1'), e('2')], 's', 1).state;
  s = Q.applyResult(s, '1', 'transient', 2, '接口返回 HTTP 403');
  assert.deepStrictEqual(s.lastError, { uid: '1', message: '接口返回 HTTP 403', at: 2 });
  s = Q.applyResult(s, '1', 'ok', 3);
  assert.strictEqual(s.lastError, null);
});
test('重新入队失败列表：不带 reason / failedAt / tries', () => {
  let s = Q.enqueue(Q.emptyState(), [e('1')], 's', 1).state;
  s = reportN(s, 3, 'transient');
  s = Q.requeueFailed(Q.resumeQueue(s), 20);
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

// ── 2026-12-19 用户反馈「每次失败都要手动点继续」：连续失败按"人"计，不按"次"计。
// 一个人试 3 次不行 → 自动进失败列表、队列接着跑；连续 3 个不同的人都失败才暂停。
test('单个人连错 3 次：移入失败列表但不暂停，队列继续跑下一个人', () => {
  let s = Q.enqueue(Q.emptyState(), [e('1'), e('2'), e('3')], 's', 1).state;
  s = reportN(s, 3, 'transient');
  assert.deepStrictEqual(s.items.map((i) => i.uid), ['2', '3']);
  assert.strictEqual(s.failed.length, 1);
  assert.strictEqual(s.status, 'running');
  assert.strictEqual(s.consecutiveFail, 1);              // 连续失败 1 人
  s = Q.applyResult(s, '2', 'ok', 20);
  assert.strictEqual(s.consecutiveFail, 0);              // 有人成功即清零
});
test('连续 3 个不同的人都失败（各试 3 次）才暂停 fails', () => {
  let s = Q.enqueue(Q.emptyState(), [e('1'), e('2'), e('3'), e('4')], 's', 1).state;
  s = reportN(s, 8, 'transient');
  assert.strictEqual(s.status, 'running');               // 2 人失败 + 第 3 人试了 2 次：还不停
  s = reportN(s, 1, 'transient');
  assert.strictEqual(s.status, 'paused');
  assert.strictEqual(s.pause.code, 'fails');
  assert.deepStrictEqual(s.items.map((i) => i.uid), ['4']);
  assert.strictEqual(s.failed.length, 3);
});
test('微博明确拒绝（fail）连续 3 人同样暂停；中间有人成功则不暂停', () => {
  let s = Q.enqueue(Q.emptyState(), [e('1'), e('2'), e('3'), e('4'), e('5')], 's', 1).state;
  s = reportN(s, 2, 'fail');
  s = reportN(s, 1, 'ok');
  s = reportN(s, 2, 'fail');
  assert.strictEqual(s.status, 'idle');                  // 跑完了，从未暂停
  let t = Q.enqueue(Q.emptyState(), [e('1'), e('2'), e('3'), e('4')], 's', 1).state;
  t = reportN(t, 3, 'fail');
  assert.strictEqual(t.pause.code, 'fails');
});

// ── 2026-12-19 用户同意：整体性暂停（限流 / 连续 3 人失败 / 白名单核对失败）自动重试，
// 间隔 10 分钟 → 30 分钟 → 1 小时；连续 3 次自动重试都没有任何人拉黑成功才彻底停下等用户。
const MIN = 60 * 1000;
const three = () => Q.enqueue(Q.emptyState(), uids(9), 's', 1).state;
test('自动重试：ratelimited / whitelist / fails 暂停带 retryAt（首次 10 分钟后）；user / trial 不带', () => {
  assert.deepStrictEqual(Q.AUTO_RETRY_DELAYS_MS, [10 * MIN, 30 * MIN, 60 * MIN]);
  assert.deepStrictEqual(Q.pauseQueue(three(), 'ratelimited', 1000).pause, { code: 'ratelimited', at: 1000, retryAt: 1000 + 10 * MIN });
  assert.deepStrictEqual(Q.pauseQueue(three(), 'whitelist', 1000).pause, { code: 'whitelist', at: 1000, retryAt: 1000 + 10 * MIN });
  assert.deepStrictEqual(Q.pauseQueue(three(), 'user', 1000).pause, { code: 'user', at: 1000 });
  const f = reportN(three(), 3, 'fail', 500);
  assert.deepStrictEqual(f.pause, { code: 'fails', at: 502, retryAt: 502 + 10 * MIN });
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

// ── 2026-12-19 对抗审查 9b99c79：按人计之后，微博"部分拒绝"（成功与失败交替）时连续失败永远凑不够 3 人，
// 队列会无限打下去。加失败率闸门：最近 10 个有结论的人里失败 ≥5 个就暂停 fails。
function feed(s, pattern, rounds) {
  // pattern: 'O' 成功 / 'T' 临时失败用满 3 次 / 'F' 明确失败 / 'S' 白名单跳过；返回 { s, requests }
  let requests = 0;
  for (let r = 0; r < rounds && s.status === 'running'; r++) {
    for (const ch of pattern) {
      if (s.status !== 'running') break;
      const h = Q.head(s); if (!h) break;
      if (ch === 'O') { s = Q.applyResult(s, h.uid, 'ok', 1); requests++; }
      else if (ch === 'F') { s = Q.applyResult(s, h.uid, 'fail', 1); requests++; }
      else if (ch === 'S') { s = Q.applyResult(s, h.uid, 'skipped', 1); }
      else { for (let i = 0; i < 3 && s.status === 'running' && Q.head(s) && Q.head(s).uid === h.uid; i++) { s = Q.applyResult(s, h.uid, 'transient', 1); requests++; } }
    }
  }
  return { s, requests };
}
const big = () => { const s = Q.enqueue(Q.emptyState(), uids(2000), 's', 1).state; s.trial.passed = true; return s; };
test('失败率闸门：每 3 人成功 1 个、其余临时失败——不再无限跑，最近 10 人里第 5 个失败时暂停', () => {
  const { s, requests } = feed(big(), 'TTO', 1000);
  assert.strictEqual(s.status, 'paused');
  assert.strictEqual(s.pause.code, 'fails');
  assert.ok(s.failed.length <= 5);
  assert.ok(requests <= 20, `暂停前发了 ${requests} 次请求`);
});
test('失败率闸门：fail, fail, ok 循环同样暂停', () => {
  const { s } = feed(big(), 'FFO', 1000);
  assert.strictEqual(s.pause.code, 'fails');
  assert.strictEqual(s.failed.length, 5);
});
test('失败率闸门不误伤：每 7 人 1 个失败，2000 人跑完不暂停；白名单跳过的人不计入', () => {
  const a = feed(big(), 'OOOOOOF', 1000).s;
  assert.strictEqual(a.status, 'idle');
  assert.strictEqual(a.pause, null);
  const b = feed(big(), 'FSSSSSSSSSOOOOOO', 1000).s;            // 失败之间夹很多跳过：窗口只看有结论的人
  assert.strictEqual(b.status, 'idle');
});
test('继续（手动或自动）后重新计数：连续失败与失败率窗口都清零', () => {
  let s = reportN(big(), 3, 'fail');                            // 连续 3 人失败 → 暂停
  assert.strictEqual(s.pause.code, 'fails');
  s = Q.resumeQueue(s);
  assert.strictEqual(s.consecutiveFail, 0);
  s = reportN(s, 2, 'fail');
  assert.strictEqual(s.status, 'running');                      // 继续后再失败 2 人：不停（不带旧账）
  let t = feed(big(), 'TTO', 1000).s;                           // 失败率暂停
  t = Q.autoResumeDue(t, t.pause.retryAt);
  t = feed(t, 'FO', 1).s;
  assert.strictEqual(t.status, 'running');                      // 自动恢复后窗口清零：1 人失败不会立刻再停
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
test('试跑闸门待确认时不自动重试：第 300 个请求同时触发连续失败暂停 → 不带 retryAt', () => {
  let s = Q.enqueue(Q.emptyState(), uids(400), 's', 1).state;
  s = reportN(s, 297, 'ok');
  s = reportN(s, 3, 'fail');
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
  const before = { cf: s.consecutiveFail, fails: fails(s), reqFails: s.recentReq.filter((x) => x === 1).length, sent: s.trial.sent };
  s = reportN(s, 5, 'gone');
  assert.strictEqual(s.counts.gone, 5);
  assert.strictEqual(s.failed.length, 2);
  assert.strictEqual(s.consecutiveFail, before.cf);
  assert.strictEqual(fails(s), before.fails);                  // 不算进失败率
  assert.strictEqual(s.recentReq.filter((x) => x === 1).length, before.reqFails);
  assert.strictEqual(s.trial.sent, before.sent + 5);
  assert.strictEqual(s.status, 'running');
  assert.strictEqual(Q.head(s).uid, '8');
  assert.strictEqual(Q.clearQueue(s).counts.gone, 0);
});

// ── 2026-12-19 合并前终审 ──
test('失败率闸门也按请求算：成功与临时失败一个隔一个（40% 的人失败、67% 的请求失败）→ 最近 20 次请求里第 10 次失败时暂停', () => {
  const { s, requests } = feed(big(), 'OT', 1000);
  assert.strictEqual(s.status, 'paused');
  assert.strictEqual(s.pause.code, 'fails');
  assert.ok(requests <= 16, `暂停前发了 ${requests} 次请求`);
});
test('按请求算的闸门不误伤：每 7 人里 1 个反复出错（各试 3 次），2000 人跑完不暂停', () => {
  const s = feed(big(), 'OOOOOOT', 1000).s;
  assert.strictEqual(s.status, 'idle');
  assert.strictEqual(s.pause, null);
});
test('清空、新一批入队后失败率窗口清零（不带上一批的旧账）', () => {
  let s = feed(big(), 'FOFOFOFO', 1).s;                          // 窗口里已有 4 个失败的人
  assert.strictEqual(s.status, 'running');
  const c = Q.enqueue(Q.clearQueue(s), uids(5), 's', 9).state;
  assert.strictEqual(Q.applyResult(c, '1', 'fail', 10).status, 'running');
});
test('账号不存在的保险：最近 10 个有结论的人里 8 个是 gone → 暂停（原因 gone，不自动重试）；用户点继续确认后本批不再拦', () => {
  let s = reportN(big(), 2, 'ok');
  s = reportN(s, 8, 'gone');
  assert.strictEqual(s.status, 'paused');
  assert.strictEqual(s.pause.code, 'gone');
  assert.strictEqual(s.pause.retryAt, undefined);
  assert.strictEqual(Q.autoResumeDue(s, 1e15), s);
  s = Q.resumeQueue(s);
  s = reportN(s, 50, 'gone');
  assert.strictEqual(s.status, 'running');                       // 用户确认过：这批确实很多注销账号，不再反复拦
  const fresh = Q.enqueue(Q.clearQueue(s), uids(20), 's', 9).state;
  assert.strictEqual(reportN(fresh, 10, 'gone').pause.code, 'gone');   // 新一批重新把关
});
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

test('合入 main：emptyState 带 main 的新字段（recent / recentReq / goneOk / autoRetries / autoLog / counts.gone），仍不带 batch', () => {
  const s = Q.emptyState();
  assert.strictEqual('batch' in s, false);
  assert.deepStrictEqual([s.recent, s.recentReq, s.goneOk, s.autoRetries, s.autoLog, s.counts.gone], [[], [], false, 0, [], 0]);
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

test('合入 main：gone 保险暂停（8/10）→ 继续（goneOk）全程 batch 不变；清空删掉 batch 并清 goneOk', () => {
  let s = Q.enqueue(Q.emptyState(), uids(12), 's', 1).state;
  s = reportN(s, 8, 'gone');
  assert.strictEqual(s.status, 'paused');
  assert.strictEqual(s.pause.code, 'gone');
  assert.deepStrictEqual(s.batch, { total: 12 });
  s = Q.resumeQueue(s);
  assert.strictEqual(s.goneOk, true);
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
  assert.deepStrictEqual([n.autoRetries, n.recent, n.recentReq, n.goneOk], [0, [], [], false]);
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
