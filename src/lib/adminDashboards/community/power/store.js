// Durable state for the power state machine: ONE document, with a version for
// compare-and-set and an expiring lock so only one worker moves it at a time.
// The console already runs on MongoDB, so that is the durable store; the
// in-memory store has identical semantics and is what the tests use.

export const POWER_COLLECTION = 'admin_community_power';
export const POWER_DOC_ID = 'community';

export const defaultDoc = () => ({
  _id: POWER_DOC_ID,
  version: 0,
  state: 'active', // active | pausing | paused | resuming | error
  target: null, // 'paused' | 'active' while a transition is under way or failed
  steps: [],
  reason: null,
  requestedBy: null,
  requestedAt: null,
  startedAt: null,
  finishedAt: null,
  pausedAt: null,
  lastError: null,
  lock: null, // { owner, expiresAt }
  lastReconcile: null,
  history: [],
  updatedAt: null,
});

const lockFree = (doc, now) => !doc.lock || new Date(doc.lock.expiresAt).getTime() <= now;

/** In-memory store. Every method is atomic (single-threaded), matching the Mongo filters below. */
export function createMemoryStore() {
  let doc = defaultDoc();
  const clone = (d) => structuredClone(d);
  const commit = (patch, now) => {
    doc = { ...doc, ...structuredClone(patch), version: doc.version + 1, updatedAt: new Date(now) };
    return clone(doc);
  };
  return {
    async get() {
      return clone(doc);
    },
    async cas(expectedVersion, patch, now = Date.now()) {
      if (doc.version !== expectedVersion) return null;
      return commit(patch, now);
    },
    async acquireLock(owner, ttlMs, now = Date.now()) {
      if (!lockFree(doc, now) && doc.lock.owner !== owner) return null;
      return commit({ lock: { owner, expiresAt: new Date(now + ttlMs) } }, now);
    },
    async renewLock(owner, ttlMs, now = Date.now()) {
      if (doc.lock?.owner !== owner) return false;
      commit({ lock: { owner, expiresAt: new Date(now + ttlMs) } }, now);
      return true;
    },
    async save(owner, patch, now = Date.now()) {
      if (doc.lock?.owner !== owner) return null;
      return commit(patch, now);
    },
    async release(owner, patch = {}, now = Date.now()) {
      if (doc.lock?.owner !== owner) return null;
      return commit({ ...patch, lock: null }, now);
    },
  };
}

/** MongoDB store. Filters carry the guard, so each call is a single atomic findOneAndUpdate. */
export function createMongoStore(db) {
  const col = () => db.collection(POWER_COLLECTION);
  const one = { returnDocument: 'after' };
  const bump = (patch, now) => ({ $set: { ...patch, updatedAt: new Date(now) }, $inc: { version: 1 } });

  async function ensure() {
    const { _id, version, ...rest } = defaultDoc();
    await col().updateOne({ _id }, { $setOnInsert: { version, ...rest } }, { upsert: true });
  }

  return {
    async get() {
      await ensure();
      return col().findOne({ _id: POWER_DOC_ID });
    },
    async cas(expectedVersion, patch, now = Date.now()) {
      return col().findOneAndUpdate({ _id: POWER_DOC_ID, version: expectedVersion }, bump(patch, now), one);
    },
    async acquireLock(owner, ttlMs, now = Date.now()) {
      await ensure();
      return col().findOneAndUpdate(
        { _id: POWER_DOC_ID, $or: [{ lock: null }, { 'lock.expiresAt': { $lte: new Date(now) } }, { 'lock.owner': owner }] },
        bump({ lock: { owner, expiresAt: new Date(now + ttlMs) } }, now),
        one,
      );
    },
    async renewLock(owner, ttlMs, now = Date.now()) {
      const r = await col().findOneAndUpdate(
        { _id: POWER_DOC_ID, 'lock.owner': owner },
        bump({ lock: { owner, expiresAt: new Date(now + ttlMs) } }, now),
        one,
      );
      return !!r;
    },
    async save(owner, patch, now = Date.now()) {
      return col().findOneAndUpdate({ _id: POWER_DOC_ID, 'lock.owner': owner }, bump(patch, now), one);
    },
    async release(owner, patch = {}, now = Date.now()) {
      return col().findOneAndUpdate({ _id: POWER_DOC_ID, 'lock.owner': owner }, bump({ ...patch, lock: null }, now), one);
    },
  };
}
