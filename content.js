'use strict';
// 薄引导器：所有逻辑在 WB.* 模块里（core/uid/whitelist/blocker/ui）。
(function () {
  function injectPanel() {
    if (!WB.isProfilePage()) return;
    if (document.getElementById('wb-blocker-panel')) return;
    // 等 UID 出现再挂（最多 5s）
    let timer;
    const obs = new MutationObserver(() => {
      if (WB.extractTargetUid()) {
        obs.disconnect(); clearTimeout(timer); WB.mountPanel();
      }
    });
    obs.observe(document.body, { childList: true, subtree: true });
    timer = setTimeout(() => { obs.disconnect(); if (WB.extractTargetUid()) WB.mountPanel(); }, 5000);
    if (WB.extractTargetUid()) { obs.disconnect(); clearTimeout(timer); WB.mountPanel(); }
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
