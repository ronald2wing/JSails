/**
 * Credential kinds: what a surface accepts as proof of who is asking, a
 * session `cookie` or a `token` sent in a request header.
 *
 * A surface accepting `cookie` is one a browser attaches the visitor's
 * session to on its own, cross-site requests included, so the access chain
 * gives each of its unsafe requests the cross-site check; a surface accepting
 * none (`[]`) reads no credential at all, and the authenticator is never
 * called for it. A surface that starts or ends a session (a sign-in form, the
 * page showing it, a sign-out) is one of those: the credential the visitor
 * still carries is what it replaces, so a stale one must not refuse the
 * request. It states `sameOrigin` to keep the cross-site check.
 *
 * The list is enforced, not only described: the authenticator is told which
 * kinds the surface accepts, and an actor whose credential is of another kind
 * (a header token presented to a cookie-only surface) is a rejected
 * credential there, answered 401, never an identity
 * (`authenticator.ts`).
 *
 * Browser-safe: no runtime imports.
 */

/**
 * A kind of credential a surface accepts.
 *
 * @public
 */
export type CredentialKind = 'cookie' | 'token';

const CREDENTIAL_KINDS: ReadonlySet<string> = new Set<CredentialKind>(['cookie', 'token']);

/** Whether `value` is a list of distinct {@link CredentialKind}s (the empty list included). */
export function isCredentialList(value: unknown): value is readonly CredentialKind[] {
  return (
    Array.isArray(value) &&
    new Set(value).size === value.length &&
    value.every((kind) => typeof kind === 'string' && CREDENTIAL_KINDS.has(kind))
  );
}
