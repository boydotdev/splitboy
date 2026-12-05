#!/usr/bin/env python3
"""Check the public Mac boundary using a saved, real receipt; never log its URL."""
import argparse
import hashlib
import http.cookiejar
import json
from pathlib import Path
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[1]


def verify(origin, receipt_path):
    expected = json.loads((ROOT / 'web/release/macos.json').read_text())
    jar = http.cookiejar.CookieJar()
    client = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
    # Cloudflare rejects the default Python-urllib agent before requests reach nginx.
    client.addheaders = [('User-Agent', 'todoboy-release-verifier/1.0')]
    download = origin + '/downloads/splitboy-latest.pkg'
    for method, headers in [('GET', {}), ('HEAD', {}), ('GET', {'Range': 'bytes=0-31'})]:
        try:
            client.open(urllib.request.Request(download, method=method, headers=headers), timeout=30)
        except urllib.error.HTTPError as error:
            if error.code != 403 or 'no-store' not in error.headers.get('Cache-Control', ''):
                raise RuntimeError('Anonymous Mac download did not fail closed') from None
        else:
            raise RuntimeError('Anonymous Mac download bypassed purchase')
    saved = json.loads(receipt_path.read_text())
    receipt = saved['sessionId']
    # Older QA receipts remain unlinked. A Google-linked QA order also needs
    # its private signed-in browser cookie, refreshed by explicit live QA.
    if saved.get('accountCookie'):
        cookie = saved['accountCookie']
        if not isinstance(cookie, str) or not cookie.startswith('__Host-splitboy_account=') or len(cookie)>4096 or any(c in cookie for c in (chr(13), chr(10), ';')):
            raise RuntimeError('Invalid private QA account cookie')
        client.addheaders.append(('Cookie', cookie + '; __Host-splitboy_purchase=' + receipt))
    request = urllib.request.Request(origin + '/api/billing/access',
        data=json.dumps({'sessionId': receipt}).encode(),
        headers={'Content-Type': 'application/json', 'Origin': origin})
    with client.open(request, timeout=30) as response:
        if not json.load(response).get('ok'):
            raise RuntimeError('Saved Mac receipt was rejected')
    checksum = hashlib.sha256()
    size = 0
    with client.open(download, timeout=300) as response:
        if 'no-store' not in response.headers.get('Cache-Control', ''):
            raise RuntimeError('Mac download is cacheable')
        for chunk in iter(lambda: response.read(1024 * 1024), b''):
            checksum.update(chunk)
            size += len(chunk)
    if size != expected['size'] or checksum.hexdigest() != expected['sha256']:
        raise RuntimeError('Purchased installer differs from reviewed release')
    print('Anonymous GET/HEAD/range denied; real Mac receipt restored; full installer checksum verified.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--origin', default='https://split.boy.dev')
    parser.add_argument('--receipt', type=Path, default=Path.home() / '.config/patchboy/splitboy-mac-receipt.json')
    args = parser.parse_args()
    try:
        verify(args.origin, args.receipt)
    except (OSError, ValueError):
        raise SystemExit('Mac purchase verification failed. Check the saved release receipt and service availability.') from None
