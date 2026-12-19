'use strict';
(function (root) {
  const core = (typeof module !== 'undefined' && module.exports) ? require('./core.js') : root;
  const N = core.normalizeUid;

  // 单个拉黑：返回 'ok' | 'already' | 'ratelimited' | 'fail' | 'transient'
  // 'fail' = 微博给了答复但没拉黑成功（明确拒绝、HTTP 错误、返回非 JSON、XSRF 失效）——队列只发这 1 次，直接记失败、拉下一个
  //          （2026-12-19 用户要求「拉黑失败就直接跳过」）。
  // 'transient' = 压根没收到微博的回应（weiboPost 抛 code=NO_RESPONSE：断网、连接中断）——微博没给过答复，甚至可能已经拉黑成功，
  //          队列把这个人排到队尾再试 1 次，第 2 次还没回应才记失败。
  // 两者都计入"连续 10 人失败"的整体性故障保险（queue.js FAIL_STREAK）。
  // 判据：docs/observations.md A.6.5 实测——新拉黑与重复拉黑都是 ok:1，重复拉黑带 is_new:false。
  // 最近一次 blockUid 没成功的原因（给队列小条显示；成功后清空）。2026-12-19 真机：队列卡在队头反复出错，
  // 原因只打在控制台里，用户和我都看不到。
  let lastError = '';
  const getLastBlockError = () => lastError;
  const clip = (m) => String(m == null ? '' : m).slice(0, 120);

  async function blockUid(uid, deps = {}) {
    const post = deps.weiboPost || core.weiboPost;
    lastError = '';                                        // 开头先清：不把上一个人的错误带给这一个人
    let data;
    try {
      data = await post('/ajax/statuses/filterUser', { uid: N(uid), status: '1', interact: '1', follow: '1' });
    } catch (e) {
      // 只有真 418（weiboPost 抛 RateLimitedError，code=RATE_LIMITED）才交给 throttle 冷却重试。
      // 没收到回应（NO_RESPONSE）→ transient；其余抛错（XSRF 失效 403、HTTP 4xx/5xx、非 JSON）冷却也不会好，微博已经答复过了 → fail。
      // 真实原因打到控制台并记进 lastError，而不是冷却 7 分钟后以"限流"名义中止（2026-12-18 对抗审查）。
      lastError = clip((e && e.message) || e);
      if (e && e.code === 'RATE_LIMITED') return 'ratelimited';
      if (e && e.code === 'NO_RESPONSE') {
        (core.warn || console.warn)('拉黑请求没收到回应', N(uid), e && e.message);
        return 'transient';
      }
      (core.warn || console.warn)('拉黑请求失败（非限流）', N(uid), e && e.message);
      return 'fail';
    }
    if (data && data.ok === 1) { lastError = ''; return data.is_new === false ? 'already' : 'ok'; }
    // ok 非 1 的情况 A.6.5 未采样到，下面的文本判据仍是启发式兜底。
    // message 字段名从同站 A.2/A.4 的兄弟接口错误响应推断沿用；msg/error 作兜底。
    const msg = String((data && (data.message || data.msg || data.error)) || '');
    lastError = clip(msg || `接口返回 ok:${data && data.ok}`);
    // 顺序很重要：先判风控/上限，再判"已拉黑"。旧版宽正则 /已/ 会把"已达到今日屏蔽上限""已被限制"
    // 这类失败判成 already → 计入成功、清零连续失败计数、还被写进 30 天的已拉黑缓存（2026-12-18 对抗审查）。
    // 真正的"已拉黑"实测是 ok:1 + is_new:false（A.6.5，上面已处理）；这里只留窄匹配作兜底。
    if (/频繁|限制|上限|验证|风控|稍后|risk|abnormal|frequen|limit/i.test(msg)) return 'ratelimited';
    if (/已(经)?(被你)?(拉黑|屏蔽)|already\s+(blocked|filtered)/i.test(msg)) return 'already';
    return 'fail';
  }

  // 批量拉黑不再在页面里当场跑：审核确认后入后台队列（queue.js），由 queuerunner.js 逐个调用 blockUid，
  // 连续失败停机（queue.js FAIL_STREAK）、418 冷却（core.createThrottle）都在那里（2026-12-18 后台拉黑队列）。
  // 账号是否已不存在 / 注销（docs/observations.md A.6.9）：profile/info 返回 {ok:1, abnormal:true, message:"用户不存在"}。
  // 返回原因文案（是）或 ''（不是 / 判断不了）。只在某人拉黑失败后由队列执行器调用 1 次：是则记为「账号不存在」而不是失败（不进失败列表、不计连续失败）。
  // 其余异常文案（注销冷静期、封禁、投诉等）未采样，不跳过；普通请求错误按"判断不了"返回 ''，限流（418）向上抛。
  async function checkGone(uid, deps = {}) {
    const u = N(uid);
    if (!u) return '';
    const get = deps.weiboGet || core.weiboGet;
    try {
      const resp = await get(`/ajax/profile/info?uid=${u}`);
      const msg = String((resp && resp.message) || '');
      // 只认已实测的「用户不存在」（A.6.9）；「注销冷静期」「封禁」等文案未采样，不跳过
      return (resp && resp.abnormal === true && /用户不存在/.test(msg)) ? msg.slice(0, 60) : '';
    } catch (e) {
      if (e && e.code === 'RATE_LIMITED') throw e;         // 限流要让执行器知道：本次开跑别再查了
      return '';
    }
  }

  const api = { blockUid, getLastBlockError, checkGone };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
