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

## A.6 2026-12-18 真机复测（Claude-in-Chrome 已能直连 weibo.com，用户登录态）

> 本节由 Claude-in-Chrome 在用户已登录的 Chrome 里直接执行只读探测得到（7 月时这条路走不通，12-18 已恢复）。线上主 bundle 已更新为 `index-DjHfz9i3.js`，但下列相关代码段与 7 月的 `index-B5WoL3JW.js` 逐字一致：路由表、官方关注页 `fetchFollow`、`profile/info` 参数、`likeShow` 参数、`statuses/show` 用法。

### A.6.1 目标 UID：`/n/昵称` 与个性域名主页（"纯汉字用户名识别不出来"的根因）

- 前端路由表（bundle 实测）有三种个人主页：`u/:id`、`n/:name`、`/:custom`（另有 `/p/:custom` 重定向到 customProfile）。官方 Profile 组件统一用 `GET /ajax/profile/info?uid=&screen_name=&custom=&scene=profile` 解析用户。
- 测试对象 `https://weibo.com/n/示例博主甲`（用户指定的测试账号）：插件 `extractTargetUid()` 四级查找**全部为 null**——URL 正则只认 `/u/数字`；`$CONFIG.oid`/`page_id` 为 undefined（同 A.1）；内联脚本无 `"oid"`；`[data-uid]` 元素 0 个。结果：面板根本不挂载（`#wb-blocker-panel` 不存在，`data-wb-bridge-ran` 存在 = 插件已安装在跑）。
- 根因与"是不是汉字"无关：任何经 @提及/昵称链接进入的 `/n/xxx` 主页、个性域名主页都会失败；纯汉字昵称只是用户最常遇到的那一类。
- 解析接口实测：`GET /ajax/profile/info?screen_name=示例博主甲` → `HTTP 200 {ok:1, data:{user:{id:8100000002(number), idstr, screen_name, friends_count:137, following:false, ...}}}`。异常账号时前端读 `resp.user`（`resp.abnormal` 为真），正常读 `resp.data.user`。

### A.6.2 关注列表：平台墙之外还有"最后一页漏出"（"200 个关注只抓到一部分"的根因）

`GET /ajax/friendships/friends?uid=X&count=20&page=N`，逐页走到 15~40 页、遇空页不停，记录 `页:条数/新增`：

| 账号 | friends_count | total_number | 插件现行逻辑能拿到 | 完整扫描能拿到 | 有数据的页 |
|---|---|---|---|---|---|
| 示例博主甲 | 137 | 137 | 127 | 127 | 1–7（每页 14–20 条，非整 20） |
| 示例博主庚 | 175 | 163 | 159 | 159 | 1–9 |
| 示例博主丁 | 256 | 256 | **172** | **188** | 1–10，**13** |
| 示例博主辛 | 228 | 225 | **198** | **203** | 1–10，**12** |
| 示例博主戊 | 212 | 199 | 196 | 196 | 1–10 |
| 534 号（8100000008） | 534 | 485 | **199** | **202** | 1–10，**25** |

结论：
1. **第 11 页到倒数第二页恒为空，但最后一页 `ceil(total_number/20)` 会漏出数据**（13=⌈256/20⌉，12=⌈225/20⌉，25=⌈485/20⌉，三例全中；示例博主丁两次复测结果一致）。插件 `paginate()` 遇到第一个空页就判 `exhausted` 停止，所以系统性漏掉这一页。走到第 40 页也不会再多出任何人。
2. **每页条数常常不足 20**（示例博主甲 137 人只拿到 127）——服务端按页过滤掉了部分账号，官方前端对 total>200 的提示文案是「因平台策略限制、触发博主自保护策略，部分账号暂不展示」。这部分任何客户端都拿不到，官方页面也看不到。
3. **`count` 被服务端强制压到 20**：`count=50/100/200` 每页仍只返回 20 条、总数不变。不能靠加大每页条数来减少请求。
4. `next_cursor` 在前 10 页为 `20,40,…,200`，第 10 页之后为 0；官方前端以 `next_cursor===0` 判结束（故官方页面同样看不到最后一页漏出的人）。
5. 移动端 `m.weibo.cn/api/container/getIndex?containerid=231051_-_followers_-_{uid}&page=N`（已登录）同样在第 10 页后返回 `{ok:0,msg:"这里还没有内容"}`，且**没有**最后一页漏出——绕墙此路不通。

### A.6.3 点赞者

- 391 赞、315 赞两条帖子：第 1–10 页各 20 条，第 11–30 页全空，**硬墙 200，没有最后一页漏出**。
- **`resp.data[].user.screen_name` 存在**（user 字段：`id,idstr,class,screen_name,name,province,city,location,description,url,profile_image_url,…`）——A.3 附注里"未经实测"的显示名问题已确认，可以给点赞拉黑审核名单加 label。
- **`GET /ajax/statuses/show?id={mblogid}`** 直接返回整条微博：`{ok:1, idstr:数字mid, attitudes_count, user:{idstr}}`，实测 `idstr` 与 mymblog 里同一条的 `id` 一致。插件现行 `resolveNumericMid` 只查博主 `mymblog` **第 1 页**，帖子不在最新一页就解析失败——用 `statuses/show` 替换后与帖子位置无关、且只需一次请求。

### A.6.4 限流：HTTP 418

- 约 5 分钟内连续约 300+ 次 GET（单线程，请求间隔 200–250 ms，单次延迟 350–560 ms）后，**所有 `/ajax/*` GET 返回 `HTTP 418`、空 body**（`likeShow`、`statuses/show` 均如此）。这是平台反爬限流信号。
- 现行 `weiboGet` 把 418 当普通 HTTP 错误抛出 → `paginate()` 抛错 → **已抓到的前面几页数据整批丢弃**，UI 只显示 `❌ 接口返回 HTTP 418`。
- **冷却时间实测**：限流开始后第 60 s、120 s 仍为 418，第 182 s 恢复 200。即撞一次限流约停 2–3 分钟。

### A.6.5 拉黑接口 filterUser 真实采样（补齐 A.5）

测试对象为用户指定可拉黑的测试账号「示例博主甲」（uid 8100000002），请求格式与 `blocker.js` 完全一致（form-urlencoded，`uid,status=1,interact=1,follow=1`，`X-XSRF-TOKEN`/`X-Requested-With`/`client-version: 3.0.0`）。

- 首次拉黑：`HTTP 200`，355 ms；之后 `profile/info` 的 `data.block` 从 undefined 变 `true`，`data.blockText` = 「你已将对方拉黑，无法查看其主页内容」。（首次响应原文被浏览器工具的隐私过滤拦截，未能留存结构；成功判据以 `block` 翻转为准。）
- 对已拉黑对象再次调用：`HTTP 200`，`{ok:1, is_new:false, is_delete:false, result:"<4字符>", card:{card_type:8, title_sub:"示例博主甲", desc1:"微博 互动 关注 ", desc2:"永久屏蔽", scheme, pic, itemid}}`。
  → **"已拉黑"不是错误，是 `ok:1` + `is_new:false`**；现行正则 `/已|already|重复/` 判 `already` 的分支对它不起作用（但 `ok===1` 已先返回 `'ok'`，结果正确，只是无法区分新拉黑与重复）。
- **吞吐**：4 并发、零间隔，对同一已拉黑账号连发 60 次，5.4 s 全部 `200/ok:1`，无 418（≈11 次/秒）。现行代码串行 + `BLOCK_MS=1500` ≈ 0.5 次/秒。
  ⚠️ 局限：同一 uid 的幂等重复可能走服务端轻路径；对大量**不同**新 uid 拉黑是否另有频控（如"操作频繁"文案、日上限）未测，不能外推为安全上限。
- 测试结束时该账号**保持拉黑状态**（未解除）。

### A.6.6 m.weibo.cn 点赞列表：限流时的第二通道（2026-12-18 真机，Claude-in-Chrome 只读探测）

- **背景**：当天连续探测 + 用户自测后，`weibo.com` 进入 418：`/ajax/statuses/likeShow`、`/ajax/profile/info`、`/ajax/friendships/friends` 全部 418，随后连 `https://weibo.com/` 页面本身都打不开（导航失败页）。
- **同一时刻 `m.weibo.cn` 完全正常**（`/api/config` → `ok:1, login:true`）——两个站点分开限流。
- 端点：`GET https://m.weibo.cn/api/attitudes/show?id={数字mid}&page={n}` → `{ok:1, msg:"数据获取成功", data:{data:[{id,created_at,source,user:{id(number),screen_name,...}}], total_number, max}}`。
  - **每页 50 条**（weibo.com 每页 20）。
  - 65 赞帖子（mid 4900000000000003）：p1=50、p2=3 → 53 人，与 weibo.com（20/20/13=53）一致，首个 uid 相同（3100000013）。
  - 291 赞帖子（mid 4900000000000004）：p1–p3=50、p4=47、p5–p8=0 → 197 人；weibo.com 同帖 p1–p9=20、p10=17、p11–p16=0 → 197 人。**墙在服务端，两个通道一样，都是约 200。**
  - 超出墙的页返回 `ok:1` + 空数组（不是 ok:0）。
  - **匿名（`credentials:'omit'`）同样返回 50 条**——不依赖登录 cookie。
- `GET https://m.weibo.cn/statuses/show?id={mblogid}` → `{ok:1, data:{id, mid, bid, attitudes_count, user:{id(number)}}}`，可替代 `/ajax/statuses/show` 解析数字 mid。
- 跨域：内容脚本在 weibo.com 页面上，不能直接请求 m.weibo.cn（CORS），改由 `background.js`（MV3 service worker，`host_permissions` 含 `https://m.weibo.cn/*`）代理，只放行上面两个只读路径。**扩展 service worker 发出的请求能否被 m.weibo.cn 正常接受（Origin/Referer 校验），重载扩展后需真机确认**；不行时插件自动回落 weibo.com 通道。
- **"点赞拉黑只抓到 20 人"的归因**：weibo.com 通道和 paginate 逻辑在正常状态下都能翻到 ~200（用真机页形状跑真实 paginate：291 赞 → 197，65 赞 → 53）。只抓到 20 人的唯一路径是：第 1 页成功，后续页都撞 418。新版本 paginate 会把已抓到的部分返回（endReason=ratelimited），所以 UI 显示 20/291。用 m 通道之后，同样 200 人只需 5 次请求（原来 weibo.com 通道含漏出页探测约 14 次；点赞列表两个通道都已关掉无依据的漏出页探测），而且换了一个限流桶。

### A.6.7 拉黑之后重抓，墙后面的人不会顶上来（2026-12-19 真机，Claude-in-Chrome 只读探测）

- **要验证的假设**：微博给我看别人的关注列表时，会不会把我已拉黑的人过滤掉。如果会，拉完前 ~200 人后重抓，墙后面的人就会进入第 1–10 页，可以"200 个 200 个地拉完"一个人的全部关注（队列设计里的方案 ③）。
- 测试对象：用户指定的「示例博主乙」（uid 8100000003），用户此前已拉黑过 TA 的一批关注。`profile/info` 显示 `friends_count: 2840`；`friendships/friends` 第 1 页 `total_number: 2360`。
- 抓取第 1–11 页与第 118 页（`⌈2360/20⌉`），每页间隔 500 ms：第 1–10 页每页 16–20 条，第 11 页 0 条，第 118 页 11 条，合计 **192 人**，无重复。墙的形状与 A.6.2 一致。
- 从这 192 人里跨页均匀抽 12 人（第 1、1、2、4、5、6、7、8、9、10、118、118 页），逐个 `GET /ajax/profile/info?uid=`：**12 人全部 `data.block === true`**，仍然出现在列表里。
- 结论：**已拉黑的人不会从别人的关注列表里被过滤**，重抓拿到的是同一批人，插件排除已拉黑者后新增 0 人。方案 ③（拉完再抓、自动循环）不成立。对一个关注 2840 人的账号，可拉的上限就是能看到的这 ~192 人。
- 本次全程只读，约 36 次 GET（1 次解析 + 12 页 + 12 次拉黑状态抽查 + 第 1 页字段探查），未触发 418。

### A.6.8 博主微博列表 mymblog：翻页、混入他人帖子、点赞分布（2026-12-19 真机，Claude-in-Chrome 只读探测）

端点 `GET /ajax/statuses/mymblog?uid={uid}&page={n}&feature=0`（A.3 已用过第 1 页），列表 `resp.data.list`，另有 `data.since_id`、`data.total`（≈ 微博总数）。共 11 次只读 GET，未触发 418。

- **每页约 20–27 条，`page` 参数可直接翻页**：「示例博主乙」（uid 8100000003）第 1–4 页本人帖 20/19/19/20 条，跨页无重复，时间连续往前（12-19 → 12-05）。
- **⚠️ 列表里混有别人的帖子**：第 1 页 27 条中 7 条 `user.id` 不是该博主，带 `title.text`＝「TA昨天hh:mm赞过的微博(n)」之类——是 TA **赞过的别人的帖子**，其中一条数百赞。**按"最近 N 条微博的点赞者"抓取时必须按 `String(item.user.id) === 博主uid` 过滤**，否则会去拉黑一群只是给别人帖子点过赞的人。
- 每条有 `id`/`idstr`（数字 mid，可直接给点赞接口）、`mblogid`、`attitudes_count`、`retweeted_status`（转发时存在）、`isTop`（置顶时为真）。
- **点赞分布极不均匀**：
  - 「示例博主乙」：本人帖绝大多数是转发，`attitudes_count` 全在 0–10。
  - 「示例博主丙」（uid 8100000004，粉丝数百、关注数百、微博数千）：第 1 页本人 22 条，2 条置顶分别 1570 赞、340 赞（发布时间远早于其余帖子），其余 0–16 赞；第 2 页 19 条 0–2 赞。置顶帖出现在第 1 页最前面。
  - 推论：有赞的帖子少且不一定最新；按"最近 N 条"抓取时应先扫列表、只对 `attitudes_count > 0` 的帖子抓点赞者，置顶帖必须纳入。

### A.6.9 profile/info 对不存在的账号的返回（2026-12-19 真机，Claude-in-Chrome 只读探测）

`GET /ajax/profile/info?uid={uid}`，5 次只读 GET：

- 不存在的 uid（1000000001、7999999999、3000000001）：`HTTP 200`，`{ok:1, abnormal:true, message:"用户不存在", user:{…}}`（整个响应约 52 字节；**没有 `data`**，顶层直接是 `user/message/abnormal/ok`）。与 A.6.1"异常账号时前端读 `resp.user`（`resp.abnormal` 为真）"一致。
- 存在的账号（8100000002、5999999999）：`{ok:1, data:{user, tabList, blockText, block?}}`，无 `abnormal`。
- **未采样**：已注销 / 被封禁账号的 `message` 文案；`filterUser` 对不存在账号的返回（没有发写请求去试）。
- 用途：队列里某人拉黑失败时，用这个接口判断是否"账号不存在"——是则直接跳过（不重试、不计失败）。判据 `abnormal === true` 且 `message` 含「不存在 / 注销」；其余异常文案不跳过，照常按失败处理。

### A.6.10 资料页打不开的账号：profile/info 返回 sorry 页链接；filterUser 对他们一律 HTTP 400（2026-12-20 真机）

来源：用户浏览器里插件的本地存储（只读复制）+ Claude-in-Chrome 只读 GET（约 45 次 `profile/info`，没有发任何写请求）。

- 现象（用户浏览器里当时加载的还是 2.6.0，队列规则是同一人试 3 次、连续 3 人失败就暂停）：队列头上连着 92 个人，每一个的拉黑请求（`POST /ajax/statuses/filterUser`）都被微博以 **HTTP 400** 拒绝（失败名单里 35 人的原因全是「接口返回 HTTP 400」）；同一时段新入队的另一批人完全正常。不是登录失效（同一会话读自己和别人的资料都正常），不是限流（不是 418）。
- 这 92 + 35 人里抽 15 个查 `GET /ajax/profile/info?uid={uid}`，**15 / 15** 返回：`HTTP 200`，`{ok:0, error_type:"link", url:"https://weibo.com/sorry?usernotexists&msg=…&jump_url=…"}`（顶层只有 `error_type / url / ok` 三个键，查询串的参数名依次是 `usernotexists`、`msg`、`jump_url`）。浏览器直接打开 `weibo.com/u/{uid}` 也被跳回首页。昵称都是默认的「用户+uid」。
- 对照：同时段新入队的人抽 12 个，**12 / 12** 正常返回 `{ok:1, data:{user,…}}`；我自己、一个已被我拉黑的人（3100000009）同样正常返回，`data.user.id`（数字）与 `data.user.idstr` 都等于所查 uid。
- 与 A.6.9 的区别：A.6.9 是"从没存在过的 uid"，返回 `ok:1 + abnormal:true + message:"用户不存在"`；这里是"点赞列表里还挂着、但资料页已经打不开"的账号（注销 / 被封，具体是哪种没法区分），返回 `ok:0 + error_type:"link"`。`core.weiboGet` 遇 `ok:0` 抛错（见 A.2），所以 `blocker.checkGone` 以前拿不到这个响应体、一律判"不是"——这些人被当成普通失败、堆在队头反复重拉。现在 `weiboGet` 把响应体挂在 `err.body` 上。
- **未采样**：HTTP 400 的响应体（没有发写请求去看；`core.weiboPost` 现在会把响应体里的 `msg` / `message` 带进错误信息，下次真机出现时小条上就能看到）；登录失效时 `profile/info` 返回什么（推测是 `error_type:"link"` + 指向登录页的 `url`，未实测——所以判据要求 url 是主站 `/sorry` 且带 `usernotexists`，并且执行器在相信"不存在"之前先对一个肯定存在的账号做对照检查）；sorry 页除 `usernotexists` 外还有哪些原因参数。
- 用途：`blocker.checkGone` 的第二种判据（`ok === 0`、`error_type === 'link'`、url 为 `https://weibo.com/sorry` 且查询串带 `usernotexists`）；`blocker.checkAlive` 的判据（`ok === 1` 且 `data.user.id / idstr` 等于所查 uid）。
