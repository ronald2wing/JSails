/**
 * The pieces of core's runtime and test kit that the conformance tests of
 * compiled `.jsails` modules read and no public subpath exposes: the island
 * manager they hydrate with, the fixture route sources they serve compiled
 * files through, the live-component lane matrix, and the generator template
 * a component folder is split from.
 *
 * They are core's own compiled modules, imported from the checkout's
 * `core/dist` (core builds before this package), so each is the same module
 * instance the `jsails` package resolves to. The types are read from the
 * same files' declarations.
 */

type ClientIslands = typeof import('../../../../core/dist/src/client/islands.js');
type ViewIsland = typeof import('../../../../core/dist/src/view/island.js');
type IslandProps = typeof import('../../../../core/dist/src/view/island-props.js');
type MakeTemplates = typeof import('../../../../core/dist/src/cli/commands/make-templates.js');
type RouteSources = typeof import('../../../../core/dist/test/fixtures/route-sources.js');
type LaneCalls = typeof import('../../../../core/dist/test/server-components/lane-calls.js');
type LaneMatrix = typeof import('../../../../core/dist/test/server-components/lane-matrix.js');

export type { JsailsDocument } from '../../../../core/dist/src/client/islands.js';
export type { LaneBody } from '../../../../core/dist/test/server-components/lane-calls.js';
export type { GateHooks } from '../../../../core/dist/test/server-components/lane-matrix.js';

/** Core's build output, from this module's place in this package's `dist/`. */
const CORE_DIST = new URL('../../../../../core/dist/', import.meta.url);

async function core<T>(path: string): Promise<T> {
  return (await import(new URL(path, CORE_DIST).href)) as T;
}

const [clientIslands, viewIsland, islandProps, makeTemplates, routeSources, laneCalls, laneMatrix] =
  await Promise.all([
    core<ClientIslands>('src/client/islands.js'),
    core<ViewIsland>('src/view/island.js'),
    core<IslandProps>('src/view/island-props.js'),
    core<MakeTemplates>('src/cli/commands/make-templates.js'),
    core<RouteSources>('test/fixtures/route-sources.js'),
    core<LaneCalls>('test/server-components/lane-calls.js'),
    core<LaneMatrix>('test/server-components/lane-matrix.js'),
  ]);

export const createIslandRegistry: ClientIslands['createIslandRegistry'] =
  clientIslands.createIslandRegistry;
export const IslandManagerImpl: ClientIslands['IslandManagerImpl'] =
  clientIslands.IslandManagerImpl;
export const islandTree: ViewIsland['islandTree'] = viewIsland.islandTree;
export const decodeIslandProps: IslandProps['decodeIslandProps'] = islandProps.decodeIslandProps;
export const renderSfcTemplate: MakeTemplates['renderSfcTemplate'] =
  makeTemplates.renderSfcTemplate;
export const fixtureProject: RouteSources['fixtureProject'] = routeSources.fixtureProject;
export const fixtureRoutes: RouteSources['fixtureRoutes'] = routeSources.fixtureRoutes;
export const updateBody: LaneCalls['updateBody'] = laneCalls.updateBody;
export const describeLaneMatrix: LaneMatrix['describeLaneMatrix'] = laneMatrix.describeLaneMatrix;
