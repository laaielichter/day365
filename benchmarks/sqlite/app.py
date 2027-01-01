"""One disposable ledger, queried on both sides of leap midnight."""
import json
import os
import sqlite3
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

db = sqlite3.connect(':memory:')
db.execute('create table events (created text default current_timestamp)')
db.execute('insert into events default values')
db.commit()

def sample():
    sql, created = db.execute("select date('now'), date(created) from events").fetchone()
    return dict(wall=time.strftime('%Y-%m-%d', time.gmtime()), sql=sql, created=created)

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(json.dumps(sample()).encode())

if __name__ == '__main__':
    HTTPServer(('127.0.0.1', int(os.environ['PORT'])), Handler).serve_forever()
