/**
 * The settings surface of a plugin's setup context: what its source resolved
 * for it, read through one handle so a source that can change settings while
 * the process runs can tell the plugin. A code-declared plugin takes options,
 * not settings, and gets the empty handle.
 */

/**
 * A plugin's settings, as its plugin source resolved them.
 *
 * @public
 */
export interface PluginSettings {
  /** The current values, already validated against the manifest's settings schema. */
  current(): Readonly<Record<string, unknown>>;
  /** Call `listener` with the new values after each change; returns the unsubscribe function. */
  subscribe(listener: (values: Readonly<Record<string, unknown>>) => void): () => void;
}

const NONE: Readonly<Record<string, unknown>> = Object.freeze({});

/** Settings without values, which never change. */
export const EMPTY_SETTINGS: PluginSettings = Object.freeze({
  current: () => NONE,
  subscribe: () => () => undefined,
});

/** Whether `value` has the shape of a {@link PluginSettings}. */
export function isPluginSettings(value: unknown): value is PluginSettings {
  if (value === null || typeof value !== 'object') return false;
  const settings = value as Record<string, unknown>;
  return typeof settings['current'] === 'function' && typeof settings['subscribe'] === 'function';
}
