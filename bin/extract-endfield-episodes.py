#!/usr/bin/env python3
"""Extract the game's own chapter table (ChapterTable + its episode assets) from an installed client.

The table lists every "episode" the mission log shows: a main-story process (main_eN: chapter number,
process number, process name, member missions in order) or a character story (chr_NNNN_name_eN).
It lives in Unity bundles, not in the exported tables, so this reads the bundles directly:

  assets/beyond/dynamicassets/gameplay/mission/chaptertable.asset      the ordered list of episodes
  assets/beyond/dynamicassets/gameplay/mission/episode/<id>.asset      one episode each

Bundle file names are stable across client versions, so the bundles recorded in the previous output
are read first (a few seconds). The table may reference episodes added since; those are reported as
unresolved, and --discover looks for them among the bundles the previous output did not know
(slow: it indexes every such small bundle).

  python3 -B bin/extract-endfield-episodes.py --game-version 1.7.2_12026241-3
  python3 -B bin/extract-endfield-episodes.py --from-dir <an `endfield-dump original --raw --metadata` output>

Standard library only; the bundle reader is the pipeline's endfield-dump (dotnet).
"""
from __future__ import annotations
import argparse
import json
import os
from pathlib import Path
import re
import struct
import subprocess
import tempfile

ASSET_DIR = 'assets/beyond/dynamicassets/gameplay/mission'
DEFAULT_DLL = '/home/cloudstack/ai-data/enfielddata/gamedata/EndfieldStudio/AnimeStudio.Endfield.Cli/bin/linux/Release/net9.0/endfield-dump.dll'
DEFAULT_VFS = '/home/cloudstack/fast/endfield/Endfield_Data/StreamingAssets'
OUTPUT = Path(__file__).resolve().parents[1] / 'resources/endfield-episodes.json'


class Reader:
    """Unity serialized fields, little endian, strings aligned to 4 bytes."""
    def __init__(self, data: bytes):
        self.data, self.pos = data, 0

    def i32(self) -> int:
        value = struct.unpack_from('<i', self.data, self.pos)[0]
        self.pos += 4
        return value

    def i64(self) -> int:
        value = struct.unpack_from('<q', self.data, self.pos)[0]
        self.pos += 8
        return value

    def string(self) -> str:
        size = self.i32()
        if size < 0 or self.pos + size > len(self.data):
            raise ValueError('string runs past the object')
        value = self.data[self.pos:self.pos + size].decode('utf-8')
        self.pos = (self.pos + size + 3) & ~3
        return value

    def header(self) -> str:
        """MonoBehaviour: m_GameObject, m_Enabled, m_Script, m_Name."""
        self.i32(); self.i64()
        self.pos += 4
        self.i32(); self.i64()
        return self.string()

    def end(self, what: str):
        if self.pos != len(self.data):
            raise ValueError(f'{what}: {len(self.data) - self.pos} unread bytes; the asset layout changed')


def parse_episode(data: bytes) -> dict:
    r = Reader(data)
    row = {'id': r.header(), 'chapter_num_key': r.string(), 'episode_name_key': r.string(), 'episode_num_key': r.string(),
           'entry_mission_id': r.string(), 'icon': r.string(), 'bg_icon': r.string(),
           'begin_audio_key': r.string(), 'end_audio_key': r.string(),
           'type': r.i32(), 'mission_logic_type': r.i32(), 'priority': r.i32()}
    row['mission_ids'] = [r.string() for _ in range(r.i32())]
    r.end(row['id'])
    return row


def parse_table(data: bytes) -> list[tuple[int, int]]:
    r = Reader(data)
    if r.header() != 'ChapterTable':
        raise ValueError('not the ChapterTable asset')
    pointers = [(r.i32(), r.i64()) for _ in range(r.i32())]
    r.end('ChapterTable')
    return pointers


def read_dump(root: Path) -> dict:
    """Episodes, the table's order and the bundle of each asset, from one `original` output folder."""
    index = {}
    for line in (root / '_index.jsonl').read_text(encoding='utf-8').splitlines():
        row = json.loads(line)
        path = row.get('original_path') or ''
        if row.get('type') == 'MonoBehaviour' and path.startswith(ASSET_DIR + '/') and row.get('raw_path'):
            index[path] = row
    table_row = index.get(f'{ASSET_DIR}/chaptertable.asset')
    episodes, located = {}, {}
    for path, row in index.items():
        if not path.startswith(f'{ASSET_DIR}/episode/'):
            continue
        episode = parse_episode((root / row['raw_path']).read_bytes())
        episode['bundle'] = row['source_path']
        episodes[episode['id']] = episode
        located[(row['serialized_file'], row['path_id'])] = episode['id']
    order, unresolved = [], []
    if table_row:
        externals = [e['fileName'] for e in json.loads((root / table_row['metadata_path']).read_text(encoding='utf-8'))['externals']]
        for file_id, path_id in parse_table((root / table_row['raw_path']).read_bytes()):
            cab = externals[file_id - 1]
            name = located.get((cab, path_id))
            (order if name else unresolved).append(name or {'serialized_file': cab, 'path_id': path_id})
    return {'episodes': episodes, 'order': order, 'unresolved': unresolved,
            'table_bundle': table_row['source_path'] if table_row else None}


def dump(args, bundles: list[str], out: Path, raw: bool):
    names = sorted({Path(b).stem for b in bundles})
    for start in range(0, len(names), 400):
        target = out if raw else out / f'part{start // 400}'
        command = [args.dotnet, args.dump_dll, 'original', '--vfs', args.vfs, '--out', str(target), '--block', 'Bundle',
                   '--bundle-name', '|'.join(names[start:start + 400]), '--threads', str(args.threads)]
        if raw:
            command += ['--raw', '--metadata']
        env = {**os.environ, 'DOTNET_ROOT': str(Path(args.dotnet).parent), 'DOTNET_PROCESSOR_COUNT': str(args.threads)}
        subprocess.run(['nice', '-n', '15', *command], check=True, env=env, stdout=subprocess.DEVNULL)


def discover(args, known: set[str], scratch: Path) -> list[str]:
    """Bundles holding episode assets among those the previous output did not know (small ones only)."""
    env = {**os.environ, 'DOTNET_ROOT': str(Path(args.dotnet).parent)}
    listing = subprocess.run([args.dotnet, args.dump_dll, 'list', '--vfs', args.vfs, '--block', 'Bundle', '--list-files'],
                             check=True, env=env, capture_output=True, text=True).stdout
    seen = set(args.seen_bundles.read_text(encoding='utf-8').split()) if args.seen_bundles else set()
    candidates = [path for _, path, size in (line.split('\t') for line in listing.splitlines() if line.startswith('Bundle\t'))
                  if int(size) <= 6000 and path not in known and path not in seen]
    print(f'discover: indexing {len(candidates)} small bundles')
    dump(args, candidates, scratch, raw=False)
    found = []
    for index in scratch.glob('part*/_index.jsonl'):
        for line in index.read_text(encoding='utf-8').splitlines():
            row = json.loads(line)
            if (row.get('original_path') or '').startswith(f'{ASSET_DIR}/episode/'):
                found.append(row['source_path'])
    return sorted(set(found))


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--game-version', help='client version the output is labelled with, e.g. 1.7.2_12026241-3')
    parser.add_argument('--vfs', default=DEFAULT_VFS, help='the client\'s StreamingAssets folder')
    parser.add_argument('--dump-dll', default=DEFAULT_DLL)
    parser.add_argument('--dotnet', default=str(Path.home() / '.dotnet/dotnet'))
    parser.add_argument('--threads', type=int, default=4)
    parser.add_argument('--from-dir', type=Path, action='append', help='read existing `original --raw --metadata` output instead of the client (repeatable)')
    parser.add_argument('--discover', action='store_true', help='look for episodes the table references but no known bundle holds')
    parser.add_argument('--seen-bundles', type=Path, help='text file of bundle paths already known not to hold episodes (narrows --discover)')
    parser.add_argument('--output', type=Path, default=OUTPUT)
    args = parser.parse_args()

    previous = json.loads(args.output.read_text(encoding='utf-8')) if args.output.exists() else {}
    known = {e['bundle'] for e in previous.get('episodes', []) if e.get('bundle')}
    if previous.get('table_bundle'):
        known.add(previous['table_bundle'])
    merged = {'episodes': {}, 'order': [], 'unresolved': [], 'table_bundle': None}

    def take(root: Path):
        part = read_dump(root)
        merged['episodes'].update(part['episodes'])
        if part['table_bundle']:
            merged['table_bundle'] = part['table_bundle']

    with tempfile.TemporaryDirectory(prefix='endfield-episodes-') as scratch:
        roots = list(args.from_dir or [])
        if not roots:
            if not known:
                raise SystemExit('no known bundles yet: pass --from-dir with a first `endfield-dump original` output')
            dump(args, sorted(known), Path(scratch) / 'known', raw=True)
            roots.append(Path(scratch) / 'known')
        for root in roots:
            take(root)
        table_root = next(root for root in roots if read_dump(root)['table_bundle'])
        if args.discover and not args.from_dir:
            extra = discover(args, known | {e['bundle'] for e in merged['episodes'].values()}, Path(scratch) / 'discover')
            if extra:
                dump(args, extra, Path(scratch) / 'found', raw=True)
                take(Path(scratch) / 'found')
                roots.append(Path(scratch) / 'found')
        # the table's order, resolved against every episode read
        located = {}
        for root in roots:
            for line in (root / '_index.jsonl').read_text(encoding='utf-8').splitlines():
                row = json.loads(line)
                if (row.get('original_path') or '').startswith(f'{ASSET_DIR}/episode/') and row.get('type') == 'MonoBehaviour':
                    located[(row['serialized_file'], row['path_id'])] = Path(row['original_path']).name.removesuffix('.asset')
        index = {json.loads(line).get('original_path'): json.loads(line) for line in (table_root / '_index.jsonl').read_text(encoding='utf-8').splitlines()}
        table_row = index[f'{ASSET_DIR}/chaptertable.asset']
        externals = [e['fileName'] for e in json.loads((table_root / table_row['metadata_path']).read_text(encoding='utf-8'))['externals']]
        for file_id, path_id in parse_table((table_root / table_row['raw_path']).read_bytes()):
            name = located.get((externals[file_id - 1], path_id))
            if name:
                merged['order'].append(name)
            else:
                merged['unresolved'].append({'serialized_file': externals[file_id - 1], 'path_id': path_id})

    ordered = [merged['episodes'][name] for name in merged['order']]
    result = {'schema_version': 1, 'source_game_version': args.game_version or previous.get('source_game_version'),
              'source': 'ChapterTable and episode assets read from the installed client\'s Unity bundles',
              'asset_dir': ASSET_DIR, 'table_bundle': merged['table_bundle'], 'table_entries': len(merged['order']) + len(merged['unresolved']),
              'episodes': ordered,
              'unresolved_table_entries': merged['unresolved']}
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(json.dumps({'output': str(args.output), 'table_entries': result['table_entries'], 'episodes': len(ordered),
                      'unresolved': len(merged['unresolved'])}, ensure_ascii=False))


if __name__ == '__main__':
    main()
