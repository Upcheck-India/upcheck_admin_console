'use client';
import { useCallback, useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { ActionDialog, Badge, Button, Card, Empty, ErrorNote, Spinner, useElevation } from './ui';
import { communityFetch, formatDate } from './communityApi';

const REASONS = { spam: 'Spam', abuse: 'Abuse', misinformation: 'Misinformation', unsafe_advice: 'Unsafe advice', privacy: 'Privacy', other: 'Other' };
const STATUS_TONE = { open: 'amber', actioned: 'green', dismissed: 'gray' };

const ACTIONS = {
  dismiss: { label: 'Dismiss', title: 'Dismiss this report', tone: 'primary', reasonOptional: true, description: 'No action is taken on the content or the author.' },
  remove: { label: 'Remove content', title: 'Remove this content', tone: 'danger', description: 'The content disappears for everyone and the author is notified. You can restore it later.' },
  warn: { label: 'Warn author', title: 'Warn the author', tone: 'primary', description: 'Adds a warning to the author’s record and notifies them.' },
  suspend: { label: 'Suspend author', title: 'Suspend the author', tone: 'danger', withDays: true, description: 'The author can read but cannot post, comment or react until the suspension ends.' },
  ban: { label: 'Ban author', title: 'Ban the author', tone: 'danger', description: 'The author loses access to Community until someone unbans them.' },
};

export default function ModerationPanel({ config }) {
  const { withElevation } = useElevation();
  const canModerate = config.permissions.moderate;
  const [status, setStatus] = useState('open');
  const [items, setItems] = useState([]);
  const [cursor, setCursor] = useState(null);
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState(false);
  const [error, setError] = useState(null);
  const [dialog, setDialog] = useState(null);
  const [notice, setNotice] = useState(null);

  const load = useCallback(async (append, from) => {
    append ? setMore(true) : setLoading(true);
    setError(null);
    try {
      const r = await communityFetch('reports', { query: { status, cursor: append ? from : undefined, limit: 25 } });
      setItems((prev) => (append ? [...prev, ...r.items] : r.items));
      setCursor(r.nextCursor);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
      setMore(false);
    }
  }, [status]);

  useEffect(() => {
    load(false);
  }, [load]);

  const act = (report, action) => setDialog({ report, action });

  const submit = async ({ reason, days }) => {
    const { report, action } = dialog;
    if (action === 'restore') {
      await withElevation(() => communityFetch(`content/${report.targetType}/${report.targetId}/restore`, { method: 'POST', body: reason ? { reason } : {} }));
    } else {
      await withElevation(() => communityFetch(`reports/${report.id}/resolve`, { method: 'POST', body: { action, reason, days } }));
    }
    setNotice(`Done: ${action === 'restore' ? 'content restored' : ACTIONS[action].label.toLowerCase()}.`);
    load(false);
  };

  const cfg = dialog ? (dialog.action === 'restore' ? { label: 'Restore content', title: 'Restore this content', tone: 'primary', reasonOptional: true, description: 'The content becomes visible again.' } : ACTIONS[dialog.action]) : null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <label className="text-sm text-gray-700">
          <span className="mr-2 font-medium">Status</span>
          <select value={status} onChange={(e) => setStatus(e.target.value)} className="rounded-lg border border-gray-300 px-3 py-1.5 text-sm">
            <option value="open">Open</option>
            <option value="actioned">Actioned</option>
            <option value="dismissed">Dismissed</option>
          </select>
        </label>
        <span className="text-xs text-gray-500">Oldest reports first.</span>
      </div>
      <div aria-live="polite" className="text-sm text-green-700">{notice}</div>
      <ErrorNote error={error} onRetry={() => load(false)} />
      {loading ? (
        <Spinner label="Loading reports" />
      ) : items.length === 0 && !error ? (
        <Empty>No {status} reports.</Empty>
      ) : (
        <ul className="space-y-3">
          {items.map((r) => (
            <li key={r.id}>
              <Card>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={STATUS_TONE[r.status]}>{r.status}</Badge>
                  <Badge tone="blue">{r.targetType}</Badge>
                  <Badge tone="red">{REASONS[r.reason] ?? r.reason}</Badge>
                  {r.reportCount > 1 && <Badge>{r.reportCount} reports on this item</Badge>}
                  <span className="ml-auto text-xs text-gray-500">{formatDate(r.createdAt)}</span>
                </div>
                <blockquote className="mt-3 whitespace-pre-wrap break-words rounded border-l-4 border-gray-200 bg-gray-50 p-3 text-sm text-gray-800">
                  {r.preview ?? 'Content no longer available'}
                </blockquote>
                {r.details && <p className="mt-2 text-sm text-gray-600"><span className="font-medium">Reporter says:</span> {r.details}</p>}
                {r.status !== 'open' && <p className="mt-2 text-xs text-gray-500">Resolved by {r.resolvedBy ?? '—'} on {formatDate(r.resolvedAt)}</p>}
                {canModerate && (
                  <div className="mt-3 flex flex-wrap gap-2">
                    {r.status === 'open' &&
                      Object.entries(ACTIONS)
                        .filter(([key]) => !(key === 'remove' && r.targetType === 'profile'))
                        .map(([key, a]) => (
                          <Button key={key} onClick={() => act(r, key)}>
                            {a.label}
                          </Button>
                        ))}
                    {r.status === 'actioned' && r.targetType !== 'profile' && <Button onClick={() => act(r, 'restore')}>Restore content</Button>}
                  </div>
                )}
              </Card>
            </li>
          ))}
        </ul>
      )}
      {cursor && !loading && (
        <div className="text-center">
          <Button onClick={() => load(true, cursor)} disabled={more}>
            {more && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />} Load more
          </Button>
        </div>
      )}
      {dialog && (
        <ActionDialog
          title={cfg.title}
          description={cfg.description}
          tone={cfg.tone}
          confirmLabel={`Confirm: ${cfg.label.toLowerCase()}`}
          reasonOptional={!!cfg.reasonOptional}
          withDays={!!cfg.withDays}
          onSubmit={submit}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  );
}
