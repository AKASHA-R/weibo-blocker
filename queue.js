'use strict';
// 后台拉黑队列：纯状态迁移（本文件上半）。
// 设计见 docs/superpowers/specs/2026-12-18-background-block-queue-design.md，
// 计划见 docs/superpowers/plans/2026-12-18-background-block-queue.md。
// 所有函数都是纯函数：不修改入参，返回新对象。队列状态只归后台服务所有，内容脚本不直接读写存储。
(function (root) {
  const core = (typeof module !== 'undefined' && module.exports) ? require('./core.js') : root;
  const N = core.normalizeUid;

  const TRIAL_LIMIT = 300;               // 首次试跑闸门：累计发出 300 个拉黑请求自动暂停
  // 拉黑失败就直接跳过（2026-12-19 用户要求：「每 fail 一次都占一次额度」「拉黑失败就直接跳过」）：
  //  - fail（微博给了答复但没成功）：这个人只发 1 次请求，立刻移入失败列表，队列接着拉下一个。不对同一个人重试。
  //  - transient（压根没收到微博回应：断网、连接中断）：不是"这个人失败"——排到队尾，等别人拉完再试 1 次，
  //    第 2 次还没回应才进失败列表（对抗审查 51c192a：否则网络每掉一次线都悄悄丢几个人）。每人最多 2 次请求。
  // 只留一道整体性故障保险：连续 FAIL_STREAK 个人没拉黑成功、中间没有任何人成功（ok / already）才自动暂停 fails——
  // 登录失效 / 断网 / 微博对谁都拒绝时，不把整条队列一口气打成失败。零星失败、成片但夹着成功的失败都不暂停。
  // already 也清零是有意的（两轮审查意见相反，取舍见 applyResult 与 test/queue.state.test.js 的注释）。
  // 之前的"同一人试 3 次""连续 3 人""最近 10 人里 5 人""最近 20 次请求里 10 次"四条规则已全部去掉。
  // 已知代价（用户已被告知）：微博若只拒绝一部分人（夹着成功），队列很晚才停——阈值还是 10 时算过：随机拒绝 60% 时平均约 400 人停一次，
  // 30% 时基本不停，剩下的人会被逐个试一遍、失败的进失败列表。2026-12-20 阈值调到 30（用户嫌 10 太小），只会停得更晚。
  // 失败的人还会进"不再尝试"名单（见下），之后不再入队；触发整体暂停的那一串人除外。
  const FAIL_STREAK = core.QUEUE_FAIL_STREAK;
  // 整体性暂停的自动重试（2026-12-19 用户同意）：限流 / 连续 FAIL_STREAK 人失败 / 白名单核对失败 这三种暂停，
  // 隔 10 分钟 → 30 分钟 → 1 小时自动恢复一次；连续 3 次自动恢复之间没有任何人拉黑成功，就不再自动恢复，等用户点继续。
  // 用户自己点的暂停（user）和首次试跑闸门（trial）永不自动恢复。
  // 账号不存在（gone）不再触发暂停（2026-12-20）：原来"最近 10 人里 8 个是 gone 就暂停等人确认"，真机上队头连着 92 个
  // 已注销 / 被封的账号，每次都停。判断可不可信改由执行器的对照检查把关（queuerunner.js 的 GONE_CONTROL_EVERY：
  // 相信"不存在"之前先确认资料接口对一个肯定存在的账号能正常返回）。旧存储里停在 gone 暂停的队列，点继续照常恢复。
  // 状态里的 recent / goneOk 两个字段只为兼容旧数据保留，不再参与判断。
  // "不再尝试"名单（服务层，wb_skip_${myUid}）：拉黑失败 / 账号不存在的人记进去，之后任何入队都跳过他们
  // （用户原话：「之前失败的人就不要再拉了…把这个人从任务里面删掉，不要再有这个人了」）。条目 SKIP_TTL_MS 后过期，最多 SKIP_MAX 条。
  // 记入时机：账号不存在（已过执行器的对照检查）当场记；拉黑失败的人要等后面有人拉黑成功才记（见 settleStreak）；
  // 看板「取消这个任务」拿掉的失败者当场记。
  const SKIP_TTL_MS = 30 * 24 * 3600 * 1000;
  const SKIP_MAX = 5000;                 // 满了丢最旧的。每次改名单都整份重写，5000 条约 200KB（对抗审查：20000 条时 820KB / 次）
  // 另有每日上限 AUTO_RETRY.dailyMax：只有"新拉黑成功"（ok）才清连续计数——重复拉黑（already）不走风控，说明不了问题；
  // 即使每轮都成功 1 人，24 小时内自动恢复也不超过 dailyMax 次（对抗审查：否则全天每 20 分钟去碰一次风控）。
  const AUTO_RETRY_DELAYS_MS = core.AUTO_RETRY.delaysMs;
  const AUTO_RETRY_CODES = new Set(core.AUTO_RETRY.codes);
  const AUTO_RETRY_DAY_MS = 24 * 3600 * 1000;
  const WHITELIST_MAX_AGE_MS = 3600000;  // 运行中白名单超过 1 小时在下一个人之前再刷新
  const LEASE_MS = 30000;                // 执行权租约 30 秒无续约即失效

  // 计入"发出的拉黑请求"（试跑闸门）的结果；skipped 没发请求，不算
  const SENT_RESULTS = new Set(['ok', 'already', 'fail', 'transient', 'gone']);
  const KNOWN_RESULTS = new Set(['ok', 'already', 'fail', 'transient', 'skipped', 'gone']);

  function emptyState() {
    return {
      items: [],
      status: 'idle',
      pause: null,
      counts: { done: 0, already: 0, failed: 0, skipped: 0, gone: 0 },   // gone：账号不存在 / 已注销，直接跳过
      failed: [],
      consecutiveFail: 0,
      trial: { sent: 0, passed: false },
      recent: [],                                          // 已不用（旧版 gone 保险的窗口），保留字段兼容旧数据
      goneOk: false,                                       // 已不用（同上）
      autoRetries: 0,                                      // 连续自动重试次数；有人新拉黑成功或用户点继续即清零
      autoLog: [],                                         // 最近 24 小时内每次自动恢复的时间（每日上限用）
      lastError: null,                                     // 最近一次失败 { uid, message, at }；成功后清空
    };
  }

  // 浅层逐级拷贝：Item / FailedItem 本身视为不可变（从不原地修改），只拷贝容器
  function clone(state) {
    const s = {
      ...state,
      items: state.items.slice(),
      pause: state.pause ? { ...state.pause } : null,
      counts: { ...state.counts },
      failed: state.failed.slice(),
      trial: { ...state.trial },
    };
    if (state.batch) s.batch = { ...state.batch };
    return s;
  }

  // 本批总数（队列小条进度环的分母，spec 2026-12-19-dashboard-v2-and-resume §5.3）：可选字段 batch: { total }，
  // 缺省等同 0。加人之前队列为空 → 从本次加入数重新计；非空 → 在旧值上累加。只算真正加入 items 的人。
  function bumpBatch(s, wasEmpty, added) {
    if (added <= 0) return;
    const prev = (!wasEmpty && s.batch) ? s.batch.total : 0;
    s.batch = { total: prev + added };
  }

  function head(state) {
    return (state && state.items && state.items.length) ? state.items[0] : null;
  }

  // skip（可选）："不再尝试"名单（uid 的 Set）。名单里的人、以及已在失败列表里的人一律不入队（计入 skipped）——
  // 失败过一次的人不会被新一批、补拉悄悄带回来；想再试只有手动点「失败的重新入队」。
  function enqueue(state, entries, source, now, skip) {
    const s = clone(state);
    const wasEmpty = s.items.length === 0;
    const inQueue = new Set(s.items.map((i) => i.uid));
    const inFailed = new Set(s.failed.map((f) => f.uid));
    const skipped = new Set();
    let added = 0, dupes = 0;
    for (const entry of entries || []) {
      const uid = N(entry && entry.uid);
      if (!uid) continue;                                  // 空 uid 直接丢弃，不计入 added/dupes
      if (inQueue.has(uid)) { dupes++; continue; }
      if (inFailed.has(uid) || (skip && typeof skip.has === 'function' && skip.has(uid))) { skipped.add(uid); continue; }
      inQueue.add(uid);
      s.items.push({ uid, label: String((entry && entry.label) || ''), source: String(source || ''), addedAt: now });
      added++;
    }
    bumpBatch(s, wasEmpty, added);
    // 暂停只有用户点「继续」能解除：入队只把 idle 拉起来，不碰 paused
    if (s.status === 'idle' && s.items.length) {           // 新一批：各计数重新来，不带上一批的旧账
      s.status = 'running'; s.autoRetries = 0; s.recent = []; s.goneOk = false; s.consecutiveFail = 0;
      settleStreak(s);
    }
    return { state: s, added, dupes, skipped: skipped.size, skippedUids: [...skipped] };
  }

  // 把指定的人从队列和失败列表里拿掉（看板「取消这个任务」用）。没有命中任何人 → 原样返回同一个引用。
  // batch.total 减去从队列里拿掉的人数（不小于剩余人数）；累计计数 counts 是历史，不改。
  // 拿空了：运行中转 idle；暂停中保持暂停（暂停只有用户点「继续」能解除）。
  function dropUids(state, uids) {
    const want = new Set((Array.isArray(uids) ? uids : []).map(N).filter(Boolean));
    const none = { state, removed: 0, removedFailed: 0, removedUids: [], removedFailedUids: [] };
    if (!want.size || !state) return none;
    const removedUids = state.items.filter((i) => want.has(i.uid)).map((i) => i.uid);
    const removedFailedUids = state.failed.filter((f) => want.has(f.uid)).map((f) => f.uid);
    const removedFailed = removedFailedUids.length;
    if (!removedUids.length && !removedFailed) return none;
    const s = clone(state);
    s.items = s.items.filter((i) => !want.has(i.uid));
    s.failed = s.failed.filter((f) => !want.has(f.uid));
    if (s.batch) {
      if (!s.items.length) delete s.batch;
      else s.batch = { total: Math.max(s.items.length, s.batch.total - removedUids.length) };
    }
    if (s.status === 'running' && !s.items.length) s.status = 'idle';
    return { state: s, removed: removedUids.length, removedFailed, removedUids, removedFailedUids };
  }

  // detail（可选）：这次失败的原因文案（执行器从 blocker.getLastBlockError 取），记进 lastError 与失败条目的 reason。
  // 暂停信息：可自动重试的原因且次数没用完时带 retryAt
  function makePause(s, code, now) {
    const p = { code, at: now };
    if (!AUTO_RETRY_CODES.has(code)) return p;
    // 首次试跑闸门已到点、等用户确认：不自动重试（否则自动恢复后不经确认又多发请求）
    if (!s.trial.passed && s.trial.sent >= TRIAL_LIMIT) return p;
    const n = s.autoRetries || 0;
    const today = (Array.isArray(s.autoLog) ? s.autoLog : []).filter((t) => now - t < AUTO_RETRY_DAY_MS).length;
    if (n < AUTO_RETRY_DELAYS_MS.length && today < core.AUTO_RETRY.dailyMax) p.retryAt = now + AUTO_RETRY_DELAYS_MS[n];
    else p.exhausted = true;
    return p;
  }

  // 到点的自动重试：恢复运行并记 1 次；没到点 / 不是可自动重试的暂停 → 原样返回同一个引用
  function autoResumeDue(state, now) {
    const p = state && state.pause;
    if (!state || state.status !== 'paused' || !p || p.held || !AUTO_RETRY_CODES.has(p.code)
      || !Number.isFinite(p.retryAt) || now < p.retryAt) return state;
    const s = clone(state);
    s.autoLog = (Array.isArray(s.autoLog) ? s.autoLog : []).filter((t) => now - t < AUTO_RETRY_DAY_MS).concat(now);
    s.pause = null;
    s.consecutiveFail = 0;
    settleStreak(s);
    s.recent = [];
    s.autoRetries = (s.autoRetries || 0) + 1;
    s.status = s.items.length ? 'running' : 'idle';
    return s;
  }

  // 失败条目上的 streak 标记："这次失败是不是他自己的问题，还没定"。
  // 之后有人拉黑成功（ok / already，证明登录和接口是通的）→ 摘掉，服务层那时把他记进"不再尝试"名单；
  // 手动继续（首次试跑检查点除外）/ 自动恢复 / 新一批入队 / 失败的重新入队 → 也摘掉，但不记名单（那一串失败可能是整体故障）。
  // 宁可漏记不可错记：漏记的人只是清空后可能被新一批再试一次；错记的人 30 天内悄悄不拉，没有界面能找回。
  // 对抗审查 edade45：原先"失败就记、触发整体暂停时再按 consecutiveFail 倒着拿掉"，夹着没收到回应的人时会拿错人，
  // 用户中途点暂停时又一个都不拿。
  function settleStreak(s) {
    if (s.failed.some((f) => f.streak)) s.failed = s.failed.map(({ streak, ...rest }) => rest);   // eslint-disable-line no-unused-vars
  }

  // personal：这次失败是不是"针对这个人的拒绝"（执行器从 blocker.isLastBlockPersonal 取，目前只有 HTTP 400）。
  // 只有这种失败才打 streak 标记；不分人的失败（403 / 5xx / 非 JSON / 没收到回应）永远不进"不再尝试"名单。
  function toFailed(item, now, detail, personal) {
    const { tries, deferred, ...rest } = item;             // eslint-disable-line no-unused-vars
    const f = { ...rest, failedAt: now };
    if (personal === true) f.streak = true;
    if (detail != null && String(detail)) f.reason = String(detail).slice(0, 120);
    return f;
  }

  function applyResult(state, uid, result, now, detail, personal) {
    const h = head(state);
    // 上报到达时队列已被清空 / 该人已不在队头（例如别的标签页点了清空）：忽略，不复活、不计数
    if (!h || h.uid !== N(uid) || !KNOWN_RESULTS.has(result)) return state;
    const s = clone(state);

    if (SENT_RESULTS.has(result)) s.trial.sent++;

    if (result === 'ok' || result === 'already') {
      s.items.shift();
      s.counts.done++;                                     // done = 成功总数，already 是其子集
      if (result === 'already') s.counts.already++;
      // 连续失败（整体性故障保险）：ok 与 already 都清——重复拉黑成功也证明登录和接口是通的，保险只管"什么都不通"
      // （不清的话，补拉一份大多已拉黑、夹着必败的人的名单会被暂停到停死，80936f9 复审实测）。
      // 自动重试计数：只有新拉黑成功（ok）才清——那问的是"风控解没解除"，already 不走风控，说明不了。
      s.consecutiveFail = 0;
      settleStreak(s);                                     // 有人成功：之前没定论的失败算他们自己的问题（服务层据此记名单）
      if (result === 'ok') s.autoRetries = 0;
      s.lastError = null;
    } else if (result === 'skipped') {
      s.items.shift();
      s.counts.skipped++;
    } else if (result === 'gone') {
      // 账号不存在 / 已注销（执行器在拉黑失败后查资料接口确认，A.6.9）：直接出队，
      // 不进失败列表、不算连续失败——这是那个人的问题，不是风控信号。判断可不可信由执行器的对照检查把关。
      s.items.shift();
      s.counts.gone = (s.counts.gone || 0) + 1;
    } else if (result === 'transient' && !h.deferred) {
      // 没收到微博的回应、且是这个人第 1 次：排到队尾再试 1 次（不进失败列表、不计失败数）。
      // 计 1 个连续失败——断网时连续 FAIL_STREAK 次就整体暂停，人都还在队列里。
      const { tries, ...rest } = h;                        // eslint-disable-line no-unused-vars
      s.items.shift();
      s.items.push({ ...rest, deferred: true });
      s.consecutiveFail++;
    } else if (result === 'fail' || result === 'transient') {
      // 失败就跳过：不留队头、不重试（旧数据里队头可能带 tries，toFailed 会去掉）
      s.items.shift();
      s.failed.push(toFailed(h, now, detail, result === 'fail' && personal === true));
      s.counts.failed++;
      s.consecutiveFail++;
    }
    if ((result === 'fail' || result === 'transient') && detail != null && String(detail)) {
      s.lastError = { uid: h.uid, message: String(detail).slice(0, 120), at: now };
    }

    // 自动暂停只在运行中触发：用户已暂停时不改写原因
    if (s.status === 'running') {
      if (s.consecutiveFail >= FAIL_STREAK) {
        s.status = 'paused'; s.pause = makePause(s, 'fails', now);
      } else if (!s.trial.passed && s.trial.sent >= TRIAL_LIMIT && SENT_RESULTS.has(result)) {
        s.status = 'paused'; s.pause = { code: 'trial', at: now };
      } else if (!s.items.length) {
        s.status = 'idle';
      }
    }
    return s;
  }

  function pauseQueue(state, code, now) {
    const s = clone(state);
    if (s.status === 'paused') {                           // 已暂停：保留第一个原因（如 trial 不被 user 覆盖）
      // 但用户点了暂停就必须停住：去掉待执行的自动重试（对抗审查：否则到点照样自己开跑）
      if (code === 'user' && s.pause && Number.isFinite(s.pause.retryAt)) {
        const { retryAt, ...rest } = s.pause;              // eslint-disable-line no-unused-vars
        s.pause = { ...rest, held: true };
      }
      return s;
    }
    s.status = 'paused';
    s.pause = makePause(s, code, now);
    return s;
  }

  function resumeQueue(state) {
    const s = clone(state);
    if (s.status !== 'paused') return s;
    const wasTrial = !!(s.pause && s.pause.code === 'trial');
    if (wasTrial) s.trial.passed = true;                   // 试跑暂停后点继续 = 试跑通过
    s.pause = null;
    s.autoRetries = 0;                                     // 用户亲自点了继续：自动重试重新计数
    s.autoLog = [];                                        // 人在场确认过：每日上限也重新计
    s.recent = [];
    s.consecutiveFail = 0;                                 // 用户确认后重新计数，避免继续后第一次失败就再停
    // 没定论的失败者：继续时摘掉标记、不记名单（暂停前那一串可能是整体故障）。首次试跑检查点除外——
    // 那只是到点的检查，不是故障，标记留着等下一次成功结算（对抗复审 d62c1d0：否则检查点前的失败者永远记不进名单）。
    if (!wasTrial) settleStreak(s);
    s.status = s.items.length ? 'running' : 'idle';
    return s;
  }

  function clearQueue(state) {
    const s = clone(state);
    const fresh = emptyState();
    s.items = [];
    s.failed = [];
    s.counts = fresh.counts;
    s.consecutiveFail = 0;
    s.recent = []; s.goneOk = false;
    s.lastError = null;
    delete s.batch;
    // 暂停只有用户点「继续」能解除：暂停中清空只清名单与计数，status/pause 原样保留，
    // 否则「清空 + 再入队」会绕过风控/连续失败/试跑暂停直接开跑
    if (s.status !== 'paused') { s.pause = null; s.status = 'idle'; }
    return s;                                              // trial 保留：清空不重置试跑进度与通过标记
  }

  function requeueFailed(state, now) {
    const s = clone(state);
    if (!s.failed.length) return s;
    const wasEmpty = s.items.length === 0;
    const inQueue = new Set(s.items.map((i) => i.uid));
    let added = 0;
    for (const f of s.failed) {
      if (inQueue.has(f.uid)) continue;
      inQueue.add(f.uid);
      const { failedAt, reason, tries, deferred, streak, ...item } = f;   // eslint-disable-line no-unused-vars
      s.items.push({ ...item, addedAt: now });
      added++;
    }
    s.failed = [];
    bumpBatch(s, wasEmpty, added);
    if (s.status === 'idle' && s.items.length) {           // 与 enqueue 一致：把空闲队列拉起来 = 新一批，不带上一批的旧账
      s.status = 'running'; s.autoRetries = 0; s.recent = []; s.goneOk = false; s.consecutiveFail = 0;
    }
    return s;
  }

  // ── 后台服务（本文件下半）：持久化 + 执行权租约 + 消息处理 ─────────────
  // 只在扩展后台（service worker）里实例化一份；内容脚本经 chrome.runtime 消息访问。
  // 执行权（租约）只存内存：后台被休眠重启后租约丢失，由原执行标签页的下一条消息重新取得。
  // 吊销：暂停/清空/自动暂停/跑空会打断当前这次开跑。被打断的标签页即使之后队列又变回 running，
  // 也只能经新的 claim 重新开跑（执行器每次开跑都强制刷新白名单），旧执行器的 next/sleep/report
  // 不再授予它执行权。吊销同样只存内存：后台重启后清空，不妨碍原标签页续跑。

  const AUTO_PAUSE_CODES = new Set(['ratelimited', 'whitelist']);
  const MAX_SLEEP_MS = 1000;
  const storeKey = (myUid) => `wb_queue_${myUid}`;
  const skipKey = (myUid) => `wb_skip_${myUid}`;

  // "不再尝试"名单：{ [uid]: { at: 记入时刻, k: 'g' 账号不存在 | 'f' 拉黑失败 } }。读出时丢掉损坏与过期的条目
  function reviveSkip(raw, t) {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const key of Object.keys(raw)) {
      const uid = N(key);
      const v = raw[key];
      const at = v && typeof v === 'object' ? v.at : NaN;
      if (uid && typeof at === 'number' && Number.isFinite(at) && t - at < SKIP_TTL_MS) out[uid] = { at, k: v.k === 'g' ? 'g' : 'f' };
    }
    return out;
  }

  // 存储里读出的对象补齐缺省字段，防止旧版本/损坏数据让纯函数崩溃
  function reviveState(raw) {
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.items)) return emptyState();
    const base = emptyState();
    const s = {
      ...base,
      ...raw,
      counts: { ...base.counts, ...(raw.counts || {}) },
      failed: Array.isArray(raw.failed) ? raw.failed : [],
      trial: { ...base.trial, ...(raw.trial || {}) },
    };
    // 本批总数：旧数据没有 / 损坏时，非空队列补成当前剩余人数，空队列不带
    const b = raw.batch;
    const validBatch = b && typeof b === 'object' && typeof b.total === 'number'
      && Number.isFinite(b.total) && b.total >= 0;
    if (validBatch) s.batch = { total: b.total };
    else if (s.items.length) s.batch = { total: s.items.length };
    else delete s.batch;
    delete s.recentReq;                                    // 旧版按请求算的失败率窗口，已不用
    return s;
  }

  function createQueueService(opts) {
    const store = opts.store;
    const now = opts.now || (() => Date.now());
    const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    // 提交后回调（看板任务记录的旁路，见 docs/superpowers/specs/2026-12-19-task-dashboard-design.md §10）：
    // 每次让状态提交（commit 落盘成功 / commitStop 内存已更新）的消息处理完后，在串行链内调用一次
    // onCommit({ op, myUid, msg, before, after, reply })。回调同步抛错或返回被拒绝的 promise 都只告警，
    // 不等待它、不改变回复。get/claim/next/sleep 与被忽略的 report（未提交）不调用。
    const onCommit = typeof opts.onCommit === 'function' ? opts.onCommit : null;
    const skipMax = Number.isInteger(opts.skipMax) && opts.skipMax > 0 ? opts.skipMax : SKIP_MAX;   // 单测注入

    const states = new Map();   // myUid -> State（已从存储加载的）
    const leases = new Map();   // myUid -> { tabId, until }
    const chains = new Map();   // myUid -> Promise（同一账号的消息串行处理）
    const holders = new Map();  // myUid -> Set<tabId>：本次运行以来取得过执行权的标签页
    const revoked = new Map();  // myUid -> Set<tabId>：被打断的标签页，须重新 claim 才能再取得执行权
    // 已关闭的标签页：Chrome 同一浏览器会话内不复用标签页 id，关闭后它迟到的消息（如关闭时正在睡眠的 sleep）
    // 一律不得再取得执行权，否则会给死标签页续上 30 秒租约、挡住别的标签页接手。只存内存，后台重启后清空。
    const closedTabs = new Set();
    const skips = new Map();    // myUid -> { [uid]: at }："不再尝试"名单（已从存储加载的）

    async function loadSkip(myUid) {
      if (skips.has(myUid)) return skips.get(myUid);
      const key = skipKey(myUid);
      const rec = (await store.get(key)) || {};
      const m = reviveSkip(rec[key], now());
      skips.set(myUid, m);
      return m;
    }
    // 入队用：此刻没过期的条目（uid -> 'g' | 'f'）。读不出来就当没有（名单是旁路，绝不挡住入队）
    async function liveSkip(myUid) {
      try {
        const m = await loadSkip(myUid);
        const t = now();
        const out = new Map();
        for (const u of Object.keys(m)) if (t - m[u].at < SKIP_TTL_MS) out.set(u, m[u].k);
        return out;
      } catch (e) {
        console.warn('[WB] 读取"不再尝试"名单失败（本次入队不跳过任何人）', e);
        return null;
      }
    }
    // 改名单并落盘：顺手清掉过期的、超出 SKIP_MAX 时丢最旧的。任何失败只告警——名单是旁路，绝不影响队列。
    async function updateSkip(myUid, mutate) {
      try {
        const t = now();
        const m = reviveSkip(await loadSkip(myUid), t);
        mutate(m, t);
        let keys = Object.keys(m);
        if (keys.length > skipMax) {
          keys = keys.sort((a, b) => m[b].at - m[a].at).slice(0, skipMax);
          const kept = {};
          for (const k of keys) kept[k] = m[k];
          skips.set(myUid, kept);
        } else {
          skips.set(myUid, m);
        }
        await store.set({ [skipKey(myUid)]: skips.get(myUid) });
      } catch (e) {
        console.warn('[WB] 写入"不再尝试"名单失败（不影响队列）', e);
      }
    }

    function holder(myUid) {
      const l = leases.get(myUid);
      if (!l) return null;
      if (now() > l.until) { leases.delete(myUid); return null; }
      return l.tabId;
    }
    const setOf = (m, myUid) => { if (!m.has(myUid)) m.set(myUid, new Set()); return m.get(myUid); };
    function grant(myUid, tabId) {
      leases.set(myUid, { tabId, until: now() + LEASE_MS });
      setOf(holders, myUid).add(tabId);
    }
    function release(myUid) { leases.delete(myUid); }
    // 停止型释放：释放执行权，并吊销本次运行里取得过执行权的所有标签页（含租约已过期但执行器可能还活着的）
    function revoke(myUid) {
      leases.delete(myUid);
      const r = setOf(revoked, myUid);
      for (const t of setOf(holders, myUid)) r.add(t);
      holders.delete(myUid);
    }
    const isRevoked = (myUid, tabId) => revoked.has(myUid) && revoked.get(myUid).has(tabId);
    const runnable = (s) => s.status === 'running' && s.items.length > 0;
    // 持有者续约；无人持有（含后台重启后）且队列可跑、且该标签页未被吊销时授予给 tabId。返回当前持有者
    function touch(myUid, tabId, s) {
      const h = holder(myUid);
      if (closedTabs.has(tabId)) return h;
      if (h === tabId || (h === null && tabId != null && runnable(s) && !isRevoked(myUid, tabId))) {
        grant(myUid, tabId);
        return tabId;
      }
      return h;
    }

    async function load(myUid) {
      if (states.has(myUid)) return states.get(myUid);
      const key = storeKey(myUid);
      const rec = (await store.get(key)) || {};
      const s = reviveState(rec[key]);
      states.set(myUid, s);
      return s;
    }
    // 让队列前进的操作：先落盘再提交到内存，落盘失败则内存不前进，保持两者一致
    async function commit(myUid, next, ctx) {
      await store.set({ [storeKey(myUid)]: next });
      states.set(myUid, next);
      if (ctx) ctx.after = next;
      return next;
    }
    // 让队列停下的操作（暂停/自动暂停/清空）：先改内存并吊销执行权，再落盘。
    // 落盘失败也照样停（否则用户点了暂停执行器还在跑），只在回复里附 persistError。
    async function commitStop(myUid, next, ctx) {
      states.set(myUid, next);
      revoke(myUid);
      if (ctx) ctx.after = next;                           // 内存已停：不论落盘成败都通知
      try {
        await store.set({ [storeKey(myUid)]: next });
        return { state: next };
      } catch (e) {
        return { state: next, persistError: String((e && e.message) || e) };
      }
    }

    function serial(myUid, fn) {
      const prev = chains.get(myUid) || Promise.resolve();
      const run = prev.then(fn, fn);
      chains.set(myUid, run.catch(() => {}));
      return run;
    }

    async function process(msg, myUid, tabId, ctx) {
      let s = await load(myUid);
      if (ctx) ctx.before = s;
      switch (msg.op) {
        case 'get':
          return { state: s };
        case 'enqueue': {
          delete msg.skipped;                              // 消息里夹带的 skipped 一律不读，只认下面自己算出来的
          const skip = await liveSkip(myUid);
          const r = enqueue(s, msg.entries, msg.source, now(), skip);
          // 被跳过的人（之前失败过 / 账号不存在）从消息里剔掉：旁路的任务记录读 msg.entries，不该把他们记成"待拉"。
          // 另附 msg.skipped（uid + 该记成什么状态），任务记录据此把本任务里原本"可补拉"的这些人改掉，免得补拉按钮永远亮着
          if (r.skipped && Array.isArray(msg.entries)) {
            const sk = new Set(r.skippedUids);
            msg.entries = msg.entries.filter((e) => !sk.has(N(e && e.uid)));
            msg.skipped = r.skippedUids.map((uid) => ({ uid, status: (skip && skip.get(uid) === 'g') ? 'gone' : 'failed' }));
          }
          await commit(myUid, r.state, ctx);
          return { state: r.state, added: r.added, dupes: r.dupes, skipped: r.skipped };
        }
        case 'drop': {
          // 把指定的人从队列与失败列表拿掉（看板「取消这个任务」；名单由后台从任务记录取，background.js 不放行页面直接发）
          const r = dropUids(s, msg.uids);
          if (r.state === s) return { state: s, removed: 0, removedFailed: 0 };
          await commit(myUid, r.state, ctx);
          if (s.status === 'running' && r.state.status !== 'running') revoke(myUid);   // 拿空了：本次运行到此结束
          // 被取消的失败者记进"不再尝试"（确认框说的是「失败的 N 人不再处理」；否则他们离开失败列表后会被新一批带回来）。
          // 被拿掉的排队者不记：他们没失败过，之后可以补拉。
          if (r.removedFailedUids.length) {
            await updateSkip(myUid, (m, t) => { for (const u of r.removedFailedUids) if (!m[u]) m[u] = { at: t, k: 'f' }; });
          }
          return { state: r.state, removed: r.removed, removedFailed: r.removedFailed };
        }
        case 'pause':
          return commitStop(myUid, pauseQueue(s, 'user', now()), ctx);
        case 'resume':
          return { state: await commit(myUid, resumeQueue(s), ctx) };
        case 'clear':
          return commitStop(myUid, clearQueue(s), ctx);
        case 'requeueFailed': {
          const next = await commit(myUid, requeueFailed(s, now()), ctx);
          // 用户明确要再试这些人：从"不再尝试"名单里拿掉（再失败会重新记上）
          const back = s.failed.map((f) => f.uid);
          if (back.length) await updateSkip(myUid, (m) => { for (const u of back) delete m[u]; });
          return { state: next };
        }
        case 'claim': {
          // 自动重试到点：在这里恢复（各标签页每 10 秒 claim 一次；get 只读不触发）
          const resumed = autoResumeDue(s, now());
          if (resumed !== s) { await commit(myUid, resumed, ctx); s = resumed; }
          const h = holder(myUid);
          const ok = runnable(s) && (h === null || h === tabId) && tabId != null && !closedTabs.has(tabId);
          if (ok) {                                        // 新一次开跑：解除该标签页的吊销
            if (revoked.has(myUid)) revoked.get(myUid).delete(tabId);
            grant(myUid, tabId);
          }
          return { ok, state: s };
        }
        case 'next': {
          if (!s.items.length) { if (holder(myUid) === tabId) release(myUid); return { stop: 'empty' }; }
          if (s.status !== 'running') { if (holder(myUid) === tabId) release(myUid); return { stop: 'not-running' }; }
          if (touch(myUid, tabId, s) !== tabId) return { stop: 'lock' };
          return { item: head(s) };
        }
        case 'report': {
          const h = holder(myUid);
          // 只拒绝"别的标签页正持有执行权"的情况；无人持有（后台重启、刚被暂停）时照收，
          // applyResult 自己会忽略不在队头的 uid，不会复活或重复计数
          if (h !== null && h !== tabId) return { stop: 'lock' };
          const next = applyResult(s, msg.uid, msg.result, now(), msg.detail, msg.personal === true);
          // 没收到回应的人第 2 次仍失败、被移入失败列表：对旁路（任务看板 tasklog 读 msg.result）来说这就是一次 fail。
          // 第 1 次（只是排到队尾）保持 transient，任务记录不动
          if (msg.result === 'transient' && next.failed.length > s.failed.length) msg.result = 'fail';
          if (next !== s) await commit(myUid, next, ctx);
          if (next !== s) {
            // "不再尝试"名单：
            //  - 记成账号不存在（执行器已过对照检查）→ 当场记；
            //  - 有人拉黑成功（ok / already）→ 把此前"还没定论"的失败者（失败条目带 streak 标记）记上：
            //    登录和接口是通的，他们的失败是他们自己的问题。触发整体暂停、用户中途暂停、跑空的那一串都等不到这一步，
            //    标记在继续 / 新一批时被状态机摘掉——不记（多半是登录失效 / 断网），他们只留在失败列表里。
            const goneNow = msg.result === 'gone' && (next.counts.gone || 0) > (s.counts.gone || 0);
            const settled = (msg.result === 'ok' || msg.result === 'already')
              ? s.failed.filter((f) => f.streak).map((f) => f.uid) : [];
            if (goneNow || settled.length) {
              const u = N(msg.uid);
              await updateSkip(myUid, (m, t) => {
                if (goneNow) m[u] = { at: t, k: 'g' };
                for (const x of settled) if (!m[x]) m[x] = { at: t, k: 'f' };   // 已有的条目（如 g）不改写
              });
            }
          }
          // 本次上报让队列停下（自动暂停 fails/trial，或跑空转 idle）：本次运行到此结束，
          // 之后即使用户点继续/再入队，也要走新的 claim 开跑
          if (s.status === 'running' && next.status !== 'running') revoke(myUid);
          else touch(myUid, tabId, next);
          return { state: next };
        }
        case 'autoPause': {
          if (!AUTO_PAUSE_CODES.has(msg.code)) return { error: `未知的自动暂停原因：${msg.code}` };
          return commitStop(myUid, pauseQueue(s, msg.code, now()), ctx);
        }
        case 'sleepCheck':
          return { keepGoing: touch(myUid, tabId, s) === tabId && s.status === 'running' };
        default:
          return { error: `未知的队列操作：${msg.op}` };
      }
    }

    function notify(evt) {
      try {
        const r = onCommit(evt);
        if (r && typeof r.then === 'function') r.then(null, (e) => console.warn('[WB] 队列提交后回调失败', e));
      } catch (e) {
        console.warn('[WB] 队列提交后回调失败', e);
      }
    }

    // 串行链内：处理消息，若有提交则在回复确定后通知 onCommit
    async function processAndNotify(msg, myUid, tabId) {
      const ctx = onCommit ? {} : null;
      const reply = await process(msg, myUid, tabId, ctx);
      if (ctx && 'after' in ctx) notify({ op: msg.op, myUid, msg, before: ctx.before, after: ctx.after, reply });
      return reply;
    }

    const OPS = new Set(['get', 'enqueue', 'pause', 'resume', 'clear', 'requeueFailed', 'drop',
      'claim', 'next', 'report', 'autoPause', 'sleep']);

    async function handle(msg, tabId) {
      if (!msg || typeof msg !== 'object') return { error: '消息格式错误' };
      const myUid = N(msg.myUid);
      if (!myUid) return { error: 'myUid 为空，拒绝操作队列' };
      if (!OPS.has(msg.op)) return { error: `未知的队列操作：${msg.op}` };
      try {
        if (msg.op === 'sleep') {
          // 睡眠在串行链之外进行：睡眠期间到达的暂停/清空等消息不被阻塞，醒来再判断是否继续
          const ms = Math.min(Math.max(0, Number(msg.ms) || 0), MAX_SLEEP_MS);
          await sleep(ms);
          return await serial(myUid, () => process({ op: 'sleepCheck' }, myUid, tabId));
        }
        return await serial(myUid, () => processAndNotify(msg, myUid, tabId));
      } catch (e) {
        return { error: String((e && e.message) || e) };
      }
    }

    function tabRemoved(tabId) {
      closedTabs.add(tabId);
      for (const [myUid, l] of leases) if (l.tabId === tabId) leases.delete(myUid);
      for (const m of [holders, revoked]) for (const set of m.values()) set.delete(tabId);
    }

    return { handle, tabRemoved };
  }

  const api = {
    TRIAL_LIMIT, FAIL_STREAK, WHITELIST_MAX_AGE_MS, LEASE_MS, SKIP_TTL_MS, SKIP_MAX,
    AUTO_RETRY_DELAYS_MS, autoResumeDue,
    emptyState, head, enqueue, dropUids, applyResult, pauseQueue, resumeQueue, clearQueue, requeueFailed, reviveState,
    createQueueService,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : (typeof self !== 'undefined' ? (self.WB = self.WB || {}) : {}));
