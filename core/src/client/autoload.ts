/** The bare names of client code: the Preact and signals hooks. */

import { autoloadNames, type AutoloadName } from '../contracts/autoload.js';

export const CLIENT_AUTOLOAD: readonly AutoloadName[] = Object.freeze([
  ...autoloadNames('preact/hooks', 'both', [
    'useCallback',
    'useContext',
    'useDebugValue',
    'useEffect',
    'useErrorBoundary',
    'useId',
    'useImperativeHandle',
    'useLayoutEffect',
    'useMemo',
    'useReducer',
    'useRef',
    'useState',
  ]),
  ...autoloadNames('@preact/signals', 'both', [
    'useComputed',
    'useModel',
    'useSignal',
    'useSignalEffect',
  ]),
]);
