/**
 * The model projects whose registry the build must keep emitting as the
 * `build:meta` registry did: the model of the saas starter, read from its
 * template, the model `jsails make:model` writes, and the shapes the extractor
 * fixtures cover, gathered into app trees.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** One project: file path to source. */
export type ModelProject = Readonly<Record<string, string>>;

const STARTER_MODEL = fileURLToPath(
  new URL('../../../../../core/templates/starter-web/models/project.ts.template', import.meta.url),
);

/** The tree of the saas starter's models. */
function saasStarter(): ModelProject {
  return { 'models/project.ts': readFileSync(STARTER_MODEL, 'utf8') };
}

/** What `jsails make:model blog-post` writes. */
const MAKE_MODEL: ModelProject = {
  'models/blog-post.ts': `import { ApplicationRecord, type ModelOptions } from '@jsails/database';
import { column } from '@jsails/database/model';

export class BlogPost extends ApplicationRecord {
  declare id: number;
  declare name: string;

  static readonly model = {
    columns: { name: column.string(120) },
  } satisfies ModelOptions<BlogPost>;
}
`,
};

/** Every inferred kind, null in each spelling, enums, and what the options change. */
const COLUMNS: ModelProject = {
  'models/post.ts': `import { ApplicationRecord, type ModelOptions } from '@jsails/database';
import { attachment, column } from '@jsails/database/model';

interface Meta {
  readonly words: number;
}

export class Post extends ApplicationRecord {
  static readonly model = {
    table: 'legacy_posts',
    columns: {
      body: column.text(),
      meta: column.json<Meta>(),
      tags: column.json(),
      both: column.json(),
    },
    attachments: { cover: attachment.one() },
  } satisfies ModelOptions<Post>;

  static count = 0;
  #cache = 1;

  declare id: number;
  declare title: string;
  declare views: number;
  declare size: bigint;
  declare published: boolean;
  declare publishedAt: Date;
  declare digest: Uint8Array;
  declare subtitle: string | null;
  declare archivedAt: null | Date;
  declare rank: (number | null);
  declare status: 'draft' | 'live';
  declare kind: 'x';
  declare maybe: 'a' | null;
  declare body: string;
  declare meta: Meta;
  declare tags: string[] | null;
  declare both: (Meta | null);
  declare cover: unknown;

  get label(): string {
    return String(this.#cache);
  }
}
`,
};

/** Relations both ways, a tree of one model, a relation the options replace, and exports. */
const RELATIONS: ModelProject = {
  'models/author.ts': `import { ApplicationRecord, type Relation } from '@jsails/database';

export class Author extends ApplicationRecord {
  declare name: string;
  declare posts: Relation<Article[]>;
  declare drafts: Relation<readonly Article[]>;
}
`,
  'models/article.ts': `import { ApplicationRecord, type ModelOptions, type Relation } from '@jsails/database';

export class Article extends ApplicationRecord {
  static readonly model = {
    table: 'articles',
    relations: { comments: { inverse: 'article' } },
  } satisfies ModelOptions<Article>;

  declare title: string;
  declare author: Relation<Author>;
  declare editor: Relation<Author | null>;
  declare comments: Relation<Array<Remark>>;
}
`,
  'models/remark.ts': `import { ApplicationRecord, type Relation } from '@jsails/database';

class Remark extends ApplicationRecord {
  declare body: string;
  declare article: Relation<Article>;
}

export default Remark;
`,
  'models/node.ts': `import { ApplicationRecord, type ModelOptions, type Relation } from '@jsails/database';
import { hasMany } from '@jsails/database/model';

export class Node extends ApplicationRecord {
  static readonly model = {
    relations: { children: hasMany(() => Node, 'parent') },
  } satisfies ModelOptions<Node>;

  declare label: string;
  declare parent: Relation<Node | null>;
  declare children: Relation<Node[]>;
}
`,
  'models/account.ts': `import { ApplicationRecord, type Relation } from '@jsails/database';
import { column } from '@jsails/database/model';

export class Account extends ApplicationRecord {
  static readonly model = { table: 'accounts', columns: { notes: column.text() } };
  declare email: string;
  declare age: number | null;
  declare notes: string;
  declare owner: Relation<Holder | null>;
}

class Holder extends ApplicationRecord {
  declare accounts: Relation<Account[]>;
}

export { Holder as Owner };
`,
};

/** Models a module defines itself, beside inferred ones. */
const DEFINED: ModelProject = {
  'models/tags.ts': `import { ApplicationRecord } from '@jsails/database';
import { defineModel, defineTable } from '@jsails/database/model';

export class Tag extends ApplicationRecord {
  declare name: string;
}

export const Tagging = defineTable({ table: 'post_tags', columns: {} });

export class Ledger {
  declare id: number;
}
defineModel(Ledger, { table: 'ledgers', columns: {} });

export const Order = defineModel(class Order extends ApplicationRecord {}, { table: 'ord' });
`,
  'models/shapes.ts': 'export interface Shape {\n  readonly sides: number;\n}\n',
};

/** Every project of the corpus, by name. */
export function modelProjects(): Readonly<Record<string, ModelProject>> {
  return {
    'saas-starter': saasStarter(),
    'make-model': MAKE_MODEL,
    columns: COLUMNS,
    relations: RELATIONS,
    defined: DEFINED,
    'no-models': { 'models/shapes.ts': DEFINED['models/shapes.ts'] ?? '' },
  };
}
