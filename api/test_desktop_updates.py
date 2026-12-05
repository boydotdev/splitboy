import asyncio
import hashlib
import json
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import AsyncMock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

import accounts
import billing
import database
from test_billing import CONFIG, ID, order


class DesktopUpdateTests(unittest.TestCase):
    def setUp(self):
        app = FastAPI()
        app.include_router(billing.router)
        self.browser = TestClient(app, base_url=CONFIG['origin'])
        self.desktop = TestClient(app, base_url=CONFIG['origin'])
        self.proof = 'a' * 64
        self.challenge = hashlib.sha256(self.proof.encode()).hexdigest()
        self.order = order()
        self.configure = patch.object(billing, 'configuration', return_value=CONFIG)
        self.configure.start()
        self.addCleanup(self.configure.stop)
        self.stripe_patch = patch.object(billing, 'stripe', new=AsyncMock(return_value=self.order))
        self.stripe = self.stripe_patch.start()
        self.addCleanup(self.stripe_patch.stop)
        self.addCleanup(self.browser.close)
        self.addCleanup(self.desktop.close)
        billing.desktop_attempts.clear()
        clock = self.enterContext(patch.object(billing, 'time', wraps=time))
        clock.monotonic.return_value = 120
        directory = self.enterContext(TemporaryDirectory())
        self.enterContext(patch.object(database, 'DB_PATH', Path(directory) / 'billing.sqlite'))
        self.enterContext(patch.object(database, 'STEMS_DIR', Path(directory) / 'stems'))
        asyncio.run(database.init_db())

    def authenticate(self, sub='googlebuyer'):
        claims = {'kind': 'account', 'sub': sub, 'email': 'fixture@example.test'}
        self.browser.cookies.set(accounts.cookie_name(CONFIG, 'account'), accounts.seal(CONFIG, claims, 3600))
        self.browser.cookies.set(CONFIG['cookie'], ID)

    def link(self, origin=CONFIG['origin']):
        return self.browser.post('/api/billing/desktop-link', json={'challenge': self.challenge},
                                 headers={'Origin': origin})

    def exchange(self, code, proof=None):
        return self.desktop.post('/api/billing/desktop-token', json={'code': code, 'proof': proof or self.proof})

    def authorize(self, token):
        headers = {'Authorization': 'Bearer ' + token} if token else {}
        return self.desktop.get('/api/billing/desktop-authorize', headers=headers)

    def test_only_a_current_purchase_owner_on_the_canonical_site_can_link(self):
        self.assertEqual(self.link().status_code, 401)
        self.authenticate('another-buyer')
        self.assertEqual(self.link().status_code, 403)
        self.authenticate()
        self.assertEqual(self.link('https://other.example').status_code, 403)
        self.order['status'] = 'open'
        self.assertEqual(self.link().status_code, 403)

    def test_link_exchange_scope_proof_and_download_revocation(self):
        self.authenticate()
        response = self.link()
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers['cache-control'], 'private, no-store')
        code = response.json()['code']
        self.assertNotIn(ID, code)
        self.assertEqual(self.exchange(code, 'b' * 64).status_code, 403)
        self.assertEqual(self.authorize(code).status_code, 403)
        token = self.exchange(code).json()['token']
        self.assertNotIn(ID, token)
        self.assertEqual(self.exchange(token).status_code, 403)
        self.assertEqual(self.authorize(None).status_code, 401)
        self.assertEqual(self.authorize('a' + token).status_code, 403)
        result = self.authorize(token)
        self.assertEqual(result.status_code, 204)
        self.assertEqual(result.headers['vary'], 'Authorization')
        self.assertEqual(self.desktop.get('/api/billing/authorize',
                         headers={'Authorization': 'Bearer ' + token}).status_code, 403)
        self.assertEqual(self.desktop.get('/api/billing/auth').json()['account'], None)
        self.order['payment_intent']['latest_charge']['amount_refunded'] = 1
        self.assertEqual(self.authorize(token).status_code, 403)

    def test_simultaneous_exchanges_of_one_code_issue_only_one_token(self):
        self.authenticate()
        code = self.link().json()['code']
        with ThreadPoolExecutor(2) as pool:
            results = list(pool.map(self.exchange, [code, code]))
        self.assertEqual(sorted(response.status_code for response in results), [200, 403])
        self.assertEqual(self.exchange(code).status_code, 403)

    def test_refund_or_dispute_between_link_and_exchange_blocks_issuance(self):
        self.authenticate()
        code = self.link().json()['code']
        charge = self.order['payment_intent']['latest_charge']
        charge['disputed'] = True
        self.assertEqual(self.exchange(code).status_code, 403)
        charge['disputed'] = False
        charge['amount_refunded'] = 1
        self.assertEqual(self.exchange(code).status_code, 403)

    def test_forged_network_headers_cannot_expand_account_limits(self):
        self.authenticate()
        for i in range(12):
            self.assertEqual(self.browser.post('/api/billing/desktop-link', json={'challenge': self.challenge},
                headers={'Origin': CONFIG['origin'], 'CF-Connecting-IP': f'192.0.2.{i}'}).status_code, 200)
        self.assertEqual(self.browser.post('/api/billing/desktop-link', json={'challenge': self.challenge},
            headers={'Origin': CONFIG['origin'], 'CF-Connecting-IP': '192.0.2.99'}).status_code, 429)

    def test_malformed_exchange_and_paid_range_authorization_have_bounded_budgets(self):
        self.authenticate()
        token = self.exchange(self.link().json()['code']).json()['token']
        for _ in range(60):
            self.assertEqual(self.authorize(token).status_code, 204)
        self.assertEqual(self.authorize(token).status_code, 429)
        for _ in range(120):
            self.assertEqual(self.exchange('bad').status_code, 403)
        self.assertEqual(self.exchange('bad').status_code, 429)
        # A bad request budget shared by a proxy cannot block a valid buyer.
        self.assertEqual(self.exchange(self.link().json()['code']).status_code, 200)

    def test_link_and_download_credentials_expire(self):
        cipher = billing.desktop_cipher(CONFIG)
        for scope, ttl in [('link', billing.LINK_TTL), ('download', billing.DOWNLOAD_TTL)]:
            claims = {'scope': scope, 'challenge': self.challenge, 'receipt': ID, 'sub': 'googlebuyer'}
            token = cipher.encrypt_at_time(json.dumps(claims).encode(), int(time.time()) - ttl - 1).decode()
            response = self.exchange(token) if scope == 'link' else self.authorize(token)
            self.assertEqual(response.status_code, 403)
        self.stripe.assert_not_called()
