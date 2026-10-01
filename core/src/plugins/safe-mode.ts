/**
 * Safe mode: the kernel input that runs a process on the code its config
 * declares and nothing else. `resolvePlugins` then calls no plugin source and
 * mints no schema authority, whatever the activation mode.
 *
 * It is the way back into an app an installed plugin broke, so it has to work
 * before anything that plugin reaches: one variable of the process
 * environment, or the `safeMode` option of a caller that always runs so (a
 * static build, a schema command, a supervisor). Safe mode only removes code
 * from a process, so the variable is read in the restrictive direction: any
 * value but the ones that plainly say off turns it on, and neither input can
 * turn off what the other turned on.
 */

/**
 * The variable that puts a process in safe mode.
 *
 * @public
 */
export const SAFE_MODE_ENV = 'JSAILS_PLUGINS_SAFE_MODE';

/** The values that leave safe mode off; unset is the usual one. */
const OFF: ReadonlySet<string> = new Set(['', '0', 'false']);

/** The environment the kernel resolves plugins in: the process's unless a host passes its own. */
export function kernelEnvironment(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Readonly<Record<string, string | undefined>> {
  return env;
}

/** Whether `env` asks for safe mode. */
export function readSafeMode(env: Readonly<Record<string, string | undefined>>): boolean {
  const value = env[SAFE_MODE_ENV];
  return value !== undefined && !OFF.has(value.trim().toLowerCase());
}
