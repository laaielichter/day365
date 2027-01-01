"""Loaded into a Python app through PYTHONPATH. Gives the app a clock that the runner can move forward.

The clock may only jump when every thread is waiting. So every wait goes through a record here: the driver
thread jumps to the first deadline, wakes who is due, and waits until all threads are waiting again.
Python 3.9 or newer, standard library only. The clock of the computer is untouched.
"""
import os
import sys


def _start(address):
    import _thread, errno, gc, heapq, json, math, time
    import _socket, datetime
    from array import array

    MINUTE = 60 * 10**9
    DRIFT = 1000  # ns. A wait ends just after its deadline, never just before it.
    PATIENCE = 3.0
    # The originals. Everything below uses these when it needs real time.
    now_ns, mono, cpu, sleep = time.time_ns, time.monotonic, time.process_time, time.sleep
    localtime, gmtime, strftime = time.localtime, time.gmtime, time.strftime
    new_lock, ident, frames = _thread.allocate_lock, _thread.get_ident, sys._current_frames

    class S:  # state
        skew = int(float(os.environ.get('DAY365_START', 0)) * 1e6) - int(float(os.environ.get('DAY365_REAL_START', 0)) * 1e6)
        frozen = None  # virtual ns while fast-forwarding
        waits = {}  # thread id -> what it waits for
        heap = []
        seq = 0
        change = None  # a new object each time a thread starts or stops waiting
        starting = 0  # threads that were started but have no frame yet
        wrote = False
        pauses = 4000
        reads = 0  # how often the app looked at the frozen clock
        ctl = None
        segs = 0
    skew0 = S.skew
    born = now_ns()
    offset = {}  # the other clocks run in step with this one
    for name in ('monotonic', 'perf_counter'):
        offset[name] = getattr(time, name + '_ns')() - now_ns() - skew0
    kick = new_lock(); kick.acquire()

    def vnow():
        f = S.frozen
        if f is None: return now_ns() + S.skew
        S.reads += 1
        return f

    # ---- control channel ----
    sending = new_lock()

    def send(message):
        data = (json.dumps(message) + '\n').encode()
        with sending:
            try: S.ctl.sendall(data)
            except OSError: pass

    def event(kind, **data):
        send(dict(data, type=kind, pid=os.getpid(), at=vnow() / 1e6))

    # ---- clocks ----
    def replace(module, name, fn):
        fn.__name__ = fn.__qualname__ = name
        setattr(module, name, fn)
    replace(time, 'time_ns', lambda: vnow())
    replace(time, 'time', lambda: vnow() / 1e9)

    def clock(name):
        shift = offset[name]
        replace(time, name + '_ns', lambda: vnow() + shift)
        replace(time, name, lambda: (vnow() + shift) / 1e9)
    clock('monotonic'); clock('perf_counter')
    replace(time, 'localtime', lambda secs=None: localtime(vnow() / 1e9 if secs is None else secs))
    replace(time, 'gmtime', lambda secs=None: gmtime(vnow() / 1e9 if secs is None else secs))
    replace(time, 'strftime', lambda fmt, *t: strftime(fmt, *(t or (time.localtime(),))))
    ctime, asctime = time.ctime, time.asctime
    replace(time, 'ctime', lambda secs=None: ctime(vnow() / 1e9 if secs is None else secs))
    replace(time, 'asctime', lambda *t: asctime(*(t or (time.localtime(),))))
    if hasattr(time, 'clock_gettime'):
        get_ns = time.clock_gettime_ns
        moving = {getattr(time, n) for n in ('CLOCK_REALTIME', 'CLOCK_MONOTONIC', 'CLOCK_MONOTONIC_RAW', 'CLOCK_BOOTTIME', 'CLOCK_UPTIME_RAW', 'CLOCK_TAI') if hasattr(time, n)}

        def clock_gettime_ns(clk):
            return get_ns(clk) + (vnow() - now_ns() - skew0 * (clk != time.CLOCK_REALTIME) if clk in moving else 0)
        replace(time, 'clock_gettime_ns', clock_gettime_ns)
        replace(time, 'clock_gettime', lambda clk: clock_gettime_ns(clk) / 1e9)

    # datetime is written in C and keeps its own clock. Put new methods in the type itself, so that every
    # library keeps seeing the same class.
    def now(cls, tz=None):
        return cls.fromtimestamp(vnow() // 1000 / 1e6, tz)

    def utcnow(cls):
        return cls.fromtimestamp(vnow() // 1000 / 1e6, datetime.timezone.utc).replace(tzinfo=None)
    # CPython 3.15 calls C time() for the exact date type. Keep fromtimestamp
    # dispatch for datetime.today() and for user-defined date subclasses.
    def today(cls):
        return cls.fromtimestamp(vnow() / 1e9)

    def install_methods(owner, *methods):
        for fn in methods:
            try: setattr(owner, fn.__name__, classmethod(fn))
            except TypeError: gc.get_referents(owner.__dict__)[0][fn.__name__] = classmethod(fn)
        try:
            import ctypes
            ctypes.pythonapi.PyType_Modified(ctypes.py_object(owner))
        except Exception: pass

    install_methods(datetime.datetime, now, utcnow)
    if sys.version_info >= (3, 15):
        install_methods(datetime.date, today)

    # ---- waiting ----
    def mark(at):
        """While fast-forwarding, waits under a minute end on the next whole minute. That keeps a year short."""
        return math.ceil((at - 2 * DRIFT) / MINUTE) * MINUTE + DRIFT

    class Wait:
        """One thread that waits, for `timeout` virtual seconds or for release()."""
        def __init__(self, timeout=None, exact=False):
            self.done = self.released = False
            self.at = None
            if timeout is not None:
                t = vnow()
                self.at = t + int(min(timeout, 1e10) * 1e9) + DRIFT
                if S.frozen is not None and not exact and timeout < 60: self.at = mark(self.at)

        def __enter__(self):
            me = self.thread = ident()
            self.before = S.waits.get(me)
            if self.at is not None:
                S.seq += 1
                heapq.heappush(S.heap, (self.at, S.seq, self))
            S.waits[me] = self; S.change = object()
            if S.frozen is not None:
                try: kick.release()
                except RuntimeError: pass
            return self

        def __exit__(self, *_):
            self.done = True; S.change = object()
            if self.before: S.waits[self.thread] = self.before
            else: S.waits.pop(self.thread, None)

        def real(self):
            """Real seconds until the deadline. The driver wakes us sooner when the clock jumps."""
            if S.frozen is not None: return 0.25
            return 1e6 if self.at is None else min(1e6, max(0, (self.at - vnow()) / 1e9))

        def over(self): return self.done or (self.at is not None and vnow() >= self.at)
        def idle(self): return not self.done
        def wake(self): self.done = True

    class LockWait(Wait):
        def __init__(self, timeout=None):
            super().__init__(timeout)
            self.lock = new_lock(); self.lock.acquire()

        def wake(self):
            if not self.done:
                self.done = True
                try: self.lock.release()
                except RuntimeError: pass

        def release(self):  # called by Condition.notify
            if not self.done: self.released = True
            self.wake()

        def block(self):
            with self:
                while not self.lock.acquire(True, self.real()):
                    if self.over(): break
            return self.released

    def vsleep(secs):
        if not secs > 0: return sleep(secs)
        LockWait(secs).block()
    replace(time, 'sleep', vsleep)

    import threading
    threading._time = time.monotonic

    def wait(self, timeout=None):
        if not self._is_owned(): raise RuntimeError('cannot wait on un-acquired lock')
        if timeout is not None and timeout <= 0: timeout = 0
        w = LockWait(timeout); got = False
        self._waiters.append(w)
        saved = self._release_save()
        try:
            got = w.block() if timeout != 0 else w.released
            return got
        finally:
            self._acquire_restore(saved)
            if not got:
                try: self._waiters.remove(w)
                except ValueError: pass
    threading.Condition.wait = wait

    join, start = threading.Thread.join, threading.Thread.start

    def vjoin(self, timeout=None):
        if timeout is None or timeout <= 0: return join(self, timeout)
        join(self, 0)
        with Wait(timeout) as w:
            w.idle = lambda: not w.done and self.is_alive()
            while self.is_alive() and not w.over(): join(self, 0.005)
    threading.Thread.join = vjoin

    def vstart(self):
        S.starting += 1; S.change = object()
        try: return start(self)
        finally: S.starting -= 1
    threading.Thread.start = vstart

    # ---- crashes ----
    import traceback

    def crash(kind, value, tb, where=''):
        event('crash', origin='uncaughtException', message=(f'{kind.__name__}: {value}'.split('\n')[0] + where + '\n' + ''.join(traceback.format_exception(kind, value, tb)))[:1500])
    hook, thread_hook = sys.excepthook, threading.excepthook

    def excepthook(kind, value, tb):
        if issubclass(kind, Exception): crash(kind, value, tb)
        return hook(kind, value, tb)

    def thread_excepthook(args):
        if args.exc_type is not SystemExit: crash(args.exc_type, args.exc_value, args.exc_traceback, f' (this ends thread {args.thread.name if args.thread else "?"})')
        return thread_hook(args)
    sys.excepthook, threading.excepthook = excepthook, thread_excepthook

    # ---- file times: files written during the run belong to the virtual moment they were written ----
    SIZE = 1 << 18
    seg_t, seg_k = array('q', bytes(8 * SIZE)), array('q', bytes(8 * SIZE))

    def seg(t, k):
        seg_t[S.segs % SIZE] = t; seg_k[S.segs % SIZE] = k; S.segs += 1
    seg(born, skew0)

    def to_virtual(t):
        if t <= born or t > now_ns() + 10**9: return t
        lo, hi = max(0, S.segs - SIZE), S.segs - 1
        while lo < hi:
            m = (lo + hi + 1) // 2
            if seg_t[m % SIZE] <= t + 4 * 10**6: lo = m
            else: hi = m - 1
        return t + seg_k[lo % SIZE]

    def fix(st):
        extra = {}; seq = list(st)
        for i, k in ((7, 'st_atime'), (8, 'st_mtime'), (9, 'st_ctime')):
            v = to_virtual(getattr(st, k + '_ns'))
            extra[k + '_ns'], extra[k], seq[i] = v, v / 1e9, v // 10**9
        for k in dir(st):
            if k.startswith('st_') and k not in extra and k not in ('st_mode', 'st_ino', 'st_dev', 'st_nlink', 'st_uid', 'st_gid', 'st_size'): extra[k] = getattr(st, k)
        if 'st_birthtime' in extra: extra['st_birthtime'] = to_virtual(int(extra['st_birthtime'] * 1e9)) / 1e9
        return os.stat_result(seq, extra)

    def follow_stat(name):
        original = getattr(os, name)

        def stat(*a, **k):
            st = original(*a, **k)
            return fix(st) if st.st_mtime_ns > born or st.st_atime_ns > born or st.st_ctime_ns > born else st
        replace(os, name, stat)
        for group in (os.supports_dir_fd, os.supports_fd, os.supports_follow_symlinks):
            if original in group: group.add(stat)
    for name in ('stat', 'lstat', 'fstat'): follow_stat(name)

    writing = os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_APPEND

    def audit(name, args):
        if name == 'open' and isinstance(args[2], int) and args[2] & writing: S.wrote = True
    sys.addaudithook(audit)

    # ---- network: nothing leaves this machine, and waiting for a reply holds the clock ----
    allowed = set(filter(None, os.environ.get('DAY365_ALLOW_NET', '').split(',')))
    waiting, clients, receiving, blocked, names = {}, {}, set(), set(), {}

    speaks_first = ('3306', os.environ.get('DAY365_MYSQL'))  # MySQL: a new connection waits for its greeting

    says_ready = ('5432', os.environ.get('DAY365_POSTGRES'))  # PostgreSQL: an answer in parts ends with this message
    postgres = set()

    def local(host):
        host = host.decode() if isinstance(host, bytes) else str(host or '')
        return host in ('', 'localhost', '::1', '::', '0.0.0.0', '<broadcast>') or host.startswith(('127.', '::ffff:127.')) or host == _socket.gethostname() or '*' in allowed or host in allowed or names.get(host) in allowed

    def refuse(host):
        host = names.get(host, host)
        if host not in blocked:
            blocked.add(host); event('blocked', host=str(host))

    def check(address):
        if isinstance(address, tuple) and not local(address[0]):
            refuse(address[0])
            raise ConnectionRefusedError(errno.ECONNREFUSED, f'Connection to {address[0]} blocked by day365')

    def patch_socket(m):
        C, base = m.socket, _socket.socket

        def client(self): clients[id(self)] = self.fileno()

        # A connection that is still opening holds the clock too.
        def opening(self): waiting[('connect', id(self))] = 1

        def connect(self, address):
            check(address); client(self)
            if isinstance(address, tuple) and str(address[1]) in says_ready: postgres.add(id(self))
            if isinstance(address, tuple) and str(address[1]) in speaks_first: waiting[id(self)] = 1
            try: return base.connect(self, address)
            except BlockingIOError: opening(self); raise

        def connect_ex(self, address):
            try: check(address)
            except OSError as e: return e.errno
            client(self)
            if isinstance(address, tuple) and str(address[1]) in speaks_first: waiting[id(self)] = 1
            result = base.connect_ex(self, address)
            if result in (errno.EINPROGRESS, errno.EWOULDBLOCK, getattr(errno, 'WSAEWOULDBLOCK', -1)): opening(self)
            return result

        def getsockopt(self, *a):  # asking for the error is how a program learns that the connection is open
            if a[:2] == (_socket.SOL_SOCKET, _socket.SO_ERROR): waiting.pop(('connect', id(self)), None)
            return base.getsockopt(self, *a)

        def getpeername(self):  # only an open connection has one
            name = base.getpeername(self); waiting.pop(('connect', id(self)), None)
            return name

        def sender(name):
            original = getattr(base, name)

            def fn(self, *a):
                waiting.pop(('connect', id(self)), None)
                if clients.get(id(self)) == self.fileno(): waiting[id(self)] = 1
                return original(self, *a)
            return fn

        def receiver(name):
            original = getattr(base, name)

            def recv(self, *a):
                receiving.add(ident()); S.change = object()
                try: got = original(self, *a)
                except BlockingIOError: raise
                except BaseException: waiting.pop(id(self), None); raise
                finally: receiving.discard(ident())
                if not (id(self) in postgres and isinstance(got, bytes) and got and got[-6:-1] != b'Z\0\0\0\x05' and got[:1] not in (b'G', b'W')): waiting.pop(id(self), None)
                return got
            return recv

        def sendto(self, data, *a):
            check(a[-1]); return base.sendto(self, data, *a)
        real_close = C._real_close

        def _real_close(self, *a):
            waiting.pop(id(self), None); waiting.pop(('connect', id(self)), None); clients.pop(id(self), None); postgres.discard(id(self))
            return real_close(self, *a)
        for fn in (connect, connect_ex, getsockopt, getpeername, sendto, _real_close): setattr(C, fn.__name__, fn)
        for name in ('send', 'sendall'): setattr(C, name, sender(name))
        for name in ('recv', 'recv_into'): setattr(C, name, receiver(name))
        pair = getattr(m, 'socketpair', None)

        def socketpair(*a, **k):
            both = pair(*a, **k)
            for one in both:  # Windows connects them, but nobody owes an answer
                clients.pop(id(one), None); waiting.pop(('connect', id(one)), None)
            return both
        if pair: m.socketpair = socketpair
        lookup = m.getaddrinfo

        def getaddrinfo(host, *a, **k):
            text = host.decode() if isinstance(host, bytes) else host
            if text and not local(text) and not text.replace('.', '').isdigit() and ':' not in text:
                refuse(text)
                raise m.gaierror(m.EAI_NONAME, f'{text} blocked by day365')
            found = lookup(host, *a, **k)
            if text: names.update((r[4][0], text) for r in found)
            return found
        m.getaddrinfo = getaddrinfo

    # ---- waiting for sockets ----
    from_asyncio = lambda depth: sys._getframe(depth + 1).f_code.co_filename.endswith('base_events.py')

    class Bell:  # a socket that wakes a select
        def __init__(self):
            import socket
            self.r, self.w = socket.socketpair()
            self.r.setblocking(False); self.w.setblocking(False)

        def ring(self):
            try: _socket.socket.send(self.w, b'x')
            except OSError: pass

        def drain(self):
            try:
                while _socket.socket.recv(self.r, 512): pass
            except OSError: pass

    def patch_selectors(m):
        import select as _select

        def attach(sel):
            bell = Bell(); fd = bell.r.fileno(); raw = getattr(sel, '_selector', None)
            if raw is None: sel._readers.add(fd)
            elif hasattr(raw, 'control'): raw.control([_select.kevent(fd, _select.KQ_FILTER_READ, _select.KQ_EV_ADD)], 0, 0)
            else: raw.register(fd, _select.POLLIN)
            sel._day365 = bell
            return bell

        def ready_now(sel, original):
            raw = getattr(sel, '_selector', None)
            if raw is None or hasattr(raw, 'fileno'): return bool(original(sel, 0))
            look = _select.poll()  # a poll object cannot be asked while its thread is in it
            for key in list(sel.get_map().values()): look.register(key.fd, (key.events & 1 and _select.POLLIN) | (key.events & 2 and _select.POLLOUT))
            return bool(look.poll(0))

        def follow(C):
            original = C.__dict__['select']

            def select(self, timeout=None):
                if timeout is not None and timeout <= 0: return original(self, timeout)
                caller = sys._getframe(1).f_code
                # A server that only looks if it must stop does not need the clock.
                lazy = caller.co_name == 'serve_forever' and caller.co_filename.endswith('socketserver.py')
                bell = getattr(self, '_day365', None) or attach(self)
                with Wait(None if lazy else timeout, exact=from_asyncio(1)) as w:
                    def wake():
                        w.done = True; bell.ring()
                    w.wake = wake
                    w.idle = lambda: not w.done and not ready_now(self, original)
                    while True:
                        ready = original(self, timeout if lazy else w.real())
                        if ready or lazy or w.over(): break
                    if w.done: bell.drain()
                    return ready
            C.select = select
        for name in ('SelectSelector', 'PollSelector', 'EpollSelector', 'DevpollSelector', 'KqueueSelector'):
            C = getattr(m, name, None)
            if C and 'select' in C.__dict__: follow(C)
        base = getattr(m, '_PollLikeSelector', None)
        if base and 'select' in base.__dict__: follow(base)

    def patch_select(m):
        original, bells = m.select, threading.local()

        def select(r, w, x, timeout=None):
            if timeout is not None and timeout <= 0: return original(r, w, x, timeout)
            if sys._getframe(1).f_code.co_filename.endswith('selectors.py'): return original(r, w, x, timeout)
            bell = getattr(bells, 'bell', None)
            if bell is None: bell = bells.bell = Bell()
            r = list(r)
            with Wait(timeout) as rec:
                def wake():
                    rec.done = True; bell.ring()
                rec.wake = wake
                rec.idle = lambda: not rec.done and not any(original(r, w, x, 0))
                while True:
                    a, b, c = original(r + [bell.r], w, x, rec.real())
                    a = [f for f in a if f is not bell.r]
                    if a or b or c or rec.over(): break
                if rec.done: bell.drain()
                return a, b, c
        m.select = select

    def patch_psycopg(m):  # sends its queries in C and then watches the socket, so nobody sees that it waits for a reply
        def held(original):
            def wait(*a, **k):
                key = object(); waiting[key] = 1
                try: return original(*a, **k)
                finally: waiting.pop(key, None)
            return wait
        for name in ('wait', 'wait_selector', 'wait_select'):
            if hasattr(m, name): setattr(m, name, held(getattr(m, name)))
        original = m.wait_async

        async def wait_async(*a, **k):
            key = object(); waiting[key] = 1
            try: return await original(*a, **k)
            finally: waiting.pop(key, None)
        m.wait_async = wait_async

    # ---- asyncio ----
    loops = {}

    def patch_loop(m):
        import weakref
        C = m.BaseEventLoop; call_at, init = C.call_at, C.__init__

        def __init__(self, *a, **k):
            init(self, *a, **k); loops[id(self)] = weakref.ref(self, lambda _, i=id(self): loops.pop(i, None))

        def at(self, when, callback, *args, **k):
            left = when - self.time()
            if S.frozen is not None and 0 < left < 60: when += (mark(S.frozen + int(left * 1e9) + DRIFT) - S.frozen) / 1e9 - left
            return call_at(self, when, callback, *args, **k)
        C.__init__, C.call_at = __init__, at

    def patch_proactor(m):
        import _overlapped
        bell = _overlapped.Overlapped(0)  # never used for I/O, only to wake a loop: asyncio skips results it does not know
        P = m.IocpProactor; select, connect, send_, recv = P.select, P.connect, P.send, P.recv

        def vselect(self, timeout=None):
            if self._results or (timeout is not None and timeout <= 0):
                self._day365_poked = False
                return select(self, timeout)
            with Wait(timeout, exact=True) as w:
                def wake():
                    w.done = True; _overlapped.PostQueuedCompletionStatus(self._iocp, 0, 0, bell.address)
                w.wake = wake
                # Windows cannot tell from outside if a result is ready, so follow who will bring one.
                w.idle = lambda: not w.done and not getattr(self, '_day365_poked', False)
                try: return select(self, w.real())
                finally: S.change = object(); self._day365_poked = False

        def vconnect(self, conn, address):
            check(address); clients[id(conn)] = conn.fileno(); key = ('connect', id(conn)); waiting[key] = 1
            try: f = connect(self, conn, address)
            except BaseException: waiting.pop(key, None); raise
            f.add_done_callback(lambda _: waiting.pop(key, None))
            return f

        def vsend(self, conn, *a, **k):
            if clients.get(id(conn)) == conn.fileno(): waiting[id(conn)] = 1
            return send_(self, conn, *a, **k)

        def vrecv(name):
            original = getattr(P, name)

            def fn(self, conn, *a, **k):
                f = original(self, conn, *a, **k); f.add_done_callback(lambda _: waiting.pop(id(conn), None)); return f
            setattr(P, name, fn)
        poke = m.ProactorEventLoop._write_to_self

        def _write_to_self(self):
            if self._proactor is not None: self._proactor._day365_poked = True
            return poke(self)
        m.ProactorEventLoop._write_to_self = _write_to_self
        P.select, P.connect, P.send = vselect, vconnect, vsend
        for name in ('recv', 'recv_into'): vrecv(name)

    # ---- programs that the app starts ----
    children = {}

    def pass_clock(env):
        env['DAY365_START'] = repr(vnow() / 1e6); env['DAY365_REAL_START'] = repr(now_ns() / 1e6)

    def patch_subprocess(m):
        init = m.Popen.__init__

        class real_time:  # it naps until a program has ended, and a program lives in real time
            def __getattr__(self, k): return sleep if k == 'sleep' else getattr(time, k)
        if hasattr(m, 'time'): m.time = real_time()

        def __init__(self, *a, **k):
            pass_clock(os.environ)
            if k.get('env') and 'DAY365_SOCKET' in k['env']: k['env'] = dict(k['env']); pass_clock(k['env'])
            init(self, *a, **k); children[id(self)] = self
        m.Popen.__init__ = __init__

    # ---- SQLite asks the computer for the time. Let it ask this clock instead. ----
    def patch_sqlite(m):
        connect, plain, told = m.connect, threading.local(), []

        def ask(name, args):
            db = getattr(plain, 'db', None)
            if db is None: db = plain.db = connect(':memory:', check_same_thread=False)
            return db.execute(f"SELECT {name}({','.join('?' * len(args))})", args).fetchone()[0]

        def current():
            t = vnow() // 10**6
            return strftime('%Y-%m-%d %H:%M:%S', gmtime(t // 1000)) + f'.{t % 1000:03d}'

        def follow(name):
            first = 1 if name == 'strftime' else 0

            def fn(*a):
                a = list(a)
                if len(a) == first: a.append(current())
                elif len(a) > first and isinstance(a[first], str):
                    word = a[first].lower()
                    if word == 'now': a[first] = current()
                    elif word in ('subsec', 'subsecond'): a.insert(first, current())
                return ask(name, a)
            return fn
        functions = []
        for name in ('date', 'time', 'datetime', 'julianday', 'unixepoch', 'strftime'):
            try: ask(name, ['%s', 'now'] if name == 'strftime' else ['now']); functions.append((name, -1, follow(name)))
            except m.Error: pass
        functions += [('current_timestamp', 0, lambda: current()[:19]), ('current_date', 0, lambda: current()[:10]), ('current_time', 0, lambda: current()[11:19])]

        def vconnect(*a, **k):
            db = connect(*a, **k)
            try:
                for name, n, fn in functions: db.create_function(name, n, fn, deterministic=True)
                if not told: told.append(1); event('sqlite')
            except (m.Error, TypeError): pass
            return db
        m.connect = vconnect

    # ---- known schedulers: record every run so missed and double runs can be proven ----
    jobs = {}

    def ran(lib, key, expr, tz, where):
        if key not in jobs:
            jobs[key] = len(jobs) + 1
            event('job', id=jobs[key], lib=lib, expr=str(expr), tz=tz, where=where)
        event('run', id=jobs[key])
    zone = lambda tz: (lambda s: s if '/' in s or s == 'UTC' else None)(str(getattr(tz, 'key', None) or getattr(tz, 'zone', None) or tz))
    name_of = lambda f: f'{getattr(f, "__module__", "?")}.{getattr(f, "__qualname__", repr(f))}'

    def patch_apscheduler(m):
        def follow(name):
            original = getattr(m, name, None)
            if not original: return

            def fn(job, *a, **k):
                # Short waits end on the whole minute here, so up to a minute late is not a misfire.
                if job.misfire_grace_time is not None and job.misfire_grace_time < 61: job.misfire_grace_time = 61
                ran('apscheduler', ('aps', job.id), job.trigger, zone(getattr(job.trigger, 'timezone', None)), job.func_ref or name_of(job.func))
                return original(job, *a, **k)
            setattr(m, name, fn)
        follow('run_job'); follow('run_coroutine_job')

    def patch_schedule(m):
        run = m.Job.run

        def vrun(self):
            ran('schedule', ('schedule', id(self)), f'every {self.interval} {self.unit}' + (f' at {self.at_time}' if self.at_time else ''), zone(getattr(self, 'at_time_zone', None)), name_of(getattr(self.job_func, 'func', self.job_func)))
            return run(self)
        m.Job.run = vrun

    def patch_beat(m):
        apply = m.Scheduler.apply_entry

        def apply_entry(self, entry, *a, **k):
            ran('celery beat', ('beat', entry.name), entry.schedule, zone(getattr(self.app, 'timezone', None)), entry.task)
            return apply(self, entry, *a, **k)
        m.Scheduler.apply_entry = apply_entry

    # The C version of SimpleQueue waits where nobody can see it.
    def patch_queue(m): m.SimpleQueue = m._PySimpleQueue

    patches = {
        'queue': patch_queue, 'selectors': patch_selectors, 'select': patch_select, 'socket': patch_socket, 'subprocess': patch_subprocess,
        'asyncio.base_events': patch_loop, 'asyncio.windows_events': patch_proactor, 'sqlite3.dbapi2': patch_sqlite,
        'apscheduler.executors.base': patch_apscheduler, 'schedule': patch_schedule, 'celery.beat': patch_beat, 'psycopg.waiting': patch_psycopg,
    }

    extras = ('schedule', 'psycopg.waiting', 'apscheduler.executors.base', 'celery.beat', 'sqlite3.dbapi2')

    class Finder:  # patches a module right after it is loaded
        @staticmethod
        def find_spec(name, path=None, target=None):
            patch = patches.pop(name, None)
            if not patch: return None
            import importlib.util
            spec = importlib.util.find_spec(name)
            if not spec or not spec.loader: return spec
            run = spec.loader.exec_module

            class Loader:
                def __getattr__(self, k): return getattr(spec_loader, k)
                def create_module(self, s): return spec_loader.create_module(s)

                def exec_module(self, module):
                    run(module); module.__spec__.loader = module.__loader__ = spec_loader
                    try: patch(module)
                    except Exception as e: event('unpatched' if name in extras else 'internal', module=name, message=f'{name}: {e!r}')
            spec_loader = spec.loader
            spec.loader = Loader()
            return spec
    for name in list(patches):
        if name in sys.modules: patches.pop(name)(sys.modules[name])
    sys.meta_path.insert(0, Finder)
    sys.modules['uvloop'] = None  # keeps its own clock in C; every library falls back to asyncio

    # ---- fast-forward ----
    resting = {}  # code -> True when a thread on top of it only waits for others
    learned = set()

    def rests(frame):
        code = frame.f_code
        known = resting.get(code)
        if known is None:
            file, name = code.co_filename, code.co_name
            known = resting[code] = (file == threading.__file__ and name in ('join', '_wait_for_tstate_lock', '_shutdown')) or (os.path.basename(file) == 'socket.py' and name == 'accept')
        return known or (code, frame.f_lasti) in learned

    def busy():
        """Why the clock may not jump now: a list of frames, True, or None when everyone waits."""
        before = S.change
        if S.starting or waiting: return True
        if children:
            for k, p in list(children.items()):
                if p.returncode is not None: children.pop(k, None)
            if children: return True
        out = []
        for t, frame in frames().items():
            if t == S.driver: continue
            w = S.waits.get(t)
            if w is None:
                if t not in receiving and not rests(frame): out.append(frame)
            else:
                try:
                    if not w.idle(): return True
                except (OSError, ValueError, KeyError, RuntimeError, AttributeError): return True  # it just stopped waiting
        # Threads kept running while we looked. If one began or stopped waiting, this picture is already old.
        return out or (True if S.change is not before else None)

    def settle(to):
        t0 = None; reads = S.reads; pause = 0.0005
        while True:
            why = busy()
            if not why: return
            if t0 is None: t0, c0 = mono(), cpu()
            kick.acquire(True, pause)
            pause = min(pause * 1.5, 0.01)
            waited = mono() - t0
            if waited > 0.05:
                # Some loops keep asking for the time until it has moved. Let it move, up to the next deadline.
                if S.reads - reads > 50:
                    end = min(to, S.heap[0][0]) if S.heap else to
                    if S.frozen >= end: return
                    S.frozen = min(end, S.frozen + 50 * 10**6)
                reads = S.reads
            if waited > PATIENCE and (cpu() - c0 < waited / 2 or waited > 20 * PATIENCE):
                # Something never ends (a long poll, a daemon): stop waiting for it.
                spots = []
                if why is not True:
                    for f in why:
                        learned.add((f.f_code, f.f_lasti)); spots.append(f'{os.path.basename(f.f_code.co_filename)}:{f.f_lineno}')
                event('impatient', types=spots, sockets=len(waiting), children=len(children))
                waiting.clear(); children.clear()
                return

    # A jump of this clock is a jump for the databases too, before the app does anything with it.
    databases = []

    def tell_databases():
        if not databases:
            for port in filter(None, os.environ.get('DAY365_DATABASES', '').split(',')):
                s = _socket.socket(_socket.AF_INET, _socket.SOCK_STREAM); databases.append(s)
                s.connect(('127.0.0.1', int(port))); s.setsockopt(_socket.IPPROTO_TCP, _socket.TCP_NODELAY, 1)
        for s in databases:
            try:
                s.sendall(b'%d\n' % ((S.frozen - now_ns()) // 10**6))
                while not (s.recv(64) or b'\n').endswith(b'\n'): pass
            except OSError: pass  # it stopped; the runner sees that too

    def advance(to):
        S.frozen = vnow()
        settle(to)
        while True:
            while S.heap and S.heap[0][2].done: heapq.heappop(S.heap)
            if not S.heap or S.heap[0][0] > to: break
            at = S.heap[0][0]
            # Keep file times on both sides of the jump apart: kernels stamp files up to 4 ms late.
            if at - S.frozen > 120 * MINUTE or (S.wrote and S.pauses > 0): S.pauses -= S.wrote; sleep(0.005)
            S.wrote = False
            S.frozen = max(S.frozen, at)
            t = now_ns(); seg(t, S.frozen - t); tell_databases()
            while S.heap and S.heap[0][0] <= S.frozen: heapq.heappop(S.heap)[2].wake()
            settle(to)
        S.frozen = max(S.frozen, to); tell_databases()
        t = now_ns(); S.skew = S.frozen - t; seg(t, S.skew)
        S.frozen = None
        pass_clock(os.environ)

    def size():
        """Bytes in Python objects, after garbage collection."""
        gc.collect(); seen = set(); total = 0
        for o in gc.get_objects():
            for x in (o, *gc.get_referents(o)):
                if id(x) not in seen:
                    seen.add(id(x))
                    try: total += sys.getsizeof(x)
                    except Exception: pass
        return total

    def drive():
        S.driver = ident(); buf = b''
        while True:
            try: data = S.ctl.recv(65536)
            except OSError: data = b''
            if not data: os._exit(1)  # Day365 is gone. An app on a clock that nobody moves must not live on.
            buf += data
            while b'\n' in buf:
                line, buf = buf.split(b'\n', 1); m = json.loads(line); reply = {}
                try:
                    if m['cmd'] == 'advance': advance(int(m['to'] * 1e6))
                    elif m['cmd'] == 'stats': reply = {'heap': size(), 'timers': threading.active_count() + sum(len(l()._scheduled) for l in list(loops.values()) if l())}
                except Exception:
                    S.frozen = None
                    event('internal', message=traceback.format_exc()[-1500:])
                send(dict(reply, type='done', re=m['id'], at=vnow() / 1e6))

    def attach():
        if address.startswith('tcp:'):
            S.ctl = _socket.socket(_socket.AF_INET, _socket.SOCK_STREAM); S.ctl.connect(('127.0.0.1', int(address[4:])))
        else:
            S.ctl = _socket.socket(_socket.AF_UNIX, _socket.SOCK_STREAM); S.ctl.connect(address)
        send({'type': 'hello', 'pid': os.getpid(), 'main': True, 'runtime': 'python', 'token': os.environ.get('DAY365_TOKEN')})
        S.driver = _thread.start_new_thread(drive, ())

    def forked():
        nonlocal kick, sending
        if S.frozen is not None: S.skew, S.frozen = S.frozen - now_ns(), None
        S.waits, S.heap, S.starting = {}, [], 0
        waiting.clear(); receiving.clear(); children.clear(); learned.clear(); jobs.clear(); databases.clear()
        kick = new_lock(); kick.acquire(); sending = new_lock()
        try: attach()
        except OSError: pass
    if hasattr(os, 'register_at_fork'): os.register_at_fork(after_in_child=forked)
    attach()


def _next():
    """Run the sitecustomize that Python would have found without us."""
    from importlib.machinery import PathFinder
    here = os.path.dirname(os.path.abspath(__file__))
    sys.path[:] = [p for p in sys.path if os.path.abspath(p or '.') != here]
    spec = PathFinder.find_spec('sitecustomize', sys.path)
    if spec and spec.loader:
        from importlib.util import module_from_spec
        spec.loader.exec_module(module_from_spec(spec))


_address = os.environ.get('DAY365_PYTHON') or os.environ.get('DAY365_SOCKET')
if _address:
    try: _start(_address)
    except (OSError, ImportError) as e: print(f'day365: could not start its clock: {e!r}', file=sys.stderr)
_next()
