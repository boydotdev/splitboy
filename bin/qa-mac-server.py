#!/usr/bin/env python3
"""Run the production nginx config against a loopback-only billing harness."""
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile

def stop(_signal, _frame):
    raise SystemExit(0)


signal.signal(signal.SIGTERM, stop)
ROOT = Path(__file__).resolve().parents[1]
nginx = shutil.which('nginx') or '/opt/homebrew/opt/nginx/bin/nginx'
with tempfile.TemporaryDirectory(prefix='splitboy-nginx-') as directory:
    config = (ROOT / 'web/nginx.conf').read_text().replace('listen 80;', 'listen 4199;')
    config = config.replace('/usr/share/nginx/html', str(ROOT / 'web/dist'))
    config = config.replace('srv-captain--splitboy-api:8787', '127.0.0.1:8799')
    mime = Path(nginx).resolve().parents[1] / 'conf/mime.types'
    if not mime.exists(): mime = Path('/opt/homebrew/etc/nginx/mime.types')
    path = Path(directory) / 'nginx.conf'
    path.write_text(f'pid {directory}/nginx.pid;\nerror_log {directory}/error.log;\nevents {{}}\nhttp {{ include {mime}; access_log off;\n' + config + '\n}')
    api = subprocess.Popen([sys.executable, '-m', 'uvicorn', 'qa_billing_server:app', '--host', '127.0.0.1', '--port', '8799', '--no-access-log'], cwd=ROOT/'api', env={**os.environ, 'SPLITBOY_DATA_DIR': directory,
        'SPLITBOY_DB_PATH': str(Path(directory) / 'qa.sqlite')})
    web = subprocess.Popen([nginx, '-p', directory, '-c', str(path), '-g', 'daemon off;'])
    try:
        web.wait()
    except KeyboardInterrupt:
        pass
    finally:
        web.terminate(); api.terminate()
        web.wait(); api.wait()
