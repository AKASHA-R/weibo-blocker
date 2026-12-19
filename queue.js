'use strict';
// 后台拉黑队列：纯状态迁移（本文件上半）。
// 设计见 docs/superpowers/specs/2026-12-18-background-block-queue-design.md，
// 计划见 docs/superpowers/plans/2026-12-18-background-block-queue.md。
// 所有函数都是纯函数：不修改入参，返回新对象。队列状态只归后台服务所有，内容脚本不直接读写存储。
(function (root) {
  const core = (typeof module !== 'undefined' && module.exports) ? require('./core.js') : root;
  const N = core.normalizeUid;

  const TRIAL_LIMIT = 300;               // 首次试跑闸门：累计发出 300 个拉黑请求自动暂停
  const FAIL_ABORT = 3;                  // 连续失败（fail/transient）3 次自动暂停，同 blocker.js
  const WHITELIST_MAX_AGE_MS = 3600000;  // 运行中白名单超过 1 小时在下一个人之前再刷新
  const LEASE_MS = 30000;                // 执行权租约 30 秒无续约即失效

  // 计入"发出的拉黑请求"（试跑闸门）的结果；skipped 没发请求，不算
  const SENT_RESULTS = new Set(['ok', 'already', 'fail', 'transient']);
  const KNOWN_RESULTS = new Set(['ok', 'already', 'fail', 'transient', 'skipped']);

  function emptyState() {
    return {
      items: [],
      status: 'idle',
      pause: null,
      counts: { done: 0, already: 0, failed: 0, skipped: 0 },
      failed: [],
      consecutiveFail: 0,
      trial: { sent: 0, passed: false },
    };
  }

  // 浅层逐级拷贝：Item / FailedItem 本身视为不可变（从不原地修改），只拷贝容器
  function clone(state) {
    return {
      ...state,
      items: state.items.slice(),
      pause: state.pause ? { ...state.pause } : null,
      counts: { ...state.counts },
      failed: state.failed.slice(),
      trial: { ...state.trial },
    };
  }

  function head(state) {
    return (state && state.items && state.items.length) ? state.items[0] : null;
  }

  function enqueue(state, entries, source, now) {
    const s = clone(state);
    const inQueue = new Set(s.items.map((i) => i.uid));
    const taken = new Set();
    let added = 0, dupes = 0;
    for (const entry of entries || []) {
      const uid = N(entry && entry.uid);
      if (!uid) continue;                                  // 空 uid 直接丢弃，不计入 added/dupes
      if (inQueue.has(uid)) { dupes++; continue; }
      inQueue.add(uid);
      taken.add(uid);
      s.items.push({ uid, label: String((entry && entry.label) || ''), source: String(source || ''), addedAt: now });
      added++;
    }
    // 已在失败列表里的人重新入队：从失败列表收回，避免同一人同时出现在两处
    if (taken.size) s.failed = s.failed.filter((f) => !taken.has(f.uid));
    // 暂停只有用户点「继续」能解除：入队只把 idle 拉起来，不碰 paused
    if (s.status === 'idle' && s.items.length) s.status = 'running';
    return { state: s, added, dupes };
  }

  function applyResult(state, uid, result, now) {
    const h = head(state);
    // 上报到达时队列已被清空 / 该人已不在队头（例如别的标签页点了清空）：忽略，不复活、不计数
    if (!h || h.uid !== N(uid) || !KNOWN_RESULTS.has(result)) return state;
    const s = clone(state);

    if (SENT_RESULTS.has(result)) s.trial.sent++;

    if (result === 'ok' || result === 'already') {
      s.items.shift();
      s.counts.done++;                                     // done = 成功总数，already 是其子集
      if (result === 'already') s.counts.already++;
      s.consecutiveFail = 0;
    } else if (result === 'skipped') {
      s.items.shift();
      s.counts.skipped++;
    } else if (result === 'fail') {
      s.items.shift();
      s.failed.push({ ...h, failedAt: now });
      s.counts.failed++;
      s.consecutiveFail++;
    } else if (result === 'transient') {
      s.consecutiveFail++;                                 // 留在队头，不进失败列表
    }

    // 自动暂停只在运行中触发：用户已暂停时不改写原因
    if (s.status === 'running') {
      if (s.consecutiveFail >= FAIL_ABORT) {
        s.status = 'paused'; s.pause = { code: 'fails', at: now };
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
    if (s.status === 'paused') return s;                   // 已暂停：保留第一个原因（如 trial 不被 user 覆盖）
    s.status = 'paused';
    s.pause = { code, at: now };
    return s;
  }

  function resumeQueue(state) {
    const s = clone(state);
    if (s.status !== 'paused') return s;
    if (s.pause && s.pause.code === 'trial') s.trial.passed = true;   // 试跑暂停后点继续 = 试跑通过
    s.pause = null;
    s.consecutiveFail = 0;                                 // 用户确认后重新计数，避免继续后第一次失败就再停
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
    // 暂停只有用户点「继续」能解除：暂停中清空只清名单与计数，status/pause 原样保留，
    // 否则「清空 + 再入队」会绕过风控/连续失败/试跑暂停直接开跑
    if (s.status !== 'paused') { s.pause = null; s.status = 'idle'; }
    return s;                                              // trial 保留：清空不重置试跑进度与通过标记
  }

  function requeueFailed(state, now) {
    const s = clone(state);
    if (!s.failed.length) return s;
    const inQueue = new Set(s.items.map((i) => i.uid));
    for (const f of s.failed) {
      if (inQueue.has(f.uid)) continue;
      inQueue.add(f.uid);
      const { failedAt, ...item } = f;                     // eslint-disable-line no-unused-vars
      s.items.push({ ...item, addedAt: now });
    }
    s.failed = [];
    if (s.status === 'idle' && s.items.length) s.status = 'running';
    return s;
  }

  const api = {
    TRIAL_LIMIT, FAIL_ABORT, WHITELIST_MAX_AGE_MS, LEASE_MS,
    emptyState, head, enqueue, applyResult, pauseQueue, resumeQueue, clearQueue, requeueFailed,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : (typeof self !== 'undefined' ? (self.WB = self.WB || {}) : {}));
