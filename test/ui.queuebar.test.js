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

// —— 打磨第 1 轮：颜色 / 字号 / 按钮分量的决定放在纯函数里，不需 DOM 也能测 ——
const view = (tone, percent) => ({ percent, tone, title: '', source: '' });

test('queueButtonKind：只有暂停 / 继续是实心主按钮，失败的重新入队是蓝描边，清空最弱', () => {
  assert.strictEqual(ui.queueButtonKind('pause'), 'primary');
  assert.strictEqual(ui.queueButtonKind('resume'), 'primary');
  assert.strictEqual(ui.queueButtonKind('requeue'), 'outline');
  assert.strictEqual(ui.queueButtonKind('clear'), 'muted');
});

test('queueBarStyle：环被隐藏（0% / null）时颜色仍在——中心文字与底环都带 tone 色', () => {
  const amber0 = ui.queueBarStyle(view('amber', 0));
  assert.strictEqual(amber0.showArc, false);
  assert.strictEqual(amber0.text, '#E8A93A');
  assert.strictEqual(amber0.arc, '#E8A93A');
  assert.strictEqual(amber0.track, 'rgba(232,169,58,0.2)');

  const redNull = ui.queueBarStyle(view('red', null));
  assert.strictEqual(redNull.showArc, false);
  assert.strictEqual(redNull.text, '#D64545');
  assert.strictEqual(redNull.track, 'rgba(214,69,69,0.2)');

  const blue = ui.queueBarStyle(view('blue', 40));
  assert.deepStrictEqual(blue, { arc: '#2F5BEA', track: 'rgba(47,91,234,0.2)', text: '#2F5BEA', fontSize: 11, showArc: true });
  const gray = ui.queueBarStyle(view('gray', null));
  assert.strictEqual(gray.text, '#9AA3B2');
  assert.strictEqual(gray.track, 'rgba(154,163,178,0.2)');
  // 未知 tone 回落灰色，不抛
  assert.strictEqual(ui.queueBarStyle(view('purple', 5)).arc, '#9AA3B2');
});

test('queueBarStyle：showArc 只在 percent ≥ 1 时为真；字号只有 100% 用 10', () => {
  assert.strictEqual(ui.queueBarStyle(view('blue', 0)).showArc, false);
  assert.strictEqual(ui.queueBarStyle(view('blue', null)).showArc, false);
  assert.strictEqual(ui.queueBarStyle(view('blue', 1)).showArc, true);
  assert.strictEqual(ui.queueBarStyle(view('blue', 100)).showArc, true);
  assert.strictEqual(ui.queueBarStyle(view('blue', 100)).fontSize, 10);
  for (const p of [null, 0, 1, 99]) assert.strictEqual(ui.queueBarStyle(view('blue', p)).fontSize, 11, String(p));
});

// ── 2026-12-19 合入 main（auto-retry）：hold 按钮与 main 新增的暂停原因 ──
test('合入 main：queueButtonKind(hold) 为 outline（停止自动重试是次要操作，不与「继续」抢主色）', () => {
  assert.strictEqual(ui.queueButtonKind('hold'), 'outline');
  assert.strictEqual(ui.queueButtonKind('resume'), 'primary');
  assert.strictEqual(ui.queueButtonKind('clear'), 'muted');
});

test('合入 main：describeQueue 可能给出的每种按钮在 QUEUE_BTN_TEXT / QUEUE_BTN_OP 里都有；hold 文案「停止自动重试」、发 pause', () => {
  assert.strictEqual(ui.QUEUE_BTN_TEXT.hold, '停止自动重试');
  assert.strictEqual(ui.QUEUE_BTN_OP.hold, 'pause');
  const at = Date.now();
  const states = [
    qstate({ status: 'running', items: items(2), failed: failedItems(1) }),
    qstate({ status: 'paused', items: items(2), failed: failedItems(1), pause: { code: 'ratelimited', at, retryAt: at + 600000 } }),
    qstate({ status: 'paused', items: items(2), pause: { code: 'gone', at } }),
    qstate({ status: 'idle', items: [], failed: failedItems(2) }),
  ];
  const seen = new Set();
  for (const s of states) for (const b of ui.describeQueue(s).buttons) seen.add(b);
  assert.ok(seen.has('hold'));
  for (const b of seen) {
    assert.strictEqual(typeof ui.QUEUE_BTN_TEXT[b], 'string', b);
    assert.strictEqual(typeof ui.QUEUE_BTN_OP[b], 'string', b);
  }
});

test('合入 main：queueBarView 对 gone 暂停、待自动重试、已停止自动重试都给 amber + 「已暂停 · 剩 N 人」，进度环照 batch 算', () => {
  const at = Date.now();
  for (const pause of [{ code: 'gone', at }, { code: 'fails', at, retryAt: at + 600000 }, { code: 'ratelimited', at, held: true }, { code: 'whitelist', at, exhausted: true }]) {
    const v = ui.queueBarView(qstate({ status: 'paused', pause, items: items(3), counts: { gone: 5 }, batch: { total: 10 } }));
    assert.strictEqual(v.tone, 'amber', JSON.stringify(pause));
    assert.strictEqual(v.title, '已暂停 · 剩 3 人', JSON.stringify(pause));
    assert.strictEqual(v.percent, 70, JSON.stringify(pause));
    assert.strictEqual(v.source, '');
  }
});
