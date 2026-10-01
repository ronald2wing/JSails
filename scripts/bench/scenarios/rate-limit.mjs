/**
 * Operation scenarios: one stage of the rate limiter on the in-process store,
 * at its worst steady state. The store holds its whole cap of live keys, and
 * every operation comes from an address it does not hold, so each writes a
 * key and evicts one: an eviction path that is not logarithmic, a slower key
 * digest or a second store call shows here and in no request scenario, whose
 * one client touches one key.
 *
 * - `rate-limit-address`: the address stage of a sign-in's rules;
 * - `rate-limit-identity`: the anonymous-write baseline of an unsafe request.
 *
 * `usPerOp` is the limiter's budget for one stage.
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { ORIGIN } from '../app.mjs';

/** The store's cap: enough that work linear in it costs far more than the ceiling. */
const KEYS = 20_000;

/** Microseconds one stage may take. */
const CEILINGS = Object.freeze({ usPerOp: 15 });

const ADDRESS_RULE = Object.freeze({
  name: 'bench.address',
  limit: 100,
  windowMs: 900_000,
  by: Object.freeze(['address']),
});

/** The address of client `index`, a distinct IPv4 for each below 2^24. */
const addressOf = (index) => `10.${(index >> 16) & 255}.${(index >> 8) & 255}.${index & 255}`;

/** Opens a full store, and `run`, which applies `stageOf(stages, anonymousActor)` for one new address. */
async function open(root, declared, stageOf) {
  const security = join(root, 'core', 'dist', 'src', 'security');
  const load = (file) => import(pathToFileURL(join(security, file)).href);
  const { MemoryRateLimitStore } = await load('rate-limit-memory-store.js');
  const stages = await load('rate-limit-stages.js');
  const { anonymousActor } = await load('principal.js');
  const store = new MemoryRateLimitStore({ maxKeys: KEYS });
  const runtime = stages.createRateLimitRuntime({ store });
  const limits = runtime.compile(runtime.rulesFor(['POST'], declared), undefined);
  const apply = stageOf(stages, anonymousActor);
  const request = new Request(`${ORIGIN}/sign-in`, { method: 'POST' });
  let client = 0;
  const run = async () => {
    client += 1;
    const frame = { client: { bucket: addressOf(client) } };
    const denied = await apply(limits, frame, request);
    return denied === undefined;
  };
  while (store.size < KEYS) await run();
  return { run };
}

export const scenarios = [
  {
    name: 'rate-limit-address',
    kind: 'operation',
    ceilings: CEILINGS,
    open: (root) => open(root, [ADDRESS_RULE], (stages) => stages.limitAddress),
  },
  {
    name: 'rate-limit-identity',
    kind: 'operation',
    ceilings: CEILINGS,
    open: (root) =>
      open(
        root,
        undefined,
        (stages, anonymousActor) => (limits, frame, request) =>
          stages.limitIdentity(limits, frame, request, anonymousActor),
      ),
  },
];
