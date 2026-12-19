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
  focus() {}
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

// 加载看板：store 为 chrome.storage.local 的内容；reply(msg) 给出后台对 wb-dash 消息的回复
function loadDashboard(store, reply) {
  const { doc, app } = makeDocument();
  const sent = [];
  const win = {
    document: doc, console,
    // 定时器只记不跑：测试只看一次读取 / 一次点击后的同步重绘，不需要 debounce 与 30 秒刷新
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    matchMedia: () => ({ matches: false }), getSelection: () => null,
    scrollTo() {}, scrollX: 0, scrollY: 0, addEventListener() {},
    Date, Math, JSON, Promise, Object, Array, Set, Map, WeakMap, Number, String, Error, RegExp, Symbol, Intl,
  };
  win.window = win;
  win.chrome = {
    runtime: {
      id: 'ext', lastError: undefined,
      sendMessage: (msg, cb) => { sent.push(JSON.parse(JSON.stringify(msg))); Promise.resolve().then(() => cb(reply(msg))); },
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
      onChanged: { addListener() {} },
    },
  };
  const ctx = vm.createContext(win);
  for (const f of ['core.js', 'dashview.js', 'dashboard.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), ctx, { filename: f });
  }
  return { doc, app, sent };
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
      trial: { sent: 2, passed: true }, recent: [], recentReq: [], goneOk: false, autoRetries: 0, autoLog: [], lastError: null,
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
