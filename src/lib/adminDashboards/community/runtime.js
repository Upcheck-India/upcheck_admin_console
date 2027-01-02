// Wires the Community admin handler to the real console: the ERP session and
// RBAC in ../access.js, elevation in ../sudo.js, MongoDB for the power state.
// Everything testable lives in sibling modules; this file is only assembly.

import { audit, authenticate, getDb, json, levelFor } from '../access.js';
import { getSudo } from '../sudo.js';
import { createCommunityClient } from './client.js';
import { createCommunityHandler } from './handler.js';
import { ApiStateController } from './power/controller.js';
import { AzureController, azureConfig } from './power/azure.js';
import { createPowerMachine } from './power/machine.js';
import { createMongoStore } from './power/store.js';

let cached = null;

export async function getCommunityRuntime() {
  if (cached) return cached;
  const client = createCommunityClient();
  const db = await getDb();
  const controllers = {
    api: new ApiStateController(client),
    containerApp: new AzureController({ resource: 'containerApp' }),
    postgres: new AzureController({ resource: 'postgres' }),
  };
  const budget = Number(process.env.COMMUNITY_POWER_TICK_BUDGET_MS);
  const power = createPowerMachine({
    store: createMongoStore(db),
    controllers,
    health: () => client.ready(),
    budgetMs: Number.isFinite(budget) && budget >= 1000 ? Math.min(budget, 50_000) : 8_000,
    secrets: [...client.secrets, azureConfig().clientSecret],
  });
  const azureInfo = () => {
    const a = azureConfig();
    return { configured: a.configured, message: a.message, missing: [...a.missing, ...a.invalid] };
  };
  const handler = createCommunityHandler({
    authenticate,
    levelFor,
    getSudo,
    audit,
    json,
    client,
    getPower: () => power,
    azureInfo,
    confirmSecret: client.secrets[0],
  });
  cached = { client, power, handler, db, audit };
  return cached;
}
