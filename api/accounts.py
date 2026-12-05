"""Google identity and Stripe-owned account lookup, without a second order database."""
import asyncio
import base64
import hashlib
import hmac
import json
import re
import secrets
import time
from urllib.parse import urlencode
from fastapi import HTTPException
from google.oauth2 import id_token
from google.auth.transport.requests import Request as GoogleRequest

GOOGLE_CLIENT_ID = '532088205401-is344hnilmckefu8ts635t9vq9nd79mv.apps.googleusercontent.com'
SUBJECT = re.compile(r'^[A-Za-z0-9_-]{1,255}$')

def signature(config, data):
    return hmac.new(config['key'].encode(), ('google-account:'+config['origin']+':'+data).encode(), hashlib.sha256).hexdigest()

def seal(config, value, ttl):
    data = base64.urlsafe_b64encode(json.dumps({**value, 'exp':time.time()+ttl}).encode()).decode()
    return data+'.'+signature(config,data)

def unseal(config, value):
    if not config['key'] or not isinstance(value,str) or len(value)>4096: return None
    try:
        data, sig = value.split('.')
        if not hmac.compare_digest(sig,signature(config,data)): return None
        result=json.loads(base64.urlsafe_b64decode(data))
        return result if result['exp']>time.time() else None
    except (ValueError,KeyError,TypeError): return None

def cookie_name(config, kind):
    return ('__Host-' if config['origin'].startswith('https:') else '')+'splitboy_'+kind

def set_cookie(response, config, kind, value, ttl):
    response.set_cookie(cookie_name(config,kind),value,max_age=ttl,httponly=True,
        secure=config['origin'].startswith('https:'),samesite='lax',path='/')

def user(request, config):
    account=unseal(config,request.cookies.get(cookie_name(config,'account')))
    return account if account and account.get('kind')=='account' and SUBJECT.fullmatch(account.get('sub','')) else None

def require_user(request, config):
    account=user(request,config)
    if not account: raise HTTPException(401,'Sign in with Google to buy or download.')
    return account

def challenge(request, response, config):
    if not config['key']: raise HTTPException(503,'Sign-in is temporarily unavailable.')
    nonce=secrets.token_urlsafe(24)
    set_cookie(response,config,'nonce',seal(config,{'kind':'nonce','nonce':nonce},600),600)
    account=user(request,config)
    return {'nonce':nonce,'account':{'email':account['email']} if account else None}

async def verify_google(credential, audience):
    try:
        return await asyncio.to_thread(id_token.verify_oauth2_token,credential,GoogleRequest(),audience)
    except Exception:
        raise HTTPException(401,'Google sign-in could not be verified. Please sign in again.') from None

async def login(request, response, config, credential):
    pending=unseal(config,request.cookies.get(cookie_name(config,'nonce')))
    if not isinstance(credential,str) or len(credential)>8192 or not pending or pending.get('kind')!='nonce':
        raise HTTPException(401,'Reload the page and sign in again.')
    profile=await verify_google(credential,config.get('google_client_id',GOOGLE_CLIENT_ID))
    if (profile.get('nonce')!=pending['nonce'] or not SUBJECT.fullmatch(profile.get('sub',''))
        or profile.get('email_verified') is not True or not isinstance(profile.get('email'),str)):
        raise HTTPException(401,'Google sign-in could not be verified. Please try again.')
    account={'kind':'account','sub':profile['sub'],'email':profile['email'],
        'authoritative':profile['email'].endswith('@gmail.com') or bool(profile.get('hd'))}
    set_cookie(response,config,'account',seal(config,account,30*86400),30*86400)
    set_cookie(response,config,'nonce','',0)
    return {'account':{'email':account['email']}}

def logout(response,config):
    for kind in ['account','nonce','purchase']: set_cookie(response,config,kind,'',0)

async def customers(account, config, stripe, create=False):
    found=[]; cursor=''
    for _ in range(100):
        query={'query':"metadata['boy_google_sub']:'"+account['sub']+"'",'limit':'100'}
        if cursor: query['page']=cursor
        page=await stripe(config,'/customers/search?'+urlencode(query))
        found.extend(c for c in page.get('data',[]) if c.get('metadata',{}).get('boy_google_sub')==account['sub'] and re.fullmatch(r'cus_[A-Za-z0-9]+',c.get('id','')))
        if not page.get('has_more'): break
        cursor=page.get('next_page')
        if not cursor: raise HTTPException(503,'Could not finish checking purchases. Please retry.')
    else: raise HTTPException(503,'Could not finish checking purchases. Please retry.')
    if not found and create:
        customer=await stripe(config,'/customers',{'metadata[boy_google_sub]':account['sub']},'boy-google-'+account['sub'])
        if not re.fullmatch(r'cus_[A-Za-z0-9]+',customer.get('id','')): raise HTTPException(503,'Account setup failed. Please retry.')
        found=[customer]
    return found

async def restore(account, config, stripe, verify):
    for customer in await customers(account,config,stripe):
        legacy=customer.get('metadata',{}).get('splitboy_receipt')
        if legacy and await verify(legacy,config,account): return legacy
        after=''
        for _ in range(100):
            query={'customer':customer['id'],'limit':'100'}
            if after: query['starting_after']=after
            page=await stripe(config,'/checkout/sessions?'+urlencode(query))
            for order in page.get('data',[]):
                meta=order.get('metadata',{})
                if meta.get('google_sub')==account['sub'] and meta.get('app')=='splitboy' and await verify(order['id'],config,account): return order['id']
            if not page.get('has_more'): break
            after=(page.get('data') or [{}])[-1].get('id')
            if not after: raise HTTPException(503,'Could not finish checking purchases. Please retry.')
        else: raise HTTPException(503,'Could not finish checking purchases. Please retry.')
    return None
