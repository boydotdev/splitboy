"""Exercise nginx auth before static GET/HEAD/range/conditional delivery."""
import hashlib
import json
from pathlib import Path
import unittest
import urllib.error
import urllib.request

BASE = 'http://127.0.0.1:4199'
ROOT = Path(__file__).resolve().parents[1]


def request(path, kind=None, method='GET', headers=None):
    fields = headers or {}
    if kind: fields['Cookie'] = 'splitboy_purchase=cs_live_' + kind.ljust(24, 'x')
    try: return urllib.request.urlopen(urllib.request.Request(BASE + path, headers=fields, method=method), timeout=30)
    except urllib.error.HTTPError as error: return error


class DownloadTests(unittest.TestCase):
    def test_denied_every_method_alias_and_conditional(self):
        for kind in [None, 'unpaid', 'patchboy', 'refund', 'dispute']:
            for path in ['/downloads/splitboy-latest.pkg', '/downloads/SplitBoy-arm64-mac.zip', '/downloads/splitboy-v1.3.0.pkg', '/downloads/%73plitboy-latest.pkg']:
                for method, headers in [('GET', {}), ('HEAD', {}), ('GET', {'Range':'bytes=0-31'}), ('GET', {'If-Modified-Since':'Wed, 10 Sep 2036 10:00:00 GMT'})]:
                    with self.subTest(kind=kind, path=path, method=method, headers=headers):
                        with request(path, kind, method, headers) as result:
                            self.assertEqual(result.status, 403)
                            self.assertIn('no-store', result.headers['Cache-Control'])
    def test_paid_free_range_head_and_exact_bytes(self):
        expected = json.loads((ROOT / 'web/release/macos.json').read_text())
        for kind in ['paid', 'free']:
            with request('/downloads/splitboy-latest.pkg', kind, 'HEAD') as result:
                self.assertEqual(result.status, 200)
                self.assertEqual(int(result.headers['Content-Length']), expected['size'])
                self.assertEqual(result.read(), b'')
            with request('/downloads/splitboy-latest.pkg', kind, headers={'Range':'bytes=0-31'}) as result:
                self.assertEqual(result.status, 206)
                self.assertEqual(len(result.read()), 32)
                self.assertEqual(result.headers['Content-Range'], f'bytes 0-31/{expected["size"]}')
            with request('/downloads/splitboy-latest.pkg', kind) as result:
                checksum = hashlib.sha256(); size = 0
                for chunk in iter(lambda: result.read(1024*1024), b''):
                    checksum.update(chunk); size += len(chunk)
                self.assertEqual(size, expected['size'])
                self.assertEqual(checksum.hexdigest(), expected['sha256'])
                self.assertIn('no-store', result.headers['Cache-Control'])
    def test_outage_fails_closed_and_internal_authorizer_is_private(self):
        with request('/downloads/splitboy-latest.pkg', 'outage') as result:
            self.assertEqual(result.status, 500)
            self.assertIn('no-store', result.headers['Cache-Control'])
        with request('/_mac_authorize', 'paid') as result: self.assertEqual(result.status, 404)
    def test_google_owned_download_requires_its_account_for_head_and_range(self):
        import sys
        sys.path.insert(0,str(ROOT/'api'))
        import accounts
        from qa_billing_server import config
        from test_billing import ID
        receipt='splitboy_purchase=cs_live_ownedxxxxxxxxxxxxxxxxxxx'
        for sub,status in [('googlebuyer',200),('someoneelse',403)]:
            token=accounts.seal(config,{'kind':'account','sub':sub,'email':'buyer@gmail.com'},3600)
            headers={'Cookie':receipt+'; splitboy_account='+token}
            with request('/downloads/splitboy-latest.pkg',method='HEAD',headers=headers) as response:
                self.assertEqual(response.status,status)
            headers['Range']='bytes=0-31'
            with request('/downloads/splitboy-latest.pkg',headers=headers) as response:
                self.assertEqual(response.status,206 if status==200 else 403)
        with request('/downloads/splitboy-latest.pkg',headers={'Cookie':receipt}) as response:
            self.assertEqual(response.status,403)
    def test_public_manifest_and_browser(self):
        with request('/downloads/splitboy-mac.json') as result:
            self.assertEqual(json.load(result), json.loads((ROOT / 'web/release/macos.json').read_text()))
        with request('/') as result: self.assertEqual(result.status, 200)
        with request('/app') as result:
            self.assertEqual(result.headers['Referrer-Policy'], 'no-referrer')
            self.assertIn("frame-ancestors 'none'", result.headers['Content-Security-Policy'])
            self.assertIn('no-store', result.headers['Cache-Control'])

    def test_desktop_billing_rejects_large_bodies_at_nginx(self):
        req = urllib.request.Request(BASE + '/api/billing/desktop-token', data=b'x' * 16384,
            headers={'Content-Type': 'application/json'})
        with self.assertRaises(urllib.error.HTTPError) as response:
            urllib.request.urlopen(req, timeout=5)
        with response.exception as result:
            self.assertEqual(result.code, 413)
            self.assertIn('nginx', result.read().decode())

    def test_public_update_feed_and_scoped_range_download(self):
        import sys
        sys.path.insert(0, str(ROOT / 'api'))
        import accounts
        from qa_billing_server import config

        with request('/update/macos.json') as result:
            feed = json.load(result)
        manifest = json.loads((ROOT / 'web/release/macos.json').read_text())
        for field in ('size', 'sha256', 'version', 'minimumSystemVersion'):
            self.assertEqual(feed[field], manifest[field])
        self.assertEqual(feed['downloadUrl'], '/update/macos.pkg')
        for path in (feed['downloadUrl'], '/update/%6dacos.pkg', '/update%2fmacos.pkg',
                     '/x/../update//macos.pkg', '/update/macos.pkg?cache=1'):
            for method, headers in [('GET', {}), ('HEAD', {}), ('GET', {'Range': 'bytes=7-37'}),
                                    ('GET', {'If-Modified-Since': 'Wed, 10 Sep 2036 10:00:00 GMT'})]:
                with self.subTest(path=path, method=method, headers=headers):
                    with request(path, method=method, headers=headers) as result:
                        self.assertIn(result.status, (401, 403))
                        self.assertIn('no-store', result.headers['Cache-Control'])
                        self.assertEqual(result.headers['Vary'], 'Authorization')

        def post(endpoint, data, headers=None):
            req = urllib.request.Request(BASE + '/api/billing/' + endpoint, data=json.dumps(data).encode(),
                headers={'Content-Type': 'application/json', **(headers or {})})
            with urllib.request.urlopen(req, timeout=5) as result:
                return json.load(result)

        proof = 'c' * 64
        account = accounts.seal(config, {'kind': 'account', 'sub': 'googlebuyer', 'email': 'buyer@gmail.com'}, 60)
        cookie = 'splitboy_purchase=cs_live_ownedxxxxxxxxxxxxxxxxxxx; splitboy_account=' + account
        with request(feed['downloadUrl'], method='HEAD', headers={'Cookie': cookie}) as result:
            self.assertIn(result.status, (401, 403))
        code = post('desktop-link', {'challenge': hashlib.sha256(proof.encode()).hexdigest()},
                    {'Cookie': cookie, 'Origin': BASE})['code']
        token = post('desktop-token', {'code': code, 'proof': proof})['token']
        headers = {'Authorization': 'Bearer ' + token}
        with request(feed['downloadUrl'], method='HEAD', headers=headers) as result:
            self.assertEqual(result.status, 200)
            self.assertEqual(int(result.headers['Content-Length']), feed['size'])
            etag = result.headers['ETag']
            self.assertEqual(result.read(), b'')
        with request(feed['downloadUrl'], headers={**headers, 'If-None-Match': etag}) as result:
            self.assertEqual(result.status, 304)
            self.assertIn('no-store', result.headers['Cache-Control'])
        with request(feed['downloadUrl'], headers={'If-None-Match': etag}) as result:
            self.assertIn(result.status, (401, 403))
        with request(feed['downloadUrl'], headers={**headers, 'Range': 'bytes=7-37'}) as result:
            self.assertEqual(result.status, 206)
            self.assertEqual(result.headers['Content-Range'], f'bytes 7-37/{feed["size"]}')
            self.assertEqual(result.headers['Vary'], 'Authorization')
            self.assertIn('no-store', result.headers['Cache-Control'])
            self.assertEqual(len(result.read()), 31)
        with request('/downloads/splitboy-latest.pkg', method='HEAD', headers=headers) as result:
            self.assertEqual(result.status, 403)
        with request('/_mac_update_authorize', headers=headers) as result:
            self.assertEqual(result.status, 404)
        with request(feed['downloadUrl'], method='POST', headers=headers) as result:
            self.assertEqual(result.status, 403)

if __name__ == '__main__': unittest.main()
