# 附录 A：实测观测记录

> **脱敏说明**：本文件里的账号 UID、昵称、帖子 ID 和部分统计数字已替换成占位值，不对应真实账号；不要拿它们发请求，也不要当成可用的测试对象。

> 事实唯一来源。字段留空 = 未验证。代码（`core.js` 的 `API_SPEC`）只能引用本文件，不得照抄 spec 的假设值。
> 校准方式：Claude-in-Chrome 无法连通 weibo.com（网络层面直接返回 chrome-error 错误页，example.com 正常，判定为环境级阻塞），改为用户在自己已登录的 weibo.com 会话的 DevTools Console 里执行探测脚本，逐条把输出粘贴回来，本文件据此整理。

## A.0 环境

- 观测日期：2026-07-19
- 微博域名：weibo.com（桌面版，Vue/Vite 重写版前端，主 bundle `https://h5.sinaimg.cn/m/weibo-pro-next/assets/index-B5WoL3JW.js`）
- 登录账号 UID：8100000001
- 浏览器版本：用户本地 Chrome（版本号未取，不影响结论）
- 插件版本：N/A（本次校准直接在浏览器 Console 里对生产环境发请求，未经插件代码）

## A.1 登录身份（我的 UID）

- 来源：`window.$CONFIG.uid`
- 具体字段或 DOM 路径：`$CONFIG.uid`；DOM 兜底为右上角"我的主页"链接 `a[href*="/u/"]`，正则 `/\/u\/(\d{7,12})/`
- 示例值：`8100000001`（`$CONFIG.uid` 与右上角链接 `href="/u/8100000001"` 两个独立来源交叉验证一致）
- 置信度：高
- 兜底方案：`$CONFIG.uid` 缺失时用右上角"我的主页"链接的 `href` 正则提取

**2026-07-20 真机实测发现（执行环境坑，不是数据本身错）**：以上 `$CONFIG.uid` 是在页面主世界（DevTools Console 默认执行环境）里验证的。真正作为 content script 注入运行时（`content_scripts[0]`，默认隔离世界/isolated world），`typeof window.$CONFIG === 'undefined'`——content script 与页面主世界是两个独立的 JS 环境，不共享全局变量，只共享 DOM。同一账号同一页面对比实测：主世界 `typeof window.$CONFIG` 为 `object`、`window.$CONFIG.uid` 为 `'8100000001'`；隔离世界（content script 里跑 `WB.extractMyUid()`）读到 `undefined`。

修复方式：新增 `config-bridge.js`，在 `manifest.json` 里以独立的 `content_scripts` 条目、`"world": "MAIN"`、`"run_at": "document_start"` 注入页面主世界，读到 `$CONFIG.uid` 后转写到 `document.documentElement` 的 `data-wb-my-uid` 属性上；`uid.js` 的 `extractMyUid()` 在隔离世界里读不到 `window.$CONFIG` 时，改为读这个属性兜底（数据源头仍是同一个 `$CONFIG.uid`，不是猜测性的 DOM 选择器）。**以后任何"简化"改动如果把 `extractMyUid` 改回直接读 `window.$CONFIG` 且去掉这个 DOM 兜底，会在真实安装环境下 100% 复现"无法获取我的 UID"故障——不要在没有真机验证的情况下删掉这条兜底路径。**

**重要发现（推翻历史假设）**：`$CONFIG.oid` 和 `$CONFIG.page_id` 在当前前端下**恒为 `undefined`**——不管是在自己主页还是在别人主页上都是 `undefined`。历史版本"目标 UID 取自 `$CONFIG.oid`"这条路径在当前前端已经失效，但 `extractTargetUid()` 的**第一优先级**（`location.pathname` 正则匹配 `/u/(\d{7,12})/`）仍然可靠命中，未受影响——这也是为什么"目标 UID 逻辑不用改"这个前提依然成立（第一优先级顶住了，没走到失效的 `$CONFIG.oid` 分支）。

## A.2 关注列表接口（following）

- URL：`GET https://weibo.com/ajax/friendships/friends?uid={oid}&count=20&page={page}`
- Method：GET
- 必需 query 参数：`uid`、`count=20`、`page`（从 1 开始）
- **关键实测**：`cursor` query 参数被服务端完全忽略——`cursor=0` 与 `cursor=20` 两次请求返回完全相同的第 1 页数据（同一个用户 `id=3100000010` 排第一），而 `page=1/2/3` 三次请求各自返回不同用户。**真正生效的分页参数是 `page`，不是 `cursor`。**
- 必需请求头：`X-Requested-With: XMLHttpRequest`、`Accept: application/json, text/plain, */*`（无需 `MWeibo-Pwa`）
- 列表数据路径：`resp.users`（响应是**扁平结构**，`resp.data` 恒为 `undefined`，不是嵌套在 `.data` 下）
- UID 字段：`resp.users[].id`（数字），另有 `idstr`（字符串，同值）
- 自报总数字段：`resp.total_number`
- 分页类型：**page**（不是 cursor；`next_cursor`/`previous_cursor` 字段虽然存在于响应里，但作为输入参数不生效）
- 翻页字段：`page`（整数，从 1 开始递增）
- 分页初始值：`page=1`
- 终止条件：某页 `users` 返回空数组，或该页所有 id 都是已见过的重复（防止原地打转）
- 第 1 页结果：20 条，首个用户 `id=3100000010 screen_name=示例用户一`
- 第 2 页结果：JSON 正常返回，20 条，与第 1 页完全不同的用户（用 `page=2` 验证；`cursor=20` 请求则返回与 `cursor=0` 相同的第1页内容，证明 cursor 无效）
- **可实际翻到的最大数量 vs 自报总数**：目标 `uid=8100000005`（`total_number` 自报 **568**），实测翻到 **page=10（累计 199 人**，因 page5 只返回 19 条），**page=11 返回空**。即非本人访问该接口最多翻约 **200 条 / 10 页**，无论 `total_number` 报多大。
- **结论：命中 §3 哪个假设**：**H1（字段/机制没有真正生效）+ H4（平台硬限制）组合**——历史代码用 `cursor` 循环推进分页，但 `cursor` 从一开始就不是这个接口真正认的分页方式（H1）；即便改用真正生效的 `page` 参数，非本人访问依然在约 200 条处被平台硬性截断（H4）。**这才是"只抓到 ~20 个用户"的根本原因**：老代码的分页机制本身就没有生效过，不是"差一点点没翻够"，是"翻页这个动作从来没有真正推进过"。

**2026-07-20 真机实测新发现：目标账号隐私限制（H5）**——目标 `uid=8100000007`，第 1 页请求 `page=1` 直接返回 `HTTP 200` + `{"ok":0,"msg":"博主设置仅针对粉丝展示全部关注","relation_display":1,"error_type":"none"}`，**不是** `{users:[...], total_number:N}` 的正常列表形状，`resp.users`/`resp.total_number` 均为 `undefined`。这与前面 H4 平台墙（翻到约 200 条后页面开始返回空数组）是两种不同的失败模式：H4 是"能拿到部分数据，翻到一定深度后到顶"，H5 是"从第一页就完全拿不到，返回的是一个错误负载而不是列表"。**修复前**：`paginate()` 把 `resp.users` 取不到统一按空数组处理，导致 H5 场景被静默当成"该页返回空"→`endReason=exhausted, ids=[]`，UI 显示"完成：成功0/跳过0/失败0"这种误导性的假成功，实际是"根本没能读到 TA 的关注列表"。**修复后**：`weiboGet()` 检测到 `json.ok === 0` 时直接抛错（用 `json.msg` 作为错误信息），`paginate()`/`buildMyWhitelist()` 均不再吞掉这类接口级错误，UI 会显示真实的错误原因（如"❌ 博主设置仅针对粉丝展示全部关注"）。**以后任何改动如果把这个 `ok===0` 检测从 `weiboGet()` 里删掉，H5 这类场景会重新变成静默假成功——不要在没有新证据的情况下移除。**

**粉丝墙观测（followers，佐证 §2 砍拉黑粉丝）**：
- `GET https://weibo.com/ajax/friendships/followers?uid={oid}&count=20&page=1` → **HTTP 404**，`{"ok":0,"message":"你访问的地址不存在"}`
- 结论：非本人查看目标账号粉丝列表，**连第 1 页都进不去**（比 following 的"翻到约200就墙"更彻底）。强力佐证 §2 砍掉"拉黑粉丝"的决定——这不是代码能修的限制。

## A.3 帖子点赞者接口（post likers）

- 需要的 ID：微博的**数字型 mid**（不是 URL 里的 base62 短码）
- **mblogid（base62 短码）的 DOM 提取路径**：当前前端帖子卡片根节点是 `<article>`（无 `[mid]` 属性，历史假设已失效），卡片内的永久链接 `<a href="https://weibo.com/{uid}/{mblogid}">` 里的 `{mblogid}` 部分（正则 `weibo\.com\/\d{7,12}\/([A-Za-z0-9]{6,})`）
- **base62 短码 → 数字 mid 转换**（必需的额外一步）：调用 `GET /ajax/statuses/mymblog?uid={uid}&page=1&feature=0`，列表路径 `resp.data.list`，在列表里按 `mblogid` 字段精确匹配，取同一条记录的 `id` 字段（数字，`likeShow` 接口要求这个数字型 id，直接传 base62 短码会报错 `parameter (id)'s value invalid...but get (0)`）
- URL：`GET https://weibo.com/ajax/statuses/likeShow?id={numericMid}&attitude_type=0&attitude_enable=1&count=20&page={page}`
- **关键实测（推翻 spec 假设）**：**不是** `attitude=heart`——这个参数无论怎么试都返回 `{"ok":1,"data":[],"total_number":N}`（total 对但 data 恒空，即便用自己发的帖子测试也是空）。真正必需的参数组合是 **`attitude_type=0` + `attitude_enable=1`**（两个参数缺一不可），是从当前前端主 bundle（`index-B5WoL3JW.js`）里反查到的真实调用代码找到的：`d={id:this.weiboData.idstr,attitude_type:0,attitude_enable:1,page:this.page,count:xe}`
- Method：GET
- 必需请求头：同 A.2
- 列表数据路径：`resp.data`（**数组直接挂在 `data` 下**，不是 `data.data` 或 `data.users`）
- UID 字段：`resp.data[].user.id`（每条记录的 UID 嵌套在 `.user` 对象里）
- 自报总数字段：`resp.total_number`
- 分页类型：page
- 分页初始值：`page=1`
- 终止条件：同 A.2
- 第 1 页结果：用自己一条 13 赞的帖子测试（`id=4900000000000001`），返回 `data.length=13, total_number=13`（完全吻合）；用别人一条 422 赞的帖子测试（`id=4900000000000002`），返回 `data.length=20, total_number=422`
- 第 2 页结果：422 赞帖子验证，返回 JSON 且是新的 20 条不同用户，非 HTML 降级
- **可实际翻到的最大数量 vs 自报总数**：422 赞的帖子，翻到 **page=10（累计 200 人**，10 页均整 20 条），**page=11 返回空**——与 following 一模一样的约 200 条 / 10 页平台墙，**证明点赞者列表对非本人同样受此限制**
- **结论：命中 §3/§5 哪个假设**：**H1（spec 猜测的 `attitude=heart` 参数完全错误，真参数靠反查前端 bundle 才拿到）+ H4（平台硬限制，约 200 条 / 10 页，量级与 following 完全一致）**

**显示名字段（screen_name）未实测确认**：A.2 已确认 `following` 列表 `resp.users[].screen_name` 存在且可用（见上文"首个用户 `id=3100000010 screen_name=示例用户一`"）；本节 `postLikers` 的 `resp.data[].user` 是否同样带 `screen_name` **未经真机验证**（当前只确认了 `.user.id`/`.user.idstr`），`core.js` 的 `API_SPEC.postLikers` 因此不定义 `label`。若要给拉黑点赞者的审核名单也加显示名，需按本文件既有方法（DevTools Console 实测 → 用户粘贴结果 → 回填本文件）验证 `screen_name` 字段后再改代码，不能直接抄 `following` 的假设。

## A.4 评论点赞者接口（comment likers）—— 已确认不存在，功能已从范围移除

- 需要的 ID（评论 id/cid）及来源：`GET /ajax/statuses/buildComments?is_reload=1&id={postNumericMid}&is_show_bulletin=2&is_mix=0&max_id=0&count=20&fetch_level=0&locale=zh-CN`，列表路径 `resp.data`，每条评论含 `id`/`idstr`/`like_counts` 等字段
- **尝试过的"评论点赞者"接口，全部失败**：
  - `GET /ajax/comments/attitudes?cid={cid}&count=20&page=1` → **HTTP 404** `{"ok":0,"message":"你访问的地址不存在"}`
  - `GET /ajax/comments/likeShow?id={cid}&attitude_type=0&attitude_enable=1&count=20&page=1` → **HTTP 404**（同上）
  - `GET /ajax/comments/like?cid={cid}&count=20&page=1` → **HTTP 404**（同上）
  - `GET /ajax/statuses/likeShow?id={cid}&attitude_type=0&attitude_enable=1&count=20&page=1&type=comment` → HTTP 200 但 `{"ok":0,"message":"该微博不存在","error_code":20101}`（把 cid 当帖子 mid 去查，报"微博不存在"，证明这条路径没有"评论点赞"的语义，纯粹是把 cid 当成错误类型的 ID 使用）
- **前端 bundle 反查**：在主 bundle 里搜索 `/comments?\/attitude/i` **完全未命中**——当前 weibo.com 桌面版前端代码里**没有任何调用"评论点赞名单"的代码路径**（对比之下，帖子点赞的 `likeShow` 调用在 bundle 里有明确、可读的调用代码）
- **结论**：这是比 H4（平台限深）更严重的情况——**功能在 API 层面完全不存在**，不是限流限深，是端点本身要么被移除要么从未存在于当前产品里。**已确认并将"拉黑评论点赞者"子功能从本次计划范围内移除**（与 §2 砍"拉黑粉丝"同理：技术上不可行，不留半成品）。详见计划文档顶部 2026-07-19 范围变更说明。

## A.5 拉黑接口（block）—— 用户决定跳过真实采样，沿用现有代码假设

- **决定**：A.5 需要对一个真实账号执行拉黑（不可逆操作），用户明确选择**跳过实际拉黑采样**，沿用现有 `content.js` 里 `blockUid()` 的调用方式与判据，理由是 用户 已确认历史版本这个调用"拉黑成功且拉对了人"。
- URL（沿用现有代码）：`POST /ajax/statuses/filterUser`
- Method：POST
- Body 编码：form-urlencoded，`{uid, status:'1', interact:'1', follow:'1'}`
- 已知的认证方式：`X-XSRF-TOKEN` 头（从 `document.cookie` 的 `XSRF-TOKEN` 字段解析），`X-Requested-With: XMLHttpRequest`，`client-version: 3.0.0`
- 成功响应（**沿用历史假设，未经本次重新采样验证**）：`data.ok === 1`
- **已拉黑响应 / 认证失败响应 / 风控响应：未采样**——`blocker.js` 里对这三种情况的判据（`already`/`ratelimited`）目前只能用基于消息文本的启发式正则猜测（如 `/已|already|重复/i`、`/频繁|限制|验证|risk|abnormal/i`），**这些正则未经真实样本验证**。
- **已知风险（记入 Task 13 对抗性自审 §8 静默失败审查）**：若真实的"已拉黑"或"限流"响应文案不匹配这些猜测的正则，会被归类为 `fail` 而不是 `already`/`ratelimited`——这是偏保守的失败模式（不会把失败误判成功），但会导致"成功数"被低估、或风控发生时没有被正确识别为需要退避（继续按正常间隔发下一个请求，而不是提前停止）。**Task 13 审查应重点检查**：`blockWithWhitelist` 在连续多次 `fail` 时是否应该也触发退避（而不是只在明确识别出 `ratelimited` 时才停），作为对"响应判据本身可能不准"的兜底。
