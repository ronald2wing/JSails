/**
 * The source of a database config module for tests that only describe one: a
 * schema config whose `describe` returns the given tables and whose other
 * commands throw. A real `defineSchemaConfig()` config belongs to
 * `@jsails/database`, which core's tests do not load.
 */

/** A described table, with one `id` column. */
export function describedTable(name: string): object {
  return {
    name,
    columns: [{ name: 'id', type: 'integer', nullable: false, primaryKey: true }],
    indexes: [],
    foreignKeys: [],
  };
}

/** A config module declaring `tables`; `onDescribe` is code its `describe` runs first. */
export function schemaConfigSource(tables: readonly object[], onDescribe = ''): string {
  return `const unused = () => { throw new Error('not part of this test'); };
export default {
  [Symbol.for('jsails.database.schema-config')]: {
    ...Object.fromEntries(
      ['db:push', 'db:diff', 'db:encrypt', 'open', 'seed', 'openSchema', 'testTarget', 'prepareTest']
        .map((name) => [name, unused]),
    ),
    async describe() {
      ${onDescribe}
      return { dialect: 'sqlite', tables: ${JSON.stringify(tables)} };
    },
  },
};
`;
}
