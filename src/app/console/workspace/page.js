'use client';

import React, { Suspense, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { ArrowLeft, Cloud, Loader2, Play, Power, Monitor, ShieldCheck, Users } from 'lucide-react';
import { useAuth } from '../../../hooks/useAuth';
import SecureLoading from '../../components/SecureLoading';

const SSO_MSG = {
  ok: 'Workspace sign-in complete.',
  weak: 'Sign-in did not include multi-factor authentication. Complete MFA and try again.',
  unlinked: 'Your Upcheck Identity email is not verified or does not match your ERP account.',
  conflict: 'This Identity account is linked to a different ERP member. Ask a workspace admin.',
  invalid: 'The sign-in request expired. Please try again.',
  error: 'Workspace sign-in failed. Please try again.',
};
const CAPS = ['access', 'power', 'manage', 'sudo'];
const STATE_LABEL = { running: 'Running', starting: 'Starting', stopped: 'Stopped', deallocating: 'Stopping', deallocated: 'Stopped' };

async function api(path, opts = {}) {
  const res = await fetch(path, {
    credentials: 'include',
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

export default function WorkspacePage() {
  return <Suspense fallback={<SecureLoading />}><WorkspaceInner /></Suspense>;
}

function WorkspaceInner() {
  const { isLoading: authLoading, isAuthenticated } = useAuth(true);
  const params = useSearchParams();
  const sso = params.get('sso');
  const [status, setStatus] = useState(null);
  const [gate, setGate] = useState(null); // 'sso' | 'forbidden'
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(sso ? SSO_MSG[sso] || null : null);
  const [lease, setLease] = useState(2);
  const [tab, setTab] = useState('status');

  const load = useCallback(async () => {
    const r = await api('/api/workspace/status');
    if (r.ok) { setStatus(r.data); setGate(null); }
    else if (r.data?.needsSso) setGate('sso');
    else setGate('forbidden');
  }, []);

  useEffect(() => {
    if (!isAuthenticated) return undefined;
    load();
    const t = setInterval(() => { if (!document.hidden) load(); }, 20000);
    return () => clearInterval(t);
  }, [isAuthenticated, load]);

  const act = async (path, body, okMsg) => {
    setBusy(true); setMsg(null);
    const r = await api(path, { method: 'POST', body });
    setMsg(r.ok ? okMsg : r.data?.error || 'Request failed');
    setBusy(false);
    load();
  };

  if (authLoading) return <SecureLoading />;
  const can = status?.can || {};

  return (
    <div className="min-h-screen bg-gray-50/50 pb-12">
      <nav className="bg-white border-b shadow-sm mb-8">
        <div className="max-w-5xl mx-auto px-4 h-16 flex items-center justify-between">
          <div className="flex items-center">
            <div className="bg-gradient-to-r from-teal-500 to-blue-500 p-2 rounded-lg mr-3"><Cloud className="w-5 h-5 text-white" /></div>
            <span className="text-xl font-bold text-gray-900">Cloud Workspace</span>
          </div>
          <Link href="/console" className="px-4 py-2 text-sm font-semibold text-gray-700 hover:bg-gray-100 rounded-xl border inline-flex items-center gap-2">
            <ArrowLeft className="w-4 h-4" /> Console
          </Link>
        </div>
      </nav>

      <main className="max-w-5xl mx-auto px-4 space-y-6">
        {msg && <div role="status" className="bg-white border rounded-xl p-4 text-sm text-gray-700">{msg}</div>}

        {!status && !gate && <div className="flex justify-center p-12"><Loader2 className="w-6 h-6 animate-spin text-gray-400" /></div>}

        {gate === 'forbidden' && (
          <div className="bg-white border rounded-2xl p-10 text-center text-gray-600">You do not have access to the Cloud Workspace. Ask a workspace admin.</div>
        )}

        {gate === 'sso' && (
          <div className="bg-white border rounded-2xl p-10 text-center space-y-4">
            <ShieldCheck className="w-10 h-10 mx-auto text-teal-600" />
            <h2 className="text-lg font-semibold text-gray-900">Sign in with Upcheck Identity</h2>
            <p className="text-sm text-gray-600">The workspace requires multi-factor authentication. This does not change your normal ERP login.</p>
            <a href="/api/workspace/sso/start" className="inline-flex px-5 py-2.5 bg-gradient-to-r from-blue-600 to-teal-600 text-white rounded-xl font-semibold text-sm">Continue</a>
          </div>
        )}

        {status && (
          <>
            <div className="flex gap-2">
              {['status', ...(can.manage ? ['access', 'audit'] : [])].map((t) => (
                <button key={t} onClick={() => setTab(t)} className={`px-4 py-2 rounded-xl text-sm font-semibold border ${tab === t ? 'bg-gray-900 text-white' : 'bg-white text-gray-700'}`}>
                  {t === 'status' ? 'Workspace' : t === 'access' ? 'Manage access' : 'Audit'}
                </button>
              ))}
            </div>
            {tab === 'status' && (
              <StatusPanel status={status} can={can} busy={busy} lease={lease} setLease={setLease} act={act} />
            )}
            {tab === 'access' && can.manage && <AccessPanel setMsg={setMsg} />}
            {tab === 'audit' && can.manage && <AuditPanel />}
          </>
        )}
      </main>
    </div>
  );
}

// The grant goes in a form body (never the URL) to the Access-protected workspace host.
async function openDesktop() {
  const r = await api('/api/workspace/launch', { method: 'POST' });
  if (!r.ok) { window.alert(r.data?.error || 'Could not open the desktop'); return; }
  const f = document.createElement('form');
  f.method = 'POST'; f.action = r.data.action; f.target = '_blank';
  const i = document.createElement('input');
  i.type = 'hidden'; i.name = 'grant'; i.value = r.data.grant;
  f.appendChild(i); document.body.appendChild(f); f.submit(); f.remove();
}

function StatusPanel({ status, can, busy, lease, setLease, act }) {
  const running = status.state === 'running';
  const transitional = ['starting', 'deallocating', 'stopping'].includes(status.state);
  return (
    <div className="bg-white border rounded-2xl p-6 shadow-sm space-y-6">
      <div className="flex items-center justify-between flex-wrap gap-4">
        <div>
          <div className="text-sm text-gray-500">Status</div>
          <div className="text-2xl font-bold text-gray-900 flex items-center gap-2">
            <span className={`inline-block w-3 h-3 rounded-full ${running ? 'bg-green-500' : transitional ? 'bg-amber-500' : 'bg-gray-400'}`} />
            {STATE_LABEL[status.state] || status.state}
          </div>
          <div className="text-xs text-gray-500 mt-1">{status.spec.vcpu} vCPU · {status.spec.ramGb} GB RAM · {status.spec.diskGb} GB disk · Ubuntu</div>
        </div>
        <div className="text-right text-sm text-gray-600">
          <div>Pool used: <b>{status.usedHours} h</b> · remaining <b>{status.remainingHours} h</b></div>
          <div>Connected users: <b>{status.activeSessions}</b>{status.sessionNames?.length ? ` (${status.sessionNames.join(', ')})` : ''}</div>
          {status.leaseExpiresAt && <div>Session ends: {new Date(status.leaseExpiresAt).toLocaleString()}</div>}
        </div>
      </div>

      {!status.configured && <p className="text-sm text-amber-700 bg-amber-50 rounded-lg p-3">The workspace VM is not provisioned yet.</p>}

      {can.power && status.configured && (
        <div className="flex flex-wrap items-center gap-3">
          {!running && !transitional && (
            <>
              <label className="text-sm text-gray-600" htmlFor="lease">Session length</label>
              <select id="lease" value={lease} onChange={(e) => setLease(Number(e.target.value))} className="border rounded-lg px-3 py-2 text-sm">
                {[1, 2, 4, 8].map((h) => <option key={h} value={h}>{h} hour{h > 1 ? 's' : ''}</option>)}
              </select>
              <button disabled={busy} onClick={() => act('/api/workspace/start', { leaseHours: lease }, 'Start requested. The desktop is ready in a few minutes.')}
                className="inline-flex items-center gap-2 px-5 py-2.5 bg-gray-900 text-white rounded-xl text-sm font-semibold disabled:opacity-50">
                <Play className="w-4 h-4" /> Start
              </button>
            </>
          )}
          {running && (
            <>
              <button disabled={busy} onClick={openDesktop} className="inline-flex items-center gap-2 px-5 py-2.5 bg-teal-600 text-white rounded-xl text-sm font-semibold disabled:opacity-50">
                <Monitor className="w-4 h-4" /> Open desktop
              </button>
              <button disabled={busy} onClick={() => act('/api/workspace/stop', {}, 'Stop requested.')}
                className="inline-flex items-center gap-2 px-5 py-2.5 border rounded-xl text-sm font-semibold text-gray-700 disabled:opacity-50">
                <Power className="w-4 h-4" /> Request stop
              </button>
            </>
          )}
          {transitional && <span className="text-sm text-gray-500 inline-flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" /> Working…</span>}
        </div>
      )}
      <p className="text-xs text-gray-500">The workspace stops automatically after 30 minutes with no connected users (warning at 20 minutes).</p>
    </div>
  );
}

function AccessPanel({ setMsg }) {
  const [data, setData] = useState(null);
  const [filter, setFilter] = useState('');
  const load = useCallback(async () => { const r = await api('/api/workspace/access'); if (r.ok) setData(r.data); }, []);
  useEffect(() => { load(); }, [load]);
  if (!data) return <Loader2 className="w-6 h-6 animate-spin text-gray-400" />;

  const change = async (type, id, cap, decision) => {
    const reason = window.prompt(`Reason for ${type} ${cap} → ${decision}:`);
    if (!reason) return;
    const body = { type, id, cap, decision, reason };
    if (type === 'role' && cap === 'sudo' && decision === 'allow') {
      if (!window.confirm('Unrestricted sudo for EVERY member of this role. Continue?')) return;
      body.confirmBroad = true;
    }
    const r = await api('/api/workspace/access', { method: 'PATCH', body });
    setMsg(r.ok ? `Saved${r.data.pendingSync ? ' (pending sync to the workspace)' : ''}.` : r.data?.error || 'Failed');
    load();
  };
  const cell = (rules, type, id, cap, dflt) => (
    <select aria-label={`${cap} for ${id}`} className="border rounded px-1 py-1 text-xs" value={rules?.[cap] || 'inherit'}
      onChange={(e) => change(type, id, cap, e.target.value)}>
      <option value="inherit">{dflt ? `inherit (${dflt})` : 'inherit'}</option>
      <option value="allow">allow</option><option value="deny">deny</option>
    </select>
  );
  const users = data.users.filter((u) => !filter || (u.username || '').toLowerCase().includes(filter.toLowerCase()));
  return (
    <div className="space-y-6">
      <Table title="Roles" icon={<Users className="w-4 h-4" />} head={['Role', ...CAPS]}
        rows={Object.keys(data.defaults).map((role) => [role, ...CAPS.map((c) => cell(data.policy.roles[role], 'role', role, c, data.defaults[role]?.[c]))])} />
      <div>
        <input placeholder="Filter members" value={filter} onChange={(e) => setFilter(e.target.value)} className="border rounded-lg px-3 py-2 text-sm mb-2" />
        <Table title="Members" head={['Member', 'Role', ...CAPS]}
          rows={users.map((u) => [u.username || String(u._id), u.role, ...CAPS.map((c) => cell(data.policy.members[String(u._id)], 'member', String(u._id), c))])} />
      </div>
      <p className="text-xs text-gray-500">Sudo is unrestricted on the workspace VM only, and off by default. A deny always wins over an allow. Changes need a recent MFA sign-in and are logged.</p>
    </div>
  );
}

function Table({ title, icon, head, rows }) {
  return (
    <div className="bg-white border rounded-2xl shadow-sm overflow-x-auto">
      <div className="px-4 py-3 border-b font-semibold text-sm text-gray-900 flex items-center gap-2">{icon}{title}</div>
      <table className="w-full text-sm">
        <thead><tr className="text-left text-gray-500">{head.map((h) => <th key={h} className="px-4 py-2 font-medium">{h}</th>)}</tr></thead>
        <tbody>{rows.map((r, i) => <tr key={i} className="border-t">{r.map((c, j) => <td key={j} className="px-4 py-2">{c}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

function AuditPanel() {
  const [events, setEvents] = useState(null);
  useEffect(() => { api('/api/workspace/audit?limit=50').then((r) => setEvents(r.ok ? r.data.events : [])); }, []);
  if (!events) return <Loader2 className="w-6 h-6 animate-spin text-gray-400" />;
  return (
    <Table title="Recent events" head={['When', 'Actor', 'Action', 'Target', 'Reason']}
      rows={events.map((e) => [new Date(e.at).toLocaleString(), e.actorName, e.action, e.target || '', e.reason || ''])} />
  );
}
