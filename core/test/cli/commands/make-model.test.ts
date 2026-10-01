/**
 * Tests that a `make:model` generated model lowers through the compiler without
 * diagnostics.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';

import { dispatch } from '../../../src/cli/dispatch.js';
import type { CompilerErrorCode } from '../../../src/compiler/errors.js';
import { extractModels } from '../../../src/compiler/model-extract.js';

/** Run `jsails make:<type> ...args` through the dispatcher, as the CLI parses it. */
function runMakeCommand(type: string, args: readonly string[]): Promise<number> {
  return dispatch([`make:${type}`, ...args], {
    cwd: process.cwd(),
    stdout: () => undefined,
    stderr: () => undefined,
  });
}

/**
 * The `make:model` generator must emit a model the compiler can consume
 * unchanged: the generated text is fed back through the same `extractModels`
 * pass `jsails build:meta` runs, so a scaffolded model is proven to lower to a
 * table/column spec with no diagnostics — not merely to look right.
 */

const tmpRoot = mkdtempSync(join(fileURLToPath(new URL('../..', import.meta.url)), 'make-model-'));

after(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

let dirSeq = 0;

function freshDir(): string {
  return join(tmpRoot, `model-${dirSeq++}`);
}

interface Diagnostic {
  code: CompilerErrorCode;
  message: string;
}

function extract(source: string, fileName: string) {
  const diagnostics: Diagnostic[] = [];
  const [model] = extractModels(source, fileName, (code, message) => {
    diagnostics.push({ code, message });
  });
  return { model, diagnostics };
}

describe('make:model: generated model lowers through the compiler', () => {
  it('extracts the scaffolded model into a table/column spec with no diagnostics', async () => {
    const dir = freshDir();
    const code = await runMakeCommand('model', ['blog_post', '--dir', dir]);
    assert.equal(code, 0);

    const source = readFileSync(join(dir, 'models/blog-post.ts'), 'utf8');
    const { model, diagnostics } = extract(source, 'models/blog-post.ts');

    assert.deepEqual(diagnostics, []);
    assert.ok(model, 'the generated model must be recognized as a model');
    assert.equal(model.className, 'BlogPost');
    assert.equal(model.tableName, 'blog_post');

    const name = model.fields.find((field) => field.name === 'name');
    assert.ok(name, 'the scaffolded `name` field must be extracted');
    assert.equal(name.field, 'column');
    if (name.field === 'column') assert.equal(name.kind, 'string');
  });

  it('emits no TypeORM or subscriber symbols', async () => {
    const dir = freshDir();
    const code = await runMakeCommand('model', ['post', '--dir', dir]);
    assert.equal(code, 0);

    const source = readFileSync(join(dir, 'models/post.ts'), 'utf8');
    assert.doesNotMatch(source, /from 'typeorm'/);
    assert.doesNotMatch(source, /createEntitySubscriber/);
    assert.doesNotMatch(source, /@Entity|@Column|@PrimaryGeneratedColumn/);
    // Every spec has the generated key.
    assert.match(source, /declare id: number;/);
  });
});
