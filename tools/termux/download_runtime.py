"""Acquire exactly the public Termux packages named in the checked-in lock."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
from pathlib import Path
import time
import urllib.parse
import urllib.request


def acquire(lock_path, destination):
    lock = json.loads(lock_path.read_bytes())
    if lock.get('schema') != 'codex.termux.packages.v1' or lock.get('source') != 'https://packages.termux.dev/apt/termux-main':
        raise ValueError('Unsupported embedded Termux package source')
    destination.mkdir(parents=True, exist_ok=True)

    def download(row):
        expected = row['SHA256']
        if len(expected) != 64 or any(c not in '0123456789abcdef' for c in expected):
            raise ValueError('Invalid locked package digest')
        relative = row['Filename']
        if not relative.startswith('pool/') or '..' in Path(relative).parts or urllib.parse.urlsplit(relative).scheme:
            raise ValueError('Invalid locked package URL')
        target = destination / (expected + '.deb')
        if target.is_file() and target.stat().st_size == int(row['Size']) and hashlib.sha256(target.read_bytes()).hexdigest() == expected:
            return
        last_error = None
        for attempt in range(4):
            temporary = target.with_suffix(f'.partial.{attempt}')
            request = urllib.request.Request(lock['source'] + '/' + relative, headers={'User-Agent': 'Codex-Android/1'})
            digest = hashlib.sha256()
            size = 0
            try:
                with urllib.request.urlopen(request, timeout=90) as response, temporary.open('wb') as output:
                    while block := response.read(262144):
                        size += len(block)
                        if size > int(row['Size']):
                            raise ValueError('Termux package exceeds its locked size')
                        digest.update(block)
                        output.write(block)
                if size != int(row['Size']) or digest.hexdigest() != expected:
                    raise ValueError(f"Termux package checksum differs: {row['Package']} (got {size}/{row['Size']} bytes)")
                temporary.replace(target)
                print('Verified ' + row['Package'] + ' ' + row['Version'], flush=True)
                return
            except Exception as err:
                last_error = err
                temporary.unlink(missing_ok=True)
                if attempt < 3:
                    time.sleep(1.5 * (attempt + 1))
        raise last_error

    with ThreadPoolExecutor(max_workers=4) as workers:
        list(workers.map(download, lock['packages']))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--lock', type=Path, default=Path(__file__).resolve().parents[2] / 'runtime/termux/packages.lock.json')
    parser.add_argument('--cache', type=Path, required=True)
    args = parser.parse_args()
    acquire(args.lock, args.cache)
