/**
 * Doc comments in the repo tooling (`scripts/`, `website/scripts/`, `eslint/`)
 * document something.
 *
 * `jsails/no-orphan-doc-comment`: a doc comment is not followed by another one
 * with nothing in between. The first of the two lost its declaration (moved or
 * removed without it), so it describes code that is not there. A module header,
 * which is the first comment of its file, and a comment that is itself a
 * declaration (`@typedef`, `@callback`) stand on their own.
 */

const TOOLING = ['scripts/**/*.mjs', 'website/scripts/**/*.mjs', 'eslint/**/*.mjs'];

const STANDALONE = /@(?:typedef|callback)\b/;

const MESSAGE =
  'This doc comment documents nothing: another one follows it. Remove it, or put its declaration back below it.';

function isDocComment(comment) {
  return comment.type === 'Block' && comment.value.startsWith('*');
}

export const rules = {
  'no-orphan-doc-comment': {
    meta: { type: 'problem', schema: [], docs: { description: MESSAGE } },
    create: (context) => ({
      Program() {
        const { sourceCode } = context;
        for (const comment of sourceCode.getAllComments()) {
          if (!isDocComment(comment) || STANDALONE.test(comment.value)) continue;
          const before = sourceCode.getTokenBefore(comment, { includeComments: true });
          const isHeader = before === null || before.type === 'Shebang';
          const after = sourceCode.getTokenAfter(comment, { includeComments: true });
          if (isHeader || after === null || !isDocComment(after)) continue;
          context.report({ loc: comment.loc, message: MESSAGE });
        }
      },
    }),
  },
};

export default [{ files: TOOLING, rules: { 'jsails/no-orphan-doc-comment': 'error' } }];
