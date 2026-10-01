/**
 * `loadAppModels`: the list the model registry of the application's manifest
 * exports, once per process; nothing for an application that declares no
 * models, and a refusal for one whose models are not built. `appModelsRoot`
 * finds the application a config module belongs to.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';

import { appModelsRoot, defineBuiltModels, loadAppModels } from '../../src/kernel/app-models.js';
import {
  defineAppManifest,
  EMPTY_APP_MANIFEST,
  staticProjectLoader,
} from '../../src/kernel/project-loader.js';

function appRoot(t: TestContext, files: Readonly<Record<string, string>>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'jsails-app-models-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  }
  return root;
}

const REGISTRY = 'dist/.jsails/models.registry.js';
const MANIFEST = 'dist/.jsails/manifest.js';

/** The manifest of a build that found nothing but, when `models` is set, models. */
function built(models = ''): string {
  return (
    'export default { version: 1, modules: {}, pages: [], api: [], jobs: [], commands: [], ' +
    `components: [], hooks: {}${models} };\n`
  );
}
const WITH_MODELS = built(", models: () => import('./models.registry.js')");
const POST = 'export class Post extends ApplicationRecord { declare title: string; }\n';

describe('loadAppModels', () => {
  it('is empty for an application without models, or whose build lists none', async (t) => {
    assert.deepEqual(await loadAppModels({ rootDir: appRoot(t, {}) }), []);
    const empty = appRoot(t, { [MANIFEST]: WITH_MODELS, [REGISTRY]: 'export {};\n' });
    assert.deepEqual(await loadAppModels({ rootDir: empty }), []);
    // The build decides what is a model, not the words a module holds.
    const none = appRoot(t, { [MANIFEST]: built(), 'models/notes.ts': '// defineTable\n' });
    assert.deepEqual(await loadAppModels({ rootDir: none }), []);
  });

  it('reads the registry the manifest names, and evaluates it once', async (t) => {
    const root = appRoot(t, {
      [MANIFEST]: WITH_MODELS,
      [REGISTRY]: 'export class Post {}\nexport const models = [Post, null, 1];\n',
      // A registry no manifest names is not the application's.
      '.jsails/models.registry.js': 'throw new Error("not this one");\n',
      'models/post.ts': POST,
    });
    await defineBuiltModels({ rootDir: root });
    const first = await loadAppModels({ rootDir: root });
    assert.deepEqual(
      first.map((model) => (model as { name: string }).name),
      ['Post'],
    );
    const second = await loadAppModels({ rootDir: root });
    assert.equal(second[0], first[0]);
  });

  it('reads the models of the project loader it is given', async (t) => {
    class Post {}
    const project = staticProjectLoader(
      defineAppManifest({
        ...EMPTY_APP_MANIFEST,
        models: () => Promise.resolve({ models: [Post] }),
      }),
    );
    const rootDir = appRoot(t, { 'models/post.ts': POST });
    assert.deepEqual(await loadAppModels({ rootDir, project }), [Post]);
  });

  it('fails with the failure of the registry', async (t) => {
    const root = appRoot(t, {
      [MANIFEST]: WITH_MODELS,
      [REGISTRY]: 'throw new RangeError("broken model");\n',
    });
    await assert.rejects(loadAppModels({ rootDir: root }), RangeError);
    await assert.rejects(defineBuiltModels({ rootDir: root }), RangeError);
  });

  it('refuses an application whose models are not built', async (t) => {
    const unbuilt: readonly Readonly<Record<string, string>>[] = [
      { 'models/post.ts': POST },
      { 'models/billing/post.mts': POST },
      // What the emitted source of the manifest says is not known before it is compiled.
      { 'models/post.ts': POST, '.jsails/manifest.ts': built() },
      // A model may be in a module that does not parse.
      { 'models/post.ts': 'export class Post extends ApplicationRecord {' },
      // As it may be defined by a call.
      { 'models/tag.ts': "export const Tag = defineTable('tag', {});\n" },
    ];
    for (const files of unbuilt) {
      const rootDir = appRoot(t, files);
      await assert.rejects(loadAppModels({ rootDir }), { code: 'app_models.not_built' });
      // The build loads the config of an application it is yet to build.
      await defineBuiltModels({ rootDir });
    }
  });

  it('takes other modules of models/ for no models', async (t) => {
    const root = appRoot(t, {
      'models/shapes.ts': 'export interface Shape { readonly sides: number }\n',
      'models/post.d.ts': 'export declare class Post extends ApplicationRecord {}\n',
      // An application of JavaScript without a build names its models itself.
      'models/post.js': 'export class Post extends ApplicationRecord {}\n',
    });
    assert.deepEqual(await loadAppModels({ rootDir: root }), []);
  });
});

describe('appModelsRoot', () => {
  it('is the nearest directory up to the package that has a manifest or declares models', async (t) => {
    const root = appRoot(t, {
      'package.json': '{}',
      'config/db/jsails.database.js': '',
      'dist/jsails.database.js': '',
      [MANIFEST]: built(),
      'unbuilt/package.json': '{}',
      'unbuilt/models/post.ts': POST,
      'unbuilt/config/jsails.database.js': '',
    });
    assert.equal(await appModelsRoot(join(root, 'jsails.database.js')), root);
    assert.equal(await appModelsRoot(join(root, 'config', 'db', 'jsails.database.js')), root);
    assert.equal(await appModelsRoot(join(root, 'dist', 'jsails.database.js')), root);
    const unbuilt = join(root, 'unbuilt');
    assert.equal(await appModelsRoot(join(unbuilt, 'config', 'jsails.database.js')), unbuilt);
  });

  it('does not leave the package', async (t) => {
    const root = appRoot(t, {
      [MANIFEST]: built(),
      'app/package.json': '{}',
      'app/config/jsails.database.js': '',
    });
    const config = join(root, 'app', 'config');
    assert.equal(await appModelsRoot(join(config, 'jsails.database.js')), config);
    // Without a package, only the module's own directory is its application.
    const loose = appRoot(t, { [MANIFEST]: built(), 'config/jsails.database.js': '' });
    const own = join(loose, 'config');
    assert.equal(await appModelsRoot(join(own, 'jsails.database.js')), own);
  });
});
