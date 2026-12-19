'use strict';
// 后台拉黑队列的内容脚本执行器。
// 队列状态与执行权只归扩展后台（queue.js 的 createQueueService）所有，本文件只经 chrome.runtime 消息访问，
// 不直接读写 wb_queue_* 存储。拉黑请求仍由本页面内容脚本用 blocker.blockUid 发出（A.6.5 实测路径）。
// 每两次请求之间的 1 秒等待、418 冷却的每 1 秒切片都经后台 sleep 计时（绕开隐藏标签页的定时器节流），
// 同一条消息顺带续约执行权、回传"是否还该继续"。
// 设计见 docs/superpowers/specs/2026-12-18-background-block-queue-design.md §5.3/§5.4。
(function (root) {
  const isNode = typeof module !== 'undefined' && module.exports;
  const core = isNode ? require('./core.js') : root;
  const uidMod = isNode ? require('./uid.js') : root;
  const blocker = isNode ? require('./blocker.js') : root;
  const whitelistMod = isNode ? require('./whitelist.js') : root;
  const blockedcache = isNode ? require('./blockedcache.js') : root;
  const N = core.normalizeUid;
  const warn = (...a) => (core.warn || console.warn)(...a);

  // 与 queue.js 的 WHITELIST_MAX_AGE_MS 同值（queue.js 只在后台加载，内容脚本拿不到，单测保证两者一致）
  const WHITELIST_MAX_AGE_MS = 3600000;
  const REPORTABLE = new Set(['ok', 'already', 'fail', 'transient']);
  const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

  // 发一条队列消息给后台。无 chrome.runtime（扩展已重载/卸载）、lastError、{error}、空回复、抛错一律 reject。
  // opts.myUid 仅供单测注入，缺省取 extractMyUid()。
  function queueCall(op, args, opts) {
    return new Promise((resolve, reject) => {
      try {
        const rt = (typeof chrome !== 'undefined' && chrome) ? chrome.runtime : null;
        if (!rt || typeof rt.sendMessage !== 'function') {
          reject(new Error('扩展后台不可用（扩展可能已重载，请刷新页面）'));
          return;
        }
        const myUid = N((opts && opts.myUid !== undefined) ? opts.myUid : uidMod.extractMyUid());
        if (!myUid) { reject(new Error('无法获取我的 UID，拒绝操作队列')); return; }
        const msg = { ...(args || {}), type: 'wb-queue', op, myUid };
        rt.sendMessage(msg, (reply) => {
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

  // 白名单统一成 normalizeUid 后的字符串 Set，杜绝 number/string 混比
  function toUidSet(set) {
    if (!(set instanceof Set)) throw new Error('白名单不是有效的 Set');
    const out = new Set();
    for (const u of set) { const n = N(u); if (n) out.add(n); }
    return out;
  }

  // 在本标签页跑队列，直到后台说停、自动暂停、或后台不可达。返回 { stopReason }：
  // 'not-claimed' | 'whitelist' | 'ratelimited' | 'stopped' | 'bg-unavailable' | 后台 next/report 的 stop 值（'not-running'|'empty'|'lock'）
  async function runQueue(deps) {
    deps = deps || {};
    const myUid = N(deps.myUid !== undefined ? deps.myUid : uidMod.extractMyUid());
    const rawCall = deps.call || queueCall;
    const blockOne = deps.blockOne || ((uid) => blocker.blockUid(uid));
    const buildWhitelist = deps.buildWhitelist || ((o) => whitelistMod.buildMyWhitelist({
      myUid, paginate: core.paginate, spec: core.API_SPEC.following, ...o,
    }));
    const saveBlocked = deps.saveBlocked || ((uids) => blockedcache.addToBlockedCache(myUid, uids));
    const now = deps.now || (() => Date.now());
    const createThrottle = deps.createThrottle || core.createThrottle;

    let bgDown = false;     // 任一后台消息失败：立即退出，不再发拉黑请求、不重试
    let stopped = false;    // 后台 sleep 回 keepGoing:false：本次开跑结束
    const BG_UNAVAILABLE = { stopReason: 'bg-unavailable' };
    const call = async (op, args) => {
      try { return await rawCall(op, args); } catch (e) { bgDown = true; throw e; }
    };

    try {
      const claim = await call('claim');
      if (!claim || claim.ok !== true) return { stopReason: 'not-claimed' };

      let wl = null;
      let wlAt = 0;
      // 白名单刷新：每次开跑强制刷新，运行中超过 1 小时再刷；失败 → 暂停 whitelist（宁停不误伤）
      const refreshWhitelist = async () => {
        try {
          wl = toUidSet(await buildWhitelist({ forceRefresh: true, shouldStop: () => stopped }));
          wlAt = now();
          return true;
        } catch (e) {
          if (bgDown) throw e;
          warn('队列执行：白名单拉取失败，自动暂停', e && e.message);
          await call('autoPause', { code: 'whitelist' });
          return false;
        }
      };
      if (!(await refreshWhitelist())) return { stopReason: 'whitelist' };

      const safe = core.SPEED_PRESETS.safe;
      const throttle = createThrottle({
        concurrency: safe.concurrency,
        minIntervalMs: safe.minIntervalMs,
        now,
        // 节拍与冷却切片都经后台计时；回复同时续约执行权，keepGoing:false 即停
        sleep: async (ms) => {
          const r = await call('sleep', { ms });
          if (!r || r.keepGoing !== true) stopped = true;
        },
        shouldStop: () => stopped,
      });

      while (true) {
        if (stopped) return { stopReason: 'stopped' };
        // 白名单过期先刷新、后取人：刷新不经后台、不续约、看不到暂停/清空，可能远超 30 秒租约。
        // 必须在刷新之后再 next——由 next 重新确认运行状态与执行权、拿最新队头，绝不拉刷新前领到的旧队头。
        if (now() - wlAt > WHITELIST_MAX_AGE_MS && !(await refreshWhitelist())) return { stopReason: 'whitelist' };
        const n = await call('next');
        if (!n || n.stop || !n.item) return { stopReason: (n && n.stop) || 'empty' };

        const uid = N(n.item.uid);
        if (wl.has(uid)) {
          (core.log || console.log)('队列执行：跳过（白名单）', uid);
          const rep = await call('report', { uid, result: 'skipped' });
          if (rep && rep.stop) return { stopReason: rep.stop };
          continue;
        }

        let result;
        try {
          result = await throttle.run(async () => {
            if (stopped) throw new core.StoppedError();
            const s = await blockOne(uid);
            if (s === 'ratelimited') throw new core.RateLimitedError(`拉黑 ${uid} 命中风控/限流`);
            return s;
          });
        } catch (e) {
          if (bgDown) return BG_UNAVAILABLE;
          if (e && e.code === 'STOPPED') return { stopReason: 'stopped' };   // 用户暂停/清空/被接手：不上报、不暂停
          if (e && e.code === 'RATE_LIMITED') {
            warn('队列执行：限流冷却用尽，自动暂停于', uid);
            await call('autoPause', { code: 'ratelimited' });
            return { stopReason: 'ratelimited' };
          }
          warn('队列执行：拉黑出现意外错误，按临时失败计', uid, e);
          result = 'transient';
        }
        if (!REPORTABLE.has(result)) {
          warn('队列执行：未知拉黑结果，按临时失败计', uid, result);
          result = 'transient';
        }

        const rep = await call('report', { uid, result });
        if (rep && rep.stop) return { stopReason: rep.stop };
        if (result === 'ok' || result === 'already') {
          try { await saveBlocked([uid]); } catch (e) { warn('写入已拉黑缓存失败（不影响队列）', uid, e && e.message); }
        }
      }
    } catch (e) {
      if (bgDown) return BG_UNAVAILABLE;
      throw e;
    }
  }

  // 只有 weibo.com 主站标签页能当执行器（设计 §3：拉黑请求从 weibo.com 页面发出）。
  // core.js 的请求固定发往 https://weibo.com，子域（s.weibo.com 等）标签页发出去是跨域请求，内容脚本受 CORS 约束，
  // 白名单拉取失败会把整个队列自动暂停（2026-12-19 对抗审查）。判据与 ui.js 的 isSupportedHost 一致（单测保证）。
  function isQueueHost(hostname) {
    return hostname === 'weibo.com' || hostname === 'www.weibo.com';
  }

  // 本标签页最多一个执行器。content.js 载入时与每 10 秒调用一次（接手机制）。
  // deps 仅供单测注入（含 myUid、hostname），缺省走真实实现。
  let activeRun = null;
  function maybeRunQueue(deps) {
    if (activeRun) return;
    const hostname = (deps && hasOwn(deps, 'hostname')) ? deps.hostname
      : (typeof location !== 'undefined' ? location.hostname : '');
    if (!isQueueHost(hostname)) return;
    const myUid = N((deps && deps.myUid !== undefined) ? deps.myUid : uidMod.extractMyUid());
    if (!myUid) return;
    activeRun = Promise.resolve()
      .then(() => runQueue({ ...(deps || {}), myUid }))
      .catch((e) => warn('队列执行器异常退出', e))
      .finally(() => { activeRun = null; });
  }

  const api = { WHITELIST_MAX_AGE_MS, queueCall, runQueue, maybeRunQueue, isQueueHost };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
