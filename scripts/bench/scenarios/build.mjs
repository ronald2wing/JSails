/**
 * Build scenarios. `cold-build-<n>-pages` builds, from nothing (no `dist/`, no
 * `.jsails/`, no client bundle), a project of `n` pages that each import a
 * module of their own and one they share, `n` API routes, a client entry with
 * a lazy chunk, and a stylesheet, through `@jsails/dev`'s `runBuild`: the build
 * child `jsails build` runs, both environments, from process start to exit.
 * Timing only (`--timing`, `buildTimings` in `index.mjs`): what a build takes
 * is the machine's, so it is recorded and printed, never gated.
 */

function project(count) {
  const files = {
    'jsails.app.js': 'export default {};\n',
    'shared/format.ts':
      'export const format = (value: number): string => value.toLocaleString("en");\n',
    'client/main.tsx': [
      "import './main.css';",
      'const late = () => import("./late.ts");',
      'document.title = format(document.links.length);',
      'document.addEventListener("click", () => late());',
      '',
    ].join('\n'),
    'client/late.ts': 'export const late = format(1);\n',
    'client/main.css': '.page { margin: 0 auto; }\n',
  };
  for (let index = 0; index < count; index += 1) {
    files[`pages/p${index}.tsx`] =
      `export default function Page${index}() {\n` +
      `  return <p class="page">{format(${index})} {part${index}()}</p>;\n}\n`;
    files[`shared/part${index}.ts`] =
      `export const part${index} = (): string => 'part ${index}';\n`;
    files[`api/r${index}.ts`] =
      `export const GET = (): Response => Response.json({ route: ${index} });\n`;
  }
  return files;
}

const cold = (count) => ({
  name: `cold-build-${count}-pages`,
  kind: 'build',
  files: project(count),
  // Every source above, the generated manifest and bare-name modules aside.
  modules: Object.keys(project(count)).filter((path) => /\.(?:ts|tsx)$/.test(path)).length,
});

export const scenarios = [cold(40)];
