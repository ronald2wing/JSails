/**
 * The {@link ConfigStore} contract and its in-memory implementation.
 *
 * A store holds the active (stored) values of each set as a plain JSON object
 * keyed by set name. It knows nothing about fields or overrides: the config
 * service validates before writing and resolves after reading. `write` takes
 * several sets at once so an import lands all-or-nothing; `update` changes one
 * set from what is stored, so saves of different keys keep each other's.
 */

import type { JsonValue } from 'jsails/plugin-sdk';

/** One set's stored values. */
export interface ConfigStoreEntry {
  readonly name: string;
  readonly values: Readonly<Record<string, JsonValue>>;
}

/**
 * An open transaction a store's calls join.
 *
 * @public
 */
export interface ConfigStoreTransaction {
  /** Run `callback` once the transaction's work is committed or rolled back. */
  afterEnd(callback: (end: 'committed' | 'rolled_back') => unknown): void;
}

/** Where active config values live. */
export interface ConfigStore {
  /** The stored values of one set, or `undefined` when none are stored. */
  read(name: string): Promise<Readonly<Record<string, JsonValue>> | undefined>;
  /** Replace the stored values of every given set, all or nothing. */
  write(entries: readonly ConfigStoreEntry[]): Promise<void>;
  /**
   * Replace one set's stored values with what `change` returns for them (`{}`
   * when none are stored). No other write of the set lands between the read
   * and the write, in any process; inside an enclosing transaction, until it
   * ends. `change` may run more than once.
   */
  update(
    name: string,
    change: (stored: Readonly<Record<string, JsonValue>>) => Readonly<Record<string, JsonValue>>,
  ): Promise<void>;
  /**
   * The open transaction the caller runs in, when the store's calls join it;
   * `undefined` outside one. A store that commits every write on its own has
   * no such method.
   */
  enclosingTransaction?(): ConfigStoreTransaction | undefined;
}

/** A JSON round-trip copy, so a caller can never mutate stored state. */
export function cloneValues(
  values: Readonly<Record<string, JsonValue>>,
): Record<string, JsonValue> {
  return JSON.parse(JSON.stringify(values)) as Record<string, JsonValue>;
}

/**
 * A store that keeps values in memory. Values are lost on restart, so it suits
 * tests and apps whose config comes entirely from sync files and overrides.
 */
export function createMemoryConfigStore(): ConfigStore {
  const sets = new Map<string, Record<string, JsonValue>>();
  return {
    async read(name) {
      const values = sets.get(name);
      return values === undefined ? undefined : cloneValues(values);
    },
    async write(entries) {
      const copies = entries.map((entry) => [entry.name, cloneValues(entry.values)] as const);
      for (const [name, values] of copies) sets.set(name, values);
    },
    async update(name, change) {
      sets.set(name, cloneValues(change(cloneValues(sets.get(name) ?? {}))));
    },
  };
}
