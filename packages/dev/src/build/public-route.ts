/**
 * Whether a page module's `route` export grants public access, as far as its
 * source says. The static export renders a page only without a `route` or
 * with one whose access is public (`rendersPublicly` of
 * `jsails/pages`' static plan), and access is a value, so only the form that
 * says so where it stands counts:
 *
 * ```ts
 * export const route = definePage('/about', { access: publicAccess('marketing page') });
 * ```
 *
 * Any other form (a check function, an access held in a variable, a
 * re-export) may be private, so the build does not count the page as one the
 * export renders.
 */

import { parseSync, type ESTree } from 'rolldown/utils';

/** The expression an `as` or `satisfies` wraps, or `expression` itself. */
function unwrapped(expression: ESTree.Expression): ESTree.Expression {
  let current = expression;
  while (
    current.type === 'TSAsExpression' ||
    current.type === 'TSSatisfiesExpression' ||
    current.type === 'ParenthesizedExpression'
  ) {
    current = current.expression;
  }
  return current;
}

/** Whether `expression` is a call of the bare name `callee`. */
function callsName(expression: ESTree.Expression | null | undefined, callee: string): boolean {
  if (expression === null || expression === undefined) return false;
  const call = unwrapped(expression);
  return (
    call.type === 'CallExpression' &&
    call.callee.type === 'Identifier' &&
    call.callee.name === callee
  );
}

/** Whether `init` is `definePage(path, { access: publicAccess(…), … })`. */
function isPublicDefinition(init: ESTree.Expression | null): boolean {
  if (init === null || !callsName(init, 'definePage')) return false;
  const call = unwrapped(init) as ESTree.CallExpression;
  const spec = call.arguments[1];
  if (spec === undefined || spec.type === 'SpreadElement') return false;
  const object = unwrapped(spec);
  if (object.type !== 'ObjectExpression') return false;
  return object.properties.some(
    (property) =>
      property.type === 'Property' &&
      !property.computed &&
      property.key.type === 'Identifier' &&
      property.key.name === 'access' &&
      callsName(property.value, 'publicAccess'),
  );
}

/**
 * Whether the module `source` (parsed by the extension of `filename`)
 * declares `export const route = definePage(…)` with a `publicAccess(…)`
 * access; see the module comment.
 *
 * @internal
 */
export function declaresPublicRoute(source: string, filename: string): boolean {
  const { program } = parseSync(filename, source, { sourceType: 'module' });
  for (const statement of program.body) {
    if (statement.type !== 'ExportNamedDeclaration') continue;
    const declaration = statement.declaration;
    if (declaration?.type !== 'VariableDeclaration') continue;
    for (const declarator of declaration.declarations) {
      if (declarator.id.type === 'Identifier' && declarator.id.name === 'route') {
        return isPublicDefinition(declarator.init);
      }
    }
  }
  return false;
}
