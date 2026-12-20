# prts-terrarchive

[中文](README.md) | [English](README.en.md)

A corpus plugin from PRTS.chat for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH).
It lets the Agent search the game text, official archives, community-reviewed wiki, entity profiles and
activity timeline of *Arknights* and *Arknights: Endfield*, and cite sources as “《Title》 line N”.

The corpus is downloaded once and searched offline. Optional PRTS.chat cloud retrieval adds natural-language search.

## What you get

- **Search both games** — story text, operator profiles, voice lines, modules, records, Endfield missions and archives, and the reviewed wiki, through one tool.
- **Read with line numbers** — open a stage (e.g. `15-17`), an operator record, a character or an activity directly, or read a whole activity / mission in sequence. Story readers can switch between the source and any installed official language, including speaker names.
- **Activity timeline** — search the PRTS Wiki *Terra Timeline*, with character aliases expanded automatically.
- **Endfield localization** — official text and names in 14 languages.
- **Cloud retrieval (optional)** — natural-language search over PRTS.chat's graph, archives, story text and wiki, mapped back to local text for verification.
- **Skins** — Harness default, PRTS Agent, Endfield AIC (with a 3D map), and Rhine Lab Archive (a 3D investigation workspace).

## Install

Requires DSH **0.2.0** or later. The web edition also needs Node.js **22.19** or later.

### Desktop (recommended)

1. Open **Plugins** → **＋ Add plugin**.
2. Enter the package name with its version (the name only, not an install command):

   ```text
   prts-terrarchive@0.3.0
   ```

3. Pick the npm registry or the mainland China mirror, click **Install**, then **Enable**.

> **Why pin the version?** DSH desktop installs only versions published at least 24 hours ago by default,
> so a bare `prts-terrarchive` may preview the new version but install an older one. Check the version in the plugin details afterwards.

You can also enter `https://github.com/HTian-qwq/prts-terrarchive.git` or an absolute path to a plugin directory / `.tgz`.
The registry choice applies to npm only.

**Upgrading:** desktop does not update plugins automatically. Uninstall in the plugin details and install again with the new version.
Downloaded corpus data and sessions are kept.

### Web

```bash
dsh plugin --profile web add prts-terrarchive@0.3.0
```

Restart `dsh web`. Remove with `dsh plugin --profile web remove prts-terrarchive`.

From source:

```bash
git clone https://github.com/HTian-qwq/prts-terrarchive.git
cd prts-terrarchive
node bin/install.js web
```

On Windows, `dsh.cmd` must be on `PATH` (or set `DSH` to its absolute path), and the plugin path must not contain `% ! & | < > ^ "`.

### Portable

[PRTS Portable](https://github.com/HTian-qwq/prts-terrarchive-portable) ships with the plugin and the full corpus preinstalled.

## First run

1. Restart DSH (desktop or `dsh web`).
2. Open **Settings → PRTS Corpus**, download the corpus under *Version management*, and choose a skin.
   To search only one game, keep just that game under *Enabled games* for a smaller download; enabling the other later and clicking *Update* fetches the missing packs.
   Arknights official story translations are a separate optional attachment; download it from the *Datasets* card only if you need multilingual lookup.
3. Start a new session and pick **PRTS mode** in the mode selector.
4. Ask a question.

PRTS mode works before the corpus is installed; local tools will ask you to download it first.

## Tools

| Tool | Purpose |
| --- | --- |
| `corpus_search` | Search local text by keyword or phrase, filtered by game, resource type, character, activity, speaker, etc. |
| `corpus_read` | Read with line numbers by stage, character material, activity, mission or search-result title |
| `corpus_i18n` | Official multilingual lookup (Endfield; Arknights story scripts in v1) |
| `timeline_search` | Activity timeline search and source lookup |
| `corpus_navigate` | Endfield main-story directory and “latest main story” lookup |
| `investigation_open` / `investigation_update` / `investigation_stage` / `investigation_publish` / `investigation_get` | Investigation boards: open a board, organise clues and relations, put material in the evidence box, publish a report, list boards |
| `cite_sources` | Record the material an answer actually used, shown under “Sources” in the side panel |
| `cloud_search` / `cloud_inspect` | Optional PRTS.chat cloud retrieval and result inspection |
| `web_search` / `web_fetch` | DSH built-in web tools |

PRTS mode adds these on top of everything in DSH's **standard mode**. To add them to your own mode, ask in creation mode,
or see the [composition guide](skills/prts-composition/SKILL.md).

The full parameter reference is in [docs/tools.md](docs/tools.md) (Chinese).

### Side panel

PRTS-mode sessions have an archive button in the session header that opens the right side panel (every skin):

- **Search / Read**: search for a phrase; a result opens the text at its line.
- **Browse**: the whole archive in story order — Arknights by chapter and event, Endfield by main-story process,
  mission and the game's own categories; a mission can be read as one text.
- **Workbench**: this turn's sources, and the evidence box's key / related / read material with what is left to file.

## Settings

Change them under **Settings → PRTS Corpus**; changes apply immediately.

| Setting | Default | Notes |
| --- | --- | --- |
| Skin | Harness default | `harness` / `prts-agent` / `endfield-aic` / `rhine-lab` |
| Enabled games | both | Search scope and which packs to download |
| Cloud retrieval | on in PRTS mode | Turn off to use local data only |
| Cloud token | empty | Leave empty for an anonymous session; no account needed |

Configuration is stored in `$DSH_HOME/prts-corpus.json`, the corpus in `$DSH_HOME/prts-corpus/releases`.
All options are listed in [docs/development.md](docs/development.md#配置项).

**Cloud allowance:** currently 6 searches per minute and 300 per day per network address; limits may change with load.

## Skins

- **Harness default** — leaves the DSH look unchanged.
- **PRTS Agent** — PRTS terminal style.
- **Endfield AIC** — Endfield terminal style with a 3D map; models and textures ship with the plugin.
- **Rhine Lab Archive** — a 3D workspace with a retrieval array, investigation boards, evidence inboxes and an archive rack.
  Investigation tools are available with every skin; this one adds the 3D view and editor. Switching skins keeps saved clues and reports. See the [workspace guide](docs/rhine-lab.md).

## Troubleshooting

- **“Corpus not installed”** — download it under Settings → PRTS Corpus.
- **`PACKAGE_VERSION_MISMATCH`** — the corpus was updated mid-search; search again.
- **Installed version is older than expected** — reinstall with a pinned version (see *Why pin the version?*).
- **Cloud returns 429 / busy** — allowance used up or service busy; retry later. Local tools are unaffected.

## Development

```bash
npm ci
npm run check
npm test
```

Directory layout, configuration layers, compatibility notes and the Rhine Lab preview are in [docs/development.md](docs/development.md).

## Data sources and license

- Reviewed wiki from [littlepangding/arknights_lore_wiki](https://github.com/littlepangding/arknights_lore_wiki);
  timeline from the [PRTS Wiki *Terra Timeline*](https://prts.wiki/w/%E6%B3%B0%E6%8B%89%E5%B9%B4%E8%A1%A8).
- Plugin code and documentation: [MIT License](LICENSE).
- Game names, images, models, textures and data are not covered by the MIT License and belong to their owners;
  see [GAME_ASSETS.md](GAME_ASSETS.md) for assets bundled with the Endfield skin.
- The corpus is not distributed with this repository; downloaded data is subject to the terms on the
  [Arknights dataset](https://modelscope.cn/datasets/HTiantian/prts-agent-corpus-arknights) and
  [Endfield dataset](https://modelscope.cn/datasets/HTiantian/prts-agent-corpus-endfield) pages.

This is an unofficial community project, not affiliated with or endorsed by the games' developers or publishers.
See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
