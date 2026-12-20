'use strict';
// 后台 service worker，两件事：
// 1. 替内容脚本代理请求 m.weibo.cn（docs/observations.md A.6.6）。
//    为什么要绕到后台：内容脚本跑在 weibo.com 页面上，直接 fetch m.weibo.cn 受页面 CORS 约束；
//    后台 service worker 持有 host_permissions，可跨域请求。
//    为什么要 m.weibo.cn：2026-12-18 实测 weibo.com 整站 418 限流期间 m.weibo.cn 照常 200，
//    且点赞列表每页 50 条（weibo.com 每页 20 条），同样 200 人的墙只需 4 次请求。
//    安全：只代理白名单内的只读 GET 路径，只接受本扩展自己发来的消息——不做通用代理。
// 2. 后台拉黑队列（queue.js 的 createQueueService）：队列状态与执行权归后台独占，
//    标签页经 {type:'wb-queue', op, myUid, ...} 消息入队/暂停/取人/上报/请后台计时睡眠。
//    设计见 docs/superpowers/specs/2026-12-18-background-block-queue-design.md。
// 3. 任务看板（docs/superpowers/specs/2026-12-19-task-dashboard-design.md）：
//    - 任务记录（tasklog.js）是队列的旁路：队列服务每次提交后经 onCommit 回调更新，写失败只告警。
//    - 看板页面（本扩展的 dashboard.html）走独立的 {type:'wb-dash'} 消息，只能暂停/继续/失败重新入队/
//      移除任务记录/补拉一个任务剩下的人/取消一个任务（把它还在队列里的人拿掉）；它没有标签页执行权，不能 claim/next/report/sleep/clear。
//      看板不能发入队名单（不能 enqueue）：只能发 resumeTask{taskId}，名单由后台从任务记录取。
//    - wb-queue 消息必须来自微博页面（sender.url），看板即使在标签页里打开也不能冒充执行标签页。
//    - 内容脚本发 {type:'wb-open-dashboard'} 请后台代开看板（内容脚本不能直接开扩展页面）。
// 4. 续抓记录（sweeplog.js，spec 2026-12-19-dashboard-v2-and-resume §5.5）：主页一键抓取每个来源是否抓完整，
//    记录归后台独占（wb_sweeps_${myUid}）。微博页面经 {type:'wb-sweep', op:'get'|'begin'|'mark'} 读写，
//    后台只转这三种 op 与所需字段；看板只读存储键，「忽略」发 wb-dash 的 dismissSweep。
// service worker 环境（无 module）用 importScripts 加载依赖，挂在 self.WB 上；Node 单测里改用 require。
if (typeof importScripts === 'function' && typeof module === 'undefined') importScripts('core.js', 'queue.js', 'tasklog.js', 'sweeplog.js');

(function () {
  const IS_NODE = typeof module !== 'undefined' && module.exports;
  const Q = IS_NODE ? require('./queue.js') : self.WB;
  const TL = IS_NODE ? require('./tasklog.js') : self.WB;
  const SL = IS_NODE ? require('./sweeplog.js') : self.WB;
  const N = (IS_NODE ? require('./core.js') : self.WB).normalizeUid;
  const M_ORIGIN = 'https://m.weibo.cn';
  // 查询串只允许常见安全字符；路径段必须紧接 '?'，杜绝 '/api/attitudes/show/../x'、'showx' 之类变体。
  const ALLOWED = [
    /^\/api\/attitudes\/show\?[A-Za-z0-9_=&%.-]*$/,
    /^\/statuses\/show\?[A-Za-z0-9_=&%.-]*$/,
  ];
  const HANDLED_TYPES = new Set(['wb-mget', 'wb-queue', 'wb-dash', 'wb-open-dashboard', 'wb-sweep']);
  // 看板发给队列服务时用的哨兵标签页 id：Chrome 的标签页 id 都是非负整数，-1 不会与真实标签页冲突。
  // 队列服务只在 claim/next/report/sleep 里按 tabId 授予执行权，而看板永远发不出这几种操作。
  const DASHBOARD_TAB_ID = -1;
  const DASH_QUEUE_OPS = new Set(['pause', 'resume', 'requeueFailed']);
  // wb-sweep 只放行的操作；sweeplog 的 dismiss 只能经看板的 dismissSweep 走到
  const SWEEP_OPS = new Set(['get', 'begin', 'mark']);
  // 最近一次活跃账号（wb_last_uid）的内存记录，按 deps 区分（生产里只有一份 deps）
  const lastUidByDeps = new WeakMap();

  function isAllowedPath(path) {
    return typeof path === 'string' && ALLOWED.some((re) => re.test(path));
  }

  const fromSelf = (sender, deps) => !!(deps.selfId && sender && sender.id === deps.selfId);

  // 发送者页面是否为微博（https 的 weibo.com 或 *.weibo.com）。只看 URL，不看扩展 id（调用处另查 fromSelf）。
  function isWeiboSender(sender) {
    if (!sender || typeof sender.url !== 'string' || !sender.url) return false;
    let u;
    try { u = new URL(sender.url); } catch (e) { return false; }
    if (u.protocol !== 'https:') return false;
    const h = u.hostname;
    return h === 'weibo.com' || h.endsWith('.weibo.com');
  }

  // 发送者是否为本扩展的看板页面：扩展 id 相符，且 url 就是 dashboard.html（允许带查询串/锚点）
  function isDashboardSender(sender, deps) {
    if (!fromSelf(sender, deps)) return false;
    const base = deps.dashboardUrl;
    const url = sender.url;
    if (typeof base !== 'string' || !base || typeof url !== 'string') return false;
    return url === base || url.startsWith(base + '?') || url.startsWith(base + '#');
  }

  // 记下最近活跃的账号供看板默认显示；同一 uid 不重复写，写失败只告警（下次再试）
  function rememberLastUid(myUid, deps) {
    const uid = N(myUid);
    if (!uid || !deps.store || typeof deps.store.set !== 'function') return;
    if (lastUidByDeps.get(deps) === uid) return;
    lastUidByDeps.set(deps, uid);
    const forget = (e) => {
      if (lastUidByDeps.get(deps) === uid) lastUidByDeps.delete(deps);
      console.warn('[WB] 记录最近活跃账号失败', e);
    };
    try {
      Promise.resolve(deps.store.set({ wb_last_uid: uid })).catch(forget);
    } catch (e) { forget(e); }
  }

  // 队列消息：只接受本扩展、来自微博页面所在标签页（执行权按标签页 id 归属）的消息。
  async function handleQueueMessage(msg, sender, deps) {
    if (!fromSelf(sender, deps)) return { error: 'sender not allowed' };
    if (!isWeiboSender(sender)) return { error: '队列消息必须来自微博页面' };
    const tabId = sender.tab && sender.tab.id;
    if (tabId == null) return { error: '队列消息必须来自微博标签页' };
    if (!deps.queue) return { error: '队列服务不可用' };
    // drop（按人从队列拿掉）只能经看板的 cancelTask 走到，名单由后台从任务记录取；页面不能直接指定拿掉谁
    if (msg.op === 'drop') return { error: '不允许的队列操作：drop' };
    rememberLastUid(msg.myUid, deps);
    try {
      return await deps.queue.handle(msg, tabId);
    } catch (e) {
      return { error: String((e && e.message) || e) };
    }
  }

  // 续抓记录消息：只接受本扩展、来自微博页面的消息（同 wb-queue，但不要求标签页 id——记录不涉及执行权）。
  // 只放行 get / begin / mark，且只转 sweeplog 需要的字段（不原样转发 msg）。任何失败都回 { error }：
  // 内容脚本等回复有超时，处理函数抛错会让消息端口悬空。
  async function handleSweepMessage(msg, sender, deps) {
    try {
      if (!fromSelf(sender, deps)) return { error: 'sender not allowed' };
      if (!isWeiboSender(sender)) return { error: '续抓记录消息必须来自微博页面' };
      const op = msg.op;
      if (typeof op !== 'string' || !SWEEP_OPS.has(op)) return { error: `不允许的续抓记录操作：${op}` };
      if (!deps.sweeplog || typeof deps.sweeplog.handle !== 'function') return { error: '续抓记录服务不可用' };
      const r = await deps.sweeplog.handle({ op, myUid: msg.myUid, record: msg.record, targetUid: msg.targetUid, updates: msg.updates });
      return (r && typeof r === 'object') ? r : { error: '续抓记录服务无回复' };
    } catch (e) {
      return { error: String((e && e.message) || e) };
    }
  }

  // 看板消息：只接受本扩展的 dashboard.html。只放行 pause / resume / requeueFailed（以哨兵 tabId 转给队列服务，
  // 只转 op 与 myUid，不夹带消息里的其他字段）、removeTask（任务记录）、resumeTask（补拉一个任务剩下的人）、
  // cancelTask（把一个任务还在队列里的人拿掉）与 dismissSweep（忽略一条未完成抓取的续抓记录）。
  // 看板不能发入队名单（enqueue 不在放行之列）：resumeTask 只给 taskId，名单由后台从任务记录取。
  async function handleDashMessage(msg, sender, deps) {
    if (!isDashboardSender(sender, deps)) return { error: '看板消息必须来自本扩展的看板页面' };
    const op = msg.op;
    if (op === 'removeTask') return removeTaskFromDash(msg, deps);
    if (op === 'resumeTask') return resumeTaskFromDash(msg, deps);
    if (op === 'cancelTask') return cancelTaskFromDash(msg, deps);
    if (op === 'dismissSweep') return dismissSweepFromDash(msg, deps);
    if (!DASH_QUEUE_OPS.has(op)) return { error: `看板不允许的操作：${op}` };
    if (!deps.queue) return { error: '队列服务不可用' };
    try {
      return await deps.queue.handle({ op, myUid: msg.myUid }, DASHBOARD_TAB_ID);
    } catch (e) {
      return { error: String((e && e.message) || e) };
    }
  }

  // 移除任务记录：先经队列服务 get 取当前完整状态（items 与 failed），再交给任务记录判断能否移除。
  // 失败一律回 { removed:false, reason }，看板直接显示 reason。
  async function removeTaskFromDash(msg, deps) {
    const taskId = msg.taskId;
    if (typeof taskId !== 'string' || !taskId) return { removed: false, reason: '任务 id 为空' };
    if (!deps.queue) return { removed: false, reason: '队列服务不可用' };
    if (!deps.tasklog) return { removed: false, reason: '任务记录服务不可用' };
    try {
      const g = await deps.queue.handle({ op: 'get', myUid: msg.myUid }, DASHBOARD_TAB_ID);
      if (!g || g.error || !g.state) return { removed: false, reason: `读取队列失败：${(g && g.error) || '无状态'}` };
      const r = await deps.tasklog.removeTask(msg.myUid, taskId, g.state);
      if (r && r.removed) return { removed: true };
      return { removed: false, reason: (r && r.reason) || '无法移除' };
    } catch (e) {
      return { removed: false, reason: `移除失败：${String((e && e.message) || e)}` };
    }
  }

  // 补拉这个任务剩下的人（spec 2026-12-19-dashboard-v2-and-resume §5.4）：只读 msg.taskId 与 msg.myUid，
  // 消息里夹带的 entries / uids / source / task 一律不读。先经队列 get 取当前状态（只读），由任务记录挑出
  // cleared / 记为 queued 但已不在队列里的人（失败的人不挑，2026-12-20），再以哨兵 tabId 入队（入队不解除暂停，记录由 onCommit 照常更新）。
  // 回复只带 { added, dupes, status }（有人因为"不再尝试"没放回时另带 skipped），不把整个队列状态回给看板；任何失败回 { error }。
  async function resumeTaskFromDash(msg, deps) {
    try {
      const taskId = msg.taskId;
      if (typeof taskId !== 'string' || !taskId) return { error: '任务 id 为空' };
      const myUid = N(msg.myUid);
      if (!myUid) return { error: 'myUid 为空' };
      if (!deps.queue) return { error: '队列服务不可用' };
      if (!deps.tasklog || typeof deps.tasklog.resumeCandidates !== 'function') return { error: '任务记录服务不可用' };
      const g = await deps.queue.handle({ op: 'get', myUid }, DASHBOARD_TAB_ID);
      if (!g || g.error || !g.state) return { error: `读取队列失败：${(g && g.error) || '无状态'}` };
      const c = await deps.tasklog.resumeCandidates(myUid, taskId, g.state);
      if (!c || c.error) return { error: (c && c.error) || '读取任务记录失败' };
      if (!Array.isArray(c.entries)) return { error: '读取任务记录失败：无名单' };
      if (!c.entries.length) return { added: 0, dupes: 0, status: g.state.status };
      const { source, task } = TL.resumeEnqueueArgs(c.meta);
      const r = await deps.queue.handle({ op: 'enqueue', myUid, entries: c.entries, source, ...(task ? { task } : {}) }, DASHBOARD_TAB_ID);
      if (!r || r.error) return { error: (r && r.error) || '入队失败' };
      // skipped（之前失败过 / 账号不存在，这次没放回的人）只在大于 0 时带上
      const reply = { added: r.added, dupes: r.dupes, status: (r.state || g.state).status };
      if (Number(r.skipped) > 0) reply.skipped = Number(r.skipped);
      return reply;
    } catch (e) {
      return { error: String((e && e.message) || e) };
    }
  }

  // 取消这个任务（2026-12-20 用户：「允许跳过某个任务或者直接取消某个任务，然后把剩下那些失败的就直接不处理了」）：
  // 把这个任务此刻负责的人（还在排队的 + 失败名单里的）从队列拿掉。只读 msg.taskId 与 msg.myUid——
  // 拿掉谁由后台从任务记录取（tasklog.ownedUids），消息里夹带的 uids 一律不读。不解除暂停、不撤销已拉黑的人。
  // 回复只带 { removed, removedFailed, status }；任何失败回 { error }。
  async function cancelTaskFromDash(msg, deps) {
    try {
      const taskId = msg.taskId;
      if (typeof taskId !== 'string' || !taskId) return { error: '任务 id 为空' };
      const myUid = N(msg.myUid);
      if (!myUid) return { error: 'myUid 为空' };
      if (!deps.queue) return { error: '队列服务不可用' };
      if (!deps.tasklog || typeof deps.tasklog.ownedUids !== 'function') return { error: '任务记录服务不可用' };
      const o = await deps.tasklog.ownedUids(myUid, taskId);
      if (!o || o.error) return { error: (o && o.error) || '读取任务记录失败' };
      if (!Array.isArray(o.uids)) return { error: '读取任务记录失败：无名单' };
      const r = await deps.queue.handle({ op: 'drop', myUid, uids: o.uids }, DASHBOARD_TAB_ID);
      if (!r || r.error) return { error: (r && r.error) || '取消失败' };
      return { removed: Number(r.removed) || 0, removedFailed: Number(r.removedFailed) || 0, status: r.state ? r.state.status : undefined };
    } catch (e) {
      return { error: String((e && e.message) || e) };
    }
  }

  // 看板「忽略」一条未完成抓取（spec §5.5）：两个 uid 都归一化，targetUid 必须是纯数字；
  // 交给 sweeplog 从 wb_sweeps_${myUid} 里删掉这一个目标。回 { ok: true } 或 { error }。
  async function dismissSweepFromDash(msg, deps) {
    try {
      const myUid = N(msg.myUid);
      const targetUid = N(msg.targetUid);
      if (!myUid) return { error: 'myUid 为空' };
      if (!targetUid) return { error: 'targetUid 为空' };
      if (!/^\d+$/.test(targetUid)) return { error: 'targetUid 无效' };
      if (!deps.sweeplog || typeof deps.sweeplog.dismiss !== 'function') return { error: '续抓记录服务不可用' };
      const r = await deps.sweeplog.dismiss(myUid, targetUid);
      if (r && r.ok) return { ok: true };
      return { error: (r && r.error) || '忽略失败' };
    } catch (e) {
      return { error: String((e && e.message) || e) };
    }
  }

  // 内容脚本请后台代开看板：只接受本扩展、来自微博页面的消息
  async function handleOpenDashboard(sender, deps) {
    if (!fromSelf(sender, deps) || !isWeiboSender(sender)) return { error: 'sender not allowed' };
    if (typeof deps.openDashboard !== 'function') return { error: '无法打开看板' };
    try {
      await deps.openDashboard();
      return { ok: true };
    } catch (e) {
      return { error: String((e && e.message) || e) };
    }
  }

  // 返回 undefined = 不是本模块的消息；否则返回 {status, text} 或 {error}（wb-mget），或队列回复（wb-queue），
  // 或看板回复（wb-dash / wb-open-dashboard），或续抓记录回复（wb-sweep）。
  async function handleMessage(msg, sender, deps) {
    if (msg && msg.type === 'wb-queue') return handleQueueMessage(msg, sender, deps);
    if (msg && msg.type === 'wb-sweep') return handleSweepMessage(msg, sender, deps);
    if (msg && msg.type === 'wb-dash') return handleDashMessage(msg, sender, deps);
    if (msg && msg.type === 'wb-open-dashboard') return handleOpenDashboard(sender, deps);
    if (!msg || msg.type !== 'wb-mget') return undefined;
    if (!fromSelf(sender, deps)) return { error: 'sender not allowed' };
    if (!isAllowedPath(msg.path)) return { error: 'path not allowed' };
    try {
      const res = await deps.fetch(M_ORIGIN + msg.path, {
        credentials: 'include',
        headers: { 'X-Requested-With': 'XMLHttpRequest', 'Accept': 'application/json, text/plain, */*' },
      });
      return { status: res.status, text: await res.text() };
    } catch (e) {
      return { error: String((e && e.message) || e) };
    }
  }

  if (typeof chrome !== 'undefined' && chrome && chrome.runtime && chrome.runtime.onMessage) {
    // 用 Promise 形式的 chrome.storage.local：写入失败（如配额）会 reject，队列服务据此不让内存状态前进
    // remove 供任务记录移除任务时删人员键（没有它只会留下孤立键并告警）
    const store = {
      get: (k) => chrome.storage.local.get(k),
      set: (o) => chrome.storage.local.set(o),
      remove: (k) => chrome.storage.local.remove(k),
    };
    // 后台计时：每次睡眠都挂着一个未回复的消息，service worker 不会因闲置被休眠
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const hasStorage = !!(chrome.storage && chrome.storage.local);
    // 任务记录：旁路于队列，只由队列服务的提交后回调驱动；回调里的任何异常都不影响队列
    const tasklog = (TL && typeof TL.createTaskLog === 'function' && hasStorage)
      ? TL.createTaskLog({ store, warn: (...a) => console.warn('[WB]', ...a) })
      : null;
    // 续抓记录：与队列、任务记录共用同一个 store
    const sweeplog = (SL && typeof SL.createSweepLog === 'function' && hasStorage)
      ? SL.createSweepLog({ store, now: () => Date.now(), warn: (...a) => console.warn('[WB]', ...a) })
      : null;
    const queue = (Q && typeof Q.createQueueService === 'function' && hasStorage)
      ? Q.createQueueService({
        store, now: () => Date.now(), sleep,
        onCommit: tasklog ? (evt) => tasklog.onQueueCommit(evt) : undefined,
      })
      : null;
    const dashboardUrl = (typeof chrome.runtime.getURL === 'function') ? chrome.runtime.getURL('dashboard.html') : null;
    // 打开扩展页面不需要 tabs 权限
    const openDashboard = (dashboardUrl && chrome.tabs && typeof chrome.tabs.create === 'function')
      ? () => chrome.tabs.create({ url: dashboardUrl })
      : null;
    const deps = {
      fetch: (...a) => fetch(...a), selfId: chrome.runtime.id, queue,
      tasklog, sweeplog, store, dashboardUrl, openDashboard,
    };

    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || !HANDLED_TYPES.has(msg.type)) return false;
      handleMessage(msg, sender, deps).then(sendResponse);
      return true; // 异步 sendResponse
    });
    // 持有执行权的标签页关闭 → 立即释放，别的微博标签页可接手（tabs.onRemoved 不需要 tabs 权限）
    if (queue && chrome.tabs && chrome.tabs.onRemoved) {
      chrome.tabs.onRemoved.addListener((tabId) => queue.tabRemoved(tabId));
    }
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { isAllowedPath, handleMessage, isWeiboSender, isDashboardSender, DASHBOARD_TAB_ID };
})();
