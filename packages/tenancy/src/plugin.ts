/**
 * Opt-in tenancy plugin: tenant resolution with membership and status
 * enforcement, exposed as `TenancyService` under `tenancyToken`.
 *
 * The tenancy tables belong to this package, but it is not enabled by the
 * framework or the starter by default. Adding it to `plugins.use` is the
 * opt-in; the app binds `tenancyModels` on its data source, which the plugin
 * reads through `databaseToken`.
 *
 * The app's resolver only says which tenant a request names (a slug, a
 * hostname or an id, read from the subdomain, path, a header, ...). Whatever
 * it reads is client-controlled, so the service never trusts it alone: the
 * plugin reads the tenant and the user's membership of it, both in one
 * statement, and by default a resolved tenant is handed out only when its
 * `status` is active and the request's user has a `TenantMembership` row in it.
 * Anything else is refused, and `resolve` returns `null` so tenant-scoped code
 * has no tenant id to query with. `resolveAccess` reports why, so a page can
 * answer 403 instead of 404. Results are memoized per `Request` and actor, so
 * every consumer in one request shares a single resolver call and statement.
 * Nothing is kept between requests: a revoked membership or a suspended tenant
 * is refused by the very next one.
 *
 * Tenancy stays auth-agnostic: the user id is the request's actor's
 * (`context.actor.id`, the id every other gate reads), and membership stores
 * an opaque user id with no foreign key into Better Auth.
 *
 * The plugin also makes the granted tenant ambient: a request scope
 * (`configureRequestScope`) resolves each request's tenant when a route claims
 * it and binds the rest of the request inside `runWithTenant(tenant.id, ...)`
 * from `@jsails/database`, so every tenant-scoped model (of either data stack)
 * reads and writes only that tenant's rows. The server resolves the scope for
 * every page, API, server-component transport, and plugin route or mount, after
 * the actor and before the access chain, route middleware, and the handler,
 * which all run inside the binding. The tenant is set only after the status and
 * membership checks pass; a refused or global request has no tenant, so scoped
 * reads return nothing and scoped writes are refused. The binding names the
 * tenant as a cache partition, read from where `tenantSource` says the resolver reads
 * it (`subdomainTenantResolver` declares `host`); only a host or path source
 * lets a response be shared between visitors of one tenant.
 */

import {
  createServiceToken,
  definePlugin,
  type CachePartition,
  type JsailsPlugin,
  type RequestScopeSpec,
  type ServiceToken,
} from 'jsails/extensions';
import { databaseToken, runWithTenant, type JsailsDataSource } from '@jsails/database';
import type { Actor } from 'jsails/security';

import { createDatabaseTenancyStore } from './database-tenancy-store.js';
import type {
  Membership,
  TenantAccessRow,
  TenantReference,
  TenantSummary,
} from './tenancy-records.js';
import { parseTenantStatus, type TenantStatus } from './tenant-status.js';

/** Context passed to the tenant resolver. */
export interface TenantResolveContext {
  readonly actor: Actor;
}

/**
 * Where a resolver reads the tenant it names from.
 *
 * @public
 */
export type TenantSource = CachePartition['from'];

/**
 * Name the tenant a request is for, or `null` when the request is global. The
 * reference is looked up by the plugin; one that matches no tenant is a global
 * request too. A resolver may state where it reads the tenant from (`source`);
 * the plugin's `tenantSource` option wins over it.
 */
export interface TenantResolver {
  (
    request: Request,
    context: TenantResolveContext,
  ): TenantReference | null | Promise<TenantReference | null>;
  readonly source?: TenantSource;
}

/**
 * Look up a tenant and a user's membership of it, `null` when there is no such
 * tenant. A `null` user has no membership.
 *
 * @public
 */
export type TenantAccessLookup = (
  reference: TenantReference,
  userId: string | null,
) => TenantAccessRow | null | Promise<TenantAccessRow | null>;

/** Why a named tenant was refused. */
export type TenantRefusal = 'anonymous' | 'not_member' | 'inactive';

/** The outcome of resolving a request's tenant. */
export type TenantAccess =
  | { readonly status: 'none' }
  | {
      readonly status: 'granted';
      readonly tenant: TenantSummary;
      /** The user's membership; `null` only when membership is not required. */
      readonly membership: Membership | null;
    }
  | { readonly status: 'refused'; readonly reason: TenantRefusal };

/** Options accepted by {@link tenancyPlugin}. */
export interface TenancyPluginOptions {
  /** App-owned tenant resolution (subdomain, actor, header, config, ...). */
  readonly resolveTenant: TenantResolver;
  /**
   * Require the request's user to be a member of the resolved tenant. Defaults
   * to `true`; set `false` only for tenants whose content is public (a
   * tenant's marketing site), where anonymous visitors must resolve too.
   */
  readonly requireMembership?: boolean;
  /** Tenant `status` values that may be resolved. Defaults to `['active']`. */
  readonly activeStatuses?: readonly TenantStatus[];
  /**
   * Tenant and membership lookup. Defaults to one query of the tenancy tables
   * on the app's data source, for which the plugin requires `databaseToken`.
   */
  readonly findAccess?: TenantAccessLookup;
  /**
   * Run each request inside `runWithTenant` for its granted tenant, so
   * tenant-scoped models are held to it on every route kind. Defaults to `true`; set `false` only
   * when the app sets the tenant itself.
   */
  readonly scopeRequests?: boolean;
  /**
   * Where `resolveTenant` reads the tenant from: `host`, `path`, `actor`, or
   * `header`. It keys the response cache partition, and only `host` and
   * `path` can key a response shared between visitors. Defaults to the
   * resolver's own `source`, else `actor` (never shared).
   */
  readonly tenantSource?: TenantSource;
}

const TENANT_SOURCES: ReadonlySet<string> = new Set(['host', 'path', 'actor', 'header']);

/**
 * Runtime tenant service provided under {@link tenancyToken}. Both methods are
 * memoized per `Request` and actor.
 */
export interface TenancyService {
  /** The request's tenant when access is granted; `null` when none is named or it is refused. */
  resolve(request: Request, context: TenantResolveContext): Promise<TenantSummary | null>;
  /** The full outcome, including the membership and the refusal reason. */
  resolveAccess(request: Request, context: TenantResolveContext): Promise<TenantAccess>;
}

/** Opaque token for the tenancy service. */
export const tenancyToken: ServiceToken<TenancyService> =
  createServiceToken<TenancyService>('tenancy');

/** The id of the user `actor` is, or `null` for anyone else. */
function userIdOf(actor: Actor): string | null {
  return actor.kind === 'user' ? actor.id : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Create the tenancy plugin. */
export function tenancyPlugin(options: TenancyPluginOptions): JsailsPlugin {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('tenancyPlugin requires an options object');
  }
  if (typeof options.resolveTenant !== 'function') {
    throw new TypeError('tenancyPlugin requires a resolveTenant function');
  }
  for (const name of ['requireMembership', 'scopeRequests'] as const) {
    if (options[name] !== undefined && typeof options[name] !== 'boolean') {
      throw new TypeError(`${name} must be a boolean`);
    }
  }
  if (
    options.activeStatuses !== undefined &&
    (!Array.isArray(options.activeStatuses) ||
      !options.activeStatuses.every((status) => parseTenantStatus(status) !== null))
  ) {
    throw new TypeError('activeStatuses must be an array of tenant statuses');
  }
  if (options.findAccess !== undefined && typeof options.findAccess !== 'function') {
    throw new TypeError('findAccess must be a function');
  }
  const tenantSource = options.tenantSource ?? options.resolveTenant.source ?? 'actor';
  if (!TENANT_SOURCES.has(tenantSource)) {
    throw new TypeError('tenantSource must be host, path, actor, or header');
  }
  const requireMembership = options.requireMembership ?? true;
  const activeStatuses = new Set<TenantStatus>(options.activeStatuses ?? ['active']);
  const scopeRequests = options.scopeRequests ?? true;

  async function decide(
    findAccess: TenantAccessLookup,
    request: Request,
    context: TenantResolveContext,
  ): Promise<TenantAccess> {
    const reference = await options.resolveTenant(request, context);
    if (reference === null || reference === undefined) {
      return { status: 'none' };
    }
    const userId = userIdOf(context.actor);
    const access = await findAccess(reference, userId);
    if (access === null || access === undefined) {
      return { status: 'none' };
    }
    const { tenant } = access;
    // Anything but a membership is none: an app's own lookup, in plain
    // JavaScript, may answer `undefined` for a row it did not find.
    const membership = isRecord(access.membership) ? access.membership : null;
    if (!activeStatuses.has(tenant.status)) {
      return { status: 'refused', reason: 'inactive' };
    }
    if (requireMembership && userId === null) {
      return { status: 'refused', reason: 'anonymous' };
    }
    if (requireMembership && membership === null) {
      return { status: 'refused', reason: 'not_member' };
    }
    return { status: 'granted', tenant, membership };
  }

  return definePlugin({
    name: 'tenancy',
    ...(options.findAccess === undefined ? { requires: [databaseToken] } : {}),
    setup({ services, configureRequestScope }) {
      const { findAccess } = options;
      const lookup = findAccess ?? databaseAccess(() => services.get(databaseToken).get());
      // One decision per Request object and user: the resolver and the access
      // query run once however many consumers ask. The user is part of the key
      // so a call made with another actor never hands its decision to a later
      // call. The WeakMap lets a finished request's entries be collected with it.
      const memo = new WeakMap<Request, Map<string, Promise<TenantAccess>>>();
      // `async` turns a synchronous resolver throw into a
      // rejection; the entry is stored before the first await, so concurrent
      // callers still share it.
      const resolveAccess = async (
        request: Request,
        context: TenantResolveContext,
      ): Promise<TenantAccess> => {
        const userId = userIdOf(context.actor);
        const key = userId === null ? context.actor.kind : `user:${userId}`;
        let decisions = memo.get(request);
        if (decisions === undefined) {
          decisions = new Map();
          memo.set(request, decisions);
        }
        let pending = decisions.get(key);
        if (pending === undefined) {
          pending = decide(lookup, request, context);
          decisions.set(key, pending);
        }
        return pending;
      };
      services.provide(tenancyToken, {
        resolveAccess,
        resolve: async (request, context) => {
          const access = await resolveAccess(request, context);
          return access.status === 'granted' ? access.tenant : null;
        },
      });
      if (scopeRequests) {
        configureRequestScope(tenantRequestScope(resolveAccess, tenantSource));
      }
    },
  });
}

/**
 * The request scope that makes a granted tenant ambient for the rest of the
 * request and names it as a cache partition. It shares the memoized decision
 * with every other consumer, so a page that also calls `resolve` costs no
 * second lookup. The claim authenticates the actor before any scope.
 */
function tenantRequestScope(
  resolveAccess: (request: Request, context: TenantResolveContext) => Promise<TenantAccess>,
  from: TenantSource,
): RequestScopeSpec {
  return {
    name: 'tenancy',
    cache: 'partition',
    async resolve({ request, actor }) {
      const access = await resolveAccess(request, { actor });
      if (access.status !== 'granted') return undefined;
      const id = access.tenant.id;
      return {
        run: (fn) => runWithTenant(id, fn),
        partition: { name: 'tenant', value: String(id), from },
      };
    },
  };
}

/** The default lookup: the tenancy tables of the app's data source, opened on first use. */
function databaseAccess(dataSource: () => Promise<JsailsDataSource>): TenantAccessLookup {
  const store = createDatabaseTenancyStore({ dataSource });
  return (reference, userId) => store.tenantAccess(reference, userId);
}

/** Options for {@link subdomainTenantResolver}. */
export interface SubdomainTenantResolverOptions {
  /** The apex the tenant label sits under, e.g. `example.com` for `acme.example.com`. */
  readonly rootDomain: string;
}

const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * A {@link TenantResolver} reading the tenant slug from exactly one subdomain
 * label under `rootDomain`. It names a tenant; the plugin's membership check
 * still decides whether the user may use it.
 */
export function subdomainTenantResolver(options: SubdomainTenantResolverOptions): TenantResolver {
  if (typeof options.rootDomain !== 'string' || options.rootDomain.length === 0) {
    throw new TypeError('subdomainTenantResolver requires a rootDomain');
  }
  const suffix = `.${options.rootDomain.toLowerCase().replace(/^\.+/, '')}`;
  const resolve = (request: Request): TenantReference | null => {
    const host = new URL(request.url).hostname.toLowerCase();
    if (!host.endsWith(suffix)) {
      return null;
    }
    const label = host.slice(0, -suffix.length);
    if (!SLUG_PATTERN.test(label)) {
      return null;
    }
    return { slug: label };
  };
  return Object.assign(resolve, { source: 'host' as const });
}
