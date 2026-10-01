/**
 * The context every unit of work carries: a request, a job attempt, a
 * command run. Each extends {@link BaseContext} with what only it has (a
 * request's URL, client and body; a job's attempt; a command's arguments).
 *
 * Type-only: no runtime imports.
 */

import type { TraceContext } from '../context/trace-context.js';
import type { Actor } from '../security/principal.js';

/**
 * What every unit of work's context holds: who it acts for, and the span it
 * runs under. The actor is never absent: anonymous is an actor, and a job or
 * a command acts as the system.
 *
 * @public
 */
export interface BaseContext {
  readonly actor: Actor;
  readonly trace: TraceContext;
}
