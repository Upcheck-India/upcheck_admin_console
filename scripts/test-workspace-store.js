// node --test scripts/test-workspace-store.js  (in-memory fake of the two collections used)
import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcile, getState } from '../src/lib/workspace/state.js';

function fakeDb() {
  const docs = new Map();
  const match = (d, f) => Object.entries(f).every(([k, v]) => (v && typeof v === 'object' && '$exists' in v) ? ((k in d) === v.$exists) : d[k] === v);
  const col = { findOne: async (f) => { const d = docs.get(f._id); return d && match(d, f) ? { ...d } : null; },
    updateOne: async (f, u, o = {}) => { const d = docs.get(f._id); if (d && match(d, f)) { Object.assign(d, u.$set); return { matchedCount: 1 }; }
      if (!d && o.upsert && match({}, { ...f, _id: undefined, ...(f.version ? {} : {}) })) { docs.set(f._id, { _id: f._id, ...u.$set }); return { matchedCount: 0, upsertedCount: 1 }; } return { matchedCount: 0 }; } };
  return { collection: () => col };
}

test('out-of-band start sets the idle clock; allocated time accrues; deallocate clears lease', async () => {
  const db = fakeDb(); const t0 = 1_800_000_000_000;
  await reconcile(db, 'deallocated', t0);
  let s = await reconcile(db, 'running', t0 + 60e3);
  assert.equal(s.state, 'running');
  assert.equal(new Date(s.lastActivityAt).getTime(), t0 + 60e3);
  s = await reconcile(db, 'running', t0 + 31 * 60e3);
  assert.equal(new Date(s.lastActivityAt).getTime(), t0 + 60e3, 'idle clock is not reset by ticks');
  assert.equal(s.usedMs, 31 * 60e3, 'boot interval is billed conservatively');
  s = await reconcile(db, 'deallocated', t0 + 32 * 60e3);
  assert.equal(s.state, 'stopped'); assert.equal(s.leaseExpiresAt, null);
  assert.equal((await getState(db)).usedMs, 32 * 60e3);
});
