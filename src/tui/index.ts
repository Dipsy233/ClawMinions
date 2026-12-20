import type { ClawPlugin, CliRuntimeBridge, CliTuiHost } from '../host/index.js';
import { Store } from '../shared/view/index.js';
import { BridgeSource } from './source/bridge-source.js';
import { loadOptionalPrices, resolveWatchRunDir, TelemetrySource } from './source/telemetry-source.js';
import { MockSource } from './source/mock-source.js';
import type { RunSource } from './source/types.js';
import { loadUserSkinConfig, mergeSkinLayers, resolveSkin } from './skin/loader.js';
import type { CharsetMode, UserSkinConfig } from './skin/types.js';
import { createStyler } from './term/ansi.js';
import { runTuiApp } from './ui/controller.js';
import { renderInlineTranscript, runInlineApp } from './ui/inline.js';
import type { UiSkin, UiLayout } from './skin/types.js';
import { renderTopBar, type PanelId } from './ui/top-bar.js';
import { renderSquadStrip } from './ui/format.js';
import { renderChatPanel, SIDEBAR_MIN_WIDTH } from './ui/chat-panel.js';
import { renderTreePanel } from './ui/tree-panel.js';
import { renderStatsPanel } from './ui/stats-panel.js';
import { DiffCache, renderDiffPanel } from './ui/diff-panel.js';
import { renderExitReceipt } from './ui/receipt.js';
import { buildForest, flattenForest } from './model/tree.js';

export {
  buildForest,
  flattenForest,
  memberAuthorityFlags,
  subtreeCost,
  subtreeCostKnown,
  subtreeTokens,
  traceWaitChain,
  type FlatTreeRow,
  type TreeFilter,
  type TreeNode,
  type WaitChainInfo,
} from './model/tree.js';
export type {
  AuthoritySeals,
  AvatarBadge,
  AvatarContext,
  AvatarProvider,
  BuiltinThemeName,
  CharsetMode,
  GlyphSet,
  ThemePalette,
  UiBehaviorConfig,
  UiLayout,
  UiSkin,
  UserSkinConfig,
} from './skin/types.js';
export {
  buildWords, parseLanguage, parseStyle, tr, WORD_PACKS, ALL_WORD_KEYS,
  type Language, type WordKey, type WordStyle, type Words,
} from './i18n/words.js';
export {
  detectDroppedImagePath,
  formatAttachmentBytes,
  formatAttachmentChip,
  formatAttachmentChipsLine,
  normalizeDroppedImagePath,
  readClipboardImage,
  renderInlineItem,
  renderInlineTranscript,
  renderLiveRegion,
  SLASH_COMMANDS,
  stageClipboardAttachment,
  suggestCommands,
} from './ui/inline.js';
export { renderMarkdownLines } from './ui/markdown.js';
export {
  ASCII_GLYPHS,
  BUILTIN_THEMES,
  DEFAULT_ASCII_FACES,
  DEFAULT_BEHAVIOR,
  DEFAULT_KAOMOJI_FACES,
  NONE_AVATAR_PROVIDER,
  UNICODE_GLYPHS,
  createClawAvatarProvider,
  createKaomojiAvatarProvider,
  createMinimalAvatarProvider,
  listThemeNames,
  lookupTheme,
  registerTheme,
  type KaomojiOptions,
} from './skin/presets.js';
export { detectCharset, loadUserSkinConfig, mergeSkinLayers, resolveSkin, saveUserPreference, withWords } from './skin/loader.js';
// Re-exported from the shared view layer so existing `@clawminions/tui` consumers keep working.
export {
  getTeamThroughput,
  hasCachedPrice,
  hasModelPrice,
  hydrateFromState,
  isMemberCacheSavedKnown,
  isMemberCostKnown,
  isRunCacheSavedKnown,
  isRunCostKnown,
  parseAttachments,
  reduce,
  Store,
  summarizeToolArgs,
  syncPricingView,
  type AttachmentView,
  type ModelPrice,
  type Prices,
  type RawEvent,
  type RawUsage,
} from '../shared/view/index.js';
export { createStyler, detectColorDepth, Styler } from './term/ansi.js';
export { joinColumns, padLeft, padRight, stripAnsi, truncateAnsi, visWidth, wrapAnsi } from './term/width.js';

/**
 * Built-in zero-dependency TUI host attached automatically on interactive TTY runs.
 */
export async function launchCliTui(
  bridge: CliRuntimeBridge,
  skinOverrides?: UserSkinConfig,
): Promise<void> {
  const loaded = await loadUserSkinConfig({
    workspace: bridge.workspace,
    inlineConfig: bridge.uiConfig,
  });
  const merged = mergeSkinLayers([loaded, skinOverrides]);
  const skin = resolveSkin(merged);
  const source = new BridgeSource(bridge);
  const store = new Store(source.prices, 50);
  await runLayout(store, source, skin);
}

async function runLayout(store: Store, source: RunSource, skin: UiSkin): Promise<void> {
  if (skin.behavior.layout === 'dashboard') await runTuiApp({ store, source, initialSkin: skin });
  else await runInlineApp({ store, source, initialSkin: skin });
}

/**
 * Create a ClawPlugin that mounts a customized TUI skin (e.g. custom AvatarProvider or ThemePalette).
 */
export function createTuiPlugin(skinOverrides?: UserSkinConfig): ClawPlugin {
  const host: CliTuiHost = bridge => launchCliTui(bridge, skinOverrides);
  return {
    name: 'clawminions-tui',
    setup(api) {
      api.setTuiHost(host);
    },
  };
}

export interface WatchTuiOptions {
  target?: string;
  workspace: string;
  skinArg?: string;
  avatarOverride?: string;
  charsetOverride?: CharsetMode;
  noBell?: boolean;
  speed?: number;
  dumpPanel?: PanelId | 'receipt' | 'inline';
  layout?: UiLayout;
}

/**
 * Watch a live/historical `.clawminions/runs/<runId>` directory or run the built-in `"mock"` showcase.
 */
export async function watchRunTui(options: WatchTuiOptions): Promise<void> {
  const skinCfg = await loadUserSkinConfig({
    workspace: options.workspace,
    skinArg: options.skinArg,
    avatarOverride: options.avatarOverride,
    charsetOverride: options.charsetOverride,
    noBell: options.noBell,
    layout: options.layout,
  });

  const isMock = options.target === 'mock';
  const source: RunSource = isMock
    ? new MockSource({
        speed: options.dumpPanel ? 200 : (options.speed ?? 1),
        autoReply: Boolean(options.dumpPanel) || !process.stdin.isTTY,
        workspace: options.workspace,
      })
    : new TelemetrySource(
        await resolveWatchRunDir(options.target, options.workspace),
        options.workspace,
        await loadOptionalPrices(options.workspace),
      );

  if (options.dumpPanel) {
    const skin = resolveSkin(skinCfg);
    const styler = createStyler(skin);
    const store = new Store(source.prices ?? {}, 10);
    if (source instanceof MockSource) {
      await new Promise<void>(done => {
        void source.start(e => {
          store.apply(e);
          if (e.type === 'runtime.complete' || e.type === 'runtime.stop') {
            source.stop();
            done();
          }
        });
      });
    } else {
      await source.start(store.apply, store.hydrate);
      source.stop();
    }
    store.flush();
    const v = store.getSnapshot().view;
    if (options.dumpPanel === 'inline') {
      const width = Math.max(80, process.stdout.columns ?? 112);
      process.stdout.write(renderInlineTranscript(v, skin, styler, width, source.workspace).join('\n') + '\n');
      return;
    }
    if (options.dumpPanel === 'receipt') {
      process.stdout.write(renderExitReceipt(v, skin, styler, { sourceLabel: source.label, hosted: false }));
      return;
    }
    const cols = Math.max(96, process.stdout.columns ?? 112);
    const bodyH = 22;
    const lines: string[] = [renderTopBar(v, options.dumpPanel, skin, styler, 0, cols, source.workspace)];
    if (options.dumpPanel !== 'chat' || cols < SIDEBAR_MIN_WIDTH) {
      lines.push(renderSquadStrip(v, skin, styler, 0, cols));
    }
    lines.push(styler.fg('border', '─'.repeat(cols)));
    if (options.dumpPanel === 'chat') {
      lines.push(...renderChatPanel(v, 'root', 0, skin.behavior.defaultSort, true, skin, styler, 0, cols, bodyH).lines);
    } else if (options.dumpPanel === 'tree') {
      const rows = flattenForest(buildForest(v), new Set(), skin.glyphs, 'all');
      lines.push(...renderTreePanel(v, rows, Math.min(2, rows.length - 1), new Set(), false, 'all', skin, styler, 0, cols, bodyH));
    } else if (options.dumpPanel === 'stats') {
      lines.push(...renderStatsPanel(v, skin, styler, cols, bodyH));
    } else {
      lines.push(...renderDiffPanel(v, source.workspace, new DiffCache(), 0, 0, () => {}, skin, styler, cols, bodyH).lines);
    }
    process.stdout.write(lines.join('\n') + '\n');
    return;
  }

  const skin = resolveSkin(skinCfg);
  const store = new Store(source.prices ?? {});
  await runLayout(store, source, skin);
}
