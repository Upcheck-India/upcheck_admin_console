// Request bodies and fixed wording for the power controls.

import { STATE_REASON_MAX, parseReason } from './validation.js';

const TARGETS = ['paused', 'active'];

export const BODY_POWER = {
  challenge: (body) => {
    if (!TARGETS.includes(body?.target)) return { error: 'target must be paused or active' };
    return { value: { target: body.target } };
  },
  transition: (body, target) => {
    // A pause says why (it is shown to the app's users as the maintenance message); a resume may skip it.
    const reason = parseReason(body?.reason, { required: target === 'paused', max: STATE_REASON_MAX });
    if (reason.error) return reason;
    if (typeof body?.confirm !== 'string' || typeof body?.token !== 'string') return { error: 'Confirmation is required' };
    return { value: { confirm: body.confirm, token: body.token, reason: reason.value } };
  },
};

/** Shown verbatim in the UI and the runbook. */
export const POWER_NOTES = [
  'Pausing does not stop every charge. Storage (database and media), the container registry and backups keep billing while the service is paused.',
  'Azure starts a stopped PostgreSQL server again after 7 days. Use Reconcile (or the cron route) to stop it again while the service is meant to be paused.',
  'While paused, the Community app shows its maintenance message; staff endpoints stay reachable only if the Container App is running.',
];
