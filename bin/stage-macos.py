#!/usr/bin/env python3
"""Stage the exact signed Mac installer pinned by the reviewed manifest."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import tempfile

ROOT = Path(__file__).resolve().parents[1]


def update_feed(manifest):
    version = manifest.get('version')
    minimum = manifest.get('minimumSystemVersion')
    notes = manifest.get('releaseNotes', '')
    if not isinstance(version, str) or not re.fullmatch(r'(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2}', version):
        raise ValueError('Invalid Mac release version')
    if not isinstance(minimum, str) or not re.fullmatch(r'[0-9]{1,9}(?:\.[0-9]{1,9}){1,2}', minimum):
        raise ValueError('Invalid minimum macOS version')
    if not isinstance(notes, str) or len(notes) > 4000:
        raise ValueError('Mac release notes must be plain text and at most 4000 characters')
    size = manifest['size']
    if type(size) is not int or not 0 < size <= 2 * 1024**3:
        raise ValueError('Invalid Mac installer size')
    return {'version': version, 'minimumSystemVersion': minimum, 'releaseNotes': notes,
            'downloadUrl': '/update/macos.pkg', 'sha256': manifest['sha256'], 'size': size}


def digest(path):
    checksum = hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            checksum.update(chunk)
    return checksum.hexdigest()


def stage(manifest_path, source_dir, destination):
    manifest = json.loads(manifest_path.read_text())
    filename = manifest['filename']
    if not re.fullmatch(r'splitboy-[A-Za-z0-9._-]+\.pkg', filename):
        raise ValueError('Invalid installer filename')
    if not re.fullmatch(r'[0-9a-f]{64}', manifest['sha256']):
        raise ValueError('Invalid installer checksum')
    if manifest.get('notarized') is not True or manifest.get('signing') != 'developer-id':
        raise ValueError('Public Mac downloads must be signed and notarized')
    if manifest.get('architecture') != 'arm64' or manifest.get('teamId') != 'H33S8U759C':
        raise ValueError('Unexpected Mac release identity')
    feed = update_feed(manifest)
    source = source_dir / filename
    if source.is_symlink() or not source.is_file():
        raise ValueError(f'Missing reviewed installer: {source}')
    destination.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.splitboy-stage-', dir=destination) as directory:
        candidate = Path(directory) / 'splitboy-latest.pkg'
        shutil.copyfile(source, candidate)
        if candidate.stat().st_size != manifest['size'] or digest(candidate) != manifest['sha256']:
            raise ValueError('Installer bytes differ from the committed manifest')
        candidate.replace(destination / candidate.name)
    (destination / 'splitboy-mac.json').write_text(json.dumps(manifest, indent=2) + '\n')
    (destination / 'splitboy-latest.pkg.sha256').write_text(manifest['sha256'] + '  splitboy-latest.pkg\n')
    update = destination.parent / 'update'
    update.mkdir(exist_ok=True)
    with tempfile.NamedTemporaryFile(mode='w', dir=update, delete=False) as stream:
        json.dump(feed, stream, indent=2)
        stream.write('\n')
    Path(stream.name).replace(update / 'macos.json')
    print(f'Staged {filename}: {manifest["size"]:,} bytes, SHA-256 verified', flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--manifest', type=Path, default=ROOT / 'web/release/macos.json')
    parser.add_argument('--source-dir', type=Path, default=Path.home() / 'Downloads')
    parser.add_argument('--destination', type=Path, default=ROOT / 'web/public/downloads')
    args = parser.parse_args()
    stage(args.manifest, args.source_dir, args.destination)
