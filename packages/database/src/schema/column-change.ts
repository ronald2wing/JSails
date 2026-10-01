/**
 * What changes between a declared column and its live counterpart, property
 * by property, and in which direction: loosening (the database accepts more
 * than before, so code written for the old schema keeps working) or
 * tightening (it accepts less, so only code written for the new schema
 * does). The planner classifies a change from it, and phases it: loosening
 * parts expand the schema before the new code serves, tightening parts
 * contract it after.
 */

import type { Dialect } from '../engine/contract.js';
import type { ColumnState } from '../model/index.js';
import { liveDefaultOf, sameDefault } from './column-default.js';
import type { Classification } from './schema-operation.js';
import type { LiveColumn } from './schema-state.js';

interface ParsedType {
  readonly base: string;
  readonly args: readonly number[];
}

/** `character varying(40)` -> `character varying` [40]; `timestamp(3) with time zone` keeps its suffix. */
function parseType(type: string): ParsedType {
  const match = /^([^(]*)\(([\d,\s]+)\)(.*)$/.exec(type.trim());
  if (match === null) return { base: type.trim(), args: [] };
  return {
    base: `${(match[1] as string).trim()} ${(match[3] as string).trim()}`.trim(),
    args: (match[2] as string).split(',').map((part) => Number(part.trim())),
  };
}

const INTEGER_RANK: Readonly<Record<string, number>> = {
  smallint: 1,
  int: 2,
  integer: 2,
  bigint: 3,
};
const STRING_BASES: ReadonlySet<string> = new Set(['varchar', 'character varying']);
const UNBOUNDED_STRINGS: ReadonlySet<string> = new Set(['text', 'longtext']);
const BYTE_BASES: ReadonlySet<string> = new Set(['varbinary']);
const UNBOUNDED_BYTES: ReadonlySet<string> = new Set(['longblob', 'bytea', 'blob']);

/** Whether changing a column from `from` to `to` keeps every value it can hold. */
export function isWidening(from: string, to: string): boolean {
  if (from === to) return true;
  const a = parseType(from);
  const b = parseType(to);
  const integerA = INTEGER_RANK[a.base];
  const integerB = INTEGER_RANK[b.base];
  if (integerA !== undefined && integerB !== undefined) return integerB >= integerA;
  if (STRING_BASES.has(a.base)) {
    if (UNBOUNDED_STRINGS.has(b.base)) return true;
    return STRING_BASES.has(b.base) && (b.args[0] ?? 0) >= (a.args[0] ?? 0);
  }
  if (BYTE_BASES.has(a.base) || a.base === 'binary') {
    if (UNBOUNDED_BYTES.has(b.base)) return true;
    return BYTE_BASES.has(b.base) && (b.args[0] ?? 0) >= (a.args[0] ?? 0);
  }
  if ((a.base === 'decimal' || a.base === 'numeric') && a.base === b.base) {
    const [precisionA = 0, scaleA = 0] = a.args;
    const [precisionB = 0, scaleB = 0] = b.args;
    return scaleB >= scaleA && precisionB - scaleB >= precisionA - scaleA;
  }
  if (a.base === 'real' && (b.base === 'double precision' || b.base === 'double')) return true;
  return false;
}

/**
 * Whether code written for `to` cannot work on a column of type `from`:
 * neither type holds the other's values, so nothing but the change itself
 * lets that code serve (a narrower type is one its values fit already).
 */
export function isIncompatibleType(from: string, to: string): boolean {
  return !isWidening(from, to) && !isWidening(to, from);
}

/** One property's change, as a note for people, its classification, and its direction. */
export interface ColumnPropertyChange {
  readonly property: 'type' | 'collation' | 'nullable' | 'identity' | 'default' | 'check';
  readonly note: string;
  readonly classification: Classification;
  /** Whether code written for the old schema can break once it applies. */
  readonly tightening: boolean;
}

/** Every property of `column` that differs from `live`, in a fixed order. */
export function columnChanges(
  column: ColumnState,
  live: LiveColumn,
  dialect: Dialect,
): ColumnPropertyChange[] {
  const changes: ColumnPropertyChange[] = [];
  if (column.type !== live.type) {
    const widening = isWidening(live.type, column.type);
    changes.push({
      property: 'type',
      note: `type ${live.type} -> ${column.type}`,
      classification: widening ? 'blocking' : 'destructive',
      tightening: !widening,
    });
  }
  if (
    dialect !== 'sqlite' &&
    column.collation !== undefined &&
    live.collation !== column.collation
  ) {
    changes.push({
      property: 'collation',
      note: `collation ${live.collation ?? 'none'} -> ${column.collation}`,
      classification: 'blocking',
      tightening: false,
    });
  }
  if (live.nullable !== column.nullable) {
    changes.push({
      property: 'nullable',
      note: column.nullable ? 'drop not null' : 'set not null',
      classification: column.nullable ? 'safe' : 'blocking',
      tightening: !column.nullable,
    });
  }
  if (live.identity !== column.identity) {
    changes.push({
      property: 'identity',
      note: column.identity ? 'add identity' : 'drop identity',
      classification: 'blocking',
      tightening: !column.identity,
    });
  }
  if (!column.identity && !sameDefault(column.default, live.default, column.portable, dialect)) {
    const dropped = column.default === undefined;
    // Old code that leaves a NOT NULL column out of an insert needs its
    // default, so dropping it is never applied without an approval.
    const tightening = dropped && !column.nullable;
    changes.push({
      property: 'default',
      note: dropped ? 'drop default' : 'set default',
      classification: tightening ? 'blocking' : 'safe',
      tightening,
    });
  }
  if ((column.check ?? null) !== (live.check ?? null)) {
    const added = column.check !== undefined;
    changes.push({
      property: 'check',
      note: added ? 'add json check' : 'drop json check',
      classification: added ? 'blocking' : 'safe',
      tightening: added,
    });
  }
  return changes;
}

/**
 * The live column `column` reads back as once a step of the plan has created
 * it (with `nullable` overridden, for a column added nullable first).
 */
export function liveColumnOf(column: ColumnState, nullable: boolean = column.nullable): LiveColumn {
  return {
    name: column.name,
    type: column.type,
    nullable,
    identity: column.identity,
    ...(column.collation === undefined ? {} : { collation: column.collation }),
    ...(column.default === undefined ? {} : { default: liveDefaultOf(column.default) }),
    ...(column.check === undefined ? {} : { check: column.check }),
  };
}

const SEVERITY: Readonly<Record<Classification, number>> = { safe: 0, blocking: 1, destructive: 2 };

/** The most severe of `classes`; `safe` for none. */
export function worst(...classes: readonly Classification[]): Classification {
  return classes.reduce<Classification>(
    (current, next) => (SEVERITY[next] > SEVERITY[current] ? next : current),
    'safe',
  );
}
