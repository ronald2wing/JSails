/**
 * The specifiers generated modules import by. A project module is named by
 * `jsails-project:<source id>`, which the `jsails()` plugin resolves below the
 * root it builds, so what is emitted is the same wherever the project lies.
 */

/**
 * The scheme of a project module in a generated module.
 *
 * @internal
 */
export const PROJECT_SCHEME = 'jsails-project:';

/**
 * The specifier of the project module with source id `file`.
 *
 * @internal
 */
export function projectSpecifier(file: string): string {
  return `${PROJECT_SCHEME}${file}`;
}

/** The escape for each character a single-quoted literal cannot hold raw. */
const QUOTE_ESCAPES: Readonly<Record<string, string>> = Object.freeze({
  '\\': '\\\\',
  "'": "\\'",
  '\n': '\\n',
  '\r': '\\r',
  '\u2028': '\\u2028',
  '\u2029': '\\u2029',
});

/** A single-quoted string literal, whatever `value` holds. */
export function quote(value: string): string {
  return `'${value.replace(/[\\'\n\r\u2028\u2029]/g, (char) => QUOTE_ESCAPES[char] ?? char)}'`;
}
