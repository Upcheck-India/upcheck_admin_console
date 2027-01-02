// Azure Resource Manager adapter: stop/start the Community Container App and
// its PostgreSQL Flexible Server. Nothing here is hard-coded: every identifier
// and the service principal come from the environment, and the adapter reports
// "Azure controls not configured" unless ALL of them are set.
//
// Official references (checked 2027-01):
//  - Container Apps "Stop", POST .../Microsoft.App/containerApps/{name}/stop, api-version 2025-01-01:
//    https://learn.microsoft.com/rest/api/resource-manager/containerapps/container-apps/stop?view=rest-resource-manager-containerapps-2025-01-01
//    ("Start" is the same shape with /start.) GET returns properties.runningStatus:
//    Running | Stopped | Progressing (transitioning).
//    https://learn.microsoft.com/rest/api/resource-manager/containerapps/container-apps/get?view=rest-resource-manager-containerapps-2025-01-01
//  - Container App revisions (replica count, properties.replicas / active):
//    https://learn.microsoft.com/rest/api/resource-manager/containerapps/container-apps-revisions/list-revisions?view=rest-resource-manager-containerapps-2025-01-01
//  - PostgreSQL Flexible Server "Stop", POST .../Microsoft.DBforPostgreSQL/flexibleServers/{name}/stop,
//    api-version 2025-08-01, 202 Accepted with Azure-AsyncOperation/Location headers ("Start" likewise):
//    https://learn.microsoft.com/rest/api/postgresql/servers/stop?view=rest-postgresql-2025-08-01
//    GET returns properties.state: Ready | Stopped | Starting | Stopping | Updating | Restarting | Disabled | ...
//    https://learn.microsoft.com/rest/api/postgresql/servers/get?view=rest-postgresql-2025-08-01
//  - Service principal token (client credentials, v2.0 endpoint, scope https://management.azure.com/.default):
//    https://learn.microsoft.com/entra/identity-platform/v2-oauth2-client-creds-grant-flow
//  - A stopped PostgreSQL Flexible Server is started again automatically by Azure after 7 days:
//    https://learn.microsoft.com/azure/postgresql/flexible-server/how-to-stop-start-server-portal
//
// The service principal needs only these two roles, scoped to the resource group or to the two
// resources: a custom role with Microsoft.App/containerApps/{read,start/action,stop/action},
// Microsoft.App/containerApps/revisions/read and Microsoft.DBforPostgreSQL/flexibleServers/{read,start/action,stop/action}.

import { CommunityPowerController, RUN } from './controller.js';

export const ARM_BASE = 'https://management.azure.com';
export const CONTAINER_APP_API_VERSION = '2025-01-01';
export const POSTGRES_API_VERSION = '2025-08-01';

export const AZURE_ENV_VARS = [
  'AZURE_TENANT_ID',
  'AZURE_CLIENT_ID',
  'AZURE_CLIENT_SECRET',
  'AZURE_SUBSCRIPTION_ID',
  'AZURE_COMMUNITY_RG',
  'COMMUNITY_CONTAINER_APP_NAME',
  'COMMUNITY_POSTGRES_SERVER_NAME',
];

const GUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const RG_NAME = /^[-\w._()]{1,90}$/;
const RESOURCE_NAME = /^[A-Za-z0-9][-A-Za-z0-9_.]{0,62}$/;

export class AzureError extends Error {
  constructor(message, status = 502, code = 'AZURE_ERROR') {
    super(message);
    this.name = 'AzureError';
    this.status = status;
    this.code = code;
  }
}

/** Reads and validates the Azure settings. `configured` is true only when every variable is present and well formed. */
export function azureConfig(env = process.env) {
  const val = (k) => String(env[k] ?? '').trim();
  const missing = AZURE_ENV_VARS.filter((k) => !val(k));
  const invalid = [];
  if (val('AZURE_TENANT_ID') && !GUID.test(val('AZURE_TENANT_ID'))) invalid.push('AZURE_TENANT_ID');
  if (val('AZURE_CLIENT_ID') && !GUID.test(val('AZURE_CLIENT_ID'))) invalid.push('AZURE_CLIENT_ID');
  if (val('AZURE_SUBSCRIPTION_ID') && !GUID.test(val('AZURE_SUBSCRIPTION_ID'))) invalid.push('AZURE_SUBSCRIPTION_ID');
  if (val('AZURE_COMMUNITY_RG') && !RG_NAME.test(val('AZURE_COMMUNITY_RG'))) invalid.push('AZURE_COMMUNITY_RG');
  if (val('COMMUNITY_CONTAINER_APP_NAME') && !RESOURCE_NAME.test(val('COMMUNITY_CONTAINER_APP_NAME'))) invalid.push('COMMUNITY_CONTAINER_APP_NAME');
  if (val('COMMUNITY_POSTGRES_SERVER_NAME') && !RESOURCE_NAME.test(val('COMMUNITY_POSTGRES_SERVER_NAME'))) invalid.push('COMMUNITY_POSTGRES_SERVER_NAME');
  const configured = missing.length === 0 && invalid.length === 0;
  return {
    configured,
    missing,
    invalid,
    message: configured ? null : 'Azure controls not configured',
    tenantId: val('AZURE_TENANT_ID'),
    clientId: val('AZURE_CLIENT_ID'),
    clientSecret: val('AZURE_CLIENT_SECRET'),
    subscriptionId: val('AZURE_SUBSCRIPTION_ID'),
    resourceGroup: val('AZURE_COMMUNITY_RG'),
    containerAppName: val('COMMUNITY_CONTAINER_APP_NAME'),
    postgresServerName: val('COMMUNITY_POSTGRES_SERVER_NAME'),
  };
}

/** Client-credentials token for ARM, cached until a minute before expiry. */
export function createArmTokenProvider({ cfg, fetchImpl = globalThis.fetch, now = Date.now }) {
  let cached = null;
  return async function getToken() {
    if (cached && cached.expiresAt - 60_000 > now()) return cached.token;
    const res = await fetchImpl(`https://login.microsoftonline.com/${encodeURIComponent(cfg.tenantId)}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        scope: `${ARM_BASE}/.default`,
      }).toString(),
      cache: 'no-store',
    });
    const parsed = await res.json().catch(() => null);
    if (!res.ok || !parsed?.access_token) {
      // Error codes like invalid_client are safe; the description can echo ids, so it is dropped.
      throw new AzureError('Azure sign-in failed', 502, typeof parsed?.error === 'string' ? parsed.error.slice(0, 60) : 'AZURE_AUTH');
    }
    cached = { token: parsed.access_token, expiresAt: now() + Number(parsed.expires_in ?? 3000) * 1000 };
    return cached.token;
  };
}

const RESOURCES = {
  containerApp: {
    label: 'Container App',
    provider: 'Microsoft.App/containerApps',
    apiVersion: CONTAINER_APP_API_VERSION,
    nameKey: 'containerAppName',
    map(body) {
      const s = body?.properties?.runningStatus;
      if (s === 'Running') return { state: RUN.RUNNING, detail: s };
      if (s === 'Stopped') return { state: RUN.STOPPED, detail: s };
      if (s === 'Progressing') return { state: RUN.TRANSITIONING, detail: s };
      return { state: RUN.UNKNOWN, detail: s ?? 'unknown' };
    },
  },
  postgres: {
    label: 'PostgreSQL server',
    provider: 'Microsoft.DBforPostgreSQL/flexibleServers',
    apiVersion: POSTGRES_API_VERSION,
    nameKey: 'postgresServerName',
    map(body) {
      const s = body?.properties?.state;
      if (s === 'Ready') return { state: RUN.RUNNING, detail: s };
      if (s === 'Stopped') return { state: RUN.STOPPED, detail: s };
      if (['Starting', 'Stopping', 'Updating', 'Restarting'].includes(s)) return { state: RUN.TRANSITIONING, detail: s };
      return { state: RUN.UNKNOWN, detail: s ?? 'unknown' };
    },
  },
};

/** ARM adapter for one resource ('containerApp' | 'postgres'). */
export class AzureController extends CommunityPowerController {
  constructor({ resource, env = process.env, fetchImpl = globalThis.fetch, tokenProvider, now = Date.now }) {
    super();
    if (!RESOURCES[resource]) throw new Error(`Unknown Azure resource ${resource}`);
    this.resource = resource;
    this.def = RESOURCES[resource];
    this.cfg = azureConfig(env);
    this.fetchImpl = fetchImpl;
    this.getToken = tokenProvider ?? createArmTokenProvider({ cfg: this.cfg, fetchImpl, now });
  }
  get id() {
    return this.resource;
  }
  get label() {
    return this.def.label;
  }
  configured() {
    if (this.cfg.configured) return { ok: true };
    const bad = [...this.cfg.missing, ...this.cfg.invalid];
    return { ok: false, reason: `Azure controls not configured (${bad.join(', ')})` };
  }

  resourceUrl(suffix = '') {
    const c = this.cfg;
    return (
      `${ARM_BASE}/subscriptions/${encodeURIComponent(c.subscriptionId)}` +
      `/resourceGroups/${encodeURIComponent(c.resourceGroup)}` +
      `/providers/${this.def.provider}/${encodeURIComponent(c[this.def.nameKey])}${suffix}` +
      `?api-version=${this.def.apiVersion}`
    );
  }

  async arm(method, url) {
    if (!this.configured().ok) throw new AzureError('Azure controls not configured', 503, 'NOT_CONFIGURED');
    const token = await this.getToken();
    const res = await this.fetchImpl(url, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      cache: 'no-store',
      redirect: 'error',
    });
    const text = await res.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      const code = typeof parsed?.error?.code === 'string' ? parsed.error.code.slice(0, 80) : `HTTP_${res.status}`;
      // The ARM message can contain resource ids; keep only the short code in what we surface.
      throw new AzureError(`Azure ${this.def.label} request failed (${code})`, res.status === 404 ? 404 : 502, code);
    }
    return parsed;
  }

  async getState() {
    const body = await this.arm('GET', this.resourceUrl());
    return this.def.map(body);
  }
  async stop() {
    await this.arm('POST', this.resourceUrl('/stop'));
  }
  async start() {
    await this.arm('POST', this.resourceUrl('/start'));
  }

  /** Read-only facts for the UI. Container App: revision and replica count. PostgreSQL: server state and version. */
  async describe() {
    const body = await this.arm('GET', this.resourceUrl());
    const base = { ...this.def.map(body) };
    if (this.resource === 'containerApp') {
      const revs = await this.arm('GET', this.resourceUrl('/revisions')).catch(() => null);
      const active = (revs?.value ?? []).filter((r) => r?.properties?.active);
      return {
        ...base,
        latestRevision: body?.properties?.latestRevisionName ?? null,
        latestReadyRevision: body?.properties?.latestReadyRevisionName ?? null,
        replicas: revs ? active.reduce((n, r) => n + Number(r.properties.replicas ?? 0), 0) : null,
      };
    }
    return { ...base, version: body?.properties?.version ?? null, sku: body?.sku?.name ?? null };
  }
}
