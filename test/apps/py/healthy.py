# A correct app with threads, asyncio, real work and short timeouts around it. No packages needed.
import asyncio, concurrent.futures, datetime, hashlib, json, os, queue, socket, sqlite3, subprocess, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
socket.getfqdn = lambda *a: 'localhost'  # takes half a minute on some Macs
s = dict(hours=0, late=0, slept=0, aslept=0, alate=0, queued=0, child=0)
start = time.time(); mono = time.monotonic(); perf = time.perf_counter()
pool = concurrent.futures.ThreadPoolExecutor(2)

echo = socket.create_server(('127.0.0.1', 0))
def serve_echo():
    while True:
        c, _ = echo.accept()
        c.sendall(hashlib.pbkdf2_hmac('sha256', c.recv(10), b'x', 20000)); c.close()
threading.Thread(target=serve_echo, daemon=True).start()

def work():
    hashlib.pbkdf2_hmac('sha256', b'a', b'b', 2000)
    with socket.create_connection(echo.getsockname()) as c: c.sendall(b'hello'); return len(c.recv(64))

def hourly():
    while True:
        time.sleep(3600); s['hours'] += 1
        try: assert pool.submit(work).result(timeout=5) == 32
        except concurrent.futures.TimeoutError: s['late'] += 1; print('ERROR work timed out', file=sys.stderr)
threading.Thread(target=hourly, daemon=True).start()

def daily():
    while True: threading.Event().wait(86400); s['slept'] += 1
threading.Thread(target=daily, daemon=True).start()

q = queue.Queue()
def consumer():
    while True:
        try: q.get(timeout=2 * 86400)
        except queue.Empty: s['late'] += 1
        s['queued'] += 1
threading.Thread(target=consumer, daemon=True).start()

async def amain():
    async def ask():
        r, w = await asyncio.open_connection(*echo.getsockname()); w.write(b'hello'); await w.drain()
        d = await r.read(64); w.close(); return len(d)
    while True:
        await asyncio.sleep(43200); s['aslept'] += 1; q.put(1)
        try: assert await asyncio.wait_for(ask(), 5) == 32; await asyncio.wait_for(asyncio.to_thread(work), 5)
        except asyncio.TimeoutError: s['alate'] += 1
threading.Thread(target=lambda: asyncio.run(amain()), daemon=True).start()

def monthly():
    while True:
        time.sleep(30 * 86400)
        s['child'] = abs(float(subprocess.run([sys.executable, '-c', 'import time; print(time.time())'], capture_output=True, text=True, timeout=30).stdout) - time.time())
threading.Thread(target=monthly, daemon=True).start()

ages = []
def files():
    time.sleep(5 * 86400); open('note.txt', 'w').close(); time.sleep(3 * 86400)
    ages.append((time.time() - os.path.getmtime('note.txt')) / 86400); os.remove('note.txt')
threading.Thread(target=files, daemon=True).start()

class LocalDate(datetime.date): pass

class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        db = sqlite3.connect(':memory:'); db.execute('create table t(a, at default CURRENT_TIMESTAMP)'); db.execute('insert into t(a) values (1)')
        sql = [db.execute('select at from t').fetchone()[0], *db.execute("select datetime('now'), date('now', '+1 day'), strftime('%s', 'now'), date('2027-01-31', '+1 month')").fetchone()]
        n = datetime.datetime.now()
        b = json.dumps(dict(s, now=time.time(), days=(time.time() - start) / 86400, mono=(time.monotonic() - mono) / 86400, perf=(time.perf_counter() - perf) / 86400, local=n.isoformat(), utc=datetime.datetime.now(datetime.timezone.utc).isoformat(), today=str(datetime.date.today()),
            datetimeToday=str(datetime.datetime.today().date()), subclassToday=str(LocalDate.today()),
            subclassPreserved=type(LocalDate.today()) is LocalDate, same=type(n) is datetime.datetime, sql=sql, ages=ages)).encode()
        self.send_response(200); self.send_header('content-length', str(len(b))); self.end_headers(); self.wfile.write(b)
ThreadingHTTPServer(('127.0.0.1', int(os.environ['PORT'])), H).serve_forever()
