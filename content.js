'use strict';
// 薄引导器：所有逻辑在 WB.* 模块里（core/uid/whitelist/blocker/ui）。
(function () {
  // 是个人主页（/u/数字、/n/昵称、个性域名，见 uid.js parseProfilePath）就直接挂面板。
  // 旧版要等页面里出现 uid 才挂——/n/昵称 主页的 URL 和 DOM 里都没有 uid，于是面板永远不出现（A.6.1）。
  // 目标 uid 改为点击时经 profile/info 解析。
  function injectPanel() {
    if (!WB.isProfilePage()) return;
    if (document.getElementById('wb-blocker-panel')) return;
    WB.mountPanel();
  }

  function onRouteChange() {
    const p = document.getElementById('wb-blocker-panel');
    if (p) p.remove();
    setTimeout(injectPanel, 1000);
  }

  const _push = history.pushState.bind(history);
  const _replace = history.replaceState.bind(history);
  history.pushState = function (...a) { _push(...a); onRouteChange(); };
  history.replaceState = function (...a) { _replace(...a); onRouteChange(); };
  window.addEventListener('popstate', onRouteChange);

  injectPanel();

  // §5：监听 feed 渲染，动态补注"拉黑点赞者"按钮（SPA/加载更多兼容）
  let likerScheduled = false;
  const likerObs = new MutationObserver(() => {
    if (likerScheduled) return;
    likerScheduled = true;
    setTimeout(() => { likerScheduled = false; try { WB.mountLikerButtons(); } catch (e) { WB.warn && WB.warn('mountLikerButtons 执行失败', e); } }, 500);
  });
  likerObs.observe(document.body, { childList: true, subtree: true });
  WB.mountLikerButtons();
})();
