/**
 * The inline seed the load-more island paginates.
 *
 * Plain data with no Node built-ins, under `shared/`: the page passes
 * `LOAD_MORE_SEED` to the island as a prop, so it crosses to the browser as
 * the island's JSON props, and the type is what the island declares.
 */

/** One demo entry. Plain data so it survives JSON serialization. */
export interface DemoEntry {
  readonly id: number;
  readonly title: string;
}

/** The inline seed: 24 entries, four pages of six. */
export const LOAD_MORE_SEED: readonly DemoEntry[] = [
  { id: 1, title: 'A small, typed beginning' },
  { id: 2, title: 'Why the static export stays boring' },
  { id: 3, title: 'Content collections without a database' },
  { id: 4, title: 'One island, one job' },
  { id: 5, title: 'Pagination as plain data' },
  { id: 6, title: 'The pager is just attributes' },
  { id: 7, title: 'Intersection observers, once' },
  { id: 8, title: 'State that never leaves the page' },
  { id: 9, title: 'Hydration without a framework tax' },
  { id: 10, title: 'Typed props at the island boundary' },
  { id: 11, title: 'A seed you can read in the source' },
  { id: 12, title: 'Six entries per page' },
  { id: 13, title: 'Previous, next, and load more' },
  { id: 14, title: 'No fetch, no router, no server' },
  { id: 15, title: 'The same recipe as a server component' },
  { id: 16, title: 'Markers instead of callbacks' },
  { id: 17, title: 'Re-arming the sentinel' },
  { id: 18, title: 'A page that resets on reload' },
  { id: 19, title: 'Small state, small surface' },
  { id: 20, title: 'Progressive enhancement by default' },
  { id: 21, title: 'The last page has no sentinel' },
  { id: 22, title: 'Reading the seed defensively' },
  { id: 23, title: 'One component, two renderers' },
  { id: 24, title: 'Done, and still static' },
];
