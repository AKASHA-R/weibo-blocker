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
  // 418 冷却（A.6.4：限流后 60s、120s 仍 418，182s 恢复）。
  const COOLDOWN = { baseMs: 60000, maxCooldowns: 3 };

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
      throw new Error(json.msg || '接口返回错误（ok:0）');
    }
    return json;
  }

  async function weiboPost(path, bodyObj) {
    const res = await fetch(ORIGIN + path, {
      method: 'POST', credentials: 'include',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-XSRF-TOKEN': getXsrfToken(),
        'X-Requested-With': 'XMLHttpRequest',
        'client-version': '3.0.0',
      },
      body: new URLSearchParams(bodyObj).toString(),
    });
    const text = await res.text();
    // 418 = 平台限流（A.6.4），必须在 !res.ok 通用分支之前识别，交给 throttle 冷却重试。
    if (res.status === 418) {
      warn('weiboPost 触发限流 HTTP 418', path);
      throw new RateLimitedError('接口限流 HTTP 418，请稍后再试', 418);
    }
    if (!res.ok) {
      warn('weiboPost HTTP错误', path, 'status:', res.status, 'first200:', text.slice(0, 200));
      throw new Error(`接口返回 HTTP ${res.status}`);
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
      uid: (u) => u.user.id,                         // 每条记录的 uid 恒嵌在 .user 下
      total: (r) => r && r.total_number,
      next: () => null,
      // 无 label：resp.data[].user.screen_name 是否存在未经真机实测确认（见 docs/observations.md A.3 附注），
      // 按铁律不凭空假设，拉黑点赞者的审核弹窗对这份名单只展示 UID + 主页链接。
    },
    // commentLikers 已砍：/ajax/comments/attitudes、/ajax/comments/likeShow、/ajax/comments/like
    // 实测均 404，前端 bundle 亦无任何调用点，见 docs/observations.md A.4。
  };

  async function paginate(spec, opts = {}) {
    const { onProgress, shouldStop, max = Infinity } = opts;
    const doFetch = opts.fetchJson || weiboGet;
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

  const api = { RATE, LIMITS, SPEED_PRESETS, FETCH_PACING, COOLDOWN, RateLimitedError, StoppedError, sleep, getXsrfToken, normalizeUid, log, warn,
    weiboGet, weiboPost, API_SPEC, paginate };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
