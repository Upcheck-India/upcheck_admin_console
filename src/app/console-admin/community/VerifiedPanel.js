'use client';
import { useState } from 'react';
import { BadgeCheck, Loader2 } from 'lucide-react';
import { Badge, Button, Card, ErrorNote, useElevation } from './ui';
import { UUID_RE, communityFetch, formatDate } from './communityApi';

export default function VerifiedPanel({ config }) {
  const { withElevation } = useElevation();
  const [postId, setPostId] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [done, setDone] = useState([]);
  const canModerate = config.permissions.moderate;

  const id = postId.trim();
  const idOk = UUID_RE.test(id);
  const reasonOk = reason.trim() === '' || (reason.trim().length >= 3 && reason.trim().length <= 500);

  const run = async (action) => {
    setBusy(true);
    setError(null);
    try {
      await withElevation(() => communityFetch(`content/post/${id}/${action}`, { method: 'POST', body: reason.trim() ? { reason: reason.trim() } : {} }));
      setDone((d) => [{ id, action, at: new Date().toISOString() }, ...d].slice(0, 10));
    } catch (err) {
      if (err?.code !== 'CANCELLED') setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <Card title="Verified Neerani posts">
        <p className="text-sm text-gray-600">
          A verified post carries the “Neerani verified” label in the app. Only mark guidance that the Neerani team has checked. Everything else is community opinion.
        </p>
        {canModerate ? (
          <form className="mt-4 space-y-3" onSubmit={(e) => e.preventDefault()}>
            <label className="block text-sm">
              <span className="font-medium text-gray-700">Post ID</span>
              <input value={postId} onChange={(e) => setPostId(e.target.value)} placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" spellCheck={false} aria-invalid={id !== '' && !idOk} className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 font-mono text-sm" />
              {id !== '' && !idOk && <span className="text-xs text-red-700">That is not a valid post ID.</span>}
            </label>
            <label className="block text-sm">
              <span className="font-medium text-gray-700">Reason (optional)</span>
              <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm" />
            </label>
            <ErrorNote error={error} />
            <div className="flex flex-wrap gap-2">
              <Button tone="primary" disabled={busy || !idOk || !reasonOk} onClick={() => run('mark_official')}>
                {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <BadgeCheck className="h-4 w-4" aria-hidden="true" />} Mark as verified
              </Button>
              <Button disabled={busy || !idOk || !reasonOk} onClick={() => run('unmark_official')}>Remove verification</Button>
            </div>
          </form>
        ) : (
          <p className="mt-3 text-sm text-gray-500">You have view-only access. Marking posts needs moderation access.</p>
        )}
      </Card>
      {done.length > 0 && (
        <Card title="This session">
          <ul className="space-y-1 text-sm">
            {done.map((d, i) => (
              <li key={`${d.id}-${i}`} className="flex flex-wrap items-center gap-2">
                <Badge tone={d.action === 'mark_official' ? 'green' : 'gray'}>{d.action === 'mark_official' ? 'verified' : 'unverified'}</Badge>
                <code className="text-xs">{d.id}</code>
                <span className="text-xs text-gray-500">{formatDate(d.at)}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}
