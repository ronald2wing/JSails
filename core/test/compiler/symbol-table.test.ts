/** Tests for the symbol table: the sides its entries are offered on. */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createSymbolTable, type SymbolEntry } from '../../src/compiler/symbol-table.js';

const ENTRIES: readonly SymbolEntry[] = [
  { name: 'useState', sides: 'both', source: { package: 'preact/hooks' }, type: false },
  { name: 'Author', sides: 'server', source: { path: 'models/author.ts' }, type: true },
];

describe('createSymbolTable', () => {
  const table = createSymbolTable(ENTRIES);

  it('sorts its entries and offers each on its sides', () => {
    assert.deepEqual(
      table.entries.map((entry) => entry.name),
      ['Author', 'useState'],
    );
    assert.equal(table.lookup('Author', 'server')?.name, 'Author');
    assert.equal(table.lookup('Author', 'client'), undefined);
    assert.deepEqual(
      table.on('client').map((entry) => entry.name),
      ['useState'],
    );
    assert.equal(table.lookup('toString', 'server'), undefined);
  });
});
