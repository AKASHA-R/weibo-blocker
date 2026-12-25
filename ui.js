'use strict';
(function (root) {
  const WB = root;
  // Node 测试环境下 root 是一个孤立的空对象（不像浏览器里 WB 就是共享的 window.WB），
  // resolveLikerMax 等纯函数被直接单测调用时需要能拿到 core.js 的 LIMITS，因此显式 require。
  const core = (typeof module !== 'undefined' && module.exports) ? require('./core.js') : root;
  // 主页一键抓取要用 likers.js 的纯函数（resolveSweepN / estimateSweep / SWEEP），同理显式 require；
  // 会发请求的 scanRecentPosts / fetchPostLikers 仍经 WB 取，便于单测 _setDeps 注入。
  const likersMod = (typeof module !== 'undefined' && module.exports) ? require('./likers.js') : root;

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

  // ── 后台拉黑队列小条（纯函数部分，便于单测）──
  // 队列状态只归后台 queue.js 服务所有；这里只渲染 queueCall('get') 拿到的 State（见 queue.js emptyState）。
  // 暂停原因文案逐字来自 docs/superpowers/plans/2026-12-18-background-block-queue.md Global Constraints。
  const QUEUE_PAUSE_TEXT = {
    user: '已暂停',
    trial: '首次试跑已满 300 人：请到微博抽查几个人是否真被拉黑、有无异常提示，没问题再点继续',
    ratelimited: '触发微博限流，冷却后仍未恢复，已暂停',
    fails: `连续 ${core.QUEUE_FAIL_STREAK} 个人没拉黑成功（中间没有人成功），可能是断网、登录失效或触发了风控，已暂停`,
    whitelist: '白名单（我的关注）拉取失败，已暂停以防误伤',
    gone: '账号不存在的人太多（最近 10 人里 8 人），可能是判断出了问题，已暂停；确认无误后点继续，本批不再提醒',
  };
  const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

  // 失败数取"当前失败列表人数"而非累计计数：失败的人重新入队后从列表移除，累计数会与再次失败重复计算
  function describeQueue(state) {
    const s = state || {};
    const left = Array.isArray(s.items) ? s.items.length : 0;
    const failedN = Array.isArray(s.failed) ? s.failed.length : 0;
    const done = (s.counts && s.counts.done) || 0;
    const gone = (s.counts && s.counts.gone) || 0;
    const line1 = `拉黑队列  剩 ${left} · 已完成 ${done} · 失败 ${failedN}` + (gone ? ` · 账号不存在 ${gone}` : '');
    let line2 = '';
    const buttons = [];
    if (s.status === 'running') {
      const lastFailed = failedN ? s.failed[failedN - 1] : null;
      const why = (lastFailed && lastFailed.reason) ? `；上次失败原因：${lastFailed.reason}` : '';
      line2 = `▶ 运行中（每秒 1 个，约 ${Math.ceil(left / 60)} 分钟）${why}`;
      buttons.push('pause');
    } else if (s.status === 'paused') {
      const code = s.pause && s.pause.code;
      const why = hasOwn(QUEUE_PAUSE_TEXT, code) ? QUEUE_PAUSE_TEXT[code] : QUEUE_PAUSE_TEXT.user;
      // 连续失败暂停时带上最近一次的错误原因，不用开控制台就知道为什么停（2026-12-19 真机）
      const le = (code === 'fails' && s.lastError && s.lastError.message) ? `；最近错误：${s.lastError.message}` : '';
      // 自动重试说明与常量都在 core.js（queue.js / 看板同源）：几点重试、第几次；已停止 / 用完各有说明
      const ar = core.queueRetryNote(s.pause, s.autoRetries);
      line2 = `⏸ ${why}${le}${ar}（剩余 ${left} 人已保留）`;
      buttons.push('resume', 'clear');
      // 待自动重试时给「停止自动重试」：发 pause，后台去掉 retryAt（用户点了就必须停住）
      if (core.queueRetryPending(s.pause)) buttons.push('hold');
    } else if (failedN) {
      line2 = `✅ 已跑完，失败 ${failedN} 人`;
      // 跑完只剩失败列表时也给「清空」：失败列表非空小条就常驻，确定性失败的人重新入队多半再失败，
      // 没有清空入口小条永远消不掉（2026-12-19 对抗审查，对计划 Task 5 按钮表的修订）。idle 时清空只清名单与计数。
      buttons.push('clear');
    }
    if (failedN) buttons.push('requeue');
    return { line1, line2, buttons };
  }

  // 队列小条的进度环与标题（spec 2026-12-19-dashboard-v2-and-resume §5.3）。
  // 环 = 本批进度，分母取 batch.total（可选字段，缺省 0）；不能用 counts——它是累计值，只有清空才归零。
  // 夹紧规则与看板一致：还有人没拉时绝不显示 100，已拉过人时绝不显示 0。
  const QUEUE_SOURCE_MAX = 18;
  function queueBarView(state) {
    const s = state || {};
    const left = Array.isArray(s.items) ? s.items.length : 0;
    const failedN = Array.isArray(s.failed) ? s.failed.length : 0;
    const total = (s.batch && s.batch.total) || 0;
    let percent;
    if (!(total > 0) || left > total) percent = null;
    else if (left === 0) percent = 100;
    else if (left === total) percent = 0;
    else percent = Math.min(99, Math.max(1, Math.round((total - left) / total * 100)));
    let tone = 'gray', title = '拉黑队列', source = '';
    if (s.status === 'running') {
      tone = 'blue';
      title = `拉黑中 · 剩 ${left} 人`;
      const head = left ? s.items[0] && s.items[0].source : '';
      if (typeof head === 'string') {
        const chars = Array.from(head);   // 按码点截，不把昵称里的 emoji 劈成半个代理对
        source = chars.length > QUEUE_SOURCE_MAX ? chars.slice(0, QUEUE_SOURCE_MAX).join('') + '…' : head;
      }
    } else if (s.status === 'paused') {
      tone = 'amber';
      title = `已暂停 · 剩 ${left} 人`;
    } else if (failedN) {
      tone = 'red';
      title = `已跑完 · 失败 ${failedN} 人`;
    }
    return { percent, tone, title, source };
  }

  // 小条显示条件：队列非空、或暂停中、或失败列表非空
  function queueBarVisible(state) {
    if (!state) return false;
    return (Array.isArray(state.items) && state.items.length > 0)
      || state.status === 'paused'
      || (Array.isArray(state.failed) && state.failed.length > 0);
  }

  // 「清空」前的确认文案：暂停中沿用计划文案（剩余人数）；跑完只剩失败列表时说清空的是失败列表
  function clearConfirmText(state) {
    const s = state || {};
    const left = Array.isArray(s.items) ? s.items.length : 0;
    const failedN = Array.isArray(s.failed) ? s.failed.length : 0;
    if (s.status !== 'paused' && !left && failedN) return `清空失败列表中的 ${failedN} 人？`;
    return `清空队列中剩余的 ${left} 人？`;
  }

  // 入队回复里的队列状态 → 拼在入队结果后面的那句暂停说明（纯函数）。入队不会让暂停的队列开跑，要说清楚；
  // 但待自动重试（与小条显示「停止自动重试」按钮同一判据 core.queueRetryPending）的暂停到点会自己开跑，不能说要点继续。
  // describeEnqueue 与一键抓取（runProfileSweep）的入队汇总共用这一处文案。
  function pausedEnqueueNote(state) {
    if (!state || state.status !== 'paused') return '';
    return core.queueRetryPending(state.pause)
      ? '；队列当前处于暂停，到点自动重试时会一起开跑（不想自动开跑请点小条的「停止自动重试」）'
      : '；队列当前处于暂停，点右下角拉黑队列小条的「继续」后才会开跑';
  }

  // 入队回复 → 面板/点赞状态条上的一句话
  function describeEnqueue(reply) {
    const r = reply || {};
    // skipped：之前拉黑失败过 / 账号不存在的人，队列不再入队（queue.js 的"不再尝试"，2026-12-20）
    const skipped = Number(r.skipped) || 0;
    return `已加入队列 ${r.added || 0} 人（重复 ${r.dupes || 0} 人${skipped > 0 ? `；另有 ${skipped} 人之前失败过或账号不存在，不再拉` : ''}），后台每秒拉黑 1 个`
      + pausedEnqueueNote(r.state);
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

  // 入队消息里的任务信息（看板按来源记进度，见 docs/superpowers/specs/2026-12-19-task-dashboard-design.md §6.2）。
  // 纯函数。队列服务忽略它；后台任务记录（tasklog.js）按 kind + targetUid / postId 归到同一个任务。
  // title 不给时按入口生成：关注「@昵称 的关注」，点赞「@博主昵称 的一条微博」；无昵称时用「UID xxx …」。
  // totalCount 取抓取结果的 total（关注数 / 点赞数），拿不到为 null（看板就不显示「平台只开放」提示条）。
  // 抓取被截断（用户设的上限 max、限流、硬上限、中断）时 totalCount 与 fetchedCount 都给 null：
  // 看板只凭这两个数写「平台只开放 X 个，其余无法获取」，截断不是平台墙（同 fetchNote 的口径），
  // 而 tasklog 合并时 null 保留旧值，一次截断的重抓也不会把已显示的数字改小（2026-12-19 对抗审查）。
  const TRUNCATED = new Set(['max', 'ratelimited', 'hardcap', 'stopped']);
  function buildTaskMeta({ kind, targetUid, targetName, postId, title, fetched, inWl, inBlocked } = {}) {
    const uid = core.normalizeUid(targetUid) || null;
    const name = targetName ? String(targetName) : '';
    const suffix = kind === 'likers' ? ' 的一条微博' : ' 的关注';
    const f = fetched || {};
    const cut = TRUNCATED.has(f.endReason);
    return {
      kind,
      targetUid: uid,
      targetName: name || null,   // 没拿到昵称给 null：同来源再入队时不覆盖已记下的昵称
      postId: postId != null && String(postId) ? String(postId) : null,
      title: title ? String(title) : (name ? '@' + name : `UID ${uid || ''}`) + suffix,
      totalCount: cut ? null : (f.total ?? null),
      fetchedCount: cut ? null : (Array.isArray(f.ids) ? f.ids.length : 0),
      excludedWhitelist: inWl || 0,
      excludedBlocked: inBlocked || 0,
    };
  }

  // 审核确认后的名单入后台队列（取代旧的当场拉黑）。label 从审核名单按 uid 取回。
  // 不在这里拉黑：由持有执行权的标签页执行器（queuerunner.js）按每秒 1 个在后台跑。
  // task：buildTaskMeta 的结果，原样放进 enqueue 消息（不带时后台按 source 建任务）。
  async function enqueueReviewed(reviewList, finalIds, subject, task) {
    return describeEnqueue(await enqueueReviewedRaw(reviewList, finalIds, subject, task));
  }
  // 同上，但返回后台的原始回复（added / dupes / state）：一键抓取分组入队后要汇总各组人数
  async function enqueueReviewedRaw(reviewList, finalIds, subject, task) {
    const labelOf = new Map(reviewList.map((c) => [c.uid, c.label]));
    const entries = finalIds.map((uid) => ({ uid, label: labelOf.get(uid) || '' }));
    const args = { entries, source: subject };
    if (task) args.task = task;
    const reply = await WB.queueCall('enqueue', args);
    WB.maybeRunQueue();
    refreshQueueBar();
    return reply;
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

    const btnFollow = document.createElement('button');
    btnFollow.textContent = '屏蔽 TA 的所有关注';
    btnFollow.style.cssText = makeButtonStyle('#ff8140');

    // 一键抓取 TA 的受众：先弹选项框勾选来源（点赞者默认勾、关注默认不勾），合并审核一次、按来源分组入队
    const btnSweep = document.createElement('button');
    btnSweep.textContent = SWEEP_TEXT;
    btnSweep.style.cssText = makeButtonStyle('#e6162d');
    // 本页有未完成的一键抓取时显示（见 refreshSweepButton）：不带续抓记录、从头走原流程
    const btnRestart = document.createElement('button');
    btnRestart.textContent = '重新开始';
    btnRestart.style.cssText = 'display:none;border:none;background:none;color:#e6162d;cursor:pointer;'
      + 'font-size:12px;padding:0;margin:-4px 0 8px;text-decoration:underline;';

    const btnRefreshWhitelist = document.createElement('button');
    btnRefreshWhitelist.textContent = '刷新白名单';
    btnRefreshWhitelist.style.cssText = makeButtonStyle('#999');

    // 「中断」只中断抓取阶段（白名单/TA 的关注/帖子点赞者）；入队后的拉黑由右下角队列小条暂停
    const btnStop = document.createElement('button');
    btnStop.textContent = '中断';
    btnStop.style.cssText = makeButtonStyle('#888');
    btnStop.style.display = 'none';

    const status = document.createElement('div');
    status.style.cssText = 'margin-top:10px;font-size:12px;color:#888;min-height:18px;word-break:break-all;';

    bodyEl.append(targetLine, btnFollow, btnSweep, btnRestart, btnRefreshWhitelist, btnStop, status);
    panel.append(header, bodyEl);

    let stopFlag = false;
    function setRunning(running) {
      // content.js 路由变化时看这个标记：运行中不删面板，否则任务在后台继续跑却没法中断、结果没处显示（浏览器 I2）
      panel.dataset.running = running ? '1' : '';
      for (const b of [btnFollow, btnSweep, btnRestart]) {
        b.disabled = running;
        b.style.opacity = running ? '0.5' : '1';
        b.style.cursor = running ? 'not-allowed' : 'pointer';
      }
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
      try {
        // /n/昵称、个性域名主页的 URL 里没有 uid，必须经 profile/info 解析（A.6.1）
        status.textContent = '解析目标用户…';
        const target = await WB.resolveTargetUser();
        if (!target || !target.uid) { status.textContent = '❌ 无法解析目标用户，请刷新页面重试'; return; }
        const targetUid = target.uid;
        targetLine.textContent = `目标：${target.screenName ? '@' + target.screenName + ' ' : ''}（UID ${targetUid}）`;
        if (WB.normalizeUid(targetUid) === WB.normalizeUid(myUid)) { status.textContent = '❌ 这是你自己的主页，已中止'; return; }

        await runFollowBlock(target, myUid, { set: (t) => { status.textContent = t; } }, () => stopFlag);
      } catch (err) {
        status.textContent = `❌ ${err.message}`;
      } finally {
        setRunning(false);
      }
    });

    // 续抓记录只经后台消息读（不发任何微博请求）。按本面板挂载时的路径匹配：uid 主页按 uid，其余按记录的 paths。
    // 匹配只决定按钮文字；点「续抓」后仍先 resolveTargetUser，uid 与记录不一致就走原流程（runProfileSweepEntry）。
    let sweepRecord = null;
    async function refreshSweepButton() {
      const myUid = core.normalizeUid(WB.extractMyUid());
      if (!myUid) return;
      const reply = await sweepCallSafe('get', { myUid });
      const path = panel.dataset.path;
      sweepRecord = reply ? findSweepRecord(reply.records, WB.parseProfilePath(path), path) : null;
      const btnState = sweepButtonState(sweepRecord);
      btnSweep.textContent = btnState.label;
      btnRestart.style.display = btnState.showRestart ? 'block' : 'none';
    }
    const refreshSweepButtonSafe = () => refreshSweepButton().catch((e) => { WB.warn && WB.warn('刷新续抓按钮失败', e && e.message); });

    async function startSweep(shown) {
      if (location.pathname !== panel.dataset.path) {
        // 同「屏蔽 TA 的所有关注」：页面已站内跳转，重建面板让用户在新页面上确认目标再点
        panel.remove(); if (isProfilePage()) mountPanel();
        return;
      }
      stopFlag = false;
      const myUid = WB.extractMyUid();
      if (!myUid) { status.textContent = '❌ 无法获取我的 UID，白名单不可用，已中止（防误伤）'; return; }

      setRunning(true);
      try {
        const { resume } = await resolveSweepStart(myUid, WB.parseProfilePath(panel.dataset.path), panel.dataset.path, shown);
        await runProfileSweepEntry(myUid, { set: (t) => { status.textContent = t; } }, () => stopFlag, (target) => {
          targetLine.textContent = `目标：${target.screenName ? '@' + target.screenName + ' ' : ''}（UID ${target.uid}）`;
        }, resume ? { resume } : undefined);
      } catch (err) {
        status.textContent = `❌ ${err.message}`;
      } finally {
        setRunning(false);
        refreshSweepButtonSafe();
      }
    }
    btnSweep.addEventListener('click', () => startSweep(sweepRecord));
    btnRestart.addEventListener('click', () => startSweep(null));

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
    refreshSweepButtonSafe();
  }

  // 审核弹窗经 WB 取：浏览器里就是本文件的 showBlockReviewModal（Object.assign 挂上去的），单测经 _setDeps 换成桩
  function reviewModal(list, opts) {
    return (WB.showBlockReviewModal || showBlockReviewModal)(list, opts);
  }

  // 关注入口（个人主页面板「屏蔽 TA 的所有关注」）解析出目标之后的部分：白名单 → 抓 TA 的关注 → 人工审核 → 入队。
  // 从点击处理里抽出来便于单测入队消息里的 task（2026-12-19 对抗审查）；sink.set 写状态行，shouldStop 是「中断」。
  async function runFollowBlock(target, myUid, sink, shouldStop) {
    const targetUid = target.uid;
    const stop = shouldStop || (() => false);
    sink.set('构建白名单（拉取我的关注）…');
    let wlInfo = null;
    const whitelist = await WB.buildMyWhitelist({
      myUid, paginate: WB.paginate, spec: WB.API_SPEC.following, onSource: (i) => { wlInfo = i; },
      onProgress: (n) => sink.set(`白名单：已拉我的关注 ${n} 人`),
      onCooldown: (ms, nth) => sink.set(cooldownText(ms, nth)),
      shouldStop: stop,
    });

    sink.set('抓取 TA 的关注列表…');
    const fetched = await WB.paginate(WB.API_SPEC.following, {
      arg: targetUid, shouldStop: stop,
      onProgress: (n, t) => sink.set(`抓取 TA 的关注… ${n}/${t ?? '?'}`),
      onCooldown: (ms, nth) => sink.set(cooldownText(ms, nth)),
    });
    const { ids, labels } = fetched;
    if (fetched.endReason === 'stopped') { sink.set(`已中断（已抓到 ${ids.length} 人，未加入队列）`); return; }

    const blocked = await loadBlockedSafe(myUid);
    const reviewList = buildReviewList(ids, whitelist, labels, blocked);
    const inWl = ids.filter((id) => whitelist.has(id)).length;
    const inBlocked = ids.length - inWl - reviewList.length;
    const note = fetchNote(fetched);
    const excl = `已排除白名单 ${inWl} 人${whitelistSourceNote(wlInfo)}` + (inBlocked ? `、此前已拉黑 ${inBlocked} 人` : '');
    if (reviewList.length === 0) {
      sink.set(`共抓到 ${ids.length} 人${note}，${excl}，没有需要拉黑的对象`);
      return;
    }

    sink.set(`共抓到 ${ids.length} 人${note}，${excl}，等待人工审核 ${reviewList.length} 人…`);
    const subject = `${target.screenName ? '@' + target.screenName : '用户'}（UID ${targetUid}）的关注`;
    const { confirmed, ids: finalIds } = await reviewModal(reviewList, { subject });
    if (!confirmed) { sink.set('已取消'); return; }

    sink.set(`正在加入队列 ${finalIds.length} 人…`);
    const task = buildTaskMeta({ kind: 'follows', targetUid, targetName: target.screenName, fetched, inWl, inBlocked });
    sink.set(await enqueueReviewed(reviewList, finalIds, subject, task));
  }

  // ── 主页一键抓取：最近 N 条本人微博中有赞帖子的点赞者（默认）／TA 的关注（用户勾了才抓）→ 合并去重审核一次 → 按来源分组入队 ──
  // 设计：docs/superpowers/specs/2026-12-19-profile-sweep-design.md；来源勾选见 specs/2026-12-20-sweep-source-options-design.md。

  // 来源短名（审核名单每行的后缀）：关注 →「关注」；帖子 →「第 i 条帖子」，i 按抓取顺序从 1 计
  function sweepSourceShort(sources) {
    let i = 0;
    return sources.map((s) => (s.kind === 'follows' ? '关注' : `第 ${++i} 条帖子`));
  }

  // 纯函数。sources 按抓取顺序：[{ key, kind:'follows'|'likers', postId?, title, fetched }]。
  // 一个人出现在多个来源时只算一次，归到第一次出现的来源；白名单 / 已拉黑在归属之后按组排除并计数
  // （先归属再排除：同一个白名单里的人在几个来源里出现，只在第一个来源的 inWl 里算一次）。
  // 返回：
  //  - reviewList：[{ uid, label: `${昵称 || 'UID ' + uid} · ${来源短名}` }]，审核弹窗用；
  //  - groups：每个来源一组 { source, ids, cleanList:[{uid,label:昵称}], inWl, inBlocked }，ids 只含待审核的人；
  //  - stats：{ fetchedTotal（去重前抓到的总人次）, unique（去重后人数）, inWl, inBlocked }。
  function mergeSweepSources(sources, whitelist, blocked) {
    const wl = whitelist || new Set();
    const done = blocked || new Set();
    const list = Array.isArray(sources) ? sources : [];
    const shorts = sweepSourceShort(list);
    // 昵称跨来源取第一个非空的：关注列表里没给昵称、点赞列表里给了，也要显示出来
    const nameOf = new Map();
    for (const s of list) {
      const labels = (s.fetched && s.fetched.labels) || new Map();
      for (const [uid, name] of labels) if (name && !nameOf.get(uid)) nameOf.set(uid, String(name));
    }
    const seen = new Set();
    const reviewList = [];
    const groups = [];
    const stats = { fetchedTotal: 0, unique: 0, inWl: 0, inBlocked: 0 };
    list.forEach((s, gi) => {
      const ids = (s.fetched && Array.isArray(s.fetched.ids)) ? s.fetched.ids : [];
      const g = { source: s, ids: [], cleanList: [], inWl: 0, inBlocked: 0 };
      stats.fetchedTotal += ids.length;
      for (const id of ids) {
        if (seen.has(id)) continue;
        seen.add(id);
        if (wl.has(id)) { g.inWl++; continue; }
        if (done.has(id)) { g.inBlocked++; continue; }
        const name = nameOf.get(id) || '';
        g.ids.push(id);
        g.cleanList.push({ uid: id, label: name });
        reviewList.push({ uid: id, label: `${name || 'UID ' + id} · ${shorts[gi]}` });
      }
      stats.inWl += g.inWl;
      stats.inBlocked += g.inBlocked;
      groups.push(g);
    });
    stats.unique = seen.size;
    return { reviewList, groups, stats };
  }

  // ── 一键抓取续抓（docs/superpowers/specs/2026-12-19-dashboard-v2-and-resume-design.md §5.5）──
  // 续抓记录归后台 sweeplog 服务所有，内容脚本不读写 wb_sweeps_* 存储，只经 sweepCall 发 {type:'wb-sweep'} 消息：
  //  get{myUid} → { records:{ [targetUid]: Record } }；begin{myUid, record} → { ok }；
  //  mark{myUid, targetUid, updates:[{key, result:'done'|'error'}]} → { ok, finished }。
  // chrome.runtime.lastError、无回复、回复带 error 都 reject。调用处一律经 WB.sweepCall（单测经 _setDeps 换桩）。
  function sweepCall(op, args) {
    return new Promise((resolve, reject) => {
      try {
        const rt = (typeof chrome !== 'undefined' && chrome) ? chrome.runtime : null;
        if (!rt || typeof rt.sendMessage !== 'function') {
          reject(new Error('扩展后台不可用（扩展可能已重载，请刷新页面）'));
          return;
        }
        rt.sendMessage({ ...(args || {}), type: 'wb-sweep', op }, (reply) => {
          const le = rt.lastError;
          if (le) { reject(new Error(le.message || String(le))); return; }
          if (!reply || typeof reply !== 'object') { reject(new Error('扩展后台无回复')); return; }
          if (reply.error) { reject(new Error(reply.error)); return; }
          resolve(reply);
        });
      } catch (e) {
        reject(e);
      }
    });
  }

  // 续抓记录的消息失败只告警，一键抓取照常跑完、状态行不变（spec §5.5 X3）。WB.sweepCall 缺失（Node / 旧页面）同样只是没记录。
  // 后台不回复（handler 抛错时端口一直开着）也不能卡住抓取：与 SWEEP_CALL_TIMEOUT_MS 赛跑，超时同样只告警。
  // 计时器在调用先返回时清掉。WB.sweepCallTimeoutMs 只给单测注入（免真等 3 秒）。
  const SWEEP_CALL_TIMEOUT_MS = 3000;
  async function sweepCallSafe(op, args) {
    let timer = null;
    try {
      const ms = WB.sweepCallTimeoutMs ?? SWEEP_CALL_TIMEOUT_MS;
      const call = Promise.resolve().then(() => WB.sweepCall(op, args));
      call.catch(() => {});   // 超时之后才 reject 的不算未处理
      const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`后台 ${ms}ms 未回复（超时）`)), ms); });
      return await Promise.race([call, timeout]);
    } catch (e) {
      WB.warn && WB.warn(`续抓记录 ${op} 失败（不影响本次抓取）`, e && e.message);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  // 纯函数。一键抓取抓哪些来源（2026-12-20 用户要求「这两个要分开，不要一次性全拉掉」）：
  // 来源由用户在选项框里勾选，这里把任意输入规整成 { follows, likers }。
  // ⚠️ 不是对象、或 follows / likers 两个键都没有（缺省）= 只抓点赞者、不抓关注；带了键的，只有严格 === true 才算勾，
  //    其余值（1、'true'…）一律当没勾（可能得到两个都没勾，由调用方中止）。只读对象自有的属性，不读原型链。
  //    不要改成「没传就全抓」——任何路径在用户没勾的情况下去抓关注，都是用户明确否掉的行为。
  function normalizeSweepPick(raw) {
    const has = (k) => Object.prototype.hasOwnProperty.call(raw, k);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !(has('follows') || has('likers'))) {
      return { follows: false, likers: true };
    }
    return { follows: has('follows') && raw.follows === true, likers: has('likers') && raw.likers === true };
  }

  // 纯函数。begin 用的原始记录（不含 status / 时间戳，由后台补）；来源顺序 = [关注（勾了才有）, …picked]，即抓取顺序。
  // pick 过 normalizeSweepPick：没勾关注（含缺省）就不放关注来源。picked 由调用方决定（没勾点赞者时传空）。
  function buildSweepRecord(target, picked, pathname, pick) {
    const withFollows = normalizeSweepPick(pick).follows;
    const fc = target && target.friendsCount;
    return {
      v: 1,
      targetUid: core.normalizeUid(target && target.uid),
      targetName: target && target.screenName ? String(target.screenName) : '',
      friendsCount: typeof fc === 'number' && Number.isFinite(fc) ? fc : null,
      paths: pathname ? [String(pathname)] : [],
      sources: [...(withFollows ? [{ key: 'follows', kind: 'follows' }] : []),
        ...(picked || []).map((p) => ({ key: 'likers:' + p.mid, kind: 'likers', mid: String(p.mid),
          mblogid: String(p.mblogid || p.mid), likes: Number(p.likes) || 0 }))],
    };
  }

  // 纯函数。attempted：[{ key, complete, error }] 按抓取顺序；stopAt：已成功走完入队的前导组数（组 = 非 error 的来源）。
  // error 恒出 error；非 error、抓完整且组序号 < stopAt 的出 done；其余（没抓完整、入队没走到）不出，保持 pending。
  function sweepMarks(attempted, stopAt) {
    const out = [];
    let gi = 0;
    for (const a of attempted || []) {
      if (a.error) { out.push({ key: a.key, result: 'error' }); continue; }
      if (a.complete && gi < stopAt) out.push({ key: a.key, result: 'done' });
      gi++;
    }
    return out;
  }

  // 纯函数。续抓计划：只留 pending 且形状合法的来源——关注（kind/key 都是 follows，至多一个）、
  // 帖子（kind likers、mid 为数字字符串、key === 'likers:' + mid）；其余丢弃并计数。
  // 后台只在 begin 时清洗，存储里读回的记录不再校验；这里是 mid 被用来决定「拉黑谁的点赞者」之前的最后一道检查。
  // 按钮文字、确认框、预计人数、是否续抓都只看过滤后的计划。
  function resumePlan(rec) {
    const plan = [];
    const seen = new Set();
    let dropped = 0;
    for (const s of (rec && Array.isArray(rec.sources) ? rec.sources : [])) {
      if (!s || s.status !== 'pending') continue;
      const ok = (s.kind === 'follows' && s.key === 'follows')
        || (s.kind === 'likers' && typeof s.mid === 'string' && /^\d+$/.test(s.mid) && s.key === 'likers:' + s.mid);
      if (!ok || seen.has(s.key)) { dropped++; continue; }
      seen.add(s.key);
      plan.push(s);
    }
    return { plan, dropped };
  }

  // 纯函数。面板「一键抓取」按钮的文字与「重新开始」是否显示
  const SWEEP_TEXT = '一键抓取 TA 的受众';
  function sweepButtonState(record) {
    const m = resumePlan(record).plan.length;
    return m ? { label: `续抓 TA 的受众（还剩 ${m} 个来源）`, showRestart: true } : { label: SWEEP_TEXT, showRestart: false };
  }

  // 纯函数。parsed 是 parseProfilePath 的结果：uid 主页按 uid 匹配；昵称 / 个性域名主页按发起抓取时记下的路径匹配
  // （路径匹配只决定按钮文字，认人仍只认 resolveTargetUser 的解析结果）。只返回还有 pending 来源的记录。
  function findSweepRecord(records, parsed, pathname) {
    for (const rec of Object.values(records || {})) {
      if (!resumePlan(rec).plan.length) continue;
      const hit = parsed && parsed.kind === 'uid'
        ? core.normalizeUid(rec.targetUid) === core.normalizeUid(parsed.value)
        : Array.isArray(rec.paths) && rec.paths.includes(pathname);
      if (hit) return rec;
    }
    return null;
  }

  // 续抓只在记录属于解析出的目标、且还有 pending 来源时生效；否则当作没有记录（走普通流程）
  function effectiveResume(target, opts) {
    const rec = opts && opts.resume;
    if (!rec || core.normalizeUid(target && target.uid) !== core.normalizeUid(rec.targetUid)) return null;
    return resumePlan(rec).plan.length ? rec : null;
  }

  // 面板点击时决定续不续抓。shown：按钮当时显示的记录（「重新开始」或普通文字时为 null → 不续抓、不发 get）。
  // 不复用挂载时读到的旧记录：重读一次（看板里忽略了、或别的标签页已抓完的不能再续，spec X3），只用最新的；
  // 读失败 / 超时 / 记录没了 → 不续抓，走原流程。
  async function resolveSweepStart(myUid, parsed, pathname, shown) {
    if (!shown) return { resume: null };
    const reply = await sweepCallSafe('get', { myUid: core.normalizeUid(myUid) });
    return { resume: reply ? findSweepRecord(reply.records, parsed, pathname) : null };
  }

  // 解析出目标之后的一键抓取流程。sink.set 写状态行，shouldStop 是「中断」，n 是已经过 resolveSweepN 的条数。
  // 白名单 →（勾了点赞者才）扫 mymblog 挑有赞帖 → confirm 估算 → 串行：关注（勾了才抓）、按点赞数降序逐条帖子 → 合并 → 审核一次 → 分组入队。
  // opts.pick：用户在选项框里勾的来源（见 normalizeSweepPick；缺省只抓点赞者、不抓关注）。续抓同样受它约束。
  // 某来源 ratelimited：停后续来源，已抓部分照常审核并写明"第 k 条起未抓"；stopped：不审核、不入队。
  // 帖子来源连续 SWEEP_FAIL_ABORT 条抛非限流错误（登录失效 / 403 / 断网多半是持续性的）：熔断，按"第 k 条起未抓"处理。
  // weibo.com 节流器全程只建一个（白名单、扫描、关注、每条帖子的 web 回落段共用），418 后的乘性降速跨来源保持；
  // 确认后累计冷却达 SWEEP_COOLDOWN_ABORT 次（即使每次冷却后都恢复了）：抓完当前来源就停，按"第 k 条起未抓"处理——
  // 否则每个来源内只要冷却后有一次成功就不算"用尽"，整次扫描会反复撞 418（A.6.4 / A.6.6，2026-12-19 审查）。
  // m.weibo.cn 通道仍由 fetchPostLikers 每条帖子单独建（maxCooldowns:0，不冷却，与 weibo.com 分开限流）。
  const SWEEP_FAIL_ABORT = 3;
  const SWEEP_COOLDOWN_ABORT = core.COOLDOWN.maxCooldowns;
  const SWEEP_FAIL_SHOW = 3;   // 状态行里逐条列出的失败数上限，其余只计数
  // opts.resume：续抓记录（见 findSweepRecord）。生效时跳过扫描与估算、不发 begin，待抓来源取记录里 pending 且这次勾了的，顺序不变；
  // 之后的抓取循环、节流、冷却预算、熔断、审核、分组入队与普通流程共用同一段代码。
  // 来源状态（spec §5.5「来源状态怎么记」）：普通流程确认后 begin；提前结束（没有需要拉黑的对象）或入队结束时 mark 一次；
  // 审核取消、中断、估算取消都不 mark。
  const SWEEP_INCOMPLETE = new Set(['ratelimited', 'stopped']);
  async function runProfileSweep(target, myUid, sink, shouldStop, n, opts) {
    const targetUid = target.uid;
    const resume = effectiveResume(target, opts);
    // 抓哪些来源：只抓用户勾了的（缺省不含关注）。续抓 = 记录里 pending 的来源 ∩ 这次勾了的——
    // 2.6.x 建的记录里关注是被强制放进去的，用户从没勾过；不过这一道，升级后点「续抓」就会去抓关注（2026-12-20 整分支审查）。
    // 两个都没勾、或勾的来源里没有没抓完的：在构建白名单之前就结束，一个请求都不发。
    const pick = normalizeSweepPick(opts && opts.pick);
    if (!pick.follows && !pick.likers) { sink.set('没有选择任何来源，已取消'); return; }
    let resumeLeft = null;   // 续抓时：{ plan（这次要抓的）, dropped（形状无效的）, skipFollows, skipPosts（没勾、这次不抓的） }
    if (resume) {
      const rp = resumePlan(resume);
      const plan = rp.plan.filter((s) => (s.kind === 'follows' ? pick.follows : pick.likers));
      resumeLeft = {
        plan, dropped: rp.dropped,
        skipFollows: !pick.follows && rp.plan.some((s) => s.kind === 'follows'),
        skipPosts: pick.likers ? 0 : rp.plan.filter((s) => s.kind === 'likers').length,
      };
      if (!plan.length) { sink.set('没有勾选上次没抓完的来源，已取消'); return; }
    }
    // 发起抓取时的主页路径（昵称 / 个性域名主页靠它认出「有未完成抓取」）；取在最前，免得抓取中站内跳转后记成别的页
    const startPath = typeof location !== 'undefined' && location ? String(location.pathname || '') : '';
    const sweepIds = { myUid: core.normalizeUid(myUid), targetUid: core.normalizeUid(targetUid) };
    const name = target.screenName ? String(target.screenName) : '';
    const who = name ? '@' + name : `UID ${targetUid}`;
    const stop = shouldStop || (() => false);
    const onCooldown = (ms, nth) => sink.set(cooldownText(ms, nth));
    const stoppedMsg = (k) => `已中断（已抓到 ${k} 人，未加入队列）`;
    // 经 WB 取便于单测注入免等待的节流器；浏览器里 WB 就是 core
    const mkThrottle = WB.createThrottle || core.createThrottle;
    const webThrottle = mkThrottle({ ...core.FETCH_PACING, shouldStop: stop, onCooldown });
    const cooldowns = () => webThrottle.snapshot().cooldowns;

    sink.set('构建白名单（拉取我的关注）…');
    let wlInfo = null;
    const whitelist = await WB.buildMyWhitelist({
      myUid, paginate: WB.paginate, spec: WB.API_SPEC.following, onSource: (i) => { wlInfo = i; },
      onProgress: (k) => sink.set(`白名单：已拉我的关注 ${k} 人`),
      onCooldown, shouldStop: stop, throttle: webThrottle,
    });
    if (stop()) { sink.set(stoppedMsg(0)); return; }

    // 待抓来源（抓取顺序）：普通流程 = [关注（勾了才有）, …有赞帖按点赞数降序（勾了点赞者才有）]（即 buildSweepRecord 的来源）；
    // 续抓 = 记录里 pending 的，顺序不变。
    // 续抓的帖子 mid 是上次扫描时已按 user.id === 目标 uid 过滤过的（A.6.8），且 effectiveResume 已核对过目标 uid。
    let plan;
    if (resume) {
      plan = resumeLeft.plan;
      if (resumeLeft.dropped) WB.warn && WB.warn(`续抓记录有 ${resumeLeft.dropped} 个无效来源，已忽略`);
      const postsLeft = plan.filter((s) => s.kind === 'likers');
      const followsLeft = plan.some((s) => s.kind === 'follows');
      const est = likersMod.estimateSweep(resume.friendsCount, postsLeft);
      const left = followsLeft ? (postsLeft.length ? `关注、${postsLeft.length} 条帖子` : '关注') : ` ${postsLeft.length} 条帖子`;
      // 没勾、这次不抓的来源如实写出（它们留在记录里，之后还能续）
      const skipNote = (resumeLeft.skipFollows ? 'TA 的关注没有勾选，这次不抓。' : '')
        + (resumeLeft.skipPosts ? `另有 ${resumeLeft.skipPosts} 条帖子没有勾选，这次不抓。` : '');
      const ok = confirm(`上次没抓完：还剩${left}，预计最多约 ${(followsLeft ? est.follows : 0) + est.likers} 人。${skipNote}继续抓取？`);
      if (!ok) { sink.set('已取消'); return; }
    } else {
      // 没勾点赞者：不扫微博列表（不发 mymblog 请求），picked 为空
      let scan = { own: [], picked: [], pages: 0, endReason: 'skipped' };
      if (pick.likers) {
        sink.set(`扫描 TA 最近 ${n} 条微博…`);
        scan = await WB.scanRecentPosts(targetUid, n, {
          shouldStop: stop, onCooldown, throttle: webThrottle,
          onProgress: (k, page) => sink.set(`扫描 TA 的微博… 第 ${page} 页，本人微博 ${k} 条`),
        });
        if (scan.endReason === 'stopped') { sink.set(stoppedMsg(0)); return; }
      }
      const own = scan.own || [];
      const picked = scan.picked || [];
      // 只勾了点赞者、却没有一条有赞帖：没有可抓的来源，不弹确认、不建续抓记录。
      // 扫描撞限流时列表只扫了一部分，不能说成「都没有人点赞」。
      if (!pick.follows && picked.length === 0) {
        sink.set(scan.endReason === 'ratelimited'
          ? `扫描微博列表时触发微博限流（只扫了 ${scan.pages || 0} 页），没找到有赞的帖子，请稍后再试`
          : own.length ? `最近 ${own.length} 条微博都没有人点赞，没有可抓的来源`
          : '没有扫到 TA 本人的微博，没有可抓的来源');
        return;
      }

      const est = likersMod.estimateSweep(target.friendsCount, picked);
      const topN = picked.filter((p) => p.isTop).length;
      const postLine = picked.length
        ? `最近 ${own.length} 条微博里 ${picked.length} 条有赞（含置顶 ${topN} 条），点赞者预计最多约 ${est.likers} 人`
        : `最近 ${own.length} 条微博都没有人点赞`;
      // 扫描本身撞 418 用尽冷却：列表只扫了一部分，继续抓多半还会限流——写进确认框让用户决定
      const preCd = cooldowns();
      const scanWarn = scan.endReason === 'ratelimited'
        ? `\n\n⚠️ 扫描微博列表时触发微博限流，只扫了 ${scan.pages || 0} 页；现在继续抓取很可能再次限流，建议稍后再试。`
        : preCd > 0 ? `\n\n⚠️ 构建白名单${pick.likers ? ' / 扫描微博' : ''}时已触发 ${preCd} 次微博限流（已恢复）；继续抓取可能再次限流，建议稍后再试。`
        : '';
      // 确认框只写勾了的来源（两个都勾时与改动前逐字相同）
      const body = pick.follows && pick.likers
        ? `关注约 ${est.follows} 人；${postLine}。合计预计最多约 ${est.total} 人（去重前）。`
        : pick.likers ? `${postLine}（去重前）。不抓 TA 的关注。`
        : `只抓 TA 的关注，约 ${est.follows} 人。不抓微博的点赞者。`;
      const ok = confirm(`@${name || targetUid}：${body}开始抓取？${scanWarn}`);
      if (!ok) { sink.set('已取消'); return; }
      const record = buildSweepRecord(target, picked, startPath, pick);
      plan = record.sources;
      await sweepCallSafe('begin', { myUid: sweepIds.myUid, record });
    }
    // 冷却预算从确认后算起：确认前的冷却已在确认框里告知用户，由用户决定是否继续（降速仍沿用）
    const cdBase = cooldowns();
    const fetchCooldowns = () => cooldowns() - cdBase;

    // 串行逐个来源抓取（普通 / 续抓共用这一个循环）。sources 与抓取顺序一致：[关注, 第 1 条帖子, 第 2 条帖子, …]
    const posts = plan.filter((s) => s.kind === 'likers');
    const hasFollows = plan.some((s) => s.kind === 'follows');
    const sources = [];
    const attempted = [];  // 续抓记录用：尝试过的来源 { key, complete, error }；被限流 / 熔断 / 冷却预算截掉、没尝试的不进
    const failures = [];   // 非限流的接口错误（如关注列表仅粉丝可见 ok:0）：不吞，写进状态，继续下一个来源
    let cutAt = -1;        // 撞限流时第一条未抓的帖子下标（关注撞 = 0，第 i 条帖子撞 = i）；-1 = 没撞
    let failCut = -1;      // 连续失败熔断时，第一条未抓的帖子下标（0 起）；-1 = 没熔断
    let cdCut = -1;        // 累计冷却达 SWEEP_COOLDOWN_ABORT 时，第一条未抓的帖子下标（0 起）；-1 = 没截断
    const fetchedCount = () => sources.reduce((a, s) => a + s.fetched.ids.length, 0);

    let consecFails = 0;
    let pi = -1;           // 当前帖子在 posts 里的下标（关注不计）
    for (const s of plan) {
      if (cutAt >= 0 || failCut >= 0) break;
      const isFollows = s.kind === 'follows';
      const i = isFollows ? -1 : ++pi;
      if (!isFollows && fetchCooldowns() >= SWEEP_COOLDOWN_ABORT) { cdCut = i; break; }
      const what = isFollows ? ' TA 的关注' : `第 ${i + 1}/${posts.length} 条帖子的点赞者`;
      sink.set(`抓${what}…`);
      const fetchOpts = { shouldStop: stop, onCooldown, throttle: webThrottle, onProgress: (k, t) => sink.set(`抓${what}… ${k}/${t ?? '?'}`) };
      try {
        const fetched = isFollows
          ? await WB.paginate(WB.API_SPEC.following, { arg: targetUid, ...fetchOpts })
          : await WB.fetchPostLikers(s.mid, { max: core.LIMITS.LIKERS_DEFAULT_MAX, ...fetchOpts });
        // 看板任务 id 用 mblogid（likers:${mblogid}），与操作栏「点赞拉黑」同口径，同一条微博归同一个任务
        sources.push(isFollows
          ? { key: s.key, kind: 'follows', title: `${who} 的关注`, fetched }
          : { key: s.key, kind: 'likers', postId: s.mid, mblogid: s.mblogid || s.mid, title: `${who} 的一条微博`, fetched });
        attempted.push({ key: s.key, complete: !SWEEP_INCOMPLETE.has(fetched.endReason), error: false });
        // 中断可能落在抓取尾段而结果仍是 exhausted / max（m+web 合并满额会把 web 的 stopped 改写成 max），以 stop() 为准
        if (fetched.endReason === 'stopped' || stop()) { sink.set(stoppedMsg(fetchedCount())); return; }
        if (fetched.endReason === 'ratelimited') cutAt = i + 1;
        if (!isFollows) consecFails = 0;
      } catch (err) {
        if (stop()) { sink.set(stoppedMsg(fetchedCount())); return; }
        attempted.push({ key: s.key, complete: false, error: true });
        if (isFollows) { failures.push(`关注抓取失败：${err.message}`); continue; }
        failures.push(`第 ${i + 1} 条帖子（mid ${s.mid}）抓取失败：${err.message}`);
        if (++consecFails >= SWEEP_FAIL_ABORT && i + 1 < posts.length) failCut = i + 1;
      }
    }
    // 每次最多发一条 mark；stopAt = 已成功走完入队的前导组数（组 = 抓取成功的来源，与 sources / groups 一一对应）
    const markSweep = async (stopAt) => {
      const updates = sweepMarks(attempted, stopAt);
      if (updates.length) await sweepCallSafe('mark', { ...sweepIds, updates });
    };

    const notes = failures.length > SWEEP_FAIL_SHOW
      ? [...failures.slice(0, SWEEP_FAIL_SHOW), `另有 ${failures.length - SWEEP_FAIL_SHOW} 个来源抓取失败`]
      : [...failures];
    if (failCut >= 0) {
      notes.push(`连续 ${SWEEP_FAIL_ABORT} 条帖子抓取失败，已停止：有赞帖子第 ${failCut + 1} 条起未抓（共 ${posts.length} 条），可稍后重试补全`);
    }
    if (cdCut >= 0) {
      notes.push(`本次抓取已累计触发 ${fetchCooldowns()} 次微博限流，为保护账号已停止：有赞帖子第 ${cdCut + 1} 条起未抓（共 ${posts.length} 条），可稍后重试补全`);
    }
    if (cutAt >= 0 && cutAt < posts.length) {
      notes.push(`触发微博限流，有赞帖子第 ${cutAt + 1} 条起未抓（共 ${posts.length} 条），可稍后重试补全`);
    } else if (cutAt >= 0) {
      notes.push('最后一个来源抓取中途触发微博限流，只拿到一部分，可稍后重试补全');
    }
    const noteText = notes.length ? `；${notes.join('；')}` : '';

    const blocked = await loadBlockedSafe(myUid);
    // 兜底：中断落在读取已拉黑缓存期间（各来源抓完后的中断已在循环里按 stop() 处理）
    if (stop()) { sink.set(stoppedMsg(fetchedCount())); return; }
    const { reviewList, groups, stats } = mergeSweepSources(sources, whitelist, blocked);
    const excl = `已排除白名单 ${stats.inWl} 人${whitelistSourceNote(wlInfo)}` + (stats.inBlocked ? `、此前已拉黑 ${stats.inBlocked} 人` : '');
    const head = `共抓到 ${stats.fetchedTotal} 人次（去重后 ${stats.unique} 人），${excl}`;
    if (reviewList.length === 0) {
      await markSweep(groups.length);   // 抓完整了的来源全部记 done
      sink.set(`${head}，没有需要拉黑的对象${noteText}`);
      return;
    }

    sink.set(`${head}，等待人工审核 ${reviewList.length} 人…${noteText}`);
    // 只写待抓来源里有的部分：关注 + 帖子 / 只有帖子（没勾关注，或续抓时关注已抓完）/ 只有关注
    const subjWho = `${name ? '@' + name : '用户'}（UID ${targetUid}）的`;
    const subject = !posts.length ? `${subjWho}关注`
      : `${subjWho}${hasFollows ? '关注 + ' : ' '}${posts.length} 条有赞微博的点赞者`;
    const { confirmed, ids: finalIds } = await reviewModal(reviewList, { subject });
    if (!confirmed) { sink.set('已取消'); return; }

    // 按来源分组入队：每组只入用户保留的人，组被移空就不发；逐组串行，中途失败要说清哪些组已入队
    const keep = new Set(finalIds);
    let followsAdded = 0, postGroups = 0, postAdded = 0, dupes = 0, skipped = 0, lastReply = null;
    const doneGroups = [];
    sink.set(`正在加入队列 ${finalIds.length} 人…`);
    for (let k = 0; k < groups.length; k++) {
      const g = groups[k];
      const ids = g.ids.filter((id) => keep.has(id));
      if (!ids.length) continue;   // 组被移空：算已走完（不影响续抓判定）
      const s = g.source;
      const isFollows = s.kind === 'follows';
      const groupSubject = isFollows
        ? `${name ? '@' + name : '用户'}（UID ${targetUid}）的关注`
        : `UID ${targetUid} 的微博 ${s.mblogid}（mid ${s.postId}）的点赞者`;
      const task = buildTaskMeta({
        kind: isFollows ? 'follows' : 'likers', targetUid, targetName: name,
        postId: isFollows ? undefined : s.mblogid, fetched: s.fetched, inWl: g.inWl, inBlocked: g.inBlocked,
      });
      let reply;
      try {
        reply = await enqueueReviewedRaw(g.cleanList, ids, groupSubject, task);
      } catch (err) {
        const doneText = doneGroups.length ? `已入队：${doneGroups.join('、')}` : '此前各组均未入队';
        await markSweep(k);   // 第 k 组及之后的来源保持 pending，续抓时重抓
        sink.set(`❌ 入队中途失败（${isFollows ? '关注' : '帖子 mid ' + s.postId}）：${err.message}；${doneText}`);
        return;
      }
      const added = (reply && reply.added) || 0;
      dupes += (reply && reply.dupes) || 0;
      skipped += Number(reply && reply.skipped) || 0;
      lastReply = reply;
      if (isFollows) { followsAdded += added; doneGroups.push(`关注 ${added} 人`); }
      else { postGroups++; postAdded += added; doneGroups.push(`帖子 mid ${s.postId} ${added} 人`); }
    }
    // 括号里只列待抓来源里有的部分（没勾关注就不写「关注 0」）
    const parts = [hasFollows ? `关注 ${followsAdded}` : '', posts.length ? `帖子 ${postGroups} 条共 ${postAdded}` : ''].filter(Boolean).join('、');
    let msg = `已加入队列 ${followsAdded + postAdded} 人（${parts}）`
      + (dupes ? `，重复 ${dupes} 人` : '')
      + (skipped ? `，另有 ${skipped} 人之前失败过或账号不存在、不再拉` : '') + '，后台每秒拉黑 1 个';
    msg += pausedEnqueueNote(lastReply && lastReply.state);
    await markSweep(groups.length);
    sink.set(msg + noteText);
  }

  // ── 一键抓取的来源选项框（docs/superpowers/specs/2026-12-20-sweep-source-options-design.md §4.1）──
  // 纯函数。sel：{ follows, likers } 当前勾选（只认严格 true）。至少勾一个才能下一步；没勾点赞者时条数输入禁用。
  function sweepOptionsView(sel) {
    const follows = !!sel && sel.follows === true;
    const likers = !!sel && sel.likers === true;
    return { canNext: follows || likers, nDisabled: !likers };
  }

  // 点「一键抓取 TA 的受众」后先弹的选项框：两个勾选项 + 扫最近多少条。
  // ⚠️ 每次打开都是「关注不勾、点赞者勾」，不记上次的选择——要拉 TA 的关注必须每次自己勾上（2026-12-20 用户要求）。
  // resolve { confirmed, follows, likers, n }：n 是输入框原文，调用方过 resolveSweepN；取消 / ✕ 一律 confirmed:false。
  // opts.who：「@昵称」或「UID 123」，只进 textContent（昵称是外部数据）。
  // opts.resume：{ follows: bool, posts: number }——续抓样式：只列上次没抓完的来源（关注仍默认不勾），不问条数（n 恒为 ''）；
  // 没列出来的来源在结果里恒为 false。
  function showSweepOptionsModal(opts = {}) {
    return new Promise((resolve) => {
      let settled = false;
      const overlay = document.createElement('div');
      function settle(result) {
        if (settled) return;
        settled = true;
        overlay.remove();
        resolve(result);
      }
      const cancel = () => settle({ confirmed: false, follows: false, likers: false, n: '' });

      overlay.id = 'wb-sweep-options';
      overlay.style.cssText = ['position:fixed', 'inset:0', 'z-index:100000', 'background:rgba(0,0,0,.4)',
        'display:flex', 'align-items:center', 'justify-content:center'].join(';');

      const modal = document.createElement('div');
      modal.style.cssText = ['width:340px', 'display:flex', 'flex-direction:column',
        'background:#fff', 'border-radius:10px', 'box-shadow:0 8px 30px rgba(0,0,0,.25)',
        'font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif',
        'font-size:13px', 'color:#333'].join(';');

      const header = document.createElement('div');
      header.style.cssText = ['display:flex', 'justify-content:space-between', 'align-items:center',
        'padding:12px 14px', 'border-bottom:1px solid #eee', 'font-weight:600', 'font-size:14px'].join(';');
      const title = document.createElement('span');
      title.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-right:8px;';
      const rs = opts.resume && typeof opts.resume === 'object' ? opts.resume : null;
      const postsLeft = rs ? Math.max(0, Math.floor(Number(rs.posts)) || 0) : 0;
      const showFollows = rs ? rs.follows === true : true;
      const showLikers = rs ? postsLeft > 0 : true;
      title.textContent = `${rs ? '续抓' : '抓取'} ${opts.who || 'TA'} 的受众`;
      const closeBtn = document.createElement('button');
      closeBtn.id = 'wb-sweep-opt-close';
      closeBtn.textContent = '✕';
      closeBtn.style.cssText = 'border:none;background:none;cursor:pointer;font-size:15px;color:#888;padding:0;line-height:1;';
      closeBtn.addEventListener('click', cancel);
      header.append(title, closeBtn);

      const bodyEl = document.createElement('div');
      bodyEl.style.cssText = 'padding:12px 14px 6px;';
      const mkCheck = (id, text, checked) => {
        const row = document.createElement('label');
        row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:7px 0;cursor:pointer;font-size:13px;';
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.id = id;
        box.checked = checked;
        // 显式写出外观：站点的全局样式若给 input 设了 appearance:none / 隐藏，勾选框会看不见（审查用无头浏览器复现过）
        box.style.cssText = 'width:16px;height:16px;margin:0;flex-shrink:0;cursor:pointer;'
          + '-webkit-appearance:checkbox;appearance:auto;display:inline-block;opacity:1;position:static;';
        const span = document.createElement('span');
        span.textContent = text;
        row.append(box, span);
        return { row, box };
      };
      // 关注默认不勾，点赞者默认勾
      const follows = mkCheck('wb-sweep-opt-follows',
        `TA 的关注（${rs ? '上次没抓完，' : ''}最多约 ${likersMod.SWEEP.SOURCE_WALL} 人）`, false);
      const likers = mkCheck('wb-sweep-opt-likers', rs ? `剩下 ${postsLeft} 条微博的点赞者` : 'TA 最近微博的点赞者', true);

      const nRow = document.createElement('div');
      nRow.style.cssText = 'display:flex;align-items:center;gap:6px;padding:2px 0 8px 24px;font-size:12px;color:#666;';
      const nBefore = document.createElement('span');
      nBefore.textContent = '扫最近';
      const nInput = document.createElement('input');
      nInput.type = 'number';
      nInput.id = 'wb-sweep-opt-n';
      nInput.min = '1';
      nInput.max = String(likersMod.SWEEP.N_MAX);
      nInput.value = String(likersMod.SWEEP.N_DEFAULT);
      nInput.style.cssText = 'width:64px;padding:3px 6px;border:1px solid #ddd;border-radius:4px;font-size:12px;color:#333;background:#fff;';
      const nAfter = document.createElement('span');
      nAfter.textContent = `条微博（1–${likersMod.SWEEP.N_MAX}）`;
      nRow.append(nBefore, nInput, nAfter);

      const hint = document.createElement('div');
      hint.style.cssText = 'padding:6px 0 4px;font-size:12px;color:#999;line-height:1.5;';
      hint.textContent = rs ? '只列出上次没抓完的；TA 的关注要自己勾上才抓。' : '默认只抓点赞者；TA 的关注要自己勾上才抓。';
      // 续抓样式不问条数；没列出来的来源不进文档树，结果里恒为 false
      bodyEl.append(...[showFollows && follows.row, showLikers && likers.row, !rs && nRow, hint].filter(Boolean));

      const footer = document.createElement('div');
      footer.style.cssText = ['display:flex', 'gap:8px', 'padding:12px 14px', 'border-top:1px solid #eee'].join(';');
      const btnCss = (bg) => ['flex:1', 'background:' + bg, 'color:#fff', 'border:none', 'border-radius:6px',
        'padding:9px 0', 'cursor:pointer', 'font-size:13px', 'font-weight:600'].join(';');
      const cancelBtn = document.createElement('button');
      cancelBtn.id = 'wb-sweep-opt-cancel';
      cancelBtn.textContent = '取消';
      cancelBtn.style.cssText = btnCss('#999');
      cancelBtn.addEventListener('click', cancel);
      const nextBtn = document.createElement('button');
      nextBtn.id = 'wb-sweep-opt-next';
      nextBtn.textContent = '下一步';
      nextBtn.style.cssText = btnCss('#e6162d');
      footer.append(cancelBtn, nextBtn);

      const current = () => ({ follows: showFollows && follows.box.checked === true, likers: showLikers && likers.box.checked === true });
      function refresh() {
        const v = sweepOptionsView(current());
        nextBtn.disabled = !v.canNext;
        nextBtn.style.opacity = v.canNext ? '1' : '0.5';
        nextBtn.style.cursor = v.canNext ? 'pointer' : 'not-allowed';
        nInput.disabled = v.nDisabled;
        nRow.style.opacity = v.nDisabled ? '0.5' : '1';
      }
      follows.box.addEventListener('change', refresh);
      likers.box.addEventListener('change', refresh);
      nextBtn.addEventListener('click', () => {
        const sel = current();
        if (!sweepOptionsView(sel).canNext) return;   // 两个都没勾：不往下走（按钮此时本就是禁用的，这里是第二道）
        settle({ confirmed: true, follows: sel.follows, likers: sel.likers, n: rs ? '' : String(nInput.value == null ? '' : nInput.value) });
      });

      refresh();
      modal.append(header, bodyEl, footer);
      overlay.appendChild(modal);
      document.body.appendChild(overlay);
    });
  }

  // 面板「一键抓取 TA 的受众」点击后、myUid 已取到之后的部分：
  // 解析目标 → 自己主页中止 →（续抓直接走）→ 弹选项框勾选来源 → runProfileSweep。
  // onTarget(target)：解析成功后回调（面板用来刷新目标身份行）。抽出来便于单测选项框取消 / 自己主页。
  // opts.resume：续抓记录。只有解析出的 uid 与记录的 targetUid 一致（且还有 pending 来源）才续抓；否则走原流程。
  // 续抓时关注已抓完就不弹选项框，关注还没抓完则弹续抓样式的选项框（见函数体内注释）。
  // 选项框经 WB 取（浏览器里就是本文件的 showSweepOptionsModal，单测经 _setDeps 换桩）。它不阻塞页面（旧版是 prompt），
  // 开着的时候页面可能被前进 / 后退带走，所以开抓前复查路径（基准取在解析目标之前），变了就中止。
  async function runProfileSweepEntry(myUid, sink, shouldStop, onTarget, opts) {
    // 路径基准取在解析目标之前：从点击到开抓之间（解析目标、选项框开着）页面被带走，一律中止
    const curPath = () => (typeof location !== 'undefined' && location ? String(location.pathname || '') : '');
    const pathAtStart = curPath();
    sink.set('解析目标用户…');
    const target = await WB.resolveTargetUser();
    if (!target || !target.uid) { sink.set('❌ 无法解析目标用户，请刷新页面重试'); return; }
    if (typeof onTarget === 'function') onTarget(target);
    if (core.normalizeUid(target.uid) === core.normalizeUid(myUid)) { sink.set('❌ 这是你自己的主页，已中止'); return; }
    const resume = effectiveResume(target, opts);
    // 续抓且关注已经抓完：没有需要用户决定的事，直接续帖子（不弹框）。
    // 续抓但关注还没抓完：弹续抓样式的选项框（只列没抓完的来源，关注默认不勾）——旧版记录里的关注不是用户勾的。
    const left = resume ? resumePlan(resume).plan : [];
    const followsLeft = left.some((s) => s.kind === 'follows');
    let pick = { follows: false, likers: true };
    let n;
    if (!resume || followsLeft) {
      const who = target.screenName ? '@' + target.screenName : `UID ${target.uid}`;
      const modalOpts = resume
        ? { who, resume: { follows: true, posts: left.filter((s) => s.kind === 'likers').length } }
        : { who };
      const choice = await (WB.showSweepOptionsModal || showSweepOptionsModal)(modalOpts);
      if (!choice || choice.confirmed !== true) { sink.set('已取消'); return; }
      // 勾选字段缺失也按「没勾」算（显式带上两个键，不落到 normalizeSweepPick 的缺省上）；
      // 两个都没勾由 runProfileSweep 开头拦下（发任何请求之前），这里不重复判断
      pick = normalizeSweepPick({ follows: choice.follows, likers: choice.likers });
      n = choice.n;
    }
    if (curPath() !== pathAtStart) { sink.set('页面已跳转，已取消（请在目标主页重新点击）'); return; }
    if (resume) { await runProfileSweep(target, myUid, sink, shouldStop, undefined, { resume, pick }); return; }
    await runProfileSweep(target, myUid, sink, shouldStop, pick.likers ? likersMod.resolveSweepN(n) : undefined, { pick });
  }

  // ── §5 点赞拉黑：mblogid→数字mid → 抓取(带上限/中断) → 人工审核确认 → 入后台队列 ──
  async function runLikerBlock(mblogid, ownerUid, sink, runOpts = {}) {
    let stopFlag = false;
    const stopHint = sink.attachStop ? sink.attachStop(() => { stopFlag = true; }) : null;
    try {
      const myUid = WB.extractMyUid();
      if (!myUid) { sink.set('❌ 无法获取我的 UID，白名单不可用，已中止'); return; }

      sink.set('解析微博 mid…');
      let ownerName = '';   // 博主昵称：只用于看板任务标题，拿不到就用 UID
      const numericMid = await WB.resolveNumericMid(ownerUid, mblogid, {
        onOwner: (o) => { ownerName = (o && o.screenName) || ''; },
      });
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
      if (fetched.endReason === 'stopped') { sink.set(`已中断（已抓到 ${ids.length} 人，未加入队列）`); return; }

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
      const { confirmed, ids: finalIds } = await reviewModal(reviewList, { subject });
      if (!confirmed) { sink.set('已取消（仅抓取，未加入队列）'); return; }

      // 「中断」只管抓取阶段：入队前收起，入队后的拉黑由队列小条暂停
      if (stopHint) stopHint();
      sink.set(`正在加入队列 ${finalIds.length} 人…`);
      const task = buildTaskMeta({ kind: 'likers', targetUid: ownerUid, targetName: ownerName, postId: mblogid, fetched, inWl, inBlocked });
      sink.set(await enqueueReviewed(reviewList, finalIds, subject, task));
    } catch (err) {
      sink.set(`❌ ${err.message}`);
    } finally {
      if (stopHint) stopHint();
    }
  }

  // 右下角停靠栏：队列小条（#wb-queue-bar）在上、点赞状态条（#wb-liker-status）在下，纵向排列，永不重叠
  const DOCK_BOX_STYLE = ['max-width:280px', 'background:#fff', 'border:1px solid #ddd', 'border-radius:8px',
    'box-shadow:0 4px 16px rgba(0,0,0,.15)', 'padding:10px 12px',
    'font:13px/1.5 -apple-system,"PingFang SC",sans-serif', 'color:#333', 'box-sizing:border-box'].join(';');
  function getDock() {
    let dock = document.getElementById('wb-dock');
    if (!dock) {
      dock = document.createElement('div');
      dock.id = 'wb-dock';
      dock.style.cssText = ['position:fixed', 'right:20px', 'bottom:20px', 'z-index:99999', 'display:flex',
        'flex-direction:column', 'align-items:flex-end', 'gap:8px'].join(';');
      document.body.appendChild(dock);
    }
    return dock;
  }

  // 轻量浮动状态条（点赞按钮触发时显示在右下角），提供 set() 与中断
  function makeFloatingSink() {
    let box = document.getElementById('wb-liker-status');
    if (!box) {
      box = document.createElement('div');
      box.id = 'wb-liker-status';
      box.style.cssText = DOCK_BOX_STYLE;
      getDock().appendChild(box);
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
  // 点"加入队列"时 resolve 用户最终保留的 uid 列表（调用方把它们入后台拉黑队列）；点"取消"或✕一律
  // resolve confirmed:false，调用方必须整体中止，不能只入队一部分。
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
        title.textContent = `确认加入拉黑队列（${list.length} 人）`;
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
        confirmBtn.textContent = list.length > 0 ? `加入队列（${list.length}）` : '无可拉黑对象';
        confirmBtn.disabled = list.length === 0;
        confirmBtn.style.opacity = list.length === 0 ? '0.5' : '1';
        confirmBtn.style.cursor = list.length === 0 ? 'not-allowed' : 'pointer';
      }

      render();
      modal.append(header, subjectEl, listEl, footer);
      overlay.appendChild(modal);
      document.body.appendChild(overlay);
    });
  }

  // ── 后台拉黑队列小条：所有微博页面右下角常驻，每 2 秒经后台 get 刷新（页面隐藏时跳过）──
  const QUEUE_BAR_POLL_MS = 2000;
  const QUEUE_BTN_TEXT = { pause: '暂停', resume: '继续', clear: '清空', requeue: '失败的重新入队', hold: '停止自动重试' };
  const QUEUE_BTN_OP = { pause: 'pause', resume: 'resume', clear: 'clear', requeue: 'requeueFailed', hold: 'pause' };
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const RING_R = 18;
  const RING_C = 2 * Math.PI * RING_R;
  const QUEUE_TONE_COLOR = { blue: '#2F5BEA', amber: '#E8A93A', red: '#D64545', gray: '#9AA3B2' };
  // 环的颜色与字号（纯函数，便于单测）：弧被隐藏（0% / null）时，中心文字与底环仍带 tone 色，颜色提示不丢
  function queueBarStyle(view) {
    const v = view || {};
    const c = hasOwn(QUEUE_TONE_COLOR, v.tone) ? QUEUE_TONE_COLOR[v.tone] : QUEUE_TONE_COLOR.gray;
    const n = parseInt(c.slice(1), 16);
    const track = `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},0.2)`;
    const showArc = typeof v.percent === 'number' && v.percent >= 1;
    return { arc: c, track, text: c, fontSize: v.percent === 100 ? 10 : 11, showArc };   // 「100%」四个字符用小一号，不碰环
  }
  // 按钮分量：暂停 / 继续实心蓝；失败的重新入队、停止自动重试（hold，次要操作）蓝描边；清空灰描边、最不显眼
  function queueButtonKind(kind) {
    if (kind === 'pause' || kind === 'resume') return 'primary';
    if (kind === 'clear') return 'muted';
    return 'outline';
  }
  const QUEUE_BTN_STYLE = {
    primary: 'border:1px solid #2F5BEA;background:#2F5BEA;color:#fff;',
    outline: 'border:1px solid #2F5BEA;background:#fff;color:#2F5BEA;',
    muted: 'border:1px solid #C9CED8;background:#fff;color:#7A8394;',
  };
  let queueBarRefresh = null;
  function refreshQueueBar() { if (queueBarRefresh) queueBarRefresh(); }

  function mountQueueBar() {
    if (document.getElementById('wb-queue-bar')) return;
    const bar = document.createElement('div');
    bar.id = 'wb-queue-bar';
    bar.style.cssText = DOCK_BOX_STYLE;
    bar.style.display = 'none';
    // 左侧 44px 进度环（本批进度，queueBarView）：节点只建一次，render 只改属性；
    // 过渡只用内联 transition，不往微博页面注入 <style>（spec §5.3）
    const top = document.createElement('div');
    top.style.cssText = 'display:flex;align-items:center;gap:10px;';
    const ring = document.createElementNS(SVG_NS, 'svg');
    ring.setAttribute('width', '44');
    ring.setAttribute('height', '44');
    ring.setAttribute('viewBox', '0 0 44 44');
    ring.style.cssText = 'display:block;flex:none;overflow:visible;';
    const ringTrack = document.createElementNS(SVG_NS, 'circle');
    const ringArc = document.createElementNS(SVG_NS, 'circle');
    for (const c of [ringTrack, ringArc]) {
      c.setAttribute('cx', '22');
      c.setAttribute('cy', '22');
      c.setAttribute('r', String(RING_R));
      c.setAttribute('fill', 'none');
      c.setAttribute('stroke-width', '4');
    }
    ringTrack.setAttribute('stroke', '#EEF0F4');
    ringArc.setAttribute('stroke-linecap', 'round');
    ringArc.setAttribute('stroke-dasharray', String(RING_C));
    ringArc.setAttribute('stroke-dashoffset', String(RING_C));
    ringArc.setAttribute('transform', 'rotate(-90 22 22)');   // 从 12 点方向起画
    ringArc.style.transition = 'stroke-dashoffset .6s';
    const ringText = document.createElementNS(SVG_NS, 'text');
    ringText.setAttribute('x', '22');
    ringText.setAttribute('y', '22');
    ringText.setAttribute('text-anchor', 'middle');
    ringText.setAttribute('dominant-baseline', 'central');
    ringText.setAttribute('font-size', '11');
    ringText.setAttribute('font-weight', '600');
    ringText.setAttribute('fill', '#333');
    ring.append(ringTrack, ringArc, ringText);
    const textCol = document.createElement('div');
    textCol.style.cssText = 'flex:1;min-width:0;';
    const l1 = document.createElement('div');
    l1.style.cssText = 'font-weight:600;';
    const l2 = document.createElement('div');
    l2.style.cssText = 'font-size:12px;color:#666;margin-top:2px;word-break:break-all;';
    textCol.append(l1, l2);
    top.append(ring, textCol);
    const btnRow = document.createElement('div');
    btnRow.style.cssText = 'margin-top:8px;display:flex;gap:5px;flex-wrap:wrap;align-items:center;';   // 换行仅作兜底
    bar.append(top, btnRow);
    getDock().prepend(bar);

    // 「看板」：内容脚本不能直接开扩展页面，请后台代开（wb-open-dashboard，后台只接受微博页面发来）
    const dashBtn = document.createElement('button');
    dashBtn.textContent = '看板';
    dashBtn.title = '打开拉黑任务看板（按任务看进度）';
    dashBtn.style.cssText = 'border:none;background:none;color:#1E5EC8;padding:3px 4px;cursor:pointer;font-size:12px;'
      + 'text-decoration:underline;margin-left:auto;';
    // 打开失败的提示保留 DASH_ERR_MS：否则 2 秒一次的 refresh → render 会马上用 line2 盖掉它
    const DASH_ERR_MS = 10000;
    let dashErr = '', dashErrUntil = 0;
    function showDashErr(text) { dashErr = text; dashErrUntil = Date.now() + DASH_ERR_MS; l2.textContent = text; }
    dashBtn.addEventListener('click', () => {
      try {
        chrome.runtime.sendMessage({ type: 'wb-open-dashboard' }, (r) => {
          const le = chrome.runtime.lastError;
          if (le || !r || r.error) showDashErr(`❌ 打开看板失败：${(le && le.message) || (r && r.error) || '后台无回复'}`);
        });
      } catch (e) {
        showDashErr('❌ 打开看板失败（扩展可能已重载，请刷新页面）');
      }
    });

    let lastState = null;
    let busy = false;
    function render(state) {
      lastState = state;
      if (!queueBarVisible(state)) { bar.style.display = 'none'; return; }
      const d = describeQueue(state);
      const v = queueBarView(state);
      const st = queueBarStyle(v);
      const pct = v.percent === null ? 0 : v.percent;
      ringTrack.setAttribute('stroke', st.track);
      ringArc.setAttribute('stroke', st.arc);
      ringArc.setAttribute('stroke-dashoffset', String(RING_C * (1 - pct / 100)));
      ringArc.style.opacity = st.showArc ? '1' : '0';   // 0% 时圆头线帽会留一个点，直接隐藏
      ringText.setAttribute('fill', st.text);
      ringText.setAttribute('font-size', String(st.fontSize));
      ringText.textContent = v.percent === null ? '' : `${v.percent}%`;
      l1.textContent = v.title;
      l2.textContent = (dashErr && Date.now() < dashErrUntil) ? dashErr
        : (v.source ? `${v.source} · ${d.line2}` : d.line2);
      btnRow.innerHTML = '';
      for (const kind of d.buttons) {
        const b = document.createElement('button');
        b.textContent = QUEUE_BTN_TEXT[kind];
        // 圆角 8px 描边按钮，分量见 queueButtonKind；padding 收到 3px 10px，最宽一行（继续+清空+失败的重新入队+看板）放得进 256px
        b.style.cssText = QUEUE_BTN_STYLE[queueButtonKind(kind)]
          + 'border-radius:8px;padding:3px 10px;cursor:pointer;font-size:12px;line-height:1.5;font-family:inherit;';
        b.addEventListener('click', () => act(kind));
        btnRow.appendChild(b);
      }
      btnRow.appendChild(dashBtn);   // 「看板」文字按钮始终在按钮行末尾
      bar.style.display = 'block';
    }
    async function refresh() {
      if (busy) return;
      try { render((await WB.queueCall('get')).state); }
      catch (e) { bar.style.display = 'none'; }   // 后台不可达 / 取不到我的 UID：不显示，不报错刷屏
    }
    async function act(kind) {
      if (busy) return;
      if (kind === 'clear' && !confirm(clearConfirmText(lastState))) return;
      busy = true;
      try {
        const r = await WB.queueCall(QUEUE_BTN_OP[kind]);
        if (r.persistError) WB.warn && WB.warn('队列状态写入存储失败（本次已生效，刷新页面后可能恢复原状）', r.persistError);
        busy = false;
        render(r.state);
        // 继续 / 失败重新入队后队列可能变回运行中：本标签页立即尝试接手，不等 10 秒轮询
        if (kind === 'resume' || kind === 'requeue') WB.maybeRunQueue();
      } catch (e) {
        busy = false;
        l2.textContent = `❌ ${e.message}`;
      }
    }
    queueBarRefresh = refresh;
    refresh();
    setInterval(() => { if (!document.hidden) refresh(); }, QUEUE_BAR_POLL_MS);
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

  // 仅供单测：Node 里 root 是孤立对象，拿不到 queuerunner.js 的 queueCall 等，经此注入；返回还原函数
  function _setDeps(deps) {
    const prev = {};
    for (const k of Object.keys(deps)) { prev[k] = WB[k]; WB[k] = deps[k]; }
    return () => { for (const k of Object.keys(prev)) WB[k] = prev[k]; };
  }

  const api = { mountPanel, isProfilePage, mountLikerButtons, runLikerBlock, runFollowBlock, resolveLikerMax,
    buildReviewList, removeFromReviewList, showBlockReviewModal, isSupportedHost, fetchNote,
    describeQueue, queueBarView, queueBarStyle, queueButtonKind, queueBarVisible, clearConfirmText, describeEnqueue, pausedEnqueueNote, mountQueueBar, refreshQueueBar,
    whitelistSourceNote, buildTaskMeta, enqueueReviewed, mergeSweepSources, runProfileSweep, runProfileSweepEntry, normalizeSweepPick,
    sweepOptionsView, showSweepOptionsModal,
    sweepCall, buildSweepRecord, sweepMarks, findSweepRecord, sweepButtonState, resolveSweepStart };
  // _setDeps 与按钮文案 / 操作表只给单测（核对 describeQueue 给出的每种按钮都有文案和操作，含 main 的 hold）
  if (typeof module !== 'undefined' && module.exports) module.exports = { ...api, _setDeps, QUEUE_BTN_TEXT, QUEUE_BTN_OP };
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
