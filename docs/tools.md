# 工具参考

本文是 PRTS 模式各工具的完整说明。日常使用不需要读：Agent 会通过 `prts-retrieval` 技能自己选择参数。
写自定义模式、排查检索结果或开发插件时再查。

- [corpus_search — 本地检索](#corpus_search--本地检索)
- [corpus_read — 原文阅读](#corpus_read--原文阅读)
- [corpus_i18n — 官方多语言](#corpus_i18n--官方多语言)
- [timeline_search — 活动时间线](#timeline_search--活动时间线)
- [corpus_navigate — 终末地主线目录](#corpus_navigate--终末地主线目录)
- [cloud_search / cloud_inspect — 云端检索](#cloud_search--cloud_inspect--云端检索)
- [web_search / web_fetch](#web_search--web_fetch)
- [实体别名](#实体别名)
- [调查板工具](#调查板工具)

## corpus_search — 本地检索

像 grep 一样搜索本地资料，命中后返回原行和上下各一行，按篇章归并。
`query` 适合用短实体名、篇章名或原句片段；省略 `query` 时按过滤条件列出资料入口。

### 参数

| 参数 | 说明 |
| --- | --- |
| `query` | 搜索词，最长 512 字；匹配前做 NFKC 归一化并转小写 |
| `games` | `arknights` / `endfield`，省略时两款都查 |
| `resource_types` | 资料类型，见下文 |
| `content_types` | 内容形式，如 `dialogue`、`cutscene`、`radio`、`sns_chat` |
| `character_names` | 资料归属的角色 |
| `story_names` / `activity_names` / `collection_names` | 篇章 / 活动 / 活动或终末地任务（后者两款游戏共用一个字段） |
| `entity_names` | 只返回出现指定实体的行 |
| `speakers` | 只匹配该说话人亲口说的台词 |
| `wiki_sections` | Wiki 字段，如「相关活动」「剧情总结」「角色剧情概括」 |
| `context_terms` | 要求命中行前后 3 行内同时出现的词，最多 8 个 |
| `match_mode` | `literal`（默认）或 `regex`（只支持安全子集：字面量、`^` `$` `.`、字符类、转义、固定次数 `{n}`；不支持分组、分支和可变量词） |
| `after` / `cursor` | 翻页，见下文 |

过滤数组内是「或」，不同字段之间是「且」。每个数组最多 16 项，单项最长 512 字。

### 资料类型

**明日方舟**：`story` 剧情原文（含活动档案）；`activity_archive` 活动档案正文（日记、任务简报、新闻、地标、探索日志）；
`character_profile` 档案 / 招聘 / 潜能；`character_module` 模组；`character_voice` 语音；`character_skin` 时装；
`operator_record` 干员密录；`character_bundle` 某角色的档案 + 模组 + 语音 + 密录；
`character_wiki` 角色 Wiki；`story_wiki` 活动 / 密录 Wiki；`character_activity_wiki` 角色在某活动中的 Wiki；
`reviewed_wiki` 全部自建 Wiki；`terra_journey` 大地巡旅；`entity_profile` 实体资料；`reference` 时间线等引用资料。

**终末地**：`original_story` 剧情原文；`activity_archive` 游戏内百科、物品说明、邮件与提示；`archive` 官方档案；`knowledge` 整理资料；`wiki` Wiki；
`character_story` 角色故事；`timeline` 时间线；`entity_profile` 实体资料。
可配合 `content_types` 区分对话、过场、广播、通讯、环境对话、SNS 等。

### 文本形态

- 玩家选项写成 `【选项】A ／ B`，可以按字面搜。
- 同一说话人的连续多行合并为一行，如 `风笛: 第一句……第二句`。

### 翻页

结果数量有固定预算。继续翻页时：

- 一般情况：保留原搜索条件，把返回的 `next_after` 原样放进 `after`，直到 `exhausted=true`。
  `after` 绑定资料版本，资料更新后旧位置会被拒绝，需要重新搜索。
- 工具自动改写过搜索词或过滤条件时（见下文）：返回 `next_cursor`，翻页时只提交 `{cursor: ...}`。

### 自动纠正与零命中

- `query` 里带已知实体但整句字面零命中时（如「玛利图斯X是谁」），会用识别到的实体名「玛利图斯」重试一次，并在结果里注明。
- `entity_names` 里的别名或带多余字符的写法会先收敛到规范名。
- `character_names` 里的旧称会补上规范名一起检索（如「夜明河」→ 同时按「明河」检索），原名保留，
  且不会把一款游戏里的昵称串到另一款游戏的角色上。
- 识别不出的写法（错字、截断）保持零命中，不会伪造改写；正则查询和翻页不会自动改写。
- 零命中时会给出检索覆盖范围，如「已检查完整检索范围（本地 34347 篇 / 1160844 行），没有找到」，可以作为「资料中没有」的依据；
  也会提示最接近的既有写法和可直接复制的调用。

## corpus_read — 原文阅读

优先用玩家能看到的定位方式（关卡代号、密录名、角色名、活动名、任务名），定位不了再用搜索结果里的标题。
标题可以省略分隔符和 Wiki 序号后缀，找不到时会列出最接近的完整标题。

| 想读什么 | 参数 |
| --- | --- |
| 明日方舟关卡 | `stage_code`；同代号多篇时加 `story_part`：`before` / `after` / `story`（省略时读行动前并提示其他篇） |
| 干员密录 | `character_name` + `record_name`，多段加 `segment` |
| 角色官方资料 | `character_name` + `material`：`profile` / `module` / `voice` / `skin` / `recruitment` / `potential`（终末地角色档案同样用 `profile`） |
| 两款游戏同名角色 | 再加 `game: "arknights"` 或 `"endfield"` |
| 整个活动连续读 | `activity_name` + `mode: "activity"` |
| 终末地任务连续读 | `collection_name` + `mode: "collection"`，可加 `content_types` |
| 某行上下文 | `title` + `line`（默认前后各 3 行） |
| Wiki 某个字段 | `title` + `section` |
| 分页读全文 | `title` + `mode: "document"`，从中间开始加 `start_line` |
| 同名篇章 | 用搜索结果给的 `document_uid` 代替 `title` |
| 按句柄回读 | `citation: "doc_xxxxxxxxxxxxxxxx#L12"`（区间 `#L12-30`） |
| 续读 | 复制结果末尾给出的续读调用 |

规则：

- 每次只选一种定位方式。`citation` 与 `title` / `document_uid` / `line` 互斥；`document_uid` 与 `title` 互斥。
- `mode: "document"` 不接受 `line`，连续读取用 `start_line`。
- `max_lines`（默认 100，上限 500）和 `max_chars`（默认 12000，上限 100000）只限制输出量，不能代替定位参数。
- 不接受内部 `document_id`、路径或 ref。
- 引用格式统一为「《篇章名》第 N 行」。剧情文档只返回请求的原文，不自动夹带剧情总结或时间线。

**重复读取**：已经读进当前上下文的行不会重复发送，结果里用 `coverage` 标明哪些行是复用的。
长会话里上文被压缩后，若发现看不到原文，传 `reuse: false` 强制重发。是否读完以 `page.has_more` 为准。

## corpus_i18n — 官方多语言

需要带多语言附件的官方资料包（插件 0.2.0 起；明日方舟第一版覆盖官方剧情台词，支持中英日韩繁）。
明日方舟剧情多语言是独立可选附件，可在「设置 → PRTS 语料」的资料库卡片单独下载；
未下载时基础检索和阅读仍正常，`corpus_i18n` 返回 `unavailable`。

```js
corpus_i18n({ query: "管理员，你来了。", languages: ["EN", "JP", "KR"] })
corpus_i18n({ title: "<搜索结果里的完整标题>", line: 1, languages: ["EN"] })
corpus_i18n({ game: "arknights", title: "辞岁行 / 金错刀 / 行动后", line: 68, languages: ["EN", "JP"] })
```

- 也可以用 `document_uid` 代替标题。名称 / 原句默认精确匹配，片段加 `match_mode: "literal"`；外语反查加 `source_language: "EN"`。
- 只返回官方文本及其来源，不生成译文；空译文、未映射、未安装附件会分别说明。
- `include_ids: true` 时返回文本 ID，可用 `text_ids` 精确复查。
- 角色档案按整条记录返回，档案库按内容块返回；中文行号只是来源定位，各语言分段不一定相同。长记录分页，原样提交 `page.continuation` 续查。

构建方式与数据格式见 [官方多语言](endfield-official-i18n.md)。

## timeline_search — 活动时间线

检索 PRTS Wiki《泰拉年表》的本地副本。

| 参数 | 说明 |
| --- | --- |
| `query` | 事件正文短语，最长 200 字 |
| `activity_names` | 活动名，最多 20 项；接受主线章节号的常见写法 |
| `entity_names` | 角色 / 实体名，最多 20 项，自动展开别名 |
| `year_start` / `year_end` | 年份范围，含端点，可单独使用 |
| `source_marker` | 把结果里的「年表出处:tle_…」原样传回，查看该事件完整来源 |
| `max_results` | 默认 20，上限 100 |

## corpus_navigate — 终末地主线目录

列出终末地主线的版本、章节与进程，定位「最新主线」「1.6 主线」「第二章第八进程」等问法，
并给出可直接调用的搜索 / 阅读参数。「最新」指当前安装资料覆盖到的最新内容，不代表游戏实时版本。
目录数据与依据见 [主线导航](endfield-mainline-navigation.md)。

## cloud_search / cloud_inspect — 云端检索

用自然语言查询 PRTS.chat 云端的图谱、档案、原文、Wiki 和时间线。

- 默认使用匿名会话（内置工作量证明，无需账号）；也可在设置页填静态令牌。
- 结果末尾的「## 可读取原文」列出已对应到本地篇章的标题和行号，可直接交给 `corpus_read` 核对。
- `cloud_inspect` 查看最近一次云端检索的回答材料、候选和诊断，`request_id` 由运行时自动填入。
- 本地资料没装时云端结果照常返回，只是无法对应到本地原文。
- 额度：当前每个网络地址每分钟 6 次、每天 300 次搜索，会根据负载调整。

## web_search / web_fetch

DSH 自带的网页工具，PRTS 模式默认挂载，用于资料以外的公网信息（历史沿革、词源等）。
只允许访问公网 HTTP(S)，带 DNS 校验、同源重定向、响应大小与超时限制。

## 实体别名

识别问题里的实体时，一个别名只能归属一个实体。别名来源：

- 资料包 `references/char_alias.txt`（每行 `规范名;别名;别名…`），以及实体资料里的 `aliases` 字段。

冲突处理顺序：

1. 别名等于某实体自身的名字时，归该实体（「海嗣」归海嗣）。
2. 否则以 `char_alias.txt` 为准（「预言家」归博士）。
3. 两处都没有裁决的冲突（共用称号、重复实体、被误写成别名的类别词）不归属任何实体，并在本轮上下文里列出候选，提示直呼实体名。

代码只保证不出现重复归属，不判断哪个才对；要消除第 3 类，需要修正数据。

## 调查板工具

`investigation_open` / `investigation_update` / `investigation_stage` / `investigation_publish` / `investigation_get`
是 PRTS 模式的默认工具，与皮肤无关，由模型在整理大型事件、多方关系或时间线时自行决定是否使用；
用于建立调查板、添加线索与关系、发布带版本的报告和回看材料。

- **调查板库**：调查板保存在所有 PRTS 会话共享的板库里，`investigation_get()` 列出全部调查板并标注本会话是否用过；
  会话上下文只提示本会话用过的板。
- **来源 id**：一份资料在所有会话和调查板上是同一个 id（本地文档为 `document:<资料版本>:<document_uid>`）。
  引用时写 corpus_read 返回的 document_uid、网页 URL 或资料完整标题即可；带行号或引文的引用必须落在已读范围内，
  已读范围是本会话读过的部分与该调查板上已核验部分的并集。同一篇文档在多个资料版本下都有记录时，document_uid
  对应含有所引原文与行号的那一版（都含有时取最新），证据盒也按文档而非版本只占一格。
- **写入与重试**：调查板先于会话写入，并在板上记下每次写入的结果；会话记录没写成时，同一操作 ID 重试会直接得到已保存的结果，
  不会重复建板或重复添加线索。内容没有变化的写入（例如重复登记同一份回答依据）不重写调查板。
- **回答依据**：`cite_sources` 登记本轮回答实际用到的资料，显示在侧栏「调查工作台」的「回答依据」里；
  本轮正在整理某块调查板时，这些资料同时进入该板的证据盒（用户移出过的不会被放回）。

侧栏「调查工作台」（会话头部的「调查」按钮，仅 PRTS 模式会话显示）列出本轮的回答依据、已读与检索到的资料、
调查过程和调查板。顶部一行在本轮用到某块调查板时显示该板的调查目标，否则显示本轮问题。
用法见 [调查工作流](../skills/prts-investigation/SKILL.md) 与 [调查板操作细则](../skills/prts-investigation/references/board-guide.md)。
