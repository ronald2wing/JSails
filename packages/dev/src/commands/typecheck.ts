/**
 * `jsails typecheck`: sync, then `tsc --noEmit` over each of the project's
 * programs. The server and the browser modules are two programs, because the
 * bare names declared for one are not all injected on the other; the Node
 * config files (`vite.config.ts`, `jamal.config.ts`) are a third.
 *
 * `tsc` checks a `.jsails` component through its sidecar shadow, so its
 * output is read (`--pretty false`) and each diagnostic printed where the
 * author can act on it (`remapTscOutput`): a template typo at its `.jsails`
 * line and column, in `tsc`'s own `file(line,column): error TSnnnn: message`
 * form, so editors and CI problem matchers read it unchanged.
 *
 * A component that does not lower has no shadow, so `tsc` never sees it: the
 * errors the `.jsails` compiler owns (an unresolved tag, a misplaced
 * directive, a template that does not parse) come from sync instead, printed
 * as the build prints them, and fail the check as they fail the build.
 */

import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import type { SfcLowering } from '../sfc/lower.js';
import type { RemappedDiagnostic } from '../sfc/remap.js';
import { DevErrors } from './dev-errors.js';
import { syncProject, type DevCommandOptions } from './sync.js';

/** The programs a project may have, checked in order. */
const PROGRAMS = ['tsconfig.json', 'tsconfig.client.json', 'tsconfig.config.json'] as const;

/**
 * The packages a project's `tsc` may come from: TypeScript itself, or the
 * native compiler beside a `typescript` another tool needs at an older major
 * (which has no `tsc` of its own).
 */
const COMPILER_PACKAGES = ['typescript', '@typescript/native'] as const;

/** The `tsc` the project installs. */
function resolveCompiler(rootDir: string): string {
  const require = createRequire(join(rootDir, 'package.json'));
  for (const name of COMPILER_PACKAGES) {
    let manifest: string;
    try {
      manifest = require.resolve(`${name}/package.json`);
    } catch {
      // Not installed: the next package may be.
      continue;
    }
    const { bin } = JSON.parse(readFileSync(manifest, 'utf8')) as {
      readonly bin?: Readonly<Record<string, string>>;
    };
    if (bin?.['tsc'] !== undefined) return join(dirname(manifest), bin['tsc']);
  }
  throw new DevErrors.Error('typescript_not_installed');
}

/** One remapped diagnostic as `tsc --pretty false` would print it on the author's file. */
function formatRemapped(diagnostic: RemappedDiagnostic): string {
  const { file, position } = diagnostic;
  const where =
    file === null
      ? ''
      : position === null
        ? `${file}: `
        : `${file}(${position.line},${position.column}): `;
  const origin =
    diagnostic.origin === 'generated'
      ? ` (in code generated for ${diagnostic.generatedFor ?? 'the template'})`
      : diagnostic.origin === 'internal'
        ? ' (in code the .jsails compiler generated: a compiler bug, please report it)'
        : '';
  return `${where}${diagnostic.category} TS${diagnostic.code}: ${diagnostic.message}${origin}`;
}

/** What `tsc` reported over one program, remapped. */
interface ProgramCheck {
  readonly code: number;
  readonly unparsed: readonly string[];
  readonly diagnostics: readonly RemappedDiagnostic[];
  /** Whether `tsc` failed without a diagnostic (a config error). */
  readonly failedSilently: boolean;
}

/** Run the compiler over one program and remap what it reports. */
async function checkProgram(
  compiler: string,
  program: string,
  options: DevCommandOptions,
  lowerings: readonly SfcLowering[],
): Promise<ProgramCheck> {
  const child = spawn(
    process.execPath,
    [compiler, '--noEmit', '--pretty', 'false', '-p', program],
    {
      cwd: options.rootDir,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const chunks: Buffer[] = [];
  child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
  child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk));
  const code = await new Promise<number>((resolve) => {
    child.once('error', () => resolve(1));
    child.once('close', (status) => resolve(status ?? 1));
  });
  const output = Buffer.concat(chunks).toString('utf8');
  const { parseTscOutput, remapTscOutput } = await import('../sfc/remap.js');
  const parsed = parseTscOutput(output);
  return {
    code,
    unparsed: parsed.unparsed,
    diagnostics: remapTscOutput(output, {
      root: options.rootDir,
      cwd: options.rootDir,
      sources: lowerings,
    }),
    failedSilently: code !== 0 && parsed.diagnostics.length === 0,
  };
}

/** The programs of the project at `rootDir` and its `tsc`. */
function programsOf(rootDir: string): { readonly compiler: string; readonly programs: string[] } {
  const programs = PROGRAMS.filter((file) => existsSync(join(rootDir, file)));
  if (programs.length === 0) throw new DevErrors.Error('no_program');
  return { compiler: resolveCompiler(rootDir), programs };
}

/** The type errors `tsc` reports over every program of the project, remapped. */
export interface ProjectTypeErrors {
  readonly errors: readonly RemappedDiagnostic[];
  /** Whether a program failed without a diagnostic (a config error), so nothing is known clean. */
  readonly failedSilently: boolean;
  /** What `tsc` printed that is not a diagnostic. */
  readonly unparsed: readonly string[];
}

/**
 * Run `tsc` over every program of the project, its sidecars as `lowerings`
 * wrote them, and answer the errors without printing them (`jsails lint`
 * lints only what type-checks).
 *
 * @throws `dev.typescript_not_installed`; `dev.no_program` without a tsconfig.
 */
export async function projectTypeErrors(
  options: DevCommandOptions,
  lowerings: readonly SfcLowering[],
): Promise<ProjectTypeErrors> {
  const { compiler, programs } = programsOf(options.rootDir);
  const errors: RemappedDiagnostic[] = [];
  const unparsed: string[] = [];
  let failedSilently = false;
  for (const program of programs) {
    const checked = await checkProgram(compiler, program, options, lowerings);
    errors.push(...checked.diagnostics.filter((entry) => entry.category === 'error'));
    unparsed.push(...checked.unparsed);
    if (checked.failedSilently) failedSilently = true;
  }
  return { errors, failedSilently, unparsed };
}

/**
 * Type-check the project; resolves the exit code. Every program is checked, so
 * one run reports them all.
 *
 * @throws `dev.typescript_not_installed`; `dev.no_program` without a tsconfig.
 * @internal
 */
export async function runTypecheck(options: DevCommandOptions): Promise<number> {
  const { compiler, programs } = programsOf(options.rootDir);
  const synced = await syncProject(options);
  if (synced.code !== 0) return synced.code;
  let code = synced.failed > 0 ? 1 : 0;
  for (const program of programs) {
    const checked = await checkProgram(compiler, program, options, synced.lowerings);
    for (const line of checked.unparsed) options.stdout(line);
    for (const diagnostic of checked.diagnostics) {
      for (const line of formatRemapped(diagnostic).split('\n')) options.stdout(line);
    }
    // A diagnostic remapping leaves out (a folder script's own check) fails nothing;
    // a failure with no diagnostic at all (a config error) still fails.
    if (
      checked.diagnostics.some((diagnostic) => diagnostic.category === 'error') ||
      checked.failedSilently
    ) {
      code = 1;
    }
  }
  return code;
}
