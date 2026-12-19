import type { AttachmentRef } from '../../core/types/index.js';
import type { RecentRunSummary } from '../../config/types.js';
import type { Store } from '../../shared/view/store.js';
import type { RunSource } from '../source/types.js';
import type { UiSkin } from '../skin/types.js';
import { listThemeNames, lookupTheme } from '../skin/presets.js';
import { withWords, type saveUserPreference } from '../skin/loader.js';
import type { Styler } from '../term/ansi.js';
import type { WordKey } from '../i18n/words.js';
import { parseLanguage, parseStyle } from '../i18n/words.js';
import { t } from './format.js';
import type { PanelId } from './top-bar.js';
import { nextThemeName } from './controller.js';
import { renderHelp } from './inline-render.js';
import { findCommand } from './inline-suggestions.js';
import { formatAttachmentChip, normalizeDroppedImagePath, stageClipboardAttachment } from './attachments.js';
import { APP_VERSION, GITHUB_REPO_URL, checkForUpdates } from '../../shared/update.js';

export interface InlineCommandHost {
  source: RunSource;
  store: Store;
  readonly skin: UiSkin;
  readonly st: Styler;
  readonly recentRuns: readonly RecentRunSummary[];
  readonly pendingAttachments: readonly AttachmentRef[];
  addPendingAttachment(att: AttachmentRef): void;
  clearPendingAttachments(): void;
  pasteClipboardAttachment?(): Promise<void>;
  setSkin(skin: UiSkin): void;
  note(what: WordKey, value: string): void;
  save(patch: Parameters<typeof saveUserPreference>[0]): void;
  pushInfoLines(lines: string[]): void;
  showToast(msg: string): void;
  paint(): void;
  dispatchUserPrompt(text: string): void;
  openOverlay(panel: PanelId, conv?: string): Promise<void>;
  resetTranscript(): void;
  invalidateWorkspaceFiles(): void;
  refreshWorkspaceFiles(): void;
  refreshRecentRuns(): void;
  requestExit(): void;
  finish(): void;
}

export async function runSlashCommand(raw: string, host: InlineCommandHost): Promise<void> {
  const { source, store } = host;
  const trimmed = raw.slice(1).trim();
  if (trimmed.toLowerCase().startsWith('skill:')) {
    const rest = trimmed.slice('skill:'.length).trim();
    const sp = rest.indexOf(' ');
    const skillName = sp >= 0 ? rest.slice(0, sp).trim() : rest;
    const taskPart = sp >= 0 ? rest.slice(sp + 1).trim() : '';
    if (!host.source.expandSkillCommand) {
      host.showToast('Skills are not available in read-only mode');
      return;
    }
    try {
      const expanded = await host.source.expandSkillCommand(skillName, taskPart);
      host.dispatchUserPrompt(expanded);
    } catch (err) {
      host.pushInfoLines([`  ${host.st.fg('error', `✗ ${err instanceof Error ? err.message : String(err)}`)}`]);
    }
    return;
  }

  const [head = '', ...rest] = trimmed.split(/\s+/);
  const arg = rest.join(' ').trim();
  const cmd = findCommand(head);
  if (!cmd) {
    const pluginCmd = host.source.listPluginCommands?.().find(
      pc => pc.name.toLowerCase() === head.toLowerCase() || pc.aliases?.some(a => a.toLowerCase() === head.toLowerCase()),
    );
    if (pluginCmd && host.source.runPluginCommand) {
      try {
        const outMsg = await host.source.runPluginCommand(pluginCmd.name, arg, msg => host.pushInfoLines([`  ${host.st.dim('· ' + msg)}`]));
        if (typeof outMsg === 'string' && outMsg.trim()) {
          host.pushInfoLines(outMsg.trim().split('\n').map(l => `  ${host.st.dim(l)}`));
        }
      } catch (err) {
        host.pushInfoLines([`  ${host.st.fg('error', `✗ /${pluginCmd.name}: ${err instanceof Error ? err.message : String(err)}`)}`]);
      }
      return;
    }
    host.showToast(t(host.skin, 'inl.unknown', { c: '/' + head }));
    return;
  }

  switch (cmd.name) {
    case 'attach': {
      if (!host.source.stageAttachment) {
        host.showToast(t(host.skin, 'inl.cannotSend'));
        return;
      }
      if (!arg) {
        if (!host.pendingAttachments.length) {
          host.pushInfoLines([`  ${host.st.dim('· ' + t(host.skin, 'inl.attachEmpty'))}`]);
        } else {
          host.pushInfoLines([
            ...host.pendingAttachments.map((a, idx) => `  ${host.st.fg('brand', formatAttachmentChip(a, idx))} ${host.st.dim(`(${a.uri})`)}`),
            '',
          ]);
        }
        return;
      }
      if (arg.toLowerCase() === 'clear') {
        host.clearPendingAttachments();
        host.pushInfoLines([`  ${host.st.dim('· ' + t(host.skin, 'inl.attachCleared'))}`]);
        return;
      }
      try {
        const cleanPath = normalizeDroppedImagePath(arg);
        const staged = await host.source.stageAttachment({ path: cleanPath });
        host.addPendingAttachment(staged);
        const chip = formatAttachmentChip(staged, host.pendingAttachments.length - 1);
        host.showToast(t(host.skin, 'inl.attached', { chip }));
        host.paint();
      } catch (err) {
        host.pushInfoLines([`  ${host.st.fg('error', `✗ ${err instanceof Error ? err.message : String(err)}`)}`]);
      }
      return;
    }
    case 'paste': {
      if (host.pasteClipboardAttachment) {
        await host.pasteClipboardAttachment();
        return;
      }
      if (!host.source.stageAttachment) {
        host.showToast(t(host.skin, 'inl.cannotSend'));
        return;
      }
      try {
        const staged = await stageClipboardAttachment(input => host.source.stageAttachment!(input));
        if (!staged) {
          host.pushInfoLines([`  ${host.st.dim('· ' + t(host.skin, 'inl.clipEmpty'))}`]);
          return;
        }
        host.addPendingAttachment(staged);
        const chip = formatAttachmentChip(staged, host.pendingAttachments.length - 1);
        host.showToast(t(host.skin, 'inl.attached', { chip }));
        host.paint();
      } catch (err) {
        host.pushInfoLines([`  ${host.st.fg('error', `✗ ${err instanceof Error ? err.message : String(err)}`)}`]);
      }
      return;
    }
    case 'crew': void host.openOverlay('tree'); return;
    case 'stats': void host.openOverlay('stats'); return;
    case 'files': void host.openOverlay('diff'); return;
    case 'group': void host.openOverlay('chat', 'group'); return;
    case 'dashboard': void host.openOverlay('chat', 'root'); return;
    case 'model': {
      if (!host.source.listModelProfiles || !host.source.switchModelProfile) {
        host.showToast(t(host.skin, 'inl.cannotSend'));
        return;
      }
      const profiles = host.source.listModelProfiles();
      if (!arg) {
        const lines = [
          `  ${host.st.bold(t(host.skin, 'what.model'))}:`,
          ...profiles.map(p => {
            const mark = p.active ? host.st.fg('done', '✓ ') : '  ';
            const keyWarn = p.ready ? '' : host.st.fg('retry', ` [missing ${p.missingEnv.join(', ')}]`);
            return `    ${mark}${host.st.fg('brand', p.id)} — ${p.name} (${p.aliases.join(', ')})${keyWarn}`;
          }),
          '',
        ];
        host.pushInfoLines(lines);
        return;
      }
      try {
        const switched = await host.source.switchModelProfile(arg);
        host.store.setPrices(switched.models);
        host.note('what.model', `${switched.id} (${switched.name})`);
        if (!switched.ready) {
          host.pushInfoLines([`  ${host.st.fg('retry', `! Missing env: ${switched.missingEnv.join(', ')}`)}`]);
        } else {
          host.paint();
        }
      } catch (err) {
        host.pushInfoLines([`  ${host.st.fg('error', `✗ ${err instanceof Error ? err.message : String(err)}`)}`]);
      }
      return;
    }
    case 'budget': {
      if (!host.source.getLimitsConfig || !host.source.updateLimitsConfig) {
        host.showToast(t(host.skin, 'inl.cannotSend'));
        return;
      }
      const fmtCap = (n?: number) => !n ? 'unlimited' : n.toLocaleString('en-US');
      if (!arg) {
        const cfg = host.source.getLimitsConfig();
        const lim = cfg.limits ?? {};
        host.pushInfoLines([
          `  ${host.st.bold(t(host.skin, 'what.budget'))}: maxTokens=${fmtCap(lim.maxTokens)} · maxConcurrent=${lim.maxConcurrent ?? 4} · maxMinions=${fmtCap(lim.maxMinions)} · maxTurns=${fmtCap(lim.maxTurns)} · maxSteps=${fmtCap(cfg.maxSteps)} · snapshot=${cfg.snapshot ?? 'noop'}`,
        ]);
        return;
      }
      try {
        if (arg === 'host.save') {
          const saved = await host.source.updateLimitsConfig({}, { persist: true });
          host.note('what.budget', `saved (${fmtCap(saved.limits?.maxTokens)} tok)`);
          host.paint();
          return;
        }
        if (arg.startsWith('concurrent:')) {
          const n = Number(arg.slice('concurrent:'.length));
          const updated = await host.source.updateLimitsConfig({ limits: { maxConcurrent: n } });
          host.note('what.budget', `maxConcurrent = ${updated.limits?.maxConcurrent ?? n}`);
          host.paint();
          return;
        }
        if (arg.startsWith('minions:')) {
          const n = Number(arg.slice('minions:'.length));
          const updated = await host.source.updateLimitsConfig({ limits: { maxMinions: n } });
          host.note('what.budget', `maxMinions = ${fmtCap(updated.limits?.maxMinions ?? n)}`);
          host.paint();
          return;
        }
        if (arg.startsWith('turns:')) {
          const n = Number(arg.slice('turns:'.length));
          const updated = await host.source.updateLimitsConfig({ limits: { maxTurns: n } });
          host.note('what.budget', `maxTurns = ${fmtCap(updated.limits?.maxTurns ?? n)}`);
          host.paint();
          return;
        }
        if (arg.startsWith('steps:')) {
          const n = Number(arg.slice('steps:'.length));
          const updated = await host.source.updateLimitsConfig({ maxSteps: n });
          host.note('what.budget', `maxSteps = ${fmtCap(updated.maxSteps ?? n)}`);
          host.paint();
          return;
        }
        if (arg.startsWith('snapshot:')) {
          const snap = arg.slice('snapshot:'.length).trim();
          const updated = await host.source.updateLimitsConfig({ snapshot: snap });
          host.note('what.budget', `snapshot = ${updated.snapshot}`);
          host.paint();
          return;
        }
        const lowerArg = arg.toLowerCase();
        const cleaned = (lowerArg === 'unlimited' || lowerArg === 'off' || lowerArg === 'none')
          ? 0
          : lowerArg.endsWith('k')
            ? Math.round(Number(arg.slice(0, -1)) * 1000)
            : lowerArg.endsWith('m')
              ? Math.round(Number(arg.slice(0, -1)) * 1_000_000)
              : Number(arg);
        if (!Number.isSafeInteger(cleaned) || cleaned < 0) {
          throw new Error('Expected token integer (0/unlimited or e.g. 500k), concurrent:N, minions:N, turns:N, steps:N, snapshot:git-shadow, or host.save');
        }
        const updated = await host.source.updateLimitsConfig({ limits: { maxTokens: cleaned, warnTokens: cleaned > 0 ? Math.floor(cleaned * 0.8) : 0 } });
        host.note('what.budget', `maxTokens = ${fmtCap(updated.limits?.maxTokens ?? cleaned)}`);
        host.paint();
      } catch (err) {
        host.pushInfoLines([`  ${host.st.fg('error', `✗ ${err instanceof Error ? err.message : String(err)}`)}`]);
      }
      return;
    }
    case 'stop': {
      if (host.store.getSnapshot().view.status === 'running' && host.source.cancelRun) {
        host.source.cancelRun('Stopped by user');
        host.pushInfoLines([`  ${host.st.dim('· ' + t(host.skin, 'inl.stopped'))}`]);
      }
      return;
    }
    case 'new': {
      if (!host.source.startNewSession) { host.showToast(t(host.skin, 'inl.cannotSend')); return; }
      const pending = host.pendingAttachments.length ? [...host.pendingAttachments] : undefined;
      host.clearPendingAttachments();
      host.resetTranscript();
      host.pushInfoLines([`  ${host.st.dim('· ' + t(host.skin, 'inl.newDone'))}`, '']);
      await host.source.startNewSession(arg || undefined, pending);
      host.paint();
      return;
    }
    case 'resume': {
      if (!host.source.switchSessionToRun) { host.showToast(t(host.skin, 'inl.cannotSend')); return; }
      const target = arg || host.recentRuns[0]?.runId || 'latest';
      try {
        host.resetTranscript();
        await host.source.switchSessionToRun(target);
        host.paint();
      } catch (err) {
        host.pushInfoLines([`  ${host.st.fg('error', `✗ ${err instanceof Error ? err.message : String(err)}`)}`]);
      }
      return;
    }
    case 'plugins':
    case 'mcp':
    case 'skills': {
      if (!host.source.getResourceStatus) { host.showToast(t(host.skin, 'inl.cannotSend')); return; }
      const kind = cmd.name === 'plugins' ? 'plugin' : cmd.name === 'mcp' ? 'mcp' : 'skill';
      if (cmd.name === 'plugins' && arg) {
        const parts = arg.split(/\s+/).filter(Boolean);
        const sub = parts[0]?.toLowerCase();
        if (sub === 'info' && parts[1]) {
          const targetId = parts[1];
          const status = host.source.getResourceStatus();
          const plug = status.plugins.find(p => p.id === targetId || p.name.toLowerCase() === targetId.toLowerCase());
          if (!plug) {
            host.pushInfoLines([`  ${host.st.fg('error', `✗ Unknown plugin "${targetId}"`)}`]);
            return;
          }
          const lines: string[] = [
            `  ${host.st.bold(plug.name)} ${host.st.dim(`(${plug.id}${plug.version ? ` v${plug.version}` : ''}, ${plug.source})`)}`,
            `    status: ${plug.status === 'active' ? host.st.fg('done', 'active') : plug.status === 'error' ? host.st.fg('error', 'error') : host.st.dim('disabled')}${plug.loadTimeMs !== undefined ? host.st.dim(` · ${plug.loadTimeMs}ms`) : ''}`,
            `    entry:  ${host.st.dim(plug.entryPath)}`,
          ];
          if (plug.description) lines.push(`    desc:   ${plug.description}`);
          if (plug.author) lines.push(`    author: ${plug.author}`);
          if (plug.tags?.length) lines.push(`    tags:   ${plug.tags.join(', ')}`);
          if (plug.tools.length) lines.push(`    tools:  ${plug.tools.join(', ')}`);
          if (plug.commands.length) lines.push(`    cmds:   ${plug.commands.map(c => '/' + c.name).join(', ')}`);
          if (plug.snapshotModes.length) lines.push(`    snaps:  ${plug.snapshotModes.join(', ')}`);
          if (plug.hooks.length) lines.push(`    hooks:  ${plug.hooks.join(', ')}`);
          if (plug.uiContributions.length) lines.push(`    ui:     ${plug.uiContributions.map(u => `${u.kind}:${u.id}`).join(', ')}`);
          if (plug.hasConfigSchema && host.source.getPluginConfig) {
            try {
              const cfg = await host.source.getPluginConfig(plug.id);
              const fields = cfg.schema?.fields ?? [];
              lines.push(`    config: ${fields.length} field(s)${plug.hasProjectConfig ? ' [project]' : ''}${plug.hasGlobalConfig ? ' [global]' : ''}`);
              for (const f of fields.slice(0, 8)) {
                const rawVal = cfg.effective[f.key];
                const shown = f.secret && rawVal !== undefined && rawVal !== '' ? '••••••••' : JSON.stringify(rawVal);
                lines.push(`      - ${f.key} (${f.type}): ${shown ?? '(unset)'}`);
              }
            } catch { /* ignore config preview error */ }
          }
          if (plug.diagnostics.length) {
            lines.push(`    diagnostics (${plug.diagnostics.length}):`);
            for (const d of plug.diagnostics.slice(-5)) {
              const tag = d.level === 'error' ? host.st.fg('error', 'ERR') : d.level === 'warn' ? host.st.fg('retry', 'WRN') : host.st.dim('INF');
              lines.push(`      ${tag} [${d.stage}] ${d.message}`);
            }
          }
          lines.push('');
          host.pushInfoLines(lines);
          return;
        }
        if (sub === 'new' && parts[1]) {
          if (!host.source.createPluginScaffold) {
            host.showToast(t(host.skin, 'inl.cannotSend'));
            return;
          }
          const newId = parts[1];
          const extra = parts.slice(2);
          let scope: 'global' | 'project' = 'project';
          let template: 'minimal' | 'tool-command' | 'personalize' | 'model-hook' = 'tool-command';
          for (const tok of extra) {
            const lower = tok.toLowerCase();
            if (lower === 'global' || lower === '--global') scope = 'global';
            else if (lower === 'project' || lower === '--project') scope = 'project';
            else if (lower === 'minimal' || lower === 'tool-command' || lower === 'personalize' || lower === 'model-hook') {
              template = lower;
            }
          }
          try {
            const res = await host.source.createPluginScaffold({ id: newId, scope, template });
            host.pushInfoLines([
              `  ${host.st.fg('done', '✓')} Created ${scope} plugin "${res.created.id}" (${template})`,
              `  ${host.st.dim(`· ${res.created.entryPath}`)}`,
              '',
            ]);
          } catch (err) {
            host.pushInfoLines([`  ${host.st.fg('error', `✗ ${err instanceof Error ? err.message : String(err)}`)}`]);
          }
          return;
        }
      }
      if (arg && host.source.toggleResource) {
        try {
          const nextState = await host.source.toggleResource(kind, arg);
          host.pushInfoLines([`  ${host.st.dim(`· ${cmd.name} "${arg}": ${nextState ? 'enabled' : 'disabled'}`)}`]);
        } catch (err) {
          host.pushInfoLines([`  ${host.st.fg('error', `✗ ${err instanceof Error ? err.message : String(err)}`)}`]);
        }
        return;
      }
      const status = host.source.getResourceStatus();
      if (cmd.name === 'plugins') {
        if (!status.plugins.length) {
          host.pushInfoLines([
            `  ${host.st.dim(`· No plugins found in ${status.globalDir ?? '~/.clawminions'}/plugins or .clawminions/plugins`)}`,
            `  ${host.st.dim('· Tip: run /plugins new <id> [tool-command|personalize|model-hook|minimal] [global|project]')}`,
          ]);
        } else {
          host.pushInfoLines([
            `  ${host.st.bold('Plugins')} ${host.st.dim('(/plugins <id> toggle · /plugins info <id> · /plugins new <id>)')}:`,
            ...status.plugins.map(p => {
              const badge = p.status === 'error'
                ? host.st.fg('error', '✗')
                : p.enabled
                  ? host.st.fg('done', '✓')
                  : host.st.dim('○');
              const ver = p.version ? host.st.dim(` v${p.version}`) : '';
              const counts: string[] = [];
              if (p.tools.length) counts.push(`${p.tools.length} tool${p.tools.length > 1 ? 's' : ''}`);
              if (p.commands.length) counts.push(`${p.commands.length} cmd${p.commands.length > 1 ? 's' : ''}`);
              if (p.uiContributions.length) counts.push(`${p.uiContributions.length} ui`);
              const summary = counts.length ? host.st.dim(` [${counts.join(', ')}]`) : '';
              return `    ${badge} ${host.st.fg('brand', p.id)}${ver} (${p.source})${summary} — ${p.description ?? p.entryPath}${p.error ? host.st.fg('error', ` [${p.error}]`) : ''}`;
            }),
            '',
          ]);
        }
      } else if (cmd.name === 'mcp') {
        if (!status.mcp.length) {
          host.pushInfoLines([`  ${host.st.dim(`· No MCP servers configured in ${status.globalDir ?? '~/.clawminions'}/mcp or .clawminions/mcp`)}`]);
        } else {
          host.pushInfoLines([
            `  ${host.st.bold('MCP Servers')}:`,
            ...status.mcp.map(m => {
              const badge = !m.enabled ? host.st.dim('○ off') : m.connected ? host.st.fg('done', `✓ ${m.toolCount} tools`) : host.st.fg('error', '✗ err');
              return `    ${badge}  ${host.st.fg('brand', m.name)} (${m.source})${m.description ? ` — ${m.description}` : ''}${m.error ? host.st.fg('error', ` [${m.error}]`) : ''}`;
            }),
            '',
          ]);
        }
      } else {
        if (!status.skills.length) {
          host.pushInfoLines([`  ${host.st.dim(`· No skills found in ${status.globalDir ?? '~/.clawminions'}/skills or .clawminions/skills`)}`]);
        } else {
          host.pushInfoLines([
            `  ${host.st.bold('Skills')} (use /skill:<name> <task> or let minions load automatically):`,
            ...status.skills.map(s => `    ${s.enabled ? host.st.fg('done', '✓') : host.st.dim('○')} ${host.st.fg('brand', s.name)} (${s.source}) — ${s.description}`),
            '',
          ]);
        }
      }
      return;
    }
    case 'reload': {
      if (!host.source.reloadResources) { host.showToast(t(host.skin, 'inl.cannotSend')); return; }
      try {
        const res = await host.source.reloadResources();
        host.store.setPrices(host.source.prices ?? {});
        host.invalidateWorkspaceFiles();
        host.refreshWorkspaceFiles();
        host.refreshRecentRuns();
        host.pushInfoLines([`  ${host.st.dim('· ' + t(host.skin, 'inl.reloaded', {
          m: res.activeProfileName ?? res.activeProfileId ?? '-',
          p: res.plugins.filter(p => p.enabled).length,
          mcp: res.mcp.filter(m => m.enabled).length,
          s: res.skills.filter(s => s.enabled).length,
        }))}`]);
      } catch (err) {
        host.pushInfoLines([`  ${host.st.fg('error', `✗ ${err instanceof Error ? err.message : String(err)}`)}`]);
      }
      return;
    }
    case 'trace': {
      if (!host.source.exportTraceReport) { host.showToast(t(host.skin, 'inl.cannotSend')); return; }
      try {
        const reportPath = await host.source.exportTraceReport(arg || undefined);
        host.pushInfoLines([`  ${host.st.fg('done', '✓')} ${host.st.dim(`Trace HTML: ${reportPath}`)}`]);
      } catch (err) {
        host.pushInfoLines([`  ${host.st.fg('error', `✗ ${err instanceof Error ? err.message : String(err)}`)}`]);
      }
      return;
    }
    case 'style': {
      const style = parseStyle(arg) ?? (host.skin.words.style === 'ship' ? 'plain' : 'ship');
      host.setSkin(withWords(host.skin, { style }));
      host.save({ style });
      host.note('what.style', t(host.skin, style === 'ship' ? 'style.ship' : 'style.plain'));
      host.paint();
      return;
    }
    case 'language': {
      const language = parseLanguage(arg) ?? (host.skin.words.lang === 'zh' ? 'en' : 'zh');
      host.setSkin(withWords(host.skin, { language }));
      host.save({ language });
      host.note('what.language', t(host.skin, language === 'zh' ? 'lang.zh' : 'lang.en'));
      host.paint();
      return;
    }
    case 'theme': {
      const wanted = arg.trim().toLowerCase();
      const name = wanted && listThemeNames().includes(wanted) ? wanted : nextThemeName(host.skin.theme.name);
      host.setSkin({ ...host.skin, theme: lookupTheme(name) });
      host.save({ theme: name });
      host.note('what.theme', name);
      host.paint();
      return;
    }
    case 'update': {
      const zh = host.skin.words.lang === 'zh';
      const curVer = host.source.appVersion ?? APP_VERSION;
      host.pushInfoLines([`  ${host.st.dim(zh ? `· 正在检查更新（当前 v${curVer}）…` : `· Checking for updates (current v${curVer})…`)}`]);
      const checker = host.source.checkForUpdates ?? (() => checkForUpdates({ currentVersion: curVer }));
      try {
        const res = await checker();
        if (res.status === 'update-available' && res.latestVersion) {
          host.pushInfoLines([
            `  ${host.st.fg('done', '↑')} ${host.st.bold(zh ? `发现新版本 v${res.latestVersion}` : `Update available: v${res.latestVersion}`, 'done')} ${host.st.dim(`(v${res.currentVersion})`)}`,
            `  ${host.st.dim(zh ? '· 退出后运行 clawminions update 即可自动更新' : '· Exit and run "clawminions update" to update')}`,
            `  ${host.st.dim(`· ${res.releaseUrl}`)}`,
            '',
          ]);
        } else if (res.status === 'up-to-date') {
          host.pushInfoLines([
            `  ${host.st.fg('done', '✓')} ${host.st.dim(zh ? `当前已是最新版本 (v${res.currentVersion})` : `Already up to date (v${res.currentVersion})`)}`,
            '',
          ]);
        } else if (res.status === 'not-published') {
          host.pushInfoLines([
            `  ${host.st.dim(zh ? `· 当前版本 v${res.currentVersion}；GitHub 仓库 (${GITHUB_REPO_URL}) 尚未发布正式版本` : `· Current version v${res.currentVersion}; no public release published yet at ${GITHUB_REPO_URL}`)}`,
            '',
          ]);
        } else {
          host.pushInfoLines([
            `  ${host.st.fg('retry', '!')} ${host.st.dim(zh ? `检查更新失败: ${res.error ?? '网络错误'}` : `Update check failed: ${res.error ?? 'network error'}`)}`,
            '',
          ]);
        }
      } catch (err) {
        host.pushInfoLines([`  ${host.st.fg('error', `✗ ${err instanceof Error ? err.message : String(err)}`)}`, '']);
      }
      return;
    }
    case 'help':
      host.pushInfoLines(renderHelp(host.skin, host.st, host.source.listPluginCommands?.() ?? []));
      return;
    case 'exit': {
      host.requestExit();
return;
    }
  }
};

