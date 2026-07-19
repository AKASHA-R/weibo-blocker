'use strict';
(function (root) {
  const core = (typeof module !== 'undefined' && module.exports) ? require('./core.js') : root;
  const N = core.normalizeUid;

  // 单个拉黑：返回 'ok' | 'already' | 'ratelimited' | 'fail'（判据来自 docs/observations.md A.5）
  async function blockUid(uid, deps = {}) {
    const post = deps.weiboPost || core.weiboPost;
    let data;
    try {
      data = await post('/ajax/statuses/filterUser', { uid: N(uid), status: '1', interact: '1', follow: '1' });
    } catch (e) {
      // weiboPost 对 HTML 回退会抛错；HTML 回退常见于风控/未登录
      return 'ratelimited';
    }
    if (data && data.ok === 1) return 'ok';
    // A.5（filterUser 本身）未采样，已知/风控/失败的判据仍是未经验证的启发式猜测。
    // message 字段名不是 A.5 实测得来的——是从同站 A.2/A.4 的兄弟接口错误响应（如
    // {"ok":0,"message":"..."}）推断沿用；msg/error 保留作兜底，以防 filterUser 实际用别的字段名。
    const msg = String((data && (data.message || data.msg || data.error)) || '');
    if (/已|already|重复/i.test(msg)) return 'already';
    if (/频繁|限制|验证|risk|abnormal/i.test(msg)) return 'ratelimited';
    return 'fail';
  }

  // 兜底常量：A.5 未实测采样，ratelimited 正则可能识别不出真实风控——连续失败达到这个次数
  // 也一律视同风控退避，避免"判据不准+固定间隔硬打"的组合风险。
  const CONSECUTIVE_FAIL_ABORT = 3;

  async function blockWithWhitelist(ids, whitelist, opts = {}) {
    const blockOne = opts.blockOne || ((u) => blockUid(u, opts));
    const shouldStop = opts.shouldStop || (() => false);
    const onProgress = opts.onProgress || (() => {});
    const sleep = opts.sleep || core.sleep;
    const blockMs = opts.blockMs != null ? opts.blockMs : core.RATE.BLOCK_MS;
    const consecutiveFailAbort = opts.consecutiveFailAbort != null ? opts.consecutiveFailAbort : CONSECUTIVE_FAIL_ABORT;
    if (!(whitelist instanceof Set)) throw new Error('blockWithWhitelist 需要一个有效的 whitelist Set，不能为空');
    const wl = whitelist;

    let success = 0, skipped = 0, fail = 0, aborted = false, consecutiveFail = 0;
    const failedIds = [];
    const total = ids.length;

    for (let i = 0; i < total; i++) {
      if (shouldStop()) { aborted = true; break; }
      const id = N(ids[i]);
      if (wl.has(id)) {
        skipped++;
        (core.log || console.log)('跳过（已关注）：', id);
        onProgress(i + 1, total, success, skipped, fail);
        continue;
      }
      const status = await blockOne(id);
      if (status === 'ok' || status === 'already') { success++; consecutiveFail = 0; }
      else if (status === 'ratelimited') { aborted = true; (core.warn || console.warn)('命中风控，退避停机于', id); onProgress(i + 1, total, success, skipped, fail); break; }
      else {
        fail++; failedIds.push(id); consecutiveFail++;
        if (consecutiveFail >= consecutiveFailAbort) {
          aborted = true;
          (core.warn || console.warn)(`连续失败达到${consecutiveFailAbort}次，判据可能未识别出风控，主动退避停机于`, id);
          onProgress(i + 1, total, success, skipped, fail);
          break;
        }
      }
      onProgress(i + 1, total, success, skipped, fail);
      if (i < total - 1) await sleep(blockMs);
    }
    return { success, skipped, fail, failedIds, aborted };
  }

  const api = { blockUid, blockWithWhitelist };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
