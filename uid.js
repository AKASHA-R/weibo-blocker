'use strict';
(function (root) {
  const core = (typeof module !== 'undefined' && module.exports) ? require('./core.js') : root;

  // 微博前端路由表里的非个人主页一级路径（docs/observations.md A.6.1：线上 bundle 路由表，宁多勿少）。
  // 单段路径命中这里一律不是主页；比较时大小写不敏感。
  const RESERVED = new Set([
    'acg', 'all', 'approval', 'at', 'audio', 'channel', 'choose', 'city', 'comment', 'detail', 'details',
    'entertainment', 'evaluation', 'explode', 'groupchat', 'hot', 'inbox', 'index', 'life', 'like', 'list',
    'manage', 'message', 'messages', 'mine', 'mygroups', 'n', 'newlogin', 'outbox', 'p', 'page', 'prefer',
    'privacy', 'rss', 'schedule', 'search', 'set', 'shield', 'social', 'sports', 'summary', 'tech', 'topic',
    'trendrank', 'u', 'upload', 'videomanage', 'weibo', 'winner', 'tv', 'home', 'login', 'signup', 'logout',
    'setting', 'notifications', 'discover', 'fav', 'ajax',
  ]);

  function safeDecode(s) {
    try { return decodeURIComponent(s); } catch (e) { return null; }
  }

  // 三种个人主页路由（A.6.1）：u/:id、n/:name、/:custom（及 /p/:custom）。
  // 返回 {kind:'uid'|'name'|'custom', value} 或 null（不是个人主页 / 无法安全解析）。
  function parseProfilePath(pathname) {
    if (typeof pathname !== 'string' || !pathname) return null;
    let m;
    // /u/{uid}、/u/{uid}/...
    if ((m = pathname.match(/^\/u\/(\d{5,12})(?:\/.*)?$/))) return { kind: 'uid', value: m[1] };
    // /u/page/{follow|...}/{uid}
    if ((m = pathname.match(/^\/u\/page\/[^/]+\/(\d{5,12})(?:\/.*)?$/))) return { kind: 'uid', value: m[1] };
    if (/^\/u(?:\/|$)/.test(pathname)) return null;
    // /n/{昵称}
    if ((m = pathname.match(/^\/n\/([^/]+)\/?$/))) {
      const name = safeDecode(m[1]);
      return name ? { kind: 'name', value: name } : null;
    }
    if (/^\/n(?:\/|$)/.test(pathname)) return null;
    // /p/{custom}；100808 开头是超话 page_id，不是个人主页
    if ((m = pathname.match(/^\/p\/([^/]+)\/?$/))) {
      if (/^100808/.test(m[1])) return null;
      const custom = safeDecode(m[1]);
      return custom ? { kind: 'custom', value: custom } : null;
    }
    if (/^\/p(?:\/|$)/.test(pathname)) return null;
    // 单段 /{x}；多段（如 /{uid}/{mblogid} 帖子详情）与 '/' 都不是主页
    if ((m = pathname.match(/^\/([^/]+)\/?$/))) {
      const seg = safeDecode(m[1]);
      if (!seg) return null;
      if (/^\d{7,12}$/.test(seg)) return { kind: 'uid', value: seg };
      if (RESERVED.has(seg.toLowerCase())) return null;
      return { kind: 'custom', value: seg };
    }
    return null;
  }

  // 目标 UID 只认 URL 里的数字 uid。原先的 $CONFIG.oid / page_id / 内联脚本 "oid" / [data-uid]
  // 猜测兜底已删除：A.1 实测 oid/page_id 恒 undefined，A.6.1 实测内联脚本与 [data-uid] 均不命中，
  // 而 [data-uid] 一旦命中可能是页面上别人的 uid（会拉黑错人的关注）。
  // /n/昵称、个性域名主页请用 resolveTargetUser()。doc 参数保留只为兼容旧调用签名。
  function extractTargetUid(doc, loc) {
    loc = loc || (typeof location !== 'undefined' ? location : { pathname: '' });
    const parsed = parseProfilePath(loc.pathname);
    return parsed && parsed.kind === 'uid' ? parsed.value : null;
  }

  function pickProfileUser(resp) {
    if (!resp) return null;
    const user = resp.abnormal ? resp.user : (resp.data && resp.data.user);
    return user && typeof user === 'object' ? user : null;
  }

  // profile/info 的 user.friends_count（A.6.1 实测为数字）→ 非负整数；缺失/非法 → null。
  // 只用于主页一键抓取的"预计最多"估算，取不到时估算方按墙上限 200 计。
  function pickFriendsCount(user) {
    if (!user) return null;
    let v = user.friends_count;
    if (typeof v === 'string' && /^\d+$/.test(v.trim())) v = Number(v.trim());
    return (typeof v === 'number' && Number.isInteger(v) && v >= 0) ? v : null;
  }

  // 解析当前主页的目标用户（A.6.1：官方 Profile 组件同样走 /ajax/profile/info）。
  // 返回 {uid, screenName, friendsCount} 或 null（不是主页 / 返回的 uid 不合法）。
  // friendsCount 取不到（含 uid 路径下 profile/info 失败、返回的不是同一个人）时为 null。
  // name/custom 下 weiboGet 的异常（ok:0、HTTP 错误）原样向上抛，让 UI 显示真实原因。
  async function resolveTargetUser(opts = {}) {
    const get = opts.weiboGet || core.weiboGet;
    const pathname = opts.pathname != null
      ? opts.pathname
      : (typeof location !== 'undefined' ? location.pathname : '');
    const parsed = parseProfilePath(pathname);
    if (!parsed) return null;

    if (parsed.kind === 'uid') {
      // 只为拿显示名（给用户确认身份）与关注数（一键抓取估算用）；失败不影响 uid 本身。
      let screenName = null;
      let friendsCount = null;
      try {
        const user = pickProfileUser(await get(`/ajax/profile/info?uid=${parsed.value}`));
        if (user) {
          const got = String(user.idstr || user.id || '');
          if (!got || got === parsed.value) {
            screenName = user.screen_name || null;
            friendsCount = pickFriendsCount(user);
          } else core.warn(`resolveTargetUser: profile/info 返回的 uid ${got} 与路径 ${parsed.value} 不一致，忽略其显示名与关注数`);
        }
      } catch (e) {
        core.warn('resolveTargetUser: profile/info 取显示名失败（不影响目标 UID）', e && e.message);
      }
      return { uid: parsed.value, screenName, friendsCount };
    }

    const param = parsed.kind === 'name' ? 'screen_name' : 'custom';
    const resp = await get(`/ajax/profile/info?${param}=${encodeURIComponent(parsed.value)}`);
    const user = pickProfileUser(resp);
    if (!user) return null;
    const uid = String(user.idstr || user.id || '');
    if (!/^\d{5,12}$/.test(uid)) return null;
    return { uid, screenName: user.screen_name || null, friendsCount: pickFriendsCount(user) };
  }

  // 我的 UID（登录用户）——主来源以 docs/observations.md A.1 实测为准
  // 2026-07-20 真机实测发现：content script 跑在隔离世界，读不到页面主世界声明的
  // window.$CONFIG（isolated world 下 typeof window.$CONFIG === 'undefined'）。
  // config-bridge.js 以 world:"MAIN" 注入页面主世界，把同一个 $CONFIG.uid 转写到
  // document.documentElement 的 data-wb-my-uid 属性上——兜底读的还是同一个权威来源，
  // 不是靠"页面第一个 /u/ 链接"之类的猜测选择器（那类兜底在 Task 13 §8 审查中因误伤风险被否决，
  // 结论依然成立，不要重新加回）。两个来源都拿不到才返回 null，调用方会中止防误伤。
  function extractMyUid(win, doc) {
    win = win || (typeof window !== 'undefined' ? window : {});
    doc = doc || (typeof document !== 'undefined' ? document : null);

    // 主来源：$CONFIG.uid（A.1 实测；注意 oid 是目标博主，不能用）
    try {
      const cfg = win.$CONFIG;
      if (cfg && cfg.uid && /^\d{7,12}$/.test(String(cfg.uid))) return String(cfg.uid);
    } catch (e) {}

    // 兜底：config-bridge.js 桥接过来的同源数据（见上方注释）
    try {
      if (doc && doc.documentElement) {
        const bridged = doc.documentElement.getAttribute('data-wb-my-uid');
        if (bridged && /^\d{7,12}$/.test(bridged)) return bridged;
      }
    } catch (e) {}

    return null;
  }

  const api = { parseProfilePath, extractTargetUid, resolveTargetUser, extractMyUid };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
