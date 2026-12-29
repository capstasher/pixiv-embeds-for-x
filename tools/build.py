#!/usr/bin/env python3
"""Build the Chrome and Firefox packages of Pixiv Embeds for X.

    python tools/build.py

Both browsers run the same files; only the manifest differs. `manifest.json`
in the repository root is the Chrome one (so the folder can be loaded
unpacked in Chrome as-is), and the Firefox manifest is generated from it.

Output, in dist/:
    chrome/                                    unpacked Chrome extension
    firefox/                                   unpacked Firefox add-on
    pixiv-embeds-for-x-<version>-chrome.zip
    pixiv-embeds-for-x-<version>-firefox.xpi   (unsigned; addons.mozilla.org signs it)

The packages are reproducible: the same sources always give byte-identical files.
Needs only Python 3.8+, no packages.
"""
import hashlib
import json
import shutil
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / 'dist'
NAME = 'pixiv-embeds-for-x'

# Never change: Firefox identifies the add-on (and its updates) by this ID.
GECKO_ID = '{d13d037a-2b25-4734-a653-d0952502ca22}'
# Oldest Firefox supported: the 140 ESR. (MV3 host access, DNR session rules,
# storage.session and data_collection_permissions are all older than that.)
GECKO_MIN = '140.0'

SKIP = {'tools', 'dist', 'node_modules', '__pycache__'}


def sources():
    """Every file of the extension, relative to ROOT, in a stable order."""
    files = []
    for path in sorted(ROOT.rglob('*')):
        rel = path.relative_to(ROOT)
        if any(part.startswith('.') or part in SKIP for part in rel.parts):
            continue
        if path.is_file():
            files.append(rel)
    return files


def firefox_manifest(chrome):
    m = {}
    for key, value in chrome.items():
        if key == 'minimum_chrome_version':
            continue
        if key == 'background':
            # Firefox runs background scripts as an event page, not a service worker.
            value = {'scripts': [value['service_worker']]}
        m[key] = value
        if key == 'description':
            m['browser_specific_settings'] = {
                'gecko': {
                    'id': GECKO_ID,
                    'strict_min_version': GECKO_MIN,
                    # Nothing is collected or sent to the developer.
                    'data_collection_permissions': {'required': ['none']},
                }
            }
    return m


def dump(manifest):
    return (json.dumps(manifest, indent=2, ensure_ascii=False) + '\n').encode('utf-8')


def write_zip(target, files, manifest_bytes):
    with zipfile.ZipFile(target, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for rel in files:
            data = manifest_bytes if rel.as_posix() == 'manifest.json' else (ROOT / rel).read_bytes()
            info = zipfile.ZipInfo(rel.as_posix(), date_time=(1980, 1, 1, 0, 0, 0))
            info.external_attr = 0o644 << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            z.writestr(info, data, compresslevel=9)


def write_dir(target, files, manifest_bytes):
    shutil.rmtree(target, ignore_errors=True)
    for rel in files:
        out = target / rel
        out.parent.mkdir(parents=True, exist_ok=True)
        if rel.as_posix() == 'manifest.json':
            out.write_bytes(manifest_bytes)
        else:
            shutil.copyfile(ROOT / rel, out)


def main():
    chrome = json.loads((ROOT / 'manifest.json').read_text(encoding='utf-8'))
    version = chrome['version']
    files = sources()
    if Path('manifest.json') not in files:
        sys.exit('manifest.json not found')

    DIST.mkdir(exist_ok=True)
    builds = {
        'chrome': (ROOT / 'manifest.json').read_bytes(),
        'firefox': dump(firefox_manifest(chrome)),
    }
    for browser, manifest_bytes in builds.items():
        write_dir(DIST / browser, files, manifest_bytes)
        # An .xpi is a ZIP; Firefox's own name for it.
        target = DIST / f'{NAME}-{version}-{browser}.{"xpi" if browser == "firefox" else "zip"}'
        write_zip(target, files, manifest_bytes)
        digest = hashlib.sha256(target.read_bytes()).hexdigest()
        print(f'{target.relative_to(ROOT).as_posix()}  {target.stat().st_size:>7} bytes  sha256 {digest}')
    print(f'{len(files)} files, version {version}')


if __name__ == '__main__':
    main()
