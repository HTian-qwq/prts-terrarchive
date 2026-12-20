# prts-terrarchive

[中文](README.md) | [English](README.en.md)

PRTS.chat 为 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）提供的资料插件。
装好后，Agent 可以检索《明日方舟》和《明日方舟：终末地》的游戏原文、官方档案、社区审校 Wiki、
实体图鉴和活动时间线，并按「《篇章名》第 N 行」引用原文。

资料下载到本机后即可离线检索；需要语义检索时，还可以选用 PRTS.chat 的云端检索。

## 能做什么

- **检索两款游戏的资料**：剧情原文、干员档案、语音、模组、密录、终末地任务与档案、自建 Wiki，一个工具同时查。
- **按原文行号阅读**：按关卡代号（如 `15-17`）、密录名、角色名或活动名直接打开，可连续读完整个活动或任务；剧情阅读器可在原文与已安装的官方语言间切换，说话人同步切换。
- **查活动时间线**：检索 PRTS Wiki《泰拉年表》，角色别名会自动展开。
- **官方多语言对照**：终末地查官方中、英、日、韩等 14 种语言的原文与名称；明日方舟目前支持官方剧情的中、英、日、韩、繁。
- **云端检索（可选）**：用自然语言查 PRTS.chat 的图谱、档案、原文与 Wiki，结果可回到本地原文核对。
- **皮肤**：Harness 默认、PRTS Agent、Endfield AIC（含终末地 3D 地图）、莱茵生命资料馆（3D 调查工作区）。

## 安装

需要 DSH **0.2.0** 及以上。Web 版另需 Node.js **22.19** 及以上。

### 桌面版（推荐）

1. 打开左侧 **插件** → 右上角 **＋ 添加插件**。
2. 在「包名或地址」里填（只填包名，不要填安装命令）：

   ```text
   prts-terrarchive@0.4.0
   ```

3. 安装源按网络选「npm 官方源」或「中国大陆镜像源」，点 **安装**，再点 **立即启用**。

> **为什么要写版本号？** DSH 桌面版默认只安装发布满 24 小时的版本，只填 `prts-terrarchive`
> 可能预览显示新版、实际装上旧版。写上版本号最稳妥；装好后可在插件详情里核对版本。

也可以填 GitHub 地址 `https://github.com/HTian-qwq/prts-terrarchive.git`，或本机插件目录 / `.tgz` 的绝对路径。
安装源设置只对 npm 生效，对 GitHub 地址无效。

**升级**：桌面版不会自动更新插件。在插件详情里卸载，再按上面步骤填新版本号重新安装即可；已下载的资料和会话不受影响。

### Web 版

```bash
dsh plugin --profile web add prts-terrarchive@0.4.0
```

然后重启 `dsh web`。卸载用 `dsh plugin --profile web remove prts-terrarchive`。

从源码安装：

```bash
git clone https://github.com/HTian-qwq/prts-terrarchive.git
cd prts-terrarchive
node bin/install.js web
```

Windows 下需要能找到 `dsh.cmd`（也可用环境变量 `DSH` 指定其绝对路径），插件目录不要包含 `% ! & | < > ^ "` 等字符。

### 免安装便携版

[PRTS Portable](https://github.com/HTian-qwq/prts-terrarchive-portable) 已预装插件和完整资料，解压即用。

## 第一次使用

1. 重启 DSH（桌面版或 `dsh web`）。
2. 打开 **设置 → PRTS 语料**，在「版本管理」里下载资料；顺便选一个皮肤。
   - 只想查一款游戏时，可在「启用游戏」里只保留它，下载量更小。之后再启用另一款，点「更新」会补齐缺的包。
   - 明日方舟官方剧情多语言是独立可选附件；需要多语言对照时，在「资料库」卡片单独下载，不影响基础资料。
3. 新建会话，顶部模式选 **PRTS 模式**。
4. 直接提问，例如「陈千语的干员档案里提到了什么」「凯尔希参加过哪些活动」。

资料还没下载时也能进 PRTS 模式，调用本地工具会提示你先去设置页下载。

## 工具一览

| 工具 | 用途 |
| --- | --- |
| `corpus_search` | 在本地资料里搜关键词或原句，可按游戏、资料类型、角色、活动、说话人等过滤 |
| `corpus_read` | 按关卡、角色资料、活动、任务或搜索结果里的标题读取原文，带行号 |
| `corpus_i18n` | 官方多语言原文与名称对照（终末地；明日方舟第一版覆盖剧情） |
| `timeline_search` | 检索活动时间线（《泰拉年表》），可反查出处 |
| `corpus_navigate` | 终末地主线目录与「最新主线」定位 |
| `investigation_open` / `investigation_update` / `investigation_stage` / `investigation_publish` / `investigation_get` | 调查板：建板、整理线索与关系、把资料放进证据盒、发布调查报告、查看已有的板 |
| `cite_sources` | 登记本轮回答实际用到的资料，显示在侧栏的「回答依据」里 |
| `cloud_search` / `cloud_inspect` | PRTS.chat 云端检索与结果复查（可选） |
| `web_search` / `web_fetch` | DSH 自带的网页搜索与读取 |

PRTS 模式在 DSH **标准模式**的全部能力（终端、文件、子 Agent 等）之上加入这些工具。
想把它们加进自己的模式，可以在创造模式里说「保留标准模式全部能力，再加上 PRTS 检索工具」，
详见 [组合说明](skills/prts-composition/SKILL.md)。

每个工具的完整参数、资料类型、分页与引用规则见 **[工具参考](docs/tools.md)**。

### 常见问法怎么查

```text
凯尔希参加过哪些活动？
  → corpus_search({ resource_types: ["character_wiki"], character_names: ["凯尔希"], wiki_sections: ["相关活动"] })

凯尔希在《孤星》里做了什么？
  → corpus_search({ resource_types: ["story_wiki"], activity_names: ["孤星"], wiki_sections: ["角色剧情概括"], query: "凯尔希" })

某人亲口说过什么？
  → corpus_search({ speakers: ["阿米娅"], query: "博士" })

读 15-17 的剧情：
  → corpus_read({ stage_code: "15-17" })

1102 年发生了什么？
  → timeline_search({ year_start: 1102, year_end: 1102 })
```

Agent 会通过内置的 `prts-retrieval` 技能自己选用这些组合，一般不需要你手写。

### 侧栏

PRTS 模式的会话头部有资料入口，在右侧栏打开（所有皮肤都可用）：

- **检索 / 阅读**：直接搜原句，点结果打开原文并定位到那一行。
- **资料浏览**：按剧情顺序浏览全部资料，明日方舟按章节与活动，终末地按主线进程、任务与游戏内分类；可以连续阅读一整个任务。
- **调查工作台**：本轮的回答依据，以及证据盒里「关键 / 相关 / 已读」的资料和待整理数。

## 设置

在 **设置 → PRTS 语料** 里修改，立即生效。常用项：

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| 界面皮肤 | Harness 默认 | `harness` / `prts-agent` / `endfield-aic` / `rhine-lab` |
| 启用游戏 | 两款都启用 | 决定检索范围和需要下载的资料包 |
| 云端检索 | PRTS 模式下开启 | 关闭后只用本地资料 |
| 云端令牌 | 空 | 留空时自动使用匿名会话，无需注册 |
| 下载源顺序 | ModelScope 优先，PRTS.chat 备用 | |

全部配置项见 [开发与配置说明](docs/development.md#配置项)。配置保存在 `$DSH_HOME/prts-corpus.json`，
资料保存在 `$DSH_HOME/prts-corpus/releases`。

**云端检索额度**：匿名使用，不需要账号。当前每个网络地址每分钟最多 6 次、每天最多 300 次搜索，
额度会根据服务负载调整。

## 皮肤

- **Harness 默认**：不改动 DSH 外观。
- **PRTS Agent**：PRTS 终端风格。
- **Endfield AIC**：终末地终端风格，带 3D 地图。模型与贴图随插件安装，无需另外下载。
- **莱茵生命资料馆**：3D 调查工作区，有检索阵列、调查板、证据盒和档案架，Agent 会把线索和报告整理到调查板上。
  调查板工具在所有皮肤下都可用，这个皮肤提供的是 3D 的查看与编辑界面；切换皮肤不需要新建会话，已保存的线索不会丢。
  使用方法见 [资料馆说明](docs/rhine-lab.md)。

## 常见问题

**调用工具提示资料未安装**：到「设置 → PRTS 语料」下载资料。

**提示 `PACKAGE_VERSION_MISMATCH`**：检索途中资料刚好更新了。重新搜索一次即可，旧的翻页位置会失效。

**插件详情里的版本比预期旧**：见上面「为什么要写版本号」，卸载后填带版本号的包名重装。

**内存占用**：启动时只加载资料目录，正文按需解压并有缓存上限。查询结束后系统显示的内存不会立刻回落，这是 Node.js 的正常行为。

**云端检索返回 429 / 繁忙**：额度用完或服务繁忙，稍后再试；本地工具不受影响。

## 开发

```bash
npm ci
npm run check   # 语法检查
npm test        # 全量测试；需要本地资料的用例在没有资料时自动跳过
```

目录结构、配置分层、兼容性记录和莱茵资料馆的开发预览见 [开发与配置说明](docs/development.md)。

## 数据来源与许可

- 自建 Wiki 来自 [littlepangding/arknights_lore_wiki](https://github.com/littlepangding/arknights_lore_wiki)；
  时间线来自 [PRTS Wiki《泰拉年表》](https://prts.wiki/w/%E6%B3%B0%E6%8B%89%E5%B9%B4%E8%A1%A8)。
- 插件代码与文档采用 [MIT License](LICENSE)。
- 游戏相关的名称、图像、模型、贴图与数据不属于 MIT 授权，权利归各自权利人所有；
  终末地皮肤附带的资源范围见 [GAME_ASSETS.md](GAME_ASSETS.md)。
- 资料包不随仓库分发，下载后适用 [明日方舟资料集](https://modelscope.cn/datasets/HTiantian/prts-agent-corpus-arknights)
  与 [终末地资料集](https://modelscope.cn/datasets/HTiantian/prts-agent-corpus-endfield) 页面上的许可与使用条款。

本项目为非官方社区项目，与游戏开发商、发行商没有隶属或背书关系。详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
