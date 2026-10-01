/**
 * An in-memory `UploadStore` for tests that need an upload's bytes but not
 * the disk store's ledger: it keeps files by owner and id and enforces only
 * the single write a reservation takes.
 */

import { Readable } from 'node:stream';

import {
  UploadError,
  type UploadOwner,
  type UploadStore,
} from '../../src/server-components/uploads.js';

/** The store, and a way to put a file in it without an upload. */
export interface MemoryUploadStore {
  readonly store: UploadStore;
  put(id: string, owner: UploadOwner, bytes: Uint8Array): void;
}

/** An empty in-memory store. */
export function createMemoryUploadStore(): MemoryUploadStore {
  const files = new Map<string, Uint8Array>();
  const reserved = new Set<string>();
  const keyOf = (id: string, owner: UploadOwner): string => `${owner}/${id}`;
  return {
    store: {
      async reserve({ id, owner }) {
        reserved.add(keyOf(id, owner));
      },
      async put({ id, owner, stream }) {
        if (!reserved.delete(keyOf(id, owner))) {
          throw new UploadError('conflict', 'upload was already sent');
        }
        const chunks: Buffer[] = [];
        for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        const bytes = Buffer.concat(chunks);
        files.set(keyOf(id, owner), bytes);
        return { size: bytes.length };
      },
      async commit() {},
      async release(id, owner) {
        files.delete(keyOf(id, owner));
      },
      async open(id, owner) {
        const bytes = files.get(keyOf(id, owner));
        return bytes === undefined ? null : Readable.from([Buffer.from(bytes)]);
      },
      async delete(id, owner) {
        files.delete(keyOf(id, owner));
      },
    },
    put(id, owner, bytes) {
      files.set(keyOf(id, owner), bytes);
    },
  };
}
