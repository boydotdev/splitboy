import io
import unittest
from unittest.mock import patch
import urllib.error
import verify_billing_api as check

class Response(io.BytesIO):
    status=200
    def __init__(self,body,private=True):
        super().__init__(body)
        self.headers={'Cache-Control':'private, no-store' if private else 'public','Set-Cookie':'__Host-splitboy_nonce=value; HttpOnly'}

class ReadinessTests(unittest.TestCase):
    def test_old_api_or_incomplete_response_blocks_web_release(self):
        for body,private in [(b'{"detail":"Not Found"}',True),(b'{"nonce":"wrong","account":null}',True),(b'{"nonce":"'+b'n'*32+b'","account":null}',False)]:
            with patch.object(check.urllib.request,'urlopen',return_value=Response(body,private)):
                with self.assertRaises(RuntimeError):check.wait_until_ready(timeout=0)
        with patch.object(check.urllib.request,'urlopen',side_effect=urllib.error.HTTPError('url',404,'missing',{},None)):
            with self.assertRaises(RuntimeError):check.wait_until_ready(timeout=0)
    def test_ready_api_allows_web_release(self):
        with patch.object(check.urllib.request, 'urlopen', side_effect=[
            Response(b'{"nonce":"' + b'n' * 32 + b'","account":null}'),
            urllib.error.HTTPError('url', 401, 'denied', {'Cache-Control': 'private, no-store',
                                                        'Vary': 'Authorization'}, None),
        ]):
            check.wait_until_ready(timeout=0)
    def test_google_ready_without_desktop_authorizer_blocks_web_release(self):
        with patch.object(check.urllib.request, 'urlopen', side_effect=[
            Response(b'{"nonce":"' + b'n' * 32 + b'","account":null}'),
            urllib.error.HTTPError('url', 404, 'missing', {}, None),
        ]):
            with self.assertRaises(RuntimeError):
                check.wait_until_ready(timeout=0)

if __name__=='__main__':unittest.main()
