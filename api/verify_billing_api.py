#!/usr/bin/env python3
"""Require the Mac billing API before publishing the download page and update feed."""
import argparse
import json
import re
import time
import urllib.error
import urllib.request


def verify(origin='https://split.boy.dev'):
    origin = origin.rstrip('/')
    headers = {'Cache-Control': 'no-cache', 'User-Agent': 'todoboy-release-verifier/1.0'}
    request = urllib.request.Request(origin + '/api/billing/auth', headers=headers)
    with urllib.request.urlopen(request, timeout=15) as response:
        data = json.load(response)
        cookie = response.headers.get('Set-Cookie', '')
        if (response.status != 200 or not isinstance(data, dict)
            or not isinstance(data.get('nonce'), str)
            or not re.fullmatch(r'[A-Za-z0-9_-]{32}', data['nonce'])
            or 'account' not in data or data['account'] is not None
            or 'no-store' not in response.headers.get('Cache-Control', '')
            or 'splitboy_nonce=' not in cookie or 'HttpOnly' not in cookie):
            raise RuntimeError('Google sign-in API is missing or not ready')
    request = urllib.request.Request(origin + '/api/billing/desktop-authorize', headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=15):
            raise RuntimeError('Anonymous desktop update authorization was accepted')
    except urllib.error.HTTPError as error:
        vary = {name.strip().lower() for name in error.headers.get('Vary', '').split(',')}
        if (error.code != 401 or 'no-store' not in error.headers.get('Cache-Control', '')
                or 'authorization' not in vary):
            raise RuntimeError('Desktop update authorization is missing or not ready') from None


def wait_until_ready(origin='https://split.boy.dev', timeout=240):
    deadline = time.monotonic() + timeout
    while True:
        try:
            verify(origin)
            return
        except (OSError, ValueError, RuntimeError):
            if time.monotonic() >= deadline:
                raise RuntimeError('Mac billing API is not ready; do not publish the Mac page or update feed') from None
            time.sleep(min(5, max(0, deadline-time.monotonic())))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--origin', default='https://split.boy.dev')
    parser.add_argument('--timeout', type=float, default=240)
    args = parser.parse_args()
    wait_until_ready(args.origin, args.timeout)
    print('Mac billing API verified for browser sign-in and desktop updates.')
