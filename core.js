'use strict';
(function (root) {
  const RATE = { PAGE_MS: 800, BLOCK_MS: 1500 };
  const LIMITS = {
    LIKERS_DEFAULT_MAX: 500, BLOCK_WARN_THRESHOLD: 200,
    // 白名单构建（拉自己的关注）没有平台墙兜底，理论上可翻到关注数全部——这是绝不能是 Infinity 的
    // 最后一道防线，正常用户不会触及，纯粹是兜底上限。
    WHITELIST_MAX: 20000,
    // 用户在 prompt() 里可输入任意大的数字作为点赞者抓取上限，这里是硬 clamp 上限。
    LIKERS_HARD_MAX: 2000,
    // paginate 的绝对页数硬顶：不依赖 max 参数、不依赖"整页零新增"判据的独立第二层保护，
    // 防止服务端返回异常数据（比如每页都返回看似新的 id）导致无限翻页。
    PAGINATE_HARD_PAGE_CAP: 2000,
    // 服务端强制每页 20 条：count=50/100/200 每页仍只返回 20（docs/observations.md A.6.2 #3）。
    PAGE_SIZE: 20,
    // 非本人关注列表第 11 页起被墙（第 11 页到倒数第二页恒为空，A.6.2 #1）。
    WALL_PAGES: 10,
  };

  // 拉黑 POST 的速度档位（A.6.5：4 并发零间隔 ≈11 次/秒无 418；但不同新 uid 是否另有频控未测，故留余量）。
  const SPEED_PRESETS = {
    safe: { concurrency: 1, minIntervalMs: 1000 },
    normal: { concurrency: 4, minIntervalMs: 150 },
    fast: { concurrency: 6, minIntervalMs: 60 },
  };
  // 抓列表 GET 的节奏（A.6.4：单线程约 300 次 GET / 5 分钟就会 418）。
  const FETCH_PACING = { concurrency: 3, minIntervalMs: 250 };
  // 418 冷却，按 docs/observations.md A.6.4 实测校准：限流开始后第 60s、120s 仍 418，第 182s 恢复 200。
  // 故首次冷却直接 180s（旧值 60s 必然再撞一次 418、白白多算一轮冷却），指数退避 180s→360s，
  // 最多连续 2 次，最坏约 9 分钟后放弃（返回已抓部分 / 计失败）。
  const COOLDOWN = { baseMs: 180000, maxCooldowns: 2 };

  // 后台队列整体性暂停的自动重试（2026-12-19）。常量与小条/看板文案放在 core.js：内容脚本、后台、看板页都加载它，
  // queue.js（状态机）、ui.js（小条）、dashview.js（看板）共用，避免三处各写一份走样。
  const AUTO_RETRY = {
    delaysMs: [10 * 60 * 1000, 30 * 60 * 1000, 60 * 60 * 1000],   // 连续第 1/2/3 次自动重试前的等待
    codes: ['ratelimited', 'fails', 'whitelist'],                 // 只有这三种暂停会自动重试
    dailyMax: 6,                                                  // 24 小时内最多自动恢复几次（不管中间有没有成功）
  };
  // 整体性故障保险：连续这么多个人拉黑失败、中间没人成功才自动暂停（queue.js 判定；ui.js / dashview.js 的暂停文案同源）。
  // 2026-12-20 用户嫌 10 太小（「失败的阈值太小了，动不动就会失败」），调到 30——代价是真出整体性故障时多白发 20 个请求。
  const QUEUE_FAIL_STREAK = 30;
  // 暂停说明里关于自动重试的那一句（拼在暂停原因后面）；没有相关信息返回 ''。
  function queueRetryNote(pause, autoRetries) {
    const p = pause || {};
    if (p.held) return '；已停止自动重试，点继续才会恢复';
    if (Number.isFinite(p.retryAt) && AUTO_RETRY.codes.includes(p.code)) {
      const d = new Date(p.retryAt);
      const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      const nextDay = Number.isFinite(p.at) && new Date(p.at).toDateString() !== d.toDateString();
      const nth = Math.min((Number(autoRetries) || 0) + 1, AUTO_RETRY.delaysMs.length);
      return `；${nextDay ? '次日 ' : ''}${hhmm} 自动重试（第 ${nth}/${AUTO_RETRY.delaysMs.length} 次）`;
    }
    if (p.exhausted) return '；自动重试次数已用完，请检查后手动点继续';
    return '';
  }
  const queueRetryPending = (pause) => !!(pause && !pause.held && Number.isFinite(pause.retryAt) && AUTO_RETRY.codes.includes(pause.code));

  // 平台限流（HTTP 418，A.6.4）。throttle 据 code 识别并冷却重试。
  class RateLimitedError extends Error {
    constructor(message, status) {
      super(message || `接口限流 HTTP ${status != null ? status : 418}`);
      this.name = 'RateLimitedError';
      this.code = 'RATE_LIMITED';
      this.status = status != null ? status : 418;
    }
  }

  // 用户点了停止（shouldStop() 为真）时中断排队/冷却等待。
  class StoppedError extends Error {
    constructor(message) {
      super(message || '已停止');
      this.name = 'StoppedError';
      this.code = 'STOPPED';
    }
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function getXsrfToken(cookieStr) {
    const src = cookieStr != null
      ? cookieStr
      : (typeof document !== 'undefined' ? document.cookie : '');
    const m = src.match(/(?:^|;\s*)XSRF-TOKEN=([^;]+)/);
    return m ? decodeURIComponent(m[1]) : '';
  }

  function normalizeUid(uid) {
    if (uid == null) return '';
    return String(uid).trim();
  }

  function log(...args) { console.log('[WB]', ...args); }
  function warn(...args) { console.warn('[WB]', ...args); }

  // ── 节流器 ────────────────────────────────────────────────
  // 契约见 docs/superpowers/plans/2026-12-18-speed-completeness-namepage.md「createThrottle」。
  // - 并发上限 + 全局最小启动间隔；
  // - fn 抛 RATE_LIMITED（HTTP 418，A.6.4）→ 全局冷却后重试同一个 fn，冷却后乘性降速且不回升；
  // - 连续冷却（中间无任何成功）超过 maxCooldowns → reject 原错误；
  // - 冷却/排队等待均可被 shouldStop() 中断（StoppedError）。
  function createThrottle(opts = {}) {
    let concurrency = Math.max(1, Math.floor(opts.concurrency || 1));
    let minIntervalMs = Math.max(0, opts.minIntervalMs || 0);
    const cooldownBaseMs = opts.cooldownBaseMs != null ? opts.cooldownBaseMs : COOLDOWN.baseMs;
    const maxCooldowns = opts.maxCooldowns != null ? opts.maxCooldowns : COOLDOWN.maxCooldowns;
    const shouldStop = opts.shouldStop || (() => false);
    const onCooldown = opts.onCooldown || (() => {});
    const doSleep = opts.sleep || sleep;
    const now = opts.now || Date.now;

    let active = 0;
    let lastStart = -Infinity;
    let consecutive = 0;     // 连续冷却次数（任一 fn 成功即清零）
    let totalCooldowns = 0;  // 本 throttle 生命周期内累计冷却次数（snapshot 用）
    let epoch = 0;           // 每开始一次冷却 +1；用于识别"冷却开始前就已发出的请求"返回的 418
    let cooldownPromise = null;
    let releaseWaiters = [];

    function release() {
      active--;
      const ws = releaseWaiters;
      releaseWaiters = [];
      for (const w of ws) w();
    }

    // 先来先启动（FIFO）：只有队头去检查 停止/冷却/并发/间隔，其余排队者等轮到自己。
    // 不排队的话，多个等间隔的任务醒来抢同一个启动时机，先提交的任务可能被一直插队（饿死），
    // paginate 按页号顺序提交、指望低页先抓就落空了。
    const queue = [];
    function wakeHead() {
      if (queue.length && queue[0].wake) { const w = queue[0].wake; queue[0].wake = null; w(); }
    }

    async function acquire() {
      const ticket = { wake: null };
      queue.push(ticket);
      try {
        while (queue[0] !== ticket) await new Promise((resolve) => { ticket.wake = resolve; });
        while (true) {
          if (shouldStop()) throw new StoppedError();
          if (cooldownPromise) { await cooldownPromise; continue; }
          if (active >= concurrency) {
            await new Promise((resolve) => releaseWaiters.push(resolve));
            continue;
          }
          const wait = lastStart + minIntervalMs - now();
          if (wait > 0) { await doSleep(Math.min(wait, 1000)); continue; }
          active++;
          lastStart = now();
          return;
        }
      } finally {
        queue.splice(queue.indexOf(ticket), 1);
        wakeHead();
      }
    }

    function startCooldown() {
      consecutive++;
      totalCooldowns++;
      epoch++;
      const ms = cooldownBaseMs * Math.pow(2, consecutive - 1);
      const nth = consecutive;
      warn(`触发限流，第 ${nth} 次冷却 ${ms}ms`);
      try { onCooldown(ms, nth); } catch (e) { warn('onCooldown 回调异常', e); }
      cooldownPromise = (async () => {
        try {
          let remaining = ms;
          while (remaining > 0) {
            if (shouldStop()) throw new StoppedError();
            const slice = Math.min(1000, remaining);
            await doSleep(slice);
            remaining -= slice;
          }
          // 乘性降速，本 throttle 生命周期内不回升
          minIntervalMs *= 2;
          concurrency = Math.max(1, Math.floor(concurrency / 2));
        } finally {
          cooldownPromise = null;
        }
      })();
      return cooldownPromise;
    }

    async function run(fn) {
      while (true) {
        await acquire();
        const startEpoch = epoch;
        let result;
        try {
          result = await fn();
        } catch (err) {
          release();
          if (!(err && err.code === 'RATE_LIMITED')) throw err;
          if (cooldownPromise) { await cooldownPromise; continue; }   // 已有冷却在进行：一起等
          if (startEpoch !== epoch) continue;                        // 本请求发出后已冷却过一轮：直接重试
          if (consecutive >= maxCooldowns) throw err;                // 连续冷却超限：放弃
          await startCooldown();
          continue;
        }
        release();
        consecutive = 0;
        return result;
      }
    }

    function snapshot() {
      return { concurrency, minIntervalMs, cooldowns: totalCooldowns };
    }

    return { run, snapshot };
  }

  // ── 接口层 ────────────────────────────────────────────────
  const ORIGIN = 'https://weibo.com';

  // 请求头以 docs/observations.md A.2/A.5 实测为准；下方为现站实测默认值（无 MWeibo-Pwa）
  const GET_HEADERS = {
    'X-Requested-With': 'XMLHttpRequest',
    'Accept': 'application/json, text/plain, */*',
  };

  async function weiboGet(path) {
    const res = await fetch(ORIGIN + path, { credentials: 'include', headers: GET_HEADERS });
    const text = await res.text();
    // 418 = 平台限流（A.6.4），必须在 !res.ok 通用分支之前识别，交给 throttle 冷却重试。
    if (res.status === 418) {
      warn('weiboGet 触发限流 HTTP 418', path);
      throw new RateLimitedError('接口限流 HTTP 418，请稍后再试', 418);
    }
    if (!res.ok) {
      warn('weiboGet HTTP错误', path, 'status:', res.status, 'first200:', text.slice(0, 200));
      throw new Error(`接口返回 HTTP ${res.status}`);
    }
    let json;
    try {
      json = JSON.parse(text);
    } catch (e) {
      warn('weiboGet 非JSON（HTML回退？）', path, 'first200:', text.slice(0, 200));
      throw new Error('接口返回非JSON，可能未登录或被限流');
    }
    // 2026-07-20 真机实测发现：目标账号设置"仅粉丝可见完整关注列表"时，
    // /ajax/friendships/friends 返回 HTTP 200，但 body 是 {ok:0, msg:"...", ...}，
    // 不是 {users:[...], total_number:N} 的正常列表形状。paginate() 原先把 resp.users
    // 取不到时一律当"空列表"处理，导致这种权限错误被静默吞掉、UI 显示"完成：成功0"
    // 这种具有误导性的假成功（详见 docs/observations.md A.2）。ok===0 是明确的接口级错误，
    // 必须在这里就抛出，不能留给上层当空列表处理。
    if (json && json.ok === 0) {
      warn('weiboGet 接口级错误（ok:0）', path, 'msg:', json.msg);
      // 响应体挂在 err.body 上：blocker.checkGone 靠它认"资料页打不开"的账号（A.6.10：ok:0 + error_type:link + url 指向 /sorry）
      const err = new Error(json.msg || '接口返回错误（ok:0）');
      err.body = json;
      throw err;
    }
    return json;
  }

  // m.weibo.cn 通道（docs/observations.md A.6.6）：内容脚本经 chrome.runtime.sendMessage 让 background.js 代理请求。
  // 错误契约与 weiboGet 一致：418 → RateLimitedError；非 200 / 非 JSON / ok:0 / 通道不可用 → 普通 Error。
  function mGet(path) {
    return new Promise((resolve, reject) => {
      const rt = (typeof chrome !== 'undefined' && chrome && chrome.runtime && chrome.runtime.sendMessage) ? chrome.runtime : null;
      if (!rt) { reject(new Error('m.weibo.cn 通道不可用（无 chrome.runtime）')); return; }
      try {
        rt.sendMessage({ type: 'wb-mget', path }, (resp) => {
          const lastErr = rt.lastError;
          if (lastErr || !resp) { reject(new Error(`m.weibo.cn 通道无响应${lastErr ? '：' + lastErr.message : ''}`)); return; }
          if (resp.error) { reject(new Error(`m.weibo.cn 通道错误：${resp.error}`)); return; }
          if (resp.status === 418) { warn('mGet 触发限流 HTTP 418', path); reject(new RateLimitedError('m.weibo.cn 限流 HTTP 418', 418)); return; }
          if (resp.status !== 200) { reject(new Error(`m.weibo.cn 返回 HTTP ${resp.status}`)); return; }
          let json;
          try { json = JSON.parse(resp.text); } catch (e) { reject(new Error('m.weibo.cn 返回非JSON')); return; }
          if (json && json.ok === 0) { reject(new Error(json.msg || 'm.weibo.cn 接口返回错误（ok:0）')); return; }
          resolve(json);
        });
      } catch (e) {
        // 扩展重载后旧页面里的内容脚本会抛 "Extension context invalidated"
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  async function weiboPost(path, bodyObj) {
    let res, text;
    try {
      res = await fetch(ORIGIN + path, {
        method: 'POST', credentials: 'include',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-XSRF-TOKEN': getXsrfToken(),
          'X-Requested-With': 'XMLHttpRequest',
          'client-version': '3.0.0',
        },
        body: new URLSearchParams(bodyObj).toString(),
      });
      text = await res.text();
    } catch (e) {
      // fetch 被拒绝（断网、DNS、连接被掐）或读响应体时中断：压根没拿到微博的答复，打 code=NO_RESPONSE。
      // 这和"微博答复了但不成功"（下面的 HTTP 错误 / 非 JSON）不是一回事：后者队列直接记失败，前者排到队尾再试 1 次。
      warn('weiboPost 没收到回应', path, e && e.message);
      const err = new Error(`没收到微博的回应（${(e && e.message) || e}）`);
      err.code = 'NO_RESPONSE';
      throw err;
    }
    // 418 = 平台限流（A.6.4），必须在 !res.ok 通用分支之前识别，交给 throttle 冷却重试。
    if (res.status === 418) {
      warn('weiboPost 触发限流 HTTP 418', path);
      throw new RateLimitedError('接口限流 HTTP 418，请稍后再试', 418);
    }
    if (!res.ok) {
      warn('weiboPost HTTP错误', path, 'status:', res.status, 'first200:', text.slice(0, 200));
      // 响应体里若有文案就带上（2026-12-20 真机：只有「接口返回 HTTP 400」，看不出微博到底说了什么）
      let said = '';
      try {
        const j = JSON.parse(text);
        const m = j && (j.msg || j.message);
        if (typeof m === 'string') said = m.trim().slice(0, 60);
      } catch (_) { /* 不是 JSON：只报状态码 */ }
      // 状态码挂在 err.status 上：blocker.js 靠它认"针对这个人的拒绝"（目前只认实测过的 400，A.6.10）
      const err = new Error(`接口返回 HTTP ${res.status}` + (said ? `：${said}` : ''));
      err.status = res.status;
      throw err;
    }
    try {
      return JSON.parse(text);
    } catch (e) {
      warn('weiboPost 非JSON', path, 'first200:', text.slice(0, 200));
      throw new Error('拉黑接口返回非JSON，可能被限流或XSRF失效');
    }
  }

  // API_SPEC：全部字段照抄 docs/observations.md 实测结果（2026-07-19 实测，见 A.2/A.3）。
  // following：cursor query 参数已实测确认被服务端忽略（cursor=0 与 cursor=20 返回完全相同的第1页数据），
  // 真正生效的是 page 参数（page=1/2/3 各自返回不同用户）——因此 pageMode 定死为 'page'，不留 cursor 分支。
  const API_SPEC = {
    following: {
      url: (page, uid) => `/ajax/friendships/friends?uid=${uid}&count=20&page=${page}`,
      pageMode: 'page',
      initial: 1,
      list: (r) => (r && r.users) || [],           // 响应是扁平结构，实测 r.data 恒为 undefined
      uid: (u) => u.id,
      label: (u) => u.screen_name || '',            // 显示名，字段来自 docs/observations.md A.2 实测（resp.users[].screen_name）
      total: (r) => r && r.total_number,
      next: () => null,                             // page 模式不使用；cursor 字段虽存在于响应但服务端不认输入
    },
    postLikers: {
      // 实测确认：不是 attitude=heart，是 attitude_type=0 + attitude_enable=1（从前端 bundle 反查得到）
      url: (page, mid) => `/ajax/statuses/likeShow?id=${mid}&attitude_type=0&attitude_enable=1&count=20&page=${page}`,
      pageMode: 'page',
      initial: 1,
      list: (r) => (r && r.data) || [],             // 响应 { ok, data:[...], total_number }，data 直接是数组
      uid: (u) => (u && u.user ? u.user.id : null),  // 每条记录的 uid 嵌在 .user 下；单条缺 user 只跳过该条，不让整页抛错
      total: (r) => r && r.total_number,
      noLeakProbe: true,                             // A.6.3：391/315 赞帖子第 11–30 页全空，无最后一页漏出
      next: () => null,
      // 显示名：docs/observations.md A.6.3（2026-12-18 真机）已实测 resp.data[].user.screen_name 存在。
      label: (u) => (u && u.user && u.user.screen_name) || '',
    },
    // m.weibo.cn 点赞列表（docs/observations.md A.6.6，2026-12-18 真机）：每页 50 条、page 5 起空（墙 ~200，与 weibo.com 同一批人同序），
    // 匿名可用；weibo.com 整站 418 时它不受影响。经 background.js 代理（mGet）。
    postLikersM: {
      host: 'm',
      url: (page, mid) => `/api/attitudes/show?id=${mid}&page=${page}`,
      pageMode: 'page',
      initial: 1,
      pageSize: 50,
      wallPages: 4,
      list: (r) => (r && r.data && Array.isArray(r.data.data) ? r.data.data : []),
      uid: (u) => (u && u.user ? u.user.id : null),
      total: (r) => r && r.data && r.data.total_number,
      noLeakProbe: true,                             // A.6.6：291 赞帖子 p5–p8 全空（含 ceil(total/50)=6），无漏出
      next: () => null,
      label: (u) => (u && u.user && u.user.screen_name) || '',
    },
    // 博主微博列表 mymblog（docs/observations.md A.6.8，2026-12-19 真机）：page 参数直接翻页，每页约 20–27 条，
    // 列表在 resp.data.list。⚠️ 列表混有 TA 赞过的别人的帖子（user.id 不是博主），使用方必须按 user.id 过滤
    // （likers.js 的 pickPosts）。不走 paginate：按"本人帖条数"停，不按人头去重。
    userPosts: {
      url: (page, uid) => `/ajax/statuses/mymblog?uid=${uid}&page=${page}&feature=0`,
      list: (r) => (r && r.data && Array.isArray(r.data.list)) ? r.data.list : [],
    },
    // commentLikers 已砍：/ajax/comments/attitudes、/ajax/comments/likeShow、/ajax/comments/like
    // 实测均 404，前端 bundle 亦无任何调用点，见 docs/observations.md A.4。
  };

  async function paginate(spec, opts = {}) {
    if (spec.pageMode === 'page') return paginatePages(spec, opts);
    return paginateSequential(spec, opts);
  }

  // 页号区间。上界先截到 PAGINATE_HARD_PAGE_CAP 再生成——total_number 实测见过 4e8 这种异常值，
  // 不截断会生成上亿长的数组（第二轮审查 A：堆涨 807MB）。超出硬顶的页本来也不会抓。
  function rangeInclusive(a, b) {
    const end = Math.min(b, LIMITS.PAGINATE_HARD_PAGE_CAP);
    const out = [];
    for (let i = a; i <= end; i++) out.push(i);
    return out;
  }

  // 页模式新策略（docs/observations.md A.6.2，契约见 2026-12-18 设计文档）：
  //  1. 先抓第 1 页拿 total；total 缺失则退回逐页顺序（遇空页 / 整页零新增即止）。
  //  2. lastPage = ceil(total/PAGE_SIZE)，经 throttle 并发抓 2..min(lastPage, WALL_PAGES)，
  //     lastPage > WALL_PAGES 时把第 WALL_PAGES+1 页一起抓（用来判断有没有墙）。
  //  3. 第 WALL_PAGES+1 页非空 → 无墙（本人列表），抓剩余 WALL_PAGES+2..lastPage+1；
  //     为空 → 有墙，只探测 {lastPage-1, lastPage, lastPage+1} 中 > WALL_PAGES+1 的"漏出页"。
  //  4. 结果按页号升序 + 页内顺序去重合并（并发不改变结果顺序），max 截断在合并后做。
  //  5. 418 被 throttle 重试到放弃 → 返回已抓部分（endReason='ratelimited'）；StoppedError → 'stopped'；
  //     其他错误（含 ok:0 的 H5 隐私错误）照旧向上抛——铁律。
  //  6. opts.noWall（本人关注列表 = 白名单专用）：不做第 WALL_PAGES+1 页墙判定——本人列表第 11 页
  //     偶然为空会被误判"有墙"，只拿到一部分却报 exhausted，绕过白名单完整性检查 = 误伤。
  //     改为按页号分批（每批 WALL_PAGES 页）从 2 抓到 lastPage，某一整批全空就停（防 total 异常跑飞）。
  //  7. 无墙抓全（noWall 或第 WALL_PAGES+1 页非空）都走分批 + 整批全空即停；lastPage 先截到硬顶。
  //  8. opts.onCooldown 只在未注入 opts.throttle 时传给默认 throttle——抓取阶段 418 冷却也要能提示 UI
  //     （第二轮审查 F：否则状态栏会静默数分钟）。注入了 throttle 时冷却回调由注入方负责。
  async function paginatePages(spec, opts) {
    const { onProgress, shouldStop, max = Infinity } = opts;
    const doFetch = opts.fetchJson || (spec.host === 'm' ? transport.mGet : transport.weiboGet);
    const throttle = opts.throttle || createThrottle({ ...FETCH_PACING, shouldStop, onCooldown: opts.onCooldown });
    const isStopped = () => !!(shouldStop && shouldStop());
    const CAP = LIMITS.PAGINATE_HARD_PAGE_CAP;
    // 每页条数与墙页数随通道不同：weibo.com 20 条/10 页，m.weibo.cn 点赞列表 50 条/4 页（A.6.6）。
    const W = spec.wallPages || LIMITS.WALL_PAGES;
    const PS = spec.pageSize || LIMITS.PAGE_SIZE;
    const SKIP = {};

    const pagesData = new Map();   // 页号 → 该页 users[]
    const progressSeen = new Set();
    let total = null;
    let failure = null;
    let hardcapped = false;

    // 错误优先级：普通错误（必须上抛）> 限流 > 停止
    const rank = (e) => (e && e.code === 'STOPPED' ? 1 : e && e.code === 'RATE_LIMITED' ? 2 : 3);
    function recordFailure(e) { if (!failure || rank(e) > rank(failure)) failure = e; }

    // 从第 1 页起连续已抓到的页里，去重 id 数是否已够 max。够了就不再发新请求——
    // 因为合并按页号升序，前缀已够时后面的页不影响结果，确定性不受影响。
    function prefixSatisfied() {
      if (!Number.isFinite(max)) return false;
      const seen = new Set();
      for (let p = 1; pagesData.has(p); p++) {
        for (const u of pagesData.get(p)) {
          const id = normalizeUid(spec.uid(u));
          if (id) seen.add(id);
        }
        if (seen.size >= max) return true;
      }
      return false;
    }

    async function fetchPage(p) {
      if (failure || prefixSatisfied()) return;
      if (isStopped()) { recordFailure(new StoppedError()); return; }
      try {
        const resp = await throttle.run(async () => {
          if (failure || prefixSatisfied()) return SKIP;
          if (isStopped()) throw new StoppedError();
          return doFetch(spec.url(p, opts.arg));
        });
        if (resp === SKIP) return;
        const users = spec.list(resp) || [];
        if (p === 1) {
          const t = spec.total(resp);
          const n = t == null ? NaN : Number(t);
          total = Number.isFinite(n) ? n : null;
        }
        pagesData.set(p, users);
        for (const u of users) {
          const id = normalizeUid(spec.uid(u));
          if (id) progressSeen.add(id);
        }
        if (onProgress) onProgress(Math.min(progressSeen.size, max), total);
      } catch (e) {
        recordFailure(e);
      }
    }

    // 并发抓一组页；页号受 PAGINATE_HARD_PAGE_CAP 约束（超出的页不抓，记 hardcap）。
    async function fetchAll(list) {
      const todo = list.filter((p) => p >= 1 && !pagesData.has(p));
      const allowed = todo.filter((p) => p <= CAP);
      if (allowed.length < todo.length) hardcapped = true;
      if (!allowed.length) return;
      const snap = throttle.snapshot ? throttle.snapshot() : null;
      const workers = Math.max(1, Math.min(allowed.length, (snap && snap.concurrency) || 1));
      let next = 0;
      await Promise.all(Array.from({ length: workers }, async () => {
        while (next < allowed.length && !failure) await fetchPage(allowed[next++]);
      }));
    }

    // total 缺失时的旧逻辑：逐页顺序，遇空页或整页零新增即止。
    async function sequentialRest() {
      const seen = new Set();
      const countNew = (users) => {
        let added = 0;
        for (const u of users) {
          const id = normalizeUid(spec.uid(u));
          if (id && !seen.has(id)) { seen.add(id); added++; }
        }
        return added;
      };
      let p = 1;
      let users = pagesData.get(1);
      while (users.length > 0 && countNew(users) > 0) {
        if (p + 1 > CAP) { hardcapped = true; break; }
        p += 1;
        await fetchPage(p);
        if (failure || !pagesData.has(p)) break;
        users = pagesData.get(p);
      }
    }

    // 尾页延伸（2026-12-18 对抗审查 I1）：total_number 会报少（实测 friends_count≠total_number 很常见），
    // 只按 ceil(total/20) 抓会静默漏掉尾巴——本人关注列表漏人 = 白名单漏人 = 误伤。
    // 规则：已抓到的最大页号那一页只要非空，就继续抓下一页，直到空页 / 失败 / 够 max / 硬顶。
    // total 准确时只多 1 次请求（lastPage+1 为空即停）；有墙列表的漏出页探测后同样适用。
    // 防跑飞：某页"非空但没有任何新人"（服务端对越界页回放旧数据）也当到底——只判非空会一路翻到硬顶。
    async function extendTail() {
      const seenIds = new Set();
      for (const users of pagesData.values()) for (const u of users) { const id = normalizeUid(spec.uid(u)); if (id) seenIds.add(id); }
      let p = Math.max(...pagesData.keys());
      while (!failure && !prefixSatisfied() && (pagesData.get(p) || []).length > 0) {
        if (p + 1 > CAP) { hardcapped = true; break; }
        await fetchAll([p + 1]);
        if (!pagesData.has(p + 1)) break;
        p += 1;
        let added = 0;
        for (const u of pagesData.get(p)) { const id = normalizeUid(spec.uid(u)); if (id && !seenIds.has(id)) { seenIds.add(id); added++; } }
        if (added === 0) break;
      }
    }

    // 无墙抓全：从 from 到 to（已截到硬顶）按 W 页一批抓，某一整批全部抓到且全空 → 停。
    // 防 total 异常（如 4e8）时一路请求到硬顶；真实列表里连续 W 页全空 = 已到底。
    async function fetchBatched(from, to) {
      for (let start = from; start <= to; start += W) {
        if (failure || prefixSatisfied()) return;
        const batch = rangeInclusive(start, Math.min(start + W - 1, to));
        if (!batch.length) return;
        await fetchAll(batch);
        if (failure) return;
        if (batch.every((p) => pagesData.has(p) && pagesData.get(p).length === 0)) return;
      }
    }

    await fetchAll([1]);
    if (!failure && pagesData.has(1)) {
      if (total == null) {
        await sequentialRest();
      } else {
        const lastPage = Math.min(Math.ceil(total / PS), CAP);
        if (opts.noWall) {
          await fetchBatched(2, lastPage);
        } else {
          const firstBatch = rangeInclusive(2, Math.min(lastPage, W));
          if (lastPage > W) firstBatch.push(W + 1);
          await fetchAll(firstBatch);
          if (!failure && lastPage > W && pagesData.has(W + 1)) {
            if (pagesData.get(W + 1).length > 0) {
              await fetchBatched(W + 2, lastPage);                              // 无墙：抓全（尾页交给 extendTail）
            } else {
              // 有墙：只探测漏出页。用未截断的 ceil(total/20)——超出硬顶的页由 fetchAll 过滤并记 hardcap。
              // spec.noLeakProbe：点赞列表实测无漏出页（A.6.3 / A.6.6），探测只会白花请求、还可能在探测页撞 418。
              if (!spec.noLeakProbe) {
                const realLast = Math.ceil(total / PS);
                await fetchAll([realLast - 1, realLast, realLast + 1].filter((p) => p > W + 1));
              }
            }
          }
        }
        await extendTail();
      }
    }

    if (failure && rank(failure) === 3) throw failure;

    const ids = [];
    const labels = new Map();
    const seen = new Set();
    const sortedPages = [...pagesData.keys()].sort((a, b) => a - b);
    outer:
    for (const p of sortedPages) {
      for (const u of pagesData.get(p)) {
        if (ids.length >= max) break outer;
        const id = normalizeUid(spec.uid(u));
        if (id && !seen.has(id)) {
          seen.add(id); ids.push(id);
          if (spec.label) {
            const lbl = spec.label(u);
            if (lbl) labels.set(id, lbl);
          }
        }
      }
    }

    let endReason;
    if (failure && !prefixSatisfied()) endReason = failure.code === 'RATE_LIMITED' ? 'ratelimited' : 'stopped';
    else if (ids.length >= max) endReason = 'max';
    else if (hardcapped) endReason = 'hardcap';
    else endReason = 'exhausted';
    if (endReason === 'hardcap') warn(`paginate 已达硬性页数上限 ${CAP}，强制终止（可能是服务端返回异常数据）`);
    if (endReason === 'ratelimited') warn(`paginate 触发限流且冷却重试后仍失败，返回已抓到的 ${ids.length} 个`);

    const reachedWall = total != null && ids.length < total;
    if (reachedWall) log(`已达平台可翻上限 ${ids.length}，total 自报 ${total}`);
    const result = { ids, total, pages: pagesData.size, endReason, reachedWall, labels };
    if (endReason === 'ratelimited') result.error = failure;
    return result;
  }

  // 旧的顺序翻页逻辑，现仅用于 pageMode==='cursor'（契约：cursor 分支保持不动）。
  async function paginateSequential(spec, opts = {}) {
    const { onProgress, shouldStop, max = Infinity } = opts;
    const doFetch = opts.fetchJson || (spec.host === 'm' ? transport.mGet : transport.weiboGet);
    const ids = [];
    const labels = new Map();
    const seen = new Set();
    let pointer = spec.initial;
    let total = null;
    let pages = 0;
    let endReason = 'exhausted';

    while (true) {
      if (shouldStop && shouldStop()) { endReason = 'stopped'; break; }
      const resp = await doFetch(spec.url(pointer, opts.arg));
      const users = spec.list(resp) || [];
      if (total == null) { const t = spec.total(resp); total = (t == null ? null : Number(t)); }
      if (users.length === 0) { endReason = 'exhausted'; break; }

      let addedThisPage = 0;
      for (const u of users) {
        const id = normalizeUid(spec.uid(u));
        if (id && !seen.has(id)) {
          seen.add(id); ids.push(id); addedThisPage++;
          if (spec.label) {
            const lbl = spec.label(u);
            if (lbl) labels.set(id, lbl);
          }
        }
        if (ids.length >= max) break;
      }
      pages++;
      if (onProgress) onProgress(ids.length, total);
      if (ids.length >= max) { endReason = 'max'; break; }
      if (pages >= LIMITS.PAGINATE_HARD_PAGE_CAP) {
        warn(`paginate 已达硬性页数上限 ${LIMITS.PAGINATE_HARD_PAGE_CAP}，强制终止（可能是服务端返回异常数据）`);
        endReason = 'hardcap';
        break;
      }

      // 推进 / 终止（cursor 语义以 A.2 实测为准）
      if (spec.pageMode === 'cursor') {
        const next = spec.next(resp);
        if (next == null || next === 0 || next === pointer) { endReason = 'exhausted'; break; }
        pointer = next;
      } else { // page
        if (addedThisPage === 0) { endReason = 'exhausted'; break; } // 无新增即到底，防原地打转
        pointer += 1;
      }
      await sleep(RATE.PAGE_MS);
    }

    const reachedWall = endReason === 'exhausted' && total != null && ids.length < total;
    if (reachedWall) log(`已达平台可翻上限 ${ids.length}，total 自报 ${total}`);
    return { ids, total, pages, endReason, reachedWall, labels };
  }

  // 默认传输层；_setTransport 仅供单测替换（paginate 未注入 fetchJson 时按 spec.host 选通道）。
  const transport = { weiboGet, mGet };
  function _setTransport(t) { Object.assign(transport, t); }

  const api = { RATE, LIMITS, SPEED_PRESETS, FETCH_PACING, COOLDOWN, AUTO_RETRY, QUEUE_FAIL_STREAK, queueRetryNote, queueRetryPending, RateLimitedError, StoppedError, createThrottle, sleep, getXsrfToken, normalizeUid, log, warn,
    weiboGet, weiboPost, mGet, _setTransport, API_SPEC, paginate };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
  // 根对象：内容脚本挂 window.WB；后台 service worker 没有 window，经 importScripts 加载时挂 self.WB（供 queue.js 取用）
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : (typeof self !== 'undefined' ? (self.WB = self.WB || {}) : {}));
