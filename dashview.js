'use strict';
// 看板视图：由（队列状态、任务记录、当前时间）算出顶栏数字、任务列表行、人员名单。全部纯函数，不修改入参。
// 设计见 docs/superpowers/specs/2026-12-19-task-dashboard-design.md（任务状态以 §10.1 为准），
// 进度口径以 docs/superpowers/specs/2026-12-19-dashboard-v2-and-resume-design.md §5.1 为准（可拉含已清空），
// 看板改版新增的视图函数（分段条、速度、流水、抓取未完成条）见同一文件 §5.2 / §5.5；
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
    fails: `连续 ${core.QUEUE_FAIL_STREAK} 个人没拉黑成功（中间没有人成功），可能是断网、登录失效或触发了风控，已暂停`,
    whitelist: '白名单（我的关注）拉取失败，已暂停以防误伤',
    gone: '账号不存在的人太多（最近 10 人里 8 人），可能是判断出了问题，已暂停；确认无误后点继续，本批不再提醒',
  };

  const KIND_LABEL = { follows: '关注', likers: '点赞者', source: '来源' };

  // 任务列表排序：进行中 → 排队中 → 已暂停 → 有失败 → 有待核对 → 已清空 → 可见部分已拉完
  const STATE_ORDER = { running: 0, waiting: 1, paused: 2, failed: 3, unverified: 4, cleared: 5, done: 6 };

  // 进度环色调（spec 2026-12-19-dashboard-v2 §5.2 第 4 条）：失败红；已清空 / 待核对 / 已暂停琥珀；其余蓝
  const STATE_TONE = { failed: 'red', cleared: 'amber', unverified: 'amber', paused: 'amber' };

  // 分段条：顺序与文案固定（spec §5.2 第 5 条）
  const SEGMENTS = [
    ['blocked', '已拉黑'], ['pending', '待拉'], ['failed', '失败'], ['unverified', '待核对'],
    ['cleared', '已清空未拉'], ['skipped', '跳过'], ['dup', '已在其他任务'],
  ];

  // 实时流水 / 速度只看这几种结果；速度只算拉黑成功的两种。
  // gone（账号不存在，2026-12-19 合入 main）照 main 的口径算「跳过」的一种：进流水，主视觉不发粒子（dashstage 只认 done/already/failed）
  const EVENT_STATUS = new Set(['done', 'already', 'failed', 'skipped', 'gone']);
  const SKIPPED_STATUS = new Set(['skipped', 'gone']);   // 跳过 = 我关注的 + 账号不存在（同 _taskRow 的 skipped、_matches 的「跳过」筛选）
  const BLOCKED_STATUS = new Set(['done', 'already']);
  const FEED_LIMIT = 8;
  const RATE_MINUTES = 30;
  const RATE_MINUTES_MAX = 1440;
  const MINUTE_MS = 60000;

  // 续抓记录过期时间：与 sweeplog.js 的 SWEEP_TTL_MS 一致（7 天），两处要一起改
  const SWEEP_TTL_MS = 7 * 86400000;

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

  // 正数原样，其余（缺失、0、负数、非数字、Infinity）为 0
  function _posNum(x) {
    const n = Number(x);
    return (Number.isFinite(n) && n > 0) ? n : 0;
  }

  // 百分比：分子为 0 才是 0%、分子到顶才是 100%，中间值钳到 1–99——还有人没拉完不显示 100%，拉过人不显示 0%
  // （审查修正：裸 Math.round 会让 199/200 读成「已完成」）。调用方保证 den > 0
  function _pct(num, den) {
    if (num <= 0) return 0;
    if (num >= den) return 100;
    return Math.min(99, Math.max(1, Math.round(num / den * 100)));
  }

  function _nowOf(now) {
    return (now != null && Number.isFinite(Number(now))) ? Number(now) : Date.now();
  }

  // 逐个任务、逐个人遍历 peopleByTask（存储读来的，任何一层坏数据都跳过不抛错）
  function _eachPerson(peopleByTask, fn) {
    if (!peopleByTask || typeof peopleByTask !== 'object') return;
    for (const taskId of Object.keys(peopleByTask)) {
      for (const [uid, rec] of _peopleEntries(peopleByTask[taskId])) fn(taskId, uid, rec);
    }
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
    // 可拉 = queued(含待核对) + done + already + failed + cleared；skipped/dup 不进分母。
    // cleared 进分母：被清空的人能一键补拉，属于「没拉完」（spec 2026-12-19-dashboard-v2-and-resume-design.md §5.1，取代旧 §10.1）
    const reachable = c.pending + c.unverified + blocked + c.failed + c.cleared;
    // 可补拉（「继续这个任务」放回队列的人）= 已清空 + 待核对，与 tasklog.resumeCandidates 同一判据。
    // 失败的人不算（2026-12-20 用户：「只要失败一次就直接跳过…不要再有这个人了」）
    const resumable = c.cleared + c.unverified;
    const percent = reachable > 0 ? _pct(blocked, reachable) : 0;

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
      tone: hasOwn(STATE_TONE, state) ? STATE_TONE[state] : 'blue',
      blocked, reachable, percent, resumable,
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
    const nowMs = _nowOf(now);
    const t0 = todayStart(nowMs);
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

    // 速度与今天跳过：同 todayBlocked，只算索引里的任务（已移除任务的记录不计，spec §5.2）
    const liveByTask = Object.create(null);   // 任务 id 是外部数据，不让 __proto__ 之类的键碰原型
    for (const m of live) liveByTask[m.id] = peopleOf(m.id);
    const rate = rateSeries(liveByTask, nowMs);
    const todayDone = today.size;
    const denom = todayDone + qv.itemCount;

    return {
      status: qv.status,
      pauseText,
      autoRetryPending: qv.status === 'paused' && core.queueRetryPending(qv.pause),   // 看板据此显示「停止自动重试」
      remaining: qv.itemCount,
      untracked,
      todayBlocked: todayDone,
      // 今天的进度：已拉 ÷（已拉 + 队列剩余）；今天没拉且队列空时没有可说的进度 → null
      todayPercent: denom > 0 ? _pct(todayDone, denom) : null,
      todaySkipped: todaySkipped(liveByTask, nowMs),
      rateNow: rate[rate.length - 1],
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

  // ── 看板改版（spec 2026-12-19-dashboard-v2-and-resume-design.md §5.2 / §5.5）──

  // 分段条：row 为 summarize(...).tasks 的一行；人数为 0（或坏值）的段不返回
  function segments(row) {
    const r = (row && typeof row === 'object') ? row : {};
    const out = [];
    for (const [key, label] of SEGMENTS) {
      const count = Number(r[key]);
      if (Number.isFinite(count) && count > 0) out.push({ key, label, count });
    }
    return out;
  }

  // 最近 minutes 分钟每分钟拉黑成功（done/already）的人数，最旧在前。
  // 第 i 格 = at 落在 [now - (minutes - i) 分钟, now - (minutes - i - 1) 分钟) 的人；at 缺失 / 非正数 / 不早于 now 的不计。
  // 同一 uid 出现在多个任务里只算一次（取最晚的那条）。只读记录里的 status，不需要队列。
  function rateSeries(peopleByTask, now, minutes) {
    const m = Math.trunc(Number(minutes));
    const len = (m >= 1 && m <= RATE_MINUTES_MAX) ? m : RATE_MINUTES;   // 非有限数 / 越界 → 30
    const t = _nowOf(now);
    const start = t - len * MINUTE_MS;
    const latest = new Map();
    _eachPerson(peopleByTask, (taskId, uid, rec) => {
      if (!BLOCKED_STATUS.has(rec.status)) return;
      const at = _posNum(rec.at);
      if (!(at >= start && at < t)) return;
      if (!(latest.get(uid) >= at)) latest.set(uid, at);
    });
    const out = new Array(len).fill(0);
    for (const at of latest.values()) out[Math.floor((at - start) / MINUTE_MS)]++;
    return out;
  }

  // 实时流水：最近的 done/already/failed/skipped/gone（at > 0），按 at 降序、同 at 保持遍历顺序，截到 limit 条。
  // now 为有限数时排除 at > now 的记录（时钟回拨等造成的未来时间不能进流水：主视觉按见过的最大 at 判「新结果」，
  // 一条未来时间会让之后所有真实结果都不发粒子）；at === now 保留。不给 now 时不过滤。先过滤再排序截断。
  function recentEvents(peopleByTask, limit, now) {
    const l = Math.trunc(Number(limit));
    const n = (limit != null && l >= 0) ? l : FEED_LIMIT;
    const cap = (now != null && Number.isFinite(Number(now))) ? Number(now) : Infinity;
    const out = [];
    _eachPerson(peopleByTask, (taskId, uid, rec) => {
      const status = rec.status;
      if (!EVENT_STATUS.has(status)) return;
      const at = _posNum(rec.at);
      if (!at || at > cap) return;
      out.push({ uid, label: String(rec.label || ''), status, statusText: PERSON_STATUS_TEXT[status], at, taskId });
    });
    out.sort((a, b) => b.at - a.at);   // 稳定排序
    return out.slice(0, n);
  }

  // 今天（本地零点起）被跳过（我关注的 / 账号不存在）的人数，按 uid 去重
  function todaySkipped(peopleByTask, now) {
    const t0 = todayStart(_nowOf(now));
    const t1 = _tomorrowStart(t0);
    const seen = new Set();
    _eachPerson(peopleByTask, (taskId, uid, rec) => {
      if (!SKIPPED_STATUS.has(rec.status)) return;
      const at = _posNum(rec.at);
      if (at >= t0 && at < t1) seen.add(uid);
    });
    return seen.size;
  }

  // 抓取未完成条：sweeps 为存储里 wb_sweeps_${myUid} 的原值（不可信）。
  // 只给未过期（扫描时间 createdAt 起 7 天内，刚好 7 天还算；与 sweeplog.js 同一判据）且还有 pending 来源的目标，
  // 按 updatedAt 降序（缺省用 createdAt）。没有 createdAt 的记录判不了是否过期，不返回。
  // 来源只认 kind follows/likers、status pending/done；given-up 与不认识的状态不进 done/total。
  function sweepRows(sweeps, now) {
    if (!sweeps || typeof sweeps !== 'object' || Array.isArray(sweeps)) return [];
    const t = _nowOf(now);
    const rows = [];
    for (const key of Object.keys(sweeps)) {
      const rec = sweeps[key];
      if (!rec || typeof rec !== 'object' || Array.isArray(rec) || !Array.isArray(rec.sources)) continue;
      // 判活与 sweeplog.js 一致：键是数字 uid（拼进链接）且等于归一化后的 targetUid、createdAt 是有限正数。
      // 键对不上的记录后台与面板都当不存在，「忽略」（按 targetUid 删）也删不掉，不能显示
      const uid = N(rec.targetUid);
      if (!/^\d+$/.test(key) || uid !== key) continue;
      if (typeof rec.createdAt !== 'number') continue;
      const createdAt = _posNum(rec.createdAt);
      if (!createdAt || t - createdAt > SWEEP_TTL_MS) continue;
      const updatedAt = _posNum(rec.updatedAt) || createdAt;
      let pending = 0, done = 0, fTotal = 0, fDone = 0, pTotal = 0, pDone = 0;
      for (const s of rec.sources) {
        if (!s || typeof s !== 'object') continue;
        if (s.kind !== 'follows' && s.kind !== 'likers') continue;
        if (s.status !== 'pending' && s.status !== 'done') continue;
        const isDone = s.status === 'done';
        if (isDone) done++; else pending++;
        if (s.kind === 'follows') { fTotal++; if (isDone) fDone++; } else { pTotal++; if (isDone) pDone++; }
      }
      if (pending === 0) continue;
      const name = typeof rec.targetName === 'string' ? rec.targetName.trim() : '';
      rows.push({
        targetUid: uid,
        title: name ? `@${name} 的受众` : `UID ${uid} 的受众`,
        done, total: done + pending,
        followsText: fTotal === 0 ? '' : (fDone === fTotal ? '关注已抓 ✓' : '关注没抓'),
        postsDone: pDone, postsTotal: pTotal,
        url: `https://weibo.com/u/${uid}`,
        updatedAt,
      });
    }
    rows.sort((a, b) => b.updatedAt - a.updatedAt);
    return rows.map(({ updatedAt, ...r }) => r);
  }

  const api = { todayStart, formatCount, formatEta, summarize, personRows, filterCounts, PERSON_STATUS_TEXT,
    segments, rateSeries, recentEvents, todaySkipped, sweepRows };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
