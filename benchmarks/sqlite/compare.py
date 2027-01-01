"""Compare the same SQLite ledger in fresh processes. No installation or downloads."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent
CLI = HERE.parents[1] / 'bin/day365.mjs'
PYTHON = sys.executable
EXPECTED = [s['expect'] for s in json.loads((HERE / 'test.json').read_text())['steps'] if 'path' in s]


def run(command, **kwargs):
    return json.loads(subprocess.check_output(command, cwd=HERE, timeout=60, **kwargs))


def native(library):
    with tempfile.TemporaryDirectory() as folder:
        stamp = Path(folder) / 'stamp'
        stamp.write_text('2028-02-28 23:30:00\n')
        env = dict(os.environ, LD_PRELOAD=str(library), TZ='UTC', FAKETIME_NO_CACHE='1',
                   FAKETIME_DONT_FAKE_MONOTONIC='1', FAKETIME_TIMESTAMP_FILE=str(stamp))
        # The child can write only this benchmark's private stamp through its environment.
        return run([PYTHON, 'probe.py', 'libfaketime'], env=env)


def measure(engine, library):
    if engine == 'day365':
        report = run(['node', str(CLI), 'journey', 'test.json', '--', PYTHON, 'app.py'])
        if not report['ok'] or report['results'][0]['completed'] != 3:
            raise RuntimeError('Journey did not complete')
        return list(EXPECTED[0])
    rows = native(library) if engine == 'libfaketime' else run([PYTHON, 'probe.py', engine])
    if len(rows) != 2:
        raise ValueError('Expected two samples')
    return [key for key in EXPECTED[0]
            if all(row[key[1:]] == expect[key] for row, expect in zip(rows, EXPECTED))]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--libfaketime', type=Path, help='Trusted Linux shared library for this child only')
    args = parser.parse_args()
    engines = ['day365', 'time-machine', 'freezegun']
    if args.libfaketime:
        args.libfaketime = args.libfaketime.resolve(strict=True)
        engines.append('libfaketime')
    for index in range(len(engines)):
        for engine in engines[index:] + engines[:index]:
            start = time.monotonic()
            passed = measure(engine, args.libfaketime)
            elapsed = round((time.monotonic() - start) * 1000, 1)
            print(json.dumps(dict(engine=engine, round=index+1, ms=elapsed, passed=passed)), flush=True)


if __name__ == '__main__':
    main()
