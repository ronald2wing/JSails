/**
 * Tests for the platform scope (`cli/platform-guard.ts`): on Windows `jsails
 * serve` runs only development and test and refuses with a value-free
 * `unsupported_platform` error. Other platforms are never refused.
 */

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { assertServeSupported, PlatformErrors } from '../../src/cli/platform-guard.js';
import { buildPreflight, reportAppFailure, servePreflight } from '../../src/cli/commands/app.js';
import type { DevBuildOptions, DevPackage } from '../../src/cli/dev-package.js';
import { NON_INTERACTIVE_PROMPTER } from '../../src/cli/prompter.js';
import { systemActor } from '../../src/security/principal.js';
import { createRootTrace } from '../../src/context/trace-context.js';

function isUnsupportedPlatform(error: unknown): boolean {
  return PlatformErrors.is(error, 'unsupported_platform');
}

describe('assertServeSupported', () => {
  it('serves exactly NODE_ENV=development and NODE_ENV=test on Windows', () => {
    for (const nodeEnv of ['development', 'test']) {
      assert.doesNotThrow(() => assertServeSupported('win32', nodeEnv));
    }
  });

  it('refuses an unset or empty NODE_ENV on Windows, which the runtime serves as production', () => {
    for (const nodeEnv of [undefined, '']) {
      assert.throws(
        () => assertServeSupported('win32', nodeEnv),
        (error: unknown) => {
          assert.ok(isUnsupportedPlatform(error));
          assert.match(
            (error as Error & { suggestion?: string }).suggestion ?? '',
            /JSAILS_ENV=development/,
          );
          return true;
        },
      );
    }
  });

  it('refuses every other environment on Windows, value-free', () => {
    for (const nodeEnv of ['production', 'staging', 'not a name', 'Development', ' test']) {
      assert.throws(
        () => assertServeSupported('win32', nodeEnv),
        (error: unknown) => {
          assert.ok(isUnsupportedPlatform(error));
          assert.doesNotMatch((error as Error).message, /staging|not a name/);
          return true;
        },
      );
    }
  });

  it('never refuses on Linux or macOS', () => {
    for (const platform of ['linux', 'darwin'] as const) {
      assert.doesNotThrow(() => assertServeSupported(platform, 'production'));
    }
  });
});

describe('jsails serve on a faked win32', () => {
  function invocation(
    nodeEnv: string | undefined,
    roles: readonly string[] = [],
  ): { readonly context: Parameters<typeof servePreflight>[0]; readonly usage: string[] } {
    const usage: string[] = [];
    const context: Parameters<typeof servePreflight>[0] = {
      actor: systemActor('command:serve'),
      trace: createRootTrace(),
      name: 'serve',
      values: roles.length === 0 ? {} : { with: roles },
      positionals: [],
      cwd: process.cwd(),
      env: nodeEnv === undefined ? {} : { NODE_ENV: nodeEnv },
      environment: nodeEnv,
      interactive: false,
      prompter: NON_INTERACTIVE_PROMPTER,
      stdout: () => undefined,
      stderr: () => undefined,
      usage: (message) => {
        usage.push(message);
        return 2;
      },
    };
    return { context, usage };
  }

  it('refuses production with unsupported_platform, before any config loads', async () => {
    const { context } = invocation('production');
    const error: unknown = (() => {
      try {
        servePreflight(context, 'win32');
      } catch (thrown) {
        return thrown;
      }
      return assert.fail('serve should be refused');
    })();
    assert.ok(isUnsupportedPlatform(error));
    const lines: string[] = [];
    await reportAppFailure(error, (line) => lines.push(line), { env: {} });
    assert.match(lines[0] ?? '', /only the development and test environments on Windows/);
  });

  it('refuses the plain production command (NODE_ENV unset)', () => {
    assert.throws(
      () => servePreflight(invocation(undefined).context, 'win32'),
      isUnsupportedPlatform,
    );
  });

  it('lets development through', () => {
    assert.equal(servePreflight(invocation('development').context, 'win32'), undefined);
  });

  it('reports a usage error ahead of the platform refusal', () => {
    const { context, usage } = invocation('production', ['web']);
    assert.equal(servePreflight(context, 'win32'), 2);
    assert.deepEqual(usage, ['--with takes worker, the one role serve can add']);
  });

  it('does not guard build: its preflight reads the app layout and runs the bundler', async () => {
    const builds: DevBuildOptions[] = [];
    const dev: DevPackage = {
      runBuild: (options) => {
        builds.push(options);
        return Promise.resolve(0);
      },
      runSync: () => Promise.resolve(0),
      runTypecheck: () => Promise.resolve(0),
      runLint: () => Promise.resolve(0),
      runConvert: () => Promise.resolve(0),
      planComponentFolder: () => Promise.resolve(undefined),
      syncsSidecars: () => Promise.resolve(false),
    };
    const { context } = invocation('production');
    const build = {
      ...context,
      name: 'build',
      values: { config: 'site/jsails.app.js' },
    } as Parameters<typeof buildPreflight>[0];
    const layouts: string[] = [];
    const layout = { rootDir: join(context.cwd, 'app'), publicDir: join(context.cwd, 'static') };
    const loaded: string[] = [];
    const preflight = await buildPreflight(
      build,
      (rootDir) => {
        loaded.push(rootDir);
        return Promise.resolve(dev);
      },
      (configPath) => {
        layouts.push(configPath);
        return Promise.resolve(layout);
      },
    );
    assert.equal(preflight, undefined);
    assert.equal(builds.length, 1);
    assert.equal(builds[0]?.test, false);
    // The build is the tree the app config names, with the Vite config beside it.
    assert.deepEqual(layouts, ['site/jsails.app.js']);
    assert.deepEqual(loaded, [layout.rootDir]);
    assert.equal(builds[0]?.rootDir, layout.rootDir);
    assert.equal(builds[0]?.publicDir, layout.publicDir);
    assert.equal(builds[0]?.configDir, join(context.cwd, 'site'));
  });
});
