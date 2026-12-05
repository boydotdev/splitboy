import unittest
from unittest.mock import patch, AsyncMock
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
import billing
import accounts

CONFIG={'promotion':'promo_fixture','key':'fixture','product':'prod_splitboy','price':'price_splitboy','live':True,'origin':'https://split.boy.dev','cookie':'__Host-splitboy_purchase'}
ID='cs_live_abcdefghijklmnopqrstuvwxyz'
REQUEST_ID='11111111-1111-4111-8111-111111111111'


def order(free=False):
    return {'status':'complete','mode':'payment','livemode':True,'metadata':{'app':'splitboy','price':CONFIG['price'],'google_sub':'googlebuyer'},
        'customer_details':{'email':'buyer@example.test'},'currency':'usd','amount_subtotal':1500,'amount_total':0 if free else 1500,
        'payment_status':'paid','line_items':{'has_more':False,'data':[{'quantity':1,'price':{'id':CONFIG['price'],'product':CONFIG['product'],'unit_amount':1500,'currency':'usd'}}]},
        'payment_intent':None if free else {'latest_charge':{'paid':True,'refunded':False,'amount_refunded':0,'disputed':False}}}


class BillingTests(unittest.TestCase):
    def setUp(self):
        app=FastAPI();app.include_router(billing.router)
        self.client=TestClient(app,base_url=CONFIG['origin']);billing.attempts.clear()
        p=patch.object(billing,'configuration',return_value=CONFIG);p.start();self.addCleanup(p.stop)
        self.account={'kind':'account','sub':'googlebuyer','email':'buyer@example.test','authoritative':False}
        self.client.cookies.set(accounts.cookie_name(CONFIG,'account'),accounts.seal(CONFIG,self.account,3600))
        for target, value in [('restore',None),('customers',[{'id':'cus_buyer'}])]:
            p=patch.object(accounts,target,new=AsyncMock(return_value=value));p.start();self.addCleanup(p.stop)
    def post(self,path,data,origin=CONFIG['origin']):
        return self.client.post('/api/billing/'+path,json=data,headers={'Origin':origin})
    def test_completed_paid_and_actual_live_free_order(self):
        for free in [False,True]:
            with patch.object(billing,'stripe',new=AsyncMock(return_value=order(free))):
                result=self.post('access',{'sessionId':ID})
                self.assertEqual(result.status_code,200)
                cookie=result.headers['set-cookie']
                for flag in ['HttpOnly','Secure','SameSite=lax','Path=/']:self.assertIn(flag,cookie)
                self.assertEqual(self.client.get('/api/billing/authorize').status_code,204)
                self.assertEqual(self.client.get('/api/billing/access').status_code,200)
                self.assertIn('no-store',result.headers['cache-control'])
        free=order(True);free['payment_status']='no_payment_required'
        self.assertTrue(billing.eligible(free,CONFIG))
    def test_wrong_product_unpaid_refunded_disputed_and_forged_receipts(self):
        mutations=[lambda s:s.update(status='open'),lambda s:s.update(payment_intent='pi_unexpanded'),lambda s:s.update(payment_status='unpaid'),lambda s:s.update(livemode=False),
            lambda s:s['metadata'].update(app='patchboy-vst'),lambda s:s['metadata'].update(price='other'),
            lambda s:s['line_items']['data'][0]['price'].update(product='other'),lambda s:s['line_items']['data'][0].update(quantity=2),
            lambda s:s.update(amount_subtotal=1),lambda s:s.update(currency='eur'),
            lambda s:s['payment_intent']['latest_charge'].update(refunded=True),lambda s:s['payment_intent']['latest_charge'].update(amount_refunded=1),
            lambda s:s['payment_intent']['latest_charge'].update(disputed=True),lambda s:s['customer_details'].update(email=None)]
        for change in mutations:
            value=order();change(value)
            with patch.object(billing,'stripe',new=AsyncMock(return_value=value)):
                self.assertEqual(self.post('access',{'sessionId':ID}).status_code,403)
        with patch.object(billing,'stripe',new=AsyncMock()) as stripe:
            self.assertEqual(self.post('access',{'sessionId':'../../bad'}).status_code,403);stripe.assert_not_called()
        zero=order(True);zero['payment_status']='unpaid';self.assertFalse(billing.eligible(zero,CONFIG))
    def test_checkout_has_fixed_price_metadata_and_redirects(self):
        with patch.object(billing,'stripe',new=AsyncMock(return_value={'url':'https://checkout.stripe.com/c/pay/example'})) as stripe:
            result=self.post('checkout',{'requestId':REQUEST_ID,'price':'evil','amount':0,'success_url':'https://evil.test'})
            self.assertEqual(result.status_code,200)
            args=stripe.call_args.args;fields=args[2]
            self.assertEqual(fields['line_items[0][price]'],CONFIG['price']);self.assertEqual(fields['line_items[0][quantity]'],'1')
            self.assertEqual(fields['metadata[app]'],'splitboy');self.assertEqual(fields['allow_promotion_codes'],'true')
            self.assertEqual(fields['success_url'],CONFIG['origin']+'/app?session_id={CHECKOUT_SESSION_ID}')
            self.assertNotIn('payment_method_collection',fields)
            self.assertEqual(args[3],'splitboy-googlebuyer-'+REQUEST_ID)
    def test_server_applies_only_the_existing_valid_product_promotion(self):
        promotion={'active':True,'code':'bdwong','coupon':{'id':'coupon_fixture'}}
        coupon={'valid':True,'percent_off':100,'applies_to':{'products':[CONFIG['product']]}}
        with patch.object(billing,'stripe',new=AsyncMock(side_effect=[promotion,coupon,{'url':'https://checkout.stripe.com/c/pay/fixture'}])) as stripe:
            result=self.post('checkout',{'requestId':REQUEST_ID,'promotionCode':' BDWONG '})
            self.assertEqual(result.status_code,200)
            fields=stripe.call_args.args[2]
            self.assertEqual(fields['discounts[0][promotion_code]'],CONFIG['promotion'])
            self.assertNotIn('allow_promotion_codes',fields)
            self.assertNotIn('payment_method_collection',fields)
            self.assertIn('expand[]=applies_to',stripe.call_args_list[1].args[1])
        for code, active in [('wrong', True), ('bdwong', False)]:
            with patch.object(billing,'stripe',new=AsyncMock(return_value={**promotion,'active':active})) as stripe:
                self.assertEqual(self.post('checkout',{'requestId':REQUEST_ID,'promotionCode':code}).status_code,400)
                self.assertEqual(stripe.call_count,1)
        with patch.object(billing,'stripe',new=AsyncMock(side_effect=[promotion,{**coupon,'applies_to':{'products':['patchboy']}}])) as stripe:
            self.assertEqual(self.post('checkout',{'requestId':REQUEST_ID,'promotionCode':'bdwong'}).status_code,400)
            self.assertEqual(stripe.call_count,2)

    def test_cross_origin_invalid_json_and_size_limits(self):
        with patch.object(billing,'stripe',new=AsyncMock()) as stripe:
            self.assertEqual(self.post('checkout',{'requestId':REQUEST_ID},'https://evil.test').status_code,403)
            self.assertEqual(self.post('access',{'sessionId':ID},'https://evil.test').status_code,403)
            self.assertEqual(self.post('checkout',{'requestId':'bad'}).status_code,400)
            self.assertEqual(self.post('checkout',{'data':'x'*15000}).status_code,413)
            self.assertEqual(self.post('checkout',[]).status_code,400);stripe.assert_not_called()
    def test_stripe_outage_fails_closed_with_retry(self):
        with patch.object(billing,'stripe',new=AsyncMock(side_effect=HTTPException(503,'Please try again.'))):
            result=self.post('access',{'sessionId':ID})
            self.assertEqual(result.status_code,503);self.assertIn('no-store',result.headers['cache-control'])
            self.assertNotIn('set-cookie',result.headers)
    def test_request_rate_limit(self):
        with patch.object(billing,'stripe',new=AsyncMock(return_value={'url':'https://checkout.stripe.com/c/pay/example'})):
            for i in range(12):self.assertEqual(self.post('checkout',{'requestId':REQUEST_ID}).status_code,200)
            self.assertEqual(self.post('checkout',{'requestId':REQUEST_ID}).status_code,429)

if __name__=='__main__':unittest.main()
