#!/usr/bin/env python3
"""Build the Endfield main-story catalog from game data alone; standard library only.

Chapters, processes, member missions and their order come from the game's own chapter table
(resources/endfield-episodes.json, written by bin/extract-endfield-episodes.py). The public version
each process and each character story belongs to is derived, not typed in:

  version titles    the check-in activity before each version names the version it announces
  version starts    the open time of that version's guide activities (their prefab carries V<a>d<b>)
  main story        a version guide's stage "完成主线任务：第二章 - 进程Ⅲ - …" names the process the
                    version brings; mission snapshots of every exported client bound the rest
                    (a process is no older than the first client that has its missions)
  character story   the open time of the character's guide (CharacterGuide_<name>_mission_time)

Every derived value carries its evidence and a status; a value that the data only bounds is marked
derived and lists the versions it could be.

  python3 -B bin/build-mainline-catalog.py
"""
from __future__ import annotations
import argparse
from datetime import datetime
import json
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
# The first public version has no announcing check-in, so its title is not in the tables.
FIRST_VERSION = ('1.0', '零号委托')
ROMAN = {'Ⅰ': 1, 'Ⅱ': 2, 'Ⅲ': 3, 'Ⅳ': 4, 'Ⅴ': 5, 'Ⅵ': 6, 'Ⅶ': 7, 'Ⅷ': 8, 'Ⅸ': 9, 'Ⅹ': 10, 'Ⅺ': 11, 'Ⅻ': 12}
CHINESE = {'一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10}


def load(path: Path):
    return json.loads(path.read_text(encoding='utf-8'))


def normalized(text: str) -> str:
    return re.sub(r'\s+', ' ', re.sub(r'<[^>]*>', '', text).replace('’', "'")).strip()


def natural(text: str):
    return [int(part) if part.isdigit() else part for part in re.split(r'(\d+)', text)]


def version_key(version: str):
    return tuple(int(part) for part in version.split('.'))


def roman_number(text: str) -> int | None:
    """进程Ⅷ / 进程VIII / 进程ⅦI (the tables mix the two alphabets)."""
    total, previous = 0, 0
    values = []
    for char in text.strip().upper():
        if char in ROMAN:
            values.append(ROMAN[char])
        elif char in 'IVX':
            values.append({'I': 1, 'V': 5, 'X': 10}[char])
        else:
            return None
    if not values:
        return None
    # mixed forms are additive in practice (ⅦI = 8); plain ASCII follows the subtractive rule
    if any(char in ROMAN for char in text):
        return sum(values)
    for value in reversed(values):
        total += -value if value < previous else value
        previous = max(previous, value)
    return total


def parse_time(text: str) -> datetime | None:
    try:
        return datetime.strptime(text, '%Y/%m/%d %H:%M:%S') if text else None
    except ValueError:
        return None


def stamp(value: datetime | None) -> str | None:
    return value.strftime('%Y-%m-%d %H:%M') + ' (UTC+8)' if value else None


def latest_version_dir(root: Path) -> str:
    names = [p.name for p in root.iterdir() if p.is_dir() and re.match(r'\d+\.\d+\.\d+', p.name)]
    build = lambda name: int(re.search(r'_(\d+)', name).group(1)) if re.search(r'_(\d+)', name) else 0
    return max(names, key=lambda name: (version_key(re.match(r'\d+\.\d+\.\d+', name).group(0)), build(name)))


def mission_snapshots(game_root: Path, extra: list[str]) -> dict[str, set[str]]:
    """Public version (major.minor of the client) → mission ids present in any export of that client."""
    result: dict[str, set[str]] = {}
    sources = [(re.match(r'(\d+\.\d+)', path.name).group(1), path / 'Data/Json/MissionRuntimeAsset')
               for path in sorted((game_root / 'json').iterdir()) if re.match(r'\d+\.\d+\.\d+', path.name)]
    for item in extra:
        version, _, folder = item.partition('=')
        sources.append((version, Path(folder)))
    for version, folder in sources:
        if folder.is_dir():
            ids = {p.stem for p in folder.glob('*.json') if not p.stem.endswith('_meta')}
            if ids:
                result.setdefault(version, set()).update(ids)
    return result


def build(game_root: Path, update_root: Path, episodes_path: Path, extra_snapshots: list[str], game_version: str | None) -> dict:
    game_version = game_version or latest_version_dir(game_root / 'tables')
    table = game_root / 'tables' / game_version / 'Table'
    runtime = game_root / 'json' / game_version / 'Data/Json/MissionRuntimeAsset'
    index_path = update_root / 'wiki_generation/export/task_index.json'
    tasks = load(index_path) if index_path.exists() else {}
    text = load(table / 'TextTable.json')
    languages = {lang: load(table / f'I18nTextTable_{lang}.json') for lang in ('CN', 'EN')}
    episode_file = load(episodes_path)
    gaps: list[str] = []
    if episode_file.get('source_game_version') != game_version:
        gaps.append(f"Chapter table was read from client {episode_file.get('source_game_version')}, tables from {game_version}; run bin/extract-endfield-episodes.py on the newer client.")

    def localized(key, lang='CN'):
        return normalized(languages[lang].get(str(text.get(key, {}).get('id')), ''))

    def text_of(field, lang='CN'):
        return normalized(languages[lang].get(str(field.get('id')), '')) if isinstance(field, dict) else ''

    # ---- missions of the current client
    metadata = {}
    for path in sorted(runtime.glob('*.json')):
        if path.stem.endswith('_meta'):
            continue
        raw = load(path)
        mid = raw.get('missionId')
        if not mid or path.stem != mid:
            continue
        key = raw.get('missionName', {}).get('key', '')
        exported = tasks.get(mid, {})
        metadata[mid] = {'id': mid, 'name': localized(key) or exported.get('name', ''), 'english_name': localized(key, 'EN'),
                         'mission_type': raw.get('missionType'), 'chapter_bitmask': raw.get('missionChapterBitmask'),
                         'char_id': raw.get('charId', ''), 'sort_id': raw.get('sortId'), 'source': str(path), 'name_key': key,
                         'export_type': exported.get('type'), 'export_series': exported.get('series'),
                         'export_level': exported.get('level'),
                         'has_local_story': bool(exported.get('fragments')) and exported.get('level') != 'skip',
                         'char_linked': bool(raw.get('charId')),
                         # A sub-mission can reuse its parent's name key: an alias, not a second named mission.
                         'name_alias_of': key[:-5] if key.endswith('_name') and key != mid + '_name' else None}

    # ---- public versions: titles, start times, windows
    activities = load(table / 'ActivityTable.json')
    time_ranges = load(table / 'TimeRangeTable.json')

    def opens(time_id) -> datetime | None:
        times = [parse_time(r.get('openTime', '')) for r in (time_ranges.get(time_id) or {}).get('timeRangeList') or []]
        return min((t for t in times if t), default=None)

    def closes(time_id) -> datetime | None:
        times = [parse_time(r.get('closeTime', '')) for r in (time_ranges.get(time_id) or {}).get('timeRangeList') or []]
        return max((t for t in times if t), default=None)

    versions = {FIRST_VERSION[0]: {'version': FIRST_VERSION[0], 'title': FIRST_VERSION[1], 'title_source': 'fixed: the first version has no announcing check-in in the tables',
                                   'start': None, 'start_source': None, 'evidence': []}}
    for activity_id, row in activities.items():
        match = re.fullmatch(r'activity_checkin_v(\d+)d(\d+)_end', activity_id)
        title = re.search(r'「(.+?)」版本即将开放', text_of(row.get('desc')))
        if match and title:
            version = f'{match.group(1)}.{int(match.group(2)) + 1}'
            versions[version] = {'version': version, 'title': title.group(1), 'title_source': f'ActivityTable.{activity_id}.desc',
                                 'start': closes(row.get('timeId')), 'start_source': f'TimeRangeTable.{row.get("timeId")} closeTime (the check-in before the version)',
                                 'evidence': [{'kind': 'game_table', 'table': 'ActivityTable', 'id': activity_id, 'claim': f'「{title.group(1)}」版本即将开放'}]}

    # version guides: the prefab is tagged with the version; a stage may name a main-story process
    guides = []
    guide_table = load(table / 'ActivityVersionGuideTable.json')
    stage_table = load(table / 'ActivityVersionGuideStageTable.json')
    process_pattern = re.compile(r'主线任务[：:]\s*第([一二三四五六七八九十]+)章\s*[-—–]\s*进程\s*([ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩⅪⅫIVX]+)\s*[-—–]\s*(\S.*)$')
    for guide_id, row in guide_table.items():
        tag = re.search(r'_[vV](\d+)d(\d+)$', row.get('prefabName', ''))
        opened = opens((activities.get(guide_id) or {}).get('timeId'))
        targets = []
        for stage in (stage_table.get(guide_id) or {}).get('stageList', []):
            desc = text_of(stage.get('desc')) or (stage.get('desc') or {}).get('text', '')
            found = process_pattern.search(desc)
            if found:
                targets.append({'chapter': CHINESE.get(found.group(1)), 'process': roman_number(found.group(2)), 'text': desc})
        guides.append({'id': guide_id, 'prefab': row.get('prefabName', ''), 'name': text_of((activities.get(guide_id) or {}).get('name')),
                       'version': f'{tag.group(1)}.{tag.group(2)}' if tag else None, 'opens': opened, 'targets': targets})
    for version, row in versions.items():   # a version starts when its own guides open; the check-in closes a little later
        tagged = [g for g in guides if g['version'] == version and g['opens']]
        if tagged:
            first = min(tagged, key=lambda g: g['opens'])
            row['start'], row['start_source'] = first['opens'], f'TimeRangeTable open time of version guide {first["id"]} ({first["prefab"]})'
    ordered_versions = sorted(versions, key=version_key)

    def version_at(moment: datetime | None) -> str | None:
        if moment is None:
            return None
        current = ordered_versions[0]
        for version in ordered_versions[1:]:
            if versions[version]['start'] and moment >= versions[version]['start']:
                current = version
        return current

    for guide in guides:   # an untagged guide belongs to the version whose window holds its opening
        guide['version_source'] = 'prefab tag' if guide['version'] else 'open time'
        guide['version'] = guide['version'] or version_at(guide['opens'])

    # ---- mission snapshots: the first exported client that has each mission
    snapshots = mission_snapshots(game_root, extra_snapshots)
    snapshot_versions = sorted(snapshots, key=version_key)

    def first_seen(mission_ids) -> tuple[str | None, str | None]:
        """(the newest snapshot without any of them, the oldest snapshot with one of them)."""
        present = [v for v in snapshot_versions if any(m in snapshots[v] for m in mission_ids)]
        if not present:
            return None, None
        earlier = [v for v in snapshot_versions if version_key(v) < version_key(present[0])]
        return (earlier[-1] if earlier else None), present[0]

    # ---- the chapter table
    episodes = list(episode_file['episodes'])
    listed = {mid for e in episodes for mid in e['mission_ids']}
    # Character stories the table references but the extraction did not locate: rebuilt from the
    # missions' own character id (story-type missions of a character that no listed episode holds).
    derived = []
    for key in sorted(text):
        match = re.fullmatch(r'(chr_(\d+)_[a-z]+)_title', key)
        if not match or f'chr_{match.group(2)}_ep1_name' not in text:
            continue
        character = match.group(1)
        if any(e['id'].startswith(character + '_e') for e in episodes):
            continue
        members = sorted((m for m, row in metadata.items() if row['char_id'] == character and row['mission_type'] == 1 and m not in listed), key=natural)
        if members:
            derived.append({'id': f'{character}_e1', 'chapter_num_key': key, 'episode_name_key': f'chr_{match.group(2)}_ep1_name',
                            'episode_num_key': 'chr_ep_num1', 'entry_mission_id': '', 'type': 1, 'mission_logic_type': 1, 'priority': 0,
                            'mission_ids': members, 'bundle': None, 'derived': True})
    unresolved_count = len(episode_file.get('unresolved_table_entries') or [])
    if derived or unresolved_count:
        gaps.append(f'{unresolved_count} chapter-table entr{"y was" if unresolved_count == 1 else "ies were"} not located in the client bundles; '
                    f'{len(derived)} character stor{"y is" if len(derived) == 1 else "ies are"} rebuilt from mission character ids instead '
                    f'({", ".join(e["id"] for e in derived) or "none"}): membership by charId and missionType, order by mission id.')
    for key in text:
        match = re.fullmatch(r'ep(\d+)_name', key)
        if match and not any(e['id'] == f'main_e{match.group(1)}' for e in episodes):
            raise SystemExit(f'{key} exists in TextTable but main_e{match.group(1)} is not in {episodes_path.name}: '
                             'run bin/extract-endfield-episodes.py --discover on this client first')
    episodes += derived

    def mission_rows(episode):
        rows = []
        for position, mid in enumerate(episode['mission_ids'], 1):
            row = metadata.get(mid)
            if not row:
                continue    # listed by the table, absent from this client's missions
            _, seen = first_seen([mid])
            rows.append({'id': mid, 'name': row['name'], 'english_name': row['english_name'], 'order': position,
                         'order_source': 'derived:mission-id' if episode.get('derived') else 'game:ChapterTable.missionIdList',
                         'has_local_story': row['has_local_story'], 'first_client': seen})
        return rows

    def asset_evidence(episode, claim):
        if episode.get('derived'):
            return [{'kind': 'derived', 'claim': 'character story rebuilt from MissionRuntimeAsset charId and missionType; the table entry was not located'}]
        return [{'kind': 'game_asset', 'asset': f"{episode_file['asset_dir']}/episode/{episode['id']}.asset", 'bundle': episode['bundle'],
                 'client': episode_file.get('source_game_version'), 'claim': claim}]

    # ---- main story: chapters in table order
    main = sorted((e for e in episodes if e['type'] == 0), key=lambda e: natural(e['id']))
    chapters = []
    for ordinal, episode in enumerate(main, 1):
        chapter_number = int(re.search(r'\d+', episode['chapter_num_key']).group(0))
        process_number = int(re.search(r'\d+', episode['episode_num_key']).group(0))
        process_label = localized(episode['episode_num_key'])
        missions = mission_rows(episode)
        series = list(dict.fromkeys(metadata[m['id']]['export_series'] for m in missions if metadata[m['id']]['export_series']))
        summaries = list(dict.fromkeys(t['series_name'] for sid in series for t in tasks.values()
                                       if t.get('series') == sid and t.get('series_name')))
        title = localized(episode['episode_name_key'])
        title_en = localized(episode['episode_name_key'], 'EN')
        chapter_label = localized(episode['chapter_num_key'])
        rows = [metadata[m['id']] for m in missions]
        chapters.append({
            'id': f'chapter{chapter_number}-process{process_number}', 'episode_id': episode['id'], 'title': title,
            'aliases': list(dict.fromkeys(x for x in [title_en, chapter_label if not process_label else '', *summaries] if x)),
            'title_status': 'game_text', 'title_en': title_en, 'chapter_number': chapter_number,
            'chapter_label': chapter_label, 'chapter_title': localized(f'chapter{chapter_number}_name'),
            'process_number': process_number if process_label else None, 'process_label': process_label, 'order': ordinal,
            'collection_names': list(dict.fromkeys(m['name'] for m in missions if m['has_local_story'] and m['name'])),
            'summary_title': summaries[0] + ' · 剧情总结' if summaries else '', 'summary_titles': [name + ' · 剧情总结' for name in summaries],
            'summary_series': series, 'mission_metadata': rows,
            'classification': {'basis': 'MissionRuntimeAsset.missionType',
                               'game_mission_types': sorted({r['mission_type'] for r in rows if r['mission_type'] is not None}),
                               'export_types': sorted({r['export_type'] for r in rows if r['export_type']}),
                               'char_linked_mission_ids': [r['id'] for r in rows if r['char_linked']]},
            'collection_order': 'official_table_order',
            'summary_coverage_note': 'Exported series summaries: one series may cover several processes; one process may use several series.',
            'version': None, 'missions': missions, 'unresolved_missions': [], 'mission_order_status': 'official_table_order',
            'classification_source': 'MissionRuntimeAsset.missionType; export_type/series are separate ID-pattern grouping metadata',
            'evidence': asset_evidence(episode, 'chapter number, process number, process name and member missions in order')})

    # A generated summary is named after its series' first mission; when that mission belongs to another
    # process the bare name must not be an alias of this one (the summary title itself stays).
    for chapter in chapters:
        elsewhere = {name for other in chapters if other is not chapter for name in other['collection_names']}
        chapter['aliases'] = [a for a in chapter['aliases'] if a in chapter['collection_names'] or a not in elsewhere]

    # ---- which version brought each process: bounds from snapshots, anchors from guides, order in between
    index_of = {v: i for i, v in enumerate(ordered_versions)}
    bounds = []
    for chapter in chapters:
        before, seen = first_seen([m['id'] for m in chapter['missions']])
        low = index_of[before] + 1 if before in index_of else 0
        high = index_of[seen] if seen in index_of else len(ordered_versions) - 1
        bounds.append({'low': low, 'high': high, 'absent_in': before, 'first_client': seen, 'anchor': None})
    by_number = {(c['chapter_number'], c['process_number']): i for i, c in enumerate(chapters)}
    anchor_checks = []
    for guide in guides:
        for target in guide['targets']:
            position = by_number.get((target['chapter'], target['process']))
            if position is None or guide['version'] not in index_of:
                continue
            slot, at = bounds[position], index_of[guide['version']]
            agrees = slot['low'] <= at <= slot['high']
            anchor_checks.append({'guide': guide['id'], 'version': guide['version'], 'chapter_id': chapters[position]['id'],
                                  'within_snapshot_bounds': agrees})
            if agrees and (slot['anchor'] is None or at < index_of[slot['anchor']['version']]):
                slot['anchor'] = {'version': guide['version'], 'guide': guide['id'], 'prefab': guide['prefab'], 'name': guide['name'],
                                  'version_source': guide['version_source'], 'opens': stamp(guide['opens']), 'stage': target['text']}
    for slot in bounds:
        if slot['anchor']:
            slot['low'] = slot['high'] = index_of[slot['anchor']['version']]
    for i in range(1, len(bounds)):                      # processes open in order
        bounds[i]['low'] = max(bounds[i]['low'], bounds[i - 1]['low'])
    for i in range(len(bounds) - 2, -1, -1):
        bounds[i]['high'] = min(bounds[i]['high'], bounds[i + 1]['high'])
    # a version whose guides name no main-story process brings none (holds wherever snapshots can check it)
    guided = {v: [g for g in guides if g['version'] == v and g['version_source'] == 'prefab tag'] for v in ordered_versions}
    silent = {v for v, rows in guided.items() if rows and not any(g['targets'] for g in rows)}
    for chapter, slot in zip(chapters, bounds):
        candidates = ordered_versions[slot['low']:slot['high'] + 1] or [ordered_versions[min(slot['low'], len(ordered_versions) - 1)]]
        evidence = []
        if slot['first_client']:
            evidence.append({'kind': 'mission_snapshots', 'claim': f"missions first present in client {slot['first_client']}"
                             + (f", absent from client {slot['absent_in']}" if slot['absent_in'] else ' (the oldest client exported)')})
        if slot['anchor']:
            a = slot['anchor']
            evidence.append({'kind': 'version_guide', 'table': 'ActivityVersionGuideStageTable', 'id': a['guide'], 'prefab': a['prefab'],
                             'opens': a['opens'], 'claim': f"{a['name']}（{a['version']}，by {a['version_source']}）：{a['stage']}"})
            status = 'game_data'
        elif len(candidates) == 1:
            evidence.append({'kind': 'order', 'claim': 'bounded to one version by the neighbouring processes and the mission snapshots'})
            status = 'game_data'
        else:
            kept = [v for v in candidates if v not in silent] or candidates
            evidence.append({'kind': 'derivation', 'claim': f"the data bounds this process to {' / '.join(candidates)}; "
                             + (f"the guides of {' / '.join(v for v in candidates if v in silent)} name no main-story process" if len(kept) < len(candidates) else 'the earliest is taken')})
            candidates, status = [kept[0]], 'derived'
            chapter['version_candidates'] = ordered_versions[slot['low']:slot['high'] + 1]
        chapter['version'] = candidates[0]
        chapter['version_title'] = versions[candidates[0]]['title']
        chapter['version_mapping_status'] = status
        chapter['version_evidence'] = evidence

    # ---- character stories
    characters = []
    for episode in (e for e in episodes if e['type'] != 0):
        character = re.fullmatch(r'(chr_\d+_([a-z]+))_e(\d+)', episode['id'])
        name = character.group(2) if character else ''
        time_id = f'CharacterGuide_{name}_mission_time'
        opened = opens(time_id)
        missions = mission_rows(episode)
        before, seen = first_seen([m['id'] for m in missions])
        evidence = []
        if opened:
            version, status = version_at(opened), 'game_data'
            evidence.append({'kind': 'game_table', 'table': 'TimeRangeTable', 'id': time_id, 'claim': f'character story opens {stamp(opened)}'})
        else:
            version, status = seen, 'derived'
        if seen:
            evidence.append({'kind': 'mission_snapshots', 'claim': f'missions first present in client {seen}' + (f', absent from client {before}' if before else '')})
        characters.append({
            'id': episode['id'], 'character_id': character.group(1) if character else '', 'title': localized(episode['chapter_num_key']),
            'episode_label': localized(episode['episode_num_key']), 'episode_title': localized(episode['episode_name_key']),
            'title_en': localized(episode['chapter_num_key'], 'EN'), 'episode_title_en': localized(episode['episode_name_key'], 'EN'),
            'collection_names': list(dict.fromkeys(m['name'] for m in missions if m['has_local_story'] and m['name'])),
            'missions': missions, 'opens': stamp(opened), 'version': version, 'version_title': versions[version]['title'] if version in versions else None,
            'version_mapping_status': status, 'version_evidence': evidence,
            'source': 'derived' if episode.get('derived') else 'game_asset',
            'evidence': asset_evidence(episode, 'character, story title and member missions in order')})
    characters.sort(key=lambda row: (version_key(row['version']) if row['version'] else (99,), row['opens'] or '', natural(row['id'])))

    # ---- versions
    rows = []
    for version in ordered_versions:
        row = versions[version]
        new_chapters = [c['id'] for c in chapters if c['version'] == version]
        statuses = {c['version_mapping_status'] for c in chapters if c['version'] == version}
        evidence = list(row['evidence'])
        if not new_chapters:
            status = 'no_new_main_process'
            later = [v for v in snapshot_versions if version_key(v) >= version_key(version)]
            evidence.append({'kind': 'derivation', 'claim': 'no process is bounded to this version'
                             + ('; its guides name no main-story process' if version in silent else '')
                             + (f'; client {later[0]} adds no process over the previous exported client' if later and later[0] == version else '')})
        else:
            status = 'derived' if 'derived' in statuses else 'game_data'
        rows.append({'version': version, 'title': row['title'], 'title_source': row['title_source'],
                     'starts': stamp(row['start']), 'start_source': row['start_source'],
                     'chapter_ids': new_chapters, 'chapter_ids_semantics': 'main-story processes this version brought, not cumulative availability',
                     'character_episode_ids': [c['id'] for c in characters if c['version'] == version],
                     'mapping_status': status, 'evidence': evidence})

    relevant = {m['id'] for c in chapters for m in c['missions']} | {m['id'] for c in characters for m in c['missions']}
    relevant.update(mid for mid, row in metadata.items() if re.fullmatch(r'e\d+', row['export_series'] or ''))
    return {'schema_version': 2, 'source_game_version': game_version, 'versions': rows, 'chapters': chapters,
            'character_episodes': characters,
            'mission_metadata': [metadata[mid] for mid in sorted(relevant)],
            'ordering_note': 'Chapters, processes and the missions inside them follow the game\'s chapter table (ChapterTable → episode missionIdList). Fragment order inside a mission is not established.',
            'classification_note': 'Original mission_type is independent of export_type/series. c27 has mission_type=0 and char_id=chr_0027_tangtang despite export_type=c; the chapter table lists c27 inside Chapter II Process III. missionChapterBitmask marks the chapter (1, 2, 4 → chapters 1, 2, 3), not the process.',
            'version_derivation': {'snapshot_clients': {v: len(snapshots[v]) for v in snapshot_versions},
                                   'guides': [{'id': g['id'], 'prefab': g['prefab'], 'name': g['name'], 'version': g['version'],
                                               'version_source': g['version_source'], 'opens': stamp(g['opens']),
                                               'main_story_stages': [t['text'] for t in g['targets']]} for g in guides],
                                   'guide_checks': anchor_checks,
                                   'versions_whose_guides_name_no_process': sorted(silent, key=version_key)},
            'sources': {'chapter_table': str(episodes_path), 'task_index': str(index_path), 'mission_runtime_directory': str(runtime),
                        'text_table': str(table / 'TextTable.json'), 'i18n_cn': str(table / 'I18nTextTable_CN.json'),
                        'i18n_en': str(table / 'I18nTextTable_EN.json'), 'activity_table': str(table / 'ActivityTable.json'),
                        'time_range_table': str(table / 'TimeRangeTable.json'),
                        'version_guide_tables': str(table / 'ActivityVersionGuideStageTable.json'),
                        'mission_snapshots': str(game_root / 'json'), 'extra_snapshots': extra_snapshots},
            'gaps': gaps}


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--game-root', type=Path, default=Path('/home/cloudstack/sda/endfieldgamedata'))
    parser.add_argument('--game-version', help='tables/json folder to read; the newest by default')
    parser.add_argument('--update-root', type=Path, help='the data update whose task index says which missions have story text; '
                        'var/data_updates/endfield-<version> by default')
    parser.add_argument('--episodes', type=Path, default=ROOT / 'resources/endfield-episodes.json')
    parser.add_argument('--snapshot', action='append', default=None, metavar='VERSION=DIR',
                        help='a MissionRuntimeAsset folder of a client not under --game-root/json (repeatable)')
    parser.add_argument('--output', type=Path, default=ROOT / 'resources/endfield-mainline.json')
    args = parser.parse_args()
    version = args.game_version or latest_version_dir(args.game_root / 'tables')
    update_root = args.update_root or ROOT.parent / 'var/data_updates' / f"endfield-{version.replace('_', '-')}"
    extra = args.snapshot if args.snapshot is not None else [
        item for item in ['1.1=/home/cloudstack/ai-data/enfielddata/公测数据/Table1.1/Json/MissionRuntimeAsset']
        if Path(item.partition('=')[2]).is_dir()]
    result = build(args.game_root, update_root, args.episodes, extra, version)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(json.dumps({'output': str(args.output), 'client': result['source_game_version'], 'processes': len(result['chapters']),
                      'character_stories': len(result['character_episodes']),
                      'missions': sum(len(c['missions']) for c in result['chapters']),
                      'versions': {v['version']: [len(v['chapter_ids']), len(v['character_episode_ids']), v['mapping_status']] for v in result['versions']},
                      'gaps': len(result['gaps'])}, ensure_ascii=False))


if __name__ == '__main__':
    main()
