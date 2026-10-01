/**
 * The seat of the seal layer: what an encryption keyring supplies so an
 * encrypted column's codec can be built (`encryption/seal.ts` is the one
 * implementation). The layer takes the column's application value, after
 * the data contract and enum layers, and returns the envelope bytes the
 * column stores as `binary`; decoding reverses that and receives whatever
 * the driver returned. It replaces the portable layer of the column, so it
 * checks the value as the column's portable type would. A deterministic
 * mode that must match values written under every ring key, or still as
 * plaintext, states each stored form through `encodeForLookup` and declares
 * itself `equality`; a random mode declares `none`.
 *
 * Two operations work on a stored value below the data contract and enum
 * layers, so they neither change what the application would read nor
 * depend on it still passing validation: `reseal`, the key rotation, and
 * `storedForms`, what the uniqueness of a deterministic column is checked
 * against.
 */

import type { Dialect, SqlValue } from '../engine/contract.js';
import type { EncryptionSpec, ResolvedColumn } from '../model/model-spec.js';
import type { CodecLayer } from './column-codec.js';

/** The column a seal layer is built for. */
export interface SealTarget {
  /** The physical table, the default additional authenticated data's first half. */
  readonly table: string;
  readonly column: ResolvedColumn;
  readonly encryption: EncryptionSpec;
  readonly dialect: Dialect;
}

/** The seal layer of one encrypted column. */
export interface SealLayer extends CodecLayer<unknown, SqlValue> {
  /**
   * The envelope under the primary key of what `stored` holds, unchanged: an
   * envelope's sealed bytes, or the canonical text of a value still in
   * plaintext. Throws as `decode` does for a value it cannot open.
   */
  reseal(stored: SqlValue): SqlValue;
  /**
   * Every stored form of what `stored` holds, so equal values compare equal
   * whatever key sealed them. Present only on a deterministic column whose
   * values have more than one form.
   */
  storedForms?(stored: SqlValue): readonly SqlValue[];
}

/** Builds the seal layer of each encrypted column. */
export type SealProvider = (target: SealTarget) => SealLayer;
