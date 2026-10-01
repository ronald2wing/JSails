/**
 * What the `.jsails` compiler reads of the framework: the authoring
 * conventions (kinds, island ids, the component folder rule), the template
 * directive table and the scope walker, which core keeps because its client
 * runtime and its import injection read them too.
 *
 * They come from the build toolkit (`jsails/build`), loaded once when the
 * compiler is first imported. The compiler is itself imported only when a
 * build, a sync or a command meets a `.jsails` file, so an app without one
 * never loads the toolkit through it.
 */

import { loadBuildToolkit, type BuildToolkit } from 'jsails/build';

export type { DirectiveSpec, FreeReference, SfcFolderRole, SfcKind } from 'jsails/build';
export { ISLAND_STYLE } from 'jsails/view';

const toolkit: BuildToolkit = await loadBuildToolkit();

export const sfcKind: BuildToolkit['sfcKind'] = toolkit.sfcKind;
export const SFC_KINDS: BuildToolkit['SFC_KINDS'] = toolkit.SFC_KINDS;
export const pascalCase: BuildToolkit['pascalCase'] = toolkit.pascalCase;
export const camelCase: BuildToolkit['camelCase'] = toolkit.camelCase;
export const islandIdFor: BuildToolkit['islandIdFor'] = toolkit.islandIdFor;
export const islandPathIsId: BuildToolkit['islandPathIsId'] = toolkit.islandPathIsId;
export const isIslandId: BuildToolkit['isIslandId'] = toolkit.isIslandId;
export const directiveSpec: BuildToolkit['directiveSpec'] = toolkit.directiveSpec;
export const directiveAllowedIn: BuildToolkit['directiveAllowedIn'] = toolkit.directiveAllowedIn;
export const EVENT_MODIFIERS: BuildToolkit['EVENT_MODIFIERS'] = toolkit.EVENT_MODIFIERS;
export const HYDRATE_TRIGGERS: BuildToolkit['HYDRATE_TRIGGERS'] = toolkit.HYDRATE_TRIGGERS;
export const REMOVED_DIRECTIVES: BuildToolkit['REMOVED_DIRECTIVES'] = toolkit.REMOVED_DIRECTIVES;
export const REMOVED_DIRECTIVE_PREFIXES: BuildToolkit['REMOVED_DIRECTIVE_PREFIXES'] =
  toolkit.REMOVED_DIRECTIVE_PREFIXES;
export const collectFreeReferences: BuildToolkit['collectFreeReferences'] =
  toolkit.collectFreeReferences;
export const SFC_FOLDER_SUFFIXES: BuildToolkit['SFC_FOLDER_SUFFIXES'] = toolkit.SFC_FOLDER_SUFFIXES;
export const sfcFolderMember: BuildToolkit['sfcFolderMember'] = toolkit.sfcFolderMember;
export const toPosixId: BuildToolkit['toPosixId'] = toolkit.toPosixId;
