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

  // 个人主页判定交给 uid.js 的 parseProfilePath：/u/数字、/n/昵称、个性域名三种都算（A.6.1）。
  // 旧版"非黑名单路径即主页"的判法会在 /n/昵称 页挂面板却拿不到 uid，表现为"识别不出来"。
  // 只认 weibo.com 主站：parseProfilePath 的 RESERVED 来自主站路由表，对 s.weibo.com 等子域不适用，
  // 子域的 /user、/realtime 会被当成个性域名去解析 → 认错人（2026-12-18 对抗审查 浏览器 I4）。
  function isSupportedHost(hostname) {
    return hostname === 'weibo.com' || hostname === 'www.weibo.com';
  }
  function isProfilePage() {
    return isSupportedHost(location.hostname) && !!(WB.parseProfilePath && WB.parseProfilePath(location.pathname));
  }

  // ── 速度档位（拉黑并发度，见 core.SPEED_PRESETS；A.6.5 实测 POST 4 并发无 418）──
  const SPEED_KEY = 'wb_speed';
  const SPEED_LABELS = { safe: '稳妥', normal: '标准', fast: '极速' };
  function normalizeSpeed(raw) {
    return Object.prototype.hasOwnProperty.call(SPEED_LABELS, raw) ? raw : 'normal';
  }
  function loadSpeed() {
    return new Promise((resolve) => {
      try { chrome.storage.local.get(SPEED_KEY, (o) => resolve(normalizeSpeed(o && o[SPEED_KEY]))); }
      catch (e) { resolve('normal'); }
    });
  }
  function saveSpeed(speed) {
    try { chrome.storage.local.set({ [SPEED_KEY]: normalizeSpeed(speed) }); } catch (e) {}
  }

  // 拉黑结果 → 一句给用户看的总结（纯函数，便于单测）
  const ABORT_TEXT = {
    ratelimited: '（触发微博限流，多次冷却仍未恢复，已停止）',
    fails: '（连续失败，可能是登录/XSRF 失效或被风控，已主动停止；原因见浏览器控制台 [WB] 日志）',
    stopped: '（已中断）',
  };
  function describeBlockResult(r) {
    const head = r.aborted ? '⚠️ 未全部完成' : '✅ 完成';
    let s = `${head}：成功 ${r.success}`;
    if (r.already) s += `（其中原本已拉黑 ${r.already}）`;
    s += `，跳过（已关注）${r.skipped}，失败 ${r.fail}`;
    if (r.aborted) s += ABORT_TEXT[r.abortReason] || '（已停止）';
    const left = (r.remaining || []).length;
    if (left) s += `，剩余 ${left} 人未拉黑，可稍后重新运行（已拉黑的会自动跳过）`;
    return s;
  }

  // 白名单来源说明（whitelist.js 的 onSource 回调），拼进结果文案，让用户看得到这次有没有重抓
  function whitelistSourceNote(info) {
    if (!info) return '';
    if (info.source === 'cache') return '（白名单用缓存，0 次请求）';
    if (info.source === 'verified') return '（白名单缓存校验通过，1 次请求）';
    if (info.source === 'full') return '（白名单已全量更新，之后会复用）';
    return '';
  }

  function cooldownText(ms, nth) {
    return `触发微博限流（第 ${nth} 次），冷却 ${Math.round(ms / 1000)} 秒后自动继续，自动降速…`;
  }

  async function loadBlockedSafe(myUid) {
    try { return WB.getBlockedCache ? await WB.getBlockedCache(myUid) : new Set(); }
    catch (e) { WB.warn && WB.warn('读取已拉黑记录失败', e); return new Set(); }
  }
  async function saveBlockedSafe(myUid, ids) {
    try { if (WB.addToBlockedCache && ids && ids.length) await WB.addToBlockedCache(myUid, ids); }
    catch (e) { WB.warn && WB.warn('写入已拉黑记录失败', e); }
  }

  // 抓取结果的补充说明。每种 endReason 只说一种原因：被限流截断时不能再说"平台墙"，
  // 否则用户以为剩下的人本来就拿不到（2026-12-18 对抗审查 浏览器 M1）。
  function fetchNote(res) {
    const n = res.ids.length;
    switch (res.endReason) {
      case 'ratelimited': return `（抓取中途触发微博限流，只拿到 ${n} 人，可稍后重试补全）`;
      case 'max': return `（已达本次抓取上限 ${n}）`;
      case 'hardcap': return `（翻页达到硬性上限，只拿到 ${n} 人）`;
      case 'stopped': return `（已中断，只拿到 ${n} 人）`;
      default:
        return (res.reachedWall && res.total != null)
          ? `（平台只开放 ${n}/${res.total}：非本人列表约 200 人封顶，另有博主自保护隐藏的账号，官方页面同样看不到）`
          : '';
    }
  }

  function mountPanel() {
    if (!isProfilePage()) return;
    if (document.getElementById('wb-blocker-panel')) return;

    const panel = document.createElement('div');
    panel.id = 'wb-blocker-panel';
    // 记下挂载时的页面路径：站内跳转后点击，若路径已变则重建面板，避免"面板显示 A、实际处理 B"（浏览器 I1）
    panel.dataset.path = location.pathname;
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

    // 目标身份行：点击后经 profile/info 解析，显示 @昵称 让用户确认没认错人
    const targetLine = document.createElement('div');
    targetLine.style.cssText = 'font-size:12px;color:#666;margin-bottom:8px;word-break:break-all;';
    const pp = WB.parseProfilePath(location.pathname);
    targetLine.textContent = pp ? (pp.kind === 'uid' ? `目标 UID：${pp.value}` : `目标：@${pp.value}（点击后解析）`) : '';

    const speedRow = document.createElement('label');
    speedRow.style.cssText = 'display:flex;align-items:center;justify-content:space-between;font-size:12px;color:#666;margin-bottom:8px;';
    speedRow.textContent = '拉黑速度';
    const speedSel = document.createElement('select');
    speedSel.style.cssText = 'font-size:12px;padding:2px 4px;';
    for (const k of Object.keys(SPEED_LABELS)) {
      const o = document.createElement('option'); o.value = k; o.textContent = SPEED_LABELS[k]; speedSel.appendChild(o);
    }
    speedSel.value = 'normal';
    loadSpeed().then((s) => { speedSel.value = s; });
    speedSel.addEventListener('change', () => saveSpeed(speedSel.value));
    speedRow.appendChild(speedSel);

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

    bodyEl.append(targetLine, speedRow, btnFollow, btnRefreshWhitelist, btnStop, status, progressWrap);
    panel.append(header, bodyEl);

    let stopFlag = false;
    function setRunning(running) {
      // content.js 路由变化时看这个标记：运行中不删面板，否则任务在后台继续跑却没法中断、结果没处显示（浏览器 I2）
      panel.dataset.running = running ? '1' : '';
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
          onCooldown: (ms, nth) => { status.textContent = cooldownText(ms, nth); },
        });
        status.textContent = `✅ 白名单已刷新（${whitelist.size} 人）`;
      } catch (err) {
        status.textContent = `❌ ${err.message}`;
      } finally {
        btnRefreshWhitelist.disabled = false;
      }
    });

    btnFollow.addEventListener('click', async () => {
      if (location.pathname !== panel.dataset.path) {
        // 页面已站内跳转到别处，这块面板是旧页面的：重建后让用户在新页面上确认目标再点
        panel.remove(); if (isProfilePage()) mountPanel();
        return;
      }
      stopFlag = false;
      const myUid = WB.extractMyUid();
      if (!myUid) { status.textContent = '❌ 无法获取我的 UID，白名单不可用，已中止（防误伤）'; return; }

      setRunning(true);
      progressWrap.style.display = 'block';
      progressBar.style.width = '0%';
      try {
        // /n/昵称、个性域名主页的 URL 里没有 uid，必须经 profile/info 解析（A.6.1）
        status.textContent = '解析目标用户…';
        const target = await WB.resolveTargetUser();
        if (!target || !target.uid) { status.textContent = '❌ 无法解析目标用户，请刷新页面重试'; return; }
        const targetUid = target.uid;
        targetLine.textContent = `目标：${target.screenName ? '@' + target.screenName + ' ' : ''}（UID ${targetUid}）`;
        if (WB.normalizeUid(targetUid) === WB.normalizeUid(myUid)) { status.textContent = '❌ 这是你自己的主页，已中止'; return; }

        status.textContent = '构建白名单（拉取我的关注）…';
        let wlInfo = null;
        const whitelist = await WB.buildMyWhitelist({
          myUid, paginate: WB.paginate, spec: WB.API_SPEC.following, onSource: (i) => { wlInfo = i; },
          onProgress: (n) => { status.textContent = `白名单：已拉我的关注 ${n} 人`; },
          onCooldown: (ms, nth) => { status.textContent = cooldownText(ms, nth); },
          shouldStop: () => stopFlag,
        });

        status.textContent = '抓取 TA 的关注列表…';
        const fetched = await WB.paginate(WB.API_SPEC.following, {
          arg: targetUid, shouldStop: () => stopFlag,
          onProgress: (n, t) => { status.textContent = `抓取 TA 的关注… ${n}/${t ?? '?'}`; },
          onCooldown: (ms, nth) => { status.textContent = cooldownText(ms, nth); },
        });
        const { ids, labels } = fetched;
        if (fetched.endReason === 'stopped') { status.textContent = `已中断（已抓到 ${ids.length} 人，未拉黑任何人）`; return; }

        const blocked = await loadBlockedSafe(myUid);
        const reviewList = buildReviewList(ids, whitelist, labels, blocked);
        const inWl = ids.filter((id) => whitelist.has(id)).length;
        const inBlocked = ids.length - inWl - reviewList.length;
        const note = fetchNote(fetched);
        const excl = `已排除白名单 ${inWl} 人${whitelistSourceNote(wlInfo)}` + (inBlocked ? `、此前已拉黑 ${inBlocked} 人` : '');
        if (reviewList.length === 0) {
          status.textContent = `共抓到 ${ids.length} 人${note}，${excl}，没有需要拉黑的对象`;
          return;
        }

        status.textContent = `共抓到 ${ids.length} 人${note}，${excl}，等待人工审核 ${reviewList.length} 人…`;
        const subject = `${target.screenName ? '@' + target.screenName : '用户'}（UID ${targetUid}）的关注`;
        const { confirmed, ids: finalIds } = await showBlockReviewModal(reviewList, { subject });
        if (!confirmed) { status.textContent = '已取消'; return; }

        const speed = normalizeSpeed(speedSel.value);
        status.textContent = `开始拉黑 ${finalIds.length} 人（${SPEED_LABELS[speed]}）…`;
        const r = await WB.blockWithWhitelist(finalIds, whitelist, {
          speed,
          shouldStop: () => stopFlag,
          onCooldown: (ms, nth) => { status.textContent = cooldownText(ms, nth); },
          onProgress: (done, tot, s, skip, f) => {
            progressBar.style.width = `${(done / tot) * 100}%`;
            status.textContent = `进行中 ${done}/${tot}｜成功 ${s} 跳过 ${skip} 失败 ${f}`;
          },
        });
        await saveBlockedSafe(myUid, r.blockedIds);
        progressBar.style.width = '100%';
        status.textContent = describeBlockResult(r);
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
      let wlInfo = null;
      const whitelist = await WB.buildMyWhitelist({
        myUid, paginate: WB.paginate, spec: WB.API_SPEC.following, onSource: (i) => { wlInfo = i; },
        onProgress: (n) => sink.set(`白名单：已拉我的关注 ${n} 人`),
        onCooldown: (ms, nth) => sink.set(cooldownText(ms, nth)),
        shouldStop: () => stopFlag,
      });

      sink.set('抓取点赞者名单…');
      const fetched = await WB.fetchPostLikers(numericMid, {
        max: runOpts.max,
        shouldStop: () => stopFlag,
        onProgress: (n, t) => sink.set(`抓取点赞者… ${n}/${t ?? '?'}`),
        onCooldown: (ms, nth) => sink.set(cooldownText(ms, nth)),
      });
      const { ids, labels } = fetched;
      if (fetched.endReason === 'stopped') { sink.set(`已中断（已抓到 ${ids.length} 人，未拉黑任何人）`); return; }

      const blocked = await loadBlockedSafe(myUid);
      const reviewList = buildReviewList(ids, whitelist, labels, blocked);
      const inWl = ids.filter((id) => whitelist.has(id)).length;
      const inBlocked = ids.length - inWl - reviewList.length;
      const note = fetchNote(fetched);
      const excl = `已排除白名单 ${inWl} 人${whitelistSourceNote(wlInfo)}` + (inBlocked ? `、此前已拉黑 ${inBlocked} 人` : '');
      if (reviewList.length === 0) {
        sink.set(`共抓取到 ${ids.length} 名点赞者${note}，${excl}，没有需要拉黑的对象`);
        return;
      }

      sink.set(`共抓取到 ${ids.length} 名点赞者${note}，${excl}，等待人工审核 ${reviewList.length} 人…`);
      const subject = `UID ${ownerUid} 的微博 ${mblogid}（mid ${numericMid}）的点赞者`;
      const { confirmed, ids: finalIds } = await showBlockReviewModal(reviewList, { subject });
      if (!confirmed) { sink.set('已取消（仅抓取，未拉黑）'); return; }

      const speed = await loadSpeed();
      sink.set(`开始拉黑 ${finalIds.length} 人（${SPEED_LABELS[speed]}）…`);
      const r = await WB.blockWithWhitelist(finalIds, whitelist, {
        speed,
        shouldStop: () => stopFlag,
        onCooldown: (ms, nth) => sink.set(cooldownText(ms, nth)),
        onProgress: (done, tot, s, skip, f) => sink.set(`拉黑中 ${done}/${tot}｜成功 ${s} 跳过 ${skip} 失败 ${f}`),
      });
      await saveBlockedSafe(myUid, r.blockedIds);
      sink.set(describeBlockResult(r));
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
  // blocked（可选）：此前已由插件拉黑成功的 uid（blockedcache.js），重复运行时跳过它们以省请求。
  function buildReviewList(ids, whitelist, labels, blocked) {
    const lbl = labels || new Map();
    const done = blocked || new Set();
    return ids
      .filter((id) => !whitelist.has(id) && !done.has(id))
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
  // opts.subject：这份名单是谁的关注 / 哪条微博的点赞者——审核时必须看得到目标，
  // 否则站内跳转错位、认错人都无从察觉（2026-12-18 对抗审查 误伤 I3）。
  function showBlockReviewModal(candidates, opts = {}) {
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

      const subjectEl = document.createElement('div');
      subjectEl.style.cssText = 'padding:8px 14px;background:#f7f7f7;color:#333;font-size:12px;border-bottom:1px solid #eee;word-break:break-all;';
      subjectEl.textContent = opts.subject ? `来源：${opts.subject}` : '';
      if (!opts.subject) subjectEl.style.display = 'none';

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
      modal.append(header, subjectEl, warnEl, listEl, footer);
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
    buildReviewList, removeFromReviewList, showBlockReviewModal, normalizeSpeed, describeBlockResult,
    isSupportedHost, fetchNote, whitelistSourceNote };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
