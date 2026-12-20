'use strict';
// 拉黑任务看板页面（扩展自带页面 dashboard.html）。
// 设计见 docs/superpowers/specs/2026-12-19-task-dashboard-design.md（§10 / §10.1 优先），
// 计划见 docs/superpowers/plans/2026-12-19-task-dashboard.md「Task 4」。
// 改版（主视觉粒子黑洞、原地更新、补拉、抓取未完成条）见 docs/superpowers/specs/2026-12-19-dashboard-v2-and-resume-design.md §5.2 / §5.4 / §5.5。
//
// 看板只**读** chrome.storage.local（队列 wb_queue_*、任务索引 wb_tasks_*、任务人员 wb_task_*、续抓记录 wb_sweeps_*），
// 所有数字由 dashview.js 的纯函数算出，这里只渲染；画布由 dashstage.js 画（只画不算）。任何写操作
// （暂停/继续/失败重新入队/移除任务记录/继续这个任务/忽略未完成抓取）一律发 { type: 'wb-dash' } 消息交给后台，
// **绝不直接写任何 wb_* 键**。不做乐观更新：状态以存储变化回来的为准。整块重建区（右详情）的按钮点击后禁用到下次重绘；
// 原地更新区（含顶栏的常驻按钮）的按钮收到后台回复后显式恢复（见下半「渲染」的说明）。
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

  // 存储变化时要不要重读：当前账号的队列 / 索引 / 人员 / 续抓记录键，最近活跃账号键；
  // opts.anyAccount 时任何账号的队列 / 索引键都算（用于发现新账号；续抓记录键不算账号来源）
  function isWatchedKey(key, uid, opts) {
    const k = String(key);
    if (k === 'wb_last_uid') return true;
    const u = N(uid);
    if (u && (k === `wb_queue_${u}` || k === `wb_tasks_${u}` || k === `wb_sweeps_${u}` || k.startsWith(`wb_task_${u}_`))) return true;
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

  // 进度条宽度（百分比，两位小数）：蓝段 = 已拉 / 可拉，红段 = 失败 / 可拉；两段合计不超过 100。
  // 可拉（row.reachable）含已清空的人（spec 2026-12-19-dashboard-v2-and-resume-design.md §5.1），清空的部分两段都不画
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

  const RESUME_HINT = '需要至少开着一个微博页面，约 10 秒内开始';

  // 「继续这个任务」的后台回复 { added, dupes, status } → 提示文案（spec 2026-12-19-dashboard-v2-and-resume-design.md §5.4）。
  // opts.autoRetryPending：回复到达时顶栏那份 summarize 的 autoRetryPending。暂停且待自动重试时到点会自己开跑，
  // 不能说「点继续后开跑」；不是布尔值（看板说不清）时只说处于暂停，不声称要点继续（Task 13 修复轮 1）
  function resumeFlash(reply, opts) {
    const r = (reply && typeof reply === 'object') ? reply : {};
    const added = Number(r.added) || 0, dupes = Number(r.dupes) || 0, skipped = Number(r.skipped) || 0;
    // skipped：之前拉黑失败过 / 账号不存在的人，队列不再放回（queue.js 的"不再尝试"）
    const SKIP_WHY = '之前失败过或账号不存在，不再放回';
    if (added > 0) {
      const head = `已把 ${added} 人放回队列` + (skipped > 0 ? `（另有 ${skipped} 人${SKIP_WHY}）` : '');
      if (r.status !== 'paused') return `${head}；${RESUME_HINT}`;
      const pending = opts && typeof opts === 'object' ? opts.autoRetryPending : undefined;
      if (pending === true) return `${head}；队列暂停中，到点自动重试时会一起开跑（不想自动开跑请点「停止自动重试」）`;
      if (pending === false) return `${head}；队列处于暂停，点「继续」后开跑`;
      return `${head}；队列处于暂停`;
    }
    const why = [];
    if (dupes > 0) why.push(`${dupes} 人已在队列里`);
    if (skipped > 0) why.push(`${skipped} 人${SKIP_WHY}`);
    return why.length ? `没有可放回的人（${why.join('；')}）` : '没有可放回的人';
  }

  // 「取消这个任务」（2026-12-20）：这个任务名下（index.owner）还在队列 items 里的人数、还在队列失败名单里的人数。
  // 与 canRemoveTask 同一份数据：有任何一个 → 显示「取消这个任务」；都没有 → 显示「移除这个任务的记录」。
  function cancelCounts(index, taskId, queue) {
    const owner = (index && index.owner && typeof index.owner === 'object') ? index.owner : {};
    const uids = (arr) => new Set((Array.isArray(arr) ? arr : []).map((x) => N(x && x.uid)).filter(Boolean));
    const inQ = uids(queue && queue.items), inF = uids(queue && queue.failed);
    let pending = 0, failed = 0;
    for (const u of Object.keys(owner)) {
      if (owner[u] !== taskId) continue;
      if (inQ.has(N(u))) pending++; else if (inF.has(N(u))) failed++;
    }
    return { pending, failed };
  }
  function cancelButtonState(counts) {
    const c = counts || {};
    return { show: (Number(c.pending) || 0) + (Number(c.failed) || 0) > 0, label: '取消这个任务' };
  }
  function cancelConfirmText(title, counts) {
    const c = counts || {};
    const p = Number(c.pending) || 0, f = Number(c.failed) || 0;
    const parts = [];
    if (p > 0) parts.push(`还在排队的 ${p} 人会从队列里拿掉（之后可以点「继续这个任务」放回来）`);
    if (f > 0) parts.push(`失败的 ${f} 人不再处理`);
    return `取消「${title}」？\n${parts.join('；')}。\n已经拉黑的人不受影响。`;
  }
  function cancelFlash(reply) {
    const r = (reply && typeof reply === 'object') ? reply : {};
    const n = Number(r.removed) || 0, f = Number(r.removedFailed) || 0;
    const parts = [];
    if (n > 0) parts.push(`从队列拿掉 ${n} 人`);
    if (f > 0) parts.push(`失败的 ${f} 人不再处理`);
    return parts.length ? `已取消：${parts.join('，')}` : '这个任务已经没有人在队列里了';
  }

  // 详情头部「继续这个任务」按钮：可补拉（row.resumable > 0）才显示；这个任务的补拉还在途（已点、存储还没追上）时禁用，
  // 防止重建出来的新按钮还写着旧人数、被连点第二次
  function resumeButtonState(row, resumingTaskId) {
    const r = (row && typeof row === 'object') ? row : {};
    const n = Number(r.resumable) || 0;
    return {
      show: n > 0,
      disabled: resumingTaskId != null && r.id === resumingTaskId,
      label: `继续这个任务 · 补拉 ${r.resumable} 人`,
    };
  }

  // 进度环（SVG stroke-dasharray / dashoffset）：percent 夹到 0–100，不是数字（含 NaN）按 0
  function ringGeometry(percent, r) {
    const circumference = 2 * Math.PI * (Number(r) || 0);
    const p = (typeof percent === 'number' && !Number.isNaN(percent)) ? Math.min(100, Math.max(0, percent)) : 0;
    return { circumference, offset: circumference * (1 - p / 100) };
  }

  // 速度小曲线的 SVG points：横向铺满 w，纵轴上限 max(10, 最大值 × 1.15)（不顶到上边，少量时不夸张成满格）
  function sparkPoints(series, w, h) {
    const list = Array.isArray(series) ? series.map((v) => (Number.isFinite(Number(v)) ? Math.max(0, Number(v)) : 0)) : [];
    if (!list.length) return '';
    const top = Math.max(10, Math.max(...list) * 1.15);
    const step = list.length > 1 ? w / (list.length - 1) : 0;
    const r2 = (x) => Math.round(x * 100) / 100;
    return list.map((v, i) => `${r2(i * step)},${r2(h - v / top * h)}`).join(' ');
  }

  const api = { PAGE_SIZE, accountsFromKeys, isWatchedKey, formatPersonTime, formatDateTime, pageOf, progressWidths,
    canRemoveTask, resumeFlash, resumeButtonState, cancelCounts, cancelButtonState, cancelConfirmText, cancelFlash,
    ringGeometry, sparkPoints };
  if (isNode) { module.exports = api; return; }
  Object.assign(root, api);

  // ── DOM（浏览器）─────────────────────────────────────────
  if (typeof document === 'undefined') return;
  // dashview.js / dashstage.js 已挂在 window.WB 上（dashboard.html 依次加载 core.js、dashview.js、dashstage.js）
  const V = root;

  const TASK_PILL = { running: 'run', waiting: 'wait', paused: 'pause', failed: 'fail', unverified: 'pause', cleared: 'wait', done: 'done' };
  const PERSON_PILL = { done: 'done', already: 'done', skipped: 'wait', gone: 'wait', failed: 'fail', dup: 'wait', cleared: 'wait', unverified: 'pause' };
  const STATUS_PILL = { running: ['run', '运行中'], paused: ['pause', '已暂停'], idle: ['wait', '空闲'] };
  const FILTER_LABEL = [
    ['all', '全部'], ['pending', '待拉'], ['blocked', '已拉'], ['skipped', '跳过'], ['failed', '失败'],
    ['cleared', '已清空'], ['unverified', '待核对'], ['dup', '已在其他任务'],
  ];
  const RESUME_HINT_MS = 20000;
  const DEBOUNCE_MS = 200;
  const TICK_MS = 30000;
  const DEFER_RETRY_MS = 1000;   // 详情里有选中文字时，后台触发的重绘每隔这么久再试重建详情
  const DEFER_MAX_MS = 10000;    // 最多推迟这么久，之后照常重建（别让详情一直停在旧数据上）
  const RESUME_LOCK_MS = 10000;  // 「继续这个任务」在途标记的兜底时长（存储变化没等到也按时解除）
  const STAGE_EVENTS = 20, FEED_EVENTS = 8, RATE_MINUTES = 30;
  const RING_SIZE = 44, RING_R = 19.5;           // 任务列表小环：44px，线宽 5
  const SPARK_W = 220, SPARK_H = 36;             // 速度小曲线的 viewBox
  const TONES = new Set(['blue', 'amber', 'red']);
  // 分段条配色（顺序与文案由 dashview.segments 决定）
  const SEG_COLOR = { blocked: '#2F5BEA', pending: '#C9D4F8', failed: '#D64545', unverified: '#E8A93A',
    cleared: '#F1C46A', skipped: '#D8DBE2', dup: '#B9C0CC' };
  const FEED_CLASS = { done: 'ok', already: 'ok', failed: 'bad', skipped: 'skip', gone: 'skip' };
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const REDUCED = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  const ui = {
    accounts: [], uid: null, pickedUid: null,
    loading: true,   // 首次读存储完成前显示「读取中」，不闪空状态
    data: null, error: '',
    taskId: null, filter: 'all', page: 0,
    flash: '', flashUntil: 0, flashKind: '', scrollToTable: false,
    // 「继续这个任务」在途：{ uid, taskId, replyAt, logChangedAt }。在途期间这个任务的按钮重建出来也是禁用的
    resuming: null,
  };

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = String(text);
    return e;
  }
  function svgEl(tag, attrs) {
    const e = document.createElementNS(SVG_NS, tag);
    for (const k of Object.keys(attrs || {})) e.setAttribute(k, String(attrs[k]));
    return e;
  }
  function pill(cls, text) { return el('span', 'pill ' + cls, text); }
  const fmt = (n) => V.formatCount(n);

  // 按给定顺序摆放子节点：不在列表里的移除，已在正确位置的不动（不重启它们的 CSS 过渡 / 动画）
  function syncChildren(parent, nodes) {
    const keep = new Set(nodes);
    for (const c of [...parent.childNodes]) if (!keep.has(c)) c.remove();
    let ref = parent.firstChild;
    for (const n of nodes) {
      if (n === ref) ref = ref.nextSibling;
      else parent.insertBefore(n, ref);
    }
  }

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
    const startedAt = Date.now();
    const qk = `wb_queue_${uid}`, ik = `wb_tasks_${uid}`, sk = `wb_sweeps_${uid}`;
    const rec = await storageGet([qk, ik, sk]);
    const index = rec[ik] && typeof rec[ik] === 'object' ? rec[ik] : { tasks: [], owner: {} };
    const tasks = Array.isArray(index.tasks) ? index.tasks.filter((m) => m && m.id) : [];
    const pk = (id) => `wb_task_${uid}_${id}`;
    const prec = tasks.length ? await storageGet(tasks.map((m) => pk(m.id))) : {};
    // 只装索引里还在的任务：速度 / 流水因此不计已移除任务的记录（spec §5.2）
    const peopleByTask = {};
    for (const m of tasks) {
      const v = prec[pk(m.id)];
      peopleByTask[m.id] = (v && v.people && typeof v.people === 'object') ? v.people : {};
    }
    if (uid !== ui.uid) return;   // 读的过程中切了账号：丢弃
    ui.data = { uid, queue: rec[qk] || null, index: { ...index, tasks }, peopleByTask, sweeps: rec[sk] || null };
    // 补拉已回复、该任务的人员记录也已变过，且这次读取是在那之后发起的：数据已追上，按钮可以按新人数重新可点
    const r = ui.resuming;
    if (r && r.uid === uid && r.replyAt && r.logChangedAt && startedAt >= r.logChangedAt) ui.resuming = null;
  }

  // background：由存储变化 / 定时器触发（不是用户点的），用户正在详情里选字时可以推迟详情的重建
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

  // kind：提示的类别（只有补拉后「到点自动重试时会一起开跑」那句标 'autoRetry'，暂停成功时据此清掉它）
  function setFlash(text, ms, kind) {
    ui.flash = text;
    ui.flashKind = kind || '';
    ui.flashUntil = Date.now() + (ms || RESUME_HINT_MS);
    setTimeout(() => render({ background: true }), (ms || RESUME_HINT_MS) + 50);
  }

  // 发一条 wb-dash 并处理回复的提示（出错 / 落盘失败 / 继续后的提示）；不管按钮的禁用与恢复
  async function sendOp(op, extra) {
    const reply = await sendDash({ type: 'wb-dash', op, myUid: ui.uid, ...(extra || {}) });
    if (reply && reply.error) { setFlash(`操作失败：${reply.error}`, 15000); render(); return reply; }
    // 队列服务的「停下」类操作落盘失败时照样生效（内存里已停），但看板只读存储，会一直显示旧状态
    if (reply && reply.persistError) {
      setFlash(`操作已生效，但状态写入存储失败，看板显示可能不准（以微博页面右下角小条为准）：${reply.persistError}`, 15000);
      render();
      return reply;
    }
    if (op === 'resume') { setFlash(RESUME_HINT); render(); }
    // 暂停（含「停止自动重试」）成功：补拉时说的「到点自动重试时会一起开跑」不再成立，清掉；别的提示（如出错）不动
    if (op === 'pause' && ui.flashKind === 'autoRetry' && ui.flash) { ui.flash = ''; ui.flashKind = ''; render(); }
    return reply;
  }

  // 只用于整块重建区（右详情）的按钮：禁用到下次重绘（下次重绘换新节点）
  async function dashAct(btn, op, extra) {
    btn.disabled = true;
    return sendOp(op, extra);
  }

  // 顶栏的常驻按钮（暂停 / 继续 / 停止自动重试 / 失败的重新入队）：节点跨重绘不换，所以不能靠「换节点」解禁。
  // 点击后禁用、在途时再点不发；收到回复（成功、{error}、persistError）后在 finally 里显式恢复——
  // 处理回复时抛错也不能让「暂停」永远灰着。已从顶栏摘下的按钮（状态变了）点了什么都不发
  const topBusy = new Set();
  async function topAct(btn, op) {
    if (btn.disabled || topBusy.has(btn) || !topEl || btn.parentNode !== topEl) return;
    topBusy.add(btn);
    btn.disabled = true;
    try {
      await sendOp(op);
    } catch (e) {
      setFlash(`操作失败：${String((e && e.message) || e)}`, 15000);
      render();
    } finally {
      topBusy.delete(btn);
      btn.disabled = false;
    }
  }

  // 「继续这个任务」：在途期间（回复之前，以及回复之后存储还没追上时）这个任务重建出来的按钮保持禁用，
  // 免得旧人数的按钮被连点、第二次的「没有可放回的人」盖掉第一次的结果。
  // 解除：出错立即；没放回任何人立即；否则等该任务人员记录变化后的下一次读取（loadData），最长 RESUME_LOCK_MS
  // 此刻顶栏显示的那份 summarize（renderBody 记在 shownSum）是否「暂停且待自动重试」。
  // 顶栏没在显示这个账号、或显示的不是暂停（数据还没追上回复）→ null：说不清，交给 resumeFlash 用中性句
  function shownRetryPending(uid) {
    const s = shownSum;
    if (!s || s.uid !== uid || s.status !== 'paused') return null;
    return s.autoRetryPending === true;
  }

  async function resumeTask(btn, uid, taskId) {
    const token = { uid, taskId, replyAt: 0, logChangedAt: 0 };
    ui.resuming = token;
    setTimeout(() => { if (ui.resuming === token) { ui.resuming = null; render({ background: true }); } }, RESUME_LOCK_MS);
    const reply = await dashAct(btn, 'resumeTask', { taskId });
    const ok = !!(reply && !reply.error && !reply.persistError);
    if (ui.resuming === token) {   // 没被兜底超时、换账号或别的补拉顶掉
      if (ok && Number(reply.added) > 0) token.replyAt = Date.now();
      else ui.resuming = null;
    }
    if (ok && ui.uid === uid) {
      const pending = shownRetryPending(uid);
      setFlash(resumeFlash(reply, { autoRetryPending: pending }), 15000,
        pending === true && Number(reply.added) > 0 && reply.status === 'paused' ? 'autoRetry' : '');
    }
    render();
  }

  function pickTask(id) {
    if (ui.taskId === id) return;
    ui.taskId = id; ui.filter = 'all'; ui.page = 0;
    render();
  }

  // ── 渲染 ──
  // 页面分两种区（spec §5.2「渲染方式」，反目标 X4）：
  // - 原地更新区：主视觉（画布 + 叠加面板）、抓取未完成条、左任务列表、顶栏的四个按钮。节点复用，只改文本与属性，
  //   环 / 翻牌数字的 CSS 过渡因此能播；这里的按钮（「忽略」、顶栏按钮）收到后台回复后由代码显式恢复可点。
  // - 整块重建区：顶栏的文字部分（品牌、状态、运行文字、账号）与提示行、右详情。每次重绘换新节点；
  //   右详情「按钮点击后禁用到下次重绘」靠的就是换节点。

  // 顶栏节点、账号下拉框与顶栏按钮跨重绘保留：运行中约每秒重绘一次，若每次都换掉下拉框，
  // 用户刚展开就被关掉、焦点也丢（2026-12-19 对抗审查）；若每次都换掉按钮，按下落在旧节点、松开落在新节点的
  // 那次点击就丢了——偏偏「暂停」是这页唯一的安全按钮（2026-12-19 整分支终审）。账号列表不变时下拉框这个节点一直不动。
  let topEl = null, acctSel = null, acctKey = '';
  let topBtn = null;   // { pause, resume, hold, requeue }：只建一次，每个只挂一个点击监听

  // 有焦点的按钮因状态变化被摘下时，焦点移到同一位置上替换它的那个（暂停 ↔ 继续）
  const FOCUS_SLOT = { 'op:pause': 'op:resume', 'op:resume': 'op:pause' };

  function topButtons() {
    if (topBtn) return topBtn;
    const make = (cls, text, key, op) => {
      const b = el('button', cls, text);
      b.dataset.fk = key;
      b.addEventListener('click', () => topAct(b, op));
      return b;
    };
    topBtn = {
      pause: make('btn', '暂停', 'op:pause', 'pause'),
      resume: make('btn primary', '继续', 'op:resume', 'resume'),
      hold: make('btn', '停止自动重试', 'op:hold', 'pause'),   // 到点会自己开跑：给用户一个停住它的入口（发 pause）
      requeue: make('btn', '', 'op:requeue', 'requeueFailed'),
    };
    return topBtn;
  }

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
        ui.resuming = null;
        // 旧账号的数据立即作废：新账号读回来之前显示「读取中」，不在新账号名下显示旧数据和按钮
        ui.data = null;
        resetInPlace();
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
    const tb = topButtons();
    const sel = ui.accounts.length > 1 ? accountSelect() : null;
    if (!sel && acctSel && acctSel.parentNode) acctSel.remove();
    if (top.parentNode !== app) app.insertBefore(top, app.firstChild);

    // 文字部分每次新建（不是控件）；下拉框与按钮是常驻节点，按固定顺序摆，已在位的不动（syncChildren）
    const nodes = [el('span', 'brand', '拉黑任务看板')];
    if (sum) {
      const [cls, text] = STATUS_PILL[sum.status] || STATUS_PILL.idle;
      nodes.push(pill(cls, text));
      let line = `剩 ${fmt(sum.remaining)} · 今天已拉 ${fmt(sum.todayBlocked)}`;
      // etaText 形如「约 31 分钟」/「不到 1 分钟」，拼成「预计约 31 分钟」「预计不到 1 分钟」
      if (sum.status === 'running' && sum.etaText) line += ` · 预计${sum.etaText}`;
      nodes.push(el('span', 'runtext num', line));
    }
    nodes.push(el('span', 'spacer'));
    if (sel) nodes.push(sel);
    else if (ui.uid) nodes.push(el('span', 'acct', `账号 UID ${ui.uid}`));

    if (sum) {
      if (sum.status === 'running') nodes.push(tb.pause);
      else if (sum.status === 'paused') {
        nodes.push(tb.resume);
        if (sum.autoRetryPending) nodes.push(tb.hold);
      }
      if (sum.failedTotal > 0) {
        const t = `失败的重新入队（全部 ${fmt(sum.failedTotal)} 人）`;
        if (tb.requeue.textContent !== t) tb.requeue.textContent = t;
        nodes.push(tb.requeue);
      }
    }
    syncChildren(top, nodes);   // 不在列表里的按钮从顶栏摘下（不可聚焦、不可点）

    // 顶栏下的提示行（每次重建，放在主视觉之前）
    const notes = [];
    if (sum && sum.status === 'paused' && sum.pauseText) notes.push(['note pause', sum.pauseText]);
    if (sum && sum.untracked > 0) {
      notes.push(['note', `队列中有 ${fmt(sum.untracked)} 人不属于任何任务（看板上线前入队，或任务记录写入失败）`]);
    }
    if (ui.flash && Date.now() < ui.flashUntil) notes.push(['note info', ui.flash]);
    if (notes.length) {
      const box = el('div', 'notes');
      for (const [cls, text] of notes) box.appendChild(el('div', cls, text));
      app.insertBefore(box, F.stage);
    }
  }

  // ── 原地更新区的骨架（只建一次）──
  const F = {};                    // 常驻节点
  const listItems = new Map();     // 任务 id → 列表行
  const sweepItems = new Map();    // 目标 uid → 抓取未完成条
  const feedItems = new Map();     // `${uid}@${at}` → 流水行
  let feedFilled = false;          // 第一次填流水不播滑入（那是历史，不是新结果）
  let stage = null, stageShown = false, shownUid = null;
  let shownSum = null;   // 顶栏当前显示的 summarize 摘要 { uid, status, autoRetryPending }（补拉回复时据此选提示句）

  function ensureFrame(app) {
    if (!F.stage) buildFrame();
    for (const n of [F.stage, F.sweeps, F.split]) if (n.parentNode !== app) app.appendChild(n);
  }

  function buildFrame() {
    const st = el('div', 'stage');
    st.style.display = 'none';   // 有数据的首屏才显示（读取中 / 空状态 / 错误时都不显示）
    F.cv = el('canvas', 'stage-cv');

    F.odo = el('div', 'stage-odo');
    F.odo.setAttribute('role', 'img');
    F.odo.appendChild(el('div', 'odo-lab', '今天已拉黑'));
    F.odoDigits = el('div', 'odo num');
    F.odoDigits.setAttribute('aria-hidden', 'true');
    F.odo.appendChild(F.odoDigits);

    const col = el('div', 'hud-col');
    const remain = el('div', 'hud-box hud-remain');
    F.remainN = el('div', 'v num');
    F.eta = el('div', 'lab num');
    F.todayPct = el('div', 'lab num');
    F.remainSub = el('div', 'lab num');
    remain.append(F.remainN, F.eta, F.todayPct, F.remainSub);
    const rate = el('div', 'hud-box hud-rate');
    rate.appendChild(el('div', 'lab', `速度（最近 ${RATE_MINUTES} 分钟）`));
    const rv = el('div', 'v num');
    F.rateN = el('span');
    rv.append(F.rateN, el('span', 'unit', ' 人/分'));
    const spark = svgEl('svg', { class: 'spark', viewBox: `0 0 ${SPARK_W} ${SPARK_H}`, preserveAspectRatio: 'none', 'aria-hidden': 'true' });
    const defs = svgEl('defs');
    const lg = svgEl('linearGradient', { id: 'wb-spark-fill', x1: 0, y1: 0, x2: 0, y2: 1 });
    lg.append(svgEl('stop', { offset: 0, 'stop-color': '#2F5BEA', 'stop-opacity': 0.32 }),
      svgEl('stop', { offset: 1, 'stop-color': '#2F5BEA', 'stop-opacity': 0 }));
    defs.appendChild(lg);
    F.sparkArea = svgEl('polygon', { class: 'area', fill: 'url(#wb-spark-fill)' });
    F.sparkLine = svgEl('polyline', { class: 'line' });
    spark.append(defs, F.sparkArea, F.sparkLine);
    rate.append(rv, spark);
    col.append(remain, rate);

    // 流水面板：标题一行固定，下面是单独的列表容器（只有它裁切，滑入动画不会盖到标题）。
    // 标题只在这里建一次，updateFeed 只往 F.feed（列表容器）里填行
    const feed = el('div', 'hud-box hud-feed');
    feed.appendChild(el('div', 'lab hud-feed-t', '实时流水'));
    F.feed = el('div', 'hud-feed-list');
    feed.appendChild(F.feed);

    st.append(F.cv, F.odo, col, feed);
    F.stage = st;

    F.sweeps = el('div', 'sweeps');
    F.split = el('div', 'split');
    F.list = el('div', 'list');
    F.split.appendChild(F.list);
    F.detail = null;
  }

  // 换账号：画布清场（下一次 update 按第一次处理，不回放历史，反目标 X2），原地更新区的节点全部作废
  function resetInPlace() {
    if (stage) stage.reset();
    shownUid = null;
    listItems.clear(); sweepItems.clear(); feedItems.clear();
    feedFilled = false;
    if (!F.stage) return;
    F.list.textContent = ''; F.sweeps.textContent = ''; F.feed.textContent = '';
    F.odoDigits.textContent = ''; delete F.odoDigits.dataset.shape;   // 新账号的数字直接出现，不从旧值翻过去
  }

  function hideStage() { if (F.stage) F.stage.style.display = 'none'; stageShown = false; }

  // 显示主视觉；画布引擎在第一次显示时才建（建时量画布尺寸，隐藏时量到的是 0）
  function showStage() {
    if (typeof V.createStage !== 'function') { hideStage(); return false; }   // 没加载 dashstage.js（旧预览页）：不显示主视觉
    if (!stageShown) {
      F.stage.style.display = '';
      stageShown = true;
      if (stage) stage.resize();
    }
    if (!stage) stage = V.createStage(F.cv, { reducedMotion: REDUCED, onPick: pickTask });
    return true;
  }

  function placeOdo() {
    if (!stage) return;
    const v = stage.vortex();
    F.odo.style.left = `${v.x}px`;
    F.odo.style.top = `${v.y}px`;
  }

  // 翻牌数字：每位数字一条 0–9 的竖条，平移到目标位（CSS 过渡；减少动态效果时直接跳）。
  // 位数或千分位位置变了就整串重建（直接显示新值）
  function setOdo(box, value) {
    const s = fmt(value);
    const shape = s.replace(/\d/g, '0');
    if (box.dataset.shape !== shape) {
      box.textContent = '';
      for (const ch of s) {
        const digit = /\d/.test(ch);
        const sp = el('span', digit ? 'dg' : 'sep');
        if (digit) {
          const reel = el('i');
          for (let k = 0; k < 10; k++) reel.appendChild(el('b', null, k));
          sp.appendChild(reel);
        } else sp.textContent = ch;
        box.appendChild(sp);
      }
      box.dataset.shape = shape;
    }
    [...s].forEach((ch, k) => {
      const reel = box.children[k] && box.children[k].firstElementChild;
      if (reel) reel.style.transform = `translateY(-${Number(ch)}em)`;
    });
  }

  function updateHud(sum, d, now) {
    setOdo(F.odoDigits, sum.todayBlocked);
    const truth = `今天已拉黑 ${fmt(sum.todayBlocked)} 人`;   // 翻牌过程中的中间值不是真值：真值写在 aria-label / title
    F.odo.setAttribute('aria-label', truth);
    F.odo.title = truth;

    F.remainN.textContent = `剩 ${fmt(sum.remaining)} 人`;
    const eta = sum.status === 'running' && sum.etaText ? `预计${sum.etaText}` : '';
    F.eta.textContent = eta;
    F.eta.style.display = eta ? '' : 'none';
    const pct = typeof sum.todayPercent === 'number' ? `今天这批完成 ${sum.todayPercent}%` : '';
    F.todayPct.textContent = pct;
    F.todayPct.style.display = pct ? '' : 'none';
    F.remainSub.textContent = `失败 ${fmt(sum.failedTotal)} 人 · 今天跳过 ${fmt(sum.todaySkipped)} 人`;

    F.rateN.textContent = fmt(sum.rateNow);
    const pts = sparkPoints(V.rateSeries(d.peopleByTask, now, RATE_MINUTES), SPARK_W, SPARK_H);
    F.sparkLine.setAttribute('points', pts);
    F.sparkArea.setAttribute('points', pts ? `0,${SPARK_H} ${pts} ${SPARK_W},${SPARK_H}` : '');

    updateFeed(V.recentEvents(d.peopleByTask, FEED_EVENTS, now), now);
  }

  function updateFeed(events, now) {
    const nodes = events.map((e) => {
      const key = `${e.uid}@${e.at}`;
      let n = feedItems.get(key);
      if (!n) {
        n = el('div', 'fi');
        n.append(el('span', 'fs'), el('span', 'fn'), el('span', 'spacer'), el('span', 'ft num'));
        if (feedFilled) {
          n.classList.add('in');
          n.addEventListener('animationend', () => n.classList.remove('in'), { once: true });
        }
        feedItems.set(key, n);
      }
      const name = e.label || e.uid;
      n.children[0].className = 'fs ' + (FEED_CLASS[e.status] || 'skip');
      n.children[0].textContent = e.statusText;
      n.children[1].textContent = name;
      n.children[3].textContent = formatPersonTime(e.at, now);
      n.title = `${e.statusText} ${name}`;
      return n;
    });
    const live = new Set(nodes);
    for (const [k, n] of feedItems) if (!live.has(n)) feedItems.delete(k);
    syncChildren(F.feed, nodes);
    // 落在列表裁切线以下的行不播滑入：一次来了比可见行数还多的新结果时，它们会一起从上方 10px 滑入，
    // 第一条看不见的行会把头露进列表底边（任务 14 截图实测）——最后一行要么完整、要么完全不显示
    const clipH = F.feed.clientHeight;
    for (const n of nodes) {
      if (n.classList.contains('in') && n.offsetTop - F.feed.offsetTop >= clipH) n.classList.remove('in');
    }
    feedFilled = true;
  }

  function makeSweep(targetUid) {
    const node = el('div', 'sweep');
    node.dataset.uid = targetUid;
    const main = el('div', 'sw-main');
    const title = el('div', 'sw-t');
    const sub = el('div', 'sw-sub num');
    main.append(title, sub);
    const cells = el('div', 'cells');
    cells.setAttribute('role', 'img');
    const link = el('a', 'btn sw-go', '去 TA 主页续抓');
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    const btn = el('button', 'btn', '忽略');
    btn.dataset.fk = 'sweep:' + targetUid;
    // 原地更新区的按钮：点击后禁用，收到后台回复（成功或失败）后显式恢复；不做乐观更新，这条由存储变化去掉
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      const reply = await sendDash({ type: 'wb-dash', op: 'dismissSweep', myUid: ui.uid, targetUid });
      btn.disabled = false;
      if (reply && reply.error) { setFlash(`操作失败：${reply.error}`, 15000); render(); }
    });
    node.append(el('span', 'chip', '抓取未完成'), main, cells, link, btn);
    return { node, title, sub, cells, link };
  }

  function updateSweeps(rows) {
    const nodes = rows.map((r) => {
      let it = sweepItems.get(r.targetUid);
      if (!it) { it = makeSweep(r.targetUid); sweepItems.set(r.targetUid, it); }
      it.title.textContent = r.title;
      const parts = [];
      if (r.followsText) parts.push(r.followsText);
      if (r.postsTotal > 0) parts.push(`有赞帖子抓了 ${r.postsDone} / ${r.postsTotal} 条`);
      it.sub.textContent = parts.join('，');
      const total = Math.max(0, Number(r.total) || 0);
      while (it.cells.children.length < total) it.cells.appendChild(el('i'));
      while (it.cells.children.length > total) it.cells.lastChild.remove();
      [...it.cells.children].forEach((c, k) => { c.className = k < r.done ? 'on' : ''; });
      const cellText = `已完成 ${r.done} / ${total} 个来源`;
      it.cells.setAttribute('aria-label', cellText);
      it.cells.title = cellText;
      it.link.href = r.url;
      return it.node;
    });
    const live = new Set(nodes);
    for (const [k, it] of sweepItems) if (!live.has(it.node)) sweepItems.delete(k);
    syncChildren(F.sweeps, nodes);
    F.sweeps.style.display = nodes.length ? '' : 'none';
  }

  function makeItem(id) {
    const node = el('div', 'litem');
    node.tabIndex = 0;
    node.setAttribute('role', 'button');
    node.dataset.fk = 'task:' + id;
    node.dataset.id = id;
    const c = RING_SIZE / 2;
    const svg = svgEl('svg', { class: 'ring', width: RING_SIZE, height: RING_SIZE, viewBox: `0 0 ${RING_SIZE} ${RING_SIZE}`, 'aria-hidden': 'true' });
    const fg = svgEl('circle', { class: 'fg blue', cx: c, cy: c, r: RING_R,
      'stroke-dasharray': ringGeometry(0, RING_R).circumference, transform: `rotate(-90 ${c} ${c})` });
    const txt = svgEl('text', { class: 'rt', x: c, y: c, 'text-anchor': 'middle', 'dominant-baseline': 'central' });
    svg.append(svgEl('circle', { class: 'bg', cx: c, cy: c, r: RING_R }), fg, txt);
    const body = el('div', 'lb');
    const l1 = el('div', 'l1');
    const nm = el('span', 'nm');
    const p = pill('wait', '');
    l1.append(nm, el('span', 'spacer'), p);
    const meta = el('div', 'meta num');
    body.append(l1, meta);
    node.append(svg, body);
    node.addEventListener('click', () => pickTask(id));
    node.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pickTask(id); } });
    return { node, fg, txt, nm, pill: p, meta };
  }

  function updateList(sum) {
    const nodes = sum.tasks.map((row) => {
      let it = listItems.get(row.id);
      if (!it) { it = makeItem(row.id); listItems.set(row.id, it); }
      it.node.classList.toggle('on', row.id === ui.taskId);
      const tone = TONES.has(row.tone) ? row.tone : 'blue';
      const g = ringGeometry(row.percent, RING_R);
      it.fg.setAttribute('class', `fg ${tone}${row.percent > 0 ? '' : ' zero'}`);
      it.fg.style.strokeDashoffset = `${g.offset}px`;   // CSS 过渡
      it.txt.textContent = String(row.percent);
      it.nm.textContent = row.title;
      it.nm.title = row.title;
      it.pill.className = 'pill ' + (TASK_PILL[row.state] || 'wait');
      it.pill.textContent = row.stateText;
      it.meta.textContent = `${row.kindLabel ? row.kindLabel + ' · ' : ''}已拉 ${fmt(row.blocked)} / 可拉 ${fmt(row.reachable)}`;
      return it.node;
    });
    const live = new Set(nodes);
    for (const [k, it] of listItems) if (!live.has(it.node)) listItems.delete(k);
    syncChildren(F.list, nodes);
  }

  // ── 整块重建区：右详情 ──
  function buildDetail(sum, now) {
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
    // 补拉这个任务没拉成的人（已清空 + 待核对；失败的人不补拉）：名单由后台从任务记录取，看板只发 taskId（反目标 X1）
    const rb = resumeButtonState(row, ui.resuming && ui.resuming.uid === d.uid ? ui.resuming.taskId : null);
    if (rb.show) {
      const b = el('button', 'btn cta', rb.label);
      b.dataset.fk = 'op:resumeTask';
      b.disabled = rb.disabled;
      b.addEventListener('click', () => resumeTask(b, d.uid, row.id));
      dh.appendChild(b);
    }
    // 取消这个任务：把它还在队列里的人（排队中的 + 失败名单里的）拿掉。拿掉谁由后台从任务记录取，看板只发 taskId
    const cc = cancelCounts(d.index, row.id, d.queue);
    if (cancelButtonState(cc).show) {
      const b = el('button', 'btn', cancelButtonState(cc).label);
      b.dataset.fk = 'op:cancelTask';
      b.addEventListener('click', async () => {
        if (!confirm(cancelConfirmText(row.title, cc))) return;
        const reply = await dashAct(b, 'cancelTask', { taskId: row.id });
        if (reply && !reply.error && !reply.persistError) setFlash(cancelFlash(reply), 15000);
        render();
      });
      dh.appendChild(b);
    }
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

    // 分段条：任务全部人员的构成，按人数比例（非 0 段最少 2px）；百分比只在环上
    const segs = V.segments(row);
    if (segs.length) {
      const bar = el('div', 'seg');
      bar.setAttribute('role', 'img');
      bar.setAttribute('aria-label', segs.map((s) => `${s.label} ${fmt(s.count)}`).join('，'));
      const legend = el('div', 'legend num');
      for (const s of segs) {
        const color = SEG_COLOR[s.key] || '#D8DBE2';
        const i = el('i');
        i.style.flexGrow = String(s.count);
        i.style.background = color;
        i.title = `${s.label} ${fmt(s.count)}`;
        bar.appendChild(i);
        const lg = el('span', null, `${s.label} ${fmt(s.count)}`);
        lg.style.setProperty('--c', color);
        legend.appendChild(lg);
      }
      box.append(bar, legend);
    }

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
    return box;
  }

  // 用户正在详情里选中文字（例如复制名单里的 UID / 昵称）：重建详情会清掉选区
  function selectingIn(node) {
    const s = window.getSelection && window.getSelection();
    return !!(node && s && !s.isCollapsed && s.anchorNode && node.contains(s.anchorNode));
  }

  let deferTimer = null, deferSince = 0;
  // opts.background：存储变化 / 定时器触发的重绘。选区落在右详情里时只推迟详情的重建（最多 DEFER_MAX_MS），
  // 主视觉、抓取未完成条、任务列表照常更新；选区在别处、或用户点击触发的重绘不推迟
  function render(opts) {
    const app = document.getElementById('app');
    if (!app) return;
    ensureFrame(app);
    let keepDetail = false;
    if (opts && opts.background && selectingIn(F.detail)) {
      if (!deferSince) deferSince = Date.now();
      if (Date.now() - deferSince < DEFER_MAX_MS) {
        keepDetail = true;
        clearTimeout(deferTimer);
        deferTimer = setTimeout(() => render({ background: true }), DEFER_RETRY_MS);
      }
    }
    if (!keepDetail) { clearTimeout(deferTimer); deferTimer = null; deferSince = 0; }
    // 保住左列表与页面的滚动位置、键盘焦点（原地更新区的节点不换，焦点本来就在；整块重建区按 data-fk 找回）
    const listScroll = F.list.scrollTop;
    const winScroll = window.scrollY;
    const act = document.activeElement;
    const focusKey = (act && act !== document.body && app.contains(act) && act.dataset) ? act.dataset.fk : null;
    for (const c of [...app.childNodes]) if (c !== topEl && c !== F.stage && c !== F.sweeps && c !== F.split) c.remove();
    const now = Date.now();
    renderBody(app, now, keepDetail);
    // 焦点丢了就按 data-fk 在当前节点里找回：整块重建区换了节点；原地更新区的节点被 syncChildren 挪位时浏览器也会让它失焦
    // 顶栏的暂停 / 继续互相替换时，焦点落到替换它的那个（FOCUS_SLOT）
    if (focusKey && document.activeElement !== act) {
      const find = (k) => [...app.querySelectorAll('[data-fk]')].find((x) => x.dataset.fk === k);
      const n = find(focusKey) || (FOCUS_SLOT[focusKey] ? find(FOCUS_SLOT[focusKey]) : null);
      if (n && !n.disabled && n.focus) n.focus({ preventScroll: true });
    }
    F.list.scrollTop = listScroll;
    window.scrollTo(window.scrollX, winScroll);
    if (ui.scrollToTable) {   // 翻页后回到名单顶部，否则停在页尾看不到新一页的开头
      ui.scrollToTable = false;
      const t = app.querySelector('.detail .section-t');
      if (t && t.scrollIntoView) t.scrollIntoView({ block: 'start' });
    }
  }

  // 读取中 / 空状态 / 错误：只有顶栏 + 一句话；主视觉、抓取未完成条、主从都不显示，也不更新画布（反目标 X2）
  function screen(app, text) {
    renderTopbar(app, null);
    app.insertBefore(el('div', 'empty', text), F.stage);
    hideStage();
    F.sweeps.style.display = 'none';
    F.split.style.display = 'none';
  }

  function renderBody(app, now, keepDetail) {
    shownSum = null;   // 下面算出 sum 并交给顶栏时再记；读取中 / 空 / 出错时顶栏没有 summarize
    if (ui.error) { screen(app, ui.error); return; }
    // 首次读取未完成，或刚切了账号、新账号的数据还没读回来（ui.data 属于别的账号）
    if (ui.loading || (ui.uid && (!ui.data || ui.data.uid !== ui.uid))) { screen(app, '读取中…'); return; }
    if (!ui.uid || !ui.data) {
      screen(app, '还没有拉黑队列或任务记录。在微博个人主页或微博操作栏把名单加入队列后，这里会出现任务。');
      return;
    }
    const d = ui.data;
    let sum;
    try {
      sum = V.summarize({ queue: d.queue, index: d.index, peopleByTask: d.peopleByTask, now });
    } catch (e) {
      screen(app, `数据格式异常，无法显示：${String((e && e.message) || e)}`);
      return;
    }
    // 账号变了（下拉切换，或当前账号的数据从存储里消失后落到别的账号）：先清场，
    // 下面第一次 stage.update 带的就是这个账号的真实数据，历史不会被当成新结果
    if (shownUid !== d.uid) { resetInPlace(); shownUid = d.uid; }
    renderTopbar(app, sum);
    shownSum = { uid: d.uid, status: sum.status, autoRetryPending: sum.autoRetryPending };
    const sweeps = V.sweepRows(d.sweeps, now);
    if (!sum.tasks.length) {
      app.insertBefore(el('div', 'empty', '在微博个人主页或微博操作栏把名单加入队列后，这里会出现任务'), F.stage);
      hideStage();
      updateSweeps(sweeps);
      F.split.style.display = 'none';
      return;
    }
    if (!sum.tasks.some((t) => t.id === ui.taskId)) { ui.taskId = sum.tasks[0].id; ui.filter = 'all'; ui.page = 0; }

    if (showStage()) {
      updateHud(sum, d, now);
      stage.update({ status: sum.status, rows: sum.tasks, selectedId: ui.taskId, events: V.recentEvents(d.peopleByTask, STAGE_EVENTS, now) });
      placeOdo();
    }
    updateSweeps(sweeps);
    F.split.style.display = '';
    updateList(sum);
    if (keepDetail && F.detail) return;
    const box = buildDetail(sum, now);
    if (F.detail && F.detail.parentNode === F.split) F.split.replaceChild(box, F.detail);
    else F.split.appendChild(box);
    F.detail = box;
  }

  function start() {
    render();
    window.addEventListener('resize', () => { if (stage && stageShown) { stage.resize(); placeOdo(); } });
    if (!hasChrome()) { reload(false); return; }
    if (chrome.storage.onChanged && chrome.storage.onChanged.addListener) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area && area !== 'local') return;
        let hit = false, accounts = false;
        const r = ui.resuming;
        if (r && r.uid === ui.uid && Object.prototype.hasOwnProperty.call(changes || {}, `wb_task_${r.uid}_${r.taskId}`)) {
          r.logChangedAt = Date.now();
        }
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
