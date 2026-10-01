/**
 * The rate limiter's contract: the store every limit is counted in, the rule
 * a surface declares, how a rule's key is derived, and the cell rate
 * algorithm both stores share.
 *
 * A {@link RateLimitStore} holds one value per key, its theoretical arrival
 * time (GCRA): a rule of `limit` requests per `windowMs` spends
 * `windowMs / limit` milliseconds of the window per unit of cost, and admits
 * a request while the time it would owe stays within one window, so a client
 * idle for a window may send `limit` requests at once and then one per
 * interval. `consume` evaluates every entry first and writes only when all
 * are admitted, so several rules are checked then charged as one: nothing is
 * charged when any is exhausted. An entry marked `check` is admitted only if
 * its cost would fit and is never written, which lets one call charge an
 * address and check an identifier atomically. `penalize` charges without the
 * admission test, capped at one window of debt; `reset` forgets keys.
 *
 * A {@link RateLimitRule} is what a surface declares: a name, a budget, and
 * the parts its key is made of (`address`, `actor`, `tenant`, a body
 * `field`, a `literal`). Where the access chain applies it follows from the
 * parts ({@link stageOf}): a rule of address and literal parts runs before
 * the request is authenticated, one with `actor` or `tenant` (or that
 * applies to anonymous callers only) after the cross-site check and before
 * the gate, one with a `field` after the gate, once the body is parsed. A
 * rule charged on `failure` is only checked by the chain; the route reports
 * the outcome (`rateLimitOutcome`). Such a rule may also lock: the budget
 * alone refills one unit per interval, so an exhausted `lockout` rule holds
 * its key refused for one whole window from the failure that exhausted it.
 * Rules that share a name share their keys, so one budget covers every
 * surface that declares it.
 *
 * Store keys are derived where the rules are applied
 * (`rate-limit-stages.ts`). This module is plain data and checks, safe for
 * any graph that declares routes.
 */

import { defineErrors, type ErrorRegistry } from '../errors/registry.js';
import { createServiceToken, type ServiceTokenFamily } from '../extensions/services.js';
import type { BodySpec } from '../server/route-limits.js';

/**
 * One key a {@link RateLimitStore} call evaluates: `limit` units per
 * `windowMs`, of which the request costs `cost`. With `check` the entry is
 * admitted only if the cost would fit, and is never written.
 *
 * @public
 */
export interface RateLimitEntry {
  readonly key: string;
  readonly limit: number;
  readonly windowMs: number;
  readonly cost: number;
  readonly check?: boolean;
}

/**
 * What a store reports for one entry after a call: whether it admitted the
 * cost, the units left in the window, and the milliseconds until the key is
 * back to its full budget.
 *
 * @public
 */
export interface RateLimitEntryState {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly resetAfterMs: number;
}

/**
 * The outcome of {@link RateLimitStore.consume}: admitted only when every
 * entry is, then `retryAfterMs` is `0`; otherwise the milliseconds until the
 * denied entries would all fit. `entries` matches the call's entries by index.
 *
 * @public
 */
export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly retryAfterMs: number;
  readonly entries: readonly RateLimitEntryState[];
}

/**
 * Where limits are counted. Every operation on several keys is atomic.
 *
 * @public
 */
export interface RateLimitStore {
  /** Admit and charge every entry, or charge none. Denied and `check` entries are not written. */
  consume(entries: readonly RateLimitEntry[], nowMs: number): Promise<RateLimitDecision>;
  /** Charge every entry without the admission test, at most one window of debt each. */
  penalize(entries: readonly RateLimitEntry[], nowMs: number): Promise<void>;
  /** Forget `keys`. */
  reset(keys: readonly string[]): Promise<void>;
}

/**
 * The service an app's rate-limit store is provided under. Unprovided, the
 * app counts in a bounded store of its own process.
 *
 * @public
 */
export const rateLimitStoreToken: ServiceTokenFamily<RateLimitStore> =
  createServiceToken<RateLimitStore>('jsails.rate-limit-store');

/**
 * A part of a rule's key: the client's address bucket, the authenticated
 * principal (an anonymous caller is its address bucket), the ambient tenant,
 * a field of the request body, or a fixed string.
 *
 * @public
 */
export type RateLimitKeyPart =
  'address' | 'actor' | 'tenant' | { readonly field: string } | { readonly literal: string };

/**
 * A key part known before the body is read.
 *
 * @public
 */
export type RateLimitPreBodyPart = Exclude<RateLimitKeyPart, { readonly field: string }>;

/**
 * A limit a surface declares.
 *
 * - `charge`: `attempt` (default) charges every request the rule admits;
 *   `failure` only checks it, and the route charges it by reporting a failed
 *   attempt (`rateLimitOutcome(context).failed()`).
 * - `resetOnSuccess`: a `failure` rule whose keys a successful attempt
 *   forgets (`succeeded()`).
 * - `lockout`: a `failure` rule that refuses its key for one whole window from
 *   the failure that exhausts it, instead of admitting an attempt again after
 *   one refill interval. Not with `resetOnSuccess`: no attempt succeeds while
 *   the lock holds.
 * - `applies`: `everyone` (default), or `anonymous` for a rule that charges
 *   only a caller with no identity on the surface.
 * - `replacesBaseline`: the rule stands in for core's `anonymous-write`
 *   baseline on the surface, which then does not carry it. For a receiver
 *   that authenticates each request itself (a signed webhook) and serves a few
 *   busy addresses; its parts are `address` and literals only, so it still
 *   bounds each client. Charged on `failure`, it bounds only the attempts the
 *   route reports as failed.
 *
 * @public
 */
export interface RateLimitRule<P extends RateLimitKeyPart = RateLimitKeyPart> {
  /** Lowercase letters, digits, `.`, `_` and `-`, at most 64; rules sharing a name share keys. */
  readonly name: string;
  /** Units admitted per window; a positive integer. */
  readonly limit: number;
  /** The window in milliseconds; a positive integer of at most 2147483647. */
  readonly windowMs: number;
  /** The key's parts, in order; at least one. */
  readonly by: readonly P[];
  readonly charge?: 'attempt' | 'failure';
  readonly resetOnSuccess?: boolean;
  readonly lockout?: boolean;
  readonly applies?: 'everyone' | 'anonymous';
  readonly replacesBaseline?: boolean;
}

/**
 * The rules a route with body `B` may declare: a `field` part needs a JSON or
 * form body, which the chain reads before the rule applies.
 *
 * @public
 */
export type RateLimitRules<B> = B extends { readonly kind: 'json' | 'form' }
  ? readonly RateLimitRule[]
  : readonly RateLimitRule<RateLimitPreBodyPart>[];

/**
 * Where the access chain applies a rule: before authentication (`address`),
 * between the cross-site check and the gate (`identity`), or once the body
 * is parsed (`body`).
 *
 * @public
 */
export type RateLimitStage = 'address' | 'identity' | 'body';

/** The largest declared body a rule with a `field` part may read: the chain holds a copy of it. */
export const MAX_FIELD_BODY_BYTES: number = 1024 * 1024;

/** The largest `windowMs`: the longest delay a Node timer honours. */
const MAX_WINDOW_MS = 2_147_483_647;

/** The largest `limit`. */
const MAX_LIMIT = 1_000_000_000;

const RULE_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const FIELD_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const MAX_LITERAL_LENGTH = 128;

/** The name core's anonymous-write baseline is declared under; no surface may declare it. */
export const ANONYMOUS_WRITE_RULE = 'anonymous-write';

/** The problems {@link checkRateLimitRules} reports. */
export type RateLimitRuleProblem =
  | 'invalid_rules'
  | 'invalid_name'
  | 'reserved_name'
  | 'duplicate_name'
  | 'invalid_limit'
  | 'invalid_window'
  | 'invalid_parts'
  | 'invalid_charge'
  | 'invalid_baseline'
  | 'field_without_body'
  | 'field_not_allowed';

const RATE_LIMIT_ERRORS = {
  invalid_rule: {
    kind: 'internal',
    message: 'a rate-limit rule is rejected: {problem}',
    context: {
      problem: [
        'invalid_rules',
        'invalid_name',
        'reserved_name',
        'duplicate_name',
        'invalid_limit',
        'invalid_window',
        'invalid_parts',
        'invalid_charge',
        'invalid_baseline',
        'field_without_body',
        'field_not_allowed',
      ],
    },
    suggestion:
      'a rule is { name, limit, windowMs, by } with a lowercase name, a positive integer limit and window, and parts address, actor, tenant, { field } or { literal }; a field part needs a json or form body of at most 1 MiB; resetOnSuccess and lockout each need charge failure and exclude each other; replacesBaseline needs address and literal parts only',
  },
  conflicting_rule: {
    kind: 'internal',
    message: 'rate-limit rule {rule} is declared twice with different settings',
    context: { rule: 'identifier' },
    suggestion: 'rules that share a name share a budget; give each definition its own name',
  },
  invalid_entry: {
    kind: 'internal',
    message: 'a rate-limit store was asked about a malformed entry',
  },
} as const;

/**
 * The rate limiter's codes, `rate_limit.*`: a malformed rule, two rules under
 * one name with different settings, and a malformed store entry.
 *
 * @public
 */
export const RateLimitErrors: ErrorRegistry<'rate_limit', typeof RATE_LIMIT_ERRORS> = defineErrors(
  'rate_limit',
  RATE_LIMIT_ERRORS,
);

function isFieldPart(part: RateLimitKeyPart): part is { readonly field: string } {
  return typeof part === 'object' && 'field' in part;
}

/** Whether `part` is known from the connection alone: the client's address, or a fixed string. */
function isAddressStagePart(part: RateLimitKeyPart): boolean {
  return part === 'address' || (typeof part === 'object' && 'literal' in part);
}

/**
 * The stage the access chain applies `rule` in, from its parts: a `field`
 * needs the body, an `actor` or `tenant` part (or an anonymous-only rule)
 * the identity, anything else only the address.
 */
export function stageOf(rule: RateLimitRule): RateLimitStage {
  if (rule.by.some(isFieldPart)) return 'body';
  if (
    rule.applies === 'anonymous' ||
    rule.by.some((part) => part === 'actor' || part === 'tenant')
  ) {
    return 'identity';
  }
  return 'address';
}

/** Whether `value` is a well-formed key part. */
function isKeyPart(value: unknown): value is RateLimitKeyPart {
  if (value === 'address' || value === 'actor' || value === 'tenant') return true;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 1) return false;
  if (keys[0] === 'field') {
    const field: unknown = (value as { readonly field: unknown }).field;
    return typeof field === 'string' && FIELD_NAME.test(field);
  }
  if (keys[0] === 'literal') {
    const literal: unknown = (value as { readonly literal: unknown }).literal;
    return (
      typeof literal === 'string' && literal.length > 0 && literal.length <= MAX_LITERAL_LENGTH
    );
  }
  return false;
}

function isPositiveInteger(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= max;
}

const RULE_KEYS: ReadonlySet<string> = new Set([
  'name',
  'limit',
  'windowMs',
  'by',
  'charge',
  'resetOnSuccess',
  'lockout',
  'applies',
  'replacesBaseline',
]);

/** Where a rule list is declared, which decides what its rules may read. */
export interface RateLimitDeclaration {
  /** The route's declared body; a `field` part needs a json or form one. */
  readonly body: BodySpec | undefined;
  /** Whether a `field` part may be declared at all (a mount reads no body for the chain). */
  readonly fields: boolean;
  /** Whether the reserved baseline name may be used (core's own declaration only). */
  readonly reserved?: boolean;
}

/**
 * `value` as a frozen rule list, each rule frozen with its parts.
 *
 * @throws `rate_limit.invalid_rule` naming the first problem, value-free.
 */
export function checkRateLimitRules(
  value: unknown,
  declaration: RateLimitDeclaration,
): readonly RateLimitRule[] {
  const fail = (problem: RateLimitRuleProblem): Error =>
    new RateLimitErrors.Error('invalid_rule', { problem });
  if (!Array.isArray(value)) throw fail('invalid_rules');
  const names = new Set<string>();
  const rules = value.map((candidate: unknown): RateLimitRule => {
    if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
      throw fail('invalid_rules');
    }
    if (Object.keys(candidate).some((key) => !RULE_KEYS.has(key))) throw fail('invalid_rules');
    const rule = candidate as Record<string, unknown>;
    const name = rule['name'];
    if (typeof name !== 'string' || !RULE_NAME.test(name)) throw fail('invalid_name');
    if (name === ANONYMOUS_WRITE_RULE && declaration.reserved !== true) {
      throw fail('reserved_name');
    }
    if (names.has(name)) throw fail('duplicate_name');
    names.add(name);
    const limit = rule['limit'];
    if (!isPositiveInteger(limit, MAX_LIMIT)) throw fail('invalid_limit');
    const windowMs = rule['windowMs'];
    if (!isPositiveInteger(windowMs, MAX_WINDOW_MS)) throw fail('invalid_window');
    const by: unknown = rule['by'];
    if (!Array.isArray(by) || by.length === 0) throw fail('invalid_parts');
    const declared: readonly unknown[] = by;
    if (!declared.every(isKeyPart)) throw fail('invalid_parts');
    const charge = rule['charge'] ?? 'attempt';
    if (charge !== 'attempt' && charge !== 'failure') throw fail('invalid_charge');
    const resetOnSuccess = rule['resetOnSuccess'] ?? false;
    if (typeof resetOnSuccess !== 'boolean' || (resetOnSuccess && charge !== 'failure')) {
      throw fail('invalid_charge');
    }
    const lockout = rule['lockout'] ?? false;
    if (typeof lockout !== 'boolean' || (lockout && (charge !== 'failure' || resetOnSuccess))) {
      throw fail('invalid_charge');
    }
    const applies = rule['applies'] ?? 'everyone';
    if (applies !== 'everyone' && applies !== 'anonymous') throw fail('invalid_charge');
    const parts = declared.map((part) =>
      typeof part === 'string' ? part : Object.freeze({ ...part }),
    );
    const replacesBaseline = rule['replacesBaseline'] ?? false;
    if (
      typeof replacesBaseline !== 'boolean' ||
      (replacesBaseline &&
        !(parts.includes('address') && parts.every((part) => isAddressStagePart(part))))
    ) {
      throw fail('invalid_baseline');
    }
    if (parts.some(isFieldPart)) {
      if (!declaration.fields) throw fail('field_not_allowed');
      const body = declaration.body;
      if (
        body === undefined ||
        (body.kind !== 'json' && body.kind !== 'form') ||
        body.maxBytes > MAX_FIELD_BODY_BYTES
      ) {
        throw fail('field_without_body');
      }
    }
    return Object.freeze({
      name,
      limit,
      windowMs,
      by: Object.freeze(parts),
      ...(charge === 'failure' ? { charge } : {}),
      ...(resetOnSuccess ? { resetOnSuccess } : {}),
      ...(lockout ? { lockout } : {}),
      ...(applies === 'anonymous' ? { applies } : {}),
      ...(replacesBaseline ? { replacesBaseline } : {}),
    });
  });
  return Object.freeze(rules);
}

/** Whether two rules under one name count alike. */
export function sameRule(a: RateLimitRule, b: RateLimitRule): boolean {
  return (
    a.name === b.name &&
    a.limit === b.limit &&
    a.windowMs === b.windowMs &&
    (a.charge ?? 'attempt') === (b.charge ?? 'attempt') &&
    (a.resetOnSuccess ?? false) === (b.resetOnSuccess ?? false) &&
    (a.lockout ?? false) === (b.lockout ?? false) &&
    (a.applies ?? 'everyone') === (b.applies ?? 'everyone') &&
    JSON.stringify(a.by) === JSON.stringify(b.by)
  );
}

/** `value` as a field part keys it: NFKC, trimmed, lowercased. */
export function normaliseFieldValue(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase();
}

/** Whether `entries` is a well-formed entry list. */
export function assertEntries(entries: readonly RateLimitEntry[]): void {
  if (!Array.isArray(entries)) throw new RateLimitErrors.Error('invalid_entry');
  for (const entry of entries as readonly unknown[]) {
    const candidate = entry as Partial<RateLimitEntry> | null;
    if (
      candidate === null ||
      typeof candidate !== 'object' ||
      typeof candidate.key !== 'string' ||
      candidate.key.length === 0 ||
      !isPositiveInteger(candidate.limit, MAX_LIMIT) ||
      !isPositiveInteger(candidate.windowMs, MAX_WINDOW_MS) ||
      !isPositiveInteger(candidate.cost, MAX_LIMIT) ||
      (candidate.check !== undefined && typeof candidate.check !== 'boolean')
    ) {
      throw new RateLimitErrors.Error('invalid_entry');
    }
  }
}

/** One entry's GCRA step from its stored arrival time. */
export interface CellStep {
  /** Whether the entry admits its cost. */
  readonly allowed: boolean;
  /** The arrival time to store when the call is admitted. */
  readonly tat: number;
  readonly state: RateLimitEntryState;
  /** When denied, the milliseconds until the cost would fit. */
  readonly retryAfterMs: number;
}

/**
 * The GCRA step of `entry` at `now` from its stored arrival time (`undefined`
 * when the key holds none): admitted while the time it would owe stays within
 * one window.
 */
export function cellStep(stored: number | undefined, entry: RateLimitEntry, now: number): CellStep {
  const interval = entry.windowMs / entry.limit;
  const from = stored === undefined || stored < now ? now : stored;
  const tat = from + interval * entry.cost;
  const owed = tat - now;
  if (owed <= entry.windowMs) {
    return {
      allowed: true,
      tat,
      retryAfterMs: 0,
      state: {
        allowed: true,
        remaining: Math.floor((entry.windowMs - owed) / interval + 1e-9),
        resetAfterMs: Math.ceil(owed),
      },
    };
  }
  return {
    allowed: false,
    tat: from,
    retryAfterMs: Math.ceil(owed - entry.windowMs),
    state: {
      allowed: false,
      remaining: Math.max(0, Math.floor((entry.windowMs - (from - now)) / interval + 1e-9)),
      resetAfterMs: Math.ceil(from - now),
    },
  };
}

/** The arrival time a penalty leaves: charged without the test, at most one window ahead. */
export function penaltyTat(stored: number | undefined, entry: RateLimitEntry, now: number): number {
  const interval = entry.windowMs / entry.limit;
  const from = stored === undefined || stored < now ? now : stored;
  return Math.min(from + interval * entry.cost, now + entry.windowMs);
}
