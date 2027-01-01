// Workspace power/runtime state in MongoDB (no Next.js imports, unit-testable).
const STATE_ID = 'singleton';

export async function getState(db) {
  const s = await db.collection('workspace_state').findOne({ _id: STATE_ID });
  return s || { _id: STATE_ID, state: 'stopped', usedMs: 0, version: 0, leaseExpiresAt: null, lastTickAt: null, lastActivityAt: null };
}

// Atomic compare-and-set on version. Returns the new state doc or null if lost the race.
export async function casState(db, prev, patch) {
  const next = { ...patch, version: (prev.version || 0) + 1 };
  const filter = prev.version ? { _id: STATE_ID, version: prev.version } : { _id: STATE_ID, version: { $exists: false } };
  try {
    if (!prev.version) {
      const r = await db.collection('workspace_state').updateOne(filter, { $set: next }, { upsert: true });
      return r.matchedCount || r.upsertedCount ? { ...prev, ...next } : null;
    }
    const r = await db.collection('workspace_state').updateOne(filter, { $set: next });
    return r.matchedCount ? { ...prev, ...next } : null;
  } catch (e) {
    if (e.code === 11000) return null; // lost upsert race
    throw e;
  }
}

const ALLOCATED = new Set(['running', 'starting', 'stopping', 'deallocating', 'stopped']); // 'stopped' = still billed
// Accumulate allocated time since last tick from the authoritative Azure state.
export async function reconcile(db, azureState, now = Date.now()) {
  for (let i = 0; i < 3; i++) {
    const prev = await getState(db);
    const last = prev.lastTickAt ? new Date(prev.lastTickAt).getTime() : null;
    const billed = last && (ALLOCATED.has(azureState) || ALLOCATED.has(prev.azureState));
    const usedMs = (prev.usedMs || 0) + (billed ? Math.max(0, now - last) : 0);
    const booting = prev.state === 'starting' && azureState === 'deallocated' && prev.startedAt && now - new Date(prev.startedAt).getTime() < 5 * 60e3;
    if (booting) return prev; // Azure may lag right after the start call
    const state = azureState === 'unknown' ? prev.state : azureState === 'deallocated' ? 'stopped' : azureState;
    // Start the idle clock when the VM becomes running (including out-of-band starts), so a
    // running VM with nobody connected is always measured against the 20/30-minute idle rule.
    const becameRunning = azureState === 'running' && prev.azureState !== 'running';
    const next = await casState(db, prev, { usedMs, lastTickAt: new Date(now), azureState, state,
      ...(becameRunning ? { lastActivityAt: new Date(now), forceStopAt: null } : {}),
      ...(azureState === 'deallocated' ? { leaseExpiresAt: null, forceStopAt: null } : {}) });
    if (next) return next;
  }
  return getState(db);
}
