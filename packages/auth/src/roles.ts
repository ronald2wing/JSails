/**
 * Role helpers for the `auth` plugin.
 *
 * The plugin adds a `role` column to Better Auth's user table (writable only
 * through `setUserRole`, never by the user) and its authenticator projects it
 * into the actor's `roles`. These helpers produce the default-deny predicates
 * the admin panel and API resources expect: anything but a user actor holding
 * one of the named roles is denied, and they never throw. They accept an
 * actor or anything carrying one (a request context, an admin callback's
 * argument), so a page's `context` can be passed straight through.
 */

import type { Actor } from 'jsails/security';

/** What the role helpers read a role from: an actor, something carrying one, or nothing. */
export type RoleSubject = Actor | { readonly actor: Actor } | null | undefined;

/** A role gate usable anywhere an `authorize` predicate taking an actor or context is accepted. */
export type RoleCheck = (subject: RoleSubject) => boolean;

/** The roles of the user actor behind `subject`, or none. */
function rolesOf(subject: RoleSubject): readonly string[] {
  if (subject === null || typeof subject !== 'object') return [];
  const actor = 'actor' in subject ? subject.actor : subject;
  return actor?.kind === 'user' && Array.isArray(actor.roles) ? actor.roles : [];
}

/**
 * Build a predicate that allows a user holding any of the named roles. Anyone
 * else is denied; the result is `false`, never an exception.
 */
export function requireRole(...roles: readonly string[]): RoleCheck {
  return (subject) => rolesOf(subject).some((role) => roles.includes(role));
}

/** Predicate allowing only users holding the `admin` role. */
export const adminOnly: RoleCheck = requireRole('admin');
