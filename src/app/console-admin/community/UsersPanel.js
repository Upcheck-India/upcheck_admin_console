'use client';
import { useCallback, useEffect, useState } from 'react';
import { Loader2, Search } from 'lucide-react';
import { ActionDialog, Badge, Button, Empty, ErrorNote, Spinner, useElevation } from './ui';
import { communityFetch, formatDate } from './communityApi';

const STATUS_TONE = { active: 'green', suspended: 'amber', banned: 'red' };
const ACTIONS = {
  warn: { label: 'Warn', title: 'Warn this user', tone: 'primary', description: 'Adds a warning to their record and notifies them.' },
  suspend: { label: 'Suspend', title: 'Suspend this user', tone: 'danger', withDays: true, description: 'They can read but not post, comment or react until it ends.' },
  ban: { label: 'Ban', title: 'Ban this user', tone: 'danger', description: 'They lose access to Community until unbanned.' },
  unban: { label: 'Unban', title: 'Unban this user', tone: 'primary', description: 'Restores access and clears the suspension or ban.' },
};

export default function UsersPanel({ config }) {
  const { withElevation } = useElevation();
  const canModerate = config.permissions.moderate;
  const [q, setQ] = useState('');
  const [applied, setApplied] = useState({ q: '', status: '' });
  const [status, setStatus] = useState('');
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
      const r = await communityFetch('users', { query: { q: applied.q, status: applied.status, cursor: append ? from : undefined, limit: 25 } });
      setItems((prev) => (append ? [...prev, ...r.items] : r.items));
      setCursor(r.nextCursor);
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

  const submit = async ({ reason, days }) => {
    const { user, action } = dialog;
    await withElevation(() => communityFetch(`users/${user.userId}/${action}`, { method: 'POST', body: { reason, days } }));
    setNotice(`Done: ${action} ${user.displayName}.`);
    load(false);
  };

  return (
    <div className="space-y-4">
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          setApplied({ q: q.trim(), status });
        }}
        role="search"
      >
        <label className="text-sm text-gray-700">
          <span className="block font-medium">Name</span>
          <input value={q} onChange={(e) => setQ(e.target.value)} maxLength={60} placeholder="Search display name" className="mt-1 rounded-lg border border-gray-300 px-3 py-1.5 text-sm" />
        </label>
        <label className="text-sm text-gray-700">
          <span className="block font-medium">Status</span>
          <select value={status} onChange={(e) => setStatus(e.target.value)} className="mt-1 rounded-lg border border-gray-300 px-3 py-1.5 text-sm">
            <option value="">All</option>
            <option value="active">Active</option>
            <option value="suspended">Suspended</option>
            <option value="banned">Banned</option>
          </select>
        </label>
        <Button type="submit" tone="primary"><Search className="h-4 w-4" aria-hidden="true" /> Search</Button>
      </form>
      <div aria-live="polite" className="text-sm text-green-700">{notice}</div>
      <ErrorNote error={error} onRetry={() => load(false)} />
      {loading ? (
        <Spinner label="Loading users" />
      ) : items.length === 0 && !error ? (
        <Empty>No community users match.</Empty>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-gray-200">
          <table className="min-w-full divide-y divide-gray-200 text-sm">
            <thead className="bg-gray-50 text-left text-xs uppercase tracking-wide text-gray-500">
              <tr>
                <th scope="col" className="px-3 py-2">User</th>
                <th scope="col" className="px-3 py-2">Status</th>
                <th scope="col" className="px-3 py-2">Warnings</th>
                <th scope="col" className="px-3 py-2">Posts</th>
                <th scope="col" className="px-3 py-2">Reports</th>
                <th scope="col" className="px-3 py-2">Joined</th>
                {canModerate && <th scope="col" className="px-3 py-2">Actions</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 bg-white">
              {items.map((u) => (
                <tr key={u.userId}>
                  <td className="px-3 py-2">
                    <div className="font-medium text-gray-900">{u.displayName}</div>
                    {u.statusReason && <div className="text-xs text-gray-500">{u.statusReason}</div>}
                  </td>
                  <td className="px-3 py-2">
                    <Badge tone={STATUS_TONE[u.status]}>{u.status}</Badge>
                    {u.status === 'suspended' && u.suspendedUntil && <div className="text-xs text-gray-500">until {formatDate(u.suspendedUntil)}</div>}
                  </td>
                  <td className="px-3 py-2">{u.warningCount}</td>
                  <td className="px-3 py-2">{u.postCount}</td>
                  <td className="px-3 py-2">{u.reportCount}</td>
                  <td className="px-3 py-2 whitespace-nowrap">{formatDate(u.createdAt)}</td>
                  {canModerate && (
                    <td className="px-3 py-2">
                      <div className="flex flex-wrap gap-1.5">
                        {(u.status === 'active' ? ['warn', 'suspend', 'ban'] : u.status === 'suspended' ? ['warn', 'ban', 'unban'] : ['unban']).map((a) => (
                          <Button key={a} onClick={() => setDialog({ user: u, action: a })} aria-label={`${ACTIONS[a].label} ${u.displayName}`}>
                            {ACTIONS[a].label}
                          </Button>
                        ))}
                      </div>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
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
          title={`${ACTIONS[dialog.action].title}: ${dialog.user.displayName}`}
          description={ACTIONS[dialog.action].description}
          tone={ACTIONS[dialog.action].tone}
          confirmLabel={`Confirm: ${ACTIONS[dialog.action].label.toLowerCase()}`}
          withDays={!!ACTIONS[dialog.action].withDays}
          onSubmit={submit}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  );
}
