'use strict';
(function (root) {
  const WB = root;
  // Node 测试环境下 root 是一个孤立的空对象（不像浏览器里 WB 就是共享的 window.WB），
  // resolveLikerMax 等纯函数被直接单测调用时需要能拿到 core.js 的 LIMITS，因此显式 require。
  const core = (typeof module !== 'undefined' && module.exports) ? require('./core.js') : root;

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

    const btnRefreshWhitelist = document.createElement('button');
    btnRefreshWhitelist.textContent = '刷新白名单';
    btnRefreshWhitelist.style.cssText = makeButtonStyle('#999');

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

    bodyEl.append(btnFollow, btnRefreshWhitelist, btnStop, status, progressWrap);
    panel.append(header, bodyEl);

    let stopFlag = false;
    function setRunning(running) {
      btnFollow.disabled = running;
      btnFollow.style.opacity = running ? '0.5' : '1';
      btnFollow.style.cursor = running ? 'not-allowed' : 'pointer';
      btnStop.style.display = running ? 'block' : 'none';
    }
    btnStop.addEventListener('click', () => { stopFlag = true; status.textContent = '正在中断…'; });

    btnRefreshWhitelist.addEventListener('click', async () => {
      const myUid = WB.extractMyUid();
      if (!myUid) { status.textContent = '❌ 无法获取我的 UID，白名单不可用'; return; }
      btnRefreshWhitelist.disabled = true;
      try {
        status.textContent = '正在刷新白名单（拉我的关注）…';
        const whitelist = await WB.buildMyWhitelist({
          myUid, paginate: WB.paginate, spec: WB.API_SPEC.following, forceRefresh: true,
          onProgress: (n) => { status.textContent = `白名单：已拉我的关注 ${n} 人`; },
        });
        status.textContent = `✅ 白名单已刷新（${whitelist.size} 人）`;
      } catch (err) {
        status.textContent = `❌ ${err.message}`;
      } finally {
        btnRefreshWhitelist.disabled = false;
      }
    });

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
          shouldStop: () => stopFlag,
        });

        status.textContent = '抓取 TA 的关注列表…';
        const { ids, labels } = await WB.paginate(WB.API_SPEC.following, {
          arg: targetUid, shouldStop: () => stopFlag,
          onProgress: (n, t) => { status.textContent = `抓取 TA 的关注… ${n}/${t ?? '?'}`; },
        });

        const reviewList = buildReviewList(ids, whitelist, labels);
        if (reviewList.length === 0) {
          status.textContent = `没有需要拉黑的对象（TA 的关注 ${ids.length} 人均已在白名单）`;
          setRunning(false); return;
        }

        status.textContent = `已排除白名单 ${ids.length - reviewList.length} 人，等待人工审核 ${reviewList.length} 人…`;
        const { confirmed, ids: finalIds } = await showBlockReviewModal(reviewList);
        if (!confirmed) { status.textContent = '已取消'; setRunning(false); return; }

        status.textContent = `开始拉黑 ${finalIds.length} 人…`;
        const r = await WB.blockWithWhitelist(finalIds, whitelist, {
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

  // ── §5 点赞拉黑：mblogid→数字mid → 抓取(带上限/中断) → 人工审核确认 → 白名单拉黑 ──
  async function runLikerBlock(mblogid, ownerUid, sink, runOpts = {}) {
    let stopFlag = false;
    const stopHint = sink.attachStop ? sink.attachStop(() => { stopFlag = true; }) : null;
    try {
      const myUid = WB.extractMyUid();
      if (!myUid) { sink.set('❌ 无法获取我的 UID，白名单不可用，已中止'); return; }

      sink.set('解析微博 mid…');
      const numericMid = await WB.resolveNumericMid(ownerUid, mblogid);
      if (!numericMid) { sink.set('❌ 无法解析这条微博的 mid，已中止'); return; }

      sink.set('构建白名单（拉我的关注）…');
      const whitelist = await WB.buildMyWhitelist({
        myUid, paginate: WB.paginate, spec: WB.API_SPEC.following,
        onProgress: (n) => sink.set(`白名单：已拉我的关注 ${n} 人`),
        shouldStop: () => stopFlag,
      });

      sink.set('抓取点赞者名单…');
      const { ids, total, reachedWall, labels } = await WB.fetchPostLikers(numericMid, {
        max: runOpts.max,
        shouldStop: () => stopFlag,
        onProgress: (n, t) => sink.set(`抓取点赞者… ${n}/${t ?? '?'}`),
      });

      const reviewList = buildReviewList(ids, whitelist, labels);
      const wallNote = reachedWall ? `（受平台限制，仅抓到前 ${ids.length}，自报 ${total}）` : '';
      if (reviewList.length === 0) {
        sink.set(`共抓取到 ${ids.length} 名点赞者${wallNote}，均已在白名单，没有需要拉黑的对象`);
        return;
      }

      sink.set(`共抓取到 ${ids.length} 名点赞者${wallNote}，已排除白名单 ${ids.length - reviewList.length} 人，等待人工审核 ${reviewList.length} 人…`);
      const { confirmed, ids: finalIds } = await showBlockReviewModal(reviewList);
      if (!confirmed) { sink.set('已取消（仅抓取，未拉黑）'); return; }

      sink.set(`开始拉黑 ${finalIds.length} 人…`);
      const r = await WB.blockWithWhitelist(finalIds, whitelist, {
        shouldStop: () => stopFlag,
        onProgress: (done, tot, s, skip, f) => sink.set(`拉黑中 ${done}/${tot}｜成功 ${s} 跳过 ${skip} 失败 ${f}`),
      });
      sink.set(`✅ 完成：成功 ${r.success}，跳过（已关注）${r.skipped}，失败 ${r.fail}` + (r.aborted ? '（已中断/风控）' : ''));
    } catch (err) {
      sink.set(`❌ ${err.message}`);
    } finally {
      if (stopHint) stopHint();
    }
  }

  // 轻量浮动状态条（点赞按钮触发时显示在右下角），提供 set() 与中断
  function makeFloatingSink() {
    let box = document.getElementById('wb-liker-status');
    if (!box) {
      box = document.createElement('div');
      box.id = 'wb-liker-status';
      box.style.cssText = ['position:fixed', 'right:20px', 'bottom:20px', 'z-index:99999', 'max-width:280px',
        'background:#fff', 'border:1px solid #ddd', 'border-radius:8px', 'box-shadow:0 4px 16px rgba(0,0,0,.15)',
        'padding:10px 12px', 'font:13px/1.5 -apple-system,"PingFang SC",sans-serif', 'color:#333'].join(';');
      document.body.appendChild(box);
    }
    const msg = document.createElement('div');
    const stopBtn = document.createElement('button');
    stopBtn.textContent = '中断';
    stopBtn.style.cssText = 'margin-top:6px;border:none;background:#888;color:#fff;border-radius:5px;padding:4px 10px;cursor:pointer;font-size:12px;';
    box.innerHTML = ''; box.append(msg, stopBtn);
    return {
      set: (t) => { msg.textContent = t; },
      attachStop: (fn) => { stopBtn.onclick = fn; stopBtn.style.display = 'inline-block'; return () => { stopBtn.style.display = 'none'; }; },
    };
  }

  // 解析"最多抓取多少名点赞者"输入框的返回值：空/非数字/0/负数 一律回落到 defaultMax，
  // 只有合法正整数（parseInt 会自动截断小数部分，如 "20.5" → 20）才采用用户输入。
  // 注意：不能写成 `parseInt(raw, 10) || defaultMax`——负数在 JS 里是 truthy，
  // 那种写法对负数不会回落，而是把负数原样传下去（曾是本函数要修的 bug）。
  // 还要 clamp 到 LIKERS_HARD_MAX：本人自己发的帖子是否存在约200条平台墙未经验证
  // （见 docs/observations.md A.3），用户在 prompt() 里可输入任意大的数字，不能原样透传。
  function resolveLikerMax(raw, defaultMax) {
    const n = parseInt(raw, 10);
    const resolved = (Number.isFinite(n) && n > 0) ? n : defaultMax;
    return Math.min(resolved, core.LIMITS.LIKERS_HARD_MAX);
  }

  // 拉黑前人工审核：ids 是本次抓取到的候选全量，whitelist 在这里被排除掉
  // （"已在白名单里就不需要呈现给用户"）；labels 是可选的 uid→显示名 Map，
  // 来自 paginate() 的 spec.label（目前只有 following 列表有，postLikers 没有，
  // 见 core.js 里 API_SPEC.postLikers 的注释）。缺显示名时 label 留空字符串，
  // 由渲染层（showBlockReviewModal）回退展示 "UID: {uid}"。
  function buildReviewList(ids, whitelist, labels) {
    const lbl = labels || new Map();
    return ids
      .filter((id) => !whitelist.has(id))
      .map((id) => ({ uid: id, label: lbl.get(id) || '' }));
  }

  // 从审核名单里手动移除一个人（用户在弹窗里点"移除"），返回新数组，不修改入参。
  function removeFromReviewList(list, uid) {
    return list.filter((c) => c.uid !== uid);
  }

  const REVIEW_ROW_STYLE = ['display:flex', 'align-items:center', 'justify-content:space-between',
    'padding:6px 4px', 'border-bottom:1px solid #f0f0f0', 'font-size:13px'].join(';');

  // 拉黑前的人工审核弹窗：展示 candidates（调用方已排除白名单），用户可逐条"移除"，
  // 点"确认拉黑"时 resolve 用户最终保留的 uid 列表；点"取消"或✕一律 resolve confirmed:false，
  // 调用方必须整体中止，不能只拉黑一部分。
  function showBlockReviewModal(candidates) {
    return new Promise((resolve) => {
      let list = candidates.slice();
      let settled = false;
      function settle(result) {
        if (settled) return;
        settled = true;
        overlay.remove();
        resolve(result);
      }

      const overlay = document.createElement('div');
      overlay.id = 'wb-review-overlay';
      overlay.style.cssText = ['position:fixed', 'inset:0', 'z-index:100000', 'background:rgba(0,0,0,.4)',
        'display:flex', 'align-items:center', 'justify-content:center'].join(';');

      const modal = document.createElement('div');
      modal.style.cssText = ['width:360px', 'max-height:70vh', 'display:flex', 'flex-direction:column',
        'background:#fff', 'border-radius:10px', 'box-shadow:0 8px 30px rgba(0,0,0,.25)',
        'font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif',
        'font-size:13px', 'color:#333'].join(';');

      const header = document.createElement('div');
      header.style.cssText = ['display:flex', 'justify-content:space-between', 'align-items:center',
        'padding:12px 14px', 'border-bottom:1px solid #eee', 'font-weight:600', 'font-size:14px'].join(';');
      const title = document.createElement('span');
      const closeBtn = document.createElement('button');
      closeBtn.textContent = '✕';
      closeBtn.style.cssText = 'border:none;background:none;cursor:pointer;font-size:15px;color:#888;padding:0;line-height:1;';
      closeBtn.addEventListener('click', () => settle({ confirmed: false, ids: [] }));
      header.append(title, closeBtn);

      const warnEl = document.createElement('div');
      warnEl.style.cssText = 'padding:8px 14px;background:#fff7e6;color:#996a13;font-size:12px;display:none;';
      if (candidates.length > core.LIMITS.BLOCK_WARN_THRESHOLD) {
        warnEl.textContent = `数量较大（${candidates.length}），建议分批处理。`;
        warnEl.style.display = 'block';
      }

      const listEl = document.createElement('div');
      listEl.style.cssText = 'overflow-y:auto;flex:1;padding:4px 14px;';

      const footer = document.createElement('div');
      footer.style.cssText = ['display:flex', 'gap:8px', 'padding:12px 14px', 'border-top:1px solid #eee'].join(';');
      const cancelBtn = document.createElement('button');
      cancelBtn.textContent = '取消';
      cancelBtn.style.cssText = ['flex:1', 'background:#999', 'color:#fff', 'border:none', 'border-radius:6px',
        'padding:9px 0', 'cursor:pointer', 'font-size:13px', 'font-weight:600'].join(';');
      cancelBtn.addEventListener('click', () => settle({ confirmed: false, ids: [] }));
      const confirmBtn = document.createElement('button');
      confirmBtn.style.cssText = ['flex:1', 'background:#e6162d', 'color:#fff', 'border:none', 'border-radius:6px',
        'padding:9px 0', 'cursor:pointer', 'font-size:13px', 'font-weight:600'].join(';');
      confirmBtn.addEventListener('click', () => settle({ confirmed: true, ids: list.map((c) => c.uid) }));
      footer.append(cancelBtn, confirmBtn);

      function render() {
        title.textContent = `确认拉黑名单（${list.length} 人）`;
        listEl.innerHTML = '';
        if (list.length === 0) {
          const empty = document.createElement('div');
          empty.style.cssText = 'padding:16px 0;color:#999;text-align:center;';
          empty.textContent = '名单已清空，没有需要拉黑的对象';
          listEl.appendChild(empty);
        }
        list.forEach((c) => {
          const row = document.createElement('div');
          row.style.cssText = REVIEW_ROW_STYLE;
          const nameEl = document.createElement('span');
          nameEl.textContent = c.label || `UID: ${c.uid}`;
          nameEl.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;margin-right:8px;';
          const removeBtn = document.createElement('button');
          removeBtn.textContent = '移除';
          removeBtn.style.cssText = 'border:1px solid #ddd;background:#fff;color:#888;border-radius:4px;padding:2px 8px;cursor:pointer;font-size:12px;flex-shrink:0;';
          removeBtn.addEventListener('click', () => {
            list = removeFromReviewList(list, c.uid);
            render();
          });
          row.append(nameEl, removeBtn);
          listEl.appendChild(row);
        });
        confirmBtn.textContent = list.length > 0 ? `确认拉黑（${list.length}）` : '无可拉黑对象';
        confirmBtn.disabled = list.length === 0;
        confirmBtn.style.opacity = list.length === 0 ? '0.5' : '1';
        confirmBtn.style.cursor = list.length === 0 ? 'not-allowed' : 'pointer';
      }

      render();
      modal.append(header, warnEl, listEl, footer);
      overlay.appendChild(modal);
      document.body.appendChild(overlay);
    });
  }

  function addLikerButton(container, mblogid, ownerUid) {
    if (!container || container.dataset.wbLiker) return;
    container.dataset.wbLiker = '1';
    const btn = document.createElement('button');
    btn.textContent = '拉黑点赞者';
    btn.style.cssText = 'margin-left:8px;border:1px solid #e6162d;background:#fff;color:#e6162d;border-radius:4px;padding:2px 8px;cursor:pointer;font-size:12px;';
    btn.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      const raw = prompt('最多抓取多少名点赞者？', String(WB.LIMITS.LIKERS_DEFAULT_MAX));
      if (raw === null) return;
      const max = resolveLikerMax(raw, WB.LIMITS.LIKERS_DEFAULT_MAX);
      runLikerBlock(mblogid, ownerUid, makeFloatingSink(), { max });
    });
    container.appendChild(btn);
  }

  function mountLikerButtons() {
    // 帖子：选择器以 A.3 实测为准（当前前端用 <article> 作帖子根）
    document.querySelectorAll('article').forEach((post) => {
      // uid 与 mblogid 必须来自同一条永久链接（一次查询取成对值），
      // 不能分别用两次独立 DOM 查询——卡片内若有转发/引用博文或多个 /u/ 链接，
      // 两次查询可能取到不属于同一条博文的 uid，导致后续用错误的 uid 去查 mymblog。
      const permalink = WB.extractPostPermalink(post);
      if (!permalink) return;
      const bar = post.querySelector('.woo-box-flex, footer, [class*="toolbar"]') || post;
      addLikerButton(bar, permalink.mblogid, permalink.uid);
    });
  }

  const api = { mountPanel, isProfilePage, mountLikerButtons, runLikerBlock, resolveLikerMax,
    buildReviewList, removeFromReviewList, showBlockReviewModal };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
