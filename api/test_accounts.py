import unittest
from unittest.mock import patch,AsyncMock
from fastapi import FastAPI
from fastapi.testclient import TestClient
import accounts,billing
from test_billing import CONFIG,ID,REQUEST_ID,order

class AccountsTests(unittest.TestCase):
    def setUp(self):
        app=FastAPI();app.include_router(billing.router)
        self.client=TestClient(app,base_url=CONFIG['origin'])
        p=patch.object(billing,'configuration',return_value=CONFIG);p.start();self.addCleanup(p.stop)
        billing.attempts.clear()
    def post(self,path,value): return self.client.post('/api/billing/'+path,json=value,headers={'Origin':CONFIG['origin']})
    def login(self,**overrides):
        nonce=self.client.get('/api/billing/auth').json()['nonce']
        profile={'sub':'googlebuyer','email':'buyer@gmail.com','email_verified':True,'nonce':nonce,**overrides}
        with patch.object(accounts,'verify_google',new=AsyncMock(return_value=profile)):
            return self.post('auth/login',{'credential':'fixture'})
    def test_nonce_and_verified_google_identity_required(self):
        self.assertEqual(self.post('auth/login',{'credential':'fixture'}).status_code,401)
        for override in [{'nonce':'wrong'},{'email_verified':False},{'sub':"bad'query"}]:
            self.assertEqual(self.login(**override).status_code,401)
        response=self.login();self.assertEqual(response.status_code,200)
        self.assertIn('HttpOnly',response.headers['set-cookie'])
        self.assertIn('no-store',response.headers['cache-control'])
        self.assertEqual(self.client.get('/api/billing/auth').json()['account']['email'],'buyer@gmail.com')
        response=self.post('auth/logout',{});self.assertEqual(response.status_code,200)
        self.assertIsNone(self.client.get('/api/billing/auth').json()['account'])
    def test_new_order_denies_anonymous_and_wrong_google_account(self):
        with patch.object(billing,'stripe',new=AsyncMock(return_value=order())):
            self.assertEqual(self.post('checkout',{'requestId':REQUEST_ID}).status_code,401)
            self.assertEqual(self.post('access',{'sessionId':ID}).status_code,401)
            self.login(sub='someoneelse')
            self.assertEqual(self.post('access',{'sessionId':ID}).status_code,403)
            self.client.cookies.set(CONFIG['cookie'],ID)
            self.assertEqual(self.client.get('/api/billing/authorize').status_code,403)
    def test_signed_account_expiry_tampering_and_origin(self):
        value={'kind':'account','sub':'googlebuyer','email':'buyer@gmail.com'}
        for token in [accounts.seal(CONFIG,value,-10),accounts.seal(CONFIG,value,3600)+'x']:
            self.client.cookies.set(accounts.cookie_name(CONFIG,'account'),token)
            self.assertIsNone(self.client.get('/api/billing/auth').json()['account'])
        self.assertEqual(self.client.post('/api/billing/auth/logout',json={},headers={'Origin':'https://evil.test'}).status_code,403)
    def test_fresh_browser_restores_paginated_orders_without_rebuying(self):
        self.login();calls=[]
        async def stripe(config,path,fields=None,idempotency=None):
            calls.append(path);self.assertIsNone(fields)
            if path.startswith('/customers/search?'):return {'data':[{'id':'cus_buyer','metadata':{'boy_google_sub':'googlebuyer'}}]}
            if path.startswith('/checkout/sessions?'):
                if 'starting_after=' in path:return {'data':[{'id':ID,'metadata':order()['metadata']}]}
                return {'data':[{'id':'cs_live_unrelatedxxxxxxxxxxxxxxx','metadata':{'app':'patchboy-vst','google_sub':'googlebuyer'}}],'has_more':True}
            return order()
        with patch.object(billing,'stripe',new=stripe):
            response=self.client.get('/api/billing/access');self.assertEqual(response.status_code,200)
            self.assertEqual(self.client.get('/api/billing/authorize').status_code,204)
            self.assertEqual(self.post('checkout',{'requestId':REQUEST_ID}).json()['url'],CONFIG['origin']+'/app')
        self.assertTrue(any('starting_after=' in path for path in calls))
    def test_legacy_receipt_link_and_refund_revocation(self):
        legacy=order();del legacy['metadata']['google_sub'];legacy['customer_details']['email']='buyer@gmail.com'
        customer={'id':'cus_buyer','metadata':{'boy_google_sub':'googlebuyer'}}
        async def stripe(config,path,fields=None,idempotency=None):
            if path.startswith('/customers/search?'):return {'data':[customer]}
            if path=='/customers/cus_buyer':customer['metadata']['splitboy_receipt']=fields['metadata[splitboy_receipt]'];return customer
            if path=='/checkout/sessions/'+ID:legacy['metadata']['google_sub']=fields['metadata[google_sub]'];return legacy
            if path.startswith('/checkout/sessions?'):return {'data':[]}
            return legacy
        with patch.object(billing,'stripe',new=stripe):
            self.assertEqual(self.post('access',{'sessionId':ID}).status_code,200)
            self.login(email='other@gmail.com');self.assertEqual(self.post('access',{'sessionId':ID}).status_code,403)
            self.login();self.assertEqual(self.post('access',{'sessionId':ID}).status_code,200)
            self.assertEqual(legacy['metadata']['google_sub'],'googlebuyer')
            self.client.cookies.clear();self.login()
            self.assertEqual(self.client.get('/api/billing/access').status_code,200)
            legacy['payment_intent']['latest_charge']['disputed']=True
            self.assertEqual(self.client.get('/api/billing/authorize').status_code,403)
            self.assertEqual(self.client.get('/api/billing/access').status_code,403)
            self.client.cookies.clear();self.assertEqual(self.post('access',{'sessionId':ID}).status_code,401)

if __name__=='__main__':unittest.main()
