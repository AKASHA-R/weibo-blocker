# 看板改版 + 单个任务继续 + 一键抓取续抓 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 看板改成仪表盘版式并带动效、队列小条同风格；看板上能把单个任务没拉成的人放回队列；一键抓取被限流打断后能只续抓没抓完的来源。

**Architecture:** 所有数字仍由 `dashview.js` 纯函数算，`dashboard.js` 只渲染（叠加面板与任务列表原地更新、右详情整块重建），顶部的「粒子黑洞」主视觉由新模块 `dashstage.js` 在画布上逐帧画，它只画不算。补拉走新的 `wb-dash resumeTask{taskId}`：后台从任务记录取名单，再走队列服务现有的 `enqueue`。续抓记录由新的后台模块 `sweeplog.js` 独占写入（单键 `wb_sweeps_${myUid}`），内容脚本经 `wb-sweep` 消息读写，看板只读。

**Tech Stack:** Chrome MV3 扩展，纯 vanilla JS，无构建；测试 `node --test`（`npm test`）；SVG 用 `createElementNS`，无外部库。

**Spec:** `docs/superpowers/specs/2026-12-19-dashboard-v2-and-resume-design.md`（执行者两份都要读；项目规则见仓库根 `CLAUDE.md`）

**工作目录：** `$HOME/Downloads/开发与代码/weibo-blocker/.claude/worktrees/wb-dash2`，分支 `feat/dashboard-v2`。所有命令在这个目录里跑，不要 `cd` 到主仓库，不要切分支。

## Global Constraints

- 基线 `npm test` = 522 通过、0 失败。每个任务结束时全量必须全绿。
- 每个新函数、新消息操作先写会红的测试，跑出红，再实现。
- 看板不得写任何 `wb_*` 存储键；写操作一律发 `{type:'wb-dash'}`。
- 内容脚本不得直接读写 `wb_queue_*`、`wb_tasks_*`、`wb_task_*`、`wb_sweeps_*`。
- 看板消息里永远不接受入队名单：`resumeTask` 只认 `taskId`，消息里夹带的 `entries` / `uids` 一律不读。
- `background.js` 只代理白名单只读路径，不新增任何代理路径。
- DOM 层只用 `textContent` / `createElement` / `createElementNS`，不用 `innerHTML` 拼外部数据（昵称、标题都是外部数据）。
- 新模块照抄 `tasklog.js` 的双导出 shim（`module.exports` / `window.WB` / `self.WB` 三支）。
- UID 比较前一律过 `core.normalizeUid`。
- 只做浅色：不加 `prefers-color-scheme` 分支。
- 不改 `describeQueue` 的按钮规则、`queueBarVisible`、小条的挂载结构（`#wb-dock` / `#wb-queue-bar`）与 2 秒轮询。
- 不改现有测试的断言，只有两处例外：`test/dashview.test.js`、`test/ui.test.js` 里按旧分母（不含 `cleared`）写的期望值，按 spec §5.1 改，并在提交说明里逐条列出改了哪几条。
- 提交说明用中文，结尾带 `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`。
- 续抓记录过期时间 7 天；来源放弃阈值 `fails >= 2`；流水条数 8；速度曲线 30 分钟。

## Review Focus

spec 没逐条写、但真人会撞到的情况。每条都已落到对应任务的测试里：

1. **看板开着时扩展被重载**：`sendMessage` 失败 → 原地更新区的按钮（「忽略」）必须恢复可点并显示错误，不能永久禁用。（Task 10 行为 7、Task 11 目检「抓取未完成条」）
2. **连点两次「继续这个任务」/ 开着两个看板**：第二次回复 `added:0, dupes:N`，队列里不出现重复的人。（Task 3）
3. **任务里一个可拉的人都没有**（全被跳过 / 全是 dup）：环与分段条不出现 `NaN`、不除以 0，`resumable` 为 0 不显示按钮。（Task 7、Task 10 的 `ringGeometry`）
4. **旧数据**：没有 `batch` 的队列状态、没有 `at` 或 `at` 在未来的人员记录、不认识的人员状态、行里缺字段——都不崩，且不计入速度与流水。（Task 1、Task 7、Task 9）
5. **续抓记录里所有来源都已 `done` / `given-up`，或全部放弃**：面板显示普通的「一键抓取」，看板不显示这一条。（Task 4、Task 6）

---

### Task 1: 队列状态加「本批总数」

**Files:**
- Modify: `queue.js`（`clone`、`enqueue`、`clearQueue`、`requeueFailed`、`reviveState`）
- Test: `test/queue.state.test.js`（末尾追加）

**Interfaces:**
- Produces: 队列状态上的可选字段 `batch: { total: number }`。缺省等同 `total = 0`。`emptyState()` **不带**这个字段。

- [ ] **Step 1: 写会红的测试**

```js
// ── 2026-12-19 本批总数（小条进度环的分母，spec §5.3）──
const total = (s) => (s.batch ? s.batch.total : 0);

test('batch：emptyState 不带 batch；空队列入队时 total = 本次加入数', () => {
  assert.strictEqual('batch' in Q.emptyState(), false);
  const { state } = Q.enqueue(Q.emptyState(), uids(3), 's', 1);
  assert.deepStrictEqual(state.batch, { total: 3 });
});

test('batch：非空时再入队累加，只算真正加入的人（重复的不算）', () => {
  let s = Q.enqueue(Q.emptyState(), uids(3), 's', 1).state;
  s = Q.enqueue(s, [e('3'), e('4'), e('5')], 's', 2).state;       // 3 已在队列
  assert.strictEqual(total(s), 5);
});

test('batch：跑空后再入队重新计数（累计 counts 不影响）', () => {
  let s = Q.enqueue(Q.emptyState(), uids(2), 's', 1).state;
  s = reportN(s, 2, 'ok');
  assert.strictEqual(s.items.length, 0);
  assert.strictEqual(s.counts.done, 2);
  s = Q.enqueue(s, uids(4, 10), 's', 9).state;
  assert.strictEqual(total(s), 4);
});

test('batch：失败的重新入队——队列空时重置为收回人数，非空时累加', () => {
  let s = Q.enqueue(Q.emptyState(), uids(2), 's', 1).state;
  s = reportN(s, 2, 'fail');                                       // 两人进失败列表，队列空
  const a = Q.requeueFailed({ ...s, status: 'idle', pause: null }, 5);
  assert.strictEqual(total(a), 2);
  let b = Q.enqueue(Q.emptyState(), uids(3), 's', 1).state;
  b = Q.applyResult(b, '1', 'fail', 2);                            // 剩 2 人 + 1 失败
  assert.strictEqual(total(Q.requeueFailed(b, 3)), 4);
});

test('batch：清空后不再带 batch；不修改入参', () => {
  const s = Q.enqueue(Q.emptyState(), uids(3), 's', 1).state;
  const before = JSON.stringify(s);
  assert.strictEqual('batch' in Q.clearQueue(s), false);
  assert.strictEqual(JSON.stringify(s), before);
});

test('batch：applyResult / pause / resume 原样带着 batch，且不与入参共用对象', () => {
  const s = Q.enqueue(Q.emptyState(), uids(3), 's', 1).state;
  const n = Q.applyResult(s, '1', 'ok', 2);
  assert.deepStrictEqual(n.batch, { total: 3 });
  assert.notStrictEqual(n.batch, s.batch);
  assert.deepStrictEqual(Q.resumeQueue(Q.pauseQueue(s, 'user', 3)).batch, { total: 3 });
});
```

`reviveState` 没有导出，经服务测：在 `test/queue.service.test.js` 末尾追加（`memStore` 之类的桩照该文件已有写法）：

```js
test('旧数据没有 batch：读出后补成当前剩余人数；空队列不补', async () => {
  // 存储里预置 { wb_queue_8: { items:[3 人], status:'paused', pause:{code:'user',at:1} } }（不含 batch）
  // → get 的 state.batch 深等于 { total: 3 }
  // 预置 { wb_queue_9: { items: [] } } → get 的 state 里没有 batch
});
```

- [ ] **Step 2: 跑测试确认红**

Run: `node --test test/queue.state.test.js test/queue.service.test.js 2>&1 | tail -15`
Expected: 新增的 7 条失败（`state.batch` 为 `undefined`），原有的全过。

- [ ] **Step 3: 实现**

- `clone(state)`：有 `batch` 时拷贝成新对象。
- `enqueue`：记下加人之前 `s.items.length === 0`；`added > 0` 时 `total = (之前为空 ? 0 : 旧 total) + added`；`added === 0` 不动。
- `requeueFailed`：同一规则，加入数 = 实际 push 进 `items` 的人数。
- `clearQueue`：`delete s.batch`。
- `reviveState`：`raw.batch` 不是 `{ total: 有限非负数 }` 时，`items` 非空补 `{ total: items.length }`，空则不带。

- [ ] **Step 4: 跑全量确认绿**

Run: `npm test 2>&1 | tail -8`
Expected: `# fail 0`，`# pass` = 529。

- [ ] **Step 5: 提交**

```bash
git add queue.js test/queue.state.test.js test/queue.service.test.js
git commit -m "feat(queue): 状态加可选的本批总数 batch.total，供小条进度环作分母"
```

---

### Task 2: 任务记录——取「可补拉的人」

**Files:**
- Modify: `tasklog.js`
- Test: `test/tasklog.test.js`（末尾追加）

**Interfaces:**
- Produces（纯函数，均导出）：
  - `resumeCandidates(index, people, taskId, queueItemUids) → { meta, entries: [{uid, label}] } | { error: string }`
  - `resumeEnqueueArgs(meta) → { source: string, task?: object }`
- Produces（服务方法，`createTaskLog(...)` 返回值上新增）：
  - `resumeCandidates(myUid, taskId, queueState) → Promise<{ meta, entries } | { error }>`，挂在该账号串行链上，不写存储。

- [ ] **Step 1: 写会红的测试**

```js
// ── 2026-12-19 补拉：取出一个任务里没拉成的人（spec §5.4）──
test('resumeCandidates：failed / cleared / 记为 queued 但不在队列里的人入选，其余不选', () => {
  const index = { tasks: [{ id: A_ID, kind: 'follows', title: '@X 的关注', targetUid: '8100000003' }], owner: {} };
  const people = {
    1: { label: 'a', status: 'failed', at: 1 }, 2: { label: 'b', status: 'cleared', at: 1 },
    3: { label: 'c', status: 'queued', at: 1 }, 4: { label: 'd', status: 'queued', at: 1 },
    5: { label: 'e', status: 'done', at: 1 }, 6: { label: 'f', status: 'already', at: 1 },
    7: { label: 'g', status: 'skipped', at: 1 }, 8: { label: 'h', status: 'dup', at: 1 }, 9: { label: 'i', status: 'weird', at: 1 },
  };
  const r = T.resumeCandidates(index, people, A_ID, ['4']);          // 4 仍在队列里
  assert.deepStrictEqual(r.entries, [{ uid: '1', label: 'a' }, { uid: '2', label: 'b' }, { uid: '3', label: 'c' }]);
  assert.strictEqual(r.meta.id, A_ID);
});

test('resumeCandidates：任务不存在 → error；人员为空 → entries 为空；不修改入参', () => {
  assert.deepStrictEqual(T.resumeCandidates(T.emptyIndex(), {}, A_ID, []), { error: '任务不存在或已被移除' });
  const index = { tasks: [{ id: A_ID, kind: 'follows', title: 't', targetUid: '1' }], owner: {} };
  const snap = deepCopy(index);
  assert.deepStrictEqual(T.resumeCandidates(index, null, A_ID, []).entries, []);
  assert.deepStrictEqual(index, snap);
});

test('resumeEnqueueArgs：三种任务都落回同一个任务 id', () => {
  const metas = [
    { id: 'follows:8100000003', kind: 'follows', title: '@示例 的关注', targetUid: '8100000003', targetName: '示例', postId: null },
    { id: 'likers:Qrs1', kind: 'likers', title: '@博主 的一条微博', targetUid: '123', targetName: '博主', postId: 'Qrs1' },
    { id: 'source:@X 的关注', kind: 'source', title: '@X 的关注', targetUid: null, targetName: null, postId: null },
  ];
  for (const m of metas) {
    const a = T.resumeEnqueueArgs(m);
    assert.strictEqual(T.taskIdFor(a.task, a.source), m.id, m.id);
  }
  assert.strictEqual(T.resumeEnqueueArgs(metas[2]).task, undefined);
  assert.strictEqual(T.resumeEnqueueArgs(metas[2]).source, '@X 的关注');
  assert.strictEqual(T.resumeEnqueueArgs(metas[0]).source, '@示例 的关注');
  // 计数字段不带，mergeMeta 才会保留旧值
  for (const k of ['totalCount', 'fetchedCount', 'excludedWhitelist', 'excludedBlocked']) {
    assert.strictEqual(k in T.resumeEnqueueArgs(metas[0]).task, false, k);
  }
});

test('补拉走一遍真实链路：入队 → 清空 → 取候选 → 再入队，人回到 queued 且 owner 归本任务，元数据计数不被改小', () => {
  let { index, peopleByTask } = enq(T.emptyIndex(), {}, task, ent('1', '2', '3'), [], 10);
  ({ index, peopleByTask } = T.recordClear(index, peopleByTask, 20));
  const c = T.resumeCandidates(index, peopleByTask[A_ID], A_ID, []);
  assert.deepStrictEqual(c.entries.map((x) => x.uid), ['1', '2', '3']);
  const a = T.resumeEnqueueArgs(c.meta);
  const r = T.recordEnqueue(index, peopleByTask[A_ID], { task: a.task, source: a.source, entries: c.entries, inQueueBefore: [] }, 30);
  assert.strictEqual(r.taskId, A_ID);
  assert.deepStrictEqual(Object.values(r.people).map((p) => p.status), ['queued', 'queued', 'queued']);
  assert.strictEqual(r.people['1'].label, 'n1');
  assert.strictEqual(T.ownerOf(r.index, '2'), A_ID);
  const m = r.index.tasks.find((x) => x.id === A_ID);
  assert.strictEqual(m.totalCount, 2840);
  assert.strictEqual(m.fetchedCount, 192);
});

test('服务 resumeCandidates：读存储、按队列状态判断待核对，不写存储', async () => {
  // 用该文件已有的内存 store 桩：预置索引与人员（1 failed、2 queued、3 queued），queueState.items 只有 3
  // → entries 的 uid 为 ['1','2']；store.set 调用次数为 0；myUid 为空 → { error: 'myUid 为空' }
});
```

- [ ] **Step 2: 跑测试确认红**

Run: `node --test test/tasklog.test.js 2>&1 | tail -12`
Expected: 新增 5 条失败（`T.resumeCandidates is not a function`）。

- [ ] **Step 3: 实现**

- `resumeCandidates`：按 `people` 的键序遍历；uid 过 `N()`；`label` 取记录里的，缺省空串。
- `resumeEnqueueArgs(meta)`：`kind === 'source'` → `{ source: meta.id.slice('source:'.length) }`；否则 `{ source: meta.title, task: { kind, targetUid, targetName, postId, title } }`。
- 服务方法：`serial(u, …)` 内 `loadIndex` + `loadPeople`，`queueState.items` 取 uid；异常回 `{ error: '读取任务记录失败：…' }` 并 `warn`。

- [ ] **Step 4: 跑全量确认绿**

Run: `npm test 2>&1 | tail -8`
Expected: `# fail 0`。

- [ ] **Step 5: 提交**

```bash
git add tasklog.js test/tasklog.test.js
git commit -m "feat(tasklog): resumeCandidates / resumeEnqueueArgs——取出单个任务里可补拉的人"
```

---

### Task 3: 后台 `wb-dash resumeTask`

**Files:**
- Modify: `background.js`（`handleDashMessage` 及文件头注释）
- Test: `test/background.dash.test.js`（末尾追加）

**Interfaces:**
- Consumes: `deps.tasklog.resumeCandidates(myUid, taskId, queueState)`、`TL.resumeEnqueueArgs(meta)`（Task 2）；`deps.queue.handle(msg, DASHBOARD_TAB_ID)`。
- Produces: 消息 `{ type:'wb-dash', op:'resumeTask', myUid, taskId }` → 回复 `{ added: number, dupes: number, status: 'idle'|'running'|'paused' }` 或 `{ error: string }`。

- [ ] **Step 1: 写会红的测试**

`fakeTasklog` 加一个可配置的 `resumeCandidates`。断言：

```js
test('resumeTask：先 get 再 enqueue，入队的只有任务记录里的人；消息里夹带的 entries / uids / source / task 一律不读', async () => {
  const queue = fakeQueue((m) => (m.op === 'get'
    ? { state: { status: 'paused', items: [{ uid: '9' }], failed: [] } }
    : { state: { status: 'paused', items: [] }, added: 2, dupes: 0 }));
  const meta = { id: 'follows:77', kind: 'follows', title: '@X 的关注', targetUid: '77', targetName: 'X', postId: null };
  const tasklog = { ...fakeTasklog(), resumeCandidates: async () => ({ meta, entries: [{ uid: '1', label: 'a' }, { uid: '2', label: 'b' }] }) };
  const r = await bg.handleMessage({ type: 'wb-dash', op: 'resumeTask', myUid: ' 100 ', taskId: 'follows:77',
    entries: [{ uid: '666' }], uids: ['666'], source: 'evil', task: { kind: 'follows', targetUid: '666' } }, dashSender(), makeDeps({ queue, tasklog }));
  assert.deepStrictEqual(r, { added: 2, dupes: 0, status: 'paused' });
  assert.deepStrictEqual(queue.calls.map(([m]) => m.op), ['get', 'enqueue']);
  const [enq, tabId] = queue.calls[1];
  assert.strictEqual(tabId, bg.DASHBOARD_TAB_ID);
  assert.deepStrictEqual(enq, { op: 'enqueue', myUid: '100', entries: [{ uid: '1', label: 'a' }, { uid: '2', label: 'b' }],
    source: '@X 的关注', task: { kind: 'follows', targetUid: '77', targetName: 'X', postId: null, title: '@X 的关注' } });
});

test('resumeTask：没有可放回的人 → 不调 enqueue，回 added 0', async () => { /* entries: [] → calls 只有 get；回复 { added:0, dupes:0, status } */ });
test('resumeTask：taskId 为空 / 非字符串 → error，不碰队列', async () => { /* queue.calls.length === 0 */ });
test('resumeTask：任务不存在 → 把 tasklog 的 error 原样回给看板', async () => {});
test('resumeTask：队列 get 失败或 enqueue 回 error → 回 { error }，不抛', async () => {});
test('resumeTask：微博页面 / 别的扩展发来 → 拒绝，队列与任务记录都没被调用', async () => { /* weiboSender()、{ id:'other', url: DASH_URL } */ });
test('resumeTask：tasklog 服务不可用 → error', async () => {});
```

再加一条用**真实**队列服务与任务记录服务的集成测试（两者共用一个内存 store，队列 `onCommit` 接 `tasklog.onQueueCommit`，照 `test/background.dash.test.js` 已有的接线测试写法）：

```js
test('集成：入队 3 人 → 暂停 → 清空 → resumeTask → 队列又有 3 人且仍是暂停，任务人员回到 queued；再点一次 added 0 / dupes 3', async () => {
  // 第二次 resumeTask：待核对与 cleared 都没有了 → entries 为空 → { added: 0, dupes: 0 }
  // （若 tasklog 链还没写完就取候选，会拿到旧的 cleared → 走 enqueue → dupes 3；两种回复都接受，
  //   但队列 items 必须恰好 3 人、无重复 uid——这是这条测试真正要钉住的）
});

test('集成：被清空的人已被另一个任务重新入队 → resumeTask 不重复入队，本任务把他记成 dup', async () => {});
```

- [ ] **Step 2: 跑测试确认红**

Run: `node --test test/background.dash.test.js 2>&1 | tail -15`
Expected: 新增条目失败，报 `看板不允许的操作：resumeTask`。

- [ ] **Step 3: 实现 `resumeTaskFromDash(msg, deps)`**

顺序：校验 `taskId` → `myUid = N(msg.myUid)`（空则 error）→ `queue.handle({op:'get', myUid})` → `tasklog.resumeCandidates` → 空名单直接回 → `queue.handle({ op:'enqueue', myUid, entries, source, ...(task ? { task } : {}) }, DASHBOARD_TAB_ID)` → 回 `{ added, dupes, status }`。整段 `try/catch`。`DASH_QUEUE_OPS` 不动（`enqueue` 仍不在里面）。更新文件头第 3 点注释与 `handleDashMessage` 上方注释：看板不能发入队名单，只能 `resumeTask{taskId}`。

- [ ] **Step 4: 跑全量确认绿**

Run: `npm test 2>&1 | tail -8`
Expected: `# fail 0`。

- [ ] **Step 5: 提交**

```bash
git add background.js test/background.dash.test.js
git commit -m "feat(background): wb-dash resumeTask——看板只给 taskId，名单由后台从任务记录取"
```

---

### Task 4: 续抓记录模块 `sweeplog.js`

**Files:**
- Create: `sweeplog.js`
- Test: `test/sweeplog.test.js`

**Interfaces:**
- Produces（纯函数，不修改入参；`map` 形如 `{ [targetUid]: Record }`）：
  - 常量 `SWEEP_TTL_MS = 604800000`、`MAX_FAILS = 2`、`MAX_SOURCES = 201`
  - `sanitizeRecord(raw, now) → Record | null`
  - `liveRecords(map, now) → map`（去掉过期的与已完成的）
  - `beginRecord(map, raw, now) → map`
  - `markSources(map, targetUid, updates, now) → map`，`updates: [{ key, result: 'done' | 'error' }]`
  - `dismissRecord(map, targetUid) → map`
  - `pendingSources(record) → Source[]`
  - `isUnfinished(record) → boolean`
- Produces（后台服务）：`createSweepLog({ store, now?, warn? }) → { handle(msg) → Promise<reply>, dismiss(myUid, targetUid) → Promise<{ ok: true } | { error }> }`
  - `handle` 的 `msg.op`：`get` → `{ records: map }`；`begin`（`msg.record`）→ `{ ok: true }`；`mark`（`msg.targetUid`、`msg.updates`）→ `{ ok: true, finished: boolean }`；其余 → `{ error }`。
  - 存储键 `wb_sweeps_${myUid}`，值就是 `map`。
- Record 形状（spec §5.5）：`{ v:1, targetUid, targetName, friendsCount, paths, createdAt, updatedAt, sources:[{ key, kind, mid, mblogid, likes, status, fails }] }`；`key` 为 `'follows'` 或 `'likers:' + mid`。

- [ ] **Step 1: 写会红的测试（`test/sweeplog.test.js`）**

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const SL = require('../sweeplog.js');

const NOW = 1_800_000_000_000;
const raw = (over) => ({
  targetUid: ' 8100000004 ', targetName: '示例博主丙', friendsCount: 560, paths: ['/u/8100000004'],
  sources: [{ key: 'follows', kind: 'follows' },
    { key: 'likers:5001', kind: 'likers', mid: '5001', mblogid: 'B5001', likes: 1570 },
    { key: 'likers:5002', kind: 'likers', mid: '5002', mblogid: 'B5002', likes: 340 }],
  ...(over || {}),
});

test('sanitizeRecord：uid 归一化，来源补 status pending / fails 0，时间戳取 now', () => {
  const r = SL.sanitizeRecord(raw(), NOW);
  assert.strictEqual(r.targetUid, '8100000004');
  assert.strictEqual(r.v, 1);
  assert.deepStrictEqual(r.sources.map((s) => [s.key, s.status, s.fails]),
    [['follows', 'pending', 0], ['likers:5001', 'pending', 0], ['likers:5002', 'pending', 0]]);
  assert.strictEqual(r.createdAt, NOW);
  assert.strictEqual(r.sources[1].likes, 1570);
});

test('sanitizeRecord：坏输入一律 null 或被丢弃', () => {
  assert.strictEqual(SL.sanitizeRecord(null, NOW), null);
  assert.strictEqual(SL.sanitizeRecord(raw({ targetUid: 'abc' }), NOW), null);
  assert.strictEqual(SL.sanitizeRecord(raw({ sources: [] }), NOW), null);
  // key 与 kind/mid 对不上的来源丢弃；同 key 重复只留第一个；来源数截到 MAX_SOURCES
  const r = SL.sanitizeRecord(raw({ sources: [{ key: 'likers:1', kind: 'likers', mid: '2' }, { key: 'follows', kind: 'follows' },
    { key: 'follows', kind: 'follows' }, { key: 'x', kind: 'evil' }] }), NOW);
  assert.deepStrictEqual(r.sources.map((s) => s.key), ['follows']);
  const many = Array.from({ length: 400 }, (_, i) => ({ key: 'likers:' + i, kind: 'likers', mid: String(i) }));
  assert.strictEqual(SL.sanitizeRecord(raw({ sources: many }), NOW).sources.length, SL.MAX_SOURCES);
  // 字符串截断、paths 只留以 / 开头的字符串且最多 5 个、friendsCount / likes 非数字给 null
  const odd = SL.sanitizeRecord(raw({ targetName: 'x'.repeat(500), paths: ['/a', 5, 'http://evil', '/b', '/c', '/d', '/e', '/f'], friendsCount: 'NaN' }), NOW);
  assert.strictEqual(odd.targetName.length, 60);
  assert.deepStrictEqual(odd.paths, ['/a', '/b', '/c', '/d', '/e']);
  assert.strictEqual(odd.friendsCount, null);
});

test('markSources：done / error 更新状态；error 累计到 MAX_FAILS 记 given-up', () => {
  let m = SL.beginRecord({}, raw(), NOW);
  m = SL.markSources(m, '8100000004', [{ key: 'follows', result: 'done' }, { key: 'likers:5001', result: 'error' }], NOW + 1);
  const r = m['8100000004'];
  assert.deepStrictEqual(r.sources.map((s) => [s.status, s.fails]), [['done', 0], ['pending', 1], ['pending', 0]]);
  assert.strictEqual(r.updatedAt, NOW + 1);
  m = SL.markSources(m, '8100000004', [{ key: 'likers:5001', result: 'error' }], NOW + 2);
  assert.strictEqual(m['8100000004'].sources[1].status, 'given-up');
});

test('markSources：全部 done / given-up 后记录被删；记录不存在时不复活；未知 key、未知 result 忽略；done 之后不会被 error 改回', () => {
  let m = SL.beginRecord({}, raw({ sources: [{ key: 'follows', kind: 'follows' }] }), NOW);
  assert.deepStrictEqual(SL.markSources(m, '8100000004', [{ key: 'follows', result: 'done' }], NOW), {});
  assert.deepStrictEqual(SL.markSources({}, '8100000004', [{ key: 'follows', result: 'done' }], NOW), {});
  m = SL.beginRecord({}, raw(), NOW);
  const same = SL.markSources(m, '8100000004', [{ key: 'nope', result: 'done' }, { key: 'follows', result: 'weird' }], NOW);
  assert.deepStrictEqual(same['8100000004'].sources.map((s) => s.status), ['pending', 'pending', 'pending']);
  let d = SL.markSources(m, '8100000004', [{ key: 'follows', result: 'done' }], NOW);
  d = SL.markSources(d, '8100000004', [{ key: 'follows', result: 'error' }], NOW);
  assert.strictEqual(d['8100000004'].sources[0].status, 'done');
});

test('beginRecord：同一目标再次 begin 覆盖旧记录，paths 取并集；不修改入参', () => {
  const m1 = SL.beginRecord({}, raw({ paths: ['/n/旧昵称'] }), NOW);
  const snap = JSON.stringify(m1);
  const m2 = SL.beginRecord(m1, raw({ paths: ['/u/8100000004'] }), NOW + 5);
  assert.deepStrictEqual(m2['8100000004'].paths.sort(), ['/n/旧昵称', '/u/8100000004'].sort());
  assert.strictEqual(m2['8100000004'].createdAt, NOW + 5);
  assert.strictEqual(JSON.stringify(m1), snap);
});

test('liveRecords：过期（超过 7 天）与没有 pending 来源的记录不返回；刚好 7 天还在', () => {
  const m = SL.beginRecord({}, raw(), NOW);
  assert.strictEqual(Object.keys(SL.liveRecords(m, NOW + SL.SWEEP_TTL_MS)).length, 1);
  assert.strictEqual(Object.keys(SL.liveRecords(m, NOW + SL.SWEEP_TTL_MS + 1)).length, 0);
  assert.deepStrictEqual(SL.liveRecords(null, NOW), {});
  assert.deepStrictEqual(SL.liveRecords({ x: 'garbage', y: { sources: 'no' } }, NOW), {});
});

test('pendingSources / isUnfinished', () => {
  let m = SL.beginRecord({}, raw(), NOW);
  m = SL.markSources(m, '8100000004', [{ key: 'follows', result: 'done' }], NOW);
  assert.deepStrictEqual(SL.pendingSources(m['8100000004']).map((s) => s.key), ['likers:5001', 'likers:5002']);
  assert.strictEqual(SL.isUnfinished(m['8100000004']), true);
  assert.strictEqual(SL.isUnfinished(null), false);
});
```

服务测试（内存 store：`{ data:{}, get: async (k) => ({ [k]: data[k] }), set: async (o) => Object.assign(data, o) }`）：

```js
test('服务：begin → get → mark → 完成后 get 为空；键是 wb_sweeps_${myUid}', async () => {});
test('服务：dismiss 之后迟到的 mark 不复活记录', async () => {});
test('服务：myUid 为空 / 未知 op → error，不写存储', async () => {});
test('服务：同一账号并发 begin + mark 串行处理，结果与顺序执行一致', async () => {});
test('服务：store.set 抛错 → 回 { error }，不抛出；warn 被调用', async () => {});
test('服务：get 顺带不写存储；begin / mark 写入时把过期记录清掉', async () => {});
```

- [ ] **Step 2: 跑测试确认红**

Run: `node --test test/sweeplog.test.js 2>&1 | tail -8`
Expected: FAIL，`Cannot find module '../sweeplog.js'`。

- [ ] **Step 3: 实现 `sweeplog.js`**

文件头注释写明：记录归后台独占写入、内容脚本经 `wb-sweep` 消息、看板只读、设计见 spec §5.5。shim 照抄 `tasklog.js` 末行（含 `self` 分支）。字符串截断长度：`targetName` 60、`mblogid` / `mid` 40、每个 path 200。服务的串行链照 `tasklog.js` 的 `serial`。

- [ ] **Step 4: 跑全量确认绿**

Run: `npm test 2>&1 | tail -8`
Expected: `# fail 0`。

- [ ] **Step 5: 提交**

```bash
git add sweeplog.js test/sweeplog.test.js
git commit -m "feat(sweeplog): 一键抓取续抓记录——纯状态迁移 + 后台服务（单键 wb_sweeps_<uid>）"
```

---

### Task 5: 后台接线 `wb-sweep` 与 `dismissSweep`

**Files:**
- Modify: `background.js`
- Test: `test/background.dash.test.js`（末尾追加）

**Interfaces:**
- Consumes: `createSweepLog`（Task 4）。
- Produces:
  - 消息 `{ type:'wb-sweep', op:'get'|'begin'|'mark', myUid, … }`：只接受本扩展、来自微博页面（`fromSelf` + `isWeiboSender`）；原样交给 `deps.sweeplog.handle(msg)`。
  - 消息 `{ type:'wb-dash', op:'dismissSweep', myUid, targetUid }`：只接受看板页面；→ `deps.sweeplog.dismiss(N(myUid), N(targetUid))`，回 `{ ok: true }` 或 `{ error }`。
  - `deps.sweeplog`；`importScripts('core.js', 'queue.js', 'tasklog.js', 'sweeplog.js')`；`HANDLED_TYPES` 加 `'wb-sweep'`。

- [ ] **Step 1: 写会红的测试**

```js
test('wb-sweep：微博页面发来 → 交给 sweeplog.handle；看板页面、别的扩展、http 页面发来 → 拒绝', async () => {});
test('wb-sweep：sweeplog 不可用 → error；sweeplog.handle 抛错 → { error }，不抛', async () => {});
test('dismissSweep：只接受看板页面；两个 uid 都归一化后传给 sweeplog.dismiss；任一为空 → error 且不调用', async () => {
  // msg: { myUid: ' 100 ', targetUid: '628 ' } → dismiss 被调用参数为 ['100', '628']
  // msg: { myUid: '100', targetUid: 'abc' } → { error }，dismiss 未被调用
});
test('wb-dash 仍然不放行 enqueue / clear / claim / next / report / sleep（回归）', async () => {});
```

- [ ] **Step 2: 跑测试确认红**

Run: `node --test test/background.dash.test.js 2>&1 | tail -12`
Expected: 新增条目失败。

- [ ] **Step 3: 实现**

`handleSweepMessage(msg, sender, deps)`；`handleMessage` 里加一支；`handleDashMessage` 里 `dismissSweep` 一支；生产接线处用同一个 `store` 实例化 `sweeplog` 并放进 `deps`。更新文件头注释（新增第 4 点：续抓记录）。

- [ ] **Step 4: 跑全量确认绿**

Run: `npm test 2>&1 | tail -8`
Expected: `# fail 0`。

- [ ] **Step 5: 提交**

```bash
git add background.js test/background.dash.test.js
git commit -m "feat(background): 接入续抓记录——wb-sweep 消息与看板的 dismissSweep"
```

---

### Task 6: 一键抓取续抓（`ui.js`）

**Files:**
- Modify: `ui.js`（`runProfileSweep`、`runProfileSweepEntry`、`mountPanel`，新增三个纯函数与一个消息封装）
- Test: `test/ui.sweep.test.js`（末尾追加）

**Interfaces:**
- Consumes: 消息 `wb-sweep`（Task 5）；`likers.estimateSweep`。
- Produces（均导出）：
  - `sweepCall(op, args) → Promise<reply>`：发 `{ type:'wb-sweep', op, ...args }`；`chrome.runtime.lastError`、无回复、回复带 `error` 都 reject。调用处一律经 `WB.sweepCall`（单测用 `_setDeps` 换桩）。
  - `buildSweepRecord(target, picked, pathname) → raw record`（不含 status / 时间戳；来源顺序 = `[关注, …picked]`）
  - `sweepMarks(attempted, stopAt) → [{ key, result }]`：`attempted: [{ key, complete: boolean, error: boolean }]` 按抓取顺序；`stopAt` = 已成功走完入队的前导来源数（按 `attempted` 里**非 error** 的来源计）。`error` 的来源恒出 `{ key, result:'error' }`；非 error 且 `complete` 且序号 `< stopAt` 的出 `done`；其余不出。
  - `findSweepRecord(records, parsed, pathname) → record | null`：`parsed` 是 `parseProfilePath` 的结果；`kind==='uid'` 按 uid 匹配，否则按 `record.paths.includes(pathname)`；只返回还有 pending 来源的。
  - `runProfileSweep(target, myUid, sink, shouldStop, n, opts)`：`opts.resume` 为记录时走续抓。
  - `runProfileSweepEntry(myUid, sink, shouldStop, onTarget, opts)`：`opts.resume` 同上。

**行为（对照 spec §5.5「来源状态怎么记」）：**

1. 普通流程：用户在估算确认框点确定后，`sweepCall('begin', { myUid, record: buildSweepRecord(target, picked, location.pathname) })`。
2. 续抓流程：`opts.resume` 存在且 `normalizeUid(target.uid) === resume.targetUid` 才生效，否则当作没有记录走普通流程（含问 N）。生效时：不问 N、不调 `scanRecentPosts`、不发 `begin`；待抓 = 记录里 `status==='pending'` 的来源，顺序不变；确认框文案：
   - 有关注也有帖子：`上次没抓完：还剩关注、${m} 条帖子，预计最多约 ${x} 人。继续抓取？`
   - 只剩帖子：`上次没抓完：还剩 ${m} 条帖子，预计最多约 ${x} 人。继续抓取？`
   - 只剩关注：`上次没抓完：还剩关注，预计最多约 ${x} 人。继续抓取？`
   - `x` = （关注待抓 ? `min(friendsCount ?? 200, 200)` : 0）+ Σ `min(likes, 200)`。
   取消 → `sink.set('已取消')`，不发 `mark`。
3. 抓取阶段给每个尝试过的来源记 `{ key, complete, error }`：抛错（且不是中断）→ `error:true`；`endReason` 为 `ratelimited` / `stopped` → `complete:false`；被限流 / 熔断 / 冷却预算截掉、根本没尝试的来源不进 `attempted`。
4. 发 `mark` 的时机（每次最多一条消息）：
   - 「没有需要拉黑的对象」提前结束：`sweepMarks(attempted, attempted 里非 error 的个数)`。
   - 用户确认后入队：全部成功 → `stopAt` = 非 error 来源总数；第 k 组抛错 → `stopAt = k`（k 从 0 起，= 已成功的组数；审核里被移空而跳过的组算已走完）。
   - 用户在审核弹窗取消、任何 `stoppedMsg` 的中断出口、估算确认框取消：不发 `mark`。
5. `sweepCall` 的任何失败只 `WB.warn`，流程照常继续，状态行不变。
6. 面板：挂载时与每次一键抓取结束后 `sweepCall('get', { myUid })`（`myUid` 取不到就跳过），用 `findSweepRecord` 匹配。命中时按钮文字 `续抓 TA 的受众（还剩 ${M} 个来源）`，并显示文字按钮「重新开始」；未命中恢复 `一键抓取 TA 的受众` 并隐藏「重新开始」。点「续抓」→ `runProfileSweepEntry(..., { resume: record })`；点「重新开始」→ 不带 `resume`。

- [ ] **Step 1: 写会红的测试**

纯函数：

```js
test('buildSweepRecord：来源顺序为关注 + 有赞帖子，带 likes / mblogid / friendsCount / path', () => {
  const r = ui.buildSweepRecord(TARGET, [post('5001', 1570, true), post('5002', 340)], '/u/8100000004');
  assert.deepStrictEqual(r.sources, [
    { key: 'follows', kind: 'follows' },
    { key: 'likers:5001', kind: 'likers', mid: '5001', mblogid: 'B5001', likes: 1570 },
    { key: 'likers:5002', kind: 'likers', mid: '5002', mblogid: 'B5002', likes: 340 }]);
  assert.deepStrictEqual([r.targetUid, r.targetName, r.friendsCount, r.paths], ['8100000004', '示例博主丙', 560, ['/u/8100000004']]);
});

test('sweepMarks：按顺序判 done，error 恒出 error，没抓完整的不出', () => {
  const att = [{ key: 'follows', complete: true, error: false }, { key: 'likers:1', complete: false, error: true },
    { key: 'likers:2', complete: true, error: false }, { key: 'likers:3', complete: false, error: false }];
  assert.deepStrictEqual(ui.sweepMarks(att, 3),
    [{ key: 'follows', result: 'done' }, { key: 'likers:1', result: 'error' }, { key: 'likers:2', result: 'done' }]);
  // 入队停在第 2 组（非 error 来源里的第 2 个，即 likers:2）之前：只有关注算 done
  assert.deepStrictEqual(ui.sweepMarks(att, 1), [{ key: 'follows', result: 'done' }, { key: 'likers:1', result: 'error' }]);
  assert.deepStrictEqual(ui.sweepMarks(att, 0), [{ key: 'likers:1', result: 'error' }]);
  assert.deepStrictEqual(ui.sweepMarks([], 0), []);
});

test('findSweepRecord：uid 主页按 uid；昵称 / 个性域名主页按路径；全部完成或没有记录 → null', () => {});
```

流程（沿用文件里的 `sweepDeps(log, extra)`，给 `log` 加 `sweep: []`，`extra` 注入 `sweepCall: async (op, args) => { log.sweep.push({ op, args }); return { ok: true }; }`）：

```js
test('普通流程：确认后发 begin；全部抓完并入队后 mark 全部 done', async () => {
  // log.sweep 的 op 序列为 ['begin', 'mark']；mark.updates 为 3 条 done（关注 + 2 帖）
});
test('中途限流：被限流的那个来源与之后没抓的来源不出现在 mark 里', async () => {});
test('关注接口报错：mark 里关注是 error，帖子是 done', async () => {});
test('审核取消 / 估算确认取消 / 中断：有 begin（取消估算时连 begin 都没有），没有 mark', async () => {});
test('没有需要拉黑的对象：抓完整的来源照样 mark done', async () => {});
test('分组入队第 2 组抛错：只有第 1 组的来源 mark done', async () => {});
test('续抓：不问 N、不扫描、不 begin；只抓 pending 的来源；确认框文案含剩余条数与预计人数', async () => {
  // resume 记录：follows done、5001 pending(likes 1570)、5002 pending(likes 340)
  // → log.scan 为空；log.paginate（关注）为空；log.likers 的 mid 为 ['5001','5002']
  // → confirm 文案 === '上次没抓完：还剩 2 条帖子，预计最多约 400 人。继续抓取？'
  // → 入队消息里 task.kind 都是 likers，postId 分别为 B5001 / B5002
});
test('续抓：记录的 targetUid 与解析出的目标不一致 → 当作没有记录，走普通流程（问 N、扫描、begin）', async () => {});
test('续抓：只剩关注 / 关注 + 帖子 两种确认文案逐字一致', async () => {});
test('sweepCall 全部 reject：一键抓取照常走完、入队消息不变、状态行不含续抓相关报错', async () => {});
test('续抓的帖子来源 title / subject 与普通流程同口径（同一条微博归同一个看板任务）', async () => {});
```

- [ ] **Step 2: 跑测试确认红**

Run: `node --test test/ui.sweep.test.js 2>&1 | tail -15`
Expected: 新增条目失败（`ui.buildSweepRecord is not a function` 等），原有 24 条全过。

- [ ] **Step 3: 实现**

`runProfileSweep` 里把「待抓来源列表」抽成一个数组，普通流程由 `picked` 生成、续抓由记录生成，后面的抓取循环、节流、冷却预算、熔断、审核、分组入队共用同一段代码——不要复制一份续抓专用的循环。面板按钮的文字切换写成一个小函数 `refreshSweepButton()`。

- [ ] **Step 4: 跑全量确认绿**

Run: `npm test 2>&1 | tail -8`
Expected: `# fail 0`。

- [ ] **Step 5: 提交**

```bash
git add ui.js test/ui.sweep.test.js
git commit -m "feat(ui): 一键抓取续抓——记录来源完成情况，续抓只抓没抓完的来源"
```

---

### Task 7: 看板数据计算（`dashview.js`）

**Files:**
- Modify: `dashview.js`；`dashboard.js`（仅 `progressWidths` 的注释与因口径变化需要的地方）
- Test: `test/dashview.test.js`、`test/ui.test.js`

**Interfaces:**
- Produces（`dashview.js` 导出，全部纯函数）：
  - `_taskRow` 的行对象：`reachable` 改为含 `cleared`（spec §5.1）；新增 `resumable`（= `failed + cleared + unverified`）、`percent`（`reachable > 0 ? Math.round(blocked / reachable * 100) : 0`）、`tone`（`'red'` 状态为 failed；`'amber'` 状态为 cleared / unverified / paused；其余 `'blue'`）。
  - `segments(row) → [{ key, label, count }]`，顺序与文案固定：`blocked 已拉黑`、`pending 待拉`、`failed 失败`、`unverified 待核对`、`cleared 已清空未拉`、`skipped 跳过`、`dup 已在其他任务`；`count === 0` 的不返回。
  - `rateSeries(peopleByTask, now, minutes = 30) → number[]`（长度 `minutes`，最旧在前；第 i 格统计 `at` 落在 `[now - (minutes - i) * 60000, now - (minutes - i - 1) * 60000)` 的 `done/already`，按 uid 去重）。
  - `recentEvents(peopleByTask, limit = 8) → [{ uid, label, status, statusText, at, taskId }]`，只含 `done/already/failed/skipped` 且 `at > 0`，按 `at` 降序、同 `at` 保持遍历顺序；`statusText` 用现有 `PERSON_STATUS_TEXT`。
  - `summarize(...)` 返回值新增：`todayPercent`（`todayBlocked + remaining > 0 ? Math.round(todayBlocked / (todayBlocked + remaining) * 100) : null`）、`todaySkipped`（今天 `skipped` 的人数，按 uid 去重）、`rateNow`（`rateSeries` 最后一格）。
  - `sweepRows(sweeps, now) → [{ targetUid, title, done, total, followsText, postsDone, postsTotal, url }]`：只含未过期（7 天）且还有 `pending` 来源的；`title` = `@昵称 的受众` 或 `UID xxx 的受众`；`total` 不含 `given-up`；`followsText` 为 `'关注已抓 ✓'` / `'关注没抓'` / `''`（记录里没有关注来源或已放弃）；`url` = `https://weibo.com/u/${targetUid}`；按 `updatedAt` 降序。7 天常量在本文件里另写一份并注释「与 sweeplog.js 的 SWEEP_TTL_MS 一致」。

- [ ] **Step 1: 改旧断言 + 写会红的新测试**

先把按旧分母写的期望值改掉（`test/dashview.test.js` 约第 180、187–197、220、351、437 行，`test/ui.test.js` 约第 369–373 行——以实际跑红的为准，逐条在提交说明里列出）。然后追加：

```js
test('口径 §5.1：被清空的人进分母——拉 61 清 120 显示 61/181，percent 34，resumable 120', () => {});
test('resumable = 失败 + 已清空 + 待核对；待拉、已拉、跳过、dup 不算', () => {});
test('percent / tone：可拉为 0 时 percent 0 不是 NaN；failed→red，cleared / unverified / paused→amber，其余 blue', () => {});
test('segments：顺序与文案固定，0 人的段不出现；全空任务返回 []', () => {});
test('rateSeries：按分钟分桶、最旧在前、长度固定；同一 uid 在两个任务里只算一次', () => {
  // NOW 前 30 秒 2 人、前 90 秒 1 人、前 31 分钟 1 人（落在窗口外）
  // → 最后一格 2、倒数第二格 1、其余 0、总和 3
});
test('rateSeries：at 缺失 / 0 / 非数字 / 在未来的记录不计；failed / skipped / queued 不计；peopleByTask 为 null 返回全 0', () => {});
test('recentEvents：只含四种结果，按时间降序截到 limit；空 label 原样给空串', () => {});
test('summarize：todayPercent 在「今天 0 且队列空」时为 null；todaySkipped 只算今天；rateNow 等于 rateSeries 最后一格', () => {});
test('sweepRows：过期、全部完成、坏数据不返回；给出已完成/总数与关注、帖子两段文字', () => {});
test('sweepRows：没有昵称用 UID 兜底；given-up 的来源不进 total', () => {});
```

- [ ] **Step 2: 跑测试确认红**

Run: `node --test test/dashview.test.js test/ui.test.js 2>&1 | tail -15`
Expected: 新增条目与改过期望值的旧条目失败。

- [ ] **Step 3: 实现**

`rateSeries` / `recentEvents` / `todaySkipped` 共用现有的 `_peopleEntries`；不读 `rec.status` 以外的派生状态（这三个函数不需要队列）。

- [ ] **Step 4: 跑全量确认绿**

Run: `npm test 2>&1 | tail -8`
Expected: `# fail 0`。

- [ ] **Step 5: 提交**

```bash
git add dashview.js dashboard.js test/dashview.test.js test/ui.test.js
git commit -m "feat(dashview): 进度口径含已清空；新增速度序列、实时流水、可补拉人数、未完成抓取视图"
```

---

### Task 8: 队列小条换装

**Files:**
- Modify: `ui.js`（`mountQueueBar` 的渲染部分，新增 `queueBarView`）
- Test: `test/ui.test.js`

**Interfaces:**
- Consumes: 队列状态的 `batch.total`（Task 1）。
- Produces: `queueBarView(state) → { percent: number|null, tone: 'blue'|'amber'|'red'|'gray', title: string, source: string }`（导出）。
  - `percent`：`total = state.batch?.total || 0`，`left = items.length`；`total <= 0 || left > total` → `null`；否则 `Math.round((total - left) / total * 100)`。
  - `tone`：`running`→`blue`；`paused`→`amber`；空闲且失败列表非空→`red`；其余 `gray`。
  - `title`：运行中 `拉黑中 · 剩 ${left} 人`；暂停 `已暂停 · 剩 ${left} 人`；空闲且有失败 `已跑完 · 失败 ${failedN} 人`；其余 `拉黑队列`。
  - `source`：运行中取队头 `items[0].source`，超过 18 个字符截断加 `…`；其余空串。

- [ ] **Step 1: 写会红的测试**

```js
test('queueBarView：本批进度——累计跑过几千人后新入 200 人，环从 0% 起', () => {
  const v = ui.queueBarView(qstate({ status: 'running', items: items(200), counts: { done: 3000, failed: 40 }, batch: { total: 200 } }));
  assert.strictEqual(v.percent, 0);
  assert.strictEqual(v.title, '拉黑中 · 剩 200 人');
  assert.strictEqual(v.tone, 'blue');
});
test('queueBarView：进度取整、跑完 100、没有 batch / total 为 0 / 剩余大于 total 时 percent 为 null', () => {});
test('queueBarView：暂停琥珀、跑完有失败红、标题三种文案逐字一致', () => {});
test('queueBarView：source 只在运行中给，超长截断；state 为 null 不抛', () => {});
```

- [ ] **Step 2: 跑测试确认红**

Run: `node --test test/ui.test.js 2>&1 | tail -10`
Expected: 新增 4 条失败（`ui.queueBarView is not a function`）。

- [ ] **Step 3: 实现**

- `queueBarView`：纯函数，放在 `describeQueue` 旁边。
- `mountQueueBar` 的 `render(state)`：左侧 44px SVG 环（`createElementNS`；底环 `#EEF0F4`，进度环颜色按 tone：蓝 `#2F5BEA`、琥珀 `#E8A93A`、红 `#D64545`、灰 `#9AA3B2`；`stroke-dashoffset` 带内联 `transition: stroke-dashoffset .6s`；环中间写百分比，`percent === null` 时不写）；右侧第一行 `title`，第二行 `source ? source + ' · ' + line2 : line2`（`line2` 仍取 `describeQueue`，打开看板失败的提示照旧优先）；按钮行沿用 `d.buttons` 与 `act(kind)`，样式改为圆角 8px 描边按钮（主操作蓝底白字，`clear` 灰描边）。环节点只建一次，之后只改属性。
- 不注入 `<style>`，不新增 `id`，`l1` 的 `white-space:pre` 去掉。

- [ ] **Step 4: 跑全量确认绿**

Run: `npm test 2>&1 | tail -8`
Expected: `# fail 0`。

- [ ] **Step 5: 提交**

```bash
git add ui.js test/ui.test.js
git commit -m "feat(ui): 队列小条换成进度环样式（本批进度），按钮规则与轮询不变"
```

---

### Task 9: 主视觉「粒子黑洞」模块 `dashstage.js`

**Files:**
- Create: `dashstage.js`
- Test: `test/dashstage.test.js`

**Interfaces:**
- Consumes: `dashview.js` 行对象的字段 `id / title / percent / tone / state / pending / resumable`（Task 7）与 `recentEvents` 的条目 `{ uid, status, at, taskId }`。本模块不 `require` dashview，只认这些字段。
- Produces（纯函数，导出）：
  - `MAX_NODES = 6`、`MAX_BURST = 20`、`MAX_PARTICLES = 400`
  - `stageNodes(rows, w, h) → { nodes: [{ id, x, y, row }], more: number }`：取 `rows` 前 6 个；`x = 120`；`y` 在 `[56, h - 56]` 等距，只有 1 个时 `y = h / 2`；`more = max(0, rows.length - 6)`。
  - `orbitCount(row) → number`：`Math.min(46, Math.ceil(((row.pending || 0) + (row.resumable || 0)) / 4))`。
  - `newEvents(events, seenAt) → { fresh, seenAt }`：`seenAt == null`（第一次）→ `fresh = []`，`seenAt = events 里最大的 at（没有则 0）`；否则 `fresh` = `at > seenAt` 且 `status` 为 `done/already/failed` 的条目，按 `at` 升序，超过 20 个只留最新的 20 个；返回的 `seenAt` 为见过的最大 `at`。
  - `curvePoint(node, vortex, u) → [x, y]`：三次贝塞尔，控制点 `(n.x + (v.x - n.x) * .5, n.y)` 与 `(v.x - (v.x - n.x) * .4, v.y + (n.y - v.y) * .2)`。
  - `truncate(text, max = 12) → string`：超长截断加 `…`。
- Produces（引擎，仅浏览器用；Node 里可用桩画布构造）：
  - `createStage(canvas, opts) → { update(model), resize(), destroy() }`
  - `opts`：`{ reducedMotion: boolean, onPick(taskId), raf, caf, dpr }`（后三个缺省取 `requestAnimationFrame` / `cancelAnimationFrame` / `Math.min(2, devicePixelRatio)`，测试里注入）。
  - `model`：`{ status: 'running'|'paused'|'idle', rows: Row[], selectedId, events: Event[] }`。
  - 引擎不读存储、不算业务数字、不写任何 DOM 文字（「今天已拉黑」等数字由 `dashboard.js` 的 HTML 面板负责）；返回对象上另有只读的 `vortex() → { x, y }` 供 `dashboard.js` 定位翻牌数字。

- [ ] **Step 1: 写会红的测试（`test/dashstage.test.js`）**

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const ST = require('../dashstage.js');

const row = (id, over) => ({ id, title: '任务' + id, percent: 50, tone: 'blue', state: 'waiting', pending: 0, resumable: 0, ...(over || {}) });

test('stageNodes：最多 6 个，纵向等距；1 个时居中；more 是多出来的数量', () => {
  const r = ST.stageNodes(Array.from({ length: 9 }, (_, i) => row('t' + i)), 1000, 440);
  assert.strictEqual(r.nodes.length, 6);
  assert.strictEqual(r.more, 3);
  assert.deepStrictEqual([r.nodes[0].x, r.nodes[0].y, r.nodes[5].y], [120, 56, 384]);
  assert.strictEqual(ST.stageNodes([row('a')], 1000, 440).nodes[0].y, 220);
  assert.deepStrictEqual(ST.stageNodes([], 1000, 440), { nodes: [], more: 0 });
  assert.deepStrictEqual(ST.stageNodes(null, 1000, 440), { nodes: [], more: 0 });
});

test('orbitCount：每 4 人一个点，封顶 46，字段缺失按 0', () => {
  assert.strictEqual(ST.orbitCount(row('a', { pending: 96, resumable: 0 })), 24);
  assert.strictEqual(ST.orbitCount(row('a', { pending: 1, resumable: 0 })), 1);
  assert.strictEqual(ST.orbitCount(row('a', { pending: 0, resumable: 120 })), 30);
  assert.strictEqual(ST.orbitCount(row('a', { pending: 5000 })), 46);
  assert.strictEqual(ST.orbitCount({}), 0);
});

test('newEvents：第一次不回放历史；之后只给更新的 done / already / failed，旧的在前', () => {
  const ev = (uid, status, at) => ({ uid, status, at, taskId: 't' });
  const first = ST.newEvents([ev('1', 'done', 100), ev('2', 'done', 90)], null);
  assert.deepStrictEqual(first, { fresh: [], seenAt: 100 });
  const next = ST.newEvents([ev('5', 'skipped', 130), ev('4', 'failed', 120), ev('3', 'already', 110), ev('1', 'done', 100)], 100);
  assert.deepStrictEqual(next.fresh.map((e) => e.uid), ['3', '4']);
  assert.strictEqual(next.seenAt, 130);
  assert.deepStrictEqual(ST.newEvents([], null), { fresh: [], seenAt: 0 });
  assert.deepStrictEqual(ST.newEvents(null, 50), { fresh: [], seenAt: 50 });
});

test('newEvents：一次积压超过 20 个只留最新的 20 个', () => {
  const many = Array.from({ length: 50 }, (_, i) => ({ uid: String(i), status: 'done', at: 1000 + i, taskId: 't' }));
  const r = ST.newEvents(many, 999);
  assert.strictEqual(r.fresh.length, ST.MAX_BURST);
  assert.strictEqual(r.fresh[0].uid, '30');
  assert.strictEqual(r.seenAt, 1049);
});

test('curvePoint：u=0 在节点、u=1 在黑洞；truncate 超长加省略号', () => {
  const n = { x: 120, y: 56 }, v = { x: 520, y: 220 };
  assert.deepStrictEqual(ST.curvePoint(n, v, 0), [120, 56]);
  assert.deepStrictEqual(ST.curvePoint(n, v, 1), [520, 220]);
  assert.strictEqual(ST.truncate('@一二三四五六七八九十 的关注'), '@一二三四五六七八九十 …');
  assert.strictEqual(ST.truncate('短'), '短');
  assert.strictEqual(ST.truncate(null), '');
});
```

引擎用桩画布测（`ctx` 用 `new Proxy({}, { get: (t, k) => (k in t ? t[k] : (t[k] = () => grad)), set: (t, k, v) => ((t[k] = v), true) })`，`grad = { addColorStop() {} }`；`canvas = { getContext: () => ctx, getBoundingClientRect: () => ({ width: 1000, height: 440 }), addEventListener() {}, removeEventListener() {}, style: {} }`；`raf` 把回调收进数组，测试手动逐个调用）：

```js
test('createStage：空模型、没有任务、行里缺字段时 update 与逐帧绘制都不抛', () => {});
test('createStage：reducedMotion 时 update 只同步画一帧，从不调用 raf', () => {});
test('createStage：新来的 done 事件生成实粒子，粒子总数不超过 MAX_PARTICLES；事件的 taskId 不在节点里时不发粒子', () => {
  // 经返回对象上仅供测试的 _debug() → { particles, real } 断言
});
test('createStage：状态不是 running 时不产生装饰粒子（跑 120 帧后 _debug().particles 仍为 0）', () => {});
test('createStage：点击落在节点半径 26px 内 → onPick(该任务 id)；落在空白处不调用', () => {});
test('createStage：destroy 之后不再调用 raf，再 update 不抛', () => {});
```

- [ ] **Step 2: 跑测试确认红**

Run: `node --test test/dashstage.test.js 2>&1 | tail -8`
Expected: FAIL，`Cannot find module '../dashstage.js'`。

- [ ] **Step 3: 实现 `dashstage.js`**

- 绘制代码从示意稿 `$HOME/Downloads/开发与代码/weibo-blocker/.superpowers/brainstorm/40131-1797670893/content/dashboard-motion-v2.html` 的 `D` 对象移植（流场线、节点连线、粒子与拖尾、七层弧线、三条旋臂、渐变圆盘、光环、节点与绕行点）。
- 与示意稿不同的地方：数据全部来自 `model`；节点颜色按 `row.tone`（blue `#2F5BEA`、amber `#E8A93A`、red `#D64545`，`state==='waiting'` 用灰 `#9AA3B2`）；`row.resumable > 0` 的节点画琥珀虚线外圈；选中的节点加一圈 2px 实线；装饰粒子只在 `model.status === 'running'` 时从 `state === 'running'` 的那个节点发（约每秒 16 个）；`paused` / `idle` 时旋转速度乘 0.25，`paused` 时弧线用琥珀色；失败事件发红粒子、到 `u > 0.62` 折返；`more > 0` 时在列尾写 `另有 ${more} 个任务`。
- 黑洞圆心 `x = w * 0.52`，`y = h / 2`；宽度小于 900 时 `x = w * 0.5`。
- `update` 里用 `newEvents` 维护 `seenAt`；`resize` 重新量画布并重排节点。
- shim：Node `module.exports`，浏览器 `Object.assign(window.WB, api)`（不需要 `self` 分支，文件头注明原因：只有看板页面加载它）。

- [ ] **Step 4: 跑全量确认绿**

Run: `npm test 2>&1 | tail -8`
Expected: `# fail 0`。

- [ ] **Step 5: 提交**

```bash
git add dashstage.js test/dashstage.test.js
git commit -m "feat(dashstage): 看板主视觉「粒子黑洞」——纯函数 + 画布引擎"
```

---

### Task 10: 看板页面（版式、原地更新、补拉按钮、抓取未完成条）

**Files:**
- Modify: `dashboard.js`、`dashboard.css`、`dashboard.html`
- Test: `test/ui.test.js`（看板纯函数那一段末尾追加）

**Interfaces:**
- Consumes: Task 7 的 `summarize` 新字段、`segments`、`rateSeries`、`recentEvents`、`sweepRows`；Task 9 的 `createStage`；Task 3 的 `resumeTask` 回复 `{ added, dupes, status }`；Task 5 的 `dismissSweep`。
- Produces（`dashboard.js` 纯函数，导出）：
  - `resumeFlash(reply) → string`，文案逐字：
    - `added > 0` 且 `status === 'paused'`：`已把 ${added} 人放回队列；队列处于暂停，点「继续」后开跑`
    - `added > 0` 其余：`已把 ${added} 人放回队列；需要至少开着一个微博页面，约 10 秒内开始`
    - `added === 0` 且 `dupes > 0`：`没有可放回的人（${dupes} 人已在队列里）`
    - 其余：`没有可放回的人`
  - `ringGeometry(percent, r) → { circumference, offset }`：`percent` 夹到 0–100，非数字按 0。
  - `sparkPoints(series, w, h) → string`（SVG `points`；纵轴上限 = `max(10, 最大值 * 1.15)`；空数组返回 `''`）。
  - `isWatchedKey`：`wb_sweeps_${uid}` 也返回 `true`。
- `dashboard.html`：脚本顺序 `core.js, dashview.js, dashstage.js, dashboard.js`。

**页面结构（自上而下，类名固定，预览页与截图检查靠它们）：**

| 区 | 类名 | 更新方式 |
|---|---|---|
| 顶栏 | `.topbar`、`.notes` | 现状不变（节点复用） |
| 主视觉 | `.stage` > `canvas.stage-cv` + `.stage-odo`（翻牌数字）+ `.stage-pill` + `.hud-remain` + `.hud-rate` + `.hud-feed` | 原地更新；画布交给 `createStage` |
| 抓取未完成 | `.sweeps` > `.sweep`（每个目标一条，`data-uid`） | 原地更新，按 `targetUid` 复用 |
| 主从 | `.split` > `.list`（`.litem[data-id]`，内含小环）+ `.detail` | `.list` 原地更新；`.detail` 每次重建 |

**行为：**

1. `loadData` 多读一个键 `wb_sweeps_${uid}`，放进 `ui.data.sweeps`。
2. 每次重绘：算 `summarize` → 更新顶栏 → 更新 `.stage` 的 HTML 面板 → `stage.update({ status, rows: sum.tasks, selectedId: ui.taskId, events: V.recentEvents(peopleByTask, 20) })` → 更新 `.sweeps` → 原地更新 `.list` → 重建 `.detail`。
3. 翻牌数字 `.stage-odo` 定位在 `stage.vortex()`，`aria-label` 写真值；`prefers-reduced-motion` 时不加过渡。
4. `.hud-remain`：`剩 N 人`、预计时间（`etaText`，非运行中不显示）、`失败 N 人 · 今天跳过 N 人`。`.hud-rate`：`rateNow 人/分` + 30 分钟曲线（`sparkPoints`）。`.hud-feed`：`recentEvents(…, 8)`，每条 `statusText 昵称（空则 UID） 时间`，按 `uid + at` 复用节点，新节点带滑入类。
5. `.litem`：44px 小环（`ringGeometry`，颜色按 `row.tone`，中间写 `row.percent`）+ 标题 + `类型 · 已拉 X / 可拉 Y` + 状态药丸。任务增删时增删节点，顺序跟 `sum.tasks`。现有的点击 / 回车 / 空格选中、`data-fk`、列表滚动位置保留。
6. `.detail`：现有内容之外——头部在「移除这个任务的记录」左边，`row.resumable > 0` 时加主按钮 `继续这个任务 · 补拉 ${row.resumable} 人`（`data-fk="op:resumeTask"`），点击 `dashAct(btn, 'resumeTask', { taskId: row.id })`，回复无 `error` 时 `setFlash(resumeFlash(reply), 15000)`；进度条换成分段条（`V.segments(row)`，按人数比例，非 0 段最小 2px）+ 图例（文案 + 数字）；四个数字格保留。
7. `.sweep`：`.chip` 写「抓取未完成」、标题、`followsText` + `有赞帖子抓了 a / b 条`（没有帖子来源时不写后半句）、分格进度（`done` 格实色、其余浅色）、链接「去 TA 主页续抓」（`<a target="_blank" rel="noopener noreferrer">`，`href` 取 `sweepRows` 的 `url`）、按钮「忽略」→ `sendDash({ type:'wb-dash', op:'dismissSweep', myUid, targetUid })`；点击后禁用，**收到回复后显式恢复可点**，失败时 `setFlash('操作失败：…')`。
8. 选字推迟只管 `.detail`：选区落在 `.detail` 里时，本次后台重绘照常更新其余各区，只跳过 `.detail` 的重建并按现有的 1 秒重试 / 最长 10 秒规则补做。
9. `createStage` 只建一次；`window` 的 `resize` 调 `stage.resize()`；切账号时 `stage.update` 传空模型清场；页面出现「读取中 / 空状态 / 错误」时隐藏 `.stage`。`reducedMotion` 取 `matchMedia('(prefers-reduced-motion: reduce)').matches`。
10. 样式：`.stage` 高 440px、圆角 16px、白底；面板半透明白底 + `backdrop-filter: blur(10px)`；主按钮 `.btn.cta` 蓝紫渐变；`@media (prefers-reduced-motion: reduce)` 里关掉所有 `transition` / `animation`；窗口宽度 < 1100px 时 `.hud-feed` 隐藏、`.split` 改单列。`:root` 现有颜色变量不改，只新增。

- [ ] **Step 1: 写会红的测试**

```js
test('看板 resumeFlash：四种文案逐字一致', () => {
  assert.strictEqual(dash.resumeFlash({ added: 120, dupes: 0, status: 'paused' }), '已把 120 人放回队列；队列处于暂停，点「继续」后开跑');
  assert.strictEqual(dash.resumeFlash({ added: 4, dupes: 1, status: 'running' }), '已把 4 人放回队列；需要至少开着一个微博页面，约 10 秒内开始');
  assert.strictEqual(dash.resumeFlash({ added: 0, dupes: 3, status: 'running' }), '没有可放回的人（3 人已在队列里）');
  assert.strictEqual(dash.resumeFlash({ added: 0, dupes: 0, status: 'idle' }), '没有可放回的人');
  assert.strictEqual(dash.resumeFlash(null), '没有可放回的人');
});
test('看板 ringGeometry：0 / 50 / 100、越界夹住、NaN 按 0', () => {
  const g = dash.ringGeometry(50, 20);
  assert.ok(Math.abs(g.circumference - 2 * Math.PI * 20) < 1e-9);
  assert.ok(Math.abs(g.offset - g.circumference / 2) < 1e-9);
  assert.strictEqual(dash.ringGeometry(150, 20).offset, 0);
  assert.strictEqual(dash.ringGeometry(NaN, 20).offset, dash.ringGeometry(0, 20).circumference);
});
test('看板 sparkPoints：点数等于序列长度；全 0 序列画在底边；空序列返回空串', () => {});
test('看板 isWatchedKey：当前账号的 wb_sweeps_ 键触发重读，别的账号的不触发', () => {
  assert.strictEqual(dash.isWatchedKey('wb_sweeps_100', '100'), true);
  assert.strictEqual(dash.isWatchedKey('wb_sweeps_200', '100'), false);
});
test('看板 accountsFromKeys：wb_sweeps_ 键不被当成账号来源（回归）', () => {
  assert.deepStrictEqual(dash.accountsFromKeys(['wb_sweeps_100'], null), { uids: [], current: null });
});
```

（`dash` 是该文件里 `require('../dashboard.js')` 的现有变量名，以文件里实际的为准。）

- [ ] **Step 2: 跑测试确认红**

Run: `node --test test/ui.test.js 2>&1 | tail -10`
Expected: 新增条目失败（`dash.resumeFlash is not a function`；`isWatchedKey('wb_sweeps_100','100')` 为 `false`）。

- [ ] **Step 3: 实现**（纯函数 → `dashboard.html` 脚本顺序 → `dashboard.css` → `dashboard.js` 的 DOM 部分，按上面「行为」1–10）

- [ ] **Step 4: 跑全量确认绿**

Run: `npm test 2>&1 | tail -8`
Expected: `# fail 0`。

- [ ] **Step 5: 页面冒烟（不依赖预览页新场景）**

Run: `node -e "require('./dashboard.js'); require('./dashstage.js'); console.log('ok')"`
Expected: 打印 `ok`（Node 环境下不触碰 `document`）。

- [ ] **Step 6: 提交**

```bash
git add dashboard.js dashboard.css dashboard.html test/ui.test.js
git commit -m "feat(dashboard): 仪表盘版式 + 粒子黑洞主视觉，任务可单独补拉，显示未完成的抓取"
```

---

### Task 11: 预览页、文档、版本号

**Files:**
- Modify: `test/preview/dashboard-preview.html`、`CLAUDE.md`、`manifest.json`、`docs/superpowers/specs/2026-12-19-task-dashboard-design.md`

**Interfaces:**
- Consumes: 前面全部任务。
- Produces: 预览页 URL 锚点（截图检查用）：现有的 `#paused / #idle / #empty / #none / #error` 保留；新增 `#live`（每秒走一格）、`#resume`（默认选中一个「已清空」的任务）、`#still`（不走格，供静态截图）。

- [ ] **Step 1: 预览页**

- 脚本加载顺序加上 `../../dashstage.js`。
- 桩数据：账号 1 的任务里加一个「拉 61、清空 120」的关注任务与一个「4 人失败」的任务（各自 `owner` / 队列失败列表对应好）；队列状态加 `batch: { total: … }`；加 `wb_sweeps_${ME}`：一个目标，关注 `done`、8 条帖子里 3 条 `done`、5 条 `pending`，`updatedAt` 为现在。
- 走格模拟（默认开，`#still` 关）：每秒把运行中任务的队头从 `queued` 改成 `done`（每 13 次里 1 次改成 `failed` 并放进队列失败列表），`at` 写当前时间，同步改 `wb_queue_*` / `wb_tasks_*` / `wb_task_*` 三处桩存储，然后触发 `chrome.storage.onChanged` 的监听器。队列走空后自动把人放回去重来。
- `chrome.runtime.sendMessage` 桩：`resumeTask` 回 `{ added: 该任务可补拉人数, dupes: 0, status }` 并真的把这些人在桩数据里改回 `queued`、放进队列；`dismissSweep` 回 `{ ok: true }` 并删掉桩里的记录；其余照旧只 `console.log`。
- 右下角场景面板加三个按钮对应新锚点。

- [ ] **Step 2: 文档与版本**

- `manifest.json`：`"version": "2.6.0"`。
- `CLAUDE.md`：
  - 第一段概述补一句：看板顶部是粒子黑洞主视觉；任务可在看板上单独补拉；一键抓取可续抓。
  - 「模块加载顺序」那条：后台 `importScripts('core.js', 'queue.js', 'tasklog.js', 'sweeplog.js')`；`dashboard.html` 依次加载 `core.js, dashview.js, dashstage.js, dashboard.js`。
  - 「任务记录…看板只读存储」那条：把「永远不能 `claim`/`next`/`report`/`sleep`/`clear`/`enqueue`」改成「永远不能 `claim`/`next`/`report`/`sleep`/`clear`，也不能发入队名单；补拉只能发 `resumeTask{taskId}`，名单由后台从任务记录里取」；进度口径改指 `docs/superpowers/specs/2026-12-19-dashboard-v2-and-resume-design.md` §5.1；`dashstage.js` 只画不算。
  - 新增一条铁律：续抓记录 `wb_sweeps_${myUid}` 只由后台 `sweeplog.js` 写，内容脚本经 `{type:'wb-sweep'}`、看板只读 + `dismissSweep`；续抓只认 `resolveTargetUser` 解析出的 uid，路径匹配只决定按钮文字。
  - 「已知接受的风险」新增：看板改版、小条换装、补拉、续抓均未过真机；主视觉持续逐帧绘制的耗电未实测。
  - 「深入文档」加上本次的 spec 与 plan。
- 旧设计 `2026-12-19-task-dashboard-design.md` §10 第 1 点「可拉」那一行末尾加：`（2026-12-19 起被 2026-12-19-dashboard-v2-and-resume-design.md §5.1 取代：cleared 进分母）`。

- [ ] **Step 3: 全量测试**

Run: `npm test 2>&1 | tail -8`
Expected: `# fail 0`。

- [ ] **Step 4: 目检（主会话亲自做，不交给子代理）**

用浏览器打开 `test/preview/dashboard-preview.html` 的下列场景并逐张截图查看，控制台不得有报错：

| 场景 | 要看到什么 |
|---|---|
| `#live`，等 6 秒 | 亮粒子从「进行中」任务的节点飞进黑洞并炸环；翻牌数字、剩余、流水在变；装饰粒子只从这个节点出 |
| `#live`，6 秒内截两张 | 两张图里「今天已拉黑」不同，且差值等于流水里新增的「已拉黑」条数 |
| `#paused` | 没有装饰粒子；黑洞弧线琥珀色；顶栏有「继续」 |
| `#resume` | 详情头部有「继续这个任务 · 补拉 120 人」；点一下后提示条出现、该任务状态变成排队中 / 进行中、按钮消失 |
| `#still` 窗口宽 1100px | 不破版，`.hud-feed` 隐藏 |
| `#still` + 浏览器模拟「减少动态效果」 | 静止画面，仍有节点、环、黑洞、数字 |
| 抓取未完成条 | 分格 4 / 9 实色；点「忽略」后这条消失，按钮没有卡在禁用 |
| `#empty` / `#none` / `#error` | 主视觉区不显示，文案同现状 |

- [ ] **Step 5: 提交**

```bash
git add test/preview/dashboard-preview.html CLAUDE.md manifest.json docs/superpowers/specs/2026-12-19-task-dashboard-design.md
git commit -m "docs+preview: 预览页加走格模拟与新场景；CLAUDE.md 同步看板规则与续抓记录归属；版本 2.6.0"
```

---

### Task 12: 真机验收（用户做；代码合并前后都可以）

不写代码。把 spec §6「真机」四条原样交给用户，另加一条：在 `chrome://extensions` 重新加载扩展后，**已打开的微博页面与看板页面都要刷新**。用户反馈的问题按 superpowers:systematic-debugging 处理，不在本计划内预设修法。
