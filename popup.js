// 弹窗：说明文字 + 「打开看板」。批量屏蔽功能都在微博页面注入的面板里（content.js）。
// 打开扩展自带页面用 chrome.tabs.create + runtime.getURL，不需要 tabs 权限。
document.getElementById('open-dashboard').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') });
  window.close();
});
