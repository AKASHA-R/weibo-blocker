'use strict';
// 一键抓取的来源选项框（docs/superpowers/specs/2026-12-20-sweep-source-options-design.md §4.1）。
// 用一个最小假 document 钉住：默认勾选（关注不勾、点赞者勾）、两个都不勾时点不动、取消 / ✕、昵称不进 HTML。
const test = require('node:test');
const assert = require('node:assert');
const ui = require('../ui.js');

class El {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.style = {};
    this.listeners = {};
    this.ownText = '';
    this.disabled = false;
  }
  appendChild(n) { if (n.parentNode) n.remove(); n.parentNode = this; this.children.push(n); return n; }
  append(...ns) {
    for (const n of ns) {
      if (typeof n === 'string') { const t = new El('#text'); t.ownText = n; this.appendChild(t); } else this.appendChild(n);
    }
  }
  remove() {
    if (!this.parentNode) return;
    const sib = this.parentNode.children;
    sib.splice(sib.indexOf(this), 1);
    this.parentNode = null;
  }
  get textContent() { return this.ownText + this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { for (const c of [...this.children]) c.remove(); this.ownText = String(v); }
  set innerHTML(v) { throw new Error(`选项框不得写 innerHTML：${v}`); }
  setAttribute(k, v) { this[k] = String(v); }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  dispatch(type) { for (const fn of this.listeners[type] || []) fn({ type, target: this, preventDefault() {}, stopPropagation() {} }); }
  click() { if (!this.disabled) this.dispatch('click'); }   // 同浏览器：禁用的按钮不触发 click
  * descendants() { for (const c of this.children) { yield c; yield* c.descendants(); } }
}

// 打开选项框；返回 { p, byId, body, state }。state.result 在 resolve 后才有值。
function open(opts) {
  const body = new El('body');
  const prev = global.document;
  global.document = { createElement: (t) => new El(t), body };
  const state = { settled: 0, result: undefined };
  let p;
  try {
    p = ui.showSweepOptionsModal(opts).then((r) => { state.settled++; state.result = r; return r; });
  } finally {
    if (prev === undefined) delete global.document; else global.document = prev;
  }
  const byId = (id) => [...body.descendants()].find((n) => n.id === id) || null;
  const setCheck = (id, v) => { const el = byId(id); el.checked = v; el.dispatch('change'); };
  return { p, byId, body, state, setCheck };
}
const tick = () => new Promise((r) => setImmediate(r));

test('T2.6 sweepOptionsView：至少勾一个才能下一步；没勾点赞者时条数输入禁用', () => {
  assert.deepStrictEqual(ui.sweepOptionsView({ follows: false, likers: true }), { canNext: true, nDisabled: false });
  assert.deepStrictEqual(ui.sweepOptionsView({ follows: true, likers: false }), { canNext: true, nDisabled: true });
  assert.deepStrictEqual(ui.sweepOptionsView({ follows: true, likers: true }), { canNext: true, nDisabled: false });
  assert.deepStrictEqual(ui.sweepOptionsView({ follows: false, likers: false }), { canNext: false, nDisabled: true });
  assert.deepStrictEqual(ui.sweepOptionsView(undefined), { canNext: false, nDisabled: true });
  assert.deepStrictEqual(ui.sweepOptionsView({ follows: 1, likers: 'true' }), { canNext: false, nDisabled: true });
});

test('T2.7 默认状态：关注不勾、点赞者勾、条数 50、可以下一步', () => {
  const m = open({ who: '@某某' });
  assert.ok(m.byId('wb-sweep-options'), '遮罩已挂到 body');
  assert.strictEqual(m.byId('wb-sweep-opt-follows').checked, false);
  assert.strictEqual(m.byId('wb-sweep-opt-likers').checked, true);
  assert.strictEqual(m.byId('wb-sweep-opt-follows').type, 'checkbox');
  assert.strictEqual(m.byId('wb-sweep-opt-likers').type, 'checkbox');
  assert.strictEqual(String(m.byId('wb-sweep-opt-n').value), '50');
  assert.strictEqual(m.byId('wb-sweep-opt-n').disabled, false);
  assert.strictEqual(m.byId('wb-sweep-opt-next').disabled, false);
  const text = m.body.textContent;
  assert.match(text, /抓取 @某某 的受众/);
  assert.match(text, /TA 的关注（最多约 200 人）/);
  assert.match(text, /TA 最近微博的点赞者/);
  assert.strictEqual(m.byId('wb-sweep-opt-next').textContent, '下一步');
  assert.strictEqual(m.byId('wb-sweep-opt-cancel').textContent, '取消');
});

test('T2.8 下一步：resolve 当前勾选与条数原文，遮罩移除', async () => {
  const m = open({ who: '@某某' });
  m.byId('wb-sweep-opt-next').click();
  assert.deepStrictEqual(await m.p, { confirmed: true, follows: false, likers: true, n: '50' });
  assert.strictEqual(m.byId('wb-sweep-options'), null);

  const m2 = open({ who: '@某某' });
  m2.setCheck('wb-sweep-opt-follows', true);
  m2.byId('wb-sweep-opt-n').value = '120';
  m2.byId('wb-sweep-opt-next').click();
  assert.deepStrictEqual(await m2.p, { confirmed: true, follows: true, likers: true, n: '120' });
});

test('T2.9 两个都不勾：下一步置灰点不动；再勾上关注才可以', async () => {
  const m = open({ who: '@某某' });
  m.setCheck('wb-sweep-opt-likers', false);
  assert.strictEqual(m.byId('wb-sweep-opt-next').disabled, true);
  assert.strictEqual(m.byId('wb-sweep-opt-n').disabled, true);
  m.byId('wb-sweep-opt-next').click();
  // 即使绕过 disabled 直接触发 click 处理函数，也不得 resolve
  m.byId('wb-sweep-opt-next').dispatch('click');
  await tick();
  assert.strictEqual(m.state.settled, 0);
  assert.ok(m.byId('wb-sweep-options'), '遮罩还在');

  m.setCheck('wb-sweep-opt-follows', true);
  assert.strictEqual(m.byId('wb-sweep-opt-next').disabled, false);
  assert.strictEqual(m.byId('wb-sweep-opt-n').disabled, true);
  m.byId('wb-sweep-opt-next').click();
  assert.deepStrictEqual(await m.p, { confirmed: true, follows: true, likers: false, n: '50' });
});

test('T2.10 取消与 ✕：confirmed:false，遮罩移除；之后再点下一步不二次 resolve', async () => {
  for (const id of ['wb-sweep-opt-cancel', 'wb-sweep-opt-close']) {
    const m = open({ who: '@某某' });
    const next = m.byId('wb-sweep-opt-next');
    m.setCheck('wb-sweep-opt-follows', true);
    m.byId(id).click();
    assert.deepStrictEqual(await m.p, { confirmed: false, follows: false, likers: false, n: '' });
    assert.strictEqual(m.byId('wb-sweep-options'), null);
    next.dispatch('click');
    await tick();
    assert.strictEqual(m.state.settled, 1);
    assert.strictEqual(m.state.result.confirmed, false);
  }
});

test('T2.11 昵称只进 textContent；不给 who 时用「TA」', () => {
  const m = open({ who: '@<img src=x onerror=1>' });
  assert.match(m.body.textContent, /抓取 @<img src=x onerror=1> 的受众/);
  assert.match(open().body.textContent, /抓取 TA 的受众/);
});

// ── 整分支审查后的修复（2026-12-20）──
test('F4 不记上次的勾选：勾了关注点下一步，再打开仍是关注不勾', async () => {
  const m = open({ who: '@某某' });
  m.setCheck('wb-sweep-opt-follows', true);
  m.setCheck('wb-sweep-opt-likers', false);
  m.byId('wb-sweep-opt-next').click();
  assert.deepStrictEqual(await m.p, { confirmed: true, follows: true, likers: false, n: '50' });
  const again = open({ who: '@某某' });
  assert.strictEqual(again.byId('wb-sweep-opt-follows').checked, false);
  assert.strictEqual(again.byId('wb-sweep-opt-likers').checked, true);
  assert.strictEqual(String(again.byId('wb-sweep-opt-n').value), '50');
});

test('F5 续抓样式：只列没抓完的来源，关注默认不勾，没有条数输入', async () => {
  const m = open({ who: '@某某', resume: { follows: true, posts: 3 } });
  const text = m.body.textContent;
  assert.match(text, /续抓 @某某 的受众/);
  assert.match(text, /TA 的关注（上次没抓完，最多约 200 人）/);
  assert.match(text, /剩下 3 条微博的点赞者/);
  assert.strictEqual(m.byId('wb-sweep-opt-follows').checked, false);
  assert.strictEqual(m.byId('wb-sweep-opt-likers').checked, true);
  assert.strictEqual(m.byId('wb-sweep-opt-n'), null);
  m.byId('wb-sweep-opt-next').click();
  assert.deepStrictEqual(await m.p, { confirmed: true, follows: false, likers: true, n: '' });

  // 只剩关注：没有点赞者那一项；不勾就点不动
  const f = open({ who: '@某某', resume: { follows: true, posts: 0 } });
  assert.strictEqual(f.byId('wb-sweep-opt-likers'), null);
  assert.strictEqual(f.byId('wb-sweep-opt-follows').checked, false);
  assert.strictEqual(f.byId('wb-sweep-opt-next').disabled, true);
  f.byId('wb-sweep-opt-next').dispatch('click');
  await tick();
  assert.strictEqual(f.state.settled, 0);
  f.setCheck('wb-sweep-opt-follows', true);
  f.byId('wb-sweep-opt-next').click();
  assert.deepStrictEqual(await f.p, { confirmed: true, follows: true, likers: false, n: '' });

  // 只剩帖子（入口不会这样调，仍要自洽）：没有关注那一项，结果里 follows 恒 false
  const p = open({ who: '@某某', resume: { follows: false, posts: 2 } });
  assert.strictEqual(p.byId('wb-sweep-opt-follows'), null);
  p.byId('wb-sweep-opt-next').click();
  assert.deepStrictEqual(await p.p, { confirmed: true, follows: false, likers: true, n: '' });
});

test('F6 勾选框显式写出外观，防止被站点的全局样式藏掉', () => {
  const m = open({ who: '@某某' });
  for (const id of ['wb-sweep-opt-follows', 'wb-sweep-opt-likers']) {
    const css = m.byId(id).style.cssText;
    assert.match(css, /-webkit-appearance:checkbox/);
    assert.match(css, /appearance:auto/);
    assert.match(css, /opacity:1/);
  }
});
