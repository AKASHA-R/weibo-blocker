'use strict';
// 看板页面 DOM 层的点击路径（Task 13 修复轮 1）：dashboard.js 在 vm 里跑浏览器分支，配一个够用的假 DOM 与桩 chrome.*。
// 不加载 dashstage.js——没有 createStage 时看板只是不显示主视觉（showStage 的既有降级），顶栏 / 详情照常渲染。
// 钉住：「停止自动重试」只在待自动重试时出现、点了发的是 pause（不是 resume）；补拉回复后的提示按顶栏状态说真话。
const test = require('node:test');
const assert = require('node:assert');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

// ── 最小假 DOM：只实现 dashboard.js 用到的部分 ──
class FakeEl {
  constructor(tag, doc) {
    this.tagName = String(tag).toUpperCase();
    this.ownerDocument = doc;
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.style = { setProperty() {}, removeProperty() {} };
    this.attrs = {};
    this.className = '';
    this.ownText = '';
    this.listeners = {};
    this.disabled = false;
    this.scrollTop = 0;
    this.value = '';
  }
  get childNodes() { return this.children; }
  get firstChild() { return this.children[0] || null; }
  get nextSibling() {
    if (!this.parentNode) return null;
    const sib = this.parentNode.children;
    return sib[sib.indexOf(this) + 1] || null;
  }
  get classList() {
    const get = () => this.className.split(/\s+/).filter(Boolean);
    const set = (arr) => { this.className = arr.join(' '); };
    return {
      add: (...c) => set([...new Set([...get(), ...c])]),
      remove: (...c) => set(get().filter((x) => !c.includes(x))),
      contains: (c) => get().includes(c),
      toggle: (c, force) => {
        const on = force === undefined ? !get().includes(c) : !!force;
        set(on ? [...new Set([...get(), c])] : get().filter((x) => x !== c));
        return on;
      },
    };
  }
  adopt(n) {
    if (n.parentNode) n.parentNode.removeChild(n);
    n.parentNode = this;
    return n;
  }
  appendChild(n) { this.children.push(this.adopt(n)); return n; }
  append(...ns) { for (const n of ns) this.appendChild(typeof n === 'string' ? this.ownerDocument.createTextNode(n) : n); }
  prepend(...ns) { for (const n of ns.reverse()) this.insertBefore(n, this.firstChild); }
  insertBefore(n, ref) {
    if (!ref) return this.appendChild(n);
    this.adopt(n);
    const i = this.children.indexOf(ref);
    this.children.splice(i < 0 ? this.children.length : i, 0, n);
    return n;
  }
  removeChild(n) {
    const i = this.children.indexOf(n);
    if (i >= 0) this.children.splice(i, 1);
    n.parentNode = null;
    // 同浏览器：有焦点的节点（或其祖先）离开文档树即失焦，焦点回到 body
    const doc = this.ownerDocument;
    if (doc && doc.activeElement && n.contains(doc.activeElement)) doc.activeElement = doc.body;
    return n;
  }
  replaceChild(n, old) {
    const i = this.children.indexOf(old);
    this.adopt(n);
    this.children.splice(i, 1, n);
    old.parentNode = null;
    return old;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
  get textContent() { return this.ownText + this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { for (const c of [...this.children]) this.removeChild(c); this.ownText = String(v); }
  set innerHTML(v) { throw new Error(`看板不得写 innerHTML：${v}`); }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'class') this.className = String(v); }
  getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] || []).filter((f) => f !== fn); }
  click() {
    if (this.disabled) return;
    for (const fn of this.listeners.click || []) fn({ type: 'click', target: this, currentTarget: this, preventDefault() {}, stopPropagation() {} });
  }
  focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
  scrollIntoView() {}
  getBoundingClientRect() { return { left: 0, top: 0, width: 900, height: 300, right: 900, bottom: 300 }; }
  * descendants() { for (const c of this.children) { yield c; yield* c.descendants(); } }
  // 只支持 .类名 与 [data-fk] / [data-fk="值"]
  matches(sel) {
    const m = /^\[data-([a-z-]+)(?:="([^"]*)")?\]$/.exec(sel);
    if (m) {
      const key = m[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      return Object.prototype.hasOwnProperty.call(this.dataset, key) && (m[2] === undefined || this.dataset[key] === m[2]);
    }
    if (sel.startsWith('.')) return this.className.split(/\s+/).includes(sel.slice(1));
    return this.tagName === sel.toUpperCase();
  }
  querySelectorAll(sel) { return [...this.descendants()].filter((n) => n.matches && n.matches(sel)); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

function makeDocument() {
  const doc = { readyState: 'complete', listeners: {} };
  doc.createElement = (t) => new FakeEl(t, doc);
  doc.createElementNS = (ns, t) => new FakeEl(t, doc);
  doc.createTextNode = (t) => { const n = new FakeEl('#text', doc); n.ownText = String(t); return n; };
  doc.documentElement = new FakeEl('html', doc);
  doc.body = doc.documentElement.appendChild(new FakeEl('body', doc));
  const app = doc.body.appendChild(new FakeEl('div', doc));
  app.id = 'app';
  doc.activeElement = doc.body;
  doc.getElementById = (id) => [...doc.documentElement.descendants()].find((n) => n.id === id) || null;
  doc.addEventListener = (t, f) => { (doc.listeners[t] = doc.listeners[t] || []).push(f); };
  doc.hidden = false;
  return { doc, app };
}

// 加载看板：store 为 chrome.storage.local 的内容；reply(msg) 给出后台对 wb-dash 消息的回复。
// opts.sendMessage(msg, cb)：接管回复时机（不给时下一个微任务回 reply(msg)）；opts.createStage：注入舞台（主视觉）桩
function loadDashboard(store, reply, opts) {
  const o = opts || {};
  const { doc, app } = makeDocument();
  const sent = [];
  const changeListeners = [];
  const timers = new Map();
  let timerSeq = 0;
  const win = {
    document: doc, console,
    // 定时器只记不跑：测试只看一次读取 / 一次点击后的同步重绘；需要时由 fireTimers(ms) 手动触发某个时长的定时器（如 200ms 的 debounce）
    setTimeout: (fn, ms) => { timers.set(++timerSeq, { fn, ms }); return timerSeq; },
    clearTimeout: (id) => { timers.delete(id); },
    setInterval: () => 0, clearInterval: () => {},
    matchMedia: () => ({ matches: false }), getSelection: () => null,
    scrollTo() {}, scrollX: 0, scrollY: 0, addEventListener() {},
    Date, Math, JSON, Promise, Object, Array, Set, Map, WeakMap, Number, String, Error, RegExp, Symbol, Intl,
  };
  win.window = win;
  // 确认框：默认点「确定」；o.confirm 可注入（记录文案 / 点取消）
  win.confirm = (text) => (o.confirm ? o.confirm(text) : true);
  win.chrome = {
    runtime: {
      id: 'ext', lastError: undefined,
      sendMessage: (msg, cb) => {
        sent.push(JSON.parse(JSON.stringify(msg)));
        if (o.sendMessage) return o.sendMessage(msg, cb);
        Promise.resolve().then(() => cb(reply(msg)));
      },
    },
    storage: {
      local: {
        get: (keys, cb) => {
          const list = keys == null ? Object.keys(store) : (Array.isArray(keys) ? keys : [keys]);
          const out = {};
          for (const k of list) if (Object.prototype.hasOwnProperty.call(store, k)) out[k] = JSON.parse(JSON.stringify(store[k]));
          Promise.resolve().then(() => cb(out));
        },
        set: () => { throw new Error('看板不应写存储'); },
        remove: () => { throw new Error('看板不应删存储'); },
      },
      onChanged: { addListener(fn) { changeListeners.push(fn); } },
    },
  };
  const ctx = vm.createContext(win);
  for (const f of ['core.js', 'dashview.js', 'dashboard.js']) {
    // dashboard.js 从 window.WB 取 createStage（真页面由 dashstage.js 挂上）：注入桩要在它之前
    if (f === 'dashboard.js' && o.createStage) win.WB.createStage = o.createStage;
    vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), ctx, { filename: f });
  }
  // 存储变化：改 store 后按 onChanged 的形状通知看板，再触发 debounce 定时器（DEBOUNCE_MS = 200）走 reload
  const storageChange = async (keys) => {
    const changes = {};
    for (const k of keys) changes[k] = { newValue: store[k] };
    for (const fn of changeListeners) fn(changes, 'local');
    for (const [id, t] of [...timers]) if (t.ms === 200) { timers.delete(id); t.fn(); }
    await settle();
  };
  return { doc, app, sent, store, storageChange };
}

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
const topbar = (app) => app.querySelector('.topbar');
const topButtons = (app) => topbar(app).querySelectorAll('button').map((b) => `${b.textContent}[${b.dataset.fk}]`);
const notes = (app) => app.querySelectorAll('.note').map((n) => n.textContent);

const ME = '9';
const TASK = 'follows:7';
function storeWith(queueOver) {
  const now = Date.now();
  return {
    wb_last_uid: ME,
    [`wb_queue_${ME}`]: {
      items: [{ uid: '3', label: 'c', source: '@T 的关注', addedAt: now }],
      status: 'paused', pause: null,
      counts: { done: 1, already: 0, failed: 1, skipped: 0, gone: 0 }, failed: [], consecutiveFail: 0,
      trial: { sent: 2, passed: true }, recent: [], goneOk: false, autoRetries: 0, autoLog: [], lastError: null,
      batch: { total: 3 },
      ...queueOver,
    },
    [`wb_tasks_${ME}`]: {
      tasks: [{ id: TASK, kind: 'follows', title: '@T 的关注', targetUid: '7', targetName: 'T', postId: null,
        totalCount: 3, fetchedCount: 3, excludedWhitelist: 0, excludedBlocked: 0, createdAt: now - 1000, updatedAt: now }],
      owner: { 1: TASK, 3: TASK },
    },
    [`wb_task_${ME}_${TASK}`]: { people: {
      1: { label: 'a', status: 'failed', at: now - 500 },
      2: { label: 'b', status: 'done', at: now - 400 },
      3: { label: 'c', status: 'queued', at: now - 300 },
      4: { label: 'd', status: 'cleared', at: now - 200 },   // 可补拉的人（2026-12-20 起失败的人不再补拉）
    } },
  };
}
const PENDING = () => ({ status: 'paused', pause: { code: 'ratelimited', at: Date.now(), retryAt: Date.now() + 600000 } });

test('看板 DOM：待自动重试时顶栏有「停止自动重试」，点它发出的是 wb-dash pause（不是 resume）', async () => {
  const d = loadDashboard(storeWith(PENDING()), (msg) => ({ state: { status: 'paused' } }));
  await settle();
  assert.deepStrictEqual(topButtons(d.app), ['继续[op:resume]', '停止自动重试[op:hold]']);
  assert.match(notes(d.app).join('\n'), /自动重试（第 1\/3 次）/);
  const hold = topbar(d.app).querySelector('[data-fk="op:hold"]');
  hold.click();
  await settle();
  assert.deepStrictEqual(d.sent, [{ type: 'wb-dash', op: 'pause', myUid: ME }]);
});

test('看板 DOM：不待自动重试时没有「停止自动重试」（用户暂停 / 已停止 / 已用完 / gone 暂停 / 运行中）', async () => {
  const at = Date.now();
  const cases = [
    { status: 'paused', pause: { code: 'user', at } },
    { status: 'paused', pause: { code: 'ratelimited', at, held: true } },
    { status: 'paused', pause: { code: 'fails', at, exhausted: true } },
    { status: 'paused', pause: { code: 'gone', at } },
    { status: 'running', pause: null },
  ];
  for (const q of cases) {
    const d = loadDashboard(storeWith(q), () => ({}));
    await settle();
    assert.strictEqual(topbar(d.app).querySelector('[data-fk="op:hold"]'), null, JSON.stringify(q));
    assert.ok(topButtons(d.app).length >= 1, JSON.stringify(q));
  }
});

test('看板 DOM：待自动重试时补拉，回复 paused → 提示说到点会一起开跑，不说「点继续后开跑」', async () => {
  const d = loadDashboard(storeWith(PENDING()), (msg) => (msg.op === 'resumeTask' ? { added: 1, dupes: 0, status: 'paused' } : {}));
  await settle();
  const b = d.app.querySelector('[data-fk="op:resumeTask"]');
  assert.ok(b, '应有「继续这个任务」按钮');
  b.click();
  await settle();
  assert.deepStrictEqual(d.sent, [{ type: 'wb-dash', op: 'resumeTask', myUid: ME, taskId: TASK }]);
  const text = notes(d.app).join('\n');
  assert.ok(text.includes('已把 1 人放回队列；队列暂停中，到点自动重试时会一起开跑（不想自动开跑请点「停止自动重试」）'), text);
  assert.ok(!text.includes('点「继续」后开跑'), text);
});

test('看板 DOM：用户暂停时补拉，回复 paused → 仍是「点「继续」后开跑」', async () => {
  const d = loadDashboard(storeWith({ status: 'paused', pause: { code: 'user', at: Date.now() } }),
    (msg) => (msg.op === 'resumeTask' ? { added: 1, dupes: 0, status: 'paused' } : {}));
  await settle();
  d.app.querySelector('[data-fk="op:resumeTask"]').click();
  await settle();
  assert.ok(notes(d.app).join('\n').includes('已把 1 人放回队列；队列处于暂停，点「继续」后开跑'));
});

test('看板 DOM：顶栏显示运行中、回复却是 paused（数据还没追上）→ 说不清，只说处于暂停，不声称要点继续', async () => {
  const d = loadDashboard(storeWith({ status: 'running', pause: null }),
    (msg) => (msg.op === 'resumeTask' ? { added: 1, dupes: 0, status: 'paused' } : {}));
  await settle();
  d.app.querySelector('[data-fk="op:resumeTask"]').click();
  await settle();
  const text = notes(d.app).join('\n');
  assert.ok(text.includes('已把 1 人放回队列；队列处于暂停'), text);
  assert.ok(!text.includes('继续'), text);
  assert.ok(!text.includes('自动重试'), text);
});

// ── 2026-12-19 最终修复轮 I2：顶栏按钮是常驻节点（不随每次渲染重建），点击后禁用、回复后显式恢复 ──
const QK = `wb_queue_${ME}`;
// 节点同一性：不用 strictEqual（失败时会把整棵假 DOM 打印出来）
const same = (a, b, msg) => assert.ok(a === b, msg || '应是同一个节点');
const RUNNING = () => ({ status: 'running', pause: null, failed: [{ uid: '1', label: 'a' }] });
const fk = (app, key) => topbar(app).querySelector(`[data-fk="${key}"]`);
const visibleOps = (app) => topbar(app).querySelectorAll('button').map((b) => b.dataset.fk);
// 改队列状态后走存储变化 → debounce → reload → render
async function setQueue(d, over) {
  d.store[QK] = { ...d.store[QK], ...over };
  await d.storageChange([QK]);
}
// 回复由测试手动放行
function manualReplies() {
  const pending = [];
  return { pending, sendMessage: (msg, cb) => { pending.push({ msg, cb }); } };
}

test('看板 DOM 顶栏常驻：运行中渲染两次，暂停按钮是同一个节点；点一次只发一条 pause', async () => {
  const d = loadDashboard(storeWith(RUNNING()), () => ({}));
  await settle();
  const b1 = fk(d.app, 'op:pause');
  assert.ok(b1, '应有暂停按钮');
  await setQueue(d, { counts: { done: 2, already: 0, failed: 1, skipped: 0, gone: 0 } });
  const b2 = fk(d.app, 'op:pause');
  same(b2, b1, '第二次渲染后暂停按钮应是同一个节点');
  b2.click();
  await settle();
  assert.deepStrictEqual(d.sent, [{ type: 'wb-dash', op: 'pause', myUid: ME }]);
});

test('看板 DOM 顶栏常驻：连续 5 次渲染（剩余人数、失败总数在变），按钮节点不换，重新入队的人数原地更新', async () => {
  const d = loadDashboard(storeWith(RUNNING()), () => ({}));
  await settle();
  const pause = fk(d.app, 'op:pause');
  const requeue = fk(d.app, 'op:requeue');
  assert.strictEqual(requeue.textContent, '失败的重新入队（全部 1 人）');
  for (let k = 2; k <= 6; k++) {
    const items = Array.from({ length: k }, (_, i) => ({ uid: String(100 + i), label: '', source: 'x', addedAt: Date.now() }));
    const failed = Array.from({ length: k }, (_, i) => ({ uid: String(200 + i), label: '' }));
    await setQueue(d, { items, failed });
    same(fk(d.app, 'op:pause'), pause, `第 ${k} 次`);
    same(fk(d.app, 'op:requeue'), requeue, `第 ${k} 次`);
    assert.strictEqual(requeue.textContent, `失败的重新入队（全部 ${k} 人）`);
    assert.match(topbar(d.app).querySelector('.runtext').textContent, new RegExp(`^剩 ${k} `));
  }
  assert.deepStrictEqual(visibleOps(d.app), ['op:pause', 'op:requeue']);
});

test('看板 DOM 顶栏常驻：点暂停 → 回复前禁用、再点不发 → 回复（成功 / {error} / 发送抛错 / 处理回复时抛错）后恢复可点', async () => {
  // 成功
  {
    const m = manualReplies();
    const d = loadDashboard(storeWith(RUNNING()), () => ({}), { sendMessage: m.sendMessage });
    await settle();
    const b = fk(d.app, 'op:pause');
    b.click();
    await settle();
    assert.strictEqual(b.disabled, true, '回复前应禁用');
    b.click();
    await settle();
    assert.strictEqual(d.sent.length, 1, '在途时再点不应再发');
    m.pending[0].cb({ ok: true });
    await settle();
    assert.strictEqual(b.disabled, false, '成功回复后应恢复');
    same(fk(d.app, 'op:pause'), b);
  }
  // {error}
  {
    const m = manualReplies();
    const d = loadDashboard(storeWith(RUNNING()), () => ({}), { sendMessage: m.sendMessage });
    await settle();
    const b = fk(d.app, 'op:pause');
    b.click();
    await settle();
    assert.strictEqual(b.disabled, true);
    m.pending[0].cb({ error: '后台忙' });
    await settle();
    assert.strictEqual(b.disabled, false, '{error} 回复后应恢复');
    assert.ok(notes(d.app).join('\n').includes('操作失败：后台忙'));
    same(fk(d.app, 'op:pause'), b);
  }
  // 发送时同步抛错（扩展重载后 runtime 失效）
  {
    const d = loadDashboard(storeWith(RUNNING()), () => ({}), { sendMessage: () => { throw new Error('Extension context invalidated'); } });
    await settle();
    const b = fk(d.app, 'op:pause');
    b.click();
    await settle();
    assert.strictEqual(b.disabled, false, '发送抛错后应恢复');
    assert.ok(notes(d.app).join('\n').includes('操作失败：Extension context invalidated'));
  }
  // 处理回复时抛错（回复对象读 error 就抛）：也不能让暂停永远灰着
  {
    const evil = {};
    Object.defineProperty(evil, 'error', { get() { throw new Error('坏回复'); } });
    const d = loadDashboard(storeWith(RUNNING()), () => evil);
    await settle();
    const b = fk(d.app, 'op:pause');
    b.click();
    await settle();
    assert.strictEqual(b.disabled, false, '处理回复抛错后应恢复');
    assert.ok(notes(d.app).join('\n').includes('操作失败：坏回复'));
  }
});

test('看板 DOM 顶栏常驻：运行 → 待自动重试 → 已停止自动重试 → 运行，每步只露出该有的按钮，藏起来的点了不发，露出的发对 op', async () => {
  const d = loadDashboard(storeWith({ status: 'running', pause: null }), () => ({}));
  await settle();
  const pause = fk(d.app, 'op:pause');
  assert.deepStrictEqual(visibleOps(d.app), ['op:pause']);
  pause.click(); await settle();
  assert.deepStrictEqual(d.sent.map((m) => m.op), ['pause']);

  d.sent.length = 0;
  await setQueue(d, PENDING());
  assert.deepStrictEqual(visibleOps(d.app), ['op:resume', 'op:hold']);
  assert.ok(!topbar(d.app).contains(pause), '暂停按钮不应留在顶栏里');
  pause.click(); await settle();
  assert.deepStrictEqual(d.sent, [], '已藏起的暂停按钮点了不应发消息');
  const resume = fk(d.app, 'op:resume'), hold = fk(d.app, 'op:hold');
  assert.strictEqual(resume.textContent, '继续');
  assert.strictEqual(hold.textContent, '停止自动重试');
  hold.click(); await settle();
  resume.click(); await settle();
  assert.deepStrictEqual(d.sent.map((m) => m.op), ['pause', 'resume'], '停止自动重试发 pause，继续发 resume');

  d.sent.length = 0;
  const at = Date.now();
  await setQueue(d, { status: 'paused', pause: { code: 'ratelimited', at, retryAt: at + 600000, held: true } });
  assert.deepStrictEqual(visibleOps(d.app), ['op:resume']);
  same(fk(d.app, 'op:resume'), resume, '继续按钮跨状态仍是同一个节点');
  hold.click(); pause.click(); await settle();
  assert.deepStrictEqual(d.sent, [], '已藏起的按钮点了不应发消息');

  await setQueue(d, { status: 'running', pause: null });
  assert.deepStrictEqual(visibleOps(d.app), ['op:pause']);
  same(fk(d.app, 'op:pause'), pause);
  resume.click(); hold.click(); await settle();
  assert.deepStrictEqual(d.sent, []);
  pause.click(); await settle();
  assert.deepStrictEqual(d.sent.map((m) => m.op), ['pause']);
});

test('看板 DOM 顶栏常驻：渲染 10 次后点一次继续，只发一条消息（监听器不重复挂）', async () => {
  const d = loadDashboard(storeWith({ status: 'paused', pause: { code: 'user', at: Date.now() }, failed: [{ uid: '1', label: 'a' }] }), () => ({}));
  await settle();
  const resume = fk(d.app, 'op:resume');
  for (let k = 0; k < 10; k++) await setQueue(d, { counts: { done: k, already: 0, failed: 1, skipped: 0, gone: 0 } });
  same(fk(d.app, 'op:resume'), resume, '10 次渲染后继续按钮仍是同一个节点');
  // 在途禁用会把重复监听的多次触发挡成一条消息，所以另外直接数假 DOM 上挂的监听
  for (const key of ['op:resume', 'op:requeue']) {
    assert.strictEqual((fk(d.app, key).listeners.click || []).length, 1, `${key} 只应挂一个点击监听`);
  }
  resume.click();
  await settle();
  assert.deepStrictEqual(d.sent, [{ type: 'wb-dash', op: 'resume', myUid: ME }]);
});

test('看板 DOM 顶栏常驻：品牌 / 状态 / 运行文字 / 账号在按钮之前，顺序与改造前一致', async () => {
  const d = loadDashboard(storeWith(RUNNING()), () => ({}));
  await settle();
  const order = topbar(d.app).children.map((c) => c.dataset.fk || c.className);
  assert.deepStrictEqual(order, ['brand', 'pill run', 'runtext num', 'spacer', 'acct', 'op:pause', 'op:requeue']);
  await setQueue(d, PENDING());
  assert.deepStrictEqual(topbar(d.app).children.map((c) => c.dataset.fk || c.className),
    ['brand', 'pill pause', 'runtext num', 'spacer', 'acct', 'op:resume', 'op:hold', 'op:requeue']);
});

test('看板 DOM 顶栏常驻：有焦点的暂停按钮因状态变为暂停而藏起 → 焦点移到同一位置的继续', async () => {
  const d = loadDashboard(storeWith({ status: 'running', pause: null }), () => ({}));
  await settle();
  fk(d.app, 'op:pause').focus();
  await setQueue(d, { status: 'paused', pause: { code: 'user', at: Date.now() } });
  same(d.doc.activeElement, fk(d.app, 'op:resume'));
  await setQueue(d, { status: 'running', pause: null });
  same(d.doc.activeElement, fk(d.app, 'op:pause'));
});

test('看板 DOM：待自动重试时补拉出「到点自动重试」提示 → 点停止自动重试成功后提示消失；出错提示不被暂停清掉', async () => {
  let failRequeue = false;
  const d = loadDashboard(storeWith({ ...PENDING(), failed: [{ uid: '1', label: 'a' }] }), (msg) => {
    if (msg.op === 'resumeTask') return { added: 1, dupes: 0, status: 'paused' };
    if (msg.op === 'requeueFailed' && failRequeue) return { error: '写入失败' };
    return { ok: true };
  });
  await settle();
  d.app.querySelector('[data-fk="op:resumeTask"]').click();
  await settle();
  assert.ok(notes(d.app).join('\n').includes('到点自动重试时会一起开跑'));
  fk(d.app, 'op:hold').click();
  await settle();
  assert.ok(!notes(d.app).join('\n').includes('到点自动重试时会一起开跑'), notes(d.app).join('\n'));

  failRequeue = true;
  fk(d.app, 'op:requeue').click();
  await settle();
  assert.ok(notes(d.app).join('\n').includes('操作失败：写入失败'));
  fk(d.app, 'op:hold').click();
  await settle();
  assert.ok(notes(d.app).join('\n').includes('操作失败：写入失败'), '出错提示不应被暂停清掉');
});

// ── M1：换账号先 stage.reset() 再喂新账号的真实模型；舞台事件排除未来时间 ──
function stageRecorder() {
  const log = [];
  const createStage = () => ({
    update: (m) => log.push(['update', JSON.parse(JSON.stringify(m))]),
    resize: () => log.push(['resize']),
    reset: () => log.push(['reset']),
    destroy: () => log.push(['destroy']),
    vortex: () => ({ x: 0, y: 0 }),
  });
  return { log, createStage };
}

const OTHER = '8';
const TASK8 = 'follows:77';
function twoAccounts() {
  const s = storeWith({ status: 'running', pause: null });
  const now = Date.now();
  s[`wb_queue_${OTHER}`] = { ...s[QK], items: [{ uid: '50', label: 'x', source: '@U 的关注', addedAt: now }], status: 'paused',
    pause: { code: 'user', at: now }, batch: { total: 1 } };
  s[`wb_tasks_${OTHER}`] = {
    tasks: [{ id: TASK8, kind: 'follows', title: '@U 的关注', targetUid: '77', targetName: 'U', postId: null,
      totalCount: 1, fetchedCount: 1, excludedWhitelist: 0, excludedBlocked: 0, createdAt: now - 1000, updatedAt: now }],
    owner: { 50: TASK8 },
  };
  s[`wb_task_${OTHER}_${TASK8}`] = { people: { 50: { label: 'x', status: 'queued', at: now - 100 }, 51: { label: 'y', status: 'done', at: now - 50 } } };
  return s;
}

test('看板 DOM 换账号：先 stage.reset()，之后第一次 update 就是新账号的任务，中间没有占位模型；顶栏按钮发新账号的 myUid', async () => {
  const st = stageRecorder();
  const d = loadDashboard(twoAccounts(), () => ({}), { createStage: st.createStage });
  await settle();
  const firstUpdates = st.log.filter((e) => e[0] === 'update');
  assert.ok(firstUpdates.length >= 1);
  assert.deepStrictEqual(firstUpdates[0][1].rows.map((r) => r.id), [TASK]);
  st.log.length = 0;

  const sel = d.app.querySelector('.acct-select');
  assert.ok(sel, '两个账号时应有账号下拉框');
  sel.value = OTHER;
  for (const fn of sel.listeners.change) fn({ type: 'change', target: sel });
  await settle();
  const iReset = st.log.findIndex((e) => e[0] === 'reset');
  const iUpdate = st.log.findIndex((e) => e[0] === 'update');
  assert.ok(iReset >= 0, `换账号应调 reset：${JSON.stringify(st.log.map((e) => e[0]))}`);
  assert.ok(iUpdate > iReset, `reset 应在下一次 update 之前：${JSON.stringify(st.log.map((e) => e[0]))}`);
  for (const [kind, m] of st.log) {
    if (kind !== 'update') continue;
    assert.deepStrictEqual(m.rows.map((r) => r.id), [TASK8], '换账号后每次 update 都应是新账号的真实任务');
  }
  // 顶栏按钮跟着选中的账号发
  assert.deepStrictEqual(visibleOps(d.app), ['op:resume']);
  fk(d.app, 'op:resume').click();
  await settle();
  assert.deepStrictEqual(d.sent, [{ type: 'wb-dash', op: 'resume', myUid: OTHER }]);
});

test('看板 DOM 舞台事件：未来时间的记录不交给 stage.update，过去的照常交', async () => {
  const st = stageRecorder();
  const s = storeWith({ status: 'running', pause: null });
  s[`wb_task_${ME}_${TASK}`].people[4] = { label: 'future', status: 'done', at: Date.now() + 3600000 };
  s[`wb_tasks_${ME}`].owner[4] = TASK;
  loadDashboard(s, () => ({}), { createStage: st.createStage });
  await settle();
  const ups = st.log.filter((e) => e[0] === 'update');
  assert.ok(ups.length >= 1);
  const uids = ups[ups.length - 1][1].events.map((e) => e.uid);
  assert.ok(uids.includes('2'), `过去的 done 应在：${uids}`);
  assert.ok(!uids.includes('4'), `未来时间的不应在：${uids}`);
});


// ── 2026-12-20：取消这个任务 ─────────────────────────
test('看板 DOM：任务还有人在队列里 → 有「取消这个任务」、没有「移除这个任务的记录」；点它先确认，再只发 taskId', async () => {
  const asked = [];
  const d = loadDashboard(storeWith({ status: 'running', failed: [{ uid: '1', label: 'a', source: 's', addedAt: 1, failedAt: 2 }] }),
    (msg) => (msg.op === 'cancelTask' ? { removed: 1, removedFailed: 1, status: 'idle' } : {}),
    { confirm: (t) => { asked.push(t); return true; } });
  await settle();
  const b = d.app.querySelector('[data-fk="op:cancelTask"]');
  assert.ok(b, '应有「取消这个任务」按钮');
  assert.strictEqual(b.textContent, '取消这个任务');
  assert.strictEqual(d.app.querySelector('[data-fk="op:remove"]'), null);
  b.click();
  await settle();
  assert.deepStrictEqual(d.sent, [{ type: 'wb-dash', op: 'cancelTask', myUid: ME, taskId: TASK }]);
  assert.strictEqual(asked.length, 1);
  assert.ok(asked[0].includes('还在排队的 1 人会从队列里拿掉'), asked[0]);
  assert.ok(asked[0].includes('失败的 1 人不再处理'), asked[0]);
  assert.ok(notes(d.app).join('\n').includes('已取消：从队列拿掉 1 人，失败的 1 人不再处理'));
});

test('看板 DOM：确认框点取消 → 什么都不发；后台回 error → 显示操作失败，不说已取消', async () => {
  const d = loadDashboard(storeWith({ status: 'running' }), () => ({}), { confirm: () => false });
  await settle();
  d.app.querySelector('[data-fk="op:cancelTask"]').click();
  await settle();
  assert.deepStrictEqual(d.sent, []);
  const e = loadDashboard(storeWith({ status: 'running' }), (msg) => (msg.op === 'cancelTask' ? { error: '任务不存在或已被移除' } : {}));
  await settle();
  e.app.querySelector('[data-fk="op:cancelTask"]').click();
  await settle();
  const text = notes(e.app).join('\n');
  assert.ok(text.includes('操作失败：任务不存在或已被移除'), text);
  assert.ok(!text.includes('已取消'), text);
});

test('看板 DOM：任务已经没有人在队列里 → 没有「取消这个任务」，有「移除这个任务的记录」；只有失败的人时不出现「继续这个任务」', async () => {
  const store = storeWith({ status: 'idle', items: [] });
  store[`wb_tasks_${ME}`].owner = {};
  delete store[`wb_task_${ME}_${TASK}`].people['4'];
  store[`wb_task_${ME}_${TASK}`].people['3'] = { label: 'c', status: 'done', at: 5 };
  const d = loadDashboard(store, () => ({}));
  await settle();
  assert.strictEqual(d.app.querySelector('[data-fk="op:cancelTask"]'), null);
  assert.ok(d.app.querySelector('[data-fk="op:remove"]'));
  assert.strictEqual(d.app.querySelector('[data-fk="op:resumeTask"]'), null, '任务里只剩失败的人：不再提供补拉');
});
