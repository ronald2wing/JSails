/**
 * A JSON Schema (2020-12) validator for the subset of keywords the
 * package's published `--json` schemas use, so the tests hold every
 * document a command prints to its schema without a validator dependency.
 * A schema that uses any other keyword is refused, so a keyword this
 * validator would silently ignore can never make a document pass.
 */

const ANNOTATIONS: ReadonlySet<string> = new Set([
  '$schema',
  '$id',
  '$defs',
  'title',
  'description',
]);

const KEYWORDS: ReadonlySet<string> = new Set([
  ...ANNOTATIONS,
  '$ref',
  'type',
  'const',
  'enum',
  'required',
  'properties',
  'additionalProperties',
  'items',
  'minLength',
  'maxLength',
  'pattern',
  'minimum',
]);

type Schema = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function matchesType(value: unknown, type: string): boolean {
  const actual = typeOf(value);
  return actual === type || (type === 'number' && actual === 'integer');
}

/**
 * The places where `value` breaks `schema`, as `<path>: <keyword>`; empty
 * when it conforms. Throws on a keyword outside the subset.
 */
export function schemaViolations(schema: unknown, value: unknown): string[] {
  if (!isRecord(schema)) throw new TypeError('a schema is an object');
  const root = schema;
  const violations: string[] = [];

  const resolve = (ref: string): Schema => {
    const match = /^#\/\$defs\/([A-Za-z0-9_]+)$/.exec(ref);
    const defs = root['$defs'];
    const target = match !== null && isRecord(defs) ? defs[match[1] as string] : undefined;
    if (!isRecord(target)) throw new TypeError(`unresolved $ref ${ref}`);
    return target;
  };

  const check = (node: Schema, data: unknown, path: string): void => {
    for (const keyword of Object.keys(node)) {
      if (!KEYWORDS.has(keyword)) throw new TypeError(`unsupported keyword ${keyword}`);
    }
    const fail = (keyword: string): void => {
      violations.push(`${path}: ${keyword}`);
    };
    if (typeof node['$ref'] === 'string') check(resolve(node['$ref']), data, path);
    if (typeof node['type'] === 'string' && !matchesType(data, node['type'])) {
      fail('type');
      return;
    }
    if ('const' in node && data !== node['const']) fail('const');
    if (Array.isArray(node['enum']) && !node['enum'].includes(data)) fail('enum');
    if (typeof data === 'string') {
      if (typeof node['minLength'] === 'number' && data.length < node['minLength']) {
        fail('minLength');
      }
      if (typeof node['maxLength'] === 'number' && data.length > node['maxLength']) {
        fail('maxLength');
      }
      if (typeof node['pattern'] === 'string' && !new RegExp(node['pattern'], 'u').test(data)) {
        fail('pattern');
      }
    }
    if (typeof data === 'number' && typeof node['minimum'] === 'number' && data < node['minimum']) {
      fail('minimum');
    }
    if (Array.isArray(data) && isRecord(node['items'])) {
      const items = node['items'];
      data.forEach((item, index) => check(items, item, `${path}/${index}`));
    }
    if (isRecord(data)) {
      const properties = isRecord(node['properties']) ? node['properties'] : {};
      for (const name of Array.isArray(node['required']) ? node['required'] : []) {
        if (!(String(name) in data)) fail(`required ${String(name)}`);
      }
      for (const [name, entry] of Object.entries(data)) {
        const property = properties[name];
        if (isRecord(property)) check(property, entry, `${path}/${name}`);
        else if (node['additionalProperties'] === false) fail(`additionalProperties ${name}`);
      }
    }
  };

  check(root, value, '');
  return violations;
}
