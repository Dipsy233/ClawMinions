import type { PluginUiContribution, ResourceStatusSummary } from '../../types/bridge';

export type ExtensionsTab = 'plugins' | 'mcp' | 'skills';

export function collectSlotContributions(
  resources: ResourceStatusSummary | null,
  slot: 'extensions-header' | 'workbench-badge',
): PluginUiContribution[] {
  const plugins = resources?.plugins ?? [];
  const out: PluginUiContribution[] = [];
  for (const pl of plugins) {
    if (!pl.enabled || !Array.isArray(pl.uiContributions)) continue;
    for (const item of pl.uiContributions) {
      if (item.kind !== 'theme' && item.slot === slot) {
        out.push(item);
      }
    }
  }
  return out;
}
