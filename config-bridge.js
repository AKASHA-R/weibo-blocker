'use strict';
// 运行在页面主世界（manifest.json 里 world:"MAIN"）。
// content script 本体（uid.js 等）跑在隔离世界，读不到页面自己声明的 window.$CONFIG
// （2026-07-20 真机实测确认：隔离世界里 typeof window.$CONFIG === 'undefined'，
//  同一页面主世界里是 object，$CONFIG.uid 是登录用户 UID）。
// 这里把同一个权威来源转写到 DOM 属性上，隔离世界通过共享的 DOM 读取，
// 而不是靠某个页面元素选择器去猜。
//
// 2026-07-20 首版修复（document_start 一次性读取）真机验证仍失败，原因待确认，
// 排查中的两个候选：① document_start 早于页面自身设置 $CONFIG 的内联脚本执行，
// 一次性读取读到的还是空的；② 若浏览器版本低于 Chrome 111，静态 manifest 里的
// "world":"MAIN" 声明可能被忽略，桥接脚本本身也退回隔离世界，等于没桥接。
// 本版加轮询兜底①，并且无论是否读到 $CONFIG 都先打一个"桥接脚本确实执行过"的
// 标记属性，用于跟②做区分（若这个标记都读不到，说明是②，不是①）。
(function () {
  try {
    document.documentElement.setAttribute('data-wb-bridge-ran', String(Date.now()));
  } catch (e) {}

  function tryBridge() {
    try {
      const cfg = window.$CONFIG;
      if (cfg && cfg.uid && /^\d{7,12}$/.test(String(cfg.uid))) {
        document.documentElement.setAttribute('data-wb-my-uid', String(cfg.uid));
        return true;
      }
    } catch (e) {}
    return false;
  }

  if (tryBridge()) return;

  // $CONFIG 可能在本脚本执行时还没被页面自己的脚本写入，轮询等待（最多约 10s）
  let tries = 0;
  const timer = setInterval(() => {
    tries += 1;
    if (tryBridge() || tries >= 50) clearInterval(timer);
  }, 200);
})();
