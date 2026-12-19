# 拉黑任务看板 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 插件自带页面 `dashboard.html`，按任务（来源）显示拉黑进度：左边任务列表、右边任务详情与人员名单，顶栏显示队列剩余、今天已拉、预计时间，可暂停/继续/失败重新入队。

**Architecture:** 新增旁路数据「任务记录」（`tasklog.js`，纯状态迁移 + 后台服务），由后台在队列服务每次提交状态后经 `onCommit` 回调更新，不改变队列语义。看板页面只**读** `chrome.storage.local`（队列 + 任务记录），所有写操作经新的 `wb-dash` 消息交给后台。看板的数字全部由纯函数 `dashview.js` 从（队列状态、任务记录、当前时间）算出，DOM 层只渲染。

**Tech Stack:** Chrome MV3，vanilla JS，无构建；测试 `node --test`（用 `perl -e 'alarm 120; exec @ARGV' node --test` 包着跑，防挂起）。

**Spec:** `docs/superpowers/specs/2026-12-19-task-dashboard-design.md`（必须连同本计划一起读，尤其 §10「构建者核查后的决定」，与前文冲突时以 §10 为准）。

## Global Constraints

- 基线：`feat/dashboard` 分支，322 个测试全绿。任何任务完成后全量测试仍全绿。
- 队列状态只归后台 `queue.js` 服务所有：看板与任务记录**不得写** `wb_queue_*`。
- 存储键：任务索引 `wb_tasks_${myUid}` = `{ tasks: TaskMeta[], owner: { [uid]: taskId } }`；任务人员 `wb_task_${myUid}_${taskId}` = `{ people: { [uid]: { label, status, at } } }`；最近活跃账号 `wb_last_uid`。
- 人员状态取值：`queued | done | already | skipped | failed | dup | cleared`。`owner` 只登记状态为 `queued` 或 `failed` 的人。
- 任务 id：关注类 `follows:${uid}`；点赞类 `likers:${mblogid}`；没带任务信息的旧消息 `source:${source}`。
- 进度口径（spec §10.1）：可拉 = `queued + done + already + failed`；已拉 = `done + already`；`skipped`/`cleared`/`dup` 不进分母。
- 新模块用双导出 shim；`tasklog.js` 会被 service worker `importScripts`，根对象照抄 `queue.js` 末行（兼容 `self`）。UID 比较一律过 `normalizeUid`。
- 浅色强制：`dashboard.html` 里 `<meta name="color-scheme" content="only light">`，CSS `:root { color-scheme: only light; }`。不加载任何外部字体/脚本。
- `manifest.json` 不新增 `permissions` / `host_permissions`。
- 所有用户可见文案、注释、commit message 用中文。

## Review Focus

1. **后台在两次写之间被终止 / 记录与队列不一致**：记录为 `queued` 但已不在队列里的人显示「待核对」，不计入待拉和已拉，也不挡住移除任务（Task 3 测试 `待核对的人不计入待拉也不计入已拉`；Task 1 测试 `removeTask 只看仍在队列里的 queued`）。
2. **同一个人从两个来源入队，或同一来源第二天重抓**：别的任务名下的人记 `dup`；本任务自己还在排队的人保持 `queued`、不重复计数（Task 1 测试 `同来源重抓不把自己的人改成 dup`）。
3. **任务记录写失败 / onCommit 抛错**：队列回复与队列状态完全不受影响（Task 2 测试 `onCommit 抛错不影响队列回复`）。
4. **看板页面在标签页里打开，冒充执行者**：看板发 `wb-queue` 被拒（`sender.url` 不是微博）；`wb-dash` 只放行 `pause`/`resume`/`requeueFailed`/`removeTask`（Task 2 测试 `看板不能 claim/next/report/sleep/clear/enqueue`）。
5. **暂停原因、失败、清空时任务状态**：有失败或清空的任务不显示「可见部分已拉完」（Task 3 测试 `有失败时不显示已拉完`）。

---

### Task 1: `tasklog.js`——任务记录纯状态迁移 + 后台服务

**Files:**
- Create: `tasklog.js`
- Test: `test/tasklog.test.js`

**Interfaces:**
- Consumes: `core.normalizeUid`（引入方式照抄 `queue.js` 开头）。
- Produces（`tasklog.js` 导出）：
  - `taskIdFor(task, source) -> string`
  - `emptyIndex() -> { tasks: [], owner: {} }`
  - `recordEnqueue(index, people, { task, source, entries, inQueueBefore }, now) -> { index, people, taskId }`：`people` 是该任务现有人员对象（没有则 `{}`），`inQueueBefore` 是入队**前**队列 `items` 的 uid 数组。
  - `recordReport(index, people, uid, result, now) -> { index, people }`：`people` 是 `ownerOf(index, uid)` 那个任务的人员。
  - `ownerOf(index, uid) -> taskId | null`
  - `recordClear(index, peopleByTask, now) -> { index, peopleByTask }`：`peopleByTask = { [taskId]: people }`，只需包含 `owner` 里出现的任务。
  - `recordRequeue(index, peopleByTask, uids, now) -> { index, peopleByTask }`：`uids` = 被收回队列的失败者。
  - `removeTask(index, taskId, queueItemUids) -> { index, removed: boolean, reason?: string }`
  - `createTaskLog({ store, warn }) -> { onQueueCommit(evt), removeTask(myUid, taskId, queueState) -> Promise<{removed, reason?}> }`；`evt = { op, myUid, msg, before, after }`（Task 2 的 onCommit 回调参数原样转入）。
  - `TaskMeta = { id, kind: 'follows'|'likers'|'source', title, targetUid, targetName, postId, totalCount, fetchedCount, excludedWhitelist, excludedBlocked, createdAt, updatedAt }`。
- 全部纯函数不修改入参。

- [ ] **Step 1: 写失败测试 `test/tasklog.test.js`**

```js
const T = require('../tasklog.js');
const task = { kind: 'follows', targetUid: 8100000003, targetName: '示例博主乙', title: '@示例博主乙 的关注',
  totalCount: 2840, fetchedCount: 192, excludedWhitelist: 1, excludedBlocked: 0 };
const ent = (...u) => u.map((uid) => ({ uid, label: 'n' + uid }));

test('taskIdFor：关注/点赞/旧消息', () => {
  assert.strictEqual(T.taskIdFor(task, 's'), 'follows:8100000003');
  assert.strictEqual(T.taskIdFor({ kind: 'likers', postId: 'Qrs1' }, 's'), 'likers:Qrs1');
  assert.strictEqual(T.taskIdFor(null, '@X 的关注'), 'source:@X 的关注');
});
test('recordEnqueue：新任务，人员 queued，owner 登记', () => {
  const r = T.recordEnqueue(T.emptyIndex(), {}, { task, source: 's', entries: ent('1', 2), inQueueBefore: [] }, 100);
  assert.strictEqual(r.taskId, 'follows:8100000003');
  assert.deepStrictEqual(r.people['2'], { label: 'n2', status: 'queued', at: 100 });
  assert.deepStrictEqual(r.index.owner, { 1: r.taskId, 2: r.taskId });
  assert.strictEqual(r.index.tasks[0].createdAt, 100);
  assert.strictEqual(r.index.tasks[0].fetchedCount, 192);
});
test('别的任务名下还在队列里的人记 dup，owner 不变', () => { /* 任务 A 入队 '1'；任务 B 入队 '1','3'（inQueueBefore ['1']）→ B.people['1'].status==='dup'，owner['1'] 仍为 A */ });
test('同来源重抓不把自己的人改成 dup', () => { /* A 入队 '1','2'；A 再入队 '1','3'（inQueueBefore ['1','2']）→ '1' 仍 queued，'3' queued，tasks 只有 1 个，fetchedCount 取新值、createdAt 不变、updatedAt=新 now */ });
test('在队列里但 owner 里没有（看板上线前入队的）→ 认领为 queued', () => {});
test('recordReport：ok→done / already→already / skipped→skipped 并移出 owner；fail→failed 保留 owner；transient 不变', () => {});
test('recordReport：uid 不在 owner 里时原样返回', () => {});
test('recordClear：所有 queued 与 failed 改为 cleared，owner 清空，其余状态不动', () => {});
test('recordRequeue：指定 uid 由 failed 改回 queued，owner 保留', () => {});
test('removeTask 只看仍在队列里的 queued', () => {
  // A 有 '1' queued 但 queueItemUids=[] → removed:true，tasks 与 owner 中 A 的条目都删除
  // A 有 '1' queued 且 queueItemUids=['1'] → removed:false，reason 为非空中文
});
test('纯函数：不修改入参', () => {});
test('createTaskLog：enqueue→report 两次提交后，存储里索引与人员键正确（假 store）', async () => {
  // store: 内存对象，get(keys) 支持字符串/数组；evt.before/after 用 queue.js 的 emptyState/enqueue/applyResult 构造
  // 断言 store['wb_tasks_9'].owner 不含已 done 的人；store['wb_task_9_follows:8100000003'].people['1'].status==='done'
  // 用一个可 await 的 log.idle()（或等价方式）等后台链跑完再断言——idle() 也导出
});
test('createTaskLog：store.set 抛错只调用 warn，不抛出', async () => {});
test('createTaskLog：op 为 pause/resume/autoPause/claim 时不写存储', async () => {});
```

（注释里描述的测试由实现者写出具体断言，数值以 Interfaces 与 Global Constraints 为准。）

- [ ] **Step 2: 跑 `node --test test/tasklog.test.js`，确认因模块不存在失败**

- [ ] **Step 3: 实现 `tasklog.js`**

`createTaskLog` 按 `myUid` 串行（单个 promise 链，照 `queue.js` 的 `serial`），`onQueueCommit` 同步返回、把工作挂到链上，异常一律 `warn('任务记录写入失败', e)`；额外导出 `idle(myUid?) -> Promise` 供测试等待链跑完。各 op 的映射：`enqueue` → `recordEnqueue(..., { task: msg.task, source: msg.source, entries: msg.entries, inQueueBefore: before.items.map(i => i.uid) })`；`report` → `recordReport(msg.uid, msg.result)`；`clear` → `recordClear`；`requeueFailed` → `recordRequeue(uids = before.failed 中出现在 after.items 里的 uid)`；其余 op 忽略。`taskMeta` 合并：新值为 `null/undefined` 时保留旧值。

- [ ] **Step 4: 跑全量测试，全部通过（322 + 新增）**

- [ ] **Step 5: Commit** — `git add tasklog.js test/tasklog.test.js && git commit -m "feat(tasklog): 任务记录——按来源记录入队人员与处理结果（旁路于队列）"`

---

### Task 2: 后台接线——`queue.js` 的 `onCommit`、`wb-queue` 来源校验、`wb-dash` 消息、打开看板

**Files:**
- Modify: `queue.js`（`createQueueService` 的 `commit` / `commitStop` 与 `process` 调用处）
- Modify: `background.js`
- Test: `test/queue.service.test.js`（追加）、新建 `test/background.dash.test.js`

**Interfaces:**
- Consumes: Task 1 的 `createTaskLog`、`emptyIndex`（只经 `createTaskLog` 用）。`background.js` 的 `importScripts` 增加 `tasklog.js`（顺序 `core.js, queue.js, tasklog.js`）。
- Produces:
  - `createQueueService({ store, now, sleep, onCommit })`：每次**让状态变化的提交**之后调用一次 `onCommit({ op, myUid, msg, before, after })`——`commit` 在 `store.set` 成功之后，`commitStop` 在内存更新之后（不论落盘成败）；在串行链内调用；`onCommit` 抛错 → `console.warn`，回复不变。`get`/`claim`/`next`/`sleep` 与被忽略的 `report`（`applyResult` 返回原对象、未 commit）**不调用**。
  - `background.js` 导出新增：`isWeiboSender(sender) -> boolean`（`https:` 且 hostname 为 `weibo.com` 或以 `.weibo.com` 结尾）、`isDashboardSender(sender, deps) -> boolean`（`sender.id === deps.selfId` 且 `sender.url` 以 `deps.dashboardUrl` 开头）、`handleMessage(msg, sender, deps)` 新增两类消息：
    - `{ type: 'wb-dash', op, myUid, taskId? }`：`op ∈ pause | resume | requeueFailed` → `deps.queue.handle({ op, myUid }, DASHBOARD_TAB_ID)`，`DASHBOARD_TAB_ID = -1`；`op === 'removeTask'` → 先 `deps.queue.handle({ op: 'get', myUid }, -1)` 取状态，再 `deps.tasklog.removeTask(myUid, taskId, state)`，回复 `{ removed, reason? }`；其他 op → `{ error }`。
    - `{ type: 'wb-open-dashboard' }`：只接受本扩展的微博页面发来，调用 `deps.openDashboard()`（实为 `chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') })`），回复 `{ ok: true }`。
  - `wb-queue` 消息新增要求 `isWeiboSender(sender)`，否则 `{ error: '队列消息必须来自微博页面' }`；处理任何合法 `wb-queue` 消息时，若 `myUid` 与内存里记的不同就 `store.set({ wb_last_uid: myUid })`（失败只 warn）。
  - `deps` 新增字段：`tasklog`、`dashboardUrl`、`openDashboard`、`store`。

- [ ] **Step 1: 追加失败测试**

`test/queue.service.test.js`：
```js
test('onCommit：enqueue/report/clear/requeueFailed/pause 各调用一次，带 before/after', async () => { /* 记录 calls；断言 op 序列与 before.items/after.items 长度 */ });
test('onCommit：get/claim/next 与被忽略的 report 不调用', async () => {});
test('onCommit 抛错不影响队列回复', async () => { /* onCommit: () => { throw new Error('x') } → enqueue 回复 added===1，store 已写入 */ });
```
`test/background.dash.test.js`（沿用现有 background 测试的 deps 假对象写法，见 `test/mchannel.test.js`）：
```js
test('看板不能 claim/next/report/sleep/clear/enqueue', async () => { /* wb-dash 各 op → reply.error 非空，queue.handle 未被调用 */ });
test('wb-dash pause/resume/requeueFailed 以 tabId -1 转给队列服务', async () => {});
test('wb-dash 只接受 dashboard.html 发来的消息', async () => { /* sender.url 为 popup.html 或 weibo.com → error */ });
test('wb-queue 拒绝非微博页面的发送者（看板在标签页里也不行）', async () => { /* sender.tab.id=5, url=chrome-extension://id/dashboard.html → error */ });
test('wb-queue 接受 https://weibo.com/ 与 https://www.weibo.com/；拒绝 http:// 与 weibo.com.evil.cn', async () => {});
test('wb-queue 记下 wb_last_uid（同一 uid 不重复写）', async () => {});
test('removeTask 经 queue get 取状态再交给 tasklog', async () => {});
test('wb-open-dashboard 只接受本扩展的微博页面', async () => {});
```

- [ ] **Step 2: 跑测试，确认新增的失败、原有的通过**

- [ ] **Step 3: 实现**——`queue.js` 只加回调，不改任何既有分支的判断；`background.js` 在 chrome 接线处 `const tasklog = Q.createTaskLog({ store, warn: (...a) => console.warn(...a) })`，`createQueueService({ ..., onCommit: (evt) => tasklog.onQueueCommit(evt) })`。后台 `store` 包装补上 `remove: (k) => chrome.storage.local.remove(k)`（tasklog 移除任务时删人员键用；没有它只会留下孤立键并告警）。`removeTask` 把完整队列状态交给 `tasklog.removeTask`（它同时看 `items` 与 `failed`）。

- [ ] **Step 4: 全量测试通过**

- [ ] **Step 5: Commit** — `git commit -m "feat(background): 队列提交后回调写任务记录；看板消息通道与来源校验"`

---

### Task 3: `dashview.js`——看板数字与列表的纯函数

**Files:**
- Create: `dashview.js`
- Test: `test/dashview.test.js`

**Interfaces:**
- Consumes: Task 1 的数据形状（`TaskMeta`、`people`），队列 `State`（`queue.js` `emptyState()`）。不 `require('./tasklog.js')`。
- Produces（`dashview.js` 导出，浏览器里挂 `window.WB`）：
  - `todayStart(now) -> number`：本地时区零点的毫秒数。
  - `formatCount(n) -> string`：千分位，`1834 → '1,834'`（自己实现，不依赖 `toLocaleString`）。
  - `formatEta(seconds) -> string`：`0 → ''`，`<60 → '不到 1 分钟'`，`<3600 → '约 N 分钟'`（向上取整），否则 `'约 H 小时 M 分钟'`。
  - `summarize({ queue, index, peopleByTask, now }) -> Summary`：
    `Summary = { status: 'running'|'paused'|'idle', pauseText: string, remaining, untracked, todayBlocked, etaText, failedTotal, activeHeadUid, tasks: TaskRow[] }`
    - `remaining = queue.items.length`；`failedTotal = queue.failed.length`；`etaText = status==='running' ? formatEta(remaining) : ''`。
    - `todayBlocked` = 索引里各任务人员中 `status ∈ {done, already}` 且 `todayStart(now) <= at < 次日零点` 的人数（按 uid 去重）；`now` 缺省取 `Date.now()`。
    - `untracked`（对抗审查补充）= `queue.items` 里不是任何任务 `pending` 的人数（看板上线前入队的残留、记录写失败等），防止「队列剩 68、任务卡全是已拉完」时用户无从察觉。
    - `activeHeadUid`（对抗审查补充）= 队列 `running` 时为队头 uid，否则 `null`；Task 4 把它作为 `personRows` 的 `headUid`，暂停时队头不显示「处理中」。
    - `peopleByTask[taskId]` 应传人员表本身；传了存储原样 `{ people: {...} }` 也能读。
    - `pauseText`：沿用 `ui.js` 的 `QUEUE_PAUSE_TEXT` 五条文案（逐字复制，注释注明来源），未知 code 用 `已暂停`。
  - `TaskRow = { id, title, kindLabel, state, stateText, blocked, reachable, pending, unverified, failed, skipped, cleared, dup, wallText, updatedAt }`：
    - `pending` = `queued` 且 uid 在 `queue.items` 里；`unverified` = `queued` 且不在。`reachable = queued(含 unverified) + done + already + failed`；`blocked = done + already`。
    - `state` 判定（spec §10.1）：`pending>0` → 队列 `paused` 为 `'paused'`（已暂停）；队列 `running` 且队头 uid 属于本任务的 `queued` → `'running'`（进行中）；否则 `'waiting'`（排队中）。`pending===0` → `failed>0` 为 `'failed'`（`有 ${failed} 人失败`）；否则 `unverified>0` 为 `'unverified'`（`有 ${unverified} 人待核对`，对抗审查补充：待核对的人没确定处理完，不能写「已拉完」，spec §2 / 反目标 2；待 spec 作者确认）；否则 `cleared>0` 为 `'cleared'`（`已清空，${cleared} 人未拉`）；否则 `'done'`（`可见部分已拉完`）。
    - `kindLabel`：`follows → '的关注'`，`likers → '点赞者'`，`source → '来源'`。
    - `wallText`：`totalCount`、`fetchedCount` 都有且 `totalCount > fetchedCount` 时，关注类 `` `TA 共 ${formatCount(total)} 个关注，平台只开放 ${formatCount(fetched)} 个，其余无法获取` ``，点赞类 `` `这条微博共 ${formatCount(total)} 个赞，平台只开放 ${formatCount(fetched)} 个，其余无法获取` ``；否则 `null`。
    - 排序：`running, waiting, paused, failed, unverified, cleared, done`，同组 `updatedAt` 倒序。
  - `personRows(people, queueItemUids, headUid, filter) -> PersonRow[]`：`PersonRow = { uid, label, status, statusText, at }`；`status` 为 `queued` 且不在队列里时改为 `'unverified'`。`statusText`：`queued` → 队头为 `处理中`、其余 `待拉`；`done → 已拉黑`；`already → 已拉黑（此前已拉）`；`skipped → 跳过 · 我关注的`；`failed → 失败`；`dup → 已在其他任务`；`cleared → 已清空`；`unverified → 待核对`。无法识别的状态在 `personRows` 与 `filterCounts`（含 `all`）里一律排除，与 `summarize` 的计数口径一致。`filter ∈ all|pending|blocked|skipped|failed|cleared|dup|unverified`（`pending` = queued，`blocked` = done+already）。按 `at` 倒序。
  - `filterCounts(people, queueItemUids) -> { all, pending, blocked, skipped, failed, cleared, dup, unverified }`。

- [ ] **Step 1: 写失败测试 `test/dashview.test.js`**

```js
const V = require('../dashview.js');
test('formatCount / formatEta', () => {
  assert.strictEqual(V.formatCount(2840), '2,840');
  assert.strictEqual(V.formatEta(1834), '约 31 分钟');
  assert.strictEqual(V.formatEta(30), '不到 1 分钟');
  assert.strictEqual(V.formatEta(3700), '约 1 小时 2 分钟');
});
test('todayStart：本地零点', () => { const n = new Date(2026, 11, 19, 14, 30).getTime(); assert.strictEqual(V.todayStart(n), new Date(2026, 11, 19).getTime()); });
test('summarize：顶栏数字（剩余、今天已拉只算今天的 done/already、预计时间）', () => {});
test('任务状态：队头属于本任务且运行中 → running；队列暂停 → paused；其余有 pending → waiting', () => {});
test('有失败时不显示已拉完', () => { /* 无 pending，failed 1 → state 'failed'，stateText '有 1 人失败' */ });
test('清空过的任务 → cleared「已清空，N 人未拉」', () => {});
test('待核对的人不计入待拉也不计入已拉', () => { /* queued 但不在 items → pending 0、blocked 0、unverified 1、reachable 含它 */ });
test('进度口径：skipped/cleared/dup 不进 reachable', () => {});
test('wallText：关注类与点赞类文案；total<=fetched 或缺失时为 null', () => {
  // follows total 2840 fetched 192 → 'TA 共 2,840 个关注，平台只开放 192 个，其余无法获取'
});
test('排序：running→waiting→paused→failed→cleared→done，同组按 updatedAt 倒序', () => {});
test('personRows：状态文案、队头为处理中、筛选、按 at 倒序', () => {});
test('filterCounts 各项计数', () => {});
test('未知暂停原因用「已暂停」', () => {});
```

- [ ] **Step 2: 跑 `node --test test/dashview.test.js`，确认失败**
- [ ] **Step 3: 实现 `dashview.js`（双导出 shim，同 `whitelist.js`；`normalizeUid` 经 `core.js` 取）**
- [ ] **Step 4: 全量测试通过**
- [ ] **Step 5: Commit** — `git commit -m "feat(dashview): 看板数字与列表的纯函数（进度口径、任务状态、人员筛选）"`

---

### Task 4: 看板页面与入口——`dashboard.*`、弹窗按钮、入队带任务信息、小条链接

**Files:**
- Create: `dashboard.html`、`dashboard.css`、`dashboard.js`
- Modify: `popup.html`、`popup.js`、`ui.js`（`enqueueReviewed` 与两个调用处、队列小条）、`likers.js`（`resolveNumericMid` 的 `opts.onOwner`）
- Modify: `manifest.json`（`version` → `2.4.0`，不加权限）、`CLAUDE.md`
- Test: `test/ui.test.js`（追加）、`test/likers.test.js`（追加）

**Interfaces:**
- Consumes: Task 2 的 `wb-dash` / `wb-open-dashboard` 消息；Task 3 的 `summarize`、`personRows`、`filterCounts`、`formatCount`；存储键见 Global Constraints。
- Produces:
  - `ui.js`：`buildTaskMeta({ kind, targetUid, targetName, postId, title, fetched, inWl, inBlocked }) -> TaskMeta 的入队部分`（纯函数，导出供单测）：`totalCount = fetched.total ?? null`、`fetchedCount = fetched.ids.length`（对抗审查后：`endReason` 为 `max`/`ratelimited`/`hardcap`/`stopped` 即抓取被截断时，两者都为 `null`——截断不是平台墙，不能显示「平台只开放」）、`excludedWhitelist = inWl`、`excludedBlocked = inBlocked`。`enqueueReviewed(reviewList, finalIds, subject, task)` 把 `task` 放进 `enqueue` 消息。
    - 关注入口：`kind 'follows'`，`targetUid`，`targetName = target.screenName`，`title = '@' + screenName + ' 的关注'`（无昵称时 `UID ${uid} 的关注`）。
    - 点赞入口：`kind 'likers'`，`postId = mblogid`，`targetUid = ownerUid`，`targetName` 取 `resolveNumericMid` 的 `onOwner` 回调拿到的昵称，`title = '@' + name + ' 的一条微博'`（无昵称时 `UID ${ownerUid} 的一条微博`）。
  - `likers.js`：`resolveNumericMid(ownerUid, mblogid, { onOwner })`——拿到帖子作者对象时调用 `onOwner({ uid, screenName })`（`screen_name` 缺失则 `screenName: ''`）；返回值与原行为不变。
  - 队列小条：在按钮行末尾加一个「看板」文字按钮，点击 `chrome.runtime.sendMessage({ type: 'wb-open-dashboard' })`。
  - 弹窗：「打开看板」按钮，`chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') })`。弹窗原有说明文字保留。

看板页面行为（spec §6.4 + §10，视觉照用户选定的 B 版示意图 `$HOME/Downloads/开发与代码/weibo-blocker/.superpowers/brainstorm/89623-1797658179/content/layout.html` 中 `#vb`，配色变量照抄该文件 `:root`）：
- 账号：`chrome.storage.local.get(null)` 找出所有 `wb_queue_*` / `wb_tasks_*` 的 uid，默认 `wb_last_uid`（不在其中时取第一个）；多于一个时顶栏显示下拉切换。
- 读当前账号的 `wb_queue_${uid}`、`wb_tasks_${uid}` 与其中每个任务的 `wb_task_${uid}_${id}`；`chrome.storage.onChanged` 中键名以这三种前缀之一开头时，200 ms 防抖后重读重绘；另每 30 秒重绘一次。
- 顶栏：品牌名「拉黑任务看板」、状态药丸（运行中 / 已暂停 / 空闲）、`剩 {remaining} · 今天已拉 {todayBlocked}` + 运行中时 ` · 预计 {etaText}`；暂停时第二行显示 `pauseText`；`untracked > 0` 时另显示一行「队列中有 {untracked} 人不属于任何任务（看板上线前入队）」；按钮：运行中「暂停」，暂停中「继续」，失败列表非空时「失败的重新入队（全部 N 人）」。按钮点击后禁用直到下次重绘，不做乐观更新；点「继续」后顶栏提示「需要至少开着一个微博页面，约 10 秒内开始」。
- 左列表：每行 名字（`title`）、状态药丸（`stateText`，颜色：running 绿、waiting 灰、paused 琥珀、failed 红、unverified 琥珀、cleared 灰、done 蓝）、`kindLabel · 已拉 {blocked} / 可拉 {reachable}`、进度条（蓝段 = blocked/reachable，红段 = failed/reachable）。默认选中第一行。
- 右详情：标题、`createdAt` 入队时间；`wallText` 非空时琥珀提示条；四格数字 已拉黑 / 待拉 / 跳过（我关注的）/ 失败，若 `cleared`、`dup`、`unverified` 非零则在下方补一行小字；筛选标签用 `filterCounts`（数为 0 的标签不显示，`全部` 始终显示）；人员名单 `personRows(people, queueItemUids, summary.activeHeadUid, filter)`，`people` 取存储值的 `.people`；人员表 昵称（空则显示 UID）/ UID / 状态药丸 / 时间（今天显示 `HH:mm`，否则 `MM-DD HH:mm`），超过 200 行分页，每页 200。`canRemoveTask(index, taskId, queue)` 为真时（与后台 `tasklog.removeTask` 同一判据：归本任务的人没有仍在队列 `items` 或 `failed` 里的）显示「移除这个任务的记录」，`confirm()` 后发 `removeTask`，回复 `removed:false` 时显示 `reason`。
- 空状态：没有任何任务时，左右合并显示「在微博个人主页或微博操作栏把名单加入队列后，这里会出现任务」。
- 存储读取失败或无账号时显示一行说明，不抛错。
- 不用 emoji 做图标；状态靠药丸文字区分。

- [ ] **Step 1: 写失败测试**：`test/ui.test.js` 追加 `buildTaskMeta` 关注/点赞/无昵称/`fetched.total` 缺失四条；`test/likers.test.js` 追加 `resolveNumericMid 调用 onOwner 且返回值不变`、`m 通道回落时也调用 onOwner`（m 通道 `data.user.screen_name`）。
- [ ] **Step 2: 跑测试确认失败**
- [ ] **Step 3: 实现上述文件**；`dashboard.html` 依次加载 `core.js`、`dashview.js`、`dashboard.js`（`core.js` 在扩展页面中运行时不得报错——若它引用了 `document`/`location` 之外的页面专属对象，在 `dashboard.js` 里改为只用 `dashview.js` 并在其中自带 `normalizeUid` 的引用路径，按实际情况处理并在 commit message 说明）。
- [ ] **Step 4: 全量测试通过；`grep -n "color-scheme" dashboard.html dashboard.css` 各有一处 `only light`；`git diff --stat manifest.json` 只有 version 变化**
- [ ] **Step 5: 用 Chrome 加载解压的扩展目录做冒烟**（实现者无法登录微博时跳过，并在报告里写明）：打开 `dashboard.html`，无数据时显示空状态、控制台无报错。
- [ ] **Step 6: `CLAUDE.md` 更新**：加载顺序铁律不变（看板脚本不在 content_scripts 里）；新增一条「任务记录（`tasklog.js`）是队列的旁路，只由后台经 `onCommit` 写；看板只读存储、写操作走 `wb-dash`」；「深入文档」补本 spec 与 plan。
- [ ] **Step 7: Commit** — `git commit -m "feat(dashboard): 拉黑任务看板页面；入队带任务信息；弹窗与队列小条入口"`

---

### Task 5: 真机验收（用户执行，按 spec §7，可与队列分支 Task 6 一起做）
