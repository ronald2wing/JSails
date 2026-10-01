/**
 * The database tenancy store: the store port on the app's data layer.
 *
 * - Every statement goes through the data source it is given, so a call
 *   outside `transaction` joins the ambient transaction, and `transaction`
 *   inside one is a savepoint of it whose `afterCommit` callbacks wait for
 *   the outermost commit. An outermost transaction runs at read committed on
 *   every database (PostgreSQL's default, not MariaDB's): a lock taken first
 *   and a read after it see what the last holder committed.
 * - Statements of one transaction run one at a time, in call order, in the
 *   transaction's own async scope whatever scope the caller is in.
 * - Every insert of a child row locks its tenant row first, as the memory
 *   store does. A foreign key's own share lock would be enough for the
 *   parent, but two transactions that hold it and then need the row for the
 *   owner check deadlock.
 * - At commit, the tenants whose row or memberships the transaction wrote
 *   are locked in id order and checked to have exactly one owner.
 * - Verifying a hostname first locks every claim of it in id order, so
 *   concurrent verifiers of one hostname queue instead of deadlocking.
 * - A unique index decides every race: the violation of the statement that
 *   can cause it becomes the port's code. A deadlock, a lock timeout and a
 *   busy database, at a statement or at commit, become
 *   `transaction_conflict`.
 *
 * A failed statement poisons the transaction (the poisoned-frame rule), and
 * an error the body throws is rethrown as it is. Arguments go through
 * `store-columns.ts`, the checks every store shares.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import {
  dataHandle,
  isDatabaseError,
  Q,
  type ApplicationRecord,
  type DataHandle,
  type JsailsDataSource,
  type Tx,
} from '@jsails/database';
import { ColumnValueError } from '@jsails/database/model';

import { MAX_EMAIL_LENGTH } from './email-address.js';
import {
  auditColumns,
  domainClaimPatchColumns,
  invitationColumns,
  membershipColumns,
  newDomainClaimColumns,
  newOperatorGrantColumns,
  newTenantColumns,
  tenantPatchColumns,
} from './store-columns.js';
import {
  canMatch,
  requireAuditAction,
  requireBatchLimit,
  requireDate,
  requireHostname,
  requireLookup,
  requireRole,
  requireRowId,
  requireTenantId,
  requireTenantReference,
  requireTokenHash,
  requireUserId,
  storeInputError,
} from './store-input.js';
import { TenancyError, type TenancyErrorCode } from './tenancy-error.js';
import {
  Tenant,
  TenantAudit,
  TenantDomain,
  TenantInvitation,
  TenantMembership,
  tenancyModels,
  TenantOperatorGrant,
} from './tenancy-models.js';
import { cutPage, pageWindow, type Page, type PageRequest } from './tenancy-page.js';
import {
  TENANCY_COLUMN_LIMITS as LIMITS,
  type AuditActor,
  type DomainClaim,
  type DomainClaimPatch,
  type Invitation,
  type Membership,
  type MembershipOfUser,
  type NewAuditRecord,
  type NewDomainClaim,
  type NewInvitation,
  type NewOperatorGrant,
  type NewTenant,
  type OperatorGrant,
  type PutInvitationResult,
  type TenantAccessRow,
  type TenantAuditAction,
  type TenantAuditRecord,
  type TenantPatch,
  type TenantReference,
  type TenantSummary,
} from './tenancy-records.js';
import type { TenancyReads, TenancyStore, TenancyTx } from './tenancy-store.js';
import type { TenantId } from './tenant-id.js';
import { OWNER_ROLE } from './tenant-roles.js';

/** Options of {@link createDatabaseTenancyStore}. */
export interface DatabaseTenancyStoreOptions {
  /** The data source that binds `tenancyModels`, or a function that resolves it on each call. */
  readonly dataSource: JsailsDataSource | (() => JsailsDataSource | Promise<JsailsDataSource>);
  /**
   * Receives the error of an `afterCommit` callback that throws. By default
   * it is rethrown on a microtask, like an uncaught listener error.
   */
  readonly onAfterCommitError?: (error: unknown) => void;
}

/** A model's columns: what a record and a plain row of it have in common. */
type Row<T> = Readonly<Omit<T, keyof ApplicationRecord>>;

const toDate = (ms: number): Date => new Date(ms);
const toOptionalDate = (ms: number | null): Date | null => (ms === null ? null : new Date(ms));
const copyDate = (date: Date): Date => new Date(date.getTime());
const copyOptionalDate = (date: Date | null): Date | null =>
  date === null ? null : copyDate(date);
const toBytes = (hex: string): Uint8Array => Buffer.from(hex, 'hex');

function tenantRecord(row: Row<Tenant>): TenantSummary {
  return Object.freeze({
    id: row.id,
    slug: row.slug,
    name: row.name,
    status: row.status,
    plan: row.plan,
    ownerUserId: row.ownerUserId,
    createdAt: copyDate(row.createdAt),
    updatedAt: copyDate(row.updatedAt),
    suspendedAt: copyOptionalDate(row.suspendedAt),
    suspensionReason: row.suspensionReason,
    deletionDueAt: copyOptionalDate(row.deletionDueAt),
    version: row.lockVersion,
  });
}

function membershipRecord(row: Row<TenantMembership>): Membership {
  return Object.freeze({
    tenantId: row.tenantId,
    userId: row.userId,
    role: row.role,
    invitedBy: row.invitedBy,
    createdAt: copyDate(row.createdAt),
  });
}

function invitationRecord(row: Row<TenantInvitation>): Invitation {
  return Object.freeze({
    id: row.id,
    tenantId: row.tenantId,
    email: row.email,
    role: row.role,
    invitedBy: row.invitedBy,
    expiresAt: copyDate(row.expiresAt),
    createdAt: copyDate(row.createdAt),
  });
}

function claimRecord(row: Row<TenantDomain>): DomainClaim {
  return Object.freeze({
    tenantId: row.tenantId,
    hostname: row.hostname,
    token: row.token,
    verifiedHostname: row.verifiedHostname,
    primary: row.primary,
    verifiedAt: copyOptionalDate(row.verifiedAt),
    expiresAt: copyOptionalDate(row.expiresAt),
    failures: row.failures,
    failingSince: copyOptionalDate(row.failingSince),
    lastCheckedAt: copyOptionalDate(row.lastCheckedAt),
    createdAt: copyDate(row.createdAt),
  });
}

function auditActor(row: Row<TenantAudit>): AuditActor {
  return Object.freeze(
    row.actorKind === 'system'
      ? { kind: 'system' }
      : { kind: row.actorKind, id: requireUserId(row.actorId) },
  );
}

function auditRecord(row: Row<TenantAudit>): TenantAuditRecord {
  return Object.freeze({
    id: row.id,
    tenantId: row.tenantId,
    at: copyDate(row.at),
    actor: auditActor(row),
    action: requireAuditAction(row.action),
    target: row.target,
    reason: row.reason,
    traceId: row.traceId,
  });
}

function grantRecord(row: Row<TenantOperatorGrant>): OperatorGrant {
  return Object.freeze({
    id: row.id,
    tenantId: row.tenantId,
    operatorId: row.operatorId,
    reason: row.reason,
    write: row.write,
    openedAt: copyDate(row.openedAt),
    expiresAt: copyDate(row.expiresAt),
    closedAt: copyOptionalDate(row.closedAt),
  });
}

/** Whether `error`, or what it is caused by, is a failure the database resolves by retrying. */
function isConflict(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
    if (isDatabaseError(current)) return current.transient;
    current = current.cause;
  }
  return false;
}

/** `error` as the port reports it. */
function portError(error: unknown): unknown {
  if (error instanceof TenancyError) return error;
  if (error instanceof ColumnValueError) {
    return new TenancyError('invalid_store_input', { cause: error });
  }
  if (isConflict(error)) return new TenancyError('transaction_conflict', { cause: error });
  return error;
}

/** Run a write whose unique violation means `unique`; a missing parent row is `not_found`. */
async function writing<T>(unique: TenancyErrorCode, body: () => Promise<T>): Promise<T> {
  try {
    return await body();
  } catch (error) {
    if (isDatabaseError(error, 'unique_violation'))
      throw new TenancyError(unique, { cause: error });
    if (isDatabaseError(error, 'foreign_key_violation')) {
      throw new TenancyError('not_found', { cause: error });
    }
    throw error;
  }
}

type Run = <T>(body: (data: DataHandle) => Promise<T>) => Promise<T>;

class DatabaseReads implements TenancyReads {
  protected readonly run: Run;

  constructor(run: Run) {
    this.run = run;
  }

  tenantById(id: TenantId): Promise<TenantSummary | null> {
    return this.run(async (data) => {
      const row = await data
        .read(Tenant)
        .where({ id: requireTenantId(id) })
        .getOne();
      return row === null ? null : tenantRecord(row);
    });
  }

  tenantBySlug(slug: string): Promise<TenantSummary | null> {
    return this.run(async (data) => {
      const wanted = requireLookup(slug);
      if (!canMatch(wanted, LIMITS.slug)) return null;
      const row = await data.read(Tenant).where({ slug: wanted }).getOne();
      return row === null ? null : tenantRecord(row);
    });
  }

  tenantByVerifiedHostname(hostname: string): Promise<TenantSummary | null> {
    return this.run(async (data) => {
      const wanted = requireLookup(hostname);
      if (!canMatch(wanted, LIMITS.hostname)) return null;
      const row = await data
        .read(Tenant)
        .whereHas<TenantDomain>('domains', { verifiedHostname: wanted })
        .getOne();
      return row === null ? null : tenantRecord(row);
    });
  }

  tenantAccess(reference: TenantReference, userId: string | null): Promise<TenantAccessRow | null> {
    return this.run(async (data) => {
      const wanted = requireTenantReference(reference);
      const user = userId === null ? null : requireLookup(userId);
      let tenants = data.read(Tenant);
      if ('id' in wanted) {
        tenants = tenants.where({ id: wanted.id });
      } else if ('slug' in wanted) {
        if (!canMatch(wanted.slug, LIMITS.slug)) return null;
        tenants = tenants.where({ slug: wanted.slug });
      } else {
        if (!canMatch(wanted.hostname, LIMITS.hostname)) return null;
        tenants = tenants.whereHas<TenantDomain>('domains', {
          verifiedHostname: wanted.hostname,
        });
      }
      if (user === null || !canMatch(user, LIMITS.userId)) {
        const tenant = await tenants.getOne();
        return tenant === null
          ? null
          : Object.freeze({ tenant: tenantRecord(tenant), membership: null });
      }
      const [pair] = await tenants.getPairs<TenantMembership>('memberships', { userId: user });
      if (pair === undefined) return null;
      const [tenant, membership] = pair;
      return Object.freeze({
        tenant: tenantRecord(tenant),
        membership: membership === null ? null : membershipRecord(membership),
      });
    });
  }

  tenantSettings(id: TenantId): Promise<string | null> {
    return this.run(async (data) => {
      const [settings] = await data
        .read(Tenant)
        .where({ id: requireTenantId(id) })
        .pluck('settings');
      return settings ?? null;
    });
  }

  tenantsDueForPurge(before: Date, limit: number): Promise<readonly TenantSummary[]> {
    return this.run(async (data) => {
      const at = toDate(requireDate(before));
      const rows = await data
        .read(Tenant)
        .where(
          Q.or({ status: 'purging' }, { status: 'pending_deletion', deletionDueAt: { lte: at } }),
        )
        .orderBy([{ column: 'deletionDueAt', nulls: 'first' }, 'id'])
        .limit(requireBatchLimit(limit))
        .getMany();
      return Object.freeze(rows.map(tenantRecord));
    });
  }

  membership(tenantId: TenantId, userId: string): Promise<Membership | null> {
    return this.run(async (data) => {
      const id = requireTenantId(tenantId);
      const user = requireLookup(userId);
      if (!canMatch(user, LIMITS.userId)) return null;
      const row = await data.read(TenantMembership).where({ tenantId: id, userId: user }).getOne();
      return row === null ? null : membershipRecord(row);
    });
  }

  members(tenantId: TenantId, page: PageRequest): Promise<Page<Membership>> {
    return this.run(async (data) => {
      const id = requireTenantId(tenantId);
      const { limit, after } = pageWindow('members', page);
      let query = data.read(TenantMembership).where({ tenantId: id });
      if (after !== null) query = query.where({ userId: { gt: after } });
      const rows = await query
        .orderBy('userId')
        .limit(limit + 1)
        .getMany();
      return cutPage('members', rows.map(membershipRecord), limit, (row) => row.userId);
    });
  }

  membershipsOfUser(userId: string, page: PageRequest): Promise<Page<MembershipOfUser>> {
    return this.run(async (data) => {
      const user = requireLookup(userId);
      const { limit, after } = pageWindow('memberships_of_user', page);
      const pairs = canMatch(user, LIMITS.userId)
        ? await data
            .read(TenantMembership)
            .where({ userId: user, tenantId: { gt: after ?? 0 } })
            .orderBy('tenantId')
            .limit(limit + 1)
            .getPairs<Tenant>('tenant')
        : [];
      const rows = pairs.flatMap(([membership, tenant]) =>
        tenant === null
          ? []
          : [Object.freeze({ ...membershipRecord(membership), tenant: tenantRecord(tenant) })],
      );
      return cutPage('memberships_of_user', rows, limit, (row) => row.tenantId);
    });
  }

  countMembers(tenantId: TenantId): Promise<number> {
    return this.run(async (data) =>
      data
        .read(TenantMembership)
        .where({ tenantId: requireTenantId(tenantId) })
        .count(),
    );
  }

  invitation(id: number): Promise<Invitation | null> {
    return this.run(async (data) => {
      const row = await data
        .read(TenantInvitation)
        .where({ id: requireRowId(id) })
        .getOne();
      return row === null ? null : invitationRecord(row);
    });
  }

  invitationByTokenHash(tokenHash: Uint8Array): Promise<Invitation | null> {
    return this.run(async (data) => {
      const row = await data
        .read(TenantInvitation)
        .where({ tokenHash: toBytes(requireTokenHash(tokenHash)) })
        .getOne();
      return row === null ? null : invitationRecord(row);
    });
  }

  invitationByEmail(tenantId: TenantId, email: string): Promise<Invitation | null> {
    return this.run(async (data) => {
      const id = requireTenantId(tenantId);
      const wanted = requireLookup(email);
      if (!canMatch(wanted, MAX_EMAIL_LENGTH)) return null;
      const row = await data.read(TenantInvitation).where({ tenantId: id, email: wanted }).getOne();
      return row === null ? null : invitationRecord(row);
    });
  }

  invitations(tenantId: TenantId, page: PageRequest): Promise<Page<Invitation>> {
    return this.run(async (data) => {
      const id = requireTenantId(tenantId);
      const { limit, after } = pageWindow('invitations', page);
      const rows = await data
        .read(TenantInvitation)
        .where({ tenantId: id, id: { gt: after ?? 0 } })
        .orderBy('id')
        .limit(limit + 1)
        .getMany();
      return cutPage('invitations', rows.map(invitationRecord), limit, (row) => row.id);
    });
  }

  countOpenInvitations(tenantId: TenantId, now: Date): Promise<number> {
    return this.run(async (data) =>
      data
        .read(TenantInvitation)
        .where({
          tenantId: requireTenantId(tenantId),
          expiresAt: { gt: toDate(requireDate(now)) },
        })
        .count(),
    );
  }

  invitationsExpiredBefore(before: Date, limit: number): Promise<readonly Invitation[]> {
    return this.run(async (data) => {
      const at = toDate(requireDate(before));
      const rows = await data
        .read(TenantInvitation)
        .where({ expiresAt: { lte: at } })
        .orderBy(['expiresAt', 'id'])
        .limit(requireBatchLimit(limit))
        .getMany();
      return Object.freeze(rows.map(invitationRecord));
    });
  }

  domainClaim(tenantId: TenantId, hostname: string): Promise<DomainClaim | null> {
    return this.run(async (data) => {
      const id = requireTenantId(tenantId);
      const wanted = requireLookup(hostname);
      if (!canMatch(wanted, LIMITS.hostname)) return null;
      const row = await data.read(TenantDomain).where({ tenantId: id, hostname: wanted }).getOne();
      return row === null ? null : claimRecord(row);
    });
  }

  domainClaims(tenantId: TenantId): Promise<readonly DomainClaim[]> {
    return this.run(async (data) => {
      const rows = await data
        .read(TenantDomain)
        .where({ tenantId: requireTenantId(tenantId) })
        .orderBy('hostname')
        .getMany();
      return Object.freeze(rows.map(claimRecord));
    });
  }

  domainClaimsOfHostname(hostname: string): Promise<readonly DomainClaim[]> {
    return this.run(async (data) => {
      const wanted = requireLookup(hostname);
      if (!canMatch(wanted, LIMITS.hostname)) return Object.freeze([]);
      const rows = await data
        .read(TenantDomain)
        .where({ hostname: wanted })
        .orderBy('tenantId')
        .getMany();
      return Object.freeze(rows.map(claimRecord));
    });
  }

  domainClaimsDueForCheck(before: Date, limit: number): Promise<readonly DomainClaim[]> {
    return this.run(async (data) => {
      const at = toDate(requireDate(before));
      const rows = await data
        .read(TenantDomain)
        .where(Q.or({ lastCheckedAt: null }, { lastCheckedAt: { lt: at } }))
        .orderBy([{ column: 'lastCheckedAt', nulls: 'first' }, 'tenantId', 'hostname'])
        .limit(requireBatchLimit(limit))
        .getMany();
      return Object.freeze(rows.map(claimRecord));
    });
  }

  audit(tenantId: TenantId, page: PageRequest): Promise<Page<TenantAuditRecord>> {
    return this.run(async (data) => {
      const id = requireTenantId(tenantId);
      const { limit, after } = pageWindow('audit', page);
      let query = data.read(TenantAudit).where({ tenantId: id });
      if (after !== null) query = query.where({ id: { lt: after } });
      const rows = await query
        .orderBy({ column: 'id', direction: 'desc' })
        .limit(limit + 1)
        .getMany();
      return cutPage('audit', rows.map(auditRecord), limit, (row) => row.id);
    });
  }

  countAudit(tenantId: TenantId, action: TenantAuditAction, since: Date): Promise<number> {
    return this.run(async (data) =>
      data
        .read(TenantAudit)
        .where({
          tenantId: requireTenantId(tenantId),
          action: requireAuditAction(action),
          at: { gte: toDate(requireDate(since)) },
        })
        .count(),
    );
  }

  operatorGrant(id: number): Promise<OperatorGrant | null> {
    return this.run(async (data) => {
      const row = await data
        .read(TenantOperatorGrant)
        .where({ id: requireRowId(id) })
        .getOne();
      return row === null ? null : grantRecord(row);
    });
  }

  activeOperatorGrant(
    tenantId: TenantId,
    operatorId: string,
    now: Date,
  ): Promise<OperatorGrant | null> {
    return this.run(async (data) => {
      const id = requireTenantId(tenantId);
      const operator = requireLookup(operatorId);
      const at = toDate(requireDate(now));
      if (!canMatch(operator, LIMITS.userId)) return null;
      const row = await data
        .read(TenantOperatorGrant)
        .where({
          tenantId: id,
          operatorId: operator,
          closedAt: null,
          openedAt: { lte: at },
          expiresAt: { gt: at },
        })
        .orderBy([
          { column: 'expiresAt', direction: 'desc' },
          { column: 'id', direction: 'desc' },
        ])
        .getOne();
      return row === null ? null : grantRecord(row);
    });
  }

  activeOperatorGrants(tenantId: TenantId, now: Date): Promise<readonly OperatorGrant[]> {
    return this.run(async (data) => {
      const id = requireTenantId(tenantId);
      const at = toDate(requireDate(now));
      const rows = await data
        .read(TenantOperatorGrant)
        .where({
          tenantId: id,
          closedAt: null,
          openedAt: { lte: at },
          expiresAt: { gt: at },
        })
        .orderBy(['expiresAt', 'id'])
        .getMany();
      return Object.freeze(rows.map(grantRecord));
    });
  }
}

/** One open transaction. */
class TxState {
  /** Tenants whose row or memberships this transaction wrote. */
  readonly touched = new Set<TenantId>();
  readonly callbacks: (() => void)[] = [];
  open = true;
  failure: { readonly error: unknown } | null = null;
  chain: Promise<void> = Promise.resolve();
}

class DatabaseTx extends DatabaseReads implements TenancyTx {
  readonly #tx: TxState;

  constructor(run: Run, tx: TxState) {
    super(run);
    this.#tx = tx;
  }

  /** Lock a tenant row and confirm it exists, before inserting a child of it. */
  async #parent(data: DataHandle, tenantId: TenantId): Promise<void> {
    const [id] = await data.query(Tenant).where({ id: tenantId }).lock().pluck('id');
    if (id === undefined) throw new TenancyError('not_found');
  }

  lockTenant(id: TenantId): Promise<TenantSummary | null> {
    return this.run(async (data) => {
      const row = await data
        .query(Tenant)
        .where({ id: requireTenantId(id) })
        .lock()
        .getOne();
      return row === null ? null : tenantRecord(row);
    });
  }

  insertTenant(row: NewTenant): Promise<TenantSummary> {
    return this.run(async () => {
      const columns = newTenantColumns(row);
      const createdAt = toDate(columns.createdAt);
      const tenant = await writing('slug_taken', () =>
        Tenant.create({
          ...columns,
          status: 'active',
          createdAt,
          updatedAt: createdAt,
          suspendedAt: null,
          suspensionReason: null,
          deletionDueAt: null,
          lockVersion: 1,
        }),
      );
      this.#tx.touched.add(tenant.id);
      return tenantRecord(tenant);
    });
  }

  updateTenant(id: TenantId, expectedVersion: number, patch: TenantPatch): Promise<TenantSummary> {
    return this.run(async (data) => {
      const tenantId = requireTenantId(id);
      const expected = requireRowId(expectedVersion);
      const { updatedAt, suspendedAt, deletionDueAt, ...changes } = tenantPatchColumns(patch);
      const tenants = data.query(Tenant).where({ id: tenantId });
      const { affected } = await tenants.where({ lockVersion: expected }).updateAll({
        ...changes,
        ...(updatedAt === undefined ? {} : { updatedAt: toDate(updatedAt) }),
        ...(suspendedAt === undefined ? {} : { suspendedAt: toOptionalDate(suspendedAt) }),
        ...(deletionDueAt === undefined ? {} : { deletionDueAt: toOptionalDate(deletionDueAt) }),
        lockVersion: expected + 1,
      });
      const row = await tenants.getOne();
      if (row === null) throw new TenancyError('not_found');
      if (affected === 0) throw new TenancyError('stale_tenant');
      this.#tx.touched.add(tenantId);
      return tenantRecord(row);
    });
  }

  deleteTenant(id: TenantId): Promise<boolean> {
    return this.run(async (data) => {
      const { affected } = await data
        .query(Tenant)
        .where({ id: requireTenantId(id) })
        .deleteAll();
      return affected > 0;
    });
  }

  insertMembership(row: Membership): Promise<Membership> {
    return this.run(async (data) => {
      const columns = membershipColumns(row);
      await this.#parent(data, columns.tenantId);
      const membership = await writing('already_member', () =>
        TenantMembership.create({ ...columns, createdAt: toDate(columns.createdAt) }),
      );
      this.#tx.touched.add(columns.tenantId);
      return membershipRecord(membership);
    });
  }

  updateMembershipRole(
    tenantId: TenantId,
    userId: string,
    role: string,
  ): Promise<Membership | null> {
    return this.run(async (data) => {
      const id = requireTenantId(tenantId);
      const user = requireUserId(userId);
      const nextRole = requireRole(role);
      const memberships = data.query(TenantMembership).where({ tenantId: id, userId: user });
      const { affected } = await memberships.updateAll({ role: nextRole });
      if (affected === 0) return null;
      this.#tx.touched.add(id);
      const row = await memberships.getOne();
      return row === null ? null : membershipRecord(row);
    });
  }

  deleteMembership(tenantId: TenantId, userId: string): Promise<boolean> {
    return this.run(async (data) => {
      const id = requireTenantId(tenantId);
      const user = requireUserId(userId);
      const { affected } = await data
        .query(TenantMembership)
        .where({ tenantId: id, userId: user })
        .deleteAll();
      if (affected === 0) return false;
      this.#tx.touched.add(id);
      return true;
    });
  }

  putInvitation(row: NewInvitation): Promise<PutInvitationResult> {
    return this.run(async (data) => {
      const columns = invitationColumns(row);
      const { tenantId, email } = columns;
      const tokenHash = toBytes(columns.tokenHash);
      await this.#parent(data, tenantId);
      // Looked for first: the address's own open invitation may hold the
      // same token, and deleting it would make room for a duplicate.
      if (await data.query(TenantInvitation).where({ tokenHash }).exists()) {
        throw new TenancyError('transaction_conflict');
      }
      const open = data.query(TenantInvitation).where({ tenantId, email });
      const existing = await open.lock().getOne();
      if (existing !== null) await open.deleteAll();
      const invitation = await writing('transaction_conflict', () =>
        TenantInvitation.create({
          ...columns,
          tokenHash,
          expiresAt: toDate(columns.expiresAt),
          createdAt: toDate(columns.createdAt),
        }),
      );
      return Object.freeze({
        invitation: invitationRecord(invitation),
        replaced: existing === null ? null : invitationRecord(existing),
      });
    });
  }

  deleteInvitation(id: number): Promise<boolean> {
    return this.run(async (data) => {
      const { affected } = await data
        .query(TenantInvitation)
        .where({ id: requireRowId(id) })
        .deleteAll();
      return affected > 0;
    });
  }

  insertDomainClaim(row: NewDomainClaim): Promise<DomainClaim> {
    return this.run(async (data) => {
      const columns = newDomainClaimColumns(row);
      await this.#parent(data, columns.tenantId);
      const claim = await writing('domain_claimed', () =>
        TenantDomain.create({
          ...columns,
          verifiedHostname: null,
          primary: false,
          verifiedAt: null,
          expiresAt: toDate(columns.expiresAt),
          failures: 0,
          failingSince: null,
          lastCheckedAt: null,
          createdAt: toDate(columns.createdAt),
        }),
      );
      return claimRecord(claim);
    });
  }

  updateDomainClaim(
    tenantId: TenantId,
    hostname: string,
    patch: DomainClaimPatch,
  ): Promise<DomainClaim | null> {
    return this.run(async (data) => {
      const id = requireTenantId(tenantId);
      const host = requireHostname(hostname);
      const changes = domainClaimPatchColumns(patch);
      const claims = data.query(TenantDomain).where({ tenantId: id, hostname: host });
      // A verification locks every claim of the hostname, in id order, before
      // its own row: concurrent verifiers then queue, and each loser's update
      // meets the winner's committed row in the unique index (domain_taken).
      // Without the queue, MariaDB's duplicate checks take gap locks that two
      // verifiers' inserts both wait on, and one of them dies as a deadlock.
      const current =
        changes.verifiedAt === undefined || changes.verifiedAt === null
          ? await claims.lock().getOne()
          : ((
              await data
                .query(TenantDomain)
                .where({ hostname: host })
                .orderBy('id')
                .lock()
                .getMany()
            ).find((claim) => claim.tenantId === id) ?? null);
      if (current === null) return null;
      const verifiedAt =
        changes.verifiedAt === undefined ? current.verifiedAt : toOptionalDate(changes.verifiedAt);
      const expiresAt =
        changes.expiresAt === undefined ? current.expiresAt : toOptionalDate(changes.expiresAt);
      if (verifiedAt === null && expiresAt === null) throw storeInputError();
      await writing('domain_taken', () =>
        claims.updateAll({
          verifiedAt,
          expiresAt,
          verifiedHostname: verifiedAt === null ? null : host,
          primary: verifiedAt !== null && current.primary,
          ...(changes.token === undefined ? {} : { token: changes.token }),
          ...(changes.failures === undefined ? {} : { failures: changes.failures }),
          ...(changes.failingSince === undefined
            ? {}
            : { failingSince: toOptionalDate(changes.failingSince) }),
          ...(changes.lastCheckedAt === undefined
            ? {}
            : { lastCheckedAt: toOptionalDate(changes.lastCheckedAt) }),
        }),
      );
      const row = await claims.getOne();
      return row === null ? null : claimRecord(row);
    });
  }

  deleteDomainClaim(tenantId: TenantId, hostname: string): Promise<boolean> {
    return this.run(async (data) => {
      const { affected } = await data
        .query(TenantDomain)
        .where({ tenantId: requireTenantId(tenantId), hostname: requireHostname(hostname) })
        .deleteAll();
      return affected > 0;
    });
  }

  setPrimaryDomain(tenantId: TenantId, hostname: string | null): Promise<boolean> {
    return this.run(async (data) => {
      const id = requireTenantId(tenantId);
      const host = hostname === null ? null : requireHostname(hostname);
      const locked = await data.query(Tenant).where({ id }).lock().pluck('id');
      if (locked.length === 0) return false;
      const claims = data.query(TenantDomain).where({ tenantId: id });
      if (host !== null) {
        const target = await claims.where({ hostname: host }).lock().getOne();
        if (target === null) return false;
        if (target.verifiedAt === null) throw new TenancyError('domain_unverified');
      }
      const others = host === null ? claims : claims.where({ hostname: { ne: host } });
      await others.where({ primary: true }).updateAll({ primary: false });
      if (host !== null) await claims.where({ hostname: host }).updateAll({ primary: true });
      return true;
    });
  }

  appendAudit(record: NewAuditRecord): Promise<TenantAuditRecord> {
    return this.run(async () => {
      const { actor, at, ...columns } = auditColumns(record);
      const row = await TenantAudit.create({
        ...columns,
        at: toDate(at),
        actorKind: actor.kind,
        actorId: actor.kind === 'system' ? null : actor.id,
      });
      return auditRecord(row);
    });
  }

  deleteAuditBefore(before: Date, limit: number): Promise<number> {
    return this.run(async (data) => {
      const at = toDate(requireDate(before));
      const ids = await data
        .query(TenantAudit)
        .where({ at: { lt: at } })
        .orderBy('id')
        .limit(requireBatchLimit(limit))
        .pluck('id');
      if (ids.length === 0) return 0;
      const { affected } = await data.query(TenantAudit).where({ id: ids }).deleteAll();
      return affected;
    });
  }

  insertOperatorGrant(row: NewOperatorGrant): Promise<OperatorGrant> {
    return this.run(async (data) => {
      const columns = newOperatorGrantColumns(row);
      await this.#parent(data, columns.tenantId);
      const grant = await TenantOperatorGrant.create({
        ...columns,
        openedAt: toDate(columns.openedAt),
        expiresAt: toDate(columns.expiresAt),
        closedAt: null,
      });
      return grantRecord(grant);
    });
  }

  closeOperatorGrant(id: number, at: Date): Promise<boolean> {
    return this.run(async (data) => {
      const { affected } = await data
        .query(TenantOperatorGrant)
        .where({ id: requireRowId(id), closedAt: null })
        .updateAll({ closedAt: toDate(requireDate(at)) });
      return affected > 0;
    });
  }

  closeOperatorGrants(tenantId: TenantId, operatorId: string, at: Date): Promise<number> {
    return this.run(async (data) => {
      const { affected } = await data
        .query(TenantOperatorGrant)
        .where({
          tenantId: requireTenantId(tenantId),
          operatorId: requireUserId(operatorId),
          closedAt: null,
        })
        .updateAll({ closedAt: toDate(requireDate(at)) });
      return affected;
    });
  }

  afterCommit(callback: () => void): void {
    if (!this.#tx.open) throw new TenancyError('transaction_closed');
    if (this.#tx.failure !== null) {
      throw new TenancyError('transaction_aborted', { cause: this.#tx.failure.error });
    }
    if (typeof callback !== 'function') throw storeInputError();
    this.#tx.callbacks.push(callback);
  }
}

/** Every tenant the transaction wrote has exactly one owner, the one its row names. */
async function checkOwners(data: DataHandle, tx: TxState): Promise<void> {
  if (tx.touched.size === 0) return;
  const ids = [...tx.touched].sort((a, b) => a - b);
  const tenants = await data
    .query(Tenant)
    .where({ id: ids })
    .orderBy('id')
    .lock()
    .pluck('id', 'ownerUserId');
  const owners = await data
    .query(TenantMembership)
    .where({ tenantId: ids, role: OWNER_ROLE })
    .pluck('tenantId', 'userId');
  for (const [id, ownerUserId] of tenants) {
    const own = owners.filter(([tenantId]) => tenantId === id);
    if (own.length !== 1 || own[0]?.[1] !== ownerUserId) throw new TenancyError('owner_required');
  }
}

/** Whether `transaction()` refused the isolation option, before it ran the body. */
function refusesIsolation(error: unknown): boolean {
  const code: unknown = error instanceof Error && 'code' in error ? error.code : undefined;
  return code === 'transaction.outermost_only' || code === 'transaction.unsupported_in_test';
}

class DatabaseTenancyStore extends DatabaseReads implements TenancyStore {
  readonly #open: () => Promise<DataHandle>;
  readonly #onAfterCommitError: (error: unknown) => void;

  constructor(open: () => Promise<DataHandle>, onAfterCommitError: (error: unknown) => void) {
    super(async (body) => {
      try {
        return await body(await open());
      } catch (error) {
        throw portError(error);
      }
    });
    this.#open = open;
    this.#onAfterCommitError = onAfterCommitError;
  }

  async transaction<T>(body: (tx: TenancyTx) => Promise<T>): Promise<T> {
    if (typeof body !== 'function') throw storeInputError();
    const data = await this.#open();
    let started = false;
    let thrown: { readonly error: unknown } | null = null;
    const attempt = (options?: { readonly isolation: 'read committed' }): Promise<T> =>
      data.transaction(async (scope) => {
        started = true;
        try {
          return await this.#run(data, scope, body);
        } catch (error) {
          thrown = { error };
          throw error;
        }
      }, options);
    try {
      try {
        return await attempt({ isolation: 'read committed' });
      } catch (error) {
        if (started || !refusesIsolation(error)) throw error;
      }
      return await attempt();
    } catch (error) {
      // What the body or a statement failed with, and otherwise a failure of
      // the transaction itself: its begin, its commit.
      throw (thrown as { readonly error: unknown } | null)?.error ?? portError(error);
    }
  }

  async #run<T>(data: DataHandle, scope: Tx, body: (tx: TenancyTx) => Promise<T>): Promise<T> {
    const inScope = AsyncLocalStorage.snapshot();
    const tx = new TxState();
    const run: Run = (step) => {
      if (!tx.open) return Promise.reject(new TenancyError('transaction_closed'));
      const result = tx.chain.then(() =>
        inScope(async () => {
          if (tx.failure !== null) {
            throw new TenancyError('transaction_aborted', { cause: tx.failure.error });
          }
          try {
            return await step(data);
          } catch (error) {
            const failure = portError(error);
            tx.failure ??= { error: failure };
            throw failure;
          }
        }),
      );
      tx.chain = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    };
    let value: T;
    try {
      value = await body(new DatabaseTx(run, tx));
    } finally {
      // Stop new statements and let the ones already queued settle.
      tx.open = false;
      await tx.chain;
    }
    if (tx.failure !== null) throw tx.failure.error;
    try {
      await checkOwners(data, tx);
    } catch (error) {
      throw portError(error);
    }
    for (const callback of tx.callbacks) {
      scope.afterCommit(() => {
        try {
          callback();
        } catch (error) {
          this.#onAfterCommitError(error);
        }
      });
    }
    return value;
  }
}

function rethrowLater(error: unknown): void {
  queueMicrotask(() => {
    throw error;
  });
}

/**
 * The tenancy store of a data source that binds `tenancyModels`. Throws
 * `invalid_store_options`.
 */
export function createDatabaseTenancyStore(options: DatabaseTenancyStoreOptions): TenancyStore {
  if (typeof options !== 'object' || options === null) {
    throw new TenancyError('invalid_store_options');
  }
  const { dataSource, onAfterCommitError = rethrowLater } = options;
  if (
    dataSource === null ||
    (typeof dataSource !== 'object' && typeof dataSource !== 'function') ||
    typeof onAfterCommitError !== 'function'
  ) {
    throw new TenancyError('invalid_store_options');
  }
  return new DatabaseTenancyStore(async () => {
    const source = typeof dataSource === 'function' ? await dataSource() : dataSource;
    return dataHandle(source, { models: tenancyModels });
  }, onAfterCommitError);
}
