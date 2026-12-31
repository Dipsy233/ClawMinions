import type {
  ClawPluginAPI,
  PluginUiActionContribution,
  PluginUiCardContribution,
  PluginUiContribution,
  PluginUiSlot,
  PluginUiThemeContribution,
} from './types.js';

const VALID_UI_SLOTS = new Set<PluginUiSlot>(['plugin-detail', 'extensions-header', 'workbench-badge']);
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

function normalizeUiCard(pluginId: string, card: Omit<PluginUiCardContribution, 'pluginId' | 'kind'>): PluginUiCardContribution {
  const id = typeof card.id === 'string' ? card.id.trim() : '';
  const title = typeof card.title === 'string' ? card.title.trim() : '';
  if (!id) throw new Error('UI card contribution requires a non-empty id');
  if (!title) throw new Error(`UI card "${id}" requires a non-empty title`);
  if (!VALID_UI_SLOTS.has(card.slot)) {
    throw new Error(`UI card "${id}" has unsupported slot "${String(card.slot)}"`);
  }
  const items = Array.isArray(card.items)
    ? card.items
        .filter(i => i && typeof i.label === 'string' && typeof i.value === 'string')
        .map(i => ({ label: i.label, value: i.value }))
    : undefined;
  return {
    id,
    pluginId,
    kind: 'card',
    slot: card.slot,
    title,
    ...(typeof card.description === 'string' && card.description.trim() ? { description: card.description.trim() } : {}),
    ...(typeof card.badge === 'string' && card.badge.trim() ? { badge: card.badge.trim() } : {}),
    ...(card.tone === 'default' || card.tone === 'success' || card.tone === 'warning' || card.tone === 'error'
      ? { tone: card.tone }
      : {}),
    ...(items?.length ? { items } : {}),
  };
}

function normalizeUiAction(pluginId: string, action: Omit<PluginUiActionContribution, 'pluginId' | 'kind'>): PluginUiActionContribution {
  const id = typeof action.id === 'string' ? action.id.trim() : '';
  const label = typeof action.label === 'string' ? action.label.trim() : '';
  const command = typeof action.command === 'string' ? action.command.trim().replace(/^\/+/, '') : '';
  if (!id) throw new Error('UI action contribution requires a non-empty id');
  if (!label) throw new Error(`UI action "${id}" requires a non-empty label`);
  if (!command) throw new Error(`UI action "${id}" requires a non-empty command`);
  if (!VALID_UI_SLOTS.has(action.slot)) {
    throw new Error(`UI action "${id}" has unsupported slot "${String(action.slot)}"`);
  }
  return {
    id,
    pluginId,
    kind: 'action',
    slot: action.slot,
    label,
    command,
    ...(typeof action.description === 'string' && action.description.trim() ? { description: action.description.trim() } : {}),
    ...(typeof action.defaultArgs === 'string' ? { defaultArgs: action.defaultArgs } : {}),
    ...(action.confirm === true ? { confirm: true } : {}),
  };
}

function normalizeUiTheme(pluginId: string, theme: Omit<PluginUiThemeContribution, 'pluginId' | 'kind'>): PluginUiThemeContribution {
  const id = typeof theme.id === 'string' ? theme.id.trim() : '';
  const label = typeof theme.label === 'string' ? theme.label.trim() : '';
  const accent = typeof theme.accent === 'string' ? theme.accent.trim() : '';
  if (!id) throw new Error('UI theme contribution requires a non-empty id');
  if (!label) throw new Error(`UI theme "${id}" requires a non-empty label`);
  if (!HEX_COLOR_RE.test(accent)) {
    throw new Error(`UI theme "${id}" accent must be a valid hex color (e.g. #0ea5e9)`);
  }
  return {
    id,
    pluginId,
    kind: 'theme',
    label,
    accent,
    ...(typeof theme.description === 'string' && theme.description.trim() ? { description: theme.description.trim() } : {}),
  };
}

type PluginUiApi = Pick<ClawPluginAPI, 'addUiCard' | 'addUiAction' | 'addUiTheme' | 'contributeUi'>;

/** Normalize plugin-provided presentation data before passing it to the registry. */
export function createPluginUiApi(pluginId: string, publish: (item: PluginUiContribution) => void): PluginUiApi {
  return {
    addUiCard: card => publish(normalizeUiCard(pluginId, card)),
    addUiAction: action => publish(normalizeUiAction(pluginId, action)),
    addUiTheme: theme => publish(normalizeUiTheme(pluginId, theme)),
    contributeUi: contribution => {
      if (!contribution || typeof contribution !== 'object') {
        throw new Error('contributeUi expects a valid UI contribution object');
      }
      switch (contribution.kind) {
        case 'card': return publish(normalizeUiCard(pluginId, contribution));
        case 'action': return publish(normalizeUiAction(pluginId, contribution));
        case 'theme': return publish(normalizeUiTheme(pluginId, contribution));
        default: throw new Error(`Unsupported UI contribution kind "${String((contribution as { kind?: unknown }).kind)}"`);
      }
    },
  };
}
