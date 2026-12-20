'use strict';
// 后台拉黑队列的内容脚本执行器。
// 队列状态与执行权只归扩展后台（queue.js 的 createQueueService）所有，本文件只经 chrome.runtime 消息访问，
// 不直接读写 wb_queue_* 存储。拉黑请求仍由本页面内容脚本用 blocker.blockUid 发出（A.6.5 实测路径）。
// 每两次请求之间的 1 秒等待、418 冷却的每 1 秒切片都经后台 sleep 计时（绕开隐藏标签页的定时器节流），
// 同一条消息顺带续约执行权、回传"是否还该继续"。白名单刷新的翻页节拍同样经后台计时，并逐页心跳续约。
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
  // 查"账号是否存在"（blocker.checkGone，GET，不经节流器）的预算：滚动 5 分钟内最多 100 次。
  // 快用完时（剩不到 GONE_SLOTS_PER_PERSON 个位置）执行器在**发下一个人的拉黑请求之前**等窗口腾出位置
  // （经后台计时，每 1 秒问一次，最多等一个窗口多一点）——不把人直接记成失败：2026-12-20 真机队头连着 127 个
  // 资料页打不开的账号，直接记失败的话连续 30 个又触发整体暂停（对抗审查 edade45）。
  // 必须在发请求之前等：发完再等的话，等待期间用户暂停再继续，别的标签页会对同一个人再发一次（对抗复审 d62c1d0）。
  // 等不到（时钟不走）就照发，之后没位置的人按普通失败处理。
  // 失败就跳过之后，高失败率时这个 GET 最多约每秒 1 次（5 分钟 270 次），叠加白名单全量（关注 3180 人约 159 次）
  // 会自己撞上 418（A.6.4：约 300 次 GET / 5 分钟）。100 + 159 留有余量。
  const GONE_CHECK_BUDGET = { max: 100, windowMs: 5 * 60 * 1000 };
  // 相信 checkGone 的"账号不存在"之前的对照检查（blocker.checkAlive）：每 GONE_CONTROL_EVERY 个"不存在"之前查一次
  // 一个肯定存在的账号（本次开跑里最近拉黑成功的人，没有就用我自己）的资料接口——通了才相信，不通就把这个人按普通失败记、
  // 本次开跑不再查。它取代了队列状态机里"最近 10 人里 8 个不存在就暂停等人确认"那道保险（2026-12-20 真机：
  // 队头连着 92 个已注销 / 被封的账号，那道保险每次都停）。对照检查同样是 GET，记进上面的预算。
  // 信任还有时限 GONE_CONTROL_TTL_MS：对照通过 60 秒后，下一个"不存在"之前重新查——不沿用几小时前的结论。
  const GONE_CONTROL_EVERY = 25;
  const GONE_CONTROL_TTL_MS = 60000;
  const GONE_WAIT_SLICE_MS = 1000;
  const GONE_SLOTS_PER_PERSON = 2;       // 一个人最多用 2 次 GET：查他自己 + 一次对照检查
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
    const checkGone = deps.checkGone || ((uid) => (blocker.checkGone ? blocker.checkGone(uid) : ''));
    const checkAlive = deps.checkAlive || ((uid) => (blocker.checkAlive ? blocker.checkAlive(uid) : false));
    let goneTrust = 0;                                     // 还能直接相信几个"不存在"；用完先做对照检查
    let goneTrustUntil = 0;                                // 这份信任的到期时刻
    let lastGoodUid = '';                                  // 本次开跑里最近拉黑成功的人（对照账号）
    const goneChecked = new Set();                         // 每人只查 1 次资料接口
    let goneCheckTimes = [];                               // 最近几次查询的时刻（预算用）
    let goneCheckOff = false;                              // 查的时候撞过限流：本次开跑不再查（这个 GET 不经节流器）
    const lastError = deps.lastError || (() => (blocker.getLastBlockError ? blocker.getLastBlockError() : ''));
    const lastPersonal = deps.lastPersonal || (() => (blocker.isLastBlockPersonal ? blocker.isLastBlockPersonal() : false));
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

      // 后台计时睡眠：回复同时续约执行权、回传 keepGoing，keepGoing:false 即置本地停止标志。
      // ms=0 就是一次纯"续约 + 问还该不该继续"（后台 sleep 0 后走 sleepCheck）。
      const bgSleep = async (ms) => {
        const r = await call('sleep', { ms });
        if (!r || r.keepGoing !== true) stopped = true;
      };
      const halted = () => stopped || bgDown;

      let wl = null;
      let wlAt = 0;
      // 白名单刷新：每次开跑强制刷新，运行中超过 1 小时再刷。返回 'ok' | 'stopped' | 'whitelist'。
      // 刷新可能远超 30 秒租约（关注多、隐藏标签页、途中 418 冷却 180s），期间必须持续续约，
      // 否则别的微博标签页 10 秒轮询会领走执行权、也去强制刷新，两边轮流抢锁、谁都拉不了人，
      // 反复全量重拉白名单直到 418（2026-12-19 对抗审查）。所以：
      //  - 翻页节奏与 418 冷却切片注入后台计时 sleep（设计 §3：节奏不能靠页面 setTimeout）；
      //  - 请求慢于节拍时 throttle 不会 sleep，故每抓完一页再经 onProgress 发一次 ms=0 心跳（同一时刻最多一条在途）。
      // keepGoing:false（用户暂停/清空、执行权被收走）→ 按 stopped 结束，不能误报成"白名单拉取失败"自动暂停。
      const refreshWhitelist = async () => {
        let beat = null;
        const onProgress = () => {
          if (beat || halted()) return;
          beat = bgSleep(0).catch(() => {}).finally(() => { beat = null; });   // 失联由 call 置 bgDown
        };
        const fetchThrottle = createThrottle({ ...core.FETCH_PACING, now, sleep: bgSleep, shouldStop: halted });
        let set = null;
        let err = null;
        try {
          // 不强制全量（2026-12-19 真机）：用户关注 3180 人，全量约 159 次 GET，开跑/继续/接手各来一次，
          // 叠加刚做完的抓取就 418。走 whitelist.js 的增量校验 strict 模式：10 分钟内零请求；之后查第 1 页，
          // 总数或首页成员变了才全量；全量超过 24 小时也全量；校验请求失败则抛错 → 自动暂停（不沿用旧缓存）。
          set = await buildWhitelist({ shouldStop: halted, throttle: fetchThrottle, onProgress, strict: true });
        } catch (e) {
          err = e;
        }
        if (beat) await beat;
        if (bgDown) throw (err || new Error('扩展后台不可用'));
        if (stopped) return 'stopped';
        if (!err) {
          try { wl = toUidSet(set); wlAt = now(); return 'ok'; } catch (e) { err = e; }
        }
        warn('队列执行：白名单拉取失败，自动暂停', err && err.message);
        await call('autoPause', { code: 'whitelist' });
        return 'whitelist';
      };
      const wlRes = await refreshWhitelist();
      if (wlRes !== 'ok') return { stopReason: wlRes };

      const safe = core.SPEED_PRESETS.safe;
      const throttle = createThrottle({
        concurrency: safe.concurrency,
        minIntervalMs: safe.minIntervalMs,
        now,
        // 节拍与冷却切片都经后台计时；回复同时续约执行权，keepGoing:false 即停
        sleep: bgSleep,
        shouldStop: () => stopped,
      });

      // 预算位置。takeGoneSlot：有位置就占一个（不等）。
      // waitGoneRoom：发拉黑请求之前调用，等到至少还有 GONE_SLOTS_PER_PERSON 个位置；等待经后台计时、顺带续约执行权。
      // 被暂停 / 清空 / 接手（stopped）→ 立即返回；等满一个窗口还没有（时钟不走）→ 也返回，照常往下走。
      // 后台失联由 call 置 bgDown 并抛错。
      const pruneGoneSlots = () => {
        const t = now();
        goneCheckTimes = goneCheckTimes.filter((x) => t - x < GONE_CHECK_BUDGET.windowMs);
        return t;
      };
      const takeGoneSlot = () => {
        const t = pruneGoneSlots();
        if (goneCheckTimes.length >= GONE_CHECK_BUDGET.max) return false;
        goneCheckTimes.push(t);
        return true;
      };
      const waitGoneRoom = async () => {
        const maxSlices = Math.ceil(GONE_CHECK_BUDGET.windowMs / GONE_WAIT_SLICE_MS) + 10;
        for (let i = 0; i < maxSlices && !stopped && !goneCheckOff; i++) {
          pruneGoneSlots();
          if (goneCheckTimes.length + GONE_SLOTS_PER_PERSON <= GONE_CHECK_BUDGET.max) return;
          await bgSleep(GONE_WAIT_SLICE_MS);
        }
      };

      while (true) {
        if (stopped) return { stopReason: 'stopped' };
        // 白名单过期先刷新、后取人：刷新可能远超 30 秒租约，期间虽经心跳续约，但心跳之间的暂停/清空/入队
        // 只有下一次回执才看得到。必须在刷新之后再 next——由 next 重新确认运行状态与执行权、拿最新队头，
        // 绝不拉刷新前领到的旧队头。
        if (now() - wlAt > WHITELIST_MAX_AGE_MS) {
          const res = await refreshWhitelist();
          if (res !== 'ok') return { stopReason: res };
        }
        const n = await call('next');
        if (!n || n.stop || !n.item) return { stopReason: (n && n.stop) || 'empty' };

        const uid = N(n.item.uid);
        if (wl.has(uid)) {
          (core.log || console.log)('队列执行：跳过（白名单）', uid);
          const rep = await call('report', { uid, result: 'skipped' });
          if (rep && rep.stop) return { stopReason: rep.stop };
          continue;
        }

        // 查账号是否存在的预算快满了：先等，再发这个人的拉黑请求（此刻没有在途的请求，被暂停 / 接手都不会重发）
        await waitGoneRoom();
        if (stopped) return { stopReason: 'stopped' };

        let result;
        let unexpected = '';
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
          warn('队列执行：拉黑出现意外错误，按失败计（不重试）', uid, e);
          result = 'fail';
          unexpected = String((e && e.message) || e || '意外错误');   // 这次错误自己的原因，不读 blocker 的模块级旧值
        }
        if (!REPORTABLE.has(result)) {
          warn('队列执行：未知拉黑结果，按失败计（不重试）', uid, result);
          result = 'fail';
        }

        // 微博答复了但没拉黑成功（fail，不重试）：查一次这个人是不是账号不存在 / 已注销（A.6.9）——
        // 是就记为 gone（不进失败列表、不计连续失败），否则进失败列表。两种都是直接跳过，队列接着拉下一个。
        // 没收到回应（transient）不查：网都不通，再发读请求没有意义。超出预算（GONE_CHECK_BUDGET）也不查。
        let goneWhy = '';
        if (result === 'fail' && !goneCheckOff && !goneChecked.has(uid)) {
          if (!takeGoneSlot()) {
            warn('队列执行：查询账号是否存在的预算没有位置，这个人按普通失败处理', uid);
          } else {
            goneChecked.add(uid);
            try { goneWhy = String((await checkGone(uid)) || ''); } catch (e) {
              if (e && e.code === 'RATE_LIMITED') goneCheckOff = true;
              warn('队列执行：查询账号是否存在失败（按原失败流程处理）', uid, e && e.message);
            }
            if (bgDown) return BG_UNAVAILABLE;
            // 判了"不存在"：信任额度用完 / 过期就先做对照检查（没位置 / 没通过 / 出错 → 不相信，这个人按普通失败记）
            if (goneWhy && (goneTrust <= 0 || now() > goneTrustUntil)) {
              let alive = false;
              if (takeGoneSlot()) {
                try { alive = (await checkAlive(lastGoodUid || myUid)) === true; } catch (e) {
                  warn('队列执行：对照检查出错', e && e.message);
                }
                if (bgDown) return BG_UNAVAILABLE;
                if (!alive) {
                  goneCheckOff = true;
                  warn('队列执行：对照检查没通过（资料接口对肯定存在的账号也打不开），不相信"账号不存在"，本次开跑不再查', uid);
                }
              }
              if (alive) { goneTrust = GONE_CONTROL_EVERY; goneTrustUntil = now() + GONE_CONTROL_TTL_MS; } else goneWhy = '';
            }
            if (goneWhy) { goneTrust--; (core.log || console.log)('队列执行：跳过（账号不存在）', uid, goneWhy); result = 'gone'; }
          }
        }
        const args = { uid, result };
        if (goneWhy) args.detail = goneWhy;
        if (result === 'fail' || result === 'transient') {
          let detail = unexpected;
          if (!detail) { try { detail = String(lastError() || ''); } catch (_) { /* 取不到原因不影响上报 */ } }
          if (detail) args.detail = detail;
          // 是不是针对这个人的拒绝（只有它才有资格进"不再尝试"名单）。意外错误、没收到回应不算
          if (result === 'fail' && !unexpected) {
            let personal = false;
            try { personal = lastPersonal() === true; } catch (_) { /* 取不到按"不是"算 */ }
            if (personal) args.personal = true;
          }
        }
        const rep = await call('report', args);
        if (rep && rep.stop) return { stopReason: rep.stop };
        if (result === 'ok' || result === 'already') {
          lastGoodUid = uid;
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

  const api = { WHITELIST_MAX_AGE_MS, GONE_CHECK_BUDGET, GONE_CONTROL_EVERY, GONE_CONTROL_TTL_MS, queueCall, runQueue, maybeRunQueue, isQueueHost };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
