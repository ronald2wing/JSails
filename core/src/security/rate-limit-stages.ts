/**
 * The rate limiter of an assembled app: its store, core's anonymous-write
 * baseline, and the three stages of the access chain that apply a surface's
 * rules.
 *
 * {@link createRateLimitRuntime} binds the app's store (the one provided
 * under `rateLimitStoreToken`, else a bounded store of this process) and a
 * process-local fallback: a call the provided store cannot answer is counted
 * in the fallback instead and reported at most once a minute, so a store
 * outage neither opens the limits nor blocks every request. A production app
 * limiting in its own process (no store, or a provided in-process one) is
 * reported once per process, when its first surface with a rule is compiled:
 * an app without one counts nothing.
 *
 * `rulesFor` gives a route its rules: the ones it declares plus, for a route
 * answering an unsafe method, the baseline `anonymous-write` rule (one budget
 * per client address across every surface, charged only to a caller with no
 * identity there), unless a rule it declares replaces the baseline there.
 * Rules that share a name share their keys, so two
 * different definitions under one name fail assembly. `compile` sorts a
 * surface's rules into its stages:
 *
 * - {@link limitAddress}, before the claim: rules of address and literal parts;
 * - {@link limitIdentity}, inside the access chain after the credential and the
 *   cross-site check and before the gate: rules with an actor or tenant part, and rules that
 *   apply to anonymous callers only;
 * - {@link limitBody}, after the gate and before the route's code: rules with
 *   a field part, read from a copy of the body with the readers `ctx.body`
 *   uses; a missing or unreadable field keys as the empty value.
 *
 * A stage answers the failure of the rule that denied (`request.rate_limited`
 * with `Retry-After`, `RateLimit-Policy` and `RateLimit` for that rule), or
 * nothing. A rule charged on `failure` is only checked; its keys wait on the
 * request for {@link rateLimitOutcome}, through which the route reports the
 * attempt: `failed()` charges them and names the rules that are now
 * exhausted, `succeeded()` forgets the keys of the rules that reset on
 * success. A `lockout` rule checks a second key beside its count, its lock
 * (`<key>:lock`, one unit per window), which the failure that exhausts the
 * count consumes. Nothing about the denied request reaches a report: diagnostics
 * name a condition, never a key.
 *
 * A key is `rl:<name>:<windowMs>:<digest>`, the digest a SHA-256 of the
 * normalised parts under a fixed domain prefix: fixed length, free of
 * delimiters, and holding no raw address or identifier, though anyone who
 * can read the store could confirm a guessed one.
 *
 * Server-only (`node:crypto`).
 */

import { hash } from 'node:crypto';

import { contextKeyRecord, getContext } from '../context/execution-context.js';
import { failure, type Failure } from '../api/failure-response.js';
import { toFailure } from '../api/error-response.js';
import { readFormData } from '../api/forms.js';
import { readJsonBody } from '../api/json-body.js';
import { rateLimited } from '../errors/kernel.js';
import type { RequestFrame } from '../server/request-frame.js';
import type { BodySpec } from '../server/route-limits.js';
import { isUnsafeMethod } from './origin-check.js';
import type { Actor } from './principal.js';
import { MemoryRateLimitStore } from './rate-limit-memory-store.js';
import {
  recordPendingFailures,
  type PendingFailure,
  type RateLimitCounter,
} from './rate-limit-outcome.js';
import {
  ANONYMOUS_WRITE_RULE,
  RateLimitErrors,
  checkRateLimitRules,
  normaliseFieldValue,
  sameRule,
  stageOf,
  type RateLimitDecision,
  type RateLimitEntry,
  type RateLimitRule,
  type RateLimitStore,
} from './rate-limit.js';

/**
 * The budget of core's anonymous-write baseline.
 *
 * @public
 */
export interface AnonymousWriteLimit {
  readonly limit: number;
  readonly windowMs: number;
}

/** The baseline's default: 600 unsafe requests a minute per client address. */
export const DEFAULT_ANONYMOUS_WRITES: AnonymousWriteLimit = Object.freeze({
  limit: 600,
  windowMs: 60_000,
});

/** A process warning: its `process.emitWarning` code and value-free message. */
export interface RateLimitWarning {
  readonly code: string;
  readonly message: string;
}

const WARNINGS = Object.freeze({
  processLocal: Object.freeze({
    code: 'JSAILS_RATE_LIMIT_PROCESS_LOCAL',
    message:
      'jsails: rate limits are counted in this process only, so each instance of a production app grants the full budget again. Provide a shared store under rateLimitStoreToken (cachePlugin does on Valkey)',
  }),
  unavailable: Object.freeze({
    code: 'JSAILS_RATE_LIMIT_STORE_UNAVAILABLE',
    message:
      'jsails: the rate-limit store could not be reached, so limits were counted in this process instead until it answers again',
  }),
  full: Object.freeze({
    code: 'JSAILS_RATE_LIMIT_STORE_FULL',
    message:
      'jsails: the in-process rate-limit store was full and evicted keys that still held part of their budget; the ones owing least went first',
  }),
} satisfies Record<string, RateLimitWarning>);

/** How often a recurring condition is reported. */
const REPORT_INTERVAL_MS = 60_000;

/** Whether the process-local warning was emitted in this process. */
let processLocalReported = false;

/**
 * Options for {@link createRateLimitRuntime}.
 */
export interface RateLimitRuntimeOptions {
  /** The provided store; absent, limits are counted in this process. */
  readonly store?: RateLimitStore;
  /** The baseline's budget. */
  readonly anonymousWrites?: AnonymousWriteLimit;
  /** Whether the app runs in production (reports a process-local store). */
  readonly production?: boolean;
  /** The clock in epoch milliseconds. */
  readonly now?: () => number;
  /** Receives each warning; defaults to `process.emitWarning`. */
  readonly warn?: (warning: RateLimitWarning) => void;
}

/** A rule with what its stage needs, prepared once per surface. */
interface CompiledRule {
  readonly rule: RateLimitRule;
  readonly failure: boolean;
  readonly anonymousOnly: boolean;
  /** The baseline: charged only to a request with an unsafe method. */
  readonly writesOnly: boolean;
}

/**
 * A surface's rules by stage.
 */
export interface SurfaceLimits {
  readonly runtime: RateLimitRuntime;
  readonly address: readonly CompiledRule[];
  readonly identity: readonly CompiledRule[];
  readonly body: readonly CompiledRule[];
  /** The body the `body` stage reads its fields from. */
  readonly bodySpec: BodySpec | undefined;
}

/**
 * An app's limiter.
 */
export interface RateLimitRuntime extends RateLimitCounter {
  /** The rules of a route: `declared` plus the baseline when a method is unsafe. */
  rulesFor(
    methods: readonly string[],
    declared: readonly RateLimitRule[] | undefined,
  ): readonly RateLimitRule[] | undefined;
  /** A surface's rules sorted by stage, or `undefined` when it has none. */
  compile(
    rules: readonly RateLimitRule[] | undefined,
    bodySpec: BodySpec | undefined,
  ): SurfaceLimits | undefined;
}

const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

/** A reporter that emits `warning` at most once per {@link REPORT_INTERVAL_MS}. */
function throttledWarning(
  warning: RateLimitWarning,
  warn: (warning: RateLimitWarning) => void,
  now: () => number,
): () => void {
  let last = Number.NEGATIVE_INFINITY;
  return () => {
    const at = now();
    if (at - last < REPORT_INTERVAL_MS) return;
    last = at;
    warn(warning);
  };
}

const emitWarning = (warning: RateLimitWarning): void => {
  process.emitWarning(warning.message, { code: warning.code });
};

/** The limiter of one app. */
export function createRateLimitRuntime(options: RateLimitRuntimeOptions = {}): RateLimitRuntime {
  const now = options.now ?? Date.now;
  const warn = options.warn ?? emitWarning;
  const reportFull = throttledWarning(WARNINGS.full, warn, now);
  const reportUnavailable = throttledWarning(WARNINGS.unavailable, warn, now);
  const local = new MemoryRateLimitStore({ onFull: reportFull });
  const provided = options.store;
  const processLocal = provided === undefined || provided instanceof MemoryRateLimitStore;
  const reportProcessLocal = (): void => {
    if (!processLocal || options.production !== true || processLocalReported) return;
    processLocalReported = true;
    warn(WARNINGS.processLocal);
  };
  const anonymous = options.anonymousWrites ?? DEFAULT_ANONYMOUS_WRITES;
  const [baseline] = checkRateLimitRules(
    [
      {
        name: ANONYMOUS_WRITE_RULE,
        limit: anonymous.limit,
        windowMs: anonymous.windowMs,
        by: ['address'],
        applies: 'anonymous',
      },
    ],
    { body: undefined, fields: false, reserved: true },
  ) as [RateLimitRule];
  const byName = new Map<string, RateLimitRule>([[baseline.name, baseline]]);

  /** Run `operation` on the provided store, or on the local one when it fails. */
  const call = async <T>(operation: (store: RateLimitStore) => Promise<T>): Promise<T> => {
    if (provided === undefined) return operation(local);
    try {
      return await operation(provided);
    } catch (error) {
      if (RateLimitErrors.is(error, 'invalid_entry')) throw error;
      reportUnavailable();
      return operation(local);
    }
  };

  const runtime: RateLimitRuntime = {
    rulesFor(methods, declared) {
      for (const rule of declared ?? []) {
        const known = byName.get(rule.name);
        if (known !== undefined && !sameRule(known, rule)) {
          throw new RateLimitErrors.Error('conflicting_rule', { rule: rule.name });
        }
        byName.set(rule.name, rule);
      }
      const carriesBaseline =
        methods.some((method) => !SAFE_METHODS.has(method)) &&
        !(declared ?? []).some((rule) => rule.replacesBaseline === true);
      const rules = [...(declared ?? []), ...(carriesBaseline ? [baseline] : [])];
      return rules.length === 0 ? undefined : Object.freeze(rules);
    },
    compile(rules, bodySpec) {
      if (rules === undefined || rules.length === 0) return undefined;
      reportProcessLocal();
      const compiled = rules.map((rule): CompiledRule => ({
        rule,
        failure: rule.charge === 'failure',
        anonymousOnly: rule.applies === 'anonymous',
        writesOnly: rule.name === ANONYMOUS_WRITE_RULE,
      }));
      return Object.freeze({
        runtime,
        address: compiled.filter((entry) => stageOf(entry.rule) === 'address'),
        identity: compiled.filter((entry) => stageOf(entry.rule) === 'identity'),
        body: compiled.filter((entry) => stageOf(entry.rule) === 'body'),
        bodySpec,
      });
    },
    consume: (entries) => call((store) => store.consume(entries, now())),
    penalize: (entries) => call((store) => store.penalize(entries, now())),
    reset: (keys) => call((store) => store.reset(keys)),
  };
  return Object.freeze(runtime);
}

/** The domain prefix of every key digest. */
const KEY_DOMAIN = 'jsails.rate-limit.v1';

/**
 * The store key of `rule` for the resolved values of its parts, in order.
 * Each value is length-prefixed before it is digested, so no two part lists
 * share a key.
 */
export function rateLimitKey(rule: RateLimitRule, values: readonly string[]): string {
  let input = KEY_DOMAIN;
  for (const value of values) input += `\u0000${String(value.length)}:${value}`;
  return `rl:${rule.name}:${String(rule.windowMs)}:${hash('sha256', input, 'base64url')}`;
}

/** The key of the lock beside a `lockout` rule's count. */
function lockKey(key: string): string {
  return `${key}:lock`;
}

/** The value of each non-field part a stage knows. */
interface PartValues {
  readonly address: string;
  readonly actor?: string;
  readonly tenant?: string;
  readonly fields?: ReadonlyMap<string, string>;
}

/** What an identity- or body-stage charge knows of the caller: its actor key unless anonymous. */
function callerParts(frame: RequestFrame, actor: Actor): PartValues {
  return {
    address: frame.client.bucket,
    ...(actor.kind === 'anonymous' ? {} : { actor: `${actor.kind}:${actor.id}` }),
    tenant: currentTenant(),
  };
}

/** The rules of `compiled` that apply to `actor`: an anonymous-only one to no other. */
function applicableTo(actor: Actor, compiled: readonly CompiledRule[]): readonly CompiledRule[] {
  return actor.kind === 'anonymous' ? compiled : compiled.filter((entry) => !entry.anonymousOnly);
}

/** The ambient tenant id, `-` when none is set. */
function currentTenant(): string {
  const record = contextKeyRecord('jsails.tenant');
  if (record === undefined) return '-';
  const state: unknown = getContext(record.key);
  if (state === null || typeof state !== 'object') return '-';
  const id: unknown = (state as { readonly tenantId?: unknown }).tenantId;
  return typeof id === 'string' || typeof id === 'number' ? String(id) : '-';
}

function valuesOf(rule: RateLimitRule, parts: PartValues): readonly string[] {
  return rule.by.map((part) => {
    if (part === 'address') return parts.address;
    if (part === 'actor') return parts.actor ?? `anon:${parts.address}`;
    if (part === 'tenant') return parts.tenant ?? '-';
    if ('field' in part) return parts.fields?.get(part.field) ?? '';
    return part.literal;
  });
}

/** Charge `compiled` for one request, recording its failure keys; the failure, if denied. */
async function apply(
  limits: SurfaceLimits,
  request: Request,
  compiled: readonly CompiledRule[],
  parts: PartValues,
): Promise<Failure | undefined> {
  const unsafe = isUnsafeMethod(request.method);
  const applicable = compiled.filter((entry) => unsafe || !entry.writesOnly);
  if (applicable.length === 0) return undefined;
  return charge(limits, request, applicable, parts);
}

/** One entry of a charge and the rule it counts for. */
interface ChargedEntry {
  readonly rule: RateLimitRule;
  readonly entry: RateLimitEntry;
}

/** The entries `compiled` adds to a charge: its count and, when it locks, its lock. */
function entriesOf({ rule, failure: onFailure }: CompiledRule, parts: PartValues): ChargedEntry[] {
  const { limit, windowMs } = rule;
  const key = rateLimitKey(rule, valuesOf(rule, parts));
  const count = { key, limit, windowMs, cost: 1, ...(onFailure ? { check: true } : {}) };
  if (rule.lockout !== true) return [{ rule, entry: count }];
  const lock = { key: lockKey(key), limit: 1, windowMs, cost: 1, check: true };
  return [
    { rule, entry: count },
    { rule, entry: lock },
  ];
}

/** Charge every rule of `compiled`; the failure of the one that denied, if any. */
async function charge(
  limits: SurfaceLimits,
  request: Request,
  compiled: readonly CompiledRule[],
  parts: PartValues,
): Promise<Failure | undefined> {
  const perRule = compiled.map((rule) => entriesOf(rule, parts));
  const charged = perRule.flat();
  const decision = await limits.runtime.consume(charged.map(({ entry }) => entry));
  if (!decision.allowed) return limitFailure(charged, decision);
  const failures = compiled.flatMap(({ rule, failure: onFailure }, index): PendingFailure[] => {
    const [count, lock] = perRule[index] as [ChargedEntry, ChargedEntry?];
    if (!onFailure) return [];
    return [{ rule, entry: count.entry, ...(lock === undefined ? {} : { lock: lock.entry }) }];
  });
  if (failures.length > 0) recordPendingFailures(request, limits.runtime, failures);
  return undefined;
}

/** The 429 naming the denied rule that waits longest. */
function limitFailure(charged: readonly ChargedEntry[], decision: RateLimitDecision): Failure {
  let denied = 0;
  decision.entries.forEach((state, index) => {
    const current = decision.entries[denied];
    if (
      !state.allowed &&
      (current === undefined || current.allowed || state.resetAfterMs > current.resetAfterMs)
    ) {
      denied = index;
    }
  });
  const { rule } = charged[denied] as ChargedEntry;
  const retryAfterMs = Math.max(1, decision.retryAfterMs);
  const base = toFailure(rateLimited(retryAfterMs));
  return failure({
    status: base.status,
    code: base.code,
    message: base.message,
    members: base.members,
    headers: {
      ...base.headers,
      'ratelimit-policy': `"${rule.name}";q=${String(rule.limit)};w=${String(Math.ceil(rule.windowMs / 1000))}`,
      ratelimit: `"${rule.name}";r=0;t=${String(Math.ceil(retryAfterMs / 1000))}`,
    },
  });
}

/** Apply the surface's address-stage rules: before the claim. */
export function limitAddress(
  limits: SurfaceLimits,
  frame: RequestFrame,
  request: Request,
): Promise<Failure | undefined> {
  return apply(limits, request, limits.address, { address: frame.client.bucket });
}

/**
 * Apply the surface's identity-stage rules for the request's actor; an
 * anonymous-only rule charges only an anonymous caller.
 */
export function limitIdentity(
  limits: SurfaceLimits,
  frame: RequestFrame,
  request: Request,
  actor: Actor,
): Promise<Failure | undefined> {
  return apply(limits, request, applicableTo(actor, limits.identity), callerParts(frame, actor));
}

/**
 * Apply the surface's body-stage rules, reading their fields from a copy of
 * the request body, so the route reads its own untouched.
 */
export async function limitBody(
  limits: SurfaceLimits,
  frame: RequestFrame,
  request: Request,
  actor: Actor,
): Promise<Failure | undefined> {
  if (limits.body.length === 0) return undefined;
  const names = new Set(
    limits.body.flatMap(({ rule }) =>
      rule.by.flatMap((part) => (typeof part === 'object' && 'field' in part ? [part.field] : [])),
    ),
  );
  return apply(limits, request, applicableTo(actor, limits.body), {
    ...callerParts(frame, actor),
    fields: await readFields(request, limits.bodySpec, names),
  });
}

/** The named string fields of `request`'s body, parsed from a copy; absent ones left out. */
async function readFields(
  request: Request,
  spec: BodySpec | undefined,
  names: ReadonlySet<string>,
): Promise<ReadonlyMap<string, string>> {
  const fields = new Map<string, string>();
  if (request.body === null || spec === undefined) return fields;
  try {
    if (spec.kind === 'json') {
      const parsed = await readJsonBody(request.clone());
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const name of names) {
          const value: unknown = (parsed as Record<string, unknown>)[name];
          if (typeof value === 'string') fields.set(name, normaliseFieldValue(value));
        }
      }
    } else if (spec.kind === 'form') {
      const form = await readFormData(request.clone());
      for (const name of names) {
        const value = form.get(name);
        if (typeof value === 'string') fields.set(name, normaliseFieldValue(value));
      }
    }
  } catch {
    // An unreadable body names no field: the rule still charges its empty
    // value, and the route answers the body itself.
  }
  return fields;
}
