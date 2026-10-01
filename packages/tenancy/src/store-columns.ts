/**
 * The columns of every tenancy write, checked and normalised.
 *
 * Each function takes one argument of a store write and returns the values
 * the row stores (times as epoch milliseconds, a token digest as lower-case
 * hex), or refuses it with `invalid_store_input`. Every `TenancyStore` goes
 * through them before it touches a row, so all of them refuse the same
 * arguments and store the same values.
 */

import {
  requireAuditAction,
  requireAuditActor,
  requireBoolean,
  requireCount,
  requireDate,
  requireDomainToken,
  requireEmail,
  requireHostname,
  requireOptionalDate,
  requireOptionalText,
  requireRecord,
  requireRole,
  requireSettings,
  requireSlug,
  requireStatus,
  requireTenantId,
  requireText,
  requireTokenHash,
  requireUserId,
  storeInputError,
} from './store-input.js';
import {
  TENANCY_COLUMN_LIMITS as LIMITS,
  type AuditActor,
  type DomainClaimPatch,
  type Membership,
  type NewAuditRecord,
  type NewDomainClaim,
  type NewInvitation,
  type NewOperatorGrant,
  type NewTenant,
  type TenantAuditAction,
  type TenantPatch,
} from './tenancy-records.js';
import type { TenantId } from './tenant-id.js';
import type { TenantStatus } from './tenant-status.js';

type Mutable<T> = { -readonly [K in keyof T]?: T[K] };

/** The columns a new tenant is given. */
export interface NewTenantColumns {
  readonly slug: string;
  readonly name: string;
  readonly plan: string | null;
  readonly ownerUserId: string;
  readonly settings: string;
  readonly createdAt: number;
}

/** The columns of {@link NewTenant}. */
export function newTenantColumns(row: NewTenant): NewTenantColumns {
  requireRecord(row);
  return {
    slug: requireSlug(row.slug),
    name: requireText(row.name, LIMITS.name),
    plan: requireOptionalText(row.plan, LIMITS.plan),
    ownerUserId: requireUserId(row.ownerUserId),
    settings: requireSettings(row.settings),
    createdAt: requireDate(row.createdAt),
  };
}

/** The columns a tenant patch may change. */
export interface TenantPatchColumns {
  readonly name: string;
  readonly plan: string | null;
  readonly status: TenantStatus;
  readonly ownerUserId: string;
  readonly settings: string;
  readonly suspendedAt: number | null;
  readonly suspensionReason: string | null;
  readonly deletionDueAt: number | null;
  readonly updatedAt: number;
}

/** The columns {@link TenantPatch} changes, omitted ones left out. */
export function tenantPatchColumns(patch: TenantPatch): Mutable<TenantPatchColumns> {
  requireRecord(patch);
  const changes: Mutable<TenantPatchColumns> = { updatedAt: requireDate(patch.updatedAt) };
  if (patch.name !== undefined) changes.name = requireText(patch.name, LIMITS.name);
  if (patch.plan !== undefined) changes.plan = requireOptionalText(patch.plan, LIMITS.plan);
  if (patch.status !== undefined) changes.status = requireStatus(patch.status);
  if (patch.ownerUserId !== undefined) changes.ownerUserId = requireUserId(patch.ownerUserId);
  if (patch.settings !== undefined) changes.settings = requireSettings(patch.settings);
  if (patch.suspendedAt !== undefined) changes.suspendedAt = requireOptionalDate(patch.suspendedAt);
  if (patch.suspensionReason !== undefined) {
    changes.suspensionReason = requireOptionalText(patch.suspensionReason, LIMITS.reason);
  }
  if (patch.deletionDueAt !== undefined) {
    changes.deletionDueAt = requireOptionalDate(patch.deletionDueAt);
  }
  return changes;
}

/** The columns of a membership. */
export interface MembershipColumns {
  readonly tenantId: TenantId;
  readonly userId: string;
  readonly role: string;
  readonly invitedBy: string | null;
  readonly createdAt: number;
}

/** The columns of {@link Membership}. */
export function membershipColumns(row: Membership): MembershipColumns {
  requireRecord(row);
  return {
    tenantId: requireTenantId(row.tenantId),
    userId: requireUserId(row.userId),
    role: requireRole(row.role),
    invitedBy: row.invitedBy === null ? null : requireUserId(row.invitedBy),
    createdAt: requireDate(row.createdAt),
  };
}

/** The columns of an invitation. */
export interface InvitationColumns {
  readonly tenantId: TenantId;
  readonly email: string;
  readonly role: string;
  readonly invitedBy: string;
  readonly tokenHash: string;
  readonly expiresAt: number;
  readonly createdAt: number;
}

/** The columns of {@link NewInvitation}. */
export function invitationColumns(row: NewInvitation): InvitationColumns {
  requireRecord(row);
  return {
    tenantId: requireTenantId(row.tenantId),
    email: requireEmail(row.email),
    role: requireRole(row.role),
    invitedBy: requireUserId(row.invitedBy),
    tokenHash: requireTokenHash(row.tokenHash),
    expiresAt: requireDate(row.expiresAt),
    createdAt: requireDate(row.createdAt),
  };
}

/** The columns a new claim is given. */
export interface NewDomainClaimColumns {
  readonly tenantId: TenantId;
  readonly hostname: string;
  readonly token: string;
  readonly expiresAt: number;
  readonly createdAt: number;
}

/** The columns of {@link NewDomainClaim}. */
export function newDomainClaimColumns(row: NewDomainClaim): NewDomainClaimColumns {
  requireRecord(row);
  return {
    tenantId: requireTenantId(row.tenantId),
    hostname: requireHostname(row.hostname),
    token: requireDomainToken(row.token),
    expiresAt: requireDate(row.expiresAt),
    createdAt: requireDate(row.createdAt),
  };
}

/** The columns a claim patch may change. */
export interface DomainClaimPatchColumns {
  readonly token: string;
  readonly verifiedAt: number | null;
  readonly expiresAt: number | null;
  readonly failures: number;
  readonly failingSince: number | null;
  readonly lastCheckedAt: number | null;
}

/** The columns {@link DomainClaimPatch} changes, omitted ones left out. */
export function domainClaimPatchColumns(patch: DomainClaimPatch): Mutable<DomainClaimPatchColumns> {
  requireRecord(patch);
  const changes: Mutable<DomainClaimPatchColumns> = {};
  if (patch.token !== undefined) changes.token = requireDomainToken(patch.token);
  if (patch.verifiedAt !== undefined) changes.verifiedAt = requireOptionalDate(patch.verifiedAt);
  if (patch.expiresAt !== undefined) changes.expiresAt = requireOptionalDate(patch.expiresAt);
  if (patch.failures !== undefined) changes.failures = requireCount(patch.failures);
  if (patch.failingSince !== undefined) {
    changes.failingSince = requireOptionalDate(patch.failingSince);
  }
  if (patch.lastCheckedAt !== undefined) {
    changes.lastCheckedAt = requireOptionalDate(patch.lastCheckedAt);
  }
  return changes;
}

/** The columns of an audit record. */
export interface AuditColumns {
  readonly tenantId: TenantId;
  readonly at: number;
  readonly actor: AuditActor;
  readonly action: TenantAuditAction;
  readonly target: string | null;
  readonly reason: string | null;
  readonly traceId: string | null;
}

/** The columns of {@link NewAuditRecord}. */
export function auditColumns(record: NewAuditRecord): AuditColumns {
  requireRecord(record);
  return {
    tenantId: requireTenantId(record.tenantId),
    at: requireDate(record.at),
    actor: requireAuditActor(record.actor),
    action: requireAuditAction(record.action),
    target: requireOptionalText(record.target, LIMITS.target),
    reason: requireOptionalText(record.reason, LIMITS.reason),
    traceId: requireOptionalText(record.traceId, LIMITS.traceId),
  };
}

/** The columns a new operator grant is given. */
export interface NewOperatorGrantColumns {
  readonly tenantId: TenantId;
  readonly operatorId: string;
  readonly reason: string;
  readonly write: boolean;
  readonly openedAt: number;
  readonly expiresAt: number;
}

/** The columns of {@link NewOperatorGrant}; a grant ends after it opens. */
export function newOperatorGrantColumns(row: NewOperatorGrant): NewOperatorGrantColumns {
  requireRecord(row);
  const columns: NewOperatorGrantColumns = {
    tenantId: requireTenantId(row.tenantId),
    operatorId: requireUserId(row.operatorId),
    reason: requireText(row.reason, LIMITS.reason),
    write: requireBoolean(row.write),
    openedAt: requireDate(row.openedAt),
    expiresAt: requireDate(row.expiresAt),
  };
  if (columns.expiresAt <= columns.openedAt) throw storeInputError();
  return columns;
}
