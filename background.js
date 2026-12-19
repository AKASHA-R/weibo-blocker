'use strict';
// 后台 service worker：替内容脚本代理请求 m.weibo.cn（docs/observations.md A.6.6）。
// 为什么要绕到后台：内容脚本跑在 weibo.com 页面上，直接 fetch m.weibo.cn 受页面 CORS 约束；
// 后台 service worker 持有 host_permissions，可跨域请求。
// 为什么要 m.weibo.cn：2026-12-18 实测 weibo.com 整站 418 限流期间 m.weibo.cn 照常 200，
// 且点赞列表每页 50 条（weibo.com 每页 20 条），同样 200 人的墙只需 4 次请求。
// 安全：只代理白名单内的只读 GET 路径，只接受本扩展自己发来的消息——不做通用代理。
(function () {
  const M_ORIGIN = 'https://m.weibo.cn';
  // 查询串只允许常见安全字符；路径段必须紧接 '?'，杜绝 '/api/attitudes/show/../x'、'showx' 之类变体。
  const ALLOWED = [
    /^\/api\/attitudes\/show\?[A-Za-z0-9_=&%.-]*$/,
    /^\/statuses\/show\?[A-Za-z0-9_=&%.-]*$/,
  ];

  function isAllowedPath(path) {
    return typeof path === 'string' && ALLOWED.some((re) => re.test(path));
  }

  // 返回 undefined = 不是本模块的消息；否则返回 {status, text} 或 {error}。
  async function handleMessage(msg, sender, deps) {
    if (!msg || msg.type !== 'wb-mget') return undefined;
    if (!deps.selfId || !sender || sender.id !== deps.selfId) return { error: 'sender not allowed' };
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
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || msg.type !== 'wb-mget') return false;
      handleMessage(msg, sender, { fetch: (...a) => fetch(...a), selfId: chrome.runtime.id }).then(sendResponse);
      return true; // 异步 sendResponse
    });
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { isAllowedPath, handleMessage };
})();
