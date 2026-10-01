/**
 * The generated deny matrix for the server-component lane boundary, over any
 * gate component: one cell for every step (every lane in `LANES`, and the
 * upload ticket, which runs on the update lane) and every reason in
 * `REJECTIONS`, each driving a real request through the runtime's route for
 * that step and asserting the value-free answer. The cross-site cell of a step
 * other than a download goes through an app that mounts the runtime, because
 * the access chain in front of the transport route, not the lane, refuses it.
 * The table is typed `Record<Step, Record<Rejection, …>>`, so a new lane or
 * rejection reason fails to compile until it has its cells, and a runtime check
 * holds the table's keys to the exported lists.
 *
 * The gate is built by a {@link GateFactory}, so the same matrix runs over a
 * component written in TSX (`component-lanes.test.ts`) and one compiled from
 * a `.jsails` live component (`@jsails/dev`'s `test/sfc/live-lanes.test.ts`).
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { RequestContext } from '../../src/contracts/http.js';
import type { ServerComponentDefinition } from '../../src/server-components/component.js';
import { runExtensions } from '../../src/extensions/index.js';
import { createApp } from '../../src/server/app.js';
import { createDownloadReferenceSigner } from '../../src/server-components/downloads.js';
import { serverComponentsToken } from '../../src/server-components/extension.js';
import {
  COMPONENT_DOWNLOAD_ENDPOINT,
  COMPONENT_UPDATE_ENDPOINT,
  COMPONENT_UPLOAD_ENDPOINT,
  COMPONENT_UPLOAD_TICKET_ENDPOINT,
  COMPONENT_UPLOAD_TICKET_HEADER,
} from '../../src/server-components/protocol.js';
import { componentRegistryFromMap } from '../../src/server-components/registry.js';
import {
  ComponentAuthorizeErrors,
  LANES,
  REJECTIONS,
  createServerComponentsRuntime,
  type ComponentRoute,
  type Lane,
  type LaneLimits,
  type Rejection,
  type ServerComponentsRuntime,
} from '../../src/server-components/runtime/index.js';
import { HmacComponentSigner } from '../../src/server-components/snapshot.js';
import { uploadOwnerOf } from '../../src/server-components/runtime/upload-policy.js';
import {
  createUploadReferenceSigner,
  createUploadTicketSigner,
} from '../../src/server-components/upload-tokens.js';
import type { UploadOwner, UploadStore } from '../../src/server-components/uploads.js';
import { updateBody } from './lane-calls.js';
import { anonymousActor, type Actor } from '../../src/security/principal.js';
import { createRootTrace } from '../../src/context/trace-context.js';
import { createMemoryUploadStore } from './memory-upload-store.js';

/** The signing key of every fixture; a refusal must never echo it. */
export const KEY = '0123456789abcdef0123456789abcdef';
const ORIGIN = 'http://localhost';
const SNAPSHOT_ID = 'instance-1';
const PAGE = Object.freeze({ path: '/gate', params: Object.freeze({ id: 'mine' }) });
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
const MEBIBYTE = 1024 * 1024;

/** One request a client makes: a lane's, or the upload ticket's on the update lane. */
export type Step = Lane | 'upload-ticket';

/** Every step, in a fixed order. */
const STEPS: readonly Step[] = [...LANES, 'upload-ticket'];

/** The lane a step's request runs on. */
function laneOf(step: Step): Lane {
  return step === 'upload-ticket' ? 'update' : step;
}

// ---------------------------------------------------------------------------
// Fixture: one gate whose authorize policy each cell sets
// ---------------------------------------------------------------------------

/** The authorize policy a cell gives the gate. */
export type Policy = 'scoped' | 'deny' | 'truthy' | 'throw' | 'hang';

/** What the gate delegates to: the cell's policy, and a count of its action's runs. */
export interface GateHooks {
  /** The gate's authorize: decided by the fixture's current {@link Policy}. */
  authorize(context: RequestContext): Promise<boolean>;
  /** Called when the gate's `ping` action runs. */
  ran(): void;
}

/**
 * Builds the gate a fixture's runtime serves: a component named `gate` with
 * state `{ count: number }` with `count` writable, an anonymous `image/png`
 * upload policy, and a `ping` action, whose authorize and action delegate to `hooks`.
 */
export type GateFactory = (hooks: GateHooks) => ServerComponentDefinition<any>;

/** One runtime serving the gate, with the policy its cell sets. */
export interface LaneFixture {
  runtime: ServerComponentsRuntime;
  readonly signer: HmacComponentSigner;
  readonly store: UploadStore;
  policy: Policy;
  authorizeCalls: number;
  actionRuns: number;
  release(): void;
}

/** A fresh runtime serving the gate `gateFor` builds, under the `scoped` policy. */
export function makeLaneFixture(
  gateFor: GateFactory,
  options: {
    readonly lane?: Lane;
    readonly limits?: Partial<LaneLimits>;
  } = {},
): LaneFixture {
  let open: () => void = () => undefined;
  let gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const signer = new HmacComponentSigner({ key: KEY });
  const memory = createMemoryUploadStore();
  memory.put('file-1', uploadOwnerOf(signer, null, undefined), new Uint8Array([1, 2, 3]));
  const fixture: LaneFixture = {
    runtime: undefined as unknown as ServerComponentsRuntime,
    signer,
    store: memory.store,
    policy: 'scoped',
    authorizeCalls: 0,
    actionRuns: 0,
    release() {
      open();
      gate = Promise.resolve();
    },
  };
  const gated = gateFor({
    // A params-scoped policy: the credential's page decides, on every lane,
    // including a download minted minutes earlier.
    async authorize(context) {
      fixture.authorizeCalls += 1;
      switch (fixture.policy) {
        case 'deny':
          return false;
        case 'truthy':
          // A truthy non-boolean is not an allow.
          return 'yes' as unknown as boolean;
        case 'throw':
          throw new Error('policy store unreachable');
        case 'hang':
          await gate;
          return true;
        case 'scoped':
          return context.params.id === 'mine';
      }
    },
    ran() {
      fixture.actionRuns += 1;
    },
  });
  fixture.runtime = createServerComponentsRuntime({
    components: componentRegistryFromMap({ gate: gated }),
    signer: fixture.signer,
    store: memory.store,
    uploads: {
      signer: createUploadReferenceSigner({ key: KEY }),
      tickets: createUploadTicketSigner({ key: KEY }),
      anonymousQuota: { maxBytes: MEBIBYTE, maxFiles: 100, maxBytesTotal: MEBIBYTE },
    },
    downloads: { signer: createDownloadReferenceSigner({ key: KEY }) },
    ...(options.lane === undefined || options.limits === undefined
      ? {}
      : { limits: { [options.lane]: options.limits } }),
  });
  return fixture;
}

// ---------------------------------------------------------------------------
// Requests: one valid request per lane, with the perturbations a cell applies
// ---------------------------------------------------------------------------

/** How a cell's request departs from a valid one. */
export interface Perturbation {
  /** Claims the credential is signed with (the defaults are a valid credential). */
  readonly component?: string;
  readonly subject?: string | null;
  readonly origin?: string;
  readonly params?: Readonly<Record<string, string>>;
  /** Corrupt the signed token. */
  readonly tamper?: boolean;
  /** Request headers: the `Origin` and `Sec-Fetch-Site`. */
  readonly requestOrigin?: string;
  readonly fetchSite?: string;
  /** Send a request the lane cannot read. */
  readonly malformed?: boolean;
}

let uploads = 0;

/** A reservation in the fixture's store and the ticket it was made for. */
async function ticketFor(
  fixture: LaneFixture,
  claims: {
    readonly component: string;
    readonly subject: string | null;
    readonly origin: string;
    readonly page: { readonly path: string; readonly params: Readonly<Record<string, string>> };
  },
): Promise<string> {
  const owner: UploadOwner = uploadOwnerOf(fixture.signer, null, undefined);
  uploads += 1;
  const uploadId = `upload-${uploads}`;
  await fixture.store.reserve({
    id: uploadId,
    owner,
    bytes: PNG.length,
    quota: { maxBytes: MEBIBYTE, maxFiles: 100 },
    lifetimeMs: 60_000,
  });
  return createUploadTicketSigner({ key: KEY }).sign({
    ...claims,
    uploadId,
    owner,
    field: 'count',
    maxBytes: PNG.length,
    contentType: 'image/png',
  });
}

async function credentialFor(fixture: LaneFixture, step: Step, p: Perturbation): Promise<string> {
  const claims = {
    component: p.component ?? 'gate',
    subject: p.subject === undefined ? null : p.subject,
    origin: p.origin ?? ORIGIN,
    page: { path: PAGE.path, params: p.params ?? PAGE.params },
  };
  const token =
    step === 'download'
      ? createDownloadReferenceSigner({ key: KEY }).sign({
          ...claims,
          downloadId: 'file-1',
          owner: uploadOwnerOf(fixture.signer, null, undefined),
          filename: 'report.bin',
          contentType: 'application/octet-stream',
        })
      : step === 'upload'
        ? await ticketFor(fixture, claims)
        : fixture.signer.sign({ ...claims, v: 1, id: SNAPSHOT_ID, state: { count: 0 } });
  if (p.tamper !== true) {
    return token;
  }
  const index = Math.floor(token.length / 4);
  return `${token.slice(0, index)}${token[index] === 'A' ? 'B' : 'A'}${token.slice(index + 1)}`;
}

function snapshotHeaders(p: Perturbation): Record<string, string> {
  return {
    origin: p.requestOrigin ?? ORIGIN,
  };
}

async function requestFor(fixture: LaneFixture, step: Step, p: Perturbation): Promise<Request> {
  const token = await credentialFor(fixture, step, p);
  switch (step) {
    case 'update':
    case 'refresh':
      return new Request(`${ORIGIN}${COMPONENT_UPDATE_ENDPOINT}`, {
        method: 'POST',
        headers: { ...snapshotHeaders(p), 'content-type': 'application/json' },
        body:
          p.malformed === true
            ? '[1, 2, 3]'
            : JSON.stringify(
                updateBody({
                  snapshot: token,
                  action: { name: step === 'refresh' ? '$refresh' : 'ping' },
                }),
              ),
      });
    case 'upload-ticket':
      return new Request(`${ORIGIN}${COMPONENT_UPLOAD_TICKET_ENDPOINT}`, {
        method: 'POST',
        headers: { ...snapshotHeaders(p), 'content-type': 'application/json' },
        body: JSON.stringify({
          snapshot: token,
          field: 'count',
          size: p.malformed === true ? -1 : PNG.length,
          contentType: 'image/png',
        }),
      });
    case 'upload':
      return new Request(`${ORIGIN}${COMPONENT_UPLOAD_ENDPOINT}`, {
        method: 'PUT',
        headers: {
          ...snapshotHeaders(p),
          'content-type': 'image/png',
          ...(p.malformed === true ? {} : { [COMPONENT_UPLOAD_TICKET_HEADER]: token }),
        },
        body: PNG,
      });
    case 'download': {
      const url = new URL(COMPONENT_DOWNLOAD_ENDPOINT, ORIGIN);
      if (p.malformed !== true) {
        url.searchParams.set('ref', token);
      }
      return new Request(url, {
        headers: p.fetchSite === undefined ? {} : { 'sec-fetch-site': p.fetchSite },
      });
    }
  }
}

/** A route's answer to one cell's request. */
export interface Answer {
  readonly status: number;
  readonly code: string | undefined;
  readonly raw: string;
  readonly reported: readonly unknown[];
}

/** The fixture's route for a step. */
function routeOf(fixture: LaneFixture, step: Step): ComponentRoute {
  const { routes } = fixture.runtime;
  switch (step) {
    case 'refresh':
      return routes.update;
    case 'upload-ticket':
      return routes.uploadTicket;
    default:
      return routes[step];
  }
}

/** Drive one request of `step`, perturbed by `p`, through the fixture's route for it. */
export async function sendLane(
  fixture: LaneFixture,
  step: Step,
  p: Perturbation,
  actor: Actor = anonymousActor,
): Promise<Answer> {
  const request = await requestFor(fixture, step, p);
  const context: RequestContext = {
    request,
    url: new URL(request.url),
    params: {},
    actor,
    trace: createRootTrace(),
  };
  const reported: unknown[] = [];
  const response = await routeOf(fixture, step)(request, context, (error) => {
    reported.push(error);
  });
  const raw = await response.text();
  const code = response.headers.get('content-type')?.startsWith('application/json')
    ? (JSON.parse(raw) as { error?: { code?: string } }).error?.code
    : undefined;
  return { status: response.status, code, raw, reported };
}

/**
 * Drive one request of `step` through an app that mounts the fixture's
 * runtime, so the access chain in front of the transport route runs first.
 * The answer's code is the lane's wire code or the problem document's.
 */
export async function sendMounted(
  fixture: LaneFixture,
  step: Step,
  p: Perturbation,
): Promise<Answer> {
  const runtime = await runExtensions(
    [
      {
        name: 'lane-matrix',
        setup: ({ services }) => services.provide(serverComponentsToken, fixture.runtime),
      },
    ],
    { rootDir: import.meta.dirname },
  );
  const reported: unknown[] = [];
  const app = await createApp({
    manifest: { entries: [], byRoute: new Map() },
    services: runtime.services,
    onError: (error) => {
      reported.push(error);
    },
  });
  const response = await app.fetch(await requestFor(fixture, step, p));
  const raw = await response.text();
  const body = JSON.parse(raw) as { code?: string; error?: { code?: string } };
  return { status: response.status, code: body.error?.code ?? body.code, raw, reported };
}

/** Wait until the fixture's authorize has run `count` times. */
export async function authorizeEntered(fixture: LaneFixture, count = 1): Promise<void> {
  while (fixture.authorizeCalls < count) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

// ---------------------------------------------------------------------------
// The matrix
// ---------------------------------------------------------------------------

interface Expected {
  readonly status: number;
  readonly code: string;
}

/** How one cell provokes its rejection, returning the answer to check. */
type Cell = (step: Step) => Promise<Answer>;

const FORBIDDEN: Expected = { status: 403, code: 'forbidden' };

/** The answer to a bad credential: named by its kind, but a download reads as one `forbidden`. */
function badCredential(step: Step): Expected {
  if (step === 'download') return FORBIDDEN;
  return { status: 403, code: step === 'upload' ? 'invalid_ticket' : 'invalid_snapshot' };
}

/**
 * Declare the deny matrix over the gate `gateFor` builds, as the suite
 * `title`: a cell for every step and every rejection reason, and each step's
 * valid request as the control.
 */
export function describeLaneMatrix(title: string, gateFor: GateFactory): void {
  const CELLS: {
    readonly [R in Rejection]: { readonly provoke: Cell; expect(step: Step): Expected };
  } = {
    closed: {
      async provoke(step) {
        const fixture = makeLaneFixture(gateFor);
        fixture.runtime.close();
        return sendLane(fixture, step, {});
      },
      expect: () => ({ status: 503, code: 'unavailable' }),
    },
    malformed: {
      async provoke(step) {
        return sendLane(makeLaneFixture(gateFor), step, { malformed: true });
      },
      expect: () => ({ status: 400, code: 'invalid_request' }),
    },
    credential: {
      async provoke(step) {
        return sendLane(makeLaneFixture(gateFor), step, { tamper: true });
      },
      expect: badCredential,
    },
    origin: {
      async provoke(step) {
        // A credential minted for another origin (another tenant host, say).
        return sendLane(makeLaneFixture(gateFor), step, { origin: 'https://evil.example' });
      },
      expect: (step) =>
        step === 'download' ? FORBIDDEN : { status: 403, code: 'origin_mismatch' },
    },
    unknown_component: {
      async provoke(step) {
        return sendLane(makeLaneFixture(gateFor), step, { component: 'ghost' });
      },
      expect: () => ({ status: 404, code: 'unknown_component' }),
    },
    subject: {
      async provoke(step) {
        const fixture = makeLaneFixture(gateFor);
        // A credential bound to a session, presented without one.
        return sendLane(fixture, step, { subject: fixture.signer.subjectFor('session-other') });
      },
      expect: badCredential,
    },
    cross_site: {
      async provoke(step) {
        // A download navigation's own check; any other step's request accepts the
        // session cookie, so the access chain in front of the mounted route
        // refuses it before the lane runs.
        const fixture = makeLaneFixture(gateFor);
        if (step === 'download') return sendLane(fixture, step, { fetchSite: 'cross-site' });
        const answer = await sendMounted(fixture, step, { requestOrigin: 'https://evil.example' });
        assert.equal(fixture.authorizeCalls, 0, 'the lane never ran for a cross-site request');
        return answer;
      },
      expect: (step) =>
        step === 'download' ? FORBIDDEN : { status: 403, code: 'access.cross_site' },
    },
    busy: {
      async provoke(step) {
        // The per-principal cap: both requests are the same anonymous client,
        // while the lane's runtime-wide cap keeps its default headroom.
        const fixture = makeLaneFixture(gateFor, {
          lane: laneOf(step),
          limits: { maxConcurrentPerPrincipal: 1 },
        });
        fixture.policy = 'hang';
        const holder = sendLane(fixture, step, {});
        await authorizeEntered(fixture);
        const refused = await sendLane(fixture, step, {});
        fixture.release();
        assert.equal((await holder).status < 400, true, 'the slot holder completes');
        return refused;
      },
      expect: () => ({ status: 503, code: 'unavailable' }),
    },
    forbidden: {
      async provoke(step) {
        const truthy = makeLaneFixture(gateFor);
        truthy.policy = 'truthy';
        const answer = await sendLane(truthy, step, {});
        assert.equal(answer.code, 'forbidden', 'a truthy non-boolean authorize denies');
        // The policy is decided from the credential's page params: a
        // credential minted for another record's page is refused.
        return sendLane(makeLaneFixture(gateFor), step, { params: { id: 'theirs' } });
      },
      expect: () => FORBIDDEN,
    },
    authorize_fault: {
      async provoke(step) {
        const fixture = makeLaneFixture(gateFor);
        fixture.policy = 'throw';
        const answer = await sendLane(fixture, step, {});
        assert.ok(
          answer.reported.some((error) => ComponentAuthorizeErrors.is(error, 'component_failed')),
          'the throwing authorize is reported',
        );
        return answer;
      },
      expect: () => ({ status: 503, code: 'unavailable' }),
    },
    deadline: {
      async provoke(step) {
        const fixture = makeLaneFixture(gateFor, {
          lane: laneOf(step),
          limits: { totalMs: 50 },
        });
        fixture.policy = 'hang';
        try {
          return await sendLane(fixture, step, {});
        } finally {
          fixture.release();
        }
      },
      expect: () => ({ status: 503, code: 'timeout' }),
    },
  };

  const MATRIX: { readonly [S in Step]: { readonly [R in Rejection]: (typeof CELLS)[R] } } =
    Object.fromEntries(STEPS.map((step) => [step, CELLS])) as {
      readonly [S in Step]: { readonly [R in Rejection]: (typeof CELLS)[R] };
    };

  describe(title, () => {
    it('has a cell for every step and every rejection reason', () => {
      assert.deepEqual(Object.keys(MATRIX), [...STEPS]);
      for (const step of STEPS) {
        assert.deepEqual(Object.keys(MATRIX[step]), [...REJECTIONS], `cells for ${step}`);
      }
    });

    for (const step of STEPS) {
      it(`${step}: a valid request passes the boundary (control)`, async () => {
        const answer = await sendLane(makeLaneFixture(gateFor), step, {});
        assert.equal(
          answer.status,
          step === 'upload' || step === 'upload-ticket' ? 201 : 200,
          answer.raw,
        );
      });

      for (const reason of REJECTIONS) {
        const cell = MATRIX[step][reason];
        const expected = cell.expect(step);
        it(`${step} × ${reason} -> ${expected.status} ${expected.code}`, async () => {
          const answer = await cell.provoke(step);
          assert.equal(answer.status, expected.status, answer.raw);
          assert.equal(answer.code, expected.code);
          assert.ok(!answer.raw.includes(KEY), 'a refusal never echoes the key');
          assert.ok(!answer.raw.includes('policy store'), 'a refusal never echoes the fault');
        });
      }
    }
  });
}
