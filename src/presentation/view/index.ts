/**
 * Presentation view layer: front-end agnostic run state model and event reducer.
 *
 * This module is the single stable boundary between the runtime event stream and
 * every presentation surface (terminal TUI, desktop, mobile). It contains no terminal
 * escape codes, no DOM and no core runtime imports — only plain data transforms.
 *
 * Consumers must import from this barrel only; deep paths are module-internal.
 */
export * from './view-model.js';
export * from './raw-event.js';
export * from './reduce.js';
export { hydrateFromState } from './state.js';
export { historyBeforeSeq, prependChatHistory } from './history.js';
export { getTeamThroughput, TEAM_TPS_WINDOW_MS, type TeamThroughput } from './throughput.js';
export { Store, type Snapshot } from './store.js';
export {
  buildForest,
  subtreeTokens,
  subtreeCost,
  subtreeCostKnown,
  traceWaitChain,
  memberAuthorityFlags,
  type TreeNode,
  type TreeFilter,
  type WaitChainInfo,
} from './topology.js';
