/**
 * A project for the `jsails lint` tests: the web starter's server program, a
 * typed ESLint flat config of the test's choosing, and the repository's
 * ESLint, typescript-eslint and TypeScript, which the project resolves from
 * the checkout as an installed app resolves its own.
 */

import { readFileSync } from 'node:fs';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { lintProject, type LintProjectOptions, type ProjectLint } from '../../src/commands/lint.js';
import { project, type Files } from '../build/project-fixture.js';

/** The server program of the web starter, which checks the `.jsails` sidecars. */
export const STARTER_TSCONFIG: string = readFileSync(
  fileURLToPath(
    new URL('../../../../../core/templates/starter-web/tsconfig.json.template', import.meta.url),
  ),
  'utf8',
);

/**
 * An `eslint.config.js` applying typescript-eslint's `presets` (and, with
 * `js`, `@eslint/js`'s recommended rules) to every TypeScript file, typed
 * through the project service, then `extra` (source text of config objects).
 */
export function eslintConfig(
  presets: readonly string[],
  { js = false, extra = '' }: { readonly js?: boolean; readonly extra?: string } = {},
): string {
  return [
    "import tseslint from 'typescript-eslint';",
    ...(js ? ["import js from '@eslint/js';"] : []),
    'export default [',
    ...(js ? ["  { files: ['**/*.{ts,tsx}'], ...js.configs.recommended },"] : []),
    `  ...[${presets.map((preset) => `...tseslint.configs.${preset}`).join(', ')}].map((config) => ({ ...config, files: ['**/*.{ts,tsx}'] })),`,
    '  {',
    "    files: ['**/*.{ts,tsx}'],",
    '    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },',
    '  },',
    extra,
    '];',
    '',
  ].join('\n');
}

/** What a lint of a fixture printed and answered. */
export interface FixtureLint extends ProjectLint {
  readonly stdout: readonly string[];
  readonly stderr: readonly string[];
}

/** A lint project of `files`, with the starter tsconfig unless `files` brings one. */
export function lintFixture(t: TestContext, files: Files): string {
  return project(t, { 'tsconfig.json': STARTER_TSCONFIG, ...files });
}

/** Lint the project at `root` as `jsails lint` does, collecting what it prints. */
export async function lint(
  root: string,
  options: Partial<Pick<LintProjectOptions, 'fix' | 'patterns' | 'eslint'>> = {},
): Promise<FixtureLint> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const result = await lintProject({
    rootDir: root,
    env: process.env,
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
    ...options,
  });
  return { ...result, stdout, stderr };
}

/** The 1-based `line:column` of the `nth` occurrence of `needle` in `text`. */
export function at(text: string, needle: string, nth = 0): string {
  let offset = -1;
  for (let index = 0; index <= nth; index += 1) {
    offset = text.indexOf(needle, offset + 1);
    if (offset < 0) throw new Error(`${needle} is not in the text`);
  }
  const before = text.slice(0, offset).split('\n');
  return `${before.length}:${(before.at(-1)?.length ?? 0) + 1}`;
}
