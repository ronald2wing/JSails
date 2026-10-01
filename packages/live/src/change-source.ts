/**
 * Where this process's changes come from: the committed writes of the models
 * registered publications read, on either data stack, as key-only
 * {@link LiveChange}s. Nothing is read to make one, and a write to a model no
 * publication reads makes none.
 */

import type { ChangeKey, ChangeRecord, JsailsDataSource } from '@jsails/database';
import { modelDefinition } from '@jsails/database/model';
import type { JsailsDataSource as EntityDataSource } from 'jsails/database';
import { invalidation, keyScalars, type LiveChange, type PublicationRegistry } from 'jsails/live';

/** What {@link captureChanges} reads and where it reports. */
export interface ChangeSourceOptions {
  /** Its publications' models are the ones captured, read at each commit. */
  readonly registry: PublicationRegistry;
  /** The app's data source, when it has one. */
  readonly database?: Pick<JsailsDataSource, 'changes'>;
  /** The data source of the app's TypeORM entities, when it has any. */
  readonly entities?: Pick<EntityDataSource, 'liveCapture'>;
  /** Receives the changes of one commit, synchronously. */
  readonly onChanges: (changes: readonly LiveChange[]) => void;
  /** Receives what reading or handing on a commit's changes throws. */
  readonly onError: (error: unknown) => void;
}

function publishedModels(registry: PublicationRegistry): ReadonlySet<object> {
  return new Set(registry.list().map((publication) => publication.model));
}

function keyValues(key: ChangeKey, primaryKey: readonly string[]): readonly unknown[] {
  return typeof key === 'object' && !(key instanceof Uint8Array)
    ? primaryKey.map((property) => key[property])
    : [key];
}

/** The change a data layer record stands for. */
function changeOf(
  record: ChangeRecord,
  primaryKeys: ReadonlyMap<string, readonly string[]>,
): LiveChange {
  const { collection, op, key } = record;
  const primaryKey = primaryKeys.get(collection);
  if (op === 'invalidate' || key === undefined || primaryKey === undefined) {
    return invalidation(collection);
  }
  const scalars = keyScalars(keyValues(key, primaryKey));
  return scalars === undefined
    ? invalidation(collection)
    : Object.freeze({ collection, op: op === 'delete' ? 'delete' : 'upsert', key: scalars });
}

/** Start capturing; the result ends it. */
export function captureChanges(options: ChangeSourceOptions): () => void {
  const { registry, database, entities, onChanges, onError } = options;
  const stop: (() => void)[] = [];
  if (database !== undefined) {
    stop.push(
      database.changes.subscribe(
        (records) => {
          const primaryKeys = new Map<string, readonly string[]>();
          for (const model of publishedModels(registry)) {
            const spec = modelDefinition(model)?.spec;
            if (spec !== undefined) primaryKeys.set(spec.table, spec.primaryKey);
          }
          onChanges(records.map((record) => changeOf(record, primaryKeys)));
        },
        { models: () => publishedModels(registry), onError },
      ),
    );
  }
  if (entities !== undefined) {
    stop.push(
      entities.liveCapture.listen(onChanges, {
        targets: () => publishedModels(registry),
        onError,
      }),
    );
  }
  return () => {
    for (const end of stop) end();
  };
}
