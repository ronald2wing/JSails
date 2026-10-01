/**
 * Which services a gated plugin reaches and may offer, and the two facts the
 * rules rest on that live in other packages' sources: every label of a
 * first-party token is a registered permission, and every first-party token
 * name starts with a root the gate reserves.
 */

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createServiceToken } from '../../../src/extensions/services.js';
import { createGrants } from '../../../src/plugins/capability/grants.js';
import {
  FRAMEWORK_SERVICE_ROOTS,
  ownsServiceName,
  providePermissions,
  reachesToken,
  serviceRoot,
  tokenPermission,
} from '../../../src/plugins/capability/service-access.js';
import { getPermission } from '../../../src/plugins/permissions/index.js';

const repoRoot = fileURLToPath(new URL('../../../../../', import.meta.url));

describe('reachesToken', () => {
  it('reaches a labelled token with its permission, and no other way', () => {
    const mail = createServiceToken('mail', { permission: 'mail.send' });
    assert.equal(reachesToken(createGrants(['mail.send']), mail), true);
    assert.equal(reachesToken(createGrants(['notifications.send']), mail), false);
    assert.equal(reachesToken(createGrants([]), mail), false);
  });

  it('reaches no unlabelled token, whatever is granted', () => {
    const everything = createGrants(['mail.send', 'services.replace', 'data.own', 'http.routes']);
    assert.equal(reachesToken(everything, createServiceToken('database')), false);
  });

  it('reaches no token whose label is not registered', () => {
    const odd = createServiceToken('odd', { permission: 'odd.use' });
    assert.equal(tokenPermission(odd), undefined);
  });

  it('takes the scope of a scoped label from the key, and no family without one', () => {
    const disks = createServiceToken('disk', { permission: 'files.disk' });
    assert.equal(tokenPermission(disks), undefined);
    assert.equal(tokenPermission(disks.named('media')), 'files.disk:media');
    const grants = createGrants(['files.disk:media']);
    assert.equal(reachesToken(grants, disks.named('media')), true);
    assert.equal(reachesToken(grants, disks.named('private')), false);
    assert.equal(reachesToken(grants, disks), false);
  });
});

describe('ownsServiceName', () => {
  it('gives a plugin its id and what lies under it', () => {
    for (const name of ['acme-shop', 'acme-shop.cart', 'acme-shop:eu']) {
      assert.equal(ownsServiceName('acme-shop', name), true, name);
    }
    for (const name of ['acme', 'acme-shops', 'shop', 'mail', 'acme-shop2.cart']) {
      assert.equal(ownsServiceName('acme-shop', name), false, name);
    }
  });

  it('keeps the framework names to the reserved ids, whatever an id says', () => {
    assert.equal(ownsServiceName('mail', 'mail'), false);
    assert.equal(ownsServiceName('mail', 'mail.transport'), false);
    assert.equal(ownsServiceName('plugin', 'plugin.data'), false);
    assert.equal(ownsServiceName('jsails-mail', 'mail'), true);
    assert.deepEqual(providePermissions('mail', createServiceToken('mail')), [
      'services.provide',
      'services.replace',
    ]);
  });
});

describe('first-party tokens', () => {
  /** `createServiceToken` calls of every shipped source, as `[name, options text]`. */
  const declared = [
    join(repoRoot, 'core', 'src'),
    ...readdirSync(join(repoRoot, 'packages')).map((dir) => join(repoRoot, 'packages', dir, 'src')),
  ]
    .flatMap((dir) => sources(dir))
    .flatMap((text) => [
      ...text.matchAll(/createServiceToken\b[^']{0,200}?\(\s*'([^']+)'\s*(?:,\s*\{([^}]*)\})?/g),
    ])
    .map((match) => [match[1] ?? '', match[2] ?? ''] as const);

  it('has names only under the roots the gate reserves', () => {
    assert.ok(declared.length > 30, `${declared.length} tokens found`);
    const roots = new Set(declared.map(([name]) => serviceRoot(name)));
    assert.deepEqual([...roots].sort(), [...FRAMEWORK_SERVICE_ROOTS].sort());
  });

  it('carries only registered permission labels', () => {
    const labels = declared.flatMap(([, options]) =>
      [...options.matchAll(/permission:\s*'([^']+)'/g)].map((match) => match[1] ?? ''),
    );
    assert.deepEqual([...labels].sort(), ['mail.send', 'notifications.send']);
    for (const label of labels) assert.ok(getPermission(label) !== undefined, label);
  });
});

/** The text of every TypeScript source under `dir`. */
function sources(dir: string): readonly string[] {
  let entries;
  try {
    entries = readdirSync(dir, { recursive: true, withFileTypes: true });
  } catch {
    // A package without a src directory declares no token.
    return [];
  }
  return entries
    .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
    .map((entry) =>
      readFileSync(join(entry.parentPath, entry.name), 'utf8')
        .replaceAll(/\/\*[\s\S]*?\*\//g, '')
        .replaceAll(/^\s*\/\/.*$/gm, ''),
    );
}
