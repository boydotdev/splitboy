"""Run inside an isolated built API image: python < api/qa_image_smoke.py."""
import json
import os
import subprocess
import time
import urllib.error
import urllib.request

child = subprocess.Popen(['python', '-m', 'uvicorn', 'main:app', '--host', '127.0.0.1', '--port', '8787', '--no-access-log'],
    env={**os.environ, 'STRIPE_SECRET_KEY':'image-smoke-fixture'})
try:
    for _ in range(50):
        if child.poll() is not None:
            raise RuntimeError('Built API exited during startup')
        try:
            response = urllib.request.urlopen('http://127.0.0.1:8787/api/billing/auth', timeout=1)
            break
        except OSError:
            time.sleep(.2)
    else:
        raise RuntimeError('Built API did not start')
    with response:
        data = json.load(response)
        assert response.status == 200 and len(data['nonce']) == 32 and data['account'] is None
        assert 'no-store' in response.headers['Cache-Control']
        assert 'HttpOnly' in response.headers['Set-Cookie']
    print('Built API starts and serves Google sign-in challenge; no external network or real credentials used.')
finally:
    child.terminate()
    child.wait(timeout=10)
