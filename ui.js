'use strict';
(function (root) {
  const WB = root;

  function makeButtonStyle(bg) {
    return ['background:' + bg, 'color:#fff', 'border:none', 'border-radius:6px',
      'padding:9px 0', 'width:100%', 'cursor:pointer', 'font-size:13px', 'font-weight:600',
      'display:block', 'margin-bottom:8px'].join(';');
  }

  const SKIP_PATHS = /^\/(hot|search|discover|notifications|messages|setting)/;
  function isProfilePage() {
    const p = location.pathname;
    if (p === '/') return false;
    if (SKIP_PATHS.test(p)) return false;
    return true;
  }

  function mountPanel() {
    if (!isProfilePage()) return;
    if (document.getElementById('wb-blocker-panel')) return;

    const panel = document.createElement('div');
    panel.id = 'wb-blocker-panel';
    panel.style.cssText = ['position:fixed', 'top:80px', 'right:20px', 'z-index:99999', 'width:220px',
      'background:#fff', 'border:1px solid #ddd', 'border-radius:10px', 'box-shadow:0 4px 20px rgba(0,0,0,.15)',
      'font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif',
      'font-size:13px', 'color:#333', 'user-select:none'].join(';');

    const header = document.createElement('div');
    header.style.cssText = ['display:flex', 'justify-content:space-between', 'align-items:center',
      'padding:10px 12px', 'background:#f7f7f7', 'border-bottom:1px solid #eee', 'border-radius:10px 10px 0 0',
      'cursor:move', 'font-weight:600', 'font-size:14px'].join(';');
    header.innerHTML = '<span>🚫 批量屏蔽</span>';
    const closeBtn = document.createElement('button');
    closeBtn.textContent = '✕';
    closeBtn.style.cssText = 'border:none;background:none;cursor:pointer;font-size:15px;color:#888;padding:0;line-height:1;';
    closeBtn.addEventListener('click', () => panel.remove());
    header.appendChild(closeBtn);

    const bodyEl = document.createElement('div');
    bodyEl.style.cssText = 'padding:12px;';

    const btnFollow = document.createElement('button');
    btnFollow.textContent = '屏蔽 TA 的所有关注';
    btnFollow.style.cssText = makeButtonStyle('#ff8140');

    const btnStop = document.createElement('button');
    btnStop.textContent = '中断';
    btnStop.style.cssText = makeButtonStyle('#888');
    btnStop.style.display = 'none';

    const status = document.createElement('div');
    status.style.cssText = 'margin-top:10px;font-size:12px;color:#888;min-height:18px;word-break:break-all;';
    const progressWrap = document.createElement('div');
    progressWrap.style.cssText = 'margin-top:8px;height:4px;background:#eee;border-radius:2px;overflow:hidden;display:none;';
    const progressBar = document.createElement('div');
    progressBar.style.cssText = 'height:100%;width:0%;background:#e6162d;transition:width .2s;';
    progressWrap.appendChild(progressBar);

    bodyEl.append(btnFollow, btnStop, status, progressWrap);
    panel.append(header, bodyEl);

    let stopFlag = false;
    function setRunning(running) {
      btnFollow.disabled = running;
      btnFollow.style.opacity = running ? '0.5' : '1';
      btnFollow.style.cursor = running ? 'not-allowed' : 'pointer';
      btnStop.style.display = running ? 'block' : 'none';
    }
    btnStop.addEventListener('click', () => { stopFlag = true; status.textContent = '正在中断…'; });

    btnFollow.addEventListener('click', async () => {
      stopFlag = false;
      const targetUid = WB.extractTargetUid();
      const myUid = WB.extractMyUid();
      if (!targetUid) { status.textContent = '❌ 无法获取目标 UID，请刷新'; return; }
      if (!myUid) { status.textContent = '❌ 无法获取我的 UID，白名单不可用，已中止（防误伤）'; return; }

      setRunning(true);
      progressWrap.style.display = 'block';
      progressBar.style.width = '0%';
      try {
        status.textContent = '构建白名单（拉取我的关注）…';
        const whitelist = await WB.buildMyWhitelist({
          myUid, paginate: WB.paginate, spec: WB.API_SPEC.following,
          onProgress: (n) => { status.textContent = `白名单：已拉我的关注 ${n} 人`; },
        });

        status.textContent = '抓取 TA 的关注列表…';
        const { ids } = await WB.paginate(WB.API_SPEC.following, {
          arg: targetUid, shouldStop: () => stopFlag,
          onProgress: (n, t) => { status.textContent = `抓取 TA 的关注… ${n}/${t ?? '?'}`; },
        });

        const toBlock = ids.filter((id) => !whitelist.has(id));
        if (toBlock.length > WB.LIMITS.BLOCK_WARN_THRESHOLD) {
          if (!confirm(`将拉黑约 ${toBlock.length} 人（已排除你已关注的 ${ids.length - toBlock.length} 人）。数量较大，建议分批。继续？`)) {
            status.textContent = '已取消'; setRunning(false); return;
          }
        }

        status.textContent = `开始拉黑 ${toBlock.length} 人（已跳过白名单 ${ids.length - toBlock.length}）…`;
        const r = await WB.blockWithWhitelist(ids, whitelist, {
          shouldStop: () => stopFlag,
          onProgress: (done, tot, s, skip, f) => {
            progressBar.style.width = `${(done / tot) * 100}%`;
            status.textContent = `进行中 ${done}/${tot}｜成功 ${s} 跳过 ${skip} 失败 ${f}`;
          },
        });
        progressBar.style.width = '100%';
        status.textContent = `✅ 完成：成功 ${r.success}，跳过（已关注）${r.skipped}，失败 ${r.fail}` +
          (r.aborted ? '（已中断/风控退避）' : '');
      } catch (err) {
        status.textContent = `❌ ${err.message}`;
      } finally {
        setRunning(false);
      }
    });

    // 拖拽（照搬现逻辑）
    let dragging = false, sx, sy, sl, st;
    header.addEventListener('mousedown', (e) => {
      if (e.target === closeBtn) return;
      dragging = true; sx = e.clientX; sy = e.clientY;
      const rect = panel.getBoundingClientRect(); sl = rect.left; st = rect.top; e.preventDefault();
    });
    document.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      panel.style.left = `${sl + e.clientX - sx}px`; panel.style.top = `${st + e.clientY - sy}px`; panel.style.right = 'auto';
    });
    document.addEventListener('mouseup', () => { dragging = false; });

    document.body.appendChild(panel);
  }

  const api = { mountPanel, isProfilePage };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
