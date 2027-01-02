'use client';
// Community management inside the console: overview, moderation queue, users,
// verified posts, audit log and service (power) controls.
//
// Every request goes to /api/admin-dashboards/community/*, which checks the
// ERP session, the Community permissions and elevation on the SERVER. What this
// page hides or disables is only a convenience; it is not the access control.

import { useState } from 'react';
import { Activity, BadgeCheck, Power, ScrollText, ShieldAlert, Users } from 'lucide-react';
import { Card, ElevationProvider, ErrorNote, Spinner, useLoader } from './ui';
import { communityFetch } from './communityApi';
import OverviewPanel from './OverviewPanel';
import ModerationPanel from './ModerationPanel';
import UsersPanel from './UsersPanel';
import VerifiedPanel from './VerifiedPanel';
import AuditPanel from './AuditPanel';
import PowerPanel from './PowerPanel';

const TABS = [
  { id: 'overview', label: 'Overview', icon: Activity, Panel: OverviewPanel },
  { id: 'moderation', label: 'Moderation', icon: ShieldAlert, Panel: ModerationPanel },
  { id: 'users', label: 'Users', icon: Users, Panel: UsersPanel },
  { id: 'verified', label: 'Verified posts', icon: BadgeCheck, Panel: VerifiedPanel },
  { id: 'audit', label: 'Audit log', icon: ScrollText, Panel: AuditPanel },
  { id: 'power', label: 'Service controls', icon: Power, Panel: PowerPanel },
];

function Section() {
  const [tab, setTab] = useState('overview');
  const { data: config, error, loading, reload } = useLoader(() => communityFetch('config'), []);

  if (loading) return <Spinner label="Loading Community" />;
  if (error) {
    const denied = error.status === 403;
    return (
      <div className="p-6">
        {denied ? (
          <Card title="No access">
            <p className="text-sm text-gray-600">You do not have access to Community management. Ask a Console admin to grant it in Admin Dashboards → Manage access.</p>
          </Card>
        ) : (
          <ErrorNote error={error} onRetry={reload} />
        )}
      </div>
    );
  }
  if (!config.configured) {
    return (
      <div className="p-6">
        <Card title="Community is not configured">
          <p className="text-sm text-gray-600">
            This console has no connection to the Community service yet. Set these server environment variables, then redeploy:
          </p>
          <ul className="mt-2 list-disc pl-5 font-mono text-sm text-gray-800">
            {config.missing.map((m) => <li key={m}>{m}</li>)}
          </ul>
        </Card>
      </div>
    );
  }

  const Active = TABS.find((t) => t.id === tab).Panel;
  const onKeyDown = (e) => {
    const i = TABS.findIndex((t) => t.id === tab);
    if (e.key === 'ArrowRight') setTab(TABS[(i + 1) % TABS.length].id);
    if (e.key === 'ArrowLeft') setTab(TABS[(i - 1 + TABS.length) % TABS.length].id);
  };

  return (
    <div className="p-4 sm:p-6">
      <h1 className="text-xl font-semibold text-gray-900">Community</h1>
      <p className="mt-1 text-sm text-gray-500">Moderation and service controls for the Neerani Community.</p>
      <div role="tablist" aria-label="Community sections" onKeyDown={onKeyDown} className="mt-4 flex gap-1 overflow-x-auto border-b border-gray-200">
        {TABS.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            role="tab"
            id={`tab-${id}`}
            aria-selected={tab === id}
            aria-controls={`panel-${id}`}
            tabIndex={tab === id ? 0 : -1}
            onClick={() => setTab(id)}
            className={`inline-flex shrink-0 items-center gap-2 border-b-2 px-3 py-2 text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${tab === id ? 'border-blue-600 text-blue-700' : 'border-transparent text-gray-600 hover:text-gray-900'}`}
          >
            <Icon className="h-4 w-4" aria-hidden="true" />
            {label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`} className="mt-4">
        <Active config={config} />
      </div>
    </div>
  );
}

export default function CommunityPage() {
  return (
    <ElevationProvider>
      <Section />
    </ElevationProvider>
  );
}
