'use strict';
// 看板视图：由（队列状态、任务记录、当前时间）算出顶栏数字、任务列表行、人员名单。全部纯函数，不修改入参。
// 设计见 docs/superpowers/specs/2026-12-19-task-dashboard-design.md（进度口径与任务状态以 §10.1 为准），
// 计划见 docs/superpowers/plans/2026-12-19-task-dashboard.md「Task 3」。
// 数据形状来自 tasklog.js（TaskMeta、people），但本文件不 require 它：看板页面只读存储、只渲染。
(function (root) {
  const core = (typeof module !== 'undefined' && module.exports) ? require('./core.js') : root;
  const N = core.normalizeUid;
  const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

  // 逐字复制自 ui.js 的 QUEUE_PAUSE_TEXT（微博页面小条上的暂停原因），两处要一起改
  const QUEUE_PAUSE_TEXT = {
    user: '已暂停',
    trial: '首次试跑已满 300 人：请到微博抽查几个人是否真被拉黑、有无异常提示，没问题再点继续',
    ratelimited: '触发微博限流，冷却后仍未恢复，已暂停',
    fails: '失败的人太多（连续 3 人，或最近 10 人里 5 人），可能触发了风控或登录失效，已暂停',
    whitelist: '白名单（我的关注）拉取失败，已暂停以防误伤',
    gone: '账号不存在的人太多（最近 10 人里 8 人），可能是判断出了问题，已暂停；确认无误后点继续，本批不再提醒',
  };

  const KIND_LABEL = { follows: '关注', likers: '点赞者', source: '来源' };

  // 任务列表排序：进行中 → 排队中 → 已暂停 → 有失败 → 有待核对 → 已清空 → 可见部分已拉完
  const STATE_ORDER = { running: 0, waiting: 1, paused: 2, failed: 3, unverified: 4, cleared: 5, done: 6 };

  const PERSON_STATUS_TEXT = {
    done: '已拉黑',
    already: '已拉黑（此前已拉）',
    skipped: '跳过 · 我关注的',
    gone: '跳过 · 账号不存在或已注销',
    failed: '失败',
    dup: '已在其他任务',
    cleared: '已清空',
    unverified: '待核对',
  };

  const FILTERS = ['all', 'pending', 'blocked', 'skipped', 'failed', 'cleared', 'dup', 'unverified'];

  // 能识别的人员状态（_effectiveStatus 之后）。其余状态在计数、名单、筛选里一律排除，三处口径一致
  const KNOWN_STATUS = new Set(['queued', 'unverified', 'done', 'already', 'failed', 'skipped', 'gone', 'cleared', 'dup']);

  // ── 格式化 ───────────────────────────────────────────────

  function todayStart(now) {
    const d = new Date(now);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  // 次日本地零点（按日历加一天，夏令时切换日不是 24 小时）
  function _tomorrowStart(t0) {
    const d = new Date(t0);
    d.setDate(d.getDate() + 1);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  // 千分位：不依赖 toLocaleString（各环境区域设置不同，输出不稳定）
  function formatCount(n) {
    const v = Math.trunc(Number(n) || 0);
    const digits = String(Math.abs(v)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return v < 0 ? '-' + digits : digits;
  }

  // 预计剩余时间：按分钟向上取整后再拆小时，避免出现「1 小时 60 分钟」；整小时不写「0 分钟」
  function formatEta(seconds) {
    const s = Number(seconds);
    if (!(s > 0)) return '';
    if (s < 60) return '不到 1 分钟';
    const totalMin = Math.ceil(s / 60);
    if (totalMin < 60) return `约 ${totalMin} 分钟`;
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    return m ? `约 ${h} 小时 ${m} 分钟` : `约 ${h} 小时`;
  }

  // ── 内部工具 ─────────────────────────────────────────────

  // 存储里可能还没有队列（从未入队）或结构不全：缺什么补什么，不抛错
  function _queueView(queue) {
    const q = (queue && typeof queue === 'object') ? queue : {};
    const items = Array.isArray(q.items) ? q.items : [];
    const uids = items.map((i) => N(i && i.uid));
    return {
      status: (q.status === 'running' || q.status === 'paused') ? q.status : 'idle',
      pause: q.pause || null,
      itemCount: items.length,
      failedCount: Array.isArray(q.failed) ? q.failed.length : 0,
      uids,
      inQueue: new Set(uids),
      headUid: uids.length ? uids[0] : null,
    };
  }

  function _uidSet(queueItemUids) {
    const out = new Set();
    for (const u of (queueItemUids || [])) out.add(N(u));
    return out;
  }

  // 也接受人员键在存储里的原样 { people: {...} }（plan Global Constraints 的 wb_task_* 形状）：
  // 微博 uid 是数字串，不会有名为 people 的人；值上没有 status 才认作外壳，避免误拆
  function _peopleEntries(people) {
    if (!people || typeof people !== 'object') return [];
    if (hasOwn(people, 'people') && people.people && typeof people.people === 'object' && !hasOwn(people.people, 'status')) {
      people = people.people;
    }
    return Object.keys(people).map((k) => [N(k), people[k] || {}]);
  }

  // 记录为 queued 但已不在队列里的人（后台在两次写之间被终止等）→ 待核对，不计入待拉也不计入已拉
  function _effectiveStatus(rec, uid, inQueue) {
    const st = rec.status;
    if (st === 'queued' && !inQueue.has(uid)) return 'unverified';
    return st;
  }

  function _isNum(x) {
    if (x == null || x === '') return false;
    return Number.isFinite(Number(x));
  }

  function _wallText(meta) {
    const total = meta.totalCount, fetched = meta.fetchedCount;
    if (!_isNum(total) || !_isNum(fetched) || !(Number(total) > Number(fetched))) return null;
    const t = formatCount(total), f = formatCount(fetched);
    if (meta.kind === 'follows') return `TA 共 ${t} 个关注，平台只开放 ${f} 个，其余无法获取`;
    if (meta.kind === 'likers') return `这条微博共 ${t} 个赞，平台只开放 ${f} 个，其余无法获取`;
    return null;
  }

  function _taskRow(meta, people, qv) {
    const c = { pending: 0, unverified: 0, done: 0, already: 0, failed: 0, skipped: 0, gone: 0, cleared: 0, dup: 0 };
    let ownsHead = false;
    for (const [uid, rec] of _peopleEntries(people)) {
      const st = _effectiveStatus(rec, uid, qv.inQueue);
      if (st === 'queued') {
        c.pending++;
        if (uid === qv.headUid) ownsHead = true;
      } else if (hasOwn(c, st)) {
        c[st]++;
      }
      // 未知状态：不计入任何一类（宁可少算，也不把来路不明的人算进分母）
    }
    const blocked = c.done + c.already;
    // 可拉 = queued(含待核对) + done + already + failed；skipped/cleared/dup 不进分母（spec §10.1）
    const reachable = c.pending + c.unverified + blocked + c.failed;

    // 待核对的人没确定处理完：不能落到「可见部分已拉完」（spec §2「全部处理完」才写；反目标 2）
    let state, stateText;
    if (c.pending > 0) {
      if (qv.status === 'paused') { state = 'paused'; stateText = '已暂停'; }
      else if (qv.status === 'running' && ownsHead) { state = 'running'; stateText = '进行中'; }
      else { state = 'waiting'; stateText = '排队中'; }
    } else if (c.failed > 0) {
      state = 'failed'; stateText = `有 ${c.failed} 人失败`;
    } else if (c.unverified > 0) {
      state = 'unverified'; stateText = `有 ${c.unverified} 人待核对`;
    } else if (c.cleared > 0) {
      state = 'cleared'; stateText = `已清空，${c.cleared} 人未拉`;
    } else {
      state = 'done'; stateText = '可见部分已拉完';
    }

    return {
      id: meta.id,
      title: meta.title || meta.id || '',
      kindLabel: hasOwn(KIND_LABEL, meta.kind) ? KIND_LABEL[meta.kind] : '',
      state, stateText,
      blocked, reachable,
      pending: c.pending, unverified: c.unverified, failed: c.failed,
      skipped: c.skipped + c.gone, cleared: c.cleared, dup: c.dup,   // 跳过 = 我关注的 + 账号不存在
      wallText: _wallText(meta),
      updatedAt: Number(meta.updatedAt) || 0,
    };
  }

  // ── 顶栏 + 任务列表 ───────────────────────────────────────

  function summarize({ queue, index, peopleByTask, now } = {}) {
    const qv = _queueView(queue);
    const byTask = (peopleByTask && typeof peopleByTask === 'object') ? peopleByTask : {};
    const metas = (index && Array.isArray(index.tasks)) ? index.tasks : [];

    let pauseText = '';
    if (qv.status === 'paused') {
      const code = qv.pause && qv.pause.code;
      pauseText = (hasOwn(QUEUE_PAUSE_TEXT, code) ? QUEUE_PAUSE_TEXT[code] : QUEUE_PAUSE_TEXT.user)
        + core.queueRetryNote(qv.pause, queue && queue.autoRetries);   // 与小条同源：几点自动重试 / 已停止 / 已用完
    }

    const live = metas.filter((m) => m && m.id);
    const peopleOf = (id) => (hasOwn(byTask, id) ? byTask[id] : null);

    // 今天已拉黑的人数：索引里各任务人员中 done/already 且 at 落在 [本地零点, 次日零点)，按 uid 去重
    const t0 = todayStart(Number.isFinite(Number(now)) && now != null ? Number(now) : Date.now());
    const t1 = _tomorrowStart(t0);
    const today = new Set();
    // 队列里有、但没有任何任务记为待拉的人（看板上线前入队的残留、记录写失败等）
    const claimed = new Set();
    for (const m of live) {
      for (const [uid, rec] of _peopleEntries(peopleOf(m.id))) {
        const at = Number(rec.at);
        if ((rec.status === 'done' || rec.status === 'already') && at >= t0 && at < t1) today.add(uid);
        if (rec.status === 'queued' && qv.inQueue.has(uid)) claimed.add(uid);
      }
    }
    // 索引里的当日已拉黑名单（含不属于任何任务、或任务已被移除的人），与人员记录取并集
    const td = index && index.today;
    if (td && td.day === t0 && Array.isArray(td.uids)) for (const u of td.uids) today.add(String(u));
    let untracked = 0;
    for (const uid of qv.uids) if (!claimed.has(uid)) untracked++;

    const tasks = live.map((m) => _taskRow(m, peopleOf(m.id), qv));
    tasks.sort((a, b) => (STATE_ORDER[a.state] - STATE_ORDER[b.state]) || (b.updatedAt - a.updatedAt));

    return {
      status: qv.status,
      pauseText,
      autoRetryPending: qv.status === 'paused' && core.queueRetryPending(qv.pause),   // 看板据此显示「停止自动重试」
      remaining: qv.itemCount,
      untracked,
      todayBlocked: today.size,
      etaText: qv.status === 'running' ? formatEta(qv.itemCount) : '',   // 每秒 1 个
      failedTotal: qv.failedCount,
      // 传给 personRows 的 headUid：只有队列在跑时队头才是「处理中」，暂停/空闲为 null
      activeHeadUid: qv.status === 'running' ? qv.headUid : null,
      tasks,
    };
  }

  // ── 人员名单 ─────────────────────────────────────────────

  function _matches(status, filter) {
    if (filter === 'all') return true;
    if (filter === 'pending') return status === 'queued';
    if (filter === 'blocked') return status === 'done' || status === 'already';
    if (filter === 'skipped') return status === 'skipped' || status === 'gone';
    return status === filter;
  }

  // headUid：传 summarize(...).activeHeadUid（队列暂停/空闲时为 null）；队头属于本任务且为 queued 时那一行显示「处理中」
  // filter 缺省为 'all'；label 为空时原样给空串，由渲染层决定显示 UID
  function personRows(people, queueItemUids, headUid, filter) {
    const inQueue = _uidSet(queueItemUids);
    const head = headUid == null ? null : N(headUid);
    const f = FILTERS.includes(filter) ? filter : 'all';
    const rows = [];
    for (const [uid, rec] of _peopleEntries(people)) {
      const status = _effectiveStatus(rec, uid, inQueue);
      if (!KNOWN_STATUS.has(status) || !_matches(status, f)) continue;
      let statusText;
      if (status === 'queued') statusText = (head && uid === head) ? '处理中' : '待拉';
      else statusText = PERSON_STATUS_TEXT[status];
      rows.push({ uid, label: String(rec.label || ''), status, statusText, at: Number(rec.at) || 0 });
    }
    rows.sort((a, b) => b.at - a.at);   // 稳定排序：同一时间保持原顺序
    return rows;
  }

  function filterCounts(people, queueItemUids) {
    const inQueue = _uidSet(queueItemUids);
    const out = {};
    for (const f of FILTERS) out[f] = 0;
    for (const [uid, rec] of _peopleEntries(people)) {
      const status = _effectiveStatus(rec, uid, inQueue);
      if (!KNOWN_STATUS.has(status)) continue;
      for (const f of FILTERS) if (_matches(status, f)) out[f]++;
    }
    return out;
  }

  const api = { todayStart, formatCount, formatEta, summarize, personRows, filterCounts, PERSON_STATUS_TEXT };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
