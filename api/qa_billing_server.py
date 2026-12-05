"""Loopback-only billing harness. Never included in the production image."""
import json
import os
from pathlib import Path
from fastapi import FastAPI
import billing
import database
from contextlib import asynccontextmanager
from test_billing import order, CONFIG

@asynccontextmanager
async def lifespan(app):
    await database.init_db()
    yield


app = FastAPI(lifespan=lifespan)
app.include_router(billing.router)
config = {**CONFIG, 'origin': 'http://127.0.0.1:4199', 'cookie': 'splitboy_purchase'}
if os.environ.get('QA_STRIPE_LIVE') == '1':
    private = json.loads((Path.home() / '.config/patchboy/stripe.json').read_text())
    config.update(key=private['key'], product=private['splitboy_product'], price=private['splitboy_price'], promotion=private['promotion'])
else:
    async def fixture(_config, path, fields=None, idempotency=None):
        if path.startswith('/promotion_codes/'):
            return {'active':True,'code':'bdwong','coupon':{'id':'coupon_fixture'}}
        if path.startswith('/coupons/'):
            return {'valid':True,'percent_off':100,'applies_to':{'products':[config['product']]}}
        if path == '/checkout/sessions':
            return {'url': 'https://checkout.stripe.com/c/pay/fixture'}
        value = order(free='free' in path)
        if 'owned' not in path: value['metadata'].pop('google_sub', None)  # Original receipt migration fixtures.
        if 'unpaid' in path: value['payment_status'] = 'unpaid'
        if 'patchboy' in path: value['metadata']['app'] = 'patchboy-vst'
        if 'refund' in path: value['payment_intent']['latest_charge']['amount_refunded'] = 1
        if 'dispute' in path: value['payment_intent']['latest_charge']['disputed'] = True
        if 'outage' in path: raise billing.HTTPException(503, 'Please try again.')
        return value
    billing.stripe = fixture
billing.configuration = lambda: config
