// One interface for everything the pause/resume sequence can switch on or off.
// Adapters: ApiStateController (the Community API's own service-state flag) and
// AzureController (Container App / PostgreSQL via Azure Resource Manager, see
// ./azure.js). The state machine in ./machine.js only talks to this interface.

/** Normalised run state every adapter reports. */
export const RUN = Object.freeze({
  RUNNING: 'running',
  STOPPED: 'stopped',
  TRANSITIONING: 'transitioning',
  UNKNOWN: 'unknown',
});

/**
 * @typedef {{ staffId: string, reason?: string }} PowerContext
 * @typedef {{ state: 'running'|'stopped'|'transitioning'|'unknown', detail?: string }} ObservedState
 *
 * @interface CommunityPowerController
 *   id            stable key used in step records ('api', 'containerApp', 'postgres')
 *   label         human name for the UI
 *   configured()  -> { ok: boolean, reason?: string }
 *   getState(ctx) -> Promise<ObservedState>            read-only, never changes anything
 *   stop(ctx)     -> Promise<void>                      asks for the stopped state; must be safe to repeat
 *   start(ctx)    -> Promise<void>                      asks for the running state; must be safe to repeat
 */
export class CommunityPowerController {
  get id() {
    throw new Error('not implemented');
  }
  get label() {
    throw new Error('not implemented');
  }
  configured() {
    return { ok: true };
  }
  async getState() {
    throw new Error('not implemented');
  }
  async stop() {
    throw new Error('not implemented');
  }
  async start() {
    throw new Error('not implemented');
  }
}

/** Adapter (a): the Community API state. paused = "stopped", active = "running". */
export class ApiStateController extends CommunityPowerController {
  constructor(client) {
    super();
    this.client = client;
  }
  get id() {
    return 'api';
  }
  get label() {
    return 'Community API';
  }
  configured() {
    return this.client.configured ? { ok: true } : { ok: false, reason: `Community is not configured (${this.client.missing.join(', ')})` };
  }
  async getState(ctx) {
    const s = await this.client.call({ method: 'GET', path: '/v1/admin/service-state', staffId: ctx.staffId });
    if (s?.state === 'paused') return { state: RUN.STOPPED, detail: s.reason ?? undefined };
    if (s?.state === 'active') return { state: RUN.RUNNING };
    return { state: RUN.UNKNOWN };
  }
  async stop(ctx) {
    const body = { state: 'paused', reason: (ctx.reason || 'Paused from the ERP console').slice(0, 300) };
    await this.client.call({ method: 'PUT', path: '/v1/admin/service-state', body, staffId: ctx.staffId });
  }
  async start(ctx) {
    await this.client.call({ method: 'PUT', path: '/v1/admin/service-state', body: { state: 'active' }, staffId: ctx.staffId });
  }
}
