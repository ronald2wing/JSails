/**
 * Portable path handling in core (`core/src`) and the repo tooling, so path
 * code behaves the same on POSIX and Windows (KRN-02; Windows is supported for
 * development).
 *
 * `core/src/support/project-paths.server.ts` is the one module that turns a
 * filesystem path into a module id or an import URL. Outside it:
 *
 * - `jsails/no-raw-dynamic-import`: `import()` takes only a string literal.
 *   A computed argument is a filesystem path or a specifier, and a path handed
 *   to `import()` fails on Windows (`C:\...` is read as a URL scheme) and on
 *   any platform when it contains `#`, `?`, or `%`. Use `importFile(path)` or
 *   `importModule(specifier)`.
 * - `jsails/no-separator-conversion`: no hand-written separator handling:
 *   `.split(sep)`, a comparison against `sep`, a backslash turned into `/`
 *   (`.replace(/\\/g, '/')`, `.replaceAll('\\', '/')`, `.split('\\')`) on any
 *   value, or `.split('/')` and a `.replace(..., '/')` applied directly to a
 *   `relative`/`join`/`resolve`/`normalize`/`dirname` result. A platform path
 *   is `\`-separated on Windows, and on POSIX a `\` is a legal file-name
 *   character that a blanket replace corrupts; `toPosixId(path)` converts by
 *   the platform's own separator. The two-step form (a path call stored in a
 *   variable, then `.split('/')` on it) is beyond a syntax selector.
 *
 * In the tooling (`scripts/`, `website/scripts/`) `scripts/workspaces.mjs` holds
 * the conversion, `toPosix(path)` and `repoPath(file, root)`:
 *
 * - `jsails/no-native-path-text`: a `relative()` result does not become text as
 *   it is, because a key, a ledger id or a message built from it holds `\` on
 *   Windows. Text is a template literal, `+` or `+=`, a property or an array
 *   element, a lookup key, a returned or yielded value, and an argument of any
 *   call but a path function (`join`, `dirname`, ...) or a conversion
 *   (`toPosix`, `posix`). The result is followed through what keeps its
 *   separators: `||`, `??`, `&&`, `?:`, `String()`, and string methods such as
 *   `.slice()` and `.replace()`. `posix.join` and its kin convert nothing, so
 *   they count as any other call. A path that stays a path (a path function's
 *   argument, a variable) is free to use it; a variable printed later, and a
 *   `join()` result, are beyond the rule. `.split('\\')` and a backslash
 *   `.replace()` on a path call are banned too, because they also convert a
 *   POSIX file name that holds a `\`.
 *
 * Packages are not covered, because the module is internal to core. Known
 * hand-written conversions there: `packages/filesystem/src/local-disk.ts`
 * (`.split(sep)`) and `packages/content/src/discovery.ts` (a backslash
 * replace); they move to a shared path module once one is public.
 */

const CORE_SOURCE = ['core/src/**/*.{ts,tsx}'];
const PATH_MODULE = ['core/src/support/project-paths.server.ts'];
const TOOLING = ['scripts/**/*.mjs', 'website/scripts/**/*.mjs'];
const TOOLING_PATH_MODULE = ['scripts/workspaces.mjs'];

/** The `node:path` functions whose result uses the platform separator. */
const PATH_CALL = '/^(relative|join|resolve|normalize|dirname)$/';

/** A first argument that is a lone backslash, as a string or as a regex. */
const BACKSLASH_ARGUMENT = String.raw`:matches([arguments.0.value='\\'], [arguments.0.regex.pattern='\\\\'])`;

/** `relative(...)` or `path.relative(...)` and the other platform-path calls. */
const ON_PATH_CALL = `:matches([callee.object.callee.name=${PATH_CALL}], [callee.object.callee.property.name=${PATH_CALL}])`;

export const restrictedSyntax = [
  {
    name: 'no-raw-dynamic-import',
    files: CORE_SOURCE,
    ignores: PATH_MODULE,
    selector:
      "ImportExpression:not([source.type='Literal']):not([source.type='TemplateLiteral'][source.expressions.length=0])",
    message:
      'import() takes a URL or a specifier, not a path: use importFile(path) or importModule(specifier) from core/src/support/project-paths.server.ts.',
  },
  {
    name: 'no-separator-conversion',
    files: CORE_SOURCE,
    ignores: PATH_MODULE,
    selector: [
      "CallExpression[callee.property.name='split'][arguments.0.name='sep']",
      "CallExpression[callee.property.name='split'][arguments.0.property.name='sep']",
      "BinaryExpression:matches([left.name='sep'], [right.name='sep'], [left.property.name='sep'], [right.property.name='sep'])",
      `CallExpression[callee.property.name='split'][arguments.0.value='/']${ON_PATH_CALL}`,
      `CallExpression[callee.property.name=/^replace(All)?$/][arguments.1.value='/']${ON_PATH_CALL}`,
      `CallExpression[callee.property.name=/^replace(All)?$/][arguments.1.value='/']${BACKSLASH_ARGUMENT}`,
      `CallExpression[callee.property.name='split']${BACKSLASH_ARGUMENT}`,
    ].join(', '),
    message:
      'A platform path uses \\ on Windows: convert it with toPosixId(path) from core/src/support/project-paths.server.ts instead of handling separators by hand.',
  },
];

/** Functions that take a path as a path, or convert its separators. */
const PATH_CONSUMERS = new Set([
  'basename',
  'dirname',
  'extname',
  'isAbsolute',
  'join',
  'normalize',
  'parse',
  'relative',
  'resolve',
  'toNamespacedPath',
  'pathToFileURL',
  'posix',
  'repoPath',
  'toPosix',
]);

/** String methods whose result keeps the separators of the string. */
const KEEPS_SEPARATORS = new Set([
  'concat',
  'normalize',
  'padEnd',
  'padStart',
  'replace',
  'replaceAll',
  'slice',
  'substring',
  'toLowerCase',
  'toString',
  'toUpperCase',
  'trim',
]);

/** The name a call is made by: `f` of `f()`, `o.f()` and `o?.f()`. */
function calledName({ callee }) {
  return callee.type === 'MemberExpression' ? callee.property.name : callee.name;
}

/** Whether a call is made on `posix` (`posix.join()`, `path.posix.join()`). */
function isPosixMember({ callee }) {
  if (callee.type !== 'MemberExpression') return false;
  return (callee.object.name ?? callee.object.property?.name) === 'posix';
}

/** Whether a call takes `argument` as a path or converts it. */
function consumesPath(call) {
  return PATH_CONSUMERS.has(calledName(call)) && !isPosixMember(call);
}

/** Whether a method call rewrites its receiver's separators to `/` (`.replaceAll(sep, '/')`). */
function writesSlashes(call) {
  return call.arguments[1]?.value === '/';
}

/**
 * Whether the value of `node` becomes text where it stands: walks up through
 * the expressions that pass the value on with its separators.
 */
function becomesText(node) {
  const { parent } = node;
  switch (parent.type) {
    case 'TemplateLiteral':
    case 'ArrayExpression':
    case 'ReturnStatement':
    case 'YieldExpression':
      return true;
    case 'ArrowFunctionExpression':
      return parent.body === node;
    case 'Property':
      return parent.value === node || parent.computed;
    case 'PropertyDefinition':
      return true;
    case 'BinaryExpression':
      return parent.operator === '+' || (parent.operator === 'in' && parent.left === node);
    case 'AssignmentExpression':
      return parent.operator === '+=' || parent.left.type === 'MemberExpression';
    case 'LogicalExpression':
    case 'ChainExpression':
      return becomesText(parent);
    case 'ConditionalExpression':
      return parent.test !== node && becomesText(parent);
    case 'MemberExpression': {
      if (parent.object !== node) return true;
      const call = parent.parent;
      return (
        call.type === 'CallExpression' &&
        call.callee === parent &&
        !parent.computed &&
        KEEPS_SEPARATORS.has(parent.property.name) &&
        !writesSlashes(call) &&
        becomesText(call)
      );
    }
    case 'CallExpression':
    case 'NewExpression':
      if (parent.callee === node) return false;
      if (parent.callee.name === 'String') return becomesText(parent);
      return !consumesPath(parent);
    default:
      return false;
  }
}

const NATIVE_TEXT =
  'A relative() result holds \\ on Windows: use repoPath(file, root) or toPosix(path) from scripts/workspaces.mjs for a key or a message.';

const BACKSLASH_CONVERSION = `CallExpression[callee.property.name=/^(split|replace(All)?)$/]${BACKSLASH_ARGUMENT}${ON_PATH_CALL}`;

export const rules = {
  'no-native-path-text': {
    meta: { type: 'problem', schema: [], docs: { description: NATIVE_TEXT } },
    create: (context) => ({
      'CallExpression[callee.name="relative"], CallExpression[callee.property.name="relative"]'(
        node,
      ) {
        if (!isPosixMember(node) && becomesText(node)) {
          context.report({ node, message: NATIVE_TEXT });
        }
      },
      [BACKSLASH_CONVERSION](node) {
        context.report({ node, message: NATIVE_TEXT });
      },
    }),
  },
};

export default [
  {
    files: TOOLING,
    ignores: TOOLING_PATH_MODULE,
    rules: { 'jsails/no-native-path-text': 'error' },
  },
];
