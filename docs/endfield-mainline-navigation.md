# 终末地主线导航

`corpus_navigate` 是确定性的本地主线目录入口，不调用云端检索，也不生成剧情内容。玩家不必先知道数据包中的系列名或任务名。

```json
{}
{"query":"最新主线"}
{"query":"1.6的主线"}
{"query":"丹青渡主线"}
{"query":"第二章第八进程"}
{"query":"进程VIII"}
{"query":"第二章第三进程"}
```

仅支持可选 `query` 和 `game:"endfield"`。省略 query 返回完整目录。目录包括序章和第一、二章共13个进程；按版本查询（如 `1.3的主线`、`春晓时`）还会返回该版本开放的角色任务。返回值绑定当前 `data_version`，每个进程提供多个梗概及其 `corpus_search`/`corpus_read` 参数、任务集合入口、上下进程入口和逐项 `availability`。默认目录文本约2300字符，完整分类和来源元数据保留在结构化结果中。

最新仅指目录中当前本地可定位的最新进程，不宣称实时游戏版本；旧资料包会降到实际覆盖边界，同时保留新进程的未安装说明。缺少正文不会被解释为没有剧情。读取时原样使用返回的 `read` 定位，合集续页使用 `page.continuation`，不推断文件名中的时间先后。

## 三种信息分别取证

目录完全由游戏数据生成，不引用社区资料，也没有按版本手写的归属。

- **章、进程、任务及顺序**：游戏自己的章节表。`ChapterTable` 按顺序列出每个篇章资源（`mission/episode/main_eN.asset`、`chr_NNNN_name_eN.asset`），篇章里有章号、进程号、进程名的文本键和成员任务列表 `missionIdList`。该表在 Unity 资源包里而不在导出的表格里，由 `bin/extract-endfield-episodes.py` 读出，存为 `resources/endfield-episodes.json`。序章是独立的「序章 · 硬启动」（第 0 章）；汤汤的 c27m1–c27m5 原始 `missionType=0`，章节表把它们列在第二章进程Ⅲ内。
- **任务分类**：原始 `MissionRuntimeAsset/{missionId}.json` 的 `missionType`、`charId`、`missionChapterBitmask`、`missionName.key`。`missionChapterBitmask` 标的是章（1、2、4 对应第一、二、三章），不是进程。子任务复用父任务的名称键时记为别名。
- **公开版本归属**（每条都带 `version_mapping_status` 和 `version_evidence`）：
  - 版本标题：每个版本之前的签到活动 `activity_checkin_v1dN_end` 的描述写着「…」版本即将开放。1.0 没有预告签到，标题是构建器里唯一的固定值。
  - 版本起始时间：该版本的「版本指引」活动（预制体名带 `V1dN`）的开放时间。
  - 主线进程：版本指引的阶段写着「完成主线任务：第二章 - 进程Ⅲ - …」，即该版本带来的进程；其余进程由各客户端版本的任务快照（最早出现在哪个客户端）和进程的先后顺序夹出。数据只能夹出一个范围时标为 `derived` 并列出 `version_candidates`（目前是 1.2 的进程Ⅴ、Ⅵ：没有 1.2 客户端的快照，依据是 1.3 的版本指引不含主线进程）。
  - 没有新主线的版本：`mapping_status: no_new_main_process`（指引不含主线进程，快照也没有新增进程），查询时返回该版本开放的角色任务。
  - 角色任务：`TimeRangeTable.CharacterGuide_<name>_mission_time` 的开放时间落在哪个版本的时间段内。

章节表里有、但资源包中没定位到的篇章，会按任务的 `charId` 和 `missionType` 重建并在 `gaps` 里写明（`source: derived`）。文本表里出现了新的 `epN_name` 而篇章文件没有对应的 `main_eN` 时，构建器会报错并提示先重新提取。

第二章进程Ⅲ跨“意外来袭”和“风平水不静”两个生成系列，因此返回两份梗概。生成梗概以系列的第一个任务命名；该任务属于别的进程时，裸名不作为本进程的别名。任务名与进程名同名时，“上一段/下一段”不会把任务前后关系偷换成进程前后关系；结果明确 `navigation_level:"process"` 并说明锚点。

## 重建与验证

新客户端到位后两步即可，均只用 Python 标准库，不联网：

```sh
python3 -B bin/extract-endfield-episodes.py --game-version <客户端版本>   # 读章节表，约 10 秒；有新篇章时加 --discover
python3 -B bin/build-mainline-catalog.py                                # 生成 resources/endfield-mainline.json
node --test test/navigation.test.js test/browse.test.js
npm test
```

提取脚本先读上一次记录的资源包（包名跨版本不变）；章节表引用了未知篇章时会报告 `unresolved`，`--discover` 才去新增的小资源包里找（较慢）。两个脚本的输入路径都可用参数指定，见 `--help`。没有放在 `--game-root/json` 下的旧客户端任务目录用 `--snapshot 版本=目录` 追加。

父仓库还提供 `agent/evals/endfield-mainline.mjs RELEASES_DIR [REPORT]`：用实际 CorpusStore 运行玩家问法，读取所有梗概以及最新进程的任务原文，并核对各版本的进程与角色任务。
