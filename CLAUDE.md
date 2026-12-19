# weibo-blocker

Chrome Manifest V3 扩展。个人主页浮窗批量屏蔽 TA 的关注（跳过我已关注的人），或主页一键抓取 TA 的关注 + 最近 N 条本人微博中有赞帖子的点赞者（合并去重审核一次、按来源分组入队），微博操作栏一键拉黑帖子点赞者；两个入口都先弹窗展示名单供人工审核确认（已排除白名单），确认后加入按账号持久化的后台拉黑队列，由某个微博标签页以每秒 1 个的速度自动拉完（右下角常驻小条可暂停/继续/清空）。扩展自带页面 `dashboard.html`（拉黑任务看板）按任务（来源）显示进度，入口在插件弹窗与队列小条；看板顶部是粒子黑洞主视觉（`dashstage.js` 画布），任务可在看板上单独补拉（「继续这个任务」，把该任务失败 / 被清空 / 待核对的人放回队列）；主页一键抓取被限流或熔断打断后，可在 TA 主页续抓（只抓没抓完的来源）。纯 vanilla JS，无构建。

## 铁律

- **接口事实只认 `docs/observations.md`，不得凭空假设或抄 spec 猜测值。** 任何改动 `core.js` 的 `API_SPEC` / 新增接口调用，先去这份文件核对端点、参数、分页机制、响应结构，跟真实情况不一致就先重新实测校准，再改代码。
- **模块加载顺序即依赖顺序**，`manifest.json` 第二个 `content_scripts` 条目（`[1]`，`[0]` 是 MAIN 世界的 `config-bridge.js`）的 `js` 数组顺序必须是：`core.js, uid.js, whitelist.js, blockedcache.js, blocker.js, likers.js, queuerunner.js, ui.js, content.js`。新增模块要插在正确位置，浏览器环境下全部模块挂在全局 `window.WB` 上。`queue.js`、`tasklog.js` 与 `sweeplog.js` 不在内容脚本里——它们只由 `background.js` 经 `importScripts('core.js', 'queue.js', 'tasklog.js', 'sweeplog.js')` 在 service worker 加载。看板脚本也不在内容脚本里：`dashboard.html` 自己依次加载 `core.js, dashview.js, dashstage.js, dashboard.js`（`dashview.js` 依赖 `core.js` 的 `normalizeUid`；`dashboard.js` 用前面三个挂在 `window.WB` 上的函数）。
- **每个模块统一用双导出 shim**：Node 环境 `module.exports`，浏览器环境 `Object.assign(window.WB, api)`。新建文件照抄现有模块（如 `whitelist.js`）的写法。（`config-bridge.js` 是唯一例外——它是跑在页面主世界的独立注入脚本，不挂在 `window.WB` 上、不被任何模块 `require`，因此不需要这个 shim，不要误当成遗漏去补。）`core.js`、`queue.js`、`tasklog.js` 与 `sweeplog.js` 的 shim 额外兼容 `self`（service worker 里没有 `window`，挂到 `self.WB`），改这四个文件的 shim 时不要删掉这一支。
- **目标用户只能经 `uid.js` 的 `parseProfilePath` + `resolveTargetUser`（`/ajax/profile/info?uid|screen_name|custom=`）确定**——`/n/昵称`、个性域名主页的 URL/DOM 里没有 uid（A.6.1）。不要加回 `[data-uid]`、内联脚本 `"oid"` 之类猜测兜底：取错 uid = 拉黑错人的关注。
- **点赞者双通道（A.6.6）**：`likers.fetchPostLikers` 先走 m.weibo.cn（`API_SPEC.postLikersM`，经 `background.js` 代理，`core.mGet`），撞 418 / 出错再回落 weibo.com 并取并集。`background.js` 只代理白名单只读路径（`isAllowedPath`），**不要把它改成通用代理**；新增 m 站路径先在 A.6.6 实测记录。`paginate` 的每页条数/墙页数取 `spec.pageSize`/`spec.wallPages`，缺省 20/10。
- **mymblog 列表混有 TA 赞过的别人的帖子（A.6.8），挑帖必须按 `user.id === 目标 uid` 过滤，不要改成按 mblogid 或去掉过滤。**（`likers.js` 的 `pickPosts` / `scanRecentPosts`，主页一键抓取用。）
- **`paginate()` 遇空页不能当到底**：非本人列表第 11 页起被墙，但 `ceil(total/20)` 那一页会漏出数据（A.6.2）；`count` 被服务端压到 20。改分页逻辑前先读 A.6.2。
- **白名单逻辑只有 `whitelist.js` 的 `buildMyWhitelist` 一份**，供关注拉黑和点赞拉黑共用，不要另写一套。缓存是**增量校验**而非定时过期（2026-12-19）：全量后长期保留，10 分钟内零请求复用；之后每次只拉"我的关注"第 1 页，`total_number` 与全量那次一致且第 1 页的人全在缓存里才复用，否则全量；7 天强制全量。比对的是缓存记录里的 `total`（全量时的 `total_number`），**不要改成比缓存人数**——两者常不相等（A.6.2），改了会每次都判不一致、退回全量。`endReason==='max'` 的截断结果不写 `total`。扩展重载后旧页面的 storage 失效必须报"请刷新页面"，不能吞成"没缓存"（那正是"每次都重抓白名单"的成因之一）。
- **队列状态只归后台 `queue.js` 服务（`createQueueService`，在 `background.js` 里实例化）所有，内容脚本不得直接读写 `wb_queue_*` 存储**——一律经 `queuerunner.js` 的 `queueCall(op, …)` 发 `{type:'wb-queue'}` 消息。后台单线程串行处理消息，这是"入队/暂停/上报/执行权"无竞态的唯一保证；内容脚本直接写存储会绕过执行权租约与吊销，造成两个标签页同时拉黑或把暂停改回运行。暂停的解除只有两条路：用户点「继续」，或**到点的自动重试**（2026-12-19 用户同意：`ratelimited` / `fails` / `whitelist` 三种整体性暂停隔 10 分钟 → 30 分钟 → 1 小时自动恢复，连续 3 次之间没人拉黑成功就不再自动恢复；实现在 `queue.js` 的 `makePause` / `autoResumeDue`，只在 `claim` 时触发）。用户点的暂停（`user`）和首次试跑闸门（`trial`）永不自动恢复；入队、清空、重开浏览器、换标签页接手都不得解除暂停。**不要缩短重试间隔或加大次数**——间隔短等于在风控期间反复去碰。队列状态有一个可选字段 `batch: { total }`（本批总数：`enqueue` / `requeueFailed` 加人之前队列为空则重置为本次加入数，否则累加；`clearQueue` 删掉它；`reviveState` 遇缺失或非法值时，非空队列补成剩余人数；`emptyState()` 不带它），只有微博页小条的进度环（`ui.js` 的 `queueBarView`）读它。**不要改用 `counts` 算本批进度**——`counts` 是累计值，只有清空才归零。
- **任务记录（`tasklog.js`）是队列的旁路，只由后台经队列服务的 `onCommit` 回调写**（`wb_tasks_${myUid}` 索引 + `wb_task_${myUid}_${taskId}` 人员）；记录写失败只告警，绝不影响队列回复与队列状态。**看板（`dashboard.js`）只读存储**，暂停/继续/失败重新入队/移除任务记录/补拉一个任务/忽略未完成抓取一律发 `{type:'wb-dash'}` 消息给后台（后台只接受本扩展 `dashboard.html` 发来的，且永远不能 `claim`/`next`/`report`/`sleep`/`clear`，也不能发入队名单；补拉只能发 `resumeTask{taskId}`，名单由后台从任务记录里取——`tasklog.resumeCandidates`：失败、已清空、记为待拉但已不在队列里的人；消息里夹带的名单一律不读，回复只带 `{ added, dupes, status }`）；看板不得写任何 `wb_*` 键。看板的数字只由 `dashview.js` 的纯函数算（进度口径以 `docs/superpowers/specs/2026-12-19-dashboard-v2-and-resume-design.md` §5.1 为准：可拉含已清空），`dashstage.js`（主视觉画布）只画不算——只画 `dashboard.js` 递给它的模型，不读存储、不算业务数字；DOM 层只渲染、用 `textContent` 不拼 HTML（昵称是外部数据）。顶栏的暂停 / 继续 / 停止自动重试 / 失败的重新入队是常驻节点（`dashboard.js` 的 `topButtons` / `topAct`），不要改回每次渲染重建——运行中约每秒重绘一次，按下与松开之间赶上一次重建，这次点击就丢了。看板页面改动后用 `test/preview/dashboard-preview.html`（桩 `chrome.*` + 示意数据，`file://` 直接打开；`#live` 每秒走一格，其余场景见文件头注释）目检。
- **进度百分比只有「什么都不剩」时才是 100**：`dashview.js` 的 `_pct`（任务行 `percent`、`todayPercent`）与 `ui.js` 的 `queueBarView`（小条进度环）同一口径——一个都没拉是 0，没有剩下的人才是 100，其余钳到 1–99。不要换回裸 `Math.round`（199/200 会读成「已拉完」，还有人没拉时界面不得读成拉完）。
- **主视觉（`dashstage.js`）的亮粒子只对应真实的新结果**：实粒子只由 `newEvents` 从流水里挑出的、比已见过的最大 `at` 更新的 done/already/failed 触发，第一次 `update` 不回放历史；淡的装饰粒子只在队列 running 时从进行中任务的节点发，不对应具体的人。由此三条：`recentEvents` 一律传 `now`（`dashboard.js` 里舞台 20 条、流水 8 条两处都传，排除未来时间——一条未来时间的记录会让之后所有真实结果都不发粒子）；换账号时调 `stage.reset()`（`dashboard.js` 的 `resetInPlace`）；**任何时候都不得给舞台喂占位的空模型**（读取中 / 空状态 / 出错时只隐藏主视觉、不调 `update`，否则之后的历史会被当成新结果整批回放）。
- **续抓记录 `wb_sweeps_${myUid}` 只由后台 `sweeplog.js`（`createSweepLog`，在 `background.js` 里实例化）写**：内容脚本不读写这个键，一律经 `ui.js` 的 `sweepCall` 发 `{type:'wb-sweep', op:'get'|'begin'|'mark'}`（后台只接受本扩展、来自微博页面的，只放行这三种 op、只转所需字段，任何失败都回 `{error}`——总会回复）；看板只读这个键，「忽略」发 `wb-dash` 的 `dismissSweep`。`ui.js` 的 `sweepCallSafe` 有 3 秒超时，消息失败 / 超时只告警，一键抓取照常跑完（只是这次不留记录），不要改成阻塞或抛错。**续抓只认 `resolveTargetUser` 解析出的 uid**（`effectiveResume`：与记录的 `targetUid` 不一致就走原流程），路径匹配（`findSweepRecord`）只决定按钮文字。点「续抓」时重读记录（`resolveSweepStart`），用记录里的 `mid` 之前先经 `resumePlan` 复查来源形状（pending，且是 `kind`/`key` 都为 `follows` 的关注，或 `kind` 为 `likers`、`mid` 为纯数字字符串、`key === 'likers:' + mid` 的帖子）——后台只在 `begin` 时清洗，存储里读回的记录不再校验，这是决定「拉黑谁的点赞者」之前的最后一道检查。记录按 `createdAt`（扫描时刻）满 7 天过期（`sweeplog.js` 与 `dashview.js` 各有一份 7 天常量，两处一起改）。
- **UID 比较前必须过 `normalizeUid()`**，禁止 number/string 混比；`myUid` 取不到时上层必须中止，不能在无白名单保护下继续拉黑。
- **不做拉黑粉丝、不做拉黑评论点赞者**——两者均实测确认接口层面不可行（粉丝列表对非本人 404；评论点赞接口 404 且前端无引用），已从范围移除，不要重新加回。
- **`uid.js` 的 `extractMyUid()` 里那段读 `document.documentElement` 的 `data-wb-my-uid` 兜底不能删**——content script 默认跑在隔离世界，读不到页面主世界的 `window.$CONFIG`（2026-07-20 真机实测确认，详见 `docs/observations.md` A.1）。这个属性是 `config-bridge.js`（`manifest.json` 里 `world:"MAIN"` 的独立注入条目）转写过来的，两者要么一起改，要么都别动。
- **`core.js` 的 `weiboGet()` 里 `json.ok === 0` 时抛错这段不能删**——微博部分接口（如目标账号设置"仅粉丝可见关注列表"时的 `friendships/friends`）会用 `HTTP 200 + {ok:0, msg:"..."}` 表达接口级错误，不是 `HTTP 4xx/5xx`。删掉这个检测会导致这类错误被 `paginate()` 静默当成"空列表"，UI 显示"完成：成功0"这种假成功（2026-07-20 真机实测确认，详见 `docs/observations.md` A.2 "H5"）。

## 已知接受的风险（不要"顺手修"，除非拿到新证据）

- **`blocker.js` 的 `ratelimited` 文本正则仍是启发式**——2026-12-18 已对用户指定的测试账号采样 `filterUser`（`docs/observations.md` A.6.5）：成功/已拉黑都是 `ok:1`，已拉黑另带 `is_new:false`，据此判 `already`。但对大量**不同**新账号拉黑时是否有"操作频繁"类文案、日上限，仍未采样；队列的"连续 3 个不同的人失败、或最近 10 个有结论的人里 5 个失败才自动暂停"（后者是失败率闸门，防微博部分拒绝时无限跑，**不要删**；另有按请求算的一道：最近 20 次拉黑请求里 10 次失败）（`queue.js` 的 `FAIL_ABORT`；同一人最多试 3 次，不行就进失败列表、队列继续，不暂停——2026-12-19 用户要求不要每次失败都手动点继续）、throttle 的 418 冷却、首次试跑满 300 人自动暂停是兜底。
- **提速参数（`SPEED_PRESETS`、`FETCH_PACING`、`COOLDOWN`）只基于 A.6.4/A.6.5 的有限实测**：GET 约 300 次/5 分钟触发 418、冷却 2–3 分钟；POST 对同一已拉黑账号 4 并发 ≈11 次/秒无 418。批量拉黑不同账号的真实上限未知，出问题先看 418 冷却提示是否频繁出现，再调低默认档位，不要盲目调高。
- **后台拉黑队列（`queue.js` / `queuerunner.js` / 队列小条，2026-12-18）未过真机**——节拍由后台 service worker 计时（内容脚本发 `sleep` 消息）以绕开隐藏标签页的定时器密集节流，这是**未验证假设**（见 `docs/superpowers/specs/2026-12-18-background-block-queue-design.md` §8）：真机若出现后台标签页约每分钟才拉 1 个，按 §8 退路改为后台 `tabs.sendMessage` 推动每一轮（仍不由后台发拉黑请求）。真机验收清单见 `docs/superpowers/plans/2026-12-18-background-block-queue.md` Task 6。
- **队列执行器的白名单是"有条件最新"（2026-12-19）**：执行器用 `buildMyWhitelist({strict:true})`，不再每次开跑强制全量（用户关注 3180 人，全量约 159 次 GET，开跑即 418）。漏网窗口：校验后 10 分钟内新关注的人；总数不变（关注一个+取关一个，或被关注者被封）且新关注不在第 1 页时最长 24 小时。关注列表是否按关注时间倒序未实测——要缩窗口先实测排序并记入 observations。**不要改回 forceRefresh，也不要去掉 strict**（去掉会在校验 418 时沿用最长 24h 的旧缓存继续拉黑）。
- **账号不存在 / 已注销的人直接跳过（2026-12-19 用户要求）**：某人拉黑失败后，执行器用 `blocker.checkGone`（`profile/info`，A.6.9）查 1 次；返回 `abnormal:true` 且文案含已实测的「用户不存在」才算，记为 `gone`（不重试、不进失败列表、不算连续失败 / 失败率）。「注销冷静期」「封禁」类文案未采样，不跳过，按普通失败处理。**判据只能收紧不能放宽**。另有保险：最近 10 个有结论的人里 8 个是 gone 就暂停（原因 `gone`，不自动重试），用户点继续确认后本批不再拦——防登录失效 / 风控时资料接口对谁都说不存在、队列静默把人跳光（gone 的人不在失败列表里，找不回）。
- **队列执行身份未校验（2026-12-19 整分支审查，未修；自动重试上线后风险变大）**：暂停后队列会在 10–60 分钟后自己恢复，恢复入口是任意主站标签页的 claim——"待自动重试"等于"仍在运行"，期间同样不能换号。执行器开跑时从本页 `$CONFIG` 取一次 `myUid` 决定用哪个队列，但拉黑请求用的是浏览器当前 cookie 会话。在别的标签页换号登录后，未刷新的旧标签页会以新账号身份拉黑旧账号的队列。修法需要先实测一个"返回当前 cookie 会话 uid"的只读接口并记入 `docs/observations.md`，再在 claim 后、每次白名单刷新时校验，不一致即停。在那之前：队列运行期间不要在同一个 Chrome 里换号。
- **拉黑任务看板（`dashboard.*`、`tasklog.js`、`dashview.js`，2026-12-19）未过真机**——只有单测与预览页目检。真机验收清单见 `docs/superpowers/specs/2026-12-19-task-dashboard-design.md` §7，可与队列 Task 6 一起做。
- **看板改版（粒子黑洞主视觉、原地更新）、队列小条换装（进度环）、单个任务补拉、一键抓取续抓（2026-12-19，`dashstage.js`、`sweeplog.js` 等）均未过真机**——只有单测与预览页目检。主视觉在看板前台时持续逐帧绘制，耗电 / CPU 占用未实测。真机清单见 `docs/superpowers/specs/2026-12-19-dashboard-v2-and-resume-design.md` §6。
- **整个 UI/DOM 层从未做过真机验证**——所有涉及真实登录会话的验收步骤全程跳过。改动 DOM 选择器（`extractPostPermalink`、`mountLikerButtons` 等）前，先确认能拿到真实浏览器环境测试，别裸改。
- **`showBlockReviewModal` 拉黑审核弹窗（2026-07-20 新增）同样未经真机验证**——弹窗渲染、"移除"交互、"加入队列"/"取消"按钮的完整点击路径全靠 `docs/superpowers/plans/2026-07-20-block-review-confirmation.md` 里 Task 4/5/6 的手动验收清单跑通，别假设它能正常工作。点赞者显示名 `resp.data[].user.screen_name` 已于 2026-12-18 实测确认（A.6.3），`API_SPEC.postLikers.label` 读它。

## 常用命令

- `npm test`（= `node --test`）——跑全部单测，改动前后都要跑。

## 深入文档

- `docs/observations.md` —— 微博接口实测记录（事实唯一来源，写代码前先看这个）。
- `docs/adversarial-review.md` —— §8 四轴对抗性审查发现表（接口漂移/误伤/跑飞/静默失败），含已知未修复风险的完整说明。
- `docs/superpowers/plans/2026-07-18-weibo-blocker-overhaul.md` —— 13 任务大改造的原始实现计划（历史记录，不是活文档，不必跟着后续改动同步更新）。
- `docs/superpowers/plans/2026-07-20-block-review-confirmation.md` —— 拉黑前人工审核确认功能的实现计划，含 Task 4/5/6 的真机手动验收清单（历史记录，同上，不必同步更新）。
- `docs/superpowers/specs/2026-12-19-task-dashboard-design.md` —— 拉黑任务看板设计（§10 / §10.1 构建者核查与对抗审查后的决定优先于前文）（进度口径已被 v2 spec §5.1 取代）。
- `docs/superpowers/plans/2026-12-19-task-dashboard.md` —— 看板的实现计划（tasklog / 后台接线 / dashview / 页面与入口），Task 5 为真机验收。
- `docs/superpowers/specs/2026-12-19-dashboard-v2-and-resume-design.md` —— 看板改版（粒子黑洞主视觉）、队列小条进度环、单个任务补拉、一键抓取续抓的设计（§5.1 为现行进度口径；§9 实施期间的裁定优先于前文）。
- `docs/superpowers/plans/2026-12-19-dashboard-v2-and-resume.md` —— 上面这次改版的实现计划，Task 12 为真机验收。
