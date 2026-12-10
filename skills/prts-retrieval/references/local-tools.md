# 本地工具补充

实际调用参数以运行时附加的“当前工具契约”为准；本页只补充字段语义。

## 统一过滤字段

- `games`：`arknights`、`endfield`。明确单游戏时必须收窄；双游戏比较可联合发现、分侧核验。
- `resource_types`：两款游戏共用字段，但可选值不同。明日方舟使用 `story`、`operator_record`、`character_*`、`*_wiki`、`activity_archive` 等；终末地使用 `original_story`、`archive`、`knowledge`、`wiki`、`character_story`、`timeline`。不要跨模块套类型。
- `activity_archive`：活动档案正文——芙蓉的工作日记这类日记、孤星的任务简报与文书、愚人号的地标与探索日志。它们属于当期活动的剧情扩展，`story` 默认已经包含；只有想只看档案时才单独指定。
- 终末地的 `activity_archive`：剧本以外的官方文本——游戏内百科词条（武器、装备、物品、设备、敌人图鉴与教学记录）、百科未收录的物品说明（任务物品、沉积具象物、干员信物、奖章等，含背景描述）、邮件、加载提示。查某件物品、某种敌人的官方描述用它；`original_story` 只含剧情对白，不含这些。
- `content_types`：内容形式，终末地原文尤其适合用它区分对话、过场、广播、远程通讯、黑屏文字、环境对话和 SNS。
- `collection_names`：统一的上级集合字段，可表示明日方舟活动或终末地任务/资料集合。
- `character_names` 是资料归属；`speakers` 是亲口说话（自动展开已登记别名）；`entity_names` 是正文或结构化关系中出现。

本地资料不包含云端图谱、向量候选和 Cleaner 结果；本地零命中不能推出云端也无结果。

## 正文里的三种特殊行

剧本投影把游戏原生的写作指令改写成了可读正文，直接按字面检索即可：

- **玩家选项**：形如 `【选项】A ／ B ／ C`，多个分支用全角斜杠分隔。问“这里能选什么”“有哪些分支”时搜 `【选项】`，比搜剧情词更准。
- **同一说话人连续多行**：长段落会合并成 `风笛: 第一句……第二句`，不会每句重复说话人。用 `speakers` 过滤可命中整段；只读某一句时按行号定位。
- **被丢弃的判定指令**：原生脚本里的条件谓词（如 `[Predicate]` 分支条件）不进正文，因此正文里看不到“如果……则”的原始判断。这类信息只能从选项文本和上下文推断，不要声称语料里存有判定表达式。

活动档案（`activity_archive`）与剧情正文是两套投影：档案给的是日记、任务简报、新闻、地标与探索日志，行文更短、更口语；查“某期活动公告/日记里写了什么”时，先按活动集合收窄，再指定 `resource_types: ["activity_archive"]`，避免被剧情正文的大段对白挤占结果。

## 读取与分页

优先使用玩家可见的稳定定位器：

- 明日方舟关卡用 `stage_code`；同一代号存在多篇时可加 `story_part`：`before`=行动前、`after`=行动后、`story`=纯剧情或幕间；省略时默认读行动前并提示其他篇。
- 干员密录用 `character_name + record_name`；多段密录加 `segment`。
- 角色官方资料用 `character_name + material`；双模块同名时加 `game`。
- 整个明日方舟活动用 `activity_name + mode:"activity"`；终末地任务用 `collection_name + mode:"collection"`，可用 `content_types` 收窄表现形式。

这些字段已足够时不要先搜索或拼完整标题。同名篇章或同名多合集会要求消歧：先搜索具体篇章，只在结果给出 `document_uid` 时原样复制。`document_uid` 会替代 `title`，不得同时提交两者；单篇用 `{document_uid, line}` 或 `{document_uid, mode:"document"}`，所属活动/任务通读用 `{document_uid, mode:"activity"}` 或 `{document_uid, mode:"collection"}`。不得自行选第一项，也不要把 `document_uid` 当作人物或剧情证据。搜索分页若返回 `page.next_after`，保留原条件并原样提交到 `after`；若返回 `page.next_cursor`（自动改写查询或旧分页链），仅提交 `{cursor: page.next_cursor}`；全文和合集续页直接复制结果末尾给出的调用。around 读取的 `has_more=false` 只描述该次窗口，不能证明整篇或合集已结束。
