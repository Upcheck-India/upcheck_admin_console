'use client';
// Small shared pieces for the Community section. Plain Tailwind in the same
// style as the rest of /console-admin (white cards, gray text, blue actions).

import { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from 'react';
import { AlertTriangle, Loader2, X } from 'lucide-react';
import { ApiError } from './communityApi';

export function Spinner({ label = 'Loading' }) {
  return (
    <div className="flex items-center gap-2 text-gray-500 py-8 justify-center" role="status" aria-live="polite">
      <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
      <span className="text-sm">{label}…</span>
    </div>
  );
}

export function ErrorNote({ error, onRetry }) {
  if (!error) return null;
  return (
    <div role="alert" className="flex items-start gap-3 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">
      <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" aria-hidden="true" />
      <div className="flex-1">{error.message || String(error)}</div>
      {onRetry && (
        <button type="button" onClick={onRetry} className="font-medium underline">
          Try again
        </button>
      )}
    </div>
  );
}

export function Empty({ children }) {
  return <div className="rounded-lg border border-dashed border-gray-300 p-8 text-center text-sm text-gray-500">{children}</div>;
}

export function Card({ title, children, actions, className = '' }) {
  return (
    <section className={`rounded-lg border border-gray-200 bg-white ${className}`}>
      {(title || actions) && (
        <header className="flex items-center justify-between gap-2 border-b border-gray-100 px-4 py-3">
          <h3 className="text-sm font-semibold text-gray-900">{title}</h3>
          <div className="flex items-center gap-2">{actions}</div>
        </header>
      )}
      <div className="p-4">{children}</div>
    </section>
  );
}

export function Stat({ label, value, hint }) {
  const missing = value === null || value === undefined;
  return (
    <div className="rounded-lg border border-gray-200 bg-white p-4">
      <div className="text-xs font-medium uppercase tracking-wide text-gray-500">{label}</div>
      <div className={`mt-1 text-2xl font-semibold ${missing ? 'text-gray-400' : 'text-gray-900'}`}>{missing ? 'Not available' : value}</div>
      {hint && <div className="mt-1 text-xs text-gray-500">{hint}</div>}
    </div>
  );
}

const BADGE = {
  gray: 'bg-gray-100 text-gray-700',
  green: 'bg-green-100 text-green-800',
  amber: 'bg-amber-100 text-amber-800',
  red: 'bg-red-100 text-red-800',
  blue: 'bg-blue-100 text-blue-800',
};
export const Badge = ({ tone = 'gray', children }) => (
  <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${BADGE[tone]}`}>{children}</span>
);

export const Button = ({ tone = 'default', className = '', ...props }) => {
  const tones = {
    default: 'border border-gray-300 bg-white text-gray-700 hover:bg-gray-50',
    primary: 'bg-blue-600 text-white hover:bg-blue-700',
    danger: 'bg-red-600 text-white hover:bg-red-700',
  };
  return (
    <button
      type="button"
      className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:cursor-not-allowed disabled:opacity-50 ${tones[tone]} ${className}`}
      {...props}
    />
  );
};

/** { data, error, loading, reload } for an async function that re-runs when `deps` change. */
export function useLoader(fn, deps) {
  const [state, setState] = useState({ data: null, error: null, loading: true });
  const run = useCallback(() => {
    let alive = true;
    setState((s) => ({ ...s, loading: true, error: null }));
    fn().then(
      (data) => alive && setState({ data, error: null, loading: false }),
      (error) => alive && setState({ data: null, error, loading: false }),
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => run(), [run]);
  return { ...state, reload: run };
}

export function Modal({ title, onClose, children, busy }) {
  const ref = useRef(null);
  const titleId = useId();
  // Refs keep the effect from re-running (and stealing focus) on every parent render.
  const closeRef = useRef(onClose);
  const busyRef = useRef(busy);
  closeRef.current = onClose;
  busyRef.current = busy;
  useEffect(() => {
    const previous = document.activeElement;
    ref.current?.querySelector('input,textarea,select,button:not([aria-label="Close"])')?.focus();
    const onKey = (e) => {
      if (e.key === 'Escape' && !busyRef.current) closeRef.current();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      previous?.focus?.();
    };
  }, []);
  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/40 p-0 sm:p-4">
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={titleId} className="w-full max-w-lg rounded-t-xl sm:rounded-xl bg-white shadow-xl max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between border-b border-gray-100 px-4 py-3">
          <h2 id={titleId} className="text-base font-semibold text-gray-900">
            {title}
          </h2>
          <button type="button" onClick={onClose} disabled={busy} aria-label="Close" className="rounded p-1 text-gray-500 hover:bg-gray-100 disabled:opacity-50">
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
        <div className="p-4">{children}</div>
      </div>
    </div>
  );
}

// ── elevation (the console's existing "sudo" step) ──────────────────────────

const ElevationContext = createContext(null);
export const useElevation = () => useContext(ElevationContext);

async function sudoCall(payload) {
  const res = await fetch('/api/admin-dashboards/sudo', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(json.error || 'Could not verify', res.status);
  return json;
}

/**
 * Wrap the section once. `withElevation(fn)` runs fn; if the server answers
 * SUDO_REQUIRED it walks the person through the existing ELEVATE + emailed code
 * flow, then retries fn once.
 */
export function ElevationProvider({ children }) {
  const [pending, setPending] = useState(null);
  const ask = useCallback(() => new Promise((resolve, reject) => setPending({ resolve, reject })), []);
  const withElevation = useCallback(
    async (fn) => {
      try {
        return await fn();
      } catch (err) {
        if (!(err instanceof ApiError) || err.code !== 'SUDO_REQUIRED') throw err;
        await ask();
        return fn();
      }
    },
    [ask],
  );
  return (
    <ElevationContext.Provider value={{ withElevation }}>
      {children}
      {pending && (
        <ElevateDialog
          onDone={() => {
            pending.resolve();
            setPending(null);
          }}
          onCancel={() => {
            pending.reject(new ApiError('Cancelled', 0, 'CANCELLED'));
            setPending(null);
          }}
        />
      )}
    </ElevationContext.Provider>
  );
}

function ElevateDialog({ onDone, onCancel }) {
  const [step, setStep] = useState('phrase');
  const [phrase, setPhrase] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [sentTo, setSentTo] = useState('');

  const send = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await sudoCall({ action: 'request', confirm: phrase });
      setSentTo(r.sentTo || 'your email');
      setStep('code');
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  const verify = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await sudoCall({ action: 'verify', code });
      onDone();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="Confirm it is you" onClose={onCancel} busy={busy}>
      {step === 'phrase' ? (
        <form onSubmit={send} className="space-y-3">
          <p className="text-sm text-gray-600">Changes to Community need a quick identity check. Type <strong>ELEVATE</strong> and we will email you a 6-digit code.</p>
          <input aria-label="Type ELEVATE" value={phrase} onChange={(e) => setPhrase(e.target.value)} autoComplete="off" className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm" />
          <ErrorNote error={error} />
          <div className="flex justify-end gap-2">
            <Button onClick={onCancel} disabled={busy}>Cancel</Button>
            <Button tone="primary" type="submit" disabled={busy || phrase.trim() !== 'ELEVATE'}>
              {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />} Send code
            </Button>
          </div>
        </form>
      ) : (
        <form onSubmit={verify} className="space-y-3">
          <p className="text-sm text-gray-600">Enter the 6-digit code sent to {sentTo}. It stays valid for 10 minutes.</p>
          <input aria-label="6-digit code" inputMode="numeric" pattern="[0-9]*" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} autoComplete="one-time-code" className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm tracking-widest" />
          <ErrorNote error={error} />
          <div className="flex justify-end gap-2">
            <Button onClick={onCancel} disabled={busy}>Cancel</Button>
            <Button tone="primary" type="submit" disabled={busy || code.length !== 6}>
              {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />} Verify
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}

/**
 * Confirmation dialog for one moderation action: mandatory reason (unless
 * `reasonOptional`), optional days, explicit confirm button.
 */
export function ActionDialog({ title, description, tone = 'primary', confirmLabel, reasonOptional = false, withDays = false, onSubmit, onClose }) {
  const [reason, setReason] = useState('');
  const [days, setDays] = useState('7');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const trimmed = reason.trim();
  const reasonOk = reasonOptional ? trimmed === '' || (trimmed.length >= 3 && trimmed.length <= 500) : trimmed.length >= 3 && trimmed.length <= 500;
  const daysNum = Number(days);
  const daysOk = !withDays || (Number.isInteger(daysNum) && daysNum >= 1 && daysNum <= 365);

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onSubmit({ reason: trimmed || undefined, days: withDays ? daysNum : undefined });
      onClose(true);
    } catch (err) {
      if (err?.code !== 'CANCELLED') setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={title} onClose={() => onClose(false)} busy={busy}>
      <form onSubmit={submit} className="space-y-3">
        {description && <p className="text-sm text-gray-600">{description}</p>}
        {withDays && (
          <label className="block text-sm">
            <span className="font-medium text-gray-700">Days (1 to 365)</span>
            <input type="number" min={1} max={365} step={1} value={days} onChange={(e) => setDays(e.target.value)} className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm" />
          </label>
        )}
        <label className="block text-sm">
          <span className="font-medium text-gray-700">Reason{reasonOptional ? ' (optional)' : ''}</span>
          <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={3} maxLength={500} required={!reasonOptional} aria-describedby="reason-hint" className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm" />
          <span id="reason-hint" className="text-xs text-gray-500">3 to 500 characters. It is recorded in the audit log and may be shown to the person.</span>
        </label>
        <ErrorNote error={error} />
        <div className="flex justify-end gap-2">
          <Button onClick={() => onClose(false)} disabled={busy}>Cancel</Button>
          <Button tone={tone} type="submit" disabled={busy || !reasonOk || !daysOk}>
            {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />} {confirmLabel}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
