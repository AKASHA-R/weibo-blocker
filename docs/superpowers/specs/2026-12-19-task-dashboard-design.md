# 拉黑任务看板 设计

日期：2026-12-19　状态：用户已认可内容（2026-12-19 对话复述后「不错，开始做吧」）；待构建者核查
基线：分支 `feat/dashboard`，切自 `feat/background-block-queue` 的 `4b27807`（后台队列 Task 1–5 已提交，322 测试全绿）。

## 1. 意图

用户的原话：想看「这个待拉黑队列还剩多少人」，「比如这个人有 1000 个关注我要拉黑，今天可能只拉黑了 500 个，那我接下来还是要继续这个任务，所以需要有个进度来追踪这个任务的完成情况」。

后台队列（`docs/superpowers/specs/2026-12-18-background-block-queue-design.md`）已经解决「不用守着、断点续跑、跨天继续」。缺的是**按任务看进度**：队列只知道「还剩谁」，拉完一个就把他移出，事后查不到「某个任务里谁拉了、谁没拉、还差多少」。

**任务** = 一个来源：「某人的关注」或「某条微博的点赞者」。同一来源再抓一次入队，归到同一个任务里。

## 2. 已核实的前提（决定了进度分母）

- 每个来源只能抓到约 200 人（A.6.2 / A.6.3）。
- **「拉黑后重新抓，后面的人会顶上来」不成立**（2026-12-19 只读实测，记入 `docs/observations.md` A.6.7）：已拉黑的人仍留在对方关注列表里，重抓得到的是同一批人。这推翻了队列设计里的「方案 ③」前提。
- 所以任务进度的分母 = **实际抓到、入队的人数**；对方的关注总数 / 点赞总数只作为一行说明（「TA 共 2,840 个关注，平台只开放 192 个，其余无法获取」），不当成待办挂着。全部处理完的任务状态写「可见部分已拉完」，不写「完成」。

## 3. 目标 / 非目标 / 反目标

**目标**
- 一个插件自带的页面（`dashboard.html`），左边任务列表、右边任务详情（用户在三版里选的 B）。
- 顶栏：运行状态（运行中 / 已暂停 + 原因 / 空闲），队列剩余人数，**今天**已拉黑人数（本地零点起），预计剩余时间（剩余人数 × 1 秒）。
- 任务列表：每个任务一行，名字、类型、状态（进行中 / 排队中 / 可见部分已拉完 / 已暂停）、进度条（已拉 / 可拉）。
- 任务详情：四个数字（已拉黑、待拉、跳过、失败）；「平台只开放 X / 总数」提示条；完整人员名单，可按状态筛选（全部 / 待拉 / 已拉 / 跳过 / 失败 / 已清空）。
- 看板上的操作：暂停 / 继续整个队列；失败的人重新入队；移除已处理完的任务的记录。
- 页面开着时数据自动刷新，不用手动刷新。
- 入口：插件图标的弹窗里加「打开看板」按钮；微博页面右下角队列小条上加「看板」链接。

**非目标**
- 不起本地服务器（用户 2026-12-19 选了插件自带页面）。
- 不在看板上「清空整个队列」（破坏性大，留在微博页面小条上）。
- 不突破每个来源约 200 人的墙，不做「拉完再抓」循环（§2 已实测不成立）。
- 不做暗色模式。

**反目标（出现即算失败）**
- 看板的任何操作绕过队列已有的保护：暂停只能由「继续」解除、白名单、试跑闸门、执行权锁。看板只能经后台队列服务的同一套操作改队列，**不得直接写 `wb_queue_*`**。
- 进度数字与队列真实状态对不上（例如队列里还剩 68 人，任务卡显示已拉完）。
- 记录写失败时让队列本身停下或出错——任务记录是旁路，失败只告警，不影响拉黑。
- 把抓不到的人算成「待拉」，制造永远完成不了的进度。

## 4. 约束

- Chrome MV3、vanilla JS、无构建、`node --test`。新文件照抄现有双导出 shim；需要在 service worker 里加载的模块，根对象兼容 `self`（同 `queue.js`）。
- **队列状态只归后台 `queue.js` 服务所有**（队列分支写进 CLAUDE.md 的铁律）。看板页面可以**读** `chrome.storage.local`，但所有写操作都发消息给后台。
- 现有后台 `handleQueueMessage` 要求消息来自某个标签页（`sender.tab.id`，执行权按标签页归属）。看板页面是扩展页面，不能冒充执行者：**看板走独立的消息类型**，只允许 `get` / `pause` / `resume` / `requeueFailed` / 任务记录相关的读与移除，校验 `sender.id === chrome.runtime.id` 且 `sender.url` 是本扩展的 `dashboard.html`。
- 浅色，强制 `color-scheme: only light`（CSS 与 `<meta>` 各一处），不跟随系统暗色。界面文案、注释、commit message 用中文。
- `manifest.json` 不新增权限（打开扩展页面用 `chrome.tabs.create` / `runtime.getURL` 不需要 `tabs` 权限；内容脚本请后台代开）。

## 5. 方案

| | 做法 | 取舍 |
|---|---|---|
| ① 本地服务器 | 插件后台把快照推到 `127.0.0.1` 上的 Node 服务，看板从服务读 | 长期历史；要加本机访问权限、服务器得一直开着 —— **用户否决** |
| **② 插件自带页面（选定）** | `dashboard.html` 直接读 `chrome.storage`，写操作发消息给后台 | 不用起服务器、能直接暂停/继续；历史存在扩展存储里 |
| 版式 A / C | 卡片网格 / 单张大表 | 用户选了 B（左列表 + 右详情） |

## 6. 设计

### 6.1 任务记录（新数据，旁路于队列）

新模块（建议 `tasklog.js`，纯状态迁移 + 小的服务包装，Node 可测），存储键 `wb_tasks_${myUid}`，按账号隔离。

- **任务**：`{ id, kind: 'follows'|'likers', targetUid, targetName, postId?, title, totalCount, fetchedCount, excludedWhitelist, excludedBlocked, createdAt, updatedAt }`
  - `id`：关注类 `follows:${targetUid}`；点赞类 `likers:${mblogid}`。同一来源再次入队合并到同一个任务（`fetchedCount` / 排除数取最新一次，人员按 uid 合并）。
  - `totalCount`：关注类取目标的关注数（`paginate` 返回的 `total`），点赞类取点赞总数；拿不到就为空，提示条不显示总数。
- **人员**：每个任务下 `{ uid, label, status, at }`，`status ∈ queued | done | already | skipped | failed | dup | cleared`。
  - `dup`：入队时这个人已经在队列里（来自别的任务），由先入队的那个任务负责。
  - `already` 计入「已拉黑」（重复拉黑是幂等的，A.6.5）。
  - `skipped` = 执行时发现是我关注的人（白名单），队列已跳过。
  - `cleared` = 用户在微博小条上点了「清空」，这些人被移出队列、没拉。
- 记录是**旁路**：后台在队列服务处理完 `enqueue` / `report` / `clear` / `requeueFailed` 之后，再更新任务记录；记录写失败只 `console.warn`，不改变队列服务的回复。
- 「今天已拉黑」= 所有任务里 `status ∈ {done, already}` 且 `at ≥ 本地零点` 的人数。
- 容量：2000 人 × 约 100 字节 ≈ 200 KB，远低于 `chrome.storage.local` 的 10 MB 配额，不申请 `unlimitedStorage`。记录一直保留，直到用户在看板上移除该任务。

### 6.2 入队时带上任务信息

`ui.js` 的 `enqueueReviewed` 在 `enqueue` 消息里多带一个 `task` 字段（kind、targetUid、targetName、postId、totalCount、fetchedCount、excludedWhitelist、excludedBlocked、title）。两个入口在调用处已经算出这些数（`fetched.total`、`inWl`、`inBlocked`、`ids.length`）。队列服务本身忽略 `task` 字段，行为不变；没带 `task` 的旧消息按 `source` 字符串建一个任务（`id = source:${source}`），保证不丢记录。

### 6.3 后台

- `background.js` 在 `wb-queue` 消息由队列服务处理成功后，把相关事件交给任务记录：
  - `enqueue`：`entries` 里每个人记为 `queued`；处理前就已经在 `state.items` 里的人记为 `dup`。
  - `report {uid, result}`：在 `status === 'queued'` 的那个任务里，把这个人改成对应状态（`ok→done`、`already→already`、`skipped→skipped`、`fail→failed`）；`transient` 不改。
  - `clear`：所有 `queued` 的人改为 `cleared`。
  - `requeueFailed`：`failed` 的人改回 `queued`。
- 新增看板消息类型（例如 `wb-dash`），只接受来自本扩展 `dashboard.html` 的消息：
  - `accounts` → 存储里有队列或任务记录的 `myUid` 列表，以及最近一次活跃的账号（后台在处理任何 `wb-queue` 消息时记下 `wb_last_uid`）。
  - `pause` / `resume` / `requeueFailed` → 转给队列服务的同名操作。队列服务按标签页 id 管执行权，看板没有标签页 id，用一个不会与真实标签页冲突的哨兵值（例如 `-1`），且**看板消息永远不能 `claim` / `next` / `report` / `sleep`**。
  - `removeTask {taskId}` → 只允许移除没有 `queued` 人员的任务。
- 「打开看板」：弹窗里直接 `chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') })`；内容脚本发 `wb-open-dashboard` 消息请后台代开。

### 6.4 看板页面

- 文件：`dashboard.html` + `dashboard.js` + `dashboard.css`（无构建、无外部字体/CDN，系统字体 `-apple-system, "PingFang SC", "Microsoft YaHei"`，数字 `font-variant-numeric: tabular-nums`）。
- 数据：直接 `chrome.storage.local.get` 读 `wb_queue_${myUid}` 与 `wb_tasks_${myUid}`；`chrome.storage.onChanged` 监听这两个键实时重绘；另每 30 秒刷新一次「预计剩余时间」与「今天」。
- 多账号：默认显示最近活跃的账号；存储里有多个账号时顶栏显示切换。
- 视图逻辑拆成纯函数（Node 可测）：由 `(queueState, tasks, now)` 算出顶栏数字、任务列表行（状态、进度）、详情四个数字、按状态筛选后的人员行。DOM 渲染只消费这些结果。
- 视觉照用户选定的 B 版示意图（`.superpowers/brainstorm/89623-1797658179/content/layout.html` 里的 B）：浅灰底 `#F5F6F8`、白卡片、蓝色主色 `#1E5EC8`、状态药丸（绿 = 进行中、灰 = 排队中、蓝 = 已拉完、琥珀 = 暂停/提示、红 = 失败）、琥珀色「平台只开放」提示条。状态不能只靠颜色区分，药丸上要有文字。
- 任务排序：进行中 → 排队中 → 已暂停 → 可见部分已拉完；同组内按最近更新时间倒序。
- 空状态：没有任何任务时，说明「在微博个人主页或微博操作栏把名单加入队列后，这里会出现任务」。
- 暂停按钮的状态以队列 `status` 为准；点完等 `storage.onChanged` 回来再变，不做乐观更新。
- 人员名单超过 200 行时分页或虚拟滚动（构建者决定）；昵称为空时显示 UID。

## 7. 验收

单测：
1. 任务记录纯函数：入队建任务 / 合并同来源 / `dup` 判定 / `report` 各结果映射 / `transient` 不改 / `clear` / `requeueFailed` / 移除任务的限制 / 「今天」按本地零点计数 / 不修改入参。
2. 后台：看板消息只接受本扩展 `dashboard.html`；看板发 `claim`/`next`/`report`/`sleep`/`clear` 被拒；记录写失败不改变队列回复。
3. 看板视图纯函数：顶栏数字、任务状态与进度、筛选结果。
4. 原有 322 个测试保持全绿。

真机（用户执行，可与队列分支的 Task 6 真机验收合并进行）：
- 入队一个来源后打开看板，任务出现，数字与微博页面小条一致；拉黑进行中看板自动刷新。
- 在看板点暂停，微博页面小条同步变为暂停、执行停止；点继续后恢复。
- 同一个人从两个来源入队，第二个任务里显示为「已在其他任务」，不重复计数。

## 8. 留给构建者

- 模块拆分与文件名、消息字段的具体命名、看板消息哨兵 tabId 的取值与注释。
- 人员列表的分页方式、筛选标签的交互细节、账号切换控件的样式。
- 微博页面小条上「看板」链接的位置（不要挡住现有按钮）。

## 9. 已知风险

- 后台队列本身尚未过真机（队列 spec §6/§8）；看板的数据正确性依赖队列的消息流。看板只展示，不改变队列语义。
- 任务记录与队列状态是两份数据：若后台在两次写之间被终止，任务记录可能落后一步（某人已拉但仍显示 `queued`）。下一次 `report` 或重新入队不会修正这一人；兜底：顶栏「队列剩余」只以队列状态为准；任务内的「待拉」只数「记录为 `queued` 且 uid 仍在队列 `items` 里」的人。记录为 `queued` 却已不在队列里的人单独显示为「待核对」，不计入待拉，也不计入已拉。
