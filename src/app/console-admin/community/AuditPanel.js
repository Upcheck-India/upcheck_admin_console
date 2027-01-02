'use client';
import { useCallback, useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Badge, Button, Empty, ErrorNote, Spinner } from './ui';
import { communityFetch, formatDate } from './communityApi';

const TARGET_TYPES = ['', 'post', 'comment', 'profile', 'report', 'service'];

const summarize = (m) => {
  if (!m || typeof m !== 'object') return '';
  return Object.entries(m)
    .filter(([, v]) => v !== null && v !== undefined && v !== '')
    .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
    .join(' · ')
    .slice(0, 240);
};

export default function AuditPanel() {
  const [targetType, setTargetType] = useState('');
  const [targetId, setTargetId] = useState('');
  const [applied, setApplied] = useState({ targetType: '', targetId: '' });
  const [items, setItems] = useState([]);
  const [before, setBefore] = useState(null);
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState(false);
  const [error, setError] = useState(null);

  const load = useCallback(async (append, from) => {
    append ? setMore(true) : setLoading(true);
    setError(null);
    try {
      const r = await communityFetch('audit', { query: { ...applied, before: append ? from : undefined, limit: 50 } });
      setItems((prev) => (append ? [...prev, ...r.items] : r.items));
      setBefore(r.nextBefore);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
      setMore(false);
    }
  }, [applied]);

  useEffect(() => {
    load(false);
  }, [load]);

  return (
    <div className="space-y-4">
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          setApplied({ targetType, targetId: targetId.trim() });
        }}
      >
        <label className="text-sm text-gray-700">
          <span className="block font-medium">Target type</span>
          <select value={targetType} onChange={(e) => setTargetType(e.target.value)} className="mt-1 rounded-lg border border-gray-300 px-3 py-1.5 text-sm">
            {TARGET_TYPES.map((t) => <option key={t} value={t}>{t || 'Any'}</option>)}
          </select>
        </label>
        <label className="text-sm text-gray-700">
          <span className="block font-medium">Target ID</span>
          <input value={targetId} onChange={(e) => setTargetId(e.target.value)} maxLength={80} spellCheck={false} className="mt-1 rounded-lg border border-gray-300 px-3 py-1.5 font-mono text-sm" />
        </label>
        <Button type="submit" tone="primary">Apply</Button>
      </form>
      <ErrorNote error={error} onRetry={() => load(false)} />
      {loading ? (
        <Spinner label="Loading audit log" />
      ) : items.length === 0 && !error ? (
        <Empty>No audit events match.</Empty>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-gray-200">
          <table className="min-w-full divide-y divide-gray-200 text-sm">
            <thead className="bg-gray-50 text-left text-xs uppercase tracking-wide text-gray-500">
              <tr>
                <th scope="col" className="px-3 py-2">When</th>
                <th scope="col" className="px-3 py-2">Who</th>
                <th scope="col" className="px-3 py-2">Action</th>
                <th scope="col" className="px-3 py-2">Target</th>
                <th scope="col" className="px-3 py-2">Details</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 bg-white">
              {items.map((a) => (
                <tr key={a.id}>
                  <td className="px-3 py-2 whitespace-nowrap">{formatDate(a.createdAt)}</td>
                  <td className="px-3 py-2"><Badge tone={a.actorType === 'staff' ? 'blue' : 'gray'}>{a.actorType}</Badge> <span className="break-all">{a.actorId}</span></td>
                  <td className="px-3 py-2 font-medium">{a.action}</td>
                  <td className="px-3 py-2"><span className="text-gray-500">{a.targetType}</span> <code className="break-all text-xs">{a.targetId}</code></td>
                  <td className="px-3 py-2 text-gray-600 break-words">{summarize(a.metadata)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {before && !loading && (
        <div className="text-center">
          <Button onClick={() => load(true, before)} disabled={more}>
            {more && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />} Load older
          </Button>
        </div>
      )}
    </div>
  );
}
