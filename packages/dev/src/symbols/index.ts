/**
 * Bare names at build time: the one symbol table, its ambient declarations and
 * the cycle check over the imports injection adds.
 */

export { AUTOLOAD_DECLARATIONS, emitAmbientDeclarations } from './ambient-declarations.js';
export {
  findEvalCycles,
  type CycleContext,
  type CycleModule,
  type EvalCycle,
} from './eval-cycles.js';
export {
  packageSymbols,
  projectSymbols,
  resolveSymbols,
  type ResolvedSymbols,
  type SymbolConflict,
} from './resolve-symbols.js';
