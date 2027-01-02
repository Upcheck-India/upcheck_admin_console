// Pause / resume state machine for the Community service.
//
//   states:  active -> pausing -> paused -> resuming -> active      (error from either transition)
//
//   pause:   1 set the Community API to paused (drain)  2 stop the Container App  3 stop PostgreSQL
//   resume:  1 start PostgreSQL and wait until Ready    2 start the Container App
//            3 poll GET /ready until healthy            4 set the Community API to active
//
// Properties that matter, and the tests that pin them:
//  * Idempotent. Every step first reads the real state and skips if it is already
//    in the target state, so a repeat request or a re-run after a crash is safe.
//  * Re-entrant. Progress lives in one durable document, not in memory. A serverless
//    invocation does a bounded slice of work (`tick`), saves, and the next tick
//    (the open page, or the cron route) carries on. An error leaves the state at
//    `error`; asking again restarts the sequence, and finished steps skip.
//  * One mover at a time. `tick` and `reconcile` take an expiring lock; a second
//    caller gets `busy` instead of racing. A worker that loses its lock stops.
//  * Transitions are requested, never forced: pausing during a resume (or the
//    reverse) is refused until the running one finishes or fails.

import crypto from 'node:crypto';
import { RUN } from './controller.js';

export class PowerError extends Error {
  constructor(message, status = 409, code = 'CONFLICT') {
    super(message);
    this.name = 'PowerError';
    this.status = status;
    this.code = code;
  }
}

export const POWER_STATES = ['active', 'pausing', 'paused', 'resuming', 'error'];

/** Ordered plans. `desired` is the state the controller must reach. */
export function stepPlan(target) {
  if (target === 'paused') {
    return [
      { id: 'api', label: 'Set Community API to paused (drain)', ctrl: 'api', desired: RUN.STOPPED, fallbackWhenUnreachable: 'containerApp' },
      { id: 'containerApp', label: 'Stop Container App', ctrl: 'containerApp', desired: RUN.STOPPED },
      { id: 'postgres', label: 'Stop PostgreSQL server', ctrl: 'postgres', desired: RUN.STOPPED },
    ];
  }
  return [
    { id: 'postgres', label: 'Start PostgreSQL server and wait until Ready', ctrl: 'postgres', desired: RUN.RUNNING },
    { id: 'containerApp', label: 'Start Container App', ctrl: 'containerApp', desired: RUN.RUNNING },
    { id: 'health', label: 'Wait for the service to report ready', kind: 'health' },
    { id: 'api', label: 'Set Community API to active', ctrl: 'api', desired: RUN.RUNNING },
  ];
}

const iso = (ms) => new Date(ms).toISOString();
const isoDate = (d) => (d ? new Date(d).toISOString() : null);

export function createPowerMachine({
  store,
  controllers, // { api, containerApp, postgres }
  health, // async () => boolean
  now = Date.now,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  newOwner = () => crypto.randomBytes(8).toString('hex'),
  lockTtlMs = 120_000,
  budgetMs = 40_000,
  pollMs = 4_000,
  stepTimeoutMs = 20 * 60_000,
  secrets = [],
}) {
  const safeMessage = (err) => {
    if (err && (err.name === 'CommunityError' || err.name === 'AzureError' || err.name === 'PowerError') && err.message) {
      let m = String(err.message);
      for (const s of secrets) if (s && s.length >= 4) m = m.split(s).join('[redacted]');
      return m.slice(0, 300);
    }
    return err?.message === 'unknown-state' ? 'Resource is in an unknown state' : 'Unexpected error';
  };

  const lockActive = (doc) => !!doc.lock && new Date(doc.lock.expiresAt).getTime() > now();

  // ── driving one controller to a state ─────────────────────────────────────
  // Requests the change only from the opposite *stable* state. A transitioning
  // resource is waited for, never poked. Returns { done, requested } or { pending }.
  async function drive(ctrl, desired, ctx, deadline, already, onRequested) {
    let requested = !!already;
    for (;;) {
      const s = await ctrl.getState(ctx);
      if (s.state === desired) return { done: true, requested };
      if (s.state === RUN.UNKNOWN) throw Object.assign(new Error('unknown-state'), { detail: s.detail });
      if (s.state !== RUN.TRANSITIONING && !requested) {
        if (desired === RUN.STOPPED) await ctrl.stop(ctx);
        else await ctrl.start(ctx);
        requested = true;
        await onRequested?.();
      }
      if (now() >= deadline) return { pending: true, requested, note: s.detail ?? s.state };
      await sleep(pollMs);
    }
  }

  // Runs one step. Returns { status: 'done'|'skipped'|'pending', note?, requested? }.
  async function execStep(def, step, ctx, deadline, onRequested) {
    if (def.kind === 'health') {
      for (;;) {
        if (await health()) return { status: 'done', note: 'Service is ready' };
        if (now() >= deadline) return { status: 'pending', note: 'Waiting for /ready' };
        await sleep(pollMs);
      }
    }
    const ctrl = controllers[def.ctrl];
    const cfg = ctrl.configured();
    if (!cfg.ok) return { status: 'skipped', note: cfg.reason };

    if (def.fallbackWhenUnreachable) {
      // The API may be unreachable because the Container App is already stopped: that counts as drained.
      try {
        await ctrl.getState(ctx);
      } catch (err) {
        const other = controllers[def.fallbackWhenUnreachable];
        if (other?.configured().ok) {
          const o = await other.getState(ctx).catch(() => null);
          if (o?.state === RUN.STOPPED) return { status: 'skipped', note: `${other.label} is already stopped` };
        }
        throw err;
      }
    }
    const r = await drive(ctrl, def.desired, ctx, deadline, step.requested, onRequested);
    if (r.pending) return { status: 'pending', note: r.note, requested: r.requested };
    return r.requested
      ? { status: 'done', note: 'Changed', requested: true }
      : { status: 'skipped', note: 'Already in the target state', requested: false };
  }

  // ── public operations ─────────────────────────────────────────────────────

  /** Asks for a transition. Idempotent for the direction already running. Never moves resources itself. */
  async function request({ target, actor, reason }) {
    if (target !== 'paused' && target !== 'active') throw new PowerError('Unknown target', 400, 'BAD_TARGET');
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const doc = await store.get();
      const running = doc.state === 'pausing' || doc.state === 'resuming';
      const sameDirection = (doc.state === 'pausing' && target === 'paused') || (doc.state === 'resuming' && target === 'active');
      if (running && sameDirection) return { status: 'in_progress', doc };
      if (running) throw new PowerError(`A ${doc.state === 'pausing' ? 'pause' : 'resume'} is in progress. Let it finish, then ${target === 'paused' ? 'pause' : 'resume'}.`, 409, 'IN_PROGRESS');
      if (lockActive(doc)) throw new PowerError('Another operation is running. Try again in a moment.', 409, 'BUSY');
      const steps = stepPlan(target).map((d) => ({ id: d.id, label: d.label, status: 'pending', note: null, requested: false, startedAt: null, finishedAt: null, error: null }));
      const next = await store.cas(
        doc.version,
        {
          state: target === 'paused' ? 'pausing' : 'resuming',
          target,
          steps,
          reason: reason ?? null,
          requestedBy: actor,
          requestedAt: new Date(now()),
          startedAt: new Date(now()),
          finishedAt: null,
          lastError: null,
        },
        now(),
      );
      if (next) return { status: 'started', doc: next };
    }
    throw new PowerError('The state changed while requesting. Try again.', 409, 'CONFLICT');
  }

  /** Does one bounded slice of the current transition. Safe to call from any number of workers. */
  async function tick({ actor }) {
    const before = await store.get();
    if (before.state !== 'pausing' && before.state !== 'resuming') return { status: 'idle', doc: before };
    const owner = newOwner();
    let doc = await store.acquireLock(owner, lockTtlMs, now());
    if (!doc) return { status: 'busy', doc: before };
    // Re-read inside the lock: someone may have finished the transition between the two reads.
    if (doc.state !== 'pausing' && doc.state !== 'resuming') {
      const released = await store.release(owner, {}, now());
      return { status: 'idle', doc: released ?? doc };
    }

    const plan = stepPlan(doc.target);
    const ctx = { staffId: actor, reason: doc.reason ?? undefined };
    const deadline = now() + budgetMs;
    const steps = doc.steps.map((s) => ({ ...s }));

    const persist = async (patch) => {
      const saved = await store.save(owner, patch, now());
      if (!saved) throw new PowerError('Lost the lock; another worker took over', 409, 'LOCK_LOST');
      doc = saved;
      return saved;
    };

    try {
      for (let i = 0; i < plan.length; i += 1) {
        const step = steps[i];
        if (step.status === 'done' || step.status === 'skipped') continue;
        step.status = 'running';
        step.startedAt = step.startedAt ?? iso(now());
        step.error = null;
        await persist({ steps });
        let r;
        try {
          r = await execStep(plan[i], step, ctx, deadline, async () => {
            step.requested = true;
            await persist({ steps });
          });
        } catch (err) {
          if (err instanceof PowerError && err.code === 'LOCK_LOST') throw err;
          const message = safeMessage(err);
          step.status = 'failed';
          step.error = message;
          step.finishedAt = iso(now());
          const final = await store.release(
            owner,
            {
              steps,
              state: 'error',
              lastError: { at: new Date(now()), step: step.id, message },
              finishedAt: new Date(now()),
              history: pushHistory(doc, { at: iso(now()), target: doc.target, by: actor, outcome: 'error', step: step.id }),
            },
            now(),
          );
          return { status: 'error', event: 'failed', doc: final ?? doc };
        }
        step.note = r.note ?? null;
        if (r.requested !== undefined) step.requested = r.requested;
        if (r.status === 'pending') {
          if (now() - new Date(step.startedAt).getTime() > stepTimeoutMs) {
            step.status = 'failed';
            step.error = 'Timed out waiting for this step';
            step.finishedAt = iso(now());
            const final = await store.release(
              owner,
              {
                steps,
                state: 'error',
                lastError: { at: new Date(now()), step: step.id, message: step.error },
                finishedAt: new Date(now()),
                history: pushHistory(doc, { at: iso(now()), target: doc.target, by: actor, outcome: 'timeout', step: step.id }),
              },
              now(),
            );
            return { status: 'error', event: 'failed', doc: final ?? doc };
          }
          step.status = 'running';
          const final = await store.release(owner, { steps }, now());
          return { status: 'in_progress', doc: final ?? doc };
        }
        step.status = r.status;
        step.finishedAt = iso(now());
        await persist({ steps });
        await store.renewLock(owner, lockTtlMs, now());
      }

      const paused = doc.target === 'paused';
      const final = await store.release(
        owner,
        {
          steps,
          state: paused ? 'paused' : 'active',
          target: null,
          finishedAt: new Date(now()),
          pausedAt: paused ? new Date(now()) : null,
          lastError: null,
          history: pushHistory(doc, { at: iso(now()), target: doc.target, by: actor, outcome: 'ok' }),
        },
        now(),
      );
      return { status: 'completed', event: 'completed', doc: final ?? doc };
    } catch (err) {
      if (err instanceof PowerError && err.code === 'LOCK_LOST') return { status: 'busy', doc: await store.get() };
      throw err;
    }
  }

  /**
   * While paused, Azure restarts a stopped PostgreSQL server after 7 days. If the
   * service is meant to be paused and the database is running again, stop it.
   * Runs on demand and from the cron route; never touches a service that is
   * active or mid-transition.
   */
  async function reconcile({ actor }) {
    const before = await store.get();
    if (before.state !== 'paused') return { status: 'skipped', reason: `Service is ${before.state}, not paused`, doc: before };
    const pg = controllers.postgres;
    const cfg = pg.configured();
    if (!cfg.ok) return { status: 'skipped', reason: cfg.reason, doc: before };
    const owner = newOwner();
    const locked = await store.acquireLock(owner, lockTtlMs, now());
    if (!locked) return { status: 'busy', doc: before };
    if (locked.state !== 'paused') {
      const released = await store.release(owner, {}, now());
      return { status: 'skipped', reason: `Service is ${locked.state}, not paused`, doc: released ?? locked };
    }
    const ctx = { staffId: actor };
    const deadline = now() + budgetMs;
    let result;
    try {
      const first = await pg.getState(ctx);
      if (first.state === RUN.STOPPED) {
        result = { at: new Date(now()), by: actor, result: 'already_stopped', detail: 'PostgreSQL is stopped as expected' };
      } else {
        const r = await drive(pg, RUN.STOPPED, ctx, deadline, false, null);
        result = r.pending
          ? { at: new Date(now()), by: actor, result: 'pending', detail: `PostgreSQL was ${first.detail ?? first.state}; stop requested, still settling` }
          : { at: new Date(now()), by: actor, result: 'stopped_again', detail: `PostgreSQL was ${first.detail ?? first.state} while paused (Azure restarts stopped servers after 7 days); stopped again` };
      }
    } catch (err) {
      result = { at: new Date(now()), by: actor, result: 'error', detail: safeMessage(err) };
    }
    const final = await store.release(owner, { lastReconcile: result }, now());
    return { status: result.result, result, doc: final ?? locked, event: result.result === 'stopped_again' || result.result === 'error' ? result.result : null };
  }

  /** Current state for the UI, and (optionally) live facts from each resource. Never invents a value. */
  async function status({ observe = false, actor = 'system:erp-status' } = {}) {
    const doc = await store.get();
    const out = {
      state: doc.state,
      target: doc.target,
      steps: doc.steps.map(({ id, label, status: st, note, startedAt, finishedAt, error }) => ({ id, label, status: st, note, startedAt, finishedAt, error })),
      reason: doc.reason,
      requestedBy: doc.requestedBy,
      requestedAt: isoDate(doc.requestedAt),
      startedAt: isoDate(doc.startedAt),
      finishedAt: isoDate(doc.finishedAt),
      pausedAt: isoDate(doc.pausedAt),
      lastError: doc.lastError ? { ...doc.lastError, at: isoDate(doc.lastError.at) } : null,
      lastReconcile: doc.lastReconcile ? { ...doc.lastReconcile, at: isoDate(doc.lastReconcile.at) } : null,
      history: (doc.history ?? []).slice(-10),
      busy: lockActive(doc),
      azure: { configured: controllers.postgres.configured().ok && controllers.containerApp.configured().ok, message: controllers.postgres.configured().ok ? null : controllers.postgres.configured().reason },
    };
    if (observe) {
      out.observed = {};
      for (const [key, ctrl] of Object.entries(controllers)) {
        const cfg = ctrl.configured();
        if (!cfg.ok) {
          out.observed[key] = { configured: false, message: cfg.reason };
          continue;
        }
        try {
          out.observed[key] = { configured: true, ...(typeof ctrl.describe === 'function' ? await ctrl.describe() : await ctrl.getState({ staffId: actor })) };
        } catch (err) {
          out.observed[key] = { configured: true, error: safeMessage(err) };
        }
      }
    }
    return out;
  }

  return { request, tick, reconcile, status, lockActive };
}

function pushHistory(doc, entry) {
  return [...(doc.history ?? []), entry].slice(-20);
}
