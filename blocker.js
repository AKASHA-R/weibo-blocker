'use strict';
(function (root) {
  const core = (typeof module !== 'undefined' && module.exports) ? require('./core.js') : root;
  const N = core.normalizeUid;

  // 单个拉黑：返回 'ok' | 'already' | 'ratelimited' | 'fail' | 'transient'
  // 'fail' = 确定性失败（接口有响应且明确拒绝）；'transient' = 临时性失败（HTTP 错误/非 JSON/网络错误/XSRF 失效），
  // 后台队列据此把人留在队头重试，两者都计入连续失败停机（docs/superpowers/specs/2026-12-18-background-block-queue-design.md §5.2）。
  // 判据：docs/observations.md A.6.5 实测——新拉黑与重复拉黑都是 ok:1，重复拉黑带 is_new:false。
  async function blockUid(uid, deps = {}) {
    const post = deps.weiboPost || core.weiboPost;
    let data;
    try {
      data = await post('/ajax/statuses/filterUser', { uid: N(uid), status: '1', interact: '1', follow: '1' });
    } catch (e) {
      // 只有真 418（weiboPost 抛 RateLimitedError，code=RATE_LIMITED）才交给 throttle 冷却重试。
      // 其他错误（XSRF 失效 403、非 JSON、网络错误）冷却也不会好，按临时性失败 transient 计——连续 3 次即停，
      // 并把真实原因打到控制台，而不是冷却 7 分钟后以"限流"名义中止（2026-12-18 对抗审查）。
      if (e && e.code === 'RATE_LIMITED') return 'ratelimited';
      (core.warn || console.warn)('拉黑请求失败（非限流，临时性）', N(uid), e && e.message);
      return 'transient';
    }
    if (data && data.ok === 1) return data.is_new === false ? 'already' : 'ok';
    // ok 非 1 的情况 A.6.5 未采样到，下面的文本判据仍是启发式兜底。
    // message 字段名从同站 A.2/A.4 的兄弟接口错误响应推断沿用；msg/error 作兜底。
    const msg = String((data && (data.message || data.msg || data.error)) || '');
    // 顺序很重要：先判风控/上限，再判"已拉黑"。旧版宽正则 /已/ 会把"已达到今日屏蔽上限""已被限制"
    // 这类失败判成 already → 计入成功、清零连续失败计数、还被写进 30 天的已拉黑缓存（2026-12-18 对抗审查）。
    // 真正的"已拉黑"实测是 ok:1 + is_new:false（A.6.5，上面已处理）；这里只留窄匹配作兜底。
    if (/频繁|限制|上限|验证|风控|稍后|risk|abnormal|frequen|limit/i.test(msg)) return 'ratelimited';
    if (/已(经)?(被你)?(拉黑|屏蔽)|already\s+(blocked|filtered)/i.test(msg)) return 'already';
    return 'fail';
  }

  // 兜底常量：ok 非 1 的判据未经实测，ratelimited 正则可能识别不出真实风控——按完成顺序连续失败
  // 达到这个次数也一律视同风控退避，避免"判据不准+并发硬打"的组合风险。
  const CONSECUTIVE_FAIL_ABORT = 3;

  function makeRateLimitedError(msg) {
    const RL = core.RateLimitedError;
    const err = typeof RL === 'function' ? new RL(msg) : new Error(msg);
    if (err.code !== 'RATE_LIMITED') err.code = 'RATE_LIMITED';   // throttle 只认 err.code
    return err;
  }

  // core.createThrottle / SPEED_PRESETS 运行时查找（浏览器里 core 就是 window.WB）。
  function resolvePacing(opts) {
    const presets = core.SPEED_PRESETS;
    let pacing;
    if (presets) pacing = presets[opts.speed || 'normal'] || presets.normal;
    // 预设缺失时退回最保守的串行 + 旧 BLOCK_MS 间隔
    if (!pacing) pacing = { concurrency: 1, minIntervalMs: core.RATE.BLOCK_MS };
    const out = { concurrency: pacing.concurrency, minIntervalMs: pacing.minIntervalMs };
    if (opts.blockMs != null) out.minIntervalMs = opts.blockMs;   // 兼容旧调用：blockMs 覆盖间隔
    return out;
  }

  const SKIPPED_RUN = Symbol('not-sent');

  async function blockWithWhitelist(ids, whitelist, opts = {}) {
    if (!(whitelist instanceof Set)) throw new Error('blockWithWhitelist 需要一个有效的 whitelist Set，不能为空');
    const wl = whitelist;
    const blockOne = opts.blockOne || ((u) => blockUid(u, opts));
    const shouldStop = opts.shouldStop || (() => false);
    const onProgress = opts.onProgress || (() => {});
    const consecutiveFailAbort = opts.consecutiveFailAbort != null ? opts.consecutiveFailAbort : CONSECUTIVE_FAIL_ABORT;
    const log = core.log || console.log;
    const warn = core.warn || console.warn;

    const total = ids.length;
    const list = ids.map(N);
    // 每个 id 的最终状态：'skipped' | 'ok' | 'already' | 'fail' | undefined（= remaining：未发出 / 被限流放弃 / 被中断）
    const status = new Array(total);
    let success = 0, already = 0, skipped = 0, fail = 0, done = 0, consecutiveFail = 0;
    let abortReason = null;
    const abort = (reason) => { if (abortReason === null) abortReason = reason; };
    const progress = () => onProgress(++done, total, success, skipped, fail);

    // 白名单（含自己）直接跳过，不发请求
    const todo = [];
    for (let i = 0; i < total; i++) {
      if (wl.has(list[i])) {
        status[i] = 'skipped'; skipped++;
        log('跳过（白名单）：', list[i]);
        progress();
      } else {
        todo.push(i);
      }
    }

    if (todo.length) {
      const stopAll = () => abortReason !== null || shouldStop();
      let throttle = opts.throttle;
      if (!throttle) {
        if (typeof core.createThrottle !== 'function') throw new Error('core.createThrottle 不可用，无法限速拉黑');
        const tOpts = { ...resolvePacing(opts), shouldStop: stopAll };
        if (opts.onCooldown) tOpts.onCooldown = opts.onCooldown;
        if (opts.sleep) tOpts.sleep = opts.sleep;
        if (opts.now) tOpts.now = opts.now;
        throttle = core.createThrottle(tOpts);
      }

      const runOne = async (i) => {
        const id = list[i];
        let st;
        try {
          st = await throttle.run(async () => {
            // 每次真正发请求前再检查：已中止（fails/ratelimited/stopped）就不发新请求
            if (abortReason !== null) return SKIPPED_RUN;
            if (shouldStop()) { abort('stopped'); return SKIPPED_RUN; }
            const s = await blockOne(id);
            if (s === 'ratelimited') throw makeRateLimitedError(`拉黑 ${id} 命中风控/限流`);
            return s;
          });
        } catch (e) {
          if (e && e.code === 'RATE_LIMITED') {
            warn('限流冷却重试仍失败，退避停机于', id);
            abort('ratelimited');
            return;
          }
          if (e && e.code === 'STOPPED') { abort('stopped'); return; }
          warn('拉黑出现意外错误，计为失败：', id, e);
          st = 'fail';
        }
        if (st === SKIPPED_RUN) return;
        if (st === 'ok' || st === 'already') {
          status[i] = st; success++; consecutiveFail = 0;
          if (st === 'already') already++;
        } else {
          status[i] = 'fail'; fail++; consecutiveFail++;
          if (consecutiveFail >= consecutiveFailAbort && abortReason === null) {
            warn(`连续失败达到${consecutiveFailAbort}次，判据可能未识别出风控，主动退避停机于`, id);
            abort('fails');
          }
        }
        progress();
      };

      await Promise.all(todo.map(runOne));
    }

    const pick = (pred) => list.filter((_, i) => pred(status[i]));
    return {
      success, already, skipped, fail,
      failedIds: pick((s) => s === 'fail'),
      blockedIds: pick((s) => s === 'ok' || s === 'already'),
      aborted: abortReason !== null,
      abortReason,
      remaining: pick((s) => s === undefined),
    };
  }

  const api = { blockUid, blockWithWhitelist };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
