# weibo-blocker

Chrome Manifest V3 扩展。个人主页浮窗批量屏蔽 TA 的关注（跳过我已关注的人），微博操作栏一键拉黑帖子点赞者；两个入口都在实际拉黑前弹窗展示名单供人工审核确认（已排除白名单）。纯 vanilla JS，无构建。

## 铁律

- **接口事实只认 `docs/observations.md`，不得凭空假设或抄 spec 猜测值。** 任何改动 `core.js` 的 `API_SPEC` / 新增接口调用，先去这份文件核对端点、参数、分页机制、响应结构，跟真实情况不一致就先重新实测校准，再改代码。
- **模块加载顺序即依赖顺序**，`manifest.json` 的 `content_scripts[0].js` 数组顺序必须是：`core.js, uid.js, whitelist.js, blockedcache.js, blocker.js, likers.js, ui.js, content.js`。新增模块要插在正确位置，浏览器环境下全部模块挂在全局 `window.WB` 上。
- **每个模块统一用双导出 shim**：Node 环境 `module.exports`，浏览器环境 `Object.assign(window.WB, api)`。新建文件照抄现有模块（如 `whitelist.js`）的写法。（`config-bridge.js` 是唯一例外——它是跑在页面主世界的独立注入脚本，不挂在 `window.WB` 上、不被任何模块 `require`，因此不需要这个 shim，不要误当成遗漏去补。）
- **白名单逻辑只有 `whitelist.js` 的 `buildMyWhitelist` 一份**，供关注拉黑和点赞拉黑共用，不要另写一套。
- **UID 比较前必须过 `normalizeUid()`**，禁止 number/string 混比；`myUid` 取不到时上层必须中止，不能在无白名单保护下继续拉黑。
- **不做拉黑粉丝、不做拉黑评论点赞者**——两者均实测确认接口层面不可行（粉丝列表对非本人 404；评论点赞接口 404 且前端无引用），已从范围移除，不要重新加回。
- **`uid.js` 的 `extractMyUid()` 里那段读 `document.documentElement` 的 `data-wb-my-uid` 兜底不能删**——content script 默认跑在隔离世界，读不到页面主世界的 `window.$CONFIG`（2026-07-20 真机实测确认，详见 `docs/observations.md` A.1）。这个属性是 `config-bridge.js`（`manifest.json` 里 `world:"MAIN"` 的独立注入条目）转写过来的，两者要么一起改，要么都别动。
- **`core.js` 的 `weiboGet()` 里 `json.ok === 0` 时抛错这段不能删**——微博部分接口（如目标账号设置"仅粉丝可见关注列表"时的 `friendships/friends`）会用 `HTTP 200 + {ok:0, msg:"..."}` 表达接口级错误，不是 `HTTP 4xx/5xx`。删掉这个检测会导致这类错误被 `paginate()` 静默当成"空列表"，UI 显示"完成：成功0"这种假成功（2026-07-20 真机实测确认，详见 `docs/observations.md` A.2 "H5"）。

## 已知接受的风险（不要"顺手修"，除非拿到新证据）

- **`blocker.js` 的 `already`/`ratelimited` 判据是未经真实数据验证的启发式正则**——用户主动选择跳过了对拉黑接口真实响应的采样（涉及不可逆操作）。`CONSECUTIVE_FAIL_ABORT`（连续失败退避）是对这个风险的兜底，不是完整方案。若拿到真实采样数据，回填 `docs/observations.md` A.5 再校准正则。
- **整个 UI/DOM 层从未做过真机验证**——所有涉及真实登录会话的验收步骤全程跳过。改动 DOM 选择器（`extractPostPermalink`、`mountLikerButtons` 等）前，先确认能拿到真实浏览器环境测试，别裸改。
- **`showBlockReviewModal` 拉黑审核弹窗（2026-07-20 新增）同样未经真机验证**——弹窗渲染、"移除"交互、"确认拉黑"/"取消"按钮的完整点击路径全靠 `docs/superpowers/plans/2026-07-20-block-review-confirmation.md` 里 Task 4/5/6 的手动验收清单跑通，别假设它能正常工作。点赞拉黑名单（`API_SPEC.postLikers`）没有显示名，只展示 UID——`resp.data[].user.screen_name` 字段是否存在未经实测确认（见 `docs/observations.md` A.3 附注），不要凭空给它加 `label`。

## 常用命令

- `npm test`（= `node --test`）——跑全部单测，改动前后都要跑。

## 深入文档

- `docs/observations.md` —— 微博接口实测记录（事实唯一来源，写代码前先看这个）。
- `docs/adversarial-review.md` —— §8 四轴对抗性审查发现表（接口漂移/误伤/跑飞/静默失败），含已知未修复风险的完整说明。
- `docs/superpowers/plans/2026-07-18-weibo-blocker-overhaul.md` —— 13 任务大改造的原始实现计划（历史记录，不是活文档，不必跟着后续改动同步更新）。
- `docs/superpowers/plans/2026-07-20-block-review-confirmation.md` —— 拉黑前人工审核确认功能的实现计划，含 Task 4/5/6 的真机手动验收清单（历史记录，同上，不必同步更新）。
