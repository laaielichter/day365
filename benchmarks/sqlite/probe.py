"""Child process for the optional SQLite clock comparison."""
import datetime as dt
import json
import sys
import os
from pathlib import Path


def observe(advance):
    # Import after installing the clock so the SQL default sees the start.
    from app import sample
    before = sample()
    advance()
    print(json.dumps([before, sample()]))


if __name__ == '__main__':
    engine = sys.argv[1]
    start = dt.datetime(2028, 2, 28, 23, 30, tzinfo=dt.timezone.utc)
    hour = dt.timedelta(hours=1)
    if engine == 'freezegun':
        from freezegun import freeze_time
        with freeze_time(start) as traveller:
            observe(lambda: traveller.tick(hour))
    elif engine == 'time-machine':
        import time_machine
        with time_machine.travel(start, tick=False) as traveller:
            observe(lambda: traveller.shift(hour))
    elif engine == 'libfaketime':
        def advance():
            stamp = Path(os.environ['FAKETIME_TIMESTAMP_FILE'])
            if stamp.name != 'stamp' or stamp.is_symlink() or stamp.read_text() != '2028-02-28 23:30:00\n':
                raise ValueError('Expected the benchmark clock file')
            stamp.write_text('2028-02-29 00:30:00\n')
        observe(advance)
    else:
        raise ValueError(engine)
