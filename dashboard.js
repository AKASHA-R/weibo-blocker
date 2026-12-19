'use strict';
// 拉黑任务看板页面（扩展自带页面 dashboard.html）。
// 设计见 docs/superpowers/specs/2026-12-19-task-dashboard-design.md（§10 / §10.1 优先），
// 计划见 docs/superpowers/plans/2026-12-19-task-dashboard.md「Task 4」。
//
// 看板只**读** chrome.storage.local（队列 wb_queue_*、任务索引 wb_tasks_*、任务人员 wb_task_*），
// 所有数字由 dashview.js 的纯函数算出，这里只渲染。任何写操作（暂停/继续/失败重新入队/移除任务记录）
// 一律发 { type: 'wb-dash' } 消息交给后台队列服务，**绝不直接写 wb_queue_***（队列状态只归后台所有）。
// 按钮点击后禁用到下次重绘，不做乐观更新：状态以存储变化回来的为准。
//
// 上半是纯函数（Node 可测，test/ui.test.js 末尾）；下半是 DOM，只在浏览器里、且有 document 时启动。
// 人工目检：test/preview/dashboard-preview.html（桩 chrome.* + 示意数据，file:// 直接打开）。
(function (root) {
  const isNode = typeof module !== 'undefined' && module.exports;
  const core = isNode ? require('./core.js') : root;
  const N = core.normalizeUid;

  const PAGE_SIZE = 200;
  const ACCOUNT_KEY_RE = /^wb_(queue|tasks)_(.+)$/;   // 人员键是 wb_task_（无 s），不会匹配

  // ── 纯函数 ───────────────────────────────────────────────

  // 存储键 → 账号列表（出现过队列或任务索引的 myUid，按首次出现顺序）；默认最近活跃账号，不在其中取第一个
  function accountsFromKeys(keys, lastUid) {
    const uids = [];
    for (const k of keys || []) {
      const m = ACCOUNT_KEY_RE.exec(String(k));
      if (!m) continue;
      const u = N(m[2]);
      if (u && !uids.includes(u)) uids.push(u);
    }
    const last = N(lastUid);
    const current = uids.length ? (last && uids.includes(last) ? last : uids[0]) : null;
    return { uids, current };
  }

  // 存储变化时要不要重读：当前账号的队列 / 索引 / 人员键，最近活跃账号键；
  // opts.anyAccount 时任何账号的队列 / 索引键都算（用于发现新账号）
  function isWatchedKey(key, uid, opts) {
    const k = String(key);
    if (k === 'wb_last_uid') return true;
    const u = N(uid);
    if (u && (k === `wb_queue_${u}` || k === `wb_tasks_${u}` || k.startsWith(`wb_task_${u}_`))) return true;
    return !!(opts && opts.anyAccount && ACCOUNT_KEY_RE.test(k));
  }

  function _accountOfKey(key) {
    const m = ACCOUNT_KEY_RE.exec(String(key));
    return m ? N(m[2]) : null;
  }

  const pad2 = (n) => String(n).padStart(2, '0');

  // 人员时间：今天显示 HH:mm，否则 MM-DD HH:mm；没有时间为空
  function formatPersonTime(at, now) {
    const t = Number(at);
    if (!(t > 0)) return '';
    const d = new Date(t);
    const n = new Date(now == null ? Date.now() : now);
    const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    const sameDay = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
    return sameDay ? hm : `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`;
  }

  function formatDateTime(at) {
    const t = Number(at);
    if (!(t > 0)) return '';
    const d = new Date(t);
    return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  // 分页：每页 PAGE_SIZE，页码（从 0 起）夹到有效范围
  function pageOf(rows, page) {
    const list = Array.isArray(rows) ? rows : [];
    const pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
    const p = Math.min(pages - 1, Math.max(0, Math.trunc(Number(page) || 0)));
    return { page: p, pages, rows: list.slice(p * PAGE_SIZE, (p + 1) * PAGE_SIZE) };
  }

  // 进度条宽度（百分比，两位小数）：蓝段 = 已拉 / 可拉，红段 = 失败 / 可拉；两段合计不超过 100
  function progressWidths(row) {
    const r = Number(row && row.reachable) || 0;
    if (r <= 0) return { ok: 0, fail: 0 };
    const round = (x) => Math.round(x * 100) / 100;
    const ok = round(Math.min(100, Math.max(0, (Number(row.blocked) || 0) / r * 100)));
    const fail = round(Math.min(100 - ok, Math.max(0, (Number(row.failed) || 0) / r * 100)));
    return { ok, fail };
  }

  // 能否移除任务记录：与后台 tasklog.removeTask 同一判据——归本任务（index.owner）的人里，没有一个仍在队列 items
  // 或失败列表 failed 里。不看人员记录里的 failed：记录可能落后于队列（spec §9），记录还写着失败、队列里早已没有的人
  // 不挡移除，否则这个任务在看板上永远去不掉（spec §10.1：「仍在队列失败列表里」才挡）。
  function canRemoveTask(index, taskId, queue) {
    const owner = (index && index.owner && typeof index.owner === 'object') ? index.owner : {};
    const uids = (arr) => new Set((Array.isArray(arr) ? arr : []).map((x) => N(x && x.uid)).filter(Boolean));
    const inQ = uids(queue && queue.items), inF = uids(queue && queue.failed);
    return !Object.keys(owner).some((u) => owner[u] === taskId && (inQ.has(N(u)) || inF.has(N(u))));
  }

  const api = { PAGE_SIZE, accountsFromKeys, isWatchedKey, formatPersonTime, formatDateTime, pageOf, progressWidths,
    canRemoveTask };
  if (isNode) { module.exports = api; return; }
  Object.assign(root, api);

  // ── DOM（浏览器）─────────────────────────────────────────
  if (typeof document === 'undefined') return;
  const V = root;   // dashview.js 已挂在 window.WB 上（dashboard.html 先加载 core.js、dashview.js）

  const TASK_PILL = { running: 'run', waiting: 'wait', paused: 'pause', failed: 'fail', unverified: 'pause', cleared: 'wait', done: 'done' };
  const PERSON_PILL = { done: 'done', already: 'done', skipped: 'wait', gone: 'wait', failed: 'fail', dup: 'wait', cleared: 'wait', unverified: 'pause' };
  const STATUS_PILL = { running: ['run', '运行中'], paused: ['pause', '已暂停'], idle: ['wait', '空闲'] };
  const FILTER_LABEL = [
    ['all', '全部'], ['pending', '待拉'], ['blocked', '已拉'], ['skipped', '跳过'], ['failed', '失败'],
    ['cleared', '已清空'], ['unverified', '待核对'], ['dup', '已在其他任务'],
  ];
  const RESUME_HINT = '需要至少开着一个微博页面，约 10 秒内开始';
  const RESUME_HINT_MS = 20000;
  const DEBOUNCE_MS = 200;
  const TICK_MS = 30000;
  const DEFER_RETRY_MS = 1000;   // 名单里有选中文字时，后台触发的重绘每隔这么久再试
  const DEFER_MAX_MS = 10000;    // 最多推迟这么久，之后照常重绘（别让看板一直停在旧数据上）

  const ui = {
    accounts: [], uid: null, pickedUid: null,
    loading: true,   // 首次读存储完成前显示「读取中」，不闪空状态
    data: null, error: '',
    taskId: null, filter: 'all', page: 0,
    flash: '', flashUntil: 0, scrollToTable: false,
  };

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = String(text);
    return e;
  }
  function pill(cls, text) { return el('span', 'pill ' + cls, text); }
  const fmt = (n) => V.formatCount(n);

  function hasChrome() {
    return typeof chrome !== 'undefined' && chrome && chrome.storage && chrome.storage.local;
  }

  // chrome.storage.local.get 包成 Promise；lastError 当失败
  function storageGet(keys) {
    return new Promise((resolve, reject) => {
      try {
        chrome.storage.local.get(keys, (rec) => {
          const le = chrome.runtime && chrome.runtime.lastError;
          if (le) reject(new Error(le.message || String(le)));
          else resolve(rec || {});
        });
      } catch (e) { reject(e); }
    });
  }

  function sendDash(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (reply) => {
          const le = chrome.runtime.lastError;
          if (le) resolve({ error: le.message || String(le) });
          else resolve(reply || { error: '后台无回复' });
        });
      } catch (e) { resolve({ error: String((e && e.message) || e) }); }
    });
  }

  async function loadAccounts() {
    const all = await storageGet(null);
    const r = accountsFromKeys(Object.keys(all), all.wb_last_uid);
    ui.accounts = r.uids;
    // 已在看的账号（含用户在下拉里选的）只要还在就保持，不因别的标签页活跃而跳走；首次打开取最近活跃账号
    const keep = ui.pickedUid || ui.uid;
    ui.uid = keep && r.uids.includes(keep) ? keep : r.current;
  }

  async function loadData() {
    const uid = ui.uid;
    if (!uid) { ui.data = null; return; }
    const qk = `wb_queue_${uid}`, ik = `wb_tasks_${uid}`;
    const rec = await storageGet([qk, ik]);
    const index = rec[ik] && typeof rec[ik] === 'object' ? rec[ik] : { tasks: [], owner: {} };
    const tasks = Array.isArray(index.tasks) ? index.tasks.filter((m) => m && m.id) : [];
    const pk = (id) => `wb_task_${uid}_${id}`;
    const prec = tasks.length ? await storageGet(tasks.map((m) => pk(m.id))) : {};
    const peopleByTask = {};
    for (const m of tasks) {
      const v = prec[pk(m.id)];
      peopleByTask[m.id] = (v && v.people && typeof v.people === 'object') ? v.people : {};
    }
    if (uid !== ui.uid) return;   // 读的过程中切了账号：丢弃
    ui.data = { uid, queue: rec[qk] || null, index: { ...index, tasks }, peopleByTask };
  }

  // background：由存储变化 / 定时器触发（不是用户点的），用户正在名单里选字时可以推迟重绘
  async function reload(withAccounts, background) {
    if (!hasChrome()) { ui.loading = false; ui.error = '看板只能在扩展里打开（读不到 chrome.storage）'; render(); return; }
    try {
      if (withAccounts || !ui.uid) await loadAccounts();
      await loadData();
      ui.error = '';
    } catch (e) {
      ui.error = `读取存储失败：${String((e && e.message) || e)}`;
    }
    ui.loading = false;
    render({ background });
  }

  let debounceTimer = null;
  let debounceAccounts = false;
  function scheduleReload(withAccounts) {
    debounceAccounts = debounceAccounts || withAccounts;
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      const wa = debounceAccounts;
      debounceAccounts = false;
      reload(wa, true);
    }, DEBOUNCE_MS);
  }

  function setFlash(text, ms) {
    ui.flash = text;
    ui.flashUntil = Date.now() + (ms || RESUME_HINT_MS);
    setTimeout(() => render({ background: true }), (ms || RESUME_HINT_MS) + 50);
  }

  async function dashAct(btn, op, extra) {
    btn.disabled = true;   // 到下次重绘前保持禁用
    const reply = await sendDash({ type: 'wb-dash', op, myUid: ui.uid, ...(extra || {}) });
    if (reply && reply.error) { setFlash(`操作失败：${reply.error}`, 15000); render(); return reply; }
    // 队列服务的「停下」类操作落盘失败时照样生效（内存里已停），但看板只读存储，会一直显示旧状态
    if (reply && reply.persistError) {
      setFlash(`操作已生效，但状态写入存储失败，看板显示可能不准（以微博页面右下角小条为准）：${reply.persistError}`, 15000);
      render();
      return reply;
    }
    if (op === 'resume') { setFlash(RESUME_HINT); render(); }
    return reply;
  }

  // ── 渲染 ──

  // 顶栏节点与账号下拉框跨重绘保留：运行中约每秒重绘一次，若每次都换掉下拉框，
  // 用户刚展开就被关掉、焦点也丢（2026-12-19 对抗审查）。账号列表不变时下拉框这个节点一直不动。
  let topEl = null, acctSel = null, acctKey = '';

  function accountSelect() {
    const key = ui.accounts.join(',');
    if (!acctSel || acctKey !== key) {
      const sel = el('select', 'acct-select');
      sel.title = '切换账号';
      for (const u of ui.accounts) {
        const o = el('option', null, `账号 UID ${u}`);
        o.value = u;
        sel.appendChild(o);
      }
      sel.addEventListener('change', () => {
        ui.pickedUid = sel.value; ui.uid = sel.value;
        ui.taskId = null; ui.filter = 'all'; ui.page = 0; ui.flash = '';   // 上一个账号的提示不带过来
        // 旧账号的数据立即作废：新账号读回来之前显示「读取中」，不在新账号名下显示旧数据和按钮
        ui.data = null;
        render();
        reload(false);
      });
      if (acctSel && acctSel.parentNode) acctSel.remove();
      acctSel = sel; acctKey = key;
    }
    if (ui.uid && acctSel.value !== ui.uid) acctSel.value = ui.uid;
    return acctSel;
  }

  function renderTopbar(app, sum) {
    if (!topEl) topEl = el('div', 'topbar');
    const top = topEl;
    const sel = ui.accounts.length > 1 ? accountSelect() : null;
    for (const c of [...top.childNodes]) if (c !== sel) c.remove();
    if (!sel && acctSel && acctSel.parentNode) acctSel.remove();
    if (sel && sel.parentNode !== top) top.appendChild(sel);
    if (top.parentNode !== app) app.insertBefore(top, app.firstChild);
    const before = (n) => top.insertBefore(n, sel);   // sel 为 null 时等同 appendChild
    const after = (n) => top.appendChild(n);

    before(el('span', 'brand', '拉黑任务看板'));
    if (sum) {
      const [cls, text] = STATUS_PILL[sum.status] || STATUS_PILL.idle;
      before(pill(cls, text));
      let line = `剩 ${fmt(sum.remaining)} · 今天已拉 ${fmt(sum.todayBlocked)}`;
      // etaText 形如「约 31 分钟」/「不到 1 分钟」，拼成「预计约 31 分钟」「预计不到 1 分钟」
      if (sum.status === 'running' && sum.etaText) line += ` · 预计${sum.etaText}`;
      before(el('span', 'runtext num', line));
    }
    before(el('span', 'spacer'));
    if (!sel && ui.uid) before(el('span', 'acct', `账号 UID ${ui.uid}`));

    if (sum) {
      if (sum.status === 'running') {
        const b = el('button', 'btn', '暂停');
        b.dataset.fk = 'op:pause';
        b.addEventListener('click', () => dashAct(b, 'pause'));
        after(b);
      } else if (sum.status === 'paused') {
        const b = el('button', 'btn primary', '继续');
        b.dataset.fk = 'op:resume';
        b.addEventListener('click', () => dashAct(b, 'resume'));
        after(b);
        if (sum.autoRetryPending) {                        // 到点会自己开跑：给用户一个停住它的入口（发 pause）
          const h = el('button', 'btn', '停止自动重试');
          h.dataset.fk = 'op:hold';
          h.addEventListener('click', () => dashAct(h, 'pause'));
          after(h);
        }
      }
      if (sum.failedTotal > 0) {
        const b = el('button', 'btn', `失败的重新入队（全部 ${fmt(sum.failedTotal)} 人）`);
        b.dataset.fk = 'op:requeue';
        b.addEventListener('click', () => dashAct(b, 'requeueFailed'));
        after(b);
      }
    }

    // 顶栏下的提示行
    const notes = [];
    if (sum && sum.status === 'paused' && sum.pauseText) notes.push(['note pause', sum.pauseText]);
    if (sum && sum.untracked > 0) {
      notes.push(['note', `队列中有 ${fmt(sum.untracked)} 人不属于任何任务（看板上线前入队，或任务记录写入失败）`]);
    }
    if (ui.flash && Date.now() < ui.flashUntil) notes.push(['note info', ui.flash]);
    if (notes.length) {
      const box = el('div', 'notes');
      for (const [cls, text] of notes) box.appendChild(el('div', cls, text));
      app.appendChild(box);
    }
  }

  function renderTaskList(split, sum) {
    const list = el('div', 'list');
    for (const row of sum.tasks) {
      const item = el('div', 'litem' + (row.id === ui.taskId ? ' on' : ''));
      item.tabIndex = 0;
      item.setAttribute('role', 'button');
      item.dataset.fk = 'task:' + row.id;
      const l1 = el('div', 'l1');
      l1.append(el('span', 'nm', row.title), el('span', 'spacer'), pill(TASK_PILL[row.state] || 'wait', row.stateText));
      const meta = el('div', 'meta num', `${row.kindLabel ? row.kindLabel + ' · ' : ''}已拉 ${fmt(row.blocked)} / 可拉 ${fmt(row.reachable)}`);
      const bar = el('div', 'bar');
      const w = progressWidths(row);
      if (w.ok > 0) { const i = el('i', 'ok'); i.style.width = w.ok + '%'; bar.appendChild(i); }
      if (w.fail > 0) { const i = el('i', 'fl'); i.style.width = w.fail + '%'; bar.appendChild(i); }
      item.append(l1, meta, bar);
      const pick = () => { if (ui.taskId !== row.id) { ui.taskId = row.id; ui.filter = 'all'; ui.page = 0; render(); } };
      item.addEventListener('click', pick);
      item.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
      list.appendChild(item);
    }
    split.appendChild(list);
  }

  function renderDetail(split, sum, now) {
    const d = ui.data;
    const row = sum.tasks.find((t) => t.id === ui.taskId);
    const meta = d.index.tasks.find((m) => m.id === ui.taskId) || {};
    const people = d.peopleByTask[ui.taskId] || {};
    const queueUids = (d.queue && Array.isArray(d.queue.items)) ? d.queue.items.map((i) => i && i.uid) : [];

    const box = el('div', 'detail');
    const dh = el('div', 'dh');
    const left = el('div');
    left.appendChild(el('div', 't', row.title));
    const sub = [];
    if (row.kindLabel) sub.push(row.kindLabel);
    if (meta.createdAt) sub.push(`${formatDateTime(meta.createdAt)} 入队`);
    if (meta.kind === 'likers' && meta.postId) sub.push(`微博 ${meta.postId}`);
    if (meta.targetUid) sub.push(`UID ${meta.targetUid}`);
    left.appendChild(el('div', 'sub num', sub.join(' · ')));
    dh.append(left, el('span', 'spacer'));
    if (canRemoveTask(d.index, row.id, d.queue)) {
      const b = el('button', 'btn', '移除这个任务的记录');
      b.dataset.fk = 'op:remove';
      b.addEventListener('click', async () => {
        if (!confirm(`移除「${row.title}」的任务记录？人员名单会一并删除，不影响队列，也不会撤销已拉黑的人。`)) return;
        const reply = await dashAct(b, 'removeTask', { taskId: row.id });
        if (reply && !reply.error && reply.removed === false) { setFlash(reply.reason || '无法移除', 15000); render(); }
      });
      dh.appendChild(b);
    }
    box.appendChild(dh);

    if (row.wallText) box.appendChild(el('div', 'wall', row.wallText));

    const mini = el('div', 'mini num');
    const cell = (v, label, cls) => {
      const c = el('div');
      const b = el('b', cls, fmt(v));
      c.append(b, el('span', null, label));
      return c;
    };
    mini.append(cell(row.blocked, '已拉黑'), cell(row.pending, '待拉'), cell(row.skipped, '跳过（我关注的 / 账号不存在）'),
      cell(row.failed, '失败', row.failed ? 'red' : null));
    box.appendChild(mini);
    const extra = [];
    if (row.cleared) extra.push(`已清空 ${fmt(row.cleared)} 人（被清出队列、没拉）`);
    if (row.dup) extra.push(`已在其他任务 ${fmt(row.dup)} 人（由先入队的任务负责）`);
    if (row.unverified) extra.push(`待核对 ${fmt(row.unverified)} 人（记录为待拉，但已不在队列里）`);
    if (extra.length) box.appendChild(el('div', 'extra num', extra.join(' · ')));

    const counts = V.filterCounts(people, queueUids);
    if (ui.filter !== 'all' && !counts[ui.filter]) { ui.filter = 'all'; ui.page = 0; }
    const st = el('div', 'section-t');
    st.appendChild(el('span', null, '人员'));
    const tabs = el('span', 'tabs');
    for (const [f, label] of FILTER_LABEL) {
      if (f !== 'all' && !counts[f]) continue;
      const t = el('button', 'tab' + (ui.filter === f ? ' on' : ''), `${label} ${fmt(counts[f])}`);
      t.dataset.fk = 'tab:' + f;
      t.addEventListener('click', () => { ui.filter = f; ui.page = 0; render(); });
      tabs.appendChild(t);
    }
    st.appendChild(tabs);
    box.appendChild(st);

    const rows = V.personRows(people, queueUids, sum.activeHeadUid, ui.filter);
    const pg = pageOf(rows, ui.page);
    ui.page = pg.page;
    if (!rows.length) {
      box.appendChild(el('div', 'empty-small', '这个筛选下没有人'));
    } else {
      const table = el('table', 'num');
      const head = el('tr');
      for (const h of ['昵称', 'UID', '状态', '时间']) head.appendChild(el('th', null, h));
      const thead = el('thead'); thead.appendChild(head); table.appendChild(thead);
      const tbody = el('tbody');
      for (const p of pg.rows) {
        const tr = el('tr');
        const name = el('td');
        name.append(el('span', 'av'), el('span', p.label ? null : 'm', p.label || p.uid));
        const pc = p.status === 'queued' ? (p.statusText === '处理中' ? 'run' : 'wait') : (PERSON_PILL[p.status] || 'wait');
        const stc = el('td'); stc.appendChild(pill(pc, p.statusText));
        tr.append(name, el('td', 'm', p.uid), stc, el('td', 'm', formatPersonTime(p.at, now)));
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      box.appendChild(table);
      if (pg.pages > 1) {
        const nav = el('div', 'pager num');
        const prev = el('button', 'btn', '上一页');
        prev.disabled = pg.page === 0;
        prev.dataset.fk = 'pg:prev';
        prev.addEventListener('click', () => { ui.page = pg.page - 1; ui.scrollToTable = true; render(); });
        const next = el('button', 'btn', '下一页');
        next.disabled = pg.page >= pg.pages - 1;
        next.dataset.fk = 'pg:next';
        next.addEventListener('click', () => { ui.page = pg.page + 1; ui.scrollToTable = true; render(); });
        const from = pg.page * PAGE_SIZE + 1, to = pg.page * PAGE_SIZE + pg.rows.length;
        nav.append(prev, el('span', null, `第 ${pg.page + 1} / ${pg.pages} 页（${fmt(from)}–${fmt(to)}，共 ${fmt(rows.length)} 人）`), next);
        box.appendChild(nav);
      }
    }
    split.appendChild(box);
  }

  // 用户正在看板里选中文字（例如复制名单里的 UID / 昵称）：重建会清掉选区
  function selectingIn(app) {
    const s = window.getSelection && window.getSelection();
    return !!(s && !s.isCollapsed && s.anchorNode && app.contains(s.anchorNode));
  }

  let deferTimer = null, deferSince = 0;
  // opts.background：存储变化 / 定时器触发的重绘，用户正在选字时推迟（最多 DEFER_MAX_MS）；用户点击触发的照常重绘
  function render(opts) {
    const app = document.getElementById('app');
    if (!app) return;
    if (opts && opts.background && selectingIn(app)) {
      if (!deferSince) deferSince = Date.now();
      if (Date.now() - deferSince < DEFER_MAX_MS) {
        clearTimeout(deferTimer);
        deferTimer = setTimeout(() => render({ background: true }), DEFER_RETRY_MS);
        return;
      }
    }
    clearTimeout(deferTimer); deferTimer = null; deferSince = 0;
    // 重绘会重建页面（顶栏节点与账号下拉框除外），保住左列表与页面的滚动位置、键盘焦点
    const oldList = app.querySelector('.list');
    const listScroll = oldList ? oldList.scrollTop : 0;
    const winScroll = window.scrollY;
    const act = document.activeElement;
    const focusKey = (act && act !== document.body && app.contains(act) && act.dataset) ? act.dataset.fk : null;
    for (const c of [...app.childNodes]) if (c !== topEl) c.remove();
    const now = Date.now();
    renderBody(app, now);
    if (focusKey) {
      const n = [...app.querySelectorAll('[data-fk]')].find((x) => x.dataset.fk === focusKey);
      if (n && !n.disabled && n.focus) n.focus({ preventScroll: true });
    }
    const newList = app.querySelector('.list');
    if (newList) newList.scrollTop = listScroll;
    window.scrollTo(window.scrollX, winScroll);
    if (ui.scrollToTable) {   // 翻页后回到名单顶部，否则停在页尾看不到新一页的开头
      ui.scrollToTable = false;
      const t = app.querySelector('.detail .section-t');
      if (t && t.scrollIntoView) t.scrollIntoView({ block: 'start' });
    }
  }

  function renderBody(app, now) {
    if (ui.error) {
      renderTopbar(app, null);
      app.appendChild(el('div', 'empty', ui.error));
      return;
    }
    // 首次读取未完成，或刚切了账号、新账号的数据还没读回来（ui.data 属于别的账号）
    if (ui.loading || (ui.uid && (!ui.data || ui.data.uid !== ui.uid))) {
      renderTopbar(app, null);
      app.appendChild(el('div', 'empty', '读取中…'));
      return;
    }
    if (!ui.uid || !ui.data) {
      renderTopbar(app, null);
      app.appendChild(el('div', 'empty', '还没有拉黑队列或任务记录。在微博个人主页或微博操作栏把名单加入队列后，这里会出现任务。'));
      return;
    }
    let sum;
    try {
      sum = V.summarize({ queue: ui.data.queue, index: ui.data.index, peopleByTask: ui.data.peopleByTask, now });
    } catch (e) {
      renderTopbar(app, null);
      app.appendChild(el('div', 'empty', `数据格式异常，无法显示：${String((e && e.message) || e)}`));
      return;
    }
    renderTopbar(app, sum);
    if (!sum.tasks.length) {
      app.appendChild(el('div', 'empty', '在微博个人主页或微博操作栏把名单加入队列后，这里会出现任务'));
      return;
    }
    if (!sum.tasks.some((t) => t.id === ui.taskId)) { ui.taskId = sum.tasks[0].id; ui.filter = 'all'; ui.page = 0; }
    const split = el('div', 'split');
    renderTaskList(split, sum);
    renderDetail(split, sum, now);
    app.appendChild(split);
  }

  function start() {
    render();
    if (!hasChrome()) { reload(false); return; }
    if (chrome.storage.onChanged && chrome.storage.onChanged.addListener) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area && area !== 'local') return;
        let hit = false, accounts = false;
        for (const k of Object.keys(changes || {})) {
          const acct = _accountOfKey(k);
          const unknown = acct && !ui.accounts.includes(acct);
          if (isWatchedKey(k, ui.uid, { anyAccount: unknown })) {
            hit = true;
            if (unknown || k === 'wb_last_uid') accounts = true;
          }
        }
        if (hit) scheduleReload(accounts);
      });
    }
    setInterval(() => reload(false, true), TICK_MS);   // 「今天」与预计时间随时间变化；也兜住漏掉的变化事件
    reload(true);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
