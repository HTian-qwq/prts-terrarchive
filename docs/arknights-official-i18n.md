# 明日方舟官方剧情多语言

`corpus_i18n` 支持 `game:"arknights"`，第一版覆盖官方剧情脚本（CN/EN/JP/KR/TC），不覆盖干员语音、档案、模组等 excel 表格资料。

## 数据来源与对齐

- 多语言数据来自 `ArknightsAssets/ArknightsGamedata` 的同一份快照，目录为 `cn/en/jp/kr/tw/gamedata/story`。
- 当前基准官方包仍以既有 CN 官方资料包为准；只有上游 CN 脚本清洗后与包内正文逐行一致（5,783 篇），才为同路径的 EN/JP/KR/TC 脚本建立映射。
- 使用与资料包相同的 `clean_story_script`。目标语言脚本可能带 `//脚步声` 等开发注释；原行数不一致时先过滤以 `//` 开头的注释行再比较，仍不一致就整篇不建立映射，不按文本相似度猜测。
- 中文行号是定位锚点。英文、日文等清洗后整行可能含说话人前缀（如 `Dobermann: How could this be...`）；整句查询可用 exact，片段查询使用 `match_mode:"literal"`。
- 缺少映射的文档返回 `unmapped_source`；有映射但某语言为空或未对齐时返回 `missing_localization`。两者都不表示可以自行补译。

## 当前验证结果（2026-12-20）

基准官方包有 5,899 篇剧情脚本、465,568 行：

| 语言 | 可映射文档 | 可映射正文行 | 上游缺文件文档 | 行数不一致文档 |
|---|---:|---:|---:|---:|
| EN | 5,416 | 430,083 | 343 | 24 |
| JP | 5,406 | 427,715 | 343 | 34 |
| KR | 5,411 | 429,549 | 343 | 29 |
| TC | 5,398 | 427,531 | 364 | 21 |

此外有 116 篇 CN 脚本在上游多语言仓库中不存在，整篇不建立映射。最终附件 `text_count` 为 431,196，可覆盖 5,422 篇有任一目标语言的文档。

## 构建

```bash
python agent/scripts/build_arknights_localization.py \
  --source-pack <base release>/official_game \
  --game-data-root <包含 cn/en/jp/kr/tw/gamedata/story 的目录> \
  --output <新的 official_game 包目录> \
  --languages EN,JP,KR,TC
python agent/scripts/build_arknights_optional_release.py \
  --base-release <base release> \
  --localized-pack <新的 official_game 包目录> \
  --output <新的 release 目录>
```

可选版本保持基准 `official_game` 包及其清单不变；多语言文件与元数据放在
`optional/arknights-story-i18n/`，有自己的 `optional-manifest.json` 和逐文件摘要。
因此基础资料下载量与普通版本相同，候选 release 不自动切换或发布。
目标脚本与基准包共用不可变资源，但可选清单和发布清单必须写成独立文件，
不能硬链接回基准包。

当前候选（2026-12-20）基础 release 为 281.8 MB，可选方舟剧情多语言附件另为
116.4 MB；附件压缩格式与解压后大小、哈希都以 `optional-manifest.json` 为准。

## 运行时

- 插件设置页的「资料库」卡片单独提供「下载可选附件」入口；未下载时 `corpus_i18n(game:"arknights")`
  返回 `unavailable`，普通检索、阅读和朗读不受影响。下载按 release 的 data_version 校验，
  文件写入当前 release 的 `official_game/localization/`，可选清单写入 `optional/`。
- 默认面板、莱茵皮肤和网站档案阅读器的剧情页会显示语言选择框；切换后逐行替换正文与说话人，
  中文行号仍作为定位锚点。缺译的行保留原文。
- 下载入口只从 PRTS.chat 读取可选清单并校验逐文件 SHA-256；目前不随 ModelScope 镜像分发。
- 方舟目录只保留 ID、文档/行号和按文档索引，不常驻完整目录对象。
- 语言字典只保留按目录顺序排列的译文数组；exact 索引在首次按原句查询时按需建立，literal 查询按需扫描。
- 对同一候选 release 的本地测量：四语言首次文档行查询约 5 秒，常驻 Node heap 约 335 MB；缓存后的同查询约 1 毫秒。该数字随 Node/机器和资料版本变化。
- 旧资料包没有附件或未下载可选附件时仍可搜索和阅读，`corpus_i18n` 返回 `unavailable`。
