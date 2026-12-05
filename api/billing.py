"""Stripe is the purchase record; clients never decide whether access is paid."""
import accounts
import asyncio
import base64
import hashlib
import hmac
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from functools import partial

from cryptography.fernet import Fernet, InvalidToken
from database import consume_desktop_link
from fastapi import APIRouter, HTTPException, Request
from fastapi.routing import APIRoute
from fastapi.responses import JSONResponse, Response

class PrivateRoute(APIRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()
        async def private(request):
            try:
                response = await handler(request)
            except HTTPException as error:
                response = JSONResponse({'detail': error.detail}, status_code=error.status_code)
            for header, value in PRIVATE.items():
                response.headers.setdefault(header, value)
            return response
        return private


router = APIRouter(prefix='/api/billing', route_class=PrivateRoute)
SESSION = re.compile(r'^cs_(?:live|test)_[A-Za-z0-9]{12,240}$')
UUID = re.compile(r'^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$', re.I)
PRIVATE = {'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer', 'Vary': 'Cookie'}
DESKTOP_PROOF = re.compile(r'[a-f0-9]{64}')
DESKTOP_TOKEN = re.compile(r'[A-Za-z0-9_-]+={0,2}')
LINK_TTL = 300
DOWNLOAD_TTL = 365 * 86400


def configuration():
    origin = os.environ.get('SPLITBOY_PUBLIC_ORIGIN', 'https://split.boy.dev').rstrip('/')
    return {'key': os.environ.get('STRIPE_SECRET_KEY', ''), 'price': os.environ.get('STRIPE_PRICE_ID', ''),
            'product': os.environ.get('STRIPE_PRODUCT_ID', ''), 'promotion': os.environ.get('STRIPE_PROMOTION_ID', ''), 'live': os.environ.get('STRIPE_MODE') != 'test',
            'origin': origin, 'cookie': '__Host-splitboy_purchase' if origin.startswith('https:') else 'splitboy_purchase'}


def stripe_call(config, path, fields=None, idempotency=None):
    if not config['key'] or not config['price'] or not config['product']:
        raise HTTPException(503, 'Checkout is temporarily unavailable. Please try again.')
    headers = {'Authorization': 'Bearer ' + config['key'], 'Stripe-Version': '2024-06-20'}
    if idempotency:
        headers['Idempotency-Key'] = idempotency
    request = urllib.request.Request('https://api.stripe.com/v1' + path, headers=headers,
        data=urllib.parse.urlencode(fields).encode() if fields else None)
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            return json.load(response)
    except (OSError, ValueError):
        raise HTTPException(503, 'Checkout is temporarily unavailable. Please try again.') from None


async def stripe(config, path, fields=None, idempotency=None):
    return await asyncio.to_thread(partial(stripe_call, config, path, fields, idempotency))


def eligible(order, config):
    lines = order.get('line_items') or {}
    items = lines.get('data') or []
    item = items[0] if len(items) == 1 else {}
    price = item.get('price') or {}
    metadata = order.get('metadata') or {}
    intent = order.get('payment_intent')
    if intent is not None and not isinstance(intent, dict):
        return False
    charge = (intent or {}).get('latest_charge') or {}
    if not isinstance(charge, dict):
        return False
    email = (order.get('customer_details') or {}).get('email')
    total = order.get('amount_total')
    correct = (order.get('status') == 'complete' and order.get('mode') == 'payment'
        and order.get('livemode') is config['live'] and metadata.get('app') == 'splitboy'
        and metadata.get('price') == config['price'] and isinstance(email, str) and '@' in email
        and order.get('currency') == 'usd' and order.get('amount_subtotal') == 1500
        and type(total) is int and 0 <= total <= 1500 and len(items) == 1
        and not lines.get('has_more') and item.get('quantity') == 1
        and price.get('id') == config['price'] and price.get('product') == config['product']
        and price.get('unit_amount') == 1500 and price.get('currency') == 'usd')
    if not correct:
        return False
    if charge and (charge.get('refunded') is not False or charge.get('amount_refunded') != 0 or charge.get('disputed') is not False):
        return False
    if total == 0:
        return order.get('payment_status') in ('paid', 'no_payment_required')
    return (order.get('payment_status') == 'paid' and charge.get('paid') is True
        and charge.get('refunded') is False and charge.get('amount_refunded') == 0
        and charge.get('disputed') is False)


async def verify(session, config, account=None, claim=False):
    if not isinstance(session, str) or not SESSION.fullmatch(session):
        return False
    order = await stripe(config, '/checkout/sessions/' + session + '?expand[]=line_items.data.price&expand[]=payment_intent.latest_charge')
    if not eligible(order, config): return False
    # Retain old bearer receipts until explicitly linked to Google.
    if not account: return not order.get('metadata',{}).get('google_sub')
    owner=order.get('metadata',{}).get('google_sub')
    if owner: return owner==account['sub']
    if not claim or not account['authoritative'] or order['customer_details']['email'].lower()!=account['email'].lower(): return False
    customer=(await accounts.customers(account,config,stripe,True))[0]
    await stripe(config,'/customers/'+customer['id'],{'metadata[splitboy_receipt]':session})
    await stripe(config,'/checkout/sessions/'+session,{'metadata[google_sub]':account['sub']})
    return True


async def body(request):
    data = bytearray()
    async for chunk in request.stream():
        data.extend(chunk)
        if len(data) > 12288:
            raise HTTPException(413, 'Request too large.')
    try:
        value = json.loads(data)
        if not isinstance(value, dict):
            raise ValueError()
        return value
    except (ValueError, UnicodeError):
        raise HTTPException(400, 'Invalid request.') from None


def request_origin(request, config):
    origin = request.headers.get('origin')
    if origin not in {config['origin'], 'https://app.splitboy.com', 'https://splitboy.com'}:
        raise HTTPException(403, 'Open checkout from Splitboy.')
    return origin


attempts = {}


def rate_limit(request):
    now = time.monotonic()
    for ip, (start, _) in list(attempts.items()):
        if now - start > 60:
            del attempts[ip]
    ip = request.headers.get('cf-connecting-ip') or (request.client.host if request.client else '')
    start, count = attempts.get(ip, (now, 0))
    if count >= 12 or len(attempts) >= 10000:
        raise HTTPException(429, 'Too many attempts. Wait a minute, then retry.')
    attempts[ip] = start, count + 1


@router.post('/checkout')
async def checkout(request: Request):
    config = configuration()
    origin = request_origin(request, config)
    account = accounts.require_user(request, config)
    value = await body(request)
    token = value.get('requestId')
    if not isinstance(token, str) or not UUID.fullmatch(token):
        raise HTTPException(400, 'Please retry checkout.')
    rate_limit(request)
    existing=await accounts.restore(account,config,stripe,verify)
    if existing: return JSONResponse({'url':origin+'/app'},headers=PRIVATE)
    customer=(await accounts.customers(account,config,stripe,True))[0]
    fields = {
        'mode': 'payment', 'customer':customer['id'], 'metadata[google_sub]':account['sub'], 'client_reference_id':account['sub'], 'line_items[0][price]': config['price'], 'line_items[0][quantity]': '1',
        'allow_promotion_codes': 'true', 'payment_method_types[0]': 'card',
        'metadata[app]': 'splitboy', 'metadata[price]': config['price'],
        'success_url': origin + '/app?session_id={CHECKOUT_SESSION_ID}',
        'cancel_url': origin + '/app?checkout=cancelled',
    }
    code = value.get('promotionCode', '')
    if not isinstance(code, str) or len(code) > 100:
        raise HTTPException(400, 'Invalid promotion code.')
    if code.strip():
        if not config.get('promotion'):
            raise HTTPException(503, 'Promotion lookup is unavailable. Please try again.')
        promotion = await stripe(config, '/promotion_codes/' + config['promotion'])
        if not promotion.get('active') or promotion.get('code', '').casefold() != code.strip().casefold():
            raise HTTPException(400, 'Invalid promotion code.')
        coupon = await stripe(config, '/coupons/' + promotion['coupon']['id'] + '?expand[]=applies_to')
        if not coupon.get('valid') or coupon.get('percent_off') != 100 or config['product'] not in coupon.get('applies_to', {}).get('products', []):
            raise HTTPException(400, 'This promotion does not apply to the Mac app.')
        del fields['allow_promotion_codes']
        fields['discounts[0][promotion_code]'] = config['promotion']
    order = await stripe(config, '/checkout/sessions', fields, 'splitboy-' + account['sub'] + '-' + token)
    url = order.get('url', '')
    if not isinstance(url, str) or urllib.parse.urlsplit(url).netloc != 'checkout.stripe.com' or not url.startswith('https://'):
        raise HTTPException(503, 'Checkout is temporarily unavailable. Please try again.')
    return JSONResponse({'url': url}, headers=PRIVATE)


@router.get('/auth')
async def auth(request: Request):
    response=JSONResponse({})
    data=accounts.challenge(request,response,configuration())
    response.body=json.dumps(data).encode();response.headers['content-length']=str(len(response.body))
    return response


@router.post('/auth/login')
async def login(request: Request):
    rate_limit(request)
    config=configuration();request_origin(request,config)
    response=JSONResponse({})
    data=await accounts.login(request,response,config,(await body(request)).get('credential'))
    response.body=json.dumps(data).encode();response.headers['content-length']=str(len(response.body))
    return response


@router.post('/auth/logout')
async def logout(request: Request):
    config=configuration();request_origin(request,config)
    response=JSONResponse({'ok':True});accounts.logout(response,config)
    return response


@router.api_route('/access', methods=['GET', 'POST'])
async def access(request: Request):
    config = configuration()
    if request.method == 'POST': request_origin(request, config)
    account=accounts.user(request,config)
    session = request.cookies.get(config['cookie'])
    if request.method == 'POST': session = (await body(request)).get('sessionId')
    permitted=await verify(session,config,account,request.method=='POST')
    if not permitted and account and request.method=='GET':
        session=await accounts.restore(account,config,stripe,verify)
        permitted=bool(session)
    if not permitted:
        return JSONResponse({'error': 'No completed purchase found for this Google account.' if account else 'Sign in with Google to download your purchase.'}, status_code=403 if account else 401, headers=PRIVATE)
    response = JSONResponse({'ok': True,'account':{'email':account['email']} if account else None}, headers=PRIVATE)
    response.set_cookie(config['cookie'], session, max_age=365*24*60*60, httponly=True,
        secure=config['origin'].startswith('https:'), samesite='lax', path='/')
    return response


@router.get('/authorize')
async def authorize(request: Request):
    config = configuration()
    permitted = await verify(request.cookies.get(config['cookie']), config, accounts.user(request,config))
    return Response(status_code=204 if permitted else 403, headers=PRIVATE)


desktop_attempts = {}
desktop_window = -1


def limit_desktop(operation, key, maximum):
    global desktop_window
    window = int(time.monotonic()) // 60
    if window != desktop_window:
        desktop_attempts.clear()
        desktop_window = window
    bucket = (operation, key)
    count = desktop_attempts.get(bucket, 0)
    if count >= maximum or (not count and len(desktop_attempts) >= 10000):
        raise HTTPException(429, 'Too many update requests. Wait a minute, then retry.')
    desktop_attempts[bucket] = count + 1


def desktop_cipher(config):
    if not config['key']:
        raise HTTPException(503, 'Mac update authorization is temporarily unavailable.')
    context = ('splitboy-desktop-updates:' + config['origin']).encode()
    key = hmac.digest(config['key'].encode(), context, hashlib.sha256)
    return Fernet(base64.urlsafe_b64encode(key))


def read_desktop_token(config, token, scope, ttl):
    if not isinstance(token, str) or len(token) > 2048 or not DESKTOP_TOKEN.fullmatch(token):
        return None
    try:
        claims = json.loads(desktop_cipher(config).decrypt(token.encode(), ttl=ttl))
    except InvalidToken:
        return None
    return claims if claims['scope'] == scope else None


@router.post('/desktop-link')
async def desktop_link(request: Request):
    config = configuration()
    if request.headers.get('origin') != config['origin']:
        raise HTTPException(403, 'Open the Mac download page to link updates.')
    account = accounts.require_user(request, config)
    challenge = (await body(request)).get('challenge')
    if not isinstance(challenge, str) or not DESKTOP_PROOF.fullmatch(challenge):
        raise HTTPException(400, 'Invalid desktop link request.')
    limit_desktop('link', account['sub'], 12)
    receipt = request.cookies.get(config['cookie'])
    if not await verify(receipt, config, account):
        raise HTTPException(403, 'A completed Mac purchase is required.')
    claims = {'scope': 'link', 'challenge': challenge, 'receipt': receipt, 'sub': account['sub']}
    code = desktop_cipher(config).encrypt(json.dumps(claims).encode()).decode()
    return {'code': code}


@router.post('/desktop-token')
async def desktop_token(request: Request):
    config = configuration()
    value = await body(request)
    proof = value.get('proof')
    link = (read_desktop_token(config, value.get('code'), 'link', LINK_TTL)
            if isinstance(proof, str) and DESKTOP_PROOF.fullmatch(proof) else None)
    if not link or not hmac.compare_digest(link['challenge'], hashlib.sha256(proof.encode()).hexdigest()):
        # A proxy may share one peer address across many devices. Its malformed
        # request budget must not block a valid proof from a different device.
        limit_desktop('invalid-exchange', request.client.host if request.client else '', 120)
        raise HTTPException(403, 'Invalid or expired desktop link code.')
    limit_desktop('exchange-account', link['sub'], 12)
    if not await verify(link['receipt'], config, {'sub': link['sub']}):
        raise HTTPException(403, 'A completed Mac purchase is required.')
    now = int(time.time())
    # Bound stored replay records while preserving one exchange for every issued code.
    digest = hashlib.sha256(base64.urlsafe_b64decode(value['code'])).hexdigest()
    if not await consume_desktop_link(digest, now, now + LINK_TTL + 60):
        raise HTTPException(403, 'Invalid or expired desktop link code.')
    claims = {'scope': 'download', 'receipt': link['receipt'], 'sub': link['sub']}
    token = desktop_cipher(config).encrypt(json.dumps(claims).encode()).decode()
    return {'token': token}


@router.get('/desktop-authorize')
async def desktop_authorize(request: Request):
    config = configuration()
    scheme, _, token = request.headers.get('authorization', '').partition(' ')
    headers = {**PRIVATE, 'Vary': 'Authorization'}
    if scheme.lower() != 'bearer':
        return Response(status_code=401, headers={**headers, 'WWW-Authenticate': 'Bearer'})
    claims = read_desktop_token(config, token, 'download', DOWNLOAD_TTL)
    if not claims:
        return Response(status_code=403, headers=headers)
    try:
        limit_desktop('authorize', claims['sub'], 60)
        permitted = await verify(claims['receipt'], config, {'sub': claims['sub']})
    except HTTPException as error:
        return Response(status_code=error.status_code, headers=headers)
    return Response(status_code=204 if permitted else 403, headers=headers)
