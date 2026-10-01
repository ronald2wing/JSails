/**
 * The symbols module, `virtual:jsails/symbols`, built to `dist/symbols.js`:
 * every bare name of the project beside an `import()` thunk of its provider
 * and the export it is, so `jsails console` offers the names the build
 * injects (a `.jsails` component is its module's `default`). No other code
 * imports it, and importing it loads no provider.
 */

import type { SymbolEntry, SymbolTable } from 'jsails/build';

import { projectSpecifier, quote } from './specifiers.js';

/**
 * The version of the module's shape, which `jsails console` reads: 2 added
 * each name's `export`.
 */
const SYMBOLS_VERSION = 2;

/**
 * Render the symbols module of `table`.
 *
 * @internal
 */
export function emitSymbols(table: SymbolTable): string {
  const providers = new Map<string, number>();
  const lines: string[] = [];
  const providerOf = ({ source }: SymbolEntry): string =>
    'package' in source ? source.package : source.path;
  const thunkOf = (entry: SymbolEntry): string => {
    const provider = providerOf(entry);
    let index = providers.get(provider);
    if (index === undefined) {
      index = providers.size;
      providers.set(provider, index);
      const from =
        'package' in entry.source ? entry.source.package : projectSpecifier(entry.source.path);
      lines.push(`const m${index} = () => import(${quote(from)});`);
    }
    return `m${index}`;
  };
  const symbols = table.entries.map(
    (entry) =>
      `  { name: ${quote(entry.name)}, export: ${quote(entry.export ?? entry.name)}, sides: ${quote(entry.sides)}, from: ${quote(providerOf(entry))}, load: ${thunkOf(entry)} },`,
  );
  return [
    ...lines,
    'export default {',
    `  version: ${SYMBOLS_VERSION},`,
    'symbols: [',
    ...symbols,
    '],',
    '};',
    '',
  ].join('\n');
}
