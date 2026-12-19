# 后台拉黑队列 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 各来源审核后的名单汇入一个按账号持久化的队列，由某个微博标签页以每秒 1 个的速度在后台自动拉完，用户不用守着页面点。

**Architecture:** 队列状态与"执行权"锁归扩展后台（service worker）独占——它是单线程，所有标签页的入队/暂停/上报都发消息给它，天然无竞态；状态每次变更写 `chrome.storage.local`，后台被休眠重启后从存储恢复。拉黑请求仍由持有执行权的标签页内容脚本用现有 `blockUid` 发出（A.6.5 实测路径）；每两次请求之间的 1 秒等待由内容脚本发消息请后台计时（绕开隐藏标签页的定时器节流），同一条消息顺带续约执行权、回传"是否还该继续"。纯状态迁移与后台服务逻辑放在新文件 `queue.js`，Node 可测；`background.js` 只做 chrome 接线。

**Tech Stack:** Chrome MV3，vanilla JS，无构建；测试 `node --test`（`npm test`）。

**Spec:** `docs/superpowers/specs/2026-12-18-background-block-queue-design.md`（执行者必须连同本计划一起读）。

## Global Constraints

- 速度固定 `core.SPEED_PRESETS.safe`（`concurrency: 1, minIntervalMs: 1000`）；418 冷却沿用 `core.COOLDOWN`（`baseMs: 180000, maxCooldowns: 2`），不放宽。
- 连续失败停机阈值 3（与 `blocker.js` 的 `CONSECUTIVE_FAIL_ABORT` 同值，`fail` 与 `transient` 都计数，`ok`/`already` 清零，`skipped` 不影响）。
- 首次试跑闸门：每账号累计发出 **300** 个拉黑请求（`ok`/`already`/`fail`/`transient` 都算，`skipped` 不算）即自动暂停；用户在这次暂停后点「继续」才算通过，通过标记永久保留，「清空」不重置。
- 暂停只有一种解除方式：用户点「继续」。入队、重开浏览器、换标签页接手都不得让 `paused` 变回 `running`。
- 白名单：每次开跑（含接手、点继续后）`buildMyWhitelist({forceRefresh: true})`；运行中距上次刷新超过 **1 小时**（3600000 ms）在下一个人之前再刷一次；刷新抛错 → 暂停，原因 `whitelist`。
- 执行权租约 **30 秒**（30000 ms）无续约即失效；持有者标签页 `tabs.onRemoved` 立即释放。
- 存储键：`wb_queue_${myUid}`。所有对外消息都带 `myUid`，`myUid` 为空一律拒绝。
- `background.js` 现有 m.weibo.cn 代理（`wb-mget`、`isAllowedPath`、`sender.id === selfId` 校验）行为不得改变。队列消息同样只接受本扩展发来的（`sender.id === selfId`）。
- 内容脚本加载顺序（`manifest.json` `content_scripts[1].js`）改为：`core.js, uid.js, whitelist.js, blockedcache.js, blocker.js, likers.js, queuerunner.js, ui.js, content.js`。
- 暂停原因文案（UI 显示，逐字）：
  - `user`：`已暂停`
  - `trial`：`首次试跑已满 300 人：请到微博抽查几个人是否真被拉黑、有无异常提示，没问题再点继续`
  - `ratelimited`：`触发微博限流，冷却后仍未恢复，已暂停`
  - `fails`：`连续失败 3 次，可能触发了风控或登录失效，已暂停`
  - `whitelist`：`白名单（我的关注）拉取失败，已暂停以防误伤`
- 所有用户可见文案、注释、commit message 用中文。

## Review Focus

1. **扩展重载 / 后台消息失败**：旧页面内容脚本发消息抛 "Extension context invalidated"——执行器必须安静退出，不再发拉黑请求、不空转重试（Task 4 测试 `后台不可达时立即退出且不再拉黑`）。
2. **后台被休眠后重启**：内存里的租约和状态没了，新实例必须从存储恢复队列，原执行标签页的下一次 `next` 能重新拿到执行权继续（Task 2 测试 `新实例从存储恢复并允许原标签页续跑`）。
3. **冷却等待中用户点暂停**：180 秒冷却里每 1 秒切片都经后台 `sleep`，后台回 `keepGoing:false` 后应在约 1 秒内停下，不发下一个请求、不把用户的 `user` 暂停改写成 `ratelimited`（Task 4 测试 `冷却中被暂停则停下且不改写暂停原因`）。
4. **上报到达时队列已被清空 / 该人已不在队头**：例如另一个标签页点了「清空」——上报不得把人复活、不得崩溃、不得计数（Task 1 测试 `队头不是该 uid 时上报被忽略`）。
5. **同一人从两个来源入队、或已在失败列表里又被入队**：队列内去重；失败列表里的人重新入队时从失败列表移除（Task 1 测试 `入队去重并从失败列表收回`）。

---

### Task 1: `blockUid` 区分临时失败 + 队列纯状态迁移（`queue.js` 上半）

**Files:**
- Modify: `blocker.js:8-20`（`blockUid` 的 catch 分支）
- Modify: `test/blocker.test.js:107-108`
- Create: `queue.js`
- Test: `test/queue.state.test.js`

**Interfaces:**
- Consumes: `core.normalizeUid`。
- Produces（`queue.js` 导出，后续任务依赖）：
  - `blockUid(uid, deps) -> Promise<'ok'|'already'|'ratelimited'|'fail'|'transient'>`：`weiboPost` 抛出的**非** `RATE_LIMITED` 错误（HTTP 错误、非 JSON、网络错误）返回 `'transient'`（原来是 `'fail'`）；`ok` 非 1 且不判风控/已拉黑的仍返回 `'fail'`。`blockWithWhitelist` 不改：`transient` 自然落入其失败分支（它在 Task 5 删除）。
  - 常量 `TRIAL_LIMIT = 300`、`FAIL_ABORT = 3`、`WHITELIST_MAX_AGE_MS = 3600000`、`LEASE_MS = 30000`。
  - `emptyState() -> State`，`State = { items: Item[], status: 'idle'|'running'|'paused', pause: null|{code, at}, counts: {done, already, failed, skipped}, failed: FailedItem[], consecutiveFail: number, trial: {sent: number, passed: boolean} }`；`Item = {uid, label, source, addedAt}`；`FailedItem = Item & {failedAt}`。
  - `enqueue(state, entries: {uid,label}[], source: string, now: number) -> {state, added: number, dupes: number}`
  - `head(state) -> Item|null`
  - `applyResult(state, uid, result: 'ok'|'already'|'fail'|'transient'|'skipped', now) -> State`
  - `pauseQueue(state, code, now) -> State`、`resumeQueue(state) -> State`、`clearQueue(state) -> State`、`requeueFailed(state, now) -> State`
  - 全部纯函数：不修改入参，返回新对象。

- [ ] **Step 1: 改 `test/blocker.test.js:107-108` 的两条断言为 `'transient'`（HTTP 403、非 JSON），保留 `:121` 的 `ok:0 未知 → 'fail'`**

- [ ] **Step 2: 写 `test/queue.state.test.js` 失败测试**

```js
const Q = require('../queue.js');
const e = (uid, label = '') => ({ uid, label });

test('enqueue：空闲时入队转 running，记来源与时间', () => {
  const { state, added } = Q.enqueue(Q.emptyState(), [e('1', 'a'), e(2)], '@X 的关注', 100);
  assert.strictEqual(added, 2);
  assert.strictEqual(state.status, 'running');
  assert.deepStrictEqual(state.items.map((i) => i.uid), ['1', '2']);   // uid 经 normalizeUid
  assert.deepStrictEqual(state.items[0], { uid: '1', label: 'a', source: '@X 的关注', addedAt: 100 });
});
test('enqueue：暂停中入队不恢复运行', () => {
  const s = Q.pauseQueue(Q.enqueue(Q.emptyState(), [e('1')], 's', 1).state, 'fails', 2);
  assert.strictEqual(Q.enqueue(s, [e('2')], 's', 3).state.status, 'paused');
});
test('入队去重并从失败列表收回', () => {
  let s = Q.enqueue(Q.emptyState(), [e('1'), e('2')], 's', 1).state;
  s = Q.applyResult(s, '1', 'fail', 2);                       // 1 进失败列表
  const r = Q.enqueue(s, [e('2'), e(' 2 '), e('1'), e('3')], 's2', 3);
  assert.strictEqual(r.added, 2);  assert.strictEqual(r.dupes, 2);
  assert.deepStrictEqual(r.state.items.map((i) => i.uid), ['2', '1', '3']);
  assert.deepStrictEqual(r.state.failed, []);
});
test('applyResult：ok/already 出队计数并清零连续失败；skipped 出队不计请求', () => { /* counts.done/already/skipped、trial.sent 只对 ok/already 递增、consecutiveFail 归 0 */ });
test('applyResult：fail 出队进失败列表；transient 留在队头；两者都累加连续失败与试跑计数', () => { /* fail: items 少 1、failed 多 1、counts.failed+1；transient: items 不变 */ });
test('applyResult：连续失败第 3 次自动暂停 fails', () => { /* fail, transient, fail → status 'paused', pause.code 'fails' */ });
test('applyResult：试跑满 300 自动暂停 trial；resume 后 trial.passed=true，再满 300 不再暂停', () => { /* 300 次 ok 后 paused/trial；resume；再 300 次 ok 仍 running */ });
test('applyResult：队列跑空转 idle（试跑未满不算通过）', () => {});
test('队头不是该 uid 时上报被忽略', () => {
  const s = Q.enqueue(Q.emptyState(), [e('1'), e('2')], 's', 1).state;
  assert.deepStrictEqual(Q.applyResult(s, '2', 'ok', 2), s);
  assert.deepStrictEqual(Q.applyResult(Q.clearQueue(s), '1', 'ok', 2), Q.clearQueue(s));
});
test('resumeQueue：仅 paused→running（队列空则 idle）；clearQueue 清 items/failed/counts，保留 trial，paused 时保留暂停（暂停只有继续能解除）', () => {});
test('requeueFailed：失败列表整体追加到队尾并清空失败列表，不改变 paused 状态', () => {});
test('纯函数：不修改入参', () => { /* deepStrictEqual 前后快照 */ });
```

（注释里描述的测试由实现者按注释写出具体断言，数值以 Global Constraints 为准。）

- [ ] **Step 3: 跑 `node --test test/queue.state.test.js test/blocker.test.js`，确认 queue 测试因模块不存在失败、blocker 两条因仍返回 'fail' 失败**

- [ ] **Step 4: 实现 `blockUid` 的 `'transient'`，新建 `queue.js` 实现上述纯函数**

`queue.js` 用双导出 shim，但根对象要兼容 service worker（无 `window`）：
`(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : (typeof self !== 'undefined' ? (self.WB = self.WB || {}) : {}))`。依赖 `core.normalizeUid` 的方式照抄 `whitelist.js`。`resumeQueue` 在 `pause.code === 'trial'` 时置 `trial.passed = true`。

- [ ] **Step 5: 跑 `npm test`，全部通过（基线 253 + 新增）**

- [ ] **Step 6: Commit** — `git add blocker.js queue.js test/blocker.test.js test/queue.state.test.js && git commit -m "feat(queue): 队列纯状态迁移；blockUid 区分临时失败 transient"`

---

### Task 2: 队列后台服务（`queue.js` 下半：持久化 + 执行权 + 消息处理）

**Files:**
- Modify: `queue.js`
- Test: `test/queue.service.test.js`

**Interfaces:**
- Consumes: Task 1 的全部纯函数与常量。
- Produces: `createQueueService({ store, now, sleep }) -> { handle(msg, tabId) -> Promise<Reply>, tabRemoved(tabId) }`
  - `store`：`{get(key)->Promise<obj>, set(obj)->Promise}`（同 `whitelist.js` 的 `_store` 形状）；`sleep(ms)->Promise`。
  - `msg = { op, myUid, ...args }`，`op` 与回复：
    - `get` → `{ state }`
    - `enqueue {entries, source}` → `{ state, added, dupes }`
    - `pause` → `{ state }`（code `user`）；`resume` / `clear` / `requeueFailed` → `{ state }`
    - `claim` → `{ ok: boolean, state }`：`status==='running'` 且 items 非空，且无人持有或租约过期或持有者就是 tabId 时授予
    - `next` → `{ item }` 或 `{ stop: 'not-running'|'empty'|'lock' }`；若无人持有（含后台重启后）且状态允许则授予给 tabId
    - `report {uid, result}` → `{ state }`；非持有者上报返回 `{ stop: 'lock' }` 且不改状态
    - `autoPause {code}`（执行器用，code ∈ `ratelimited|whitelist`）→ `{ state }`
    - `sleep {ms}` → `{ keepGoing }`：先 `await sleep(min(ms, 1000))` 再判断；`keepGoing` = 持有者是 tabId 且 `status==='running'`；同时续约
    - `myUid` 为空或 `op` 未知 → `{ error }`
  - 每次状态变更后 `store.set({[`wb_queue_${myUid}`]: state})`；首次访问某 myUid 时从 store 读，读不到用 `emptyState()`。
  - 除 `get`/`enqueue`/用户操作外，持有者发来的任何消息都续约（`leaseUntil = now() + LEASE_MS`）。`pause`/`clear`/`autoPause` 释放执行权。
  - 同一 myUid 的消息按到达顺序串行处理（单个 promise 链），防止 `await store` 期间交错。

- [ ] **Step 1: 写失败测试 `test/queue.service.test.js`**（假 store 用内存对象，`now` 用可推进的时钟，`sleep` 立即返回）

```js
test('claim/next/report：持有者逐个取人并出队，状态落盘', async () => { /* enqueue 2 人 → claim(tab 1) ok → next 得 uid 1 → report ok → store 里 items 只剩 2 */ });
test('第二个标签页在租约内 claim 失败、next 得 stop:lock；租约过期后可接手', async () => { /* now += 30001 后 tab 2 claim ok */ });
test('tabRemoved 立即释放执行权', async () => {});
test('sleep：持有者且 running 回 keepGoing:true 并续约；被 pause 后回 false', async () => {});
test('pause/clear 释放执行权；paused 时 claim 失败、next 得 stop:not-running', async () => {});
test('新实例从存储恢复并允许原标签页续跑', async () => {
  const store = memStore(); const a = createQueueService({ store, now, sleep });
  await a.handle({ op: 'enqueue', myUid: '9', entries: [{ uid: '1' }, { uid: '2' }], source: 's' }, 1);
  await a.handle({ op: 'claim', myUid: '9' }, 1);
  const b = createQueueService({ store, now, sleep });      // 模拟后台被休眠重启
  assert.deepStrictEqual((await b.handle({ op: 'next', myUid: '9' }, 1)).item.uid, '1');
});
test('非持有者 report 被拒且不改状态', async () => {});
test('myUid 为空或未知 op 返回 error', async () => {});
test('两个账号的队列互不干扰（键 wb_queue_${myUid}）', async () => {});
test('并发到达的 enqueue 不丢人（串行处理）', async () => { /* Promise.all 两次 enqueue → items 4 人 */ });
```

- [ ] **Step 2: 跑 `node --test test/queue.service.test.js`，确认因 `createQueueService` 未定义失败**
- [ ] **Step 3: 在 `queue.js` 实现 `createQueueService`**
- [ ] **Step 4: 跑 `npm test` 全部通过**
- [ ] **Step 5: Commit** — `git commit -m "feat(queue): 后台队列服务——持久化、执行权租约、消息处理"`

---

### Task 3: `background.js` 接线 + service worker 加载 `queue.js`

**Files:**
- Modify: `core.js:620-624`（shim 根对象兼容 `self`，同 Task 1 写法）
- Modify: `background.js`
- Test: `test/mchannel.test.js`（追加）

**Interfaces:**
- Consumes: `createQueueService`（Task 2）。
- Produces: 内容脚本发 `chrome.runtime.sendMessage({ type: 'wb-queue', op, myUid, ...args })`，收到 Task 2 定义的回复（或 `{ error }`）。
- `background.js` 顶部 `importScripts('core.js', 'queue.js')`（仅在 service worker 环境，即 `typeof importScripts === 'function'` 时）；Node 测试里改为 `require('./queue.js')`。
- `handleMessage(msg, sender, deps)` 新增分支：`msg.type === 'wb-queue'` → 先做 `sender.id === deps.selfId` 校验，再 `deps.queue.handle(msg, sender.tab && sender.tab.id)`；`sender.tab` 缺失返回 `{ error }`。`wb-mget` 分支与其余返回值不变。
- 用 `chrome.storage.local` 构造 store，`setTimeout` 构造 sleep，`chrome.tabs.onRemoved.addListener((id) => queue.tabRemoved(id))`。`manifest.json` 不需新增权限（`tabs.onRemoved` 与 `sender.tab.id` 不需要 `tabs` 权限）。

- [ ] **Step 1: 在 `test/mchannel.test.js` 追加失败测试**：`wb-queue` 消息转给 `deps.queue.handle(msg, tabId)` 并回传其结果；外来 sender 拒绝；无 `sender.tab` 拒绝；原有 `wb-mget` 测试不改。
- [ ] **Step 2: 跑 `node --test test/mchannel.test.js`，确认新测试失败**
- [ ] **Step 3: 实现**
- [ ] **Step 4: 跑 `npm test` 全部通过**
- [ ] **Step 5: Commit** — `git commit -m "feat(background): 接入队列服务；core/queue 兼容 service worker 加载"`

---

### Task 4: 内容脚本执行器 `queuerunner.js`

**Files:**
- Create: `queuerunner.js`
- Test: `test/queuerunner.test.js`

**Interfaces:**
- Consumes: 后台消息协议（Task 2/3）；`blocker.blockUid`；`whitelist.buildMyWhitelist`；`blockedcache.addToBlockedCache`；`core.createThrottle`、`core.SPEED_PRESETS.safe`、`core.RateLimitedError`、`core.API_SPEC.following`、`core.paginate`；`uid.extractMyUid`。
- Produces（挂 `window.WB`）：
  - `queueCall(op, args) -> Promise<Reply>`：封装 `chrome.runtime.sendMessage({type:'wb-queue', op, myUid: extractMyUid(), ...args})`；无 `chrome.runtime`、`lastError`、`{error}`、抛错一律 reject。
  - `runQueue(deps) -> Promise<{ stopReason: string }>`，`deps = { call, blockOne, buildWhitelist, saveBlocked, now, createThrottle }`（均可注入，缺省取上面真实实现）。流程：
    1. `call('claim')` 不 ok → `{stopReason:'not-claimed'}`。
    2. `buildWhitelist({forceRefresh:true})` 抛错 → `call('autoPause',{code:'whitelist'})` → 返回。
    3. 建 throttle：`SPEED_PRESETS.safe`，`sleep` 注入为 `ms => call('sleep',{ms})` 且回 `keepGoing:false` 时置本地停止标志；`shouldStop` 读该标志。
    4. 循环：距上次白名单刷新 > `WHITELIST_MAX_AGE_MS` 先刷新（失败同 2）——**必须在 `call('next')` 之前**：刷新不经后台、不续约、看不到暂停/清空，可能超过 30 秒租约，刷新后拿旧队头去拉黑会在暂停/清空/被接手后越权发请求；然后 `call('next')` 得 `stop` → 返回；在白名单（`normalizeUid` 比较）→ `report skipped`；否则 `throttle.run` 里调 `blockOne`，`'ratelimited'` 抛 `RateLimitedError`；throttle 最终抛 `RATE_LIMITED` → `autoPause ratelimited` 返回；抛 `STOPPED` → 直接返回（不上报、不暂停）；其余结果 `report`，`ok`/`already` 再 `saveBlocked([uid])`（失败只 warn）。
    5. 任何 `call` reject → 立即返回 `{stopReason:'bg-unavailable'}`，不再发拉黑请求。
  - `maybeRunQueue() -> void`：本标签页已有执行器在跑则什么都不做；否则 `extractMyUid()` 为空直接返回，否则启动 `runQueue()`（错误只 warn）。

- [ ] **Step 1: 写失败测试 `test/queuerunner.test.js`**（假 `call` 用 Task 2 的 `createQueueService` 内存实例包一层，假 `blockOne` 记录调用顺序，`createThrottle` 注入 `sleep` 立即返回）

```js
test('跑完整个队列：按顺序拉黑、ok 写已拉黑缓存、结束时队列 idle', async () => {});
test('执行时白名单里的人被跳过且不发拉黑请求', async () => {});
test('开跑强制刷新白名单；运行超 1 小时前再刷新一次', async () => { /* buildWhitelist 第一次 opts.forceRefresh===true；now 推进 3600001 后再调用一次 */ });
test('白名单拉取失败 → 暂停 whitelist，不发任何拉黑请求', async () => {});
test('blockOne 持续 ratelimited → 冷却用尽后暂停 ratelimited', async () => {});
test('transient 留在队头重试，连续 3 次后暂停 fails', async () => {});
test('冷却中被暂停则停下且不改写暂停原因', async () => { /* 首个 blockOne 返回 ratelimited 触发冷却；冷却期间对服务发 pause；断言 blockOne 只被调 1 次、pause.code === 'user' */ });
test('后台不可达时立即退出且不再拉黑', async () => { /* call 在第 2 次 next 时 reject → blockOne 只调 1 次，stopReason 'bg-unavailable' */ });
test('另一个标签页持有执行权时不发任何请求', async () => {});
test('试跑满 300 停下', async () => { /* 入队 305 人 → blockOne 调 300 次，state.pause.code === 'trial' */ });
```

- [ ] **Step 2: 跑 `node --test test/queuerunner.test.js` 确认失败**
- [ ] **Step 3: 实现 `queuerunner.js`（双导出 shim 照抄 `whitelist.js`）**
- [ ] **Step 4: 跑 `npm test` 全部通过**
- [ ] **Step 5: Commit** — `git commit -m "feat(queue): 内容脚本执行器——后台计时节拍、白名单刷新、自动暂停"`

---

### Task 5: UI 接入——入队替代当场拉黑、常驻队列小条、清理死代码

**Files:**
- Modify: `ui.js`（`mountPanel`、`runLikerBlock`、`showBlockReviewModal`、新增小条，删除速度档位与拉黑结果文案）
- Modify: `blocker.js`（删 `blockWithWhitelist` 及其辅助：`CONSECUTIVE_FAIL_ABORT`、`makeRateLimitedError`、`resolvePacing`、`SKIPPED_RUN`）
- Modify: `content.js`、`manifest.json`、`CLAUDE.md`
- Test: `test/ui.test.js`、`test/blocker.test.js`

**Interfaces:**
- Consumes: `queueCall`、`maybeRunQueue`（Task 4）；Task 1 的 `State`。
- Produces: `describeQueue(state) -> { line1: string, line2: string, buttons: ('pause'|'resume'|'clear'|'requeue')[] }`（纯函数，供小条渲染与单测）；`mountQueueBar()`。

行为要求：
- 两个入口在审核弹窗确认后：`queueCall('enqueue', {entries: finalList, source: subject})`，状态行显示 `已加入队列 N 人（重复 M 人），后台每秒拉黑 1 个` ，然后 `maybeRunQueue()`；不再调用拉黑。`entries` 保留 label（从 reviewList 按 uid 取）。
- 审核弹窗确认按钮文案 `加入队列（N）`，标题 `确认加入拉黑队列（N 人）`；去掉"数量较大建议分批"提示。
- 面板删除"拉黑速度"下拉；"中断"按钮只中断抓取阶段。
- 小条：所有 `weibo.com` 页面右下角，队列非空、或 paused、或失败列表非空时显示；位置在 `#wb-liker-status` 之上不重叠；每 2 秒 `queueCall('get')` 刷新（页面隐藏时跳过）。`describeQueue` 输出：
  - line1：`拉黑队列  剩 {items.length} · 已完成 {done} · 失败 {failed}`
  - line2：running → `▶ 运行中（每秒 1 个，约 {ceil(items/60)} 分钟）`；paused → `⏸ ` + Global Constraints 的暂停原因文案 + `（剩余 {n} 人已保留）`；idle 且失败非空 → `✅ 已跑完，失败 {n} 人`
  - buttons：running → `['pause']`；paused → `['resume','clear']`；idle 且失败非空 → `['clear']`；失败非空时追加 `'requeue'`（2026-12-19 对抗审查修订：原表 idle 只有 requeue，确定性失败的人会让小条永远消不掉）
  - 点「继续」后调用 `maybeRunQueue()`。「清空」前用 `confirm('清空队列中剩余的 N 人？')`；idle 只剩失败列表时为 `confirm('清空失败列表中的 N 人？')`。
- `content.js`：载入时 `mountQueueBar()` + `maybeRunQueue()`；`setInterval(maybeRunQueue, 10000)`（接手机制）。`maybeRunQueue` 只在 `weibo.com` / `www.weibo.com` 主站标签页领执行权（2026-12-19 对抗审查修订：子域标签页向 `https://weibo.com` 发请求是跨域，白名单拉取失败会把队列自动暂停）；小条仍在所有页面显示。
- `manifest.json`：`content_scripts[1].js` 按 Global Constraints 顺序加入 `queuerunner.js`；`version` → `2.3.0`。
- `CLAUDE.md`：更新加载顺序铁律；补一条"队列状态只归后台 `queue.js` 服务所有，内容脚本不得直接读写 `wb_queue_*`"；shim 一条注明 `core.js`/`queue.js` 兼容 `self`；"已知接受的风险"加"后台队列未过真机，节拍绕开隐藏标签页节流是未验证假设（见 spec §8）"。

- [ ] **Step 1: 改测试**：`test/ui.test.js` 删除 `describeBlockResult`/`normalizeSpeed` 相关测试，新增 `describeQueue` 测试（running / 各暂停原因逐字 / idle+失败 / 剩余分钟数取整）；`test/blocker.test.js` 删除 `blockWithWhitelist` 相关测试，保留 `blockUid` 测试。
- [ ] **Step 2: 跑 `npm test`，确认 `describeQueue` 测试失败**
- [ ] **Step 3: 实现上述改动**
- [ ] **Step 4: `npm test` 全部通过；`grep -n "blockWithWhitelist\|describeBlockResult\|SPEED_LABELS\|loadSpeed" *.js` 无结果**
- [ ] **Step 5: Commit** — `git commit -m "feat(ui): 审核后入队、常驻队列小条、移除当场拉黑路径与速度档位"`

---

### Task 6: 真机验收（用户执行，按 spec §6）

Claude-in-Chrome 无法稳定连 weibo.com，验收由用户在已登录的 Chrome 里操作、把结果/截图/Console 输出贴回来。

- [ ] **Step 1:** 用户在 `chrome://extensions` 重载扩展，Chrome「性能」设置把 `weibo.com` 加入始终保持活跃。
- [ ] **Step 2: 后台节拍**——入队约 400 人后把标签页切到后台 ≥10 分钟，回来记录完成数与耗时（期望约每秒 1 个；≈每分钟 1 个即假设不成立，按 spec §8 退路改为后台 `tabs.sendMessage` 推动）。
- [ ] **Step 3: 首次试跑闸门**——满 300 自动暂停、文案正确；抽查几个账号确实已拉黑；有无"操作频繁"/上限文案。
- [ ] **Step 4: 断点续跑**——运行中刷新、关闭再开，已完成的不再出现。
- [ ] **Step 5: 单标签页锁**——两个微博标签页只有一个发 `filterUser`（看 Network）；关掉执行中的那个，另一个约 30 秒内接手。
- [ ] **Step 6: 暂停**——手动暂停后不再发请求；断网造成连续失败自动暂停、剩余人数不变。
- [ ] **Step 7:** 把 Step 2/3 的实测写进 `docs/observations.md`（新节 A.6.7：批量拉黑不同账号的频控实测），更新 `CLAUDE.md` 风险条目，commit。
