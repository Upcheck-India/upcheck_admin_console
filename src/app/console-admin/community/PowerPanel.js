'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Circle, Loader2, Power, RefreshCw, XCircle } from 'lucide-react';
import { Badge, Button, Card, ErrorNote, Modal, Spinner, useElevation } from './ui';
import { ApiError, communityFetch, formatDate } from './communityApi';

const STATE_TONE = { active: 'green', paused: 'amber', pausing: 'blue', resuming: 'blue', error: 'red' };
const STEP_ICON = {
  done: <CheckCircle2 className="h-4 w-4 text-green-600" aria-label="done" />,
  skipped: <CheckCircle2 className="h-4 w-4 text-gray-400" aria-label="skipped" />,
  running: <Loader2 className="h-4 w-4 animate-spin text-blue-600" aria-label="running" />,
  failed: <XCircle className="h-4 w-4 text-red-600" aria-label="failed" />,
  pending: <Circle className="h-4 w-4 text-gray-300" aria-label="pending" />,
};

export default function PowerPanel({ config }) {
  const { withElevation } = useElevation();
  const canPower = config.permissions.power;
  const [status, setStatus] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [dialog, setDialog] = useState(null); // 'paused' | 'active'
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null);
  const ticking = useRef(false);

  const load = useCallback(async () => {
    try {
      setStatus(await communityFetch('power', { query: { observe: '1' } }));
      setError(null);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // While a transition runs, this page drives it: one bounded slice per call.
  // (If the tab is closed, the scheduled cron route picks it up instead.)
  const inFlight = status && (status.state === 'pausing' || status.state === 'resuming');
  useEffect(() => {
    if (!inFlight || !canPower) return undefined;
    let stop = false;
    const loop = async () => {
      if (ticking.current) return;
      ticking.current = true;
      try {
        while (!stop) {
          const next = await withElevation(() => communityFetch('power/tick', { method: 'POST' }));
          if (stop) break;
          setStatus((prev) => ({ ...prev, ...next }));
          if (next.state !== 'pausing' && next.state !== 'resuming') {
            load();
            break;
          }
          await new Promise((r) => setTimeout(r, 2500));
        }
      } catch (err) {
        if (err?.code !== 'CANCELLED') setError(err);
      } finally {
        ticking.current = false;
      }
    };
    loop();
    return () => {
      stop = true;
    };
  }, [inFlight, canPower, withElevation, load]);

  const reconcile = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const r = await withElevation(() => communityFetch('power/reconcile', { method: 'POST' }));
      setStatus((prev) => ({ ...prev, ...r }));
      const res = r.reconcile;
      setNotice(res?.reason ? `Skipped: ${res.reason}` : `Reconcile: ${res?.status?.replace(/_/g, ' ')}.`);
      load();
    } catch (err) {
      if (err?.code !== 'CANCELLED') setError(err);
    } finally {
      setBusy(false);
    }
  };

  if (loading) return <Spinner label="Loading service controls" />;
  if (!status) return <ErrorNote error={error} onRetry={load} />;

  const azure = config.azure;
  const canPause = status.state === 'active' || status.state === 'error';
  const canResume = status.state === 'paused' || status.state === 'error';

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-sm font-medium text-gray-700">Power state</span>
        <Badge tone={STATE_TONE[status.state]}>{status.state}</Badge>
        {status.busy && <Badge tone="blue">worker running</Badge>}
        <Button className="ml-auto" onClick={load} aria-label="Refresh status"><RefreshCw className="h-4 w-4" aria-hidden="true" /> Refresh</Button>
      </div>
      <div aria-live="polite" className="text-sm text-green-700">{notice}</div>
      <ErrorNote error={error} onRetry={load} />

      {!azure?.configured && (
        <div role="note" className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
          <strong>Azure controls not configured.</strong> Pause and resume only switch the Community API (users see the maintenance message) and do not stop any Azure resource, so nothing is saved on compute or database charges.
          {azure?.missing?.length > 0 && <div className="mt-1 text-xs">Missing or invalid: {azure.missing.join(', ')}</div>}
        </div>
      )}

      {status.lastError && (
        <div role="alert" className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <div>
            Step “{status.lastError.step}” failed: {status.lastError.message}. Finished steps are kept; starting the same action again continues from where it stopped.
          </div>
        </div>
      )}

      <Card title="Progress">
        {status.steps.length === 0 ? (
          <p className="text-sm text-gray-500">No pause or resume has been run yet.</p>
        ) : (
          <ol className="space-y-2">
            {status.steps.map((s) => (
              <li key={s.id} className="flex items-start gap-2 text-sm">
                <span className="mt-0.5">{STEP_ICON[s.status]}</span>
                <div>
                  <div className="text-gray-900">{s.label}</div>
                  <div className="text-xs text-gray-500">
                    {s.status}
                    {s.note ? ` · ${s.note}` : ''}
                    {s.error ? ` · ${s.error}` : ''}
                  </div>
                </div>
              </li>
            ))}
          </ol>
        )}
        {status.requestedBy && (
          <p className="mt-3 text-xs text-gray-500">
            Last requested by {status.requestedBy} on {formatDate(status.requestedAt)}
            {status.reason ? ` · “${status.reason}”` : ''}
          </p>
        )}
      </Card>

      <Card title="Resources (read-only)">
        <ul className="divide-y divide-gray-100 text-sm">
          {['api', 'containerApp', 'postgres'].map((k) => {
            const o = status.observed?.[k];
            const name = { api: 'Community API', containerApp: 'Container App', postgres: 'PostgreSQL server' }[k];
            return (
              <li key={k} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <span className="font-medium text-gray-900">{name}</span>
                <span className="text-gray-600">
                  {!o ? 'Not available' : o.configured === false ? o.message : o.error ? `Unavailable: ${o.error}` : `${o.detail ?? o.state}${k === 'containerApp' && o.replicas !== null && o.replicas !== undefined ? ` · ${o.replicas} replica(s)` : ''}${o.latestReadyRevision ? ` · ${o.latestReadyRevision}` : ''}`}
                </span>
              </li>
            );
          })}
        </ul>
      </Card>

      <Card title="Controls">
        {canPower ? (
          <div className="space-y-3">
            <div className="flex flex-wrap gap-2">
              <Button tone="danger" disabled={!canPause || inFlight || busy} onClick={() => setDialog('paused')}>
                <Power className="h-4 w-4" aria-hidden="true" /> Pause Community…
              </Button>
              <Button tone="primary" disabled={!canResume || inFlight || busy} onClick={() => setDialog('active')}>
                <Power className="h-4 w-4" aria-hidden="true" /> Resume Community…
              </Button>
              <Button disabled={status.state !== 'paused' || busy || !azure?.configured} onClick={reconcile}>
                {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />} Reconcile
              </Button>
            </div>
            <p className="text-xs text-gray-500">
              Reconcile stops the PostgreSQL server again if Azure restarted it while the service is meant to be paused (it does this after 7 days).
              {status.lastReconcile && ` Last run: ${formatDate(status.lastReconcile.at)}, ${status.lastReconcile.result.replace(/_/g, ' ')}.`}
            </p>
          </div>
        ) : (
          <p className="text-sm text-gray-500">You can see the status. Pausing and resuming needs Community power-control access (Admin only).</p>
        )}
      </Card>

      <Card title="What pausing does not save">
        <ul className="list-disc space-y-1 pl-5 text-sm text-gray-700">
          {(status.notes ?? []).map((n) => <li key={n}>{n}</li>)}
        </ul>
      </Card>

      {dialog && (
        <TransitionDialog
          target={dialog}
          onClose={() => setDialog(null)}
          onStarted={(next) => {
            setStatus((prev) => ({ ...prev, ...next }));
            setNotice(null);
          }}
        />
      )}
    </div>
  );
}

function TransitionDialog({ target, onClose, onStarted }) {
  const { withElevation } = useElevation();
  const pausing = target === 'paused';
  const [challenge, setChallenge] = useState(null);
  const [typed, setTyped] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  // The server issues a short-lived token tied to this person and this action.
  useEffect(() => {
    let alive = true;
    withElevation(() => communityFetch('power/challenge', { method: 'POST', body: { target } })).then(
      (c) => alive && setChallenge(c),
      (err) => alive && (err?.code === 'CANCELLED' ? closeRef.current() : setError(err)),
    );
    return () => {
      alive = false;
    };
  }, [target, withElevation]);

  const phrase = challenge?.phrase ?? (pausing ? 'PAUSE' : 'RESUME');
  const trimmed = reason.trim();
  const reasonOk = pausing ? trimmed.length >= 3 && trimmed.length <= 300 : trimmed === '' || (trimmed.length >= 3 && trimmed.length <= 300);

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const next = await withElevation(() =>
        communityFetch(pausing ? 'power/pause' : 'power/resume', { method: 'POST', body: { confirm: typed, token: challenge.token, reason: trimmed || undefined } }),
      );
      onStarted(next);
      onClose();
    } catch (err) {
      if (err?.code !== 'CANCELLED') setError(err instanceof ApiError ? err : new ApiError('Something went wrong', 0));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={pausing ? 'Pause Community' : 'Resume Community'} onClose={onClose} busy={busy}>
      <form onSubmit={submit} className="space-y-3">
        <p className="text-sm text-gray-600">
          {pausing
            ? 'Users will see the maintenance message. Then the Container App and the PostgreSQL server are stopped (if Azure controls are configured). Storage, registry and backup charges continue.'
            : 'The database starts first and must be Ready, then the app starts and must report healthy, and only then is the service opened to users. This can take several minutes.'}
        </p>
        <label className="block text-sm">
          <span className="font-medium text-gray-700">Reason{pausing ? '' : ' (optional)'}</span>
          <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm" />
          {pausing && <span className="text-xs text-gray-500">Shown to app users as the maintenance message. 3 to 300 characters.</span>}
        </label>
        <label className="block text-sm">
          <span className="font-medium text-gray-700">Type <strong>{phrase}</strong> to confirm</span>
          <input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm" />
        </label>
        <ErrorNote error={error} />
        <div className="flex justify-end gap-2">
          <Button onClick={onClose} disabled={busy}>Cancel</Button>
          <Button tone={pausing ? 'danger' : 'primary'} type="submit" disabled={busy || !challenge || typed.trim() !== phrase || !reasonOk}>
            {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />} {pausing ? 'Pause' : 'Resume'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
