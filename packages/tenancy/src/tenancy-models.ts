/**
 * The tables of the tenancy package, as models of the data layer.
 *
 * The tenancy schema owns them; an app binds {@link tenancyModels} on its data
 * source. The lifecycle writes every row through the tenancy store, which
 * keeps the invariants the columns alone cannot (one owner per tenant, a
 * primary domain that is verified), so an app reads through the models and
 * writes through the lifecycle.
 *
 * None of the models is tenant scoped: they are what decides which tenant a
 * request gets, so they are read before there is one.
 *
 * - A user id is opaque; no table has a foreign key to the auth package's
 *   users.
 * - Deleting a tenant cascades to its memberships, invitations, claims and
 *   grants. Audit records have no foreign key and outlive it.
 * - `verifiedHostname` is set only while a claim is verified, and its unique
 *   index is what makes a verified hostname belong to one tenant. NULLs do
 *   not collide, so pending claims of one hostname coexist.
 * - Settings are serialised JSON in a text column: the typed settings parser
 *   owns their shape, and their size is limited in bytes of that text.
 */

import { ApplicationRecord } from '@jsails/database';
import { column, defineModel, type RelationSpec } from '@jsails/database/model';

import { MAX_EMAIL_LENGTH } from './email-address.js';
import { TENANCY_COLUMN_LIMITS as LIMITS } from './tenancy-records.js';
import { TENANT_STATUSES, type TenantStatus } from './tenant-status.js';

/**
 * A tenant (workspace).
 *
 * @public
 */
export class Tenant extends ApplicationRecord {
  declare id: number;
  declare slug: string;
  declare name: string;
  declare status: TenantStatus;
  declare plan: string | null;
  /** Mirrors the user id of the tenant's one `owner` membership. */
  declare ownerUserId: string;
  /** Serialised JSON. */
  declare settings: string;
  declare createdAt: Date;
  declare updatedAt: Date;
  declare suspendedAt: Date | null;
  declare suspensionReason: string | null;
  declare deletionDueAt: Date | null;
  declare lockVersion: number;
}

/**
 * A user's membership of one tenant.
 *
 * @public
 */
export class TenantMembership extends ApplicationRecord {
  declare id: number;
  declare tenantId: number;
  declare userId: string;
  declare role: string;
  declare invitedBy: string | null;
  declare createdAt: Date;
}

/** An open invitation to a tenant. */
export class TenantInvitation extends ApplicationRecord {
  declare id: number;
  declare tenantId: number;
  declare email: string;
  declare role: string;
  declare invitedBy: string;
  declare tokenHash: Uint8Array;
  declare expiresAt: Date;
  declare createdAt: Date;
}

/** A tenant's claim of a hostname. */
export class TenantDomain extends ApplicationRecord {
  declare id: number;
  declare tenantId: number;
  declare hostname: string;
  declare token: string;
  declare verifiedHostname: string | null;
  declare primary: boolean;
  declare verifiedAt: Date | null;
  declare expiresAt: Date | null;
  declare failures: number;
  declare failingSince: Date | null;
  declare lastCheckedAt: Date | null;
  declare createdAt: Date;
}

/** One record of a tenant's audit trail. */
export class TenantAudit extends ApplicationRecord {
  declare id: number;
  declare tenantId: number;
  declare at: Date;
  declare actorKind: 'user' | 'operator' | 'system';
  declare actorId: string | null;
  declare action: string;
  declare target: string | null;
  declare reason: string | null;
  declare traceId: string | null;
}

/** A time-boxed operator access grant to one tenant. */
export class TenantOperatorGrant extends ApplicationRecord {
  declare id: number;
  declare tenantId: number;
  declare operatorId: string;
  declare reason: string;
  declare write: boolean;
  declare openedAt: Date;
  declare expiresAt: Date;
  declare closedAt: Date | null;
}

/** The tenant of a child row; its unique or composite index already leads with the key. */
const tenant: RelationSpec = {
  kind: 'belongsTo',
  target: () => Tenant,
  onDelete: 'cascade',
  index: false,
};

defineModel(Tenant, {
  table: 'jsails_tenants',
  columns: {
    slug: column.string(LIMITS.slug),
    name: column.string(LIMITS.name),
    status: column.string(32, { enum: TENANT_STATUSES, default: 'active' }),
    plan: column.string(LIMITS.plan, { nullable: true }),
    ownerUserId: column.string(LIMITS.userId),
    settings: column.text(),
    createdAt: column.timestamp(),
    updatedAt: column.timestamp(),
    suspendedAt: column.timestamp({ nullable: true }),
    suspensionReason: column.string(LIMITS.reason, { nullable: true }),
    deletionDueAt: column.timestamp({ nullable: true }),
  },
  relations: {
    memberships: { kind: 'hasMany', target: () => TenantMembership, inverse: 'tenant' },
    domains: { kind: 'hasMany', target: () => TenantDomain, inverse: 'tenant' },
  },
  indexes: [
    { columns: ['slug'], unique: true },
    { columns: ['ownerUserId'] },
    { columns: ['status', 'deletionDueAt'] },
  ],
  lockVersion: true,
});

defineModel(TenantMembership, {
  table: 'jsails_tenant_memberships',
  columns: {
    userId: column.string(LIMITS.userId),
    role: column.string(LIMITS.role),
    invitedBy: column.string(LIMITS.userId, { nullable: true }),
    createdAt: column.timestamp(),
  },
  relations: { tenant },
  indexes: [
    { columns: ['tenantId', 'userId'], unique: true },
    // "Which tenants is this user in": the tenant-first index has no prefix for it.
    { columns: ['userId', 'tenantId'] },
  ],
});

defineModel(TenantInvitation, {
  table: 'jsails_tenant_invitations',
  columns: {
    email: column.string(MAX_EMAIL_LENGTH),
    role: column.string(LIMITS.role),
    invitedBy: column.string(LIMITS.userId),
    tokenHash: column.binary(32),
    expiresAt: column.timestamp(),
    createdAt: column.timestamp(),
  },
  relations: { tenant },
  indexes: [
    { columns: ['tenantId', 'email'], unique: true },
    { columns: ['tokenHash'], unique: true },
    { columns: ['expiresAt'] },
  ],
});

defineModel(TenantDomain, {
  table: 'jsails_tenant_domains',
  columns: {
    hostname: column.string(LIMITS.hostname),
    token: column.string(128),
    verifiedHostname: column.string(LIMITS.hostname, { nullable: true }),
    primary: column.boolean({ default: false, column: 'is_primary' }),
    verifiedAt: column.timestamp({ nullable: true }),
    expiresAt: column.timestamp({ nullable: true }),
    failures: column.integer({ default: 0 }),
    failingSince: column.timestamp({ nullable: true }),
    lastCheckedAt: column.timestamp({ nullable: true }),
    createdAt: column.timestamp(),
  },
  relations: { tenant },
  indexes: [
    { columns: ['tenantId', 'hostname'], unique: true },
    { columns: ['verifiedHostname'], unique: true },
    { columns: ['hostname'] },
    { columns: ['lastCheckedAt'] },
  ],
});

defineModel(TenantAudit, {
  table: 'jsails_tenant_audit',
  columns: {
    tenantId: column.id(),
    at: column.timestamp(),
    actorKind: column.string(16, { enum: ['user', 'operator', 'system'] }),
    actorId: column.string(LIMITS.userId, { nullable: true }),
    action: column.string(64),
    target: column.string(LIMITS.target, { nullable: true }),
    reason: column.string(LIMITS.reason, { nullable: true }),
    traceId: column.string(LIMITS.traceId, { nullable: true }),
  },
  indexes: [
    // The trail of a tenant, newest first.
    { columns: ['tenantId', 'id'] },
    { columns: ['tenantId', 'action', 'at'] },
    // Retention.
    { columns: ['at'] },
  ],
});

defineModel(TenantOperatorGrant, {
  table: 'jsails_tenant_operator_grants',
  columns: {
    operatorId: column.string(LIMITS.userId),
    reason: column.string(LIMITS.reason),
    write: column.boolean(),
    openedAt: column.timestamp(),
    expiresAt: column.timestamp(),
    closedAt: column.timestamp({ nullable: true }),
  },
  relations: { tenant },
  indexes: [{ columns: ['tenantId', 'operatorId', 'expiresAt'] }],
});

/**
 * The models an app with the tenancy plugin binds: the `models` of
 * `database()` and of `defineSchemaConfig`.
 *
 * @public
 */
export const tenancyModels: readonly [
  typeof Tenant,
  typeof TenantMembership,
  typeof TenantInvitation,
  typeof TenantDomain,
  typeof TenantAudit,
  typeof TenantOperatorGrant,
] = Object.freeze([
  Tenant,
  TenantMembership,
  TenantInvitation,
  TenantDomain,
  TenantAudit,
  TenantOperatorGrant,
] as const);
