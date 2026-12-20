'use strict';
// 任务记录：按来源（某人的关注 / 某条微博的点赞者）记录入队人员与处理结果，供看板显示进度。
// 设计见 docs/superpowers/specs/2026-12-19-task-dashboard-design.md（§10 优先），
// 计划见 docs/superpowers/plans/2026-12-19-task-dashboard.md Task 1。
// 本文件上半是纯状态迁移（不修改入参，返回新对象）；下半是后台服务包装。
// 任务记录是队列的**旁路**：只在队列服务提交状态之后被动更新，写失败只告警，绝不影响队列；
// 本模块不读写 wb_queue_*。
//
// 存储：索引 wb_tasks_${myUid} = { tasks: TaskMeta[], owner: { [uid]: taskId } }
//       人员 wb_task_${myUid}_${taskId} = { people: { [uid]: { label, status, at } } }
// owner 只登记状态为 queued 或 failed 的人（即「此刻由哪个任务负责」）。
(function (root) {
  const core = (typeof module !== 'undefined' && module.exports) ? require('./core.js') : root;
  const N = core.normalizeUid;

  // 上报结果 -> 人员状态；不在表里的结果不改记录。transient（没收到回应、排到队尾再试 1 次）不改；
  // 第 2 次仍失败、进失败列表时，队列服务已把它改写成 fail 再到这里
  const RESULT_STATUS = { ok: 'done', already: 'already', skipped: 'skipped', fail: 'failed', gone: 'gone' };
  const OWNED = new Set(['queued', 'failed']);
  const META_FIELDS = ['title', 'targetUid', 'targetName', 'postId', 'totalCount', 'fetchedCount',
    'excludedWhitelist', 'excludedBlocked'];
  const NUM_FIELDS = new Set(['totalCount', 'fetchedCount', 'excludedWhitelist', 'excludedBlocked']);

  function emptyIndex() {
    return { tasks: [], owner: {} };
  }

  function taskIdFor(task, source) {
    if (task && task.kind === 'follows' && N(task.targetUid)) return `follows:${N(task.targetUid)}`;
    if (task && task.kind === 'likers' && task.postId != null && String(task.postId).trim()) {
      return `likers:${String(task.postId).trim()}`;
    }
    return `source:${source == null ? '' : String(source)}`;
  }

  function ownerOf(index, uid) {
    const u = N(uid);
    if (!u || !index || !index.owner) return null;
    return Object.prototype.hasOwnProperty.call(index.owner, u) ? index.owner[u] : null;
  }

  function cleanField(k, v) {
    if (v == null) return null;
    if (k === 'targetUid') return N(v) || null;
    if (NUM_FIELDS.has(k)) { const n = Number(v); return Number.isFinite(n) ? n : null; }
    return String(v);
  }

  // 新建或合并任务元数据：新值为 null/undefined 时保留旧值；createdAt 不变，updatedAt = now
  function mergeMeta(old, taskId, task, source, now) {
    const kind = taskId.startsWith('follows:') ? 'follows' : taskId.startsWith('likers:') ? 'likers' : 'source';
    const meta = old ? { ...old } : {
      id: taskId, kind, title: null, targetUid: null, targetName: null, postId: null, totalCount: null,
      fetchedCount: null, excludedWhitelist: null, excludedBlocked: null, createdAt: now, updatedAt: now,
    };
    const fresh = { ...(task || {}) };
    // source 兜底标题只用于新建任务；已有任务没带 title 时保留旧标题
    if (!old && fresh.title == null && source != null && String(source)) fresh.title = String(source);
    // 已有任务、这次没拿到昵称（空串或缺失）时：空昵称不覆盖旧昵称，按 UID 兜底生成的标题也不覆盖带昵称的旧标题
    const noName = fresh.targetName == null || String(fresh.targetName) === '';
    for (const k of META_FIELDS) {
      if (k === 'targetName' && noName) continue;
      if (k === 'title' && old && noName && old.targetName) continue;
      const v = cleanField(k, fresh[k]);
      if (v != null) meta[k] = v;
    }
    if (meta.title == null) meta.title = taskId;
    meta.updatedAt = now;
    return meta;
  }

  // 只改 updatedAt 的任务列表拷贝
  function touchTasks(tasks, ids, now) {
    return tasks.map((m) => (ids.has(m.id) ? { ...m, updatedAt: now } : m));
  }

  function copyIndex(index) {
    const out = { tasks: (index.tasks || []).slice(), owner: { ...(index.owner || {}) } };
    if (index.today) out.today = { day: index.today.day, uids: index.today.uids.slice() };
    return out;
  }

  // 本地时区零点
  function localDayStart(now) {
    const d = new Date(now);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  // 当日已拉黑名单（看板「今天已拉」的来源之一）：ok/already 就记，不论此人属不属于某个任务；
  // 移除任务不动它——否则移除一条记录会让今天的计数往回掉（2026-12-19 整分支终审）。跨天重置。
  function recordToday(index, uid, result, now) {
    const u = N(uid);
    if (!u || (result !== 'ok' && result !== 'already')) return index;
    const day = localDayStart(now);
    const prev = (index.today && index.today.day === day) ? index.today.uids : [];
    if (prev.includes(u)) return index;
    const out = copyIndex(index);
    out.today = { day, uids: prev.concat(u) };
    return out;
  }

  // 入队：entries 里的人归入 taskId 任务。inQueueBefore = 入队前队列 items 的 uid。
  // - 入队前已在队列里、且归别的任务负责 → 本任务记 dup，owner 不变（本任务已拉黑过的人保留原状态）
  // - 入队前已在队列里、且归本任务 → 保持 queued（同来源重抓不改成 dup）
  // - 入队前已在队列里、但 owner 里没有（看板上线前入队 / 记录落后）→ 认领为 queued
  // - 入队前不在队列里 → queued，owner 指向本任务。若此前 owner 是别的任务（记录落后时才会出现——
  //   2026-12-20 起队列不再把失败列表里的人收回，失败的人根本到不了这里），返回 moved: { uid: 原任务 id }，
  //   由调用方把原任务里的这个人改记为 dup。
  function recordEnqueue(index, people, opts, now) {
    const { task, source, entries, inQueueBefore, skipped } = opts || {};
    const taskId = taskIdFor(task, source);
    const inQ = new Set((inQueueBefore || []).map(N));
    const seen = new Set();
    const list = [];
    for (const e of entries || []) {
      const uid = N(e && e.uid);
      if (!uid || seen.has(uid)) continue;                 // 同 queue.enqueue：空 uid 丢弃、同批重复只取第一个
      seen.add(uid);
      list.push({ uid, label: String((e && e.label) || '') });
    }
    const idx = copyIndex(index);
    const existing = idx.tasks.findIndex((m) => m.id === taskId);
    if (!list.length && existing < 0) return { index, people, taskId, moved: {} };

    const p = { ...(people || {}) };
    const moved = {};
    for (const { uid, label } of list) {
      const cur = p[uid];
      const own = Object.prototype.hasOwnProperty.call(idx.owner, uid) ? idx.owner[uid] : null;
      if (inQ.has(uid)) {
        if (own === taskId) {
          if (!cur || cur.status !== 'queued') p[uid] = { label: (cur && cur.label) || label, status: 'queued', at: now };
        } else if (own) {
          if (!cur || (cur.status !== 'done' && cur.status !== 'already')) p[uid] = { label, status: 'dup', at: now };
        } else {
          p[uid] = { label, status: 'queued', at: now };
          idx.owner[uid] = taskId;
        }
      } else {
        if (own && own !== taskId) moved[uid] = own;
        p[uid] = { label, status: 'queued', at: now };
        idx.owner[uid] = taskId;
      }
    }
    // 入队时被队列跳过的人（之前失败过 / 账号不存在，queue.js 的"不再尝试"）：本任务里原本可补拉的记录
    // （cleared，或记为 queued 但已不在队列里）改成对应状态——否则「继续这个任务」永远亮着却放不回任何人。
    // 没有记录的人不新建（用户：「把这个人从任务里面删掉」）；已拉黑 / 仍在队列里的人不动。
    for (const sk of Array.isArray(skipped) ? skipped : []) {
      const uid = N(sk && sk.uid);
      const status = sk && sk.status;
      if (!uid || (status !== 'gone' && status !== 'failed') || inQ.has(uid)) continue;
      const cur = p[uid];
      if (!cur || (cur.status !== 'cleared' && cur.status !== 'queued')) continue;
      p[uid] = { ...cur, status, at: now };
      if (idx.owner[uid] === taskId) delete idx.owner[uid];
    }
    const meta = mergeMeta(existing >= 0 ? idx.tasks[existing] : null, taskId, task, source, now);
    if (existing >= 0) idx.tasks[existing] = meta; else idx.tasks.push(meta);
    return { index: idx, people: p, taskId, moved };
  }

  // 把别的任务里被本次入队接手的人改记为 dup（recordEnqueue 的 moved 的配套）
  function markMoved(people, uids, now) {
    const p = { ...(people || {}) };
    for (const uid of uids) {
      const cur = p[uid];
      if (cur && OWNED.has(cur.status)) p[uid] = { ...cur, status: 'dup', at: now };
    }
    return p;
  }

  function recordReport(index, people, uid, result, now) {
    const u = N(uid);
    const taskId = ownerOf(index, u);
    const status = RESULT_STATUS[result];
    if (!taskId || !status) return { index, people };
    const p = { ...(people || {}) };
    p[u] = { label: (p[u] && p[u].label) || '', status, at: now };
    const idx = copyIndex(index);
    if (!OWNED.has(status)) delete idx.owner[u];
    idx.tasks = touchTasks(idx.tasks, new Set([taskId]), now);
    return { index: idx, people: p };
  }

  // 清空：队列的 clearQueue 同时清掉 items 与失败列表。排队中的人（queued）记为 cleared（可补拉）；
  // 失败的人保持 failed——失败过的人不再自动放回队列（2026-12-20 用户：「之前失败的人就不要再拉了」），
  // 记成 cleared 会让「继续这个任务」又把他们带回来。两类人的 owner 都清掉。
  function recordClear(index, peopleByTask, now) {
    const out = { ...(peopleByTask || {}) };
    const changed = new Set();
    for (const taskId of Object.keys(out)) {
      const p = out[taskId] || {};
      let next = null;
      for (const uid of Object.keys(p)) {
        if (!(p[uid] && p[uid].status === 'queued')) continue;
        if (!next) next = { ...p };
        next[uid] = { ...p[uid], status: 'cleared', at: now };
      }
      if (next) { out[taskId] = next; changed.add(taskId); }
    }
    const idx = copyIndex(index);
    idx.owner = {};
    idx.tasks = touchTasks(idx.tasks, changed, now);
    return { index: idx, peopleByTask: out };
  }

  // 失败重新入队：uids = 被收回队列的失败者，failed -> queued，owner 保留
  function recordRequeue(index, peopleByTask, uids, now) {
    const out = { ...(peopleByTask || {}) };
    const changed = new Set();
    for (const raw of uids || []) {
      const uid = N(raw);
      const taskId = ownerOf(index, uid);
      if (!taskId || !out[taskId]) continue;
      const cur = out[taskId][uid];
      if (!cur || cur.status !== 'failed') continue;
      if (!changed.has(taskId)) out[taskId] = { ...out[taskId] };
      out[taskId][uid] = { ...cur, status: 'queued', at: now };
      changed.add(taskId);
    }
    if (!changed.size) return { index, peopleByTask: out };
    const idx = copyIndex(index);
    idx.tasks = touchTasks(idx.tasks, changed, now);
    return { index: idx, peopleByTask: out };
  }

  // 按人从队列拿掉（看板「取消这个任务」，队列服务的 drop）：droppedItems = 从队列 items 里拿掉的人，
  // droppedFailed = 从失败列表里拿掉的人。前者 queued → cleared（之后可点「继续这个任务」放回来）；
  // 后者保持 failed（不再处理）。两类人的 owner 都删掉。
  function recordDrop(index, peopleByTask, droppedItems, droppedFailed, now) {
    const out = { ...(peopleByTask || {}) };
    const idx = copyIndex(index);
    const changed = new Set();
    let touched = false;
    const each = (list, fn) => {
      for (const raw of list || []) {
        const uid = N(raw);
        const taskId = ownerOf(idx, uid);
        if (!taskId) continue;
        delete idx.owner[uid];
        touched = true;
        fn(uid, taskId);
      }
    };
    each(droppedItems, (uid, taskId) => {
      const cur = out[taskId] && out[taskId][uid];
      if (!cur || cur.status !== 'queued') return;
      if (!changed.has(taskId)) out[taskId] = { ...out[taskId] };
      out[taskId][uid] = { ...cur, status: 'cleared', at: now };
      changed.add(taskId);
    });
    each(droppedFailed, () => {});
    if (!touched) return { index, peopleByTask: out, changed: [] };
    idx.tasks = touchTasks(idx.tasks, changed, now);
    return { index: idx, peopleByTask: out, changed: [...changed] };
  }

  // 一个任务此刻负责的人（owner 指向它的 uid）：排队中的和失败的。看板「取消这个任务」用。
  function ownedUids(index, taskId) {
    const owner = (index && index.owner && typeof index.owner === 'object') ? index.owner : {};
    return Object.keys(owner).filter((uid) => owner[uid] === taskId).map(N).filter(Boolean);
  }

  // 移除任务：只要本任务名下没有「仍在队列 items 里」的人即可移除。
  // 记录为 queued 却已不在队列里的人（待核对）不挡移除。
  // queueFailedUids：队列失败列表里的 uid。本任务名下还有失败者时拒绝移除——移除会删掉他们的 owner，
  // 之后全局「失败的重新入队」把他们放回队列，就不再属于任何任务，看板数字与队列对不上（spec 反目标 2）。
  function removeTask(index, taskId, queueItemUids, queueFailedUids) {
    if (!index || !(index.tasks || []).some((m) => m.id === taskId)) {
      return { index, removed: false, reason: '任务不存在或已被移除' };
    }
    const inQ = new Set((queueItemUids || []).map(N));
    const owner = index.owner || {};
    const pending = Object.keys(owner).filter((uid) => owner[uid] === taskId && inQ.has(uid)).length;
    if (pending) return { index, removed: false, reason: `该任务还有 ${pending} 人在队列里等待拉黑，处理完或点「取消这个任务」后才能移除` };
    const inFailed = new Set((queueFailedUids || []).map(N));
    const failed = Object.keys(owner).filter((uid) => owner[uid] === taskId && inFailed.has(uid)).length;
    if (failed) return { index, removed: false, reason: `该任务还有 ${failed} 人在队列的失败名单里，请先点「取消这个任务」再移除` };
    const idx = copyIndex(index);
    idx.tasks = idx.tasks.filter((m) => m.id !== taskId);
    for (const uid of Object.keys(idx.owner)) if (idx.owner[uid] === taskId) delete idx.owner[uid];
    return { index: idx, removed: true };
  }

  // 补拉（spec 2026-12-19-dashboard-v2-and-resume §5.4）：取出一个任务里可以放回队列的人。
  // 入选：cleared，以及记为 queued 但已不在队列 items 里的人（待核对）。按 people 的键序。
  // 失败的人（failed）不入选（2026-12-20 用户：「只要失败一次就直接跳过，把这个人从任务里面删掉」）——
  // 以前入选，结果每次补拉都把同一批拉不动的人放回队头。想再试只有队列小条 / 看板顶栏的「失败的重新入队」。
  // 只读：不改任何状态——放回队列后由 onCommit → recordEnqueue 照常记回 queued。
  function resumeCandidates(index, people, taskId, queueItemUids) {
    const meta = index && (index.tasks || []).find((m) => m && m.id === taskId);
    if (!meta) return { error: '任务不存在或已被移除' };
    const inQ = new Set((queueItemUids || []).map(N));
    const p = people || {};
    const seen = new Set();
    const entries = [];
    for (const raw of Object.keys(p)) {
      const uid = N(raw);
      const rec = p[raw];
      if (!uid || !rec || seen.has(uid)) continue;
      const s = rec.status;
      if (s === 'cleared' || (s === 'queued' && !inQ.has(uid))) {
        seen.add(uid);
        entries.push({ uid, label: String(rec.label || '') });
      }
    }
    return { meta: { ...meta }, entries };
  }

  // 由任务元数据还原入队参数，保证 taskIdFor(task, source) 落回同一个任务 id。
  // 四个计数字段不带：mergeMeta 遇 null/缺失保留旧值，补拉不会把计数改小。
  function resumeEnqueueArgs(meta) {
    const m = meta || {};
    if (m.kind === 'source') return { source: String(m.id || '').slice('source:'.length) };
    return {
      source: m.title,
      task: { kind: m.kind, targetUid: m.targetUid, targetName: m.targetName, postId: m.postId, title: m.title },
    };
  }

  // ── 后台服务（本文件下半）─────────────────────────────────
  // 只在扩展后台实例化一份，由队列服务的 onCommit 回调驱动。同一账号的更新串行处理（照 queue.js 的 serial）。

  const indexKey = (myUid) => `wb_tasks_${myUid}`;
  const peopleKey = (myUid, taskId) => `wb_task_${myUid}_${taskId}`;
  const HANDLED_OPS = new Set(['enqueue', 'report', 'clear', 'requeueFailed', 'drop']);

  function reviveIndex(raw) {
    if (!raw || typeof raw !== 'object') return emptyIndex();
    const out = {
      tasks: Array.isArray(raw.tasks) ? raw.tasks.filter((m) => m && typeof m.id === 'string') : [],
      owner: (raw.owner && typeof raw.owner === 'object') ? raw.owner : {},
    };
    const t = raw.today;
    if (t && Number.isFinite(t.day) && Array.isArray(t.uids)) out.today = { day: t.day, uids: t.uids.map(String) };
    return out;
  }
  function revivePeople(raw) {
    return (raw && raw.people && typeof raw.people === 'object') ? raw.people : {};
  }

  function createTaskLog(opts) {
    const store = opts.store;
    const warn = opts.warn || ((...a) => console.warn(...a));
    const clock = opts.now || (() => Date.now());
    const chains = new Map();   // myUid -> Promise

    function serial(myUid, fn) {
      const prev = chains.get(myUid) || Promise.resolve();
      const run = prev.then(fn, fn);
      chains.set(myUid, run.catch(() => {}));
      return run;
    }

    async function loadIndex(myUid) {
      const k = indexKey(myUid);
      return reviveIndex(((await store.get(k)) || {})[k]);
    }
    async function loadPeople(myUid, taskIds) {
      const ids = [...new Set(taskIds)];
      const out = {};
      if (!ids.length) return out;
      const rec = (await store.get(ids.map((id) => peopleKey(myUid, id)))) || {};
      for (const id of ids) out[id] = revivePeople(rec[peopleKey(myUid, id)]);
      return out;
    }
    // 索引与改动过的人员键一次 set 写入
    async function save(myUid, index, peopleByTask, changedIds) {
      const o = { [indexKey(myUid)]: index };
      for (const id of changedIds) o[peopleKey(myUid, id)] = { people: peopleByTask[id] };
      await store.set(o);
    }

    async function apply(evt, myUid) {
      const { op } = evt;
      const msg = evt.msg || {};
      const index = await loadIndex(myUid);
      const now = clock();
      if (op === 'enqueue') {
        const before = (evt.before && evt.before.items) || [];
        const taskId = taskIdFor(msg.task, msg.source);
        // 索引里没有这个任务（新建，或被移除过）时人员一律从空开始，不读存储里可能残留的旧人员键：
        // 移除任务时人员键删除可能失败或 store 不支持 remove，读了会把旧记录复活到新任务下
        const known = index.tasks.some((m) => m.id === taskId);
        const cur = known ? await loadPeople(myUid, [taskId]) : { [taskId]: {} };
        const r = recordEnqueue(index, cur[taskId], {
          task: msg.task, source: msg.source, entries: msg.entries, inQueueBefore: before.map((i) => i.uid),
          skipped: msg.skipped,
        }, now);
        if (r.index === index) return;
        const byTask = { [taskId]: r.people };
        const movedFrom = {};
        for (const [uid, from] of Object.entries(r.moved || {})) (movedFrom[from] = movedFrom[from] || []).push(uid);
        const others = await loadPeople(myUid, Object.keys(movedFrom));
        for (const from of Object.keys(movedFrom)) byTask[from] = markMoved(others[from], movedFrom[from], now);
        await save(myUid, r.index, byTask, Object.keys(byTask));
      } else if (op === 'report') {
        const withToday = recordToday(index, msg.uid, msg.result, now);
        const taskId = ownerOf(withToday, msg.uid);
        const cur = taskId ? await loadPeople(myUid, [taskId]) : null;
        const r = taskId ? recordReport(withToday, cur[taskId], msg.uid, msg.result, now) : { index: withToday };
        if (r.index === index) return;
        if (taskId && r.index !== withToday) await save(myUid, r.index, { [taskId]: r.people }, [taskId]);
        else await save(myUid, r.index, {}, []);
      } else if (op === 'clear') {
        const ids = Object.values(index.owner);
        if (!ids.length) return;
        const cur = await loadPeople(myUid, ids);
        const r = recordClear(index, cur, now);
        await save(myUid, r.index, r.peopleByTask, Object.keys(r.peopleByTask));
      } else if (op === 'drop') {
        const uidsOf = (st, k) => ((st && st[k]) || []).map((x) => N(x && x.uid));
        const left = new Set(uidsOf(evt.after, 'items')), leftF = new Set(uidsOf(evt.after, 'failed'));
        const droppedItems = uidsOf(evt.before, 'items').filter((u) => !left.has(u));
        const droppedFailed = uidsOf(evt.before, 'failed').filter((u) => !leftF.has(u));
        const ids = droppedItems.concat(droppedFailed).map((u) => ownerOf(index, u)).filter(Boolean);
        if (!ids.length) return;
        const cur = await loadPeople(myUid, ids);
        const r = recordDrop(index, cur, droppedItems, droppedFailed, now);
        if (r.index === index) return;
        await save(myUid, r.index, r.peopleByTask, r.changed);
      } else if (op === 'requeueFailed') {
        const after = new Set(((evt.after && evt.after.items) || []).map((i) => N(i.uid)));
        const uids = ((evt.before && evt.before.failed) || []).map((f) => N(f.uid)).filter((u) => after.has(u));
        const ids = uids.map((u) => ownerOf(index, u)).filter(Boolean);
        if (!ids.length) return;
        const cur = await loadPeople(myUid, ids);
        const r = recordRequeue(index, cur, uids, now);
        if (r.index === index) return;
        await save(myUid, r.index, r.peopleByTask, Object.keys(r.peopleByTask));
      }
    }

    // 队列服务 onCommit 回调：同步返回，工作挂到该账号的串行链上；任何异常只告警
    function onQueueCommit(evt) {
      try {
        if (!evt || !HANDLED_OPS.has(evt.op)) return;
        const myUid = N(evt.myUid);
        if (!myUid) return;
        serial(myUid, () => apply(evt, myUid)).catch((e) => warn('任务记录写入失败', e));
      } catch (e) {
        warn('任务记录写入失败', e);
      }
    }

    // 看板「移除任务」：queueState 为队列服务当前状态（只读），判断本任务是否还有人在队列里
    function removeTaskFor(myUid, taskId, queueState) {
      const u = N(myUid);
      if (!u) return Promise.resolve({ removed: false, reason: 'myUid 为空' });
      return serial(u, async () => {
        const index = await loadIndex(u);
        const items = (queueState && Array.isArray(queueState.items)) ? queueState.items : [];
        const failed = (queueState && Array.isArray(queueState.failed)) ? queueState.failed : [];
        const r = removeTask(index, taskId, items.map((i) => i.uid), failed.map((f) => f.uid));
        if (!r.removed) return { removed: false, reason: r.reason };
        await store.set({ [indexKey(u)]: r.index });
        // 人员键删除失败只留下孤立键（索引里已无此任务，看板不会显示；同来源再入队时也不会读它），只告警
        try {
          if (typeof store.remove === 'function') await store.remove(peopleKey(u, taskId));
          else warn('任务人员记录未删除：store 不支持 remove', peopleKey(u, taskId));
        } catch (e) { warn('任务人员记录删除失败', e); }
        return { removed: true };
      }).catch((e) => {
        warn('任务记录写入失败', e);
        return { removed: false, reason: `移除失败：${String((e && e.message) || e)}` };
      });
    }

    // 看板「继续这个任务」：只读，挂在该账号串行链上（排在已提交的记录更新之后）。
    // queueState 为队列服务当前状态（只读），用其 items 判断记为 queued 的人是否还在队列里。
    function resumeCandidatesFor(myUid, taskId, queueState) {
      const u = N(myUid);
      if (!u) return Promise.resolve({ error: 'myUid 为空' });
      return serial(u, async () => {
        const index = await loadIndex(u);
        // 索引里没有这个任务时不读人员键（可能是移除后残留的孤立键）
        const known = index.tasks.some((m) => m.id === taskId);
        const people = known ? (await loadPeople(u, [taskId]))[taskId] : {};
        const items = (queueState && Array.isArray(queueState.items)) ? queueState.items : [];
        return resumeCandidates(index, people, taskId, items.map((i) => i && i.uid));
      }).catch((e) => {
        warn('读取任务记录失败', e);
        return { error: `读取任务记录失败：${String((e && e.message) || e)}` };
      });
    }

    // 看板「取消这个任务」：这个任务此刻负责的人（排队中的 + 失败的）。只读，挂在串行链上。
    function ownedUidsFor(myUid, taskId) {
      const u = N(myUid);
      if (!u) return Promise.resolve({ error: 'myUid 为空' });
      return serial(u, async () => {
        const index = await loadIndex(u);
        if (!index.tasks.some((m) => m.id === taskId)) return { error: '任务不存在或已被移除' };
        return { uids: ownedUids(index, taskId) };
      }).catch((e) => {
        warn('读取任务记录失败', e);
        return { error: `读取任务记录失败：${String((e && e.message) || e)}` };
      });
    }

    // 等待串行链跑完（测试用）：不给 myUid 时等所有账号
    function idle(myUid) {
      if (myUid != null) return chains.get(N(myUid)) || Promise.resolve();
      return Promise.all([...chains.values()]).then(() => {});
    }

    return { onQueueCommit, removeTask: removeTaskFor, resumeCandidates: resumeCandidatesFor, ownedUids: ownedUidsFor, idle };
  }

  const api = {
    emptyIndex, taskIdFor, ownerOf, recordToday, recordEnqueue, recordReport, recordClear, recordRequeue, recordDrop, removeTask,
    ownedUids, resumeCandidates, resumeEnqueueArgs, createTaskLog,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : (typeof self !== 'undefined' ? (self.WB = self.WB || {}) : {}));
