#!/usr/bin/env python3
"""Upcheck Cloud Workspace watchdog (stdlib only). Runs on upcheck-ops-vm, never on the workspace.

Azure identity: user-assigned managed identity (IMDS) with read/instanceView/deallocate on the ONE VM.
ERP: POST /api/workspace/service/watchdog with the observed power state; ERP returns the decision.
Fail-safe: if ERP is unreachable, deallocate at the last known lease expiry or after 60 min blind.
Env (/etc/upcheck-workspace/watchdog.env, root 600): ERP_URL, WATCHDOG_TOKEN, AZURE_MSI_CLIENT_ID,
AZURE_VM_ID, optional INTERVAL_SEC (>=30), STATE_FILE, DRY_RUN=1 (never deallocates; for tests).
"""
import json, os, sys, time, urllib.parse, urllib.request
from datetime import datetime, timezone

E = os.environ
for k in ('ERP_URL', 'WATCHDOG_TOKEN', 'AZURE_VM_ID'):
    if not E.get(k): sys.exit(f'missing {k}')
API = '2024-07-01'
UA = 'upcheck-workspace-watchdog/1.0'
STATE_FILE = E.get('STATE_FILE', '/var/lib/ws-watchdog/state.json')
ERP_DOWN_MAX = 3600
DRY = E.get('DRY_RUN') == '1'
_tok = {'v': None, 'exp': 0}

def http(url, method='GET', headers=None, body=None, timeout=20):
    h = {'User-Agent': UA, **(headers or {})}
    data = json.dumps(body).encode() if body is not None else (b'' if method == 'POST' else None)
    if body is not None: h['Content-Type'] = 'application/json'
    req = urllib.request.Request(url, data=data, headers=h, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        raw = r.read()
        return r.status, (json.loads(raw) if raw else {})

def token():
    if E.get('AZURE_TEST_TOKEN'): return E['AZURE_TEST_TOKEN']  # tests only
    if _tok['v'] and time.time() < _tok['exp'] - 60: return _tok['v']
    q = urllib.parse.urlencode({'api-version': '2018-02-01', 'resource': 'https://management.azure.com/', 'client_id': E['AZURE_MSI_CLIENT_ID']})
    _, j = http(f'http://169.254.169.254/metadata/identity/oauth2/token?{q}', headers={'Metadata': 'true'}, timeout=10)
    _tok.update(v=j['access_token'], exp=int(j['expires_on']))
    return _tok['v']

def arm(path, method='GET'):
    return http(f"https://management.azure.com{E['AZURE_VM_ID']}{path}?api-version={API}", method, {'Authorization': 'Bearer ' + token()})

def power():
    _, iv = arm('/instanceView')
    for s in iv.get('statuses', []):
        if s.get('code', '').startswith('PowerState/'): return s['code'].split('/', 1)[1]
    return 'unknown'

def load():
    try:
        with open(STATE_FILE) as f: return json.load(f)
    except Exception: return {}

def save(o):
    try:
        tmp = STATE_FILE + '.tmp'
        with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 'w') as f: json.dump(o, f)
        os.replace(tmp, STATE_FILE)
    except Exception as e: print('state save failed', e, flush=True)

def ts(v):
    if not v: return 0
    try: return datetime.fromisoformat(str(v).replace('Z', '+00:00')).timestamp()
    except Exception: return 0

def tick():
    az = 'unknown'
    try: az = power()
    except Exception as e: print('azure state failed:', type(e).__name__, flush=True)
    prev, decision = load(), 'none'
    try:
        _, body = http(f"{E['ERP_URL'].rstrip('/')}/api/workspace/service/watchdog", 'POST',
                       {'Authorization': 'Bearer ' + E['WATCHDOG_TOKEN']}, {'azureState': az})
        decision = body.get('decision', 'none')
        save({'leaseExpiresAt': body.get('leaseExpiresAt'), 'erpOkAt': time.time()})
    except Exception as e:
        print('erp unreachable:', type(e).__name__, flush=True)
        lease, ok_at = ts(prev.get('leaseExpiresAt')), prev.get('erpOkAt', 0)
        if az == 'running' and ((lease and time.time() >= lease) or (ok_at and time.time() - ok_at > ERP_DOWN_MAX)):
            decision = 'deallocate'
    if decision == 'deallocate' and az in ('running', 'starting', 'stopped'):
        if DRY: print('DRY_RUN: would deallocate', flush=True)
        else:
            arm('/deallocate', 'POST'); print(datetime.now(timezone.utc).isoformat(), 'deallocate requested', flush=True)
    return az, decision

if __name__ == '__main__':
    once = '--once' in sys.argv
    every = max(30, int(E.get('INTERVAL_SEC', '60')))
    while True:
        try: print('tick', *tick(), flush=True)
        except Exception as e: print('tick error', type(e).__name__, flush=True)
        if once: break
        time.sleep(every)
