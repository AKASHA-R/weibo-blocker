'use strict';
// 薄引导器：所有逻辑在 WB.* 模块里（core/uid/whitelist/blocker/queuerunner/ui）。
(function () {
  // 是个人主页（/u/数字、/n/昵称、个性域名，见 uid.js parseProfilePath）就直接挂面板。
  // 旧版要等页面里出现 uid 才挂——/n/昵称 主页的 URL 和 DOM 里都没有 uid，于是面板永远不出现（A.6.1）。
  // 目标 uid 改为点击时经 profile/info 解析。
  function injectPanel() {
    if (!WB.isProfilePage()) return;
    if (document.getElementById('wb-blocker-panel')) return;
    WB.mountPanel();
  }

  // 站内跳转检测（2026-12-18 对抗审查 浏览器 I1）：content script 跑在隔离世界，在这里包装
  // history.pushState 只改到隔离世界那份 history 包装函数，拦不到微博页面主世界自己的路由跳转——
  // 于是从信息流点 @昵称 进 /n/xxx 时面板不出现、A→B 跳转后面板还显示 A。
  // 改为直接比对 location.pathname（隔离世界与主世界共享同一个 location）：DOM 变化时查一次，
  // 另加 1s 轮询兜底。
  let lastPath = location.pathname;
  function onRouteChange() {
    const p = document.getElementById('wb-blocker-panel');
    // 运行中不删：任务还在跑（含冷却等待），删了就没法中断、结果也没处显示。
    // 面板会继续显示原目标；任务结束后下一次路由变化或点击时（ui.js 比对 dataset.path）再重建。
    if (p && p.dataset.running === '1') return;
    if (p) p.remove();
    setTimeout(injectPanel, 800);
  }
  function checkRoute() {
    if (location.pathname === lastPath) return;
    lastPath = location.pathname;
    onRouteChange();
  }
  window.addEventListener('popstate', checkRoute);
  setInterval(checkRoute, 1000);

  injectPanel();

  // §5：监听 feed 渲染，动态补注"拉黑点赞者"按钮（SPA/加载更多兼容）
  let likerScheduled = false;
  const likerObs = new MutationObserver(() => {
    checkRoute();
    if (likerScheduled) return;
    likerScheduled = true;
    setTimeout(() => { likerScheduled = false; try { WB.mountLikerButtons(); } catch (e) { WB.warn && WB.warn('mountLikerButtons 执行失败', e); } }, 500);
  });
  likerObs.observe(document.body, { childList: true, subtree: true });
  WB.mountLikerButtons();

  // 后台拉黑队列：右下角常驻小条 + 本标签页尝试领执行权开跑。
  // 每 10 秒再试一次 = 接手机制：持有执行权的标签页关闭/租约过期后，别的微博标签页自动接着跑；
  // 本标签页已有执行器在跑、队列暂停/空闲、取不到我的 UID 时 maybeRunQueue 什么都不做（见 queuerunner.js）。
  try { WB.mountQueueBar(); } catch (e) { WB.warn && WB.warn('mountQueueBar 执行失败', e); }
  WB.maybeRunQueue();
  setInterval(() => WB.maybeRunQueue(), 10000);
})();
