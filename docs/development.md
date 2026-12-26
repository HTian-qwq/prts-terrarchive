# 开发与配置说明

面向插件开发者和需要细调部署的用户。普通使用请看 [README](../README.md)。

## 开发命令

```bash
npm ci
npm run build:runtime   # 依赖或构建入口变化后，更新随包交付的 YAML / Zod 运行时
npm run check:runtime   # 不用 node_modules，在隔离环境加载所有 Host 入口
npm run check           # 全部源码语法检查
npm test                # 全量测试；需要本地 data/releases 的用例在没有资料时自动跳过
git diff --check
```

`test/real-download.mjs` 会真实下载资料，不在默认测试集里。
`npm pack` / `npm publish` 会自动检查随包运行时版本，并在无 `node_modules` 的临时目录里加载所有 Host 入口，
缺少运行时依赖的包无法发布。

仓库和 npm 包已包含构建好的界面与运行时依赖，只安装插件或 `git pull` 更新时不需要 `npm ci`；改代码再构建时才需要。

### 莱茵生命资料馆开发预览

```bash
npm ci
npm run build:rhine
npm run preview:rhine        # 打开 http://127.0.0.1:4177
```

预览读取本地真实资料包，不连接 Agent。`PRTS_RHINE_RELEASES=/path/to/releases` 可指定资料目录；
`?rhineView=board` 直接打开证据白板。浏览器测试：`npm run test:rhine:browser`（需要 Playwright）。
交互规则见 [资料馆说明](rhine-lab.md) 与 [交互与资料分层](rhine-interaction-flow.md)。

## 目录结构

```text
src/
  index.js               插件入口：工具注册、配置装配、云端热重载
  tool-facade.js         插件与通用 MCP 共用的工具参数、检索范围、原文定位与返回格式
  search.js              corpus_search（候选预筛、扫描、签名游标分页）
  search-projection.js   搜索结果的模型可见文本
  read.js                corpus_read（单篇 / 活动 / 终末地任务连续阅读）
  timeline.js            timeline_search（别名展开、年份过滤、出处反查）
  navigation.js          corpus_navigate（终末地主线目录）
  browse.js              资料浏览目录（全部资料按游戏 / 分区 / 章节排列，剧情顺序上一篇 / 下一篇）
  store.js               资料包只读访问（1/2/3-gram 倒排、分片 LRU）
  wiki.js                Wiki 文档角色与字段解析
  entity-recognizer.js   实体别名 Aho-Corasick 自动机
  evidence-state.js      会话级证据状态（读取去重、可见性判断）
  cloud.js               云端客户端（匿名会话、静态令牌、限流）
  cloud-projection.js    云端结果的模型可见文本
  source-map.js          云端证据 → 本地篇章映射
  installer.js           资料下载（双源回退、SHA-256 校验、跨进程锁）
  state.js               配置分层与共享状态
  ui.js                  设置页 API 与静态资源
  skill.js               技能注册
lib/
  client.js              Web 客户端入口（皮肤生命周期、设置页）
  skins/                 公共样式与各皮肤样式
  endfield-map/          终末地地图资源（预压缩）
ui/rhine/                莱茵生命资料馆前端（Three.js + TypeScript + Vite）
ui/panel/                侧栏资料浏览 / 检索 / 阅读页，所有皮肤可用（npm run build:panel → lib/panel）
bin/
  install.js             本地安装器
  build-mainline-catalog.py  生成终末地主线目录 resources/endfield-mainline.json
  build-arknights-story-review.mjs  从 ArknightsGameData 的 story_review_table 生成活动上线时间与类型
                         resources/arknights-story-review.json；资料包换用新的 GameData 时一起重跑：
                         node bin/build-arknights-story-review.mjs <ArknightsGameData 目录>
contracts/               工具请求 / 响应 JSON Schema
skills/                  prts-retrieval / prts-investigation / prts-composition 技能
presets/                 PRTS 模式声明与旧版预设初始化
```

## 配置项

配置分三层，后者覆盖前者：内置默认值 ← `cordis.patch.yml` 行内配置 ← 用户文件 `$DSH_HOME/prts-corpus.json`（设置页写入，立即生效）。

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `uiSkin` | `harness` | `harness` / `prts-agent` / `endfield-aic` / `rhine-lab` |
| `enabledGames` | `["arknights","endfield"]` | 检索范围与需要下载的资料包；修改后新建会话才会装配对应技能说明 |
| `cloudEnabled` | 裸插件 `false`，PRTS 模式 `true` | 云端工具开关 |
| `cloudBaseUrl` | `https://prts.chat` | 云端地址（必须是 https，或只指向本机的 http） |
| `cloudToken` | 空 | 静态 Bearer 令牌；留空使用匿名会话 |
| `cloudGame` | `all` | `all` / `arknights` / `endfield` |
| `cloudUserId` | 空 | 匿名会话的稳定用户标识 |
| `cloudTimeoutMs` | `90000` | 云端请求超时（1000–600000） |
| `cloudMaxResponseBytes` | 32 MiB | 云端响应上限（1 KiB–64 MiB） |
| `downloadOrder` | `["modelscope","site"]` | 下载源顺序 |
| `downloadSiteBaseUrl` | `https://prts.chat` | 备用下载站点，只提供已校验文件的字节 |
| `cacheShards` | `24` | 正文分片缓存数量（1–128） |

几点说明：

- **信任源固定**：选哪个资料版本、文件清单和逐文件摘要都只认 `https://prts.chat`，不能通过配置改到其他站点。
  ModelScope 和备用站点只提供该版本的文件字节，写入前校验大小和 SHA-256。
- **令牌绑定服务源**：静态令牌保存时绑定协议、主机和端口，不会随地址配置变化发给其他站点。
  旧配置没有绑定信息时，在设置页重新输入一次令牌即可。
- **preset 里的 `enabledGames`**：如果在 preset 的 `prts-corpus.config.enabledGames` 设置范围，
  应同时传给相邻的 `prts-terrarchive/skill` entry；安装器生成的官方 PRTS 模式已自动保持一致。
- **版本切换**：读取或搜索途中资料版本变化时返回可重试的 `PACKAGE_VERSION_MISMATCH`；旧任务不会把旧版本的内容写进新版本缓存。
- **内存**：新版资料包带轻量目录，启动只建立定位和检索元数据，正文分片按需解压，数量受 `cacheShards` 限制。

### 实体提示

`prts-retrieval` 技能加载后，插件会按当前问题把命中的规范实体、所属游戏和相关的再旅者关系写入 DSH 动态上下文；
新问题的快照会替换旧的。工具调用标题会标明本地 / 云端以及检索的游戏范围。

## 安装细节

- **本地安装器**：`node bin/install.js web [插件目录或压缩包]`，省略第二个参数时使用当前目录。
  DSH 0.1.7 起由插件直接注册「PRTS 模式」，禁用或卸载插件时自动撤销；更早版本使用 `$DSH_HOME/.agent-presets/prts` 文件预设。
  新版不读取旧预设文件，若曾修改过，请在模式配置里手动迁移（旧文件保留）。
- **Portable 打包**：插件已放好时，`node bin/install.js web --preset-only` 只生成或迁移兼容预设，不调用 DSH CLI。
- **桌面版**的 `desktop` profile 由应用管理，不要对它运行 `node bin/install.js desktop` 或 `dsh plugin --profile desktop`。
- **资料位置**：官方 DSH 默认在 `$DSH_HOME/prts-corpus/releases`（Windows：`%USERPROFILE%\.dsh\prts-corpus\releases`）；
  Portable 的会话与设置在发行目录的 `userdata`，资料在 `corpus/releases`。
- **设置页分区**：「PRTS 语料」是独立分区，DSH 0.2.2 起带自定义导航图标，0.2.0 / 0.2.1 显示默认图标。

## 调查板存储

- **位置**：调查板保存在 DSH storageDomain 中。共享板库索引在 `prts_inv_library`，每块板单独一份记录（`prts_board_<hash>`），
  每个会话一份记录（`prts_inv_<hash>`）。默认 JSON 后端对应 `$DSH_HOME/storages` 下的同名文件。
- **多用户部署**：行内配置 `boardLibrary: scoped` 时，板库按会话归属分开，`'shared'`（默认）则所有会话共用一个板库。
- **无 Web 连接的宿主**：行内配置 `provideApi: true` 时，插件把与设置页相同的 UI API 发布为 Cordis 服务 `prtsCorpusApi`（`call(method, path, body, { signal })`），供服务端宿主自行选择对外暴露哪些路由（例如剧情浏览、检索、调查板读写）；该选项本身不对外提供任何接口。
  宿主需要提供 Cordis 服务 `prtsSessionScope`，其 `scopeOf(sessionId)` 同步返回会话的归属（如网站用户 ID）；服务出现之前调查工具不挂载。
  同一归属的会话共享板库，不同归属互相看不到，也不能按 board_id 读写对方的板。没有归属的会话拒绝访问调查记录，不会落进共享板库；
  会话第一次打开时的归属（只保存哈希）记在它的调查记录里，之后宿主给出的归属不同则拒绝访问。各归属的索引为 `prts_inv_library_<hash>`。
  同一 storageDomain 上的插件实例必须统一用共享或按归属，混用时启动报错。
- **单进程写入**：DSH 的存储后端假定每个 `$DSH_HOME` 只有一个进程写入（启动时把记录读进内存，后写覆盖先写）。
  调查板为所有会话共享，同一 `$DSH_HOME` 同时运行两个 DSH（例如 Web 与 CLI）时，一方的调查板修改可能被另一方覆盖。
  需要同时使用时请为它们分配不同的 `DSH_HOME`。
- **故障隔离**：
  - 板库索引里个别条目损坏时，打开时保留原记录（`damaged-<时间戳>` 键），按可读的条目重建索引，并重新扫描旧会话；
  - 旧会话的调查板迁入板库失败时，这块板暂留在会话里（Agent 仍能看到），会话照常加载，下次加载再迁；
  - 旧会话扫描失败只记日志，不影响会话准备上下文。
- **容量**：一块板的记录超过 32 MiB 时，先丢弃没有被现存线索引用到的已读片段正文（已读行号保留，仍可按行号引用），
  仍超限才拒绝写入。最多同时打开 32 块板的记录，闲置的会关闭，用到时重新打开。

## 兼容性

- 最低运行时：DSH `0.2.0-rc.1`（`package.json` 的 `engines.dsh`），Node.js 22.19。
- 已对照 DSH `0.2.1-rc.2` 源码核对工具注册、systemPrompt 上下文、连接层 Fetch 路由、技能、preset 与客户端模块协议。
  0.2.1 起精确 Fetch 路由只放行 owner 主体，桌面端需显式声明。
- 已对照 DSH `0.2.3-alpha.4` 源码核对上述接口，并在该源码上跑通全部依赖 `PRTS_DSH_SOURCE_DIR` 的测试（真实 Loader、Tools、SystemPrompt、Storage、WebServer 认证与宿主组件的四皮肤浏览器回归）；完整 Host 启动尚未在该版本上实机运行：
  - PRTS 工具只在 PRTS 模式（原生工具注册表）下加载，PTC 模式不包含它们。插件不再为 `run_code` 内的子调用写资料回执：
    自定义模式若把 PRTS 工具与 PTC 注册表组合，检索和阅读照常可用，来源登记（`cite_sources`、调查板引用）也不依赖回执；
    但由对话记录推导的界面（侧栏工作台的「本轮」资料、莱茵检索阵列）不会显示这些子调用返回的资料。
    旧版本已写入会话日志的回执仍可读取；
  - WebServer 自己完成路由准入并把 Peer 传给处理函数，旧版资源路径不再重复调用 `connection.admit`（0.2.3 中重复调用会抛错并返回 400）；
  - 「设置 → 内置插件」及 `@deepseek-ai/dsh-client-ui-settings-plugins` 已删除，插件只使用 `settings.section`；
  - DSH 0.2.3 要求 Node.js `^24.22.3 || >=26.13.1`，并改为 React 19；
  - 新版 slot 输出外多了 `[data-slot-item]` / `[data-slot-children]` / `[data-slot-factory]` 包裹层；皮肤回归测试已在新版宿主组件上通过。
- 在宿主源码上运行兼容测试：先在 DSH 检出里 `pnpm install`，再设置 `PRTS_DSH_SOURCE_DIR=<DSH 检出>` 与 `PRTS_PLAYWRIGHT_MODULE=<playwright 入口>` 运行 `npm test`；测试夹具同时支持 0.2.2 与 0.2.3 的源码布局。
- 历史上在 DSH `0.1.2-alpha.1` / `alpha.2`（web）做过真机验证，并针对 `0.1.7-rc.2` 用真实 Cordis、Tools、SystemPrompt、Storage 与官方网页工具验证过作用域、工具回执、调查恢复与服务释放；四种皮肤做过浏览器回归。
- 当前版本的完整 Host 启动与 Windows Electron 实机端到端验证仍待完成。
- 插件依赖宿主内部接口（`ctx.tools`、`system-prompt/assemble`、Connection Fetch、agent 预设、客户端 slots / theme）。
  DSH 大版本升级后，请按「安装 → 重启 → 设置页 → PRTS 模式 → 资料工具 → 网页工具 → 皮肤 → 资料版本切换」走一遍冒烟。
- 旧版自定义部署若关闭 `includeUserRoot` 且没有其他 `trust: user` 的预设目录，插件不会写入预设；需先启用用户预设功能。
