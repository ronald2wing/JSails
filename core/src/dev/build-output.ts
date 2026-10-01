/**
 * What a build wrote, as two digests: the modules the server loads and the
 * client bundle. The dev loop compares them across builds, so an edit that
 * changes no server module never restarts the server.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { walkSortedFiles } from '../compiler/sorted-file-walk.js';

/** The digests of one build's output. */
export interface BuildOutput {
  readonly server: string;
  readonly client: string;
}

const OUTPUT_DIR = 'dist';
const CLIENT_MANIFEST = 'client.json';

/** What lies in `dist/` beside the server modules: the asset build's files, installed bundles. */
const NOT_SERVER = /^(?:assets|plugins)\//;

/** Digest the output of the app under `rootDir`. */
export function readBuildOutput(rootDir: string): BuildOutput {
  const dir = join(rootDir, OUTPUT_DIR);
  const server = createHash('sha256');
  for (const path of walkSortedFiles(dir, { extensions: new Set(['.js', '.json']) })) {
    if (path === CLIENT_MANIFEST || NOT_SERVER.test(path)) continue;
    server
      .update(path)
      .update('\0')
      .update(readFileSync(join(dir, ...path.split('/'))));
  }
  // The client manifest names every file of the bundle by its content hash.
  const manifest = join(dir, CLIENT_MANIFEST);
  const client = createHash('sha256').update(existsSync(manifest) ? readFileSync(manifest) : '');
  return Object.freeze({ server: server.digest('hex'), client: client.digest('hex') });
}
