'use strict';
// 队列小条换装（spec 2026-12-19-dashboard-v2-and-resume §5.3）：queueBarView 纯函数
const test = require('node:test');
const assert = require('node:assert');
const ui = require('../ui.js');
const Q = require('../queue.js');

// 以下三个小工具照抄 test/ui.test.js
function qstate(over = {}) {
  const s = Q.emptyState();
  return { ...s, ...over, counts: { ...s.counts, ...(over.counts || {}) } };
}
const items = (n) => Array.from({ length: n }, (_, i) => ({ uid: String(i + 1), label: '', source: 's', addedAt: 0 }));
const failedItems = (n) => items(n).map((it) => ({ ...it, failedAt: 0 }));

test('queueBarView：本批进度——累计跑过几千人后新入 200 人，环从 0% 起', () => {
  const v = ui.queueBarView(qstate({ status: 'running', items: items(200), counts: { done: 3000, failed: 40 }, batch: { total: 200 } }));
  assert.strictEqual(v.percent, 0);
  assert.strictEqual(v.title, '拉黑中 · 剩 200 人');
  assert.strictEqual(v.tone, 'blue');
});

test('queueBarView：进度取整、跑完 100、没有 batch / total 为 0 / 剩余大于 total 时 percent 为 null', () => {
  const pct = (left, batch) => ui.queueBarView(qstate({ status: 'running', items: items(left), ...(batch === undefined ? {} : { batch }) })).percent;
  // 取整：3 人里跑完 1 人 = 33.33 → 33；跑完 2 人 = 66.67 → 67
  assert.strictEqual(pct(2, { total: 3 }), 33);
  assert.strictEqual(pct(1, { total: 3 }), 67);
  assert.strictEqual(pct(150, { total: 200 }), 25);
  // 夹紧：还有人没拉时绝不显示 100，已经拉过人时绝不显示 0
  assert.strictEqual(pct(1, { total: 200 }), 99);     // 199/200 = 99.5 四舍五入本会是 100
  assert.strictEqual(pct(199, { total: 200 }), 1);    // 1/200 = 0.5 四舍五入是 1，夹紧后仍是 1
  assert.strictEqual(pct(1, { total: 1000 }), 99);    // 99.9 → 99
  assert.strictEqual(pct(999, { total: 1000 }), 1);   // 0.1 四舍五入本会是 0
  // 剩余等于 total：0；剩 0 人：100（空队列仍带着上一批的 batch，读作「跑完了」）
  assert.strictEqual(pct(200, { total: 200 }), 0);
  assert.strictEqual(pct(0, { total: 200 }), 100);
  assert.strictEqual(ui.queueBarView(qstate({ status: 'idle', items: [], failed: failedItems(2), batch: { total: 5 } })).percent, 100);
  // 不可用的分母：null
  assert.strictEqual(pct(5, undefined), null);        // 没有 batch 字段（emptyState 不带它）
  assert.strictEqual(pct(5, { total: 0 }), null);
  assert.strictEqual(pct(0, { total: 0 }), null);
  assert.strictEqual(pct(0, undefined), null);
  assert.strictEqual(pct(6, { total: 5 }), null);     // 剩余大于 total
  assert.strictEqual(pct(5, { total: -3 }), null);
  assert.strictEqual(pct(5, {}), null);
});

test('queueBarView：暂停琥珀、跑完有失败红、标题三种文案逐字一致', () => {
  const running = ui.queueBarView(qstate({ status: 'running', items: items(12), batch: { total: 20 } }));
  assert.strictEqual(running.tone, 'blue');
  assert.strictEqual(running.title, '拉黑中 · 剩 12 人');

  const paused = ui.queueBarView(qstate({ status: 'paused', pause: { code: 'trial', at: 0 }, items: items(7), failed: failedItems(3), batch: { total: 20 } }));
  assert.strictEqual(paused.tone, 'amber');
  assert.strictEqual(paused.title, '已暂停 · 剩 7 人');

  const doneWithFails = ui.queueBarView(qstate({ status: 'idle', items: [], failed: failedItems(4), counts: { failed: 99 } }));
  assert.strictEqual(doneWithFails.tone, 'red');
  assert.strictEqual(doneWithFails.title, '已跑完 · 失败 4 人');   // 取失败列表人数，不取累计计数

  const idleClean = ui.queueBarView(qstate({ status: 'idle', items: [] }));
  assert.strictEqual(idleClean.tone, 'gray');
  assert.strictEqual(idleClean.title, '拉黑队列');

  // 运行中即使失败列表非空也是蓝；暂停中即使失败列表非空也是琥珀
  assert.strictEqual(ui.queueBarView(qstate({ status: 'running', items: items(1), failed: failedItems(2) })).tone, 'blue');
  assert.strictEqual(paused.tone, 'amber');
});

test('queueBarView：source 只在运行中给，超长截断；state 为 null 不抛', () => {
  const withHead = (status, source) => ui.queueBarView(qstate({
    status, items: [{ uid: '1', label: '', source, addedAt: 0 }, ...items(3)], batch: { total: 4 },
  })).source;
  // 运行中取队头 source；18 个字符以内原样
  assert.strictEqual(withHead('running', '关注：张三'), '关注：张三');
  const s18 = '一二三四五六七八九十一二三四五六七八';
  assert.strictEqual(s18.length, 18);
  assert.strictEqual(withHead('running', s18), s18);
  // 超过 18 个字符：前 18 个 + …
  assert.strictEqual(withHead('running', s18 + '九'), s18 + '…');
  assert.strictEqual(withHead('running', 'x'.repeat(40)), 'x'.repeat(18) + '…');
  // 截断不把 emoji 劈成半个代理对
  const emoji = '😀'.repeat(20);
  assert.strictEqual(withHead('running', emoji), '😀'.repeat(18) + '…');
  // 非运行中：空串
  assert.strictEqual(withHead('paused', '关注：张三'), '');
  assert.strictEqual(withHead('idle', '关注：张三'), '');
  // 运行中但队列空 / source 不是字符串：空串
  assert.strictEqual(ui.queueBarView(qstate({ status: 'running', items: [] })).source, '');
  assert.strictEqual(withHead('running', undefined), '');
  assert.strictEqual(withHead('running', 42), '');
  // state 为 null / undefined / 空对象：不抛，灰色「拉黑队列」，无进度
  for (const s of [null, undefined, {}]) {
    const v = ui.queueBarView(s);
    assert.deepStrictEqual(v, { percent: null, tone: 'gray', title: '拉黑队列', source: '' });
  }
});
