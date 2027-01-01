#!/usr/bin/env python3
"""Upcheck Cloud Workspace guest agent (root-owned, runs on the workspace VM).

- Reconciles Linux accounts + sudo from ERP desired state (no sudo by default).
- Reports connected xrdp sessions and input idleness (heartbeat).
Holds only the guest service token: it cannot start, resize or deallocate the VM.
Config: /etc/upcheck-workspace/agent.env (root:root 600) with ERP_URL, GUEST_TOKEN.
"""
import hashlib, json, os, re, subprocess, time, urllib.request

ENV = {}
for line in open('/etc/upcheck-workspace/agent.env'):
    if '=' in line and not line.startswith('#'):
        k, v = line.strip().split('=', 1); ENV[k] = v
ERP, TOKEN = ENV['ERP_URL'].rstrip('/'), ENV['GUEST_TOKEN']
GROUP, SUDO_GROUP = 'wsusers', 'wssudo'
SUDOERS = '/etc/sudoers.d/90-upcheck-workspace'
NAME_RE = re.compile(r'^u[a-z0-9]{12}$')
STATE = '/var/lib/upcheck-workspace/applied.json'  # root 600: sha256 of applied credentials only

def call(path, body=None):
    req = urllib.request.Request(ERP + path, data=json.dumps(body).encode() if body is not None else None,
                                 headers={'Authorization': 'Bearer ' + TOKEN, 'Content-Type': 'application/json',
                                          'User-Agent': 'upcheck-workspace-agent/1.0'},  # default urllib UA is blocked by the zone's browser integrity check
                                 method='POST' if body is not None else 'GET')
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.loads(r.read())

def run(*a, inp=None):
    return subprocess.run(a, input=inp, text=True, capture_output=True, check=False)

def members(group):
    r = run('getent', 'group', group)
    return set(filter(None, r.stdout.strip().split(':')[-1].split(','))) if r.returncode == 0 else set()

def ensure_base():
    for g in (GROUP, SUDO_GROUP):
        if run('getent', 'group', g).returncode: run('groupadd', g)
    content = f'%{SUDO_GROUP} ALL=(ALL:ALL) ALL\n'
    if not os.path.exists(SUDOERS) or open(SUDOERS).read() != content:
        tmp = SUDOERS + '.tmp'
        with open(tmp, 'w') as f: f.write(content)
        os.chmod(tmp, 0o440)
        if run('visudo', '-cf', tmp).returncode == 0: os.replace(tmp, SUDOERS)
        else: os.remove(tmp)

def load_state():
    try:
        with open(STATE) as f: return json.load(f)
    except Exception: return {}

def save_state(st):
    os.makedirs(os.path.dirname(STATE), mode=0o700, exist_ok=True)
    tmp = STATE + '.tmp'
    with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 'w') as f: json.dump(st, f)
    os.replace(tmp, STATE)

def reconcile():
    st = load_state()
    d = call('/api/workspace/service/desired')
    want = {a['linux']: a for a in d['accounts'] if NAME_RE.match(a['linux'])}
    for name, a in want.items():
        if run('id', name).returncode:
            run('useradd', '-m', '-s', '/bin/bash', '-G', GROUP, '-c', a['display'][:60], name)
            os.chmod(f'/home/{name}', 0o700)
        run('usermod', '-U', '-e', '', name)
        h = hashlib.sha256(a['password'].encode()).hexdigest()
        if st.get(name) != h:  # set only when new or rotated; the user never sees it
            if run('chpasswd', inp=f"{name}:{a['password']}\n").returncode == 0: st[name] = h
        in_sudo = name in members(SUDO_GROUP)
        if a['sudo'] and not in_sudo: run('gpasswd', '-a', name, SUDO_GROUP)
        if not a['sudo'] and in_sudo:
            run('gpasswd', '-d', name, SUDO_GROUP); run('pkill', '-KILL', '-u', name)  # fresh login needed
    for name in members(GROUP) - set(want):
        if NAME_RE.match(name):  # revoke: lock, expire, end sessions; keep home
            run('gpasswd', '-d', name, SUDO_GROUP); run('usermod', '-L', '-e', '1', name); run('pkill', '-KILL', '-u', name)
            st.pop(name, None)
    save_state(st)

def sessions():
    out = run('loginctl', 'list-sessions', '--no-legend').stdout.splitlines()
    names = set()
    for line in out:
        parts = line.split()
        if len(parts) >= 3 and NAME_RE.match(parts[2]):
            st = run('loginctl', 'show-session', parts[0], '-p', 'State', '-p', 'Remote', '--value').stdout.split()
            if st and st[0] in ('active', 'online'): names.add(parts[2])
    return sorted(names)

def idle_seconds(names):
    best = None
    for n in names:
        r = run('su', '-', n, '-c', 'DISPLAY=$(ls /tmp/.X11-unix | head -1 | sed "s/X/:/") xprintidle 2>/dev/null')
        if r.stdout.strip().isdigit():
            s = int(r.stdout.strip()) // 1000; best = s if best is None else min(best, s)
    return best

def main():
    ensure_base()
    last_rec = 0
    while True:
        try:
            if time.time() - last_rec > 60: reconcile(); last_rec = time.time()
            names = sessions()
            call('/api/workspace/service/heartbeat', {'sessions': names, 'lastInputAgeSec': idle_seconds(names)})
        except Exception as e:  # noqa: BLE001 - keep running, report to journal
            print('agent error:', type(e).__name__, str(e)[:200], flush=True)
        time.sleep(60)

if __name__ == '__main__':
    main()
