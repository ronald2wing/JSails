/**
 * Tests for `remapLintResults` and the shadow fix rules over a hand-built
 * shadow: a message lands at the first author position its range covers,
 * one wholly in generated code (an Atom, the header, a bridge, a shadow not
 * lowered) is returned apart, other files pass through, paths of either
 * platform resolve; a fix becomes a source edit only where it edits Verbatim
 * text, and edits apply in order without overlapping. Over a lowered page: a
 * message on a bound expression whose entities were decoded lands on the
 * author's code, and a fix is kept only when the page, lowered again with
 * it, still lowers and copies its text as code.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';

import type { EslintMessage, EslintResult } from '../../src/lint/eslint-host.js';
import { remapLintResults } from '../../src/lint/remap-messages.js';
import {
  applySourceEdits,
  editsVerbatim,
  shadowFixEdits,
  verifiedEdits,
  type SourceEdit,
} from '../../src/lint/source-fixes.js';
import { lowerSfc } from '../../src/sfc/lower.js';
import {
  assembleShadow,
  atom,
  segmentSource,
  verbatim,
  type Shadow,
} from '../../src/sfc/segments.js';
import { sourceSpan } from '../../src/sfc/source-span.js';

const SOURCE = [
  '<script setup lang="ts">',
  'ping();',
  '</script>',
  '<template><p>{{ a + b }}</p></template>',
  '',
].join('\n');
const FILE = 'pages/x.jsails';
const PAGE = segmentSource(FILE, SOURCE);

const span = (needle: string) => {
  const start = SOURCE.indexOf(needle);
  return sourceSpan(start, start + needle.length);
};
const TEMPLATE = span('<template>');

const SHADOW = assembleShadow({
  header: "import type { X } from 'x';\n",
  body: [
    atom('export default function __Page(): X {\n', PAGE, TEMPLATE),
    verbatim(PAGE, span('ping();\n')),
    atom('  return (<p>{', PAGE, TEMPLATE),
    verbatim(PAGE, span('a + b')),
    atom('}</p>);\n}\n', PAGE, TEMPLATE),
  ],
  footer: '// end\n',
});

const ROOT = path.resolve('/app');
const SHADOW_FILE = path.join(ROOT, '.jsails', 'sfc', 'pages', 'x.jsails.tsx');

/** The 1-based line and column of `needle` in the shadow, and of its end. */
function range(needle: string): Pick<EslintMessage, 'line' | 'column' | 'endLine' | 'endColumn'> {
  const start = SHADOW.text.indexOf(needle);
  assert.ok(start >= 0, needle);
  const point = (offset: number) => {
    const before = SHADOW.text.slice(0, offset).split('\n');
    return { line: before.length, column: (before.at(-1)?.length ?? 0) + 1 };
  };
  const from = point(start);
  const to = point(start + needle.length);
  return { line: from.line, column: from.column, endLine: to.line, endColumn: to.column };
}

const message = (needle: string, extra: Partial<EslintMessage> = {}): EslintMessage => ({
  ruleId: 'rule',
  severity: 2,
  message: 'says so',
  ...range(needle),
  ...extra,
});

/** Where in the source `needle` starts, as `line:column`. */
function sourceAt(needle: string): string {
  const before = SOURCE.slice(0, SOURCE.indexOf(needle)).split('\n');
  return `${before.length}:${(before.at(-1)?.length ?? 0) + 1}`;
}

const remap = (results: readonly EslintResult[], pathApi?: typeof path.win32, root = ROOT) =>
  remapLintResults(results, { root, sources: [{ file: FILE, shadow: SHADOW }], pathApi });

const where = (entry: { file: string; position: { line: number; column: number } | null }) =>
  `${entry.file}:${entry.position?.line}:${entry.position?.column}`;

describe('remapLintResults', () => {
  it('puts a message on author text at its source position', () => {
    const { messages, generated } = remap([
      { filePath: SHADOW_FILE, messages: [message('ping();'), message('b')] },
    ]);
    assert.deepEqual(messages.map(where), [
      `${FILE}:${sourceAt('ping();')}`,
      `${FILE}:${sourceAt('b }}')}`,
    ]);
    assert.deepEqual(
      messages.map((entry) => entry.origin),
      ['source', 'source'],
    );
    assert.deepEqual(generated, []);
  });

  it('puts a message that starts in generated code at the first author text it covers', () => {
    const { messages } = remap([
      { filePath: SHADOW_FILE, messages: [message('return (<p>{a + b}')] },
    ]);
    assert.deepEqual(messages.map(where), [`${FILE}:${sourceAt('a + b')}`]);
  });

  it('returns a message wholly in generated code apart, at its sidecar position', () => {
    const { messages, generated } = remap([
      {
        filePath: SHADOW_FILE,
        messages: [message('return (<p>{'), message('import type { X }'), message('// end')],
      },
      {
        filePath: path.join(ROOT, '.jsails', 'sfc', 'pages', 'x.d.jsails.ts'),
        messages: [{ ruleId: 'rule', severity: 1, message: 'bridge', line: 1, column: 1 }],
      },
      {
        filePath: path.join(ROOT, '.jsails', 'sfc', 'pages', 'gone.jsails.tsx'),
        messages: [{ ruleId: 'rule', severity: 2, message: 'stale', line: 1, column: 1 }],
      },
    ]);
    assert.deepEqual(messages, []);
    assert.deepEqual(
      generated.map((entry) => `${entry.file} ${where({ ...entry, file: entry.sidecar })}`),
      [
        `pages/gone.jsails .jsails/sfc/pages/gone.jsails.tsx:1:1`,
        `${FILE} .jsails/sfc/pages/x.d.jsails.ts:1:1`,
        `${FILE} .jsails/sfc/pages/x.jsails.tsx:${range('return (<p>{').line}:${range('return (<p>{').column}`,
        `${FILE} .jsails/sfc/pages/x.jsails.tsx:1:1`,
        `${FILE} .jsails/sfc/pages/x.jsails.tsx:${range('// end').line}:1`,
      ],
    );
  });

  it('passes other files through, says a fatal message is an error, and reports a duplicate once', () => {
    const { messages } = remap([
      {
        filePath: path.join(ROOT, 'ui', 'util.ts'),
        messages: [
          { ruleId: null, severity: 1, message: 'parse', line: 2, column: 3, fatal: true },
          { ruleId: 'rule', severity: 1, message: 'twice', line: 4, column: 1 },
          { ruleId: 'rule', severity: 1, message: 'twice', line: 4, column: 1 },
        ],
      },
      { filePath: path.resolve('/elsewhere/x.ts'), messages: [message('x')] },
    ]);
    assert.deepEqual(
      messages.map((entry) => `${entry.origin} ${where(entry)} ${entry.severity}`),
      [
        'file ui/util.ts:2:3 error',
        'file ui/util.ts:4:1 warning',
        `file ${path.relative(ROOT, path.resolve('/elsewhere/x.ts')).split(path.sep).join('/')}:${range('x').line}:${range('x').column} error`,
      ],
    );
  });

  it('reads the paths of the platform ESLint ran on', () => {
    const root = 'C:\\app';
    const { messages } = remap(
      [{ filePath: 'C:\\app\\.jsails\\sfc\\pages\\x.jsails.tsx', messages: [message('ping();')] }],
      path.win32,
      root,
    );
    assert.deepEqual(messages.map(where), [`${FILE}:${sourceAt('ping();')}`]);
  });
});

describe('shadow fixes', () => {
  const offset = (needle: string) => SHADOW.text.indexOf(needle);

  it('edits only Verbatim text, an insertion only inside it', () => {
    assert.equal(editsVerbatim(SHADOW, offset('a + b'), offset('a + b') + 5), true);
    assert.equal(editsVerbatim(SHADOW, offset('{a + b'), offset('a + b') + 1), false);
    assert.equal(editsVerbatim(SHADOW, offset('+ b'), offset('+ b')), true);
    assert.equal(editsVerbatim(SHADOW, offset('a + b'), offset('a + b')), false);
    assert.equal(editsVerbatim(SHADOW, 0, 0), false);
  });

  it('turns a Verbatim fix into a source edit and drops one touching generated code', () => {
    const plus = offset('+ b');
    const edits = shadowFixEdits(SHADOW, [
      message('x', { fix: { range: [plus, plus + 1], text: '-' } }),
      message('x', {
        fix: { range: [offset('return'), offset('a + b') + 1], text: 'return null' },
      }),
      message('x', { fix: { range: [offset('ping'), offset('ping') + 4], text: 'pong' } }),
    ]);
    assert.deepEqual(
      edits.map(({ file, start, end, text }) => [file, start, end, text]),
      [
        [FILE, SOURCE.indexOf('ping'), SOURCE.indexOf('ping') + 4, 'pong'],
        [FILE, SOURCE.indexOf('+ b'), SOURCE.indexOf('+ b') + 1, '-'],
      ],
    );
    const fixed = applySourceEdits(SOURCE, edits);
    assert.equal(fixed.applied, 2);
    assert.equal(fixed.text, SOURCE.replace('ping', 'pong').replace('a + b', 'a - b'));
  });

  it('applies edits in source order, dropping one that overlaps or abuts the last applied', () => {
    const result = applySourceEdits('abcdef', [
      { file: FILE, start: 4, end: 5, text: 'E' },
      { file: FILE, start: 0, end: 2, text: 'AB' },
      { file: FILE, start: 1, end: 3, text: 'x' },
      { file: FILE, start: 2, end: 2, text: 'y' },
    ]);
    assert.deepEqual(result, { text: 'ABcdEf', applied: 2 });
  });
});

describe('a lowered page', () => {
  const PAGE_SOURCE = [
    '<script setup lang="ts">',
    "const role: string = 'admin';",
    'const list: number[] = [];',
    '</script>',
    '',
    '<template>',
    `  <p :title="/^adm/.test(role) ? 'a' : 'b'" :lang="list &amp;&amp; 'x'">x</p>`,
    '</template>',
    '',
  ].join('\n');

  /** The page's shadow with `texts`, or `null` when it does not lower without an error. */
  const lower = (texts: ReadonlyMap<string, string>): Shadow | null => {
    const lowering = lowerSfc(texts.get(FILE) ?? '', FILE);
    return lowering.diagnostics.some((diagnostic) => diagnostic.severity === 'error')
      ? null
      : lowering.shadow;
  };
  const shadow = lower(new Map([[FILE, PAGE_SOURCE]]));
  assert.ok(shadow !== null);

  const sourceAtOf = (needle: string, nth = 0): string => {
    let offset = -1;
    for (let index = 0; index <= nth; index += 1) offset = PAGE_SOURCE.indexOf(needle, offset + 1);
    const before = PAGE_SOURCE.slice(0, offset).split('\n');
    return `${before.length}:${(before.at(-1)?.length ?? 0) + 1}`;
  };
  /** A message on the shadow's `[start, start + length)`. */
  const on = (start: number, length: number): EslintMessage => {
    const point = (offset: number) => {
      const before = shadow.text.slice(0, offset).split('\n');
      return { line: before.length, column: (before.at(-1)?.length ?? 0) + 1 };
    };
    const from = point(start);
    const to = point(start + length);
    return {
      ruleId: 'rule',
      severity: 2,
      message: 'says so',
      line: from.line,
      column: from.column,
      endLine: to.line,
      endColumn: to.column,
    };
  };

  it('puts a message on a bound expression whose entities were decoded on the author code', () => {
    const condition = shadow.text.indexOf("list && 'x'");
    assert.ok(condition >= 0);
    const { messages, generated } = remapLintResults(
      [
        {
          filePath: SHADOW_FILE,
          messages: [on(condition, "list && 'x'".length), on(condition + 5, 2)],
        },
      ],
      { root: ROOT, sources: [{ file: FILE, shadow }] },
    );
    assert.deepEqual(generated, []);
    // The condition at its first character; the operator, which the author
    // wrote as two references, at the first of them.
    assert.deepEqual(messages.map(where), [
      `${FILE}:${sourceAtOf("list &amp;&amp; 'x'")}`,
      `${FILE}:${sourceAtOf('&amp;')}`,
    ]);
  });

  it('keeps a fix only when the page lowers again and copies its text as code', () => {
    const replace = (needle: string, text: string): SourceEdit => {
      const start = PAGE_SOURCE.indexOf(needle);
      assert.ok(start >= 0, needle);
      return { file: FILE, start, end: start + needle.length, text };
    };
    const kept = verifiedEdits(
      shadow,
      [
        // Its double quotes would end the attribute.
        replace('/^adm/.test(role)', 'role.startsWith("adm")'),
        // A reference in an attribute is decoded: the code would read `'&'`.
        replace("'a'", "'&amp;'"),
        replace("'b'", "'c'"),
        // Shorter, so the edits after it are tried at moved offsets.
        replace("'admin'", "'root'"),
      ],
      lower,
    );
    assert.deepEqual(
      kept.map((edit) => edit.text),
      ["'root'", "'c'"],
    );
    const fixed = applySourceEdits(PAGE_SOURCE, kept).text;
    assert.equal(fixed, PAGE_SOURCE.replace("'admin'", "'root'").replace("'b'", "'c'"));
    assert.notEqual(lower(new Map([[FILE, fixed]])), null);

    // The same fix in the attribute's own quotes' opposite is code, and kept.
    assert.deepEqual(
      verifiedEdits(shadow, [replace('/^adm/.test(role)', "role.startsWith('adm')")], lower).map(
        (edit) => edit.text,
      ),
      ["role.startsWith('adm')"],
    );
  });
});
