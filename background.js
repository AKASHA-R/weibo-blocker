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
// service worker 环境（无 module）用 importScripts 加载依赖，挂在 self.WB 上；Node 单测里改用 require。
if (typeof importScripts === 'function' && typeof module === 'undefined') importScripts('core.js', 'queue.js');

(function () {
  const Q = (typeof module !== 'undefined' && module.exports) ? require('./queue.js') : self.WB;
  const M_ORIGIN = 'https://m.weibo.cn';
  // 查询串只允许常见安全字符；路径段必须紧接 '?'，杜绝 '/api/attitudes/show/../x'、'showx' 之类变体。
  const ALLOWED = [
    /^\/api\/attitudes\/show\?[A-Za-z0-9_=&%.-]*$/,
    /^\/statuses\/show\?[A-Za-z0-9_=&%.-]*$/,
  ];
  const HANDLED_TYPES = new Set(['wb-mget', 'wb-queue']);

  function isAllowedPath(path) {
    return typeof path === 'string' && ALLOWED.some((re) => re.test(path));
  }

  const fromSelf = (sender, deps) => !!(deps.selfId && sender && sender.id === deps.selfId);

  // 队列消息：只接受本扩展、来自某个标签页（执行权按标签页 id 归属）的消息。
  async function handleQueueMessage(msg, sender, deps) {
    if (!fromSelf(sender, deps)) return { error: 'sender not allowed' };
    const tabId = sender.tab && sender.tab.id;
    if (tabId == null) return { error: '队列消息必须来自微博标签页' };
    if (!deps.queue) return { error: '队列服务不可用' };
    try {
      return await deps.queue.handle(msg, tabId);
    } catch (e) {
      return { error: String((e && e.message) || e) };
    }
  }

  // 返回 undefined = 不是本模块的消息；否则返回 {status, text} 或 {error}（wb-mget），或队列回复（wb-queue）。
  async function handleMessage(msg, sender, deps) {
    if (msg && msg.type === 'wb-queue') return handleQueueMessage(msg, sender, deps);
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
    const store = {
      get: (k) => chrome.storage.local.get(k),
      set: (o) => chrome.storage.local.set(o),
    };
    // 后台计时：每次睡眠都挂着一个未回复的消息，service worker 不会因闲置被休眠
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const queue = (Q && typeof Q.createQueueService === 'function' && chrome.storage && chrome.storage.local)
      ? Q.createQueueService({ store, now: () => Date.now(), sleep })
      : null;
    const deps = { fetch: (...a) => fetch(...a), selfId: chrome.runtime.id, queue };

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

  if (typeof module !== 'undefined' && module.exports) module.exports = { isAllowedPath, handleMessage };
})();
