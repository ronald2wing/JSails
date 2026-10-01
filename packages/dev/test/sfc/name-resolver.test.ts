/**
 * Tests for the symbol table as the scope rule's catalog step
 * (`symbolTableResolver`): the side a name is offered on, a `.jsails`
 * component resolved as its module's default export, and a compiled template
 * that leaves no name of the table free, whether it is written as an
 * expression or as a tag.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { loadBuildToolkit, type SymbolEntry } from 'jsails/build';
import { parseSync } from 'rolldown/utils';

import { compileSfc } from '../../src/sfc/compile.js';
import { collectFreeReferences } from '../../src/sfc/framework.js';
import { lowerSfc } from '../../src/sfc/lower.js';
import { symbolTableResolver } from '../../src/sfc/name-resolver.js';

const { createSymbolTable } = await loadBuildToolkit();

const ENTRIES: readonly SymbolEntry[] = [
  { name: 'formatDate', sides: 'both', source: { path: 'shared/format-date.ts' }, type: false },
  { name: 'Author', sides: 'server', source: { path: 'models/author.ts' }, type: true },
  {
    name: 'UiCard',
    sides: 'both',
    source: { path: 'ui/ui-card.jsails' },
    type: false,
    export: 'default',
  },
];
const TABLE = createSymbolTable(ENTRIES);

describe('symbolTableResolver', () => {
  it('resolves a name on the sides the table offers it', () => {
    assert.deepEqual(symbolTableResolver(TABLE, 'server').resolve('Author'), {
      source: { path: 'models/author.ts' },
      export: 'Author',
    });
    assert.equal(symbolTableResolver(TABLE, 'client').resolve('Author'), undefined);
  });

  it('resolves a .jsails component as its default export', () => {
    assert.deepEqual(symbolTableResolver(TABLE, 'client').resolve('UiCard'), {
      source: { path: 'ui/ui-card.jsails' },
      export: 'default',
    });
  });

  it('leaves no name of the table free in a compiled template, as an expression or as a tag', () => {
    const lowering = lowerSfc(
      '<template>\n  <UiCard>{{ formatDate(1) }}</UiCard>\n</template>\n',
      'ui/panel.jsails',
      { resolver: symbolTableResolver(TABLE, 'server') },
    );
    assert.deepEqual(lowering.diagnostics, []);
    const compiled = compileSfc(lowering);
    assert.ok(compiled.js !== null);
    const { program } = parseSync('panel.js', compiled.js, { sourceType: 'module' });
    const free = collectFreeReferences(program).map((reference) => reference.name);
    assert.deepEqual(
      free.filter((name) => TABLE.lookup(name, 'server') !== undefined),
      [],
    );
    assert.match(compiled.js, /format-date\.js/);
    assert.match(compiled.js, /ui-card\.jsails/);
  });
});
