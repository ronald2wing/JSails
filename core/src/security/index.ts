/**
 * Security primitives (`jsails/security`): the actor model and the
 * authenticator contract, the surface registry every route and the public
 * files register in, the access chain each route request
 * passes (the cross-site check, then the gate), the cross-site check itself
 * for surfaces that run outside it, and the request origin and
 * client-address resolution the HTTP pipeline's first stage runs (also for
 * transports that resolve a client outside it), and the rate limiter: the
 * store contract and its in-process store, the rule a surface declares, the
 * outcome a route with failure-charged rules reports, and the token bucket a
 * long-lived connection throttles its frames with.
 */

// The chain itself stays internal: the route boundary is its only caller.
export { AccessErrors } from './access-errors.js';
export {
  AuthenticatorErrors,
  authenticatorToken,
  defineAuthenticator,
  type AuthenticationResult,
  type Authenticator,
  type AuthenticatorOptions,
  type CredentialCarrier,
  type RejectionReason,
} from './authenticator.js';
export { authenticateRequest, type AuthenticationOutcome } from './authenticate-request.js';
export {
  ActorErrors,
  anonymousActor,
  hasRole,
  isUser,
  systemActor,
  userPrincipal,
  type ActorCredential,
  type Actor,
  type Anonymous,
  type AuthenticationMethod,
  type ServicePrincipal,
  type UserPrincipal,
  type UserPrincipalInit,
} from './principal.js';
export {
  crossSiteVerdict,
  isUnsafeMethod,
  requiresOriginCheck,
  type CrossSiteVerdict,
} from './origin-check.js';
export {
  SurfaceErrors,
  surfacesOf,
  type CredentialKind,
  type SurfaceDescriptor,
  type SurfaceKind,
  type SurfaceMatch,
  type SurfaceRegistry,
} from './surfaces.js';
// The resolution functions stay internal: the first pipeline stage runs them,
// and code reads the result from `context.client` and `context.origin`.
export {
  RequestOriginConfigError,
  type ClientAddress,
  type HostPattern,
  type RequestOrigin,
  type RequestOriginConfigErrorCode,
  type ServerOriginConfig,
  type TrustedProxies,
} from './request-origin.js';
export {
  canonicalRowScope,
  evaluateRowScope,
  isRowScope,
  rowScope,
  RowScopeErrors,
  type RowScope,
  type RowScopeComparison,
  type RowScopeField,
  type RowScopeNode,
  type RowScopeOperators,
  type RowScopeOrderedField,
  type RowScopeScalar,
  type RowScopeValue,
} from './row-scope.js';
export { PolicyErrors } from './policy-errors.js';
export {
  allOf,
  anyOf,
  role,
  signedBy,
  systemOnly,
  tenantRole,
  type GateRule,
  type PolicyContext,
  type PolicyRule,
  type PolicyTenant,
  type RuleDescription,
  type UserRule,
} from './policy-rules.js';
export {
  definePolicy,
  isPolicy,
  owner,
  unscoped,
  type AnyPolicy,
  type ExampleRecord,
  type ExampleTenant,
  type FieldRules,
  type OwnerField,
  type OwnerRule,
  type Policy,
  type PolicyAction,
  type PolicyDefinition,
  type PolicyExample,
  type PolicyExamples,
  type PolicyRequires,
  type RecordAction,
  type RecordRule,
  type ScopeResult,
  type ScopeRule,
  type Unscoped,
} from './policy.js';
export {
  decideField,
  decideGate,
  decideRecord,
  decideScope,
  type DecisionOptions,
  type GateDenial,
  type PolicyDecision,
  type RecordDenial,
  type ScopeDecision,
} from './policy-decisions.js';
export { policyAccess } from './policy-access.js';
export {
  RateLimitErrors,
  rateLimitStoreToken,
  type RateLimitDecision,
  type RateLimitEntry,
  type RateLimitEntryState,
  type RateLimitKeyPart,
  type RateLimitPreBodyPart,
  type RateLimitRule,
  type RateLimitRules,
  type RateLimitStage,
  type RateLimitStore,
} from './rate-limit.js';
export {
  MemoryRateLimitStore,
  type MemoryRateLimitStoreOptions,
} from './rate-limit-memory-store.js';
export { rateLimitOutcome, type RateLimitOutcome } from './rate-limit-outcome.js';
export type { AnonymousWriteLimit } from './rate-limit-stages.js';
export { TokenBucket, type TokenBucketOptions } from './rate-limit-token-bucket.js';
