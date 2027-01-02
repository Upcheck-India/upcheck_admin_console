'use client';
import { RefreshCw } from 'lucide-react';
import { Badge, Button, Card, ErrorNote, Spinner, Stat, useLoader } from './ui';
import { communityFetch, formatBytes, formatDate, formatNumber } from './communityApi';

export default function OverviewPanel({ config }) {
  const stats = useLoader(() => communityFetch('stats'), []);
  const state = useLoader(() => communityFetch('state'), []);
  const power = useLoader(() => communityFetch('power', { query: config.azure?.configured ? { observe: '1' } : {} }), [config.azure?.configured]);

  const reload = () => {
    stats.reload();
    state.reload();
    power.reload();
  };

  if (stats.loading && !stats.data) return <Spinner label="Loading overview" />;
  if (stats.error) return <ErrorNote error={stats.error} onRetry={stats.reload} />;
  const s = stats.data;
  const svc = state.data;
  const app = power.data?.observed?.containerApp;

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <p className="text-sm text-gray-500">Generated {formatDate(s.generatedAt)}</p>
        <Button onClick={reload} aria-label="Refresh overview"><RefreshCw className="h-4 w-4" aria-hidden="true" /> Refresh</Button>
      </div>

      <div>
        <h3 className="mb-2 text-sm font-semibold text-gray-900">People</h3>
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat label="Registered users" value={formatNumber(s.users?.total)} />
          <Stat label="Daily active (DAU)" value={formatNumber(s.users?.dau)} />
          <Stat label="Monthly active (MAU)" value={formatNumber(s.users?.mau)} hint="Last 30 days" />
          <Stat label="Suspended / banned" value={s.users ? `${formatNumber(s.users.suspended)} / ${formatNumber(s.users.banned)}` : null} />
        </div>
      </div>

      <div>
        <h3 className="mb-2 text-sm font-semibold text-gray-900">Content and moderation</h3>
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat label="Posts" value={formatNumber(s.content?.posts)} hint={`${formatNumber(s.content?.posts24h) ?? '—'} in the last 24 h`} />
          <Stat label="Comments" value={formatNumber(s.content?.comments)} hint={`${formatNumber(s.content?.comments24h) ?? '—'} in the last 24 h`} />
          <Stat label="Open reports" value={formatNumber(s.moderation?.openReports)} />
          <Stat label="Media" value={s.storage ? formatBytes(s.storage.mediaBytes) : null} hint={`${formatNumber(s.storage?.mediaCount) ?? '—'} files`} />
        </div>
      </div>

      <div>
        <h3 className="mb-2 text-sm font-semibold text-gray-900">Service</h3>
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Card className="col-span-2 lg:col-span-1">
            <div className="text-xs font-medium uppercase tracking-wide text-gray-500">Service state</div>
            <div className="mt-2">
              {state.loading && !svc ? (
                <span className="text-sm text-gray-500">Loading…</span>
              ) : state.error ? (
                <span className="text-sm text-red-700">Unavailable</span>
              ) : (
                <Badge tone={svc?.state === 'active' ? 'green' : 'amber'}>{svc?.state ?? 'unknown'}</Badge>
              )}
            </div>
            {svc?.reason && <div className="mt-1 text-xs text-gray-500">{svc.reason}</div>}
            {power.data && <div className="mt-1 text-xs text-gray-500">Power controls: {power.data.state}</div>}
          </Card>
          <Stat label="Database size" value={formatBytes(s.database?.bytes)} hint={`${formatNumber(s.database?.connections) ?? '—'} connections`} />
          <Stat
            label="Deployment revision"
            value={app?.latestReadyRevision ?? app?.latestRevision ?? null}
            hint={!config.azure?.configured ? 'Azure controls not configured' : app?.error ? app.error : app ? `${app.replicas ?? 'Unknown'} replica(s)` : undefined}
          />
          <Stat label="Replicas" value={app && app.replicas !== null && app.replicas !== undefined ? formatNumber(app.replicas) : null} hint={!config.azure?.configured ? 'Azure controls not configured' : undefined} />
        </div>
        <div className="mt-3 grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat label="Requests" value={null} hint="No metrics source connected" />
          <Stat label="Error rate" value={null} hint="No metrics source connected" />
          <Stat label="Azure cost" value={null} hint="Not read from Azure by this console" />
          <Stat label="Azure credit" value={null} hint="Not read from Azure by this console" />
        </div>
      </div>
    </div>
  );
}
