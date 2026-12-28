import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { settingsTargetDir } from '../config/index.js';
import { assertSafePluginId } from './plugin-config.js';
import type {
  CreatePluginScaffoldOptions,
  CreatePluginScaffoldResult,
  PluginConfigSchema,
  PluginTemplateKind,
} from './plugin-types.js';

const VALID_TEMPLATES = new Set<PluginTemplateKind>([
  'minimal',
  'tool-command',
  'personalize',
  'model-hook',
]);

function displayTitleFromId(id: string): string {
  return id
    .split(/[-_]+/)
    .filter(Boolean)
    .map(part => part[0]!.toUpperCase() + part.slice(1))
    .join(' ');
}

function buildTemplateArtifacts(
  id: string,
  name: string,
  description: string,
  template: PluginTemplateKind,
): { configSchema?: PluginConfigSchema; tags: string[]; entrySource: string } {
  const safeCmd = id.replace(/[^a-z0-9_-]/g, '-');
  const safeCapPrefix = id.replace(/[^a-z0-9_]/g, '_');

  switch (template) {
    case 'minimal': {
      return {
        tags: ['custom'],
        entrySource: `export default {
  id: ${JSON.stringify(id)},
  name: ${JSON.stringify(name)},
  version: '0.1.0',
  description: ${JSON.stringify(description)},
  setup(api) {
    api.log('info', ${JSON.stringify(`${name} initialized`)});
    return () => {
      // Optional cleanup on /reload or shutdown
    };
  },
};
`,
      };
    }

    case 'tool-command': {
      const configSchema: PluginConfigSchema = {
        title: `${name} Settings`,
        description: 'Configure default behavior for tools and slash commands.',
        fields: [
          {
            key: 'prefix',
            type: 'string',
            label: 'Output Prefix',
            description: 'Prefix prepended to command and tool responses.',
            default: `[${id}]`,
            placeholder: `[${id}]`,
            group: 'General',
          },
          {
            key: 'verbose',
            type: 'boolean',
            label: 'Verbose Diagnostics',
            description: 'Record diagnostic logs when the tool or command runs.',
            default: false,
            group: 'General',
          },
        ],
      };
      return {
        configSchema,
        tags: ['tools', 'commands'],
        entrySource: `export default {
  id: ${JSON.stringify(id)},
  name: ${JSON.stringify(name)},
  version: '0.1.0',
  description: ${JSON.stringify(description)},
  setup(api) {
    api.addCapability({
      name: '${safeCapPrefix}.echo',
      bundle: '${safeCapPrefix}',
      readOnly: true,
      description: ${JSON.stringify(`Return a formatted note using ${name} user settings.`)},
      parameters: {
        type: 'object',
        properties: {
          message: { type: 'string', description: 'Message to format' },
        },
        required: ['message'],
        additionalProperties: false,
      },
      async execute(args, ctx) {
        ctx.signal.throwIfAborted();
        const cfg = api.getConfig();
        const prefix = typeof cfg.prefix === 'string' ? cfg.prefix : '[${id}]';
        if (cfg.verbose) api.log('info', 'echo invoked');
        return { text: \`\${prefix} \${String(args.message ?? '')}\`.trim() };
      },
    });

    api.addCommand({
      name: '${safeCmd}',
      description: ${JSON.stringify(`Run ${name} quick check`)},
      argHint: '[message]',
      group: '${id}',
      execute(args, ctx) {
        const cfg = ctx.getPluginConfig?.() ?? api.getConfig();
        const prefix = typeof cfg.prefix === 'string' ? cfg.prefix : '[${id}]';
        const text = args.trim() || 'ready';
        ctx.notify(\`\${prefix} \${text}\`);
        return \`\${prefix} \${text}\`;
      },
    });

    api.addUiAction({
      id: '${safeCmd}-run',
      slot: 'plugin-detail',
      label: 'Run /${safeCmd}',
      description: 'Execute the /${safeCmd} command with current plugin settings.',
      command: '${safeCmd}',
      defaultArgs: 'ping',
    });

    return () => {};
  },
};
`,
      };
    }

    case 'personalize': {
      const configSchema: PluginConfigSchema = {
        title: `${name} Personalization`,
        description: 'Customize workspace branding, quick actions, and status cards.',
        fields: [
          {
            key: 'badgeText',
            type: 'string',
            label: 'Workbench Badge',
            description: 'Short label displayed in the Extensions / Workbench badge slot.',
            default: name,
            placeholder: name,
            group: 'Appearance',
          },
          {
            key: 'accentColor',
            type: 'select',
            label: 'Accent Color',
            description: 'Optional desktop accent preset contributed by this plugin.',
            default: '#0ea5e9',
            options: [
              { label: 'Ocean Sky', value: '#0ea5e9' },
              { label: 'Emerald Mint', value: '#10b981' },
              { label: 'Amber Gold', value: '#f59e0b' },
              { label: 'Violet Pulse', value: '#8b5cf6' },
            ],
            group: 'Appearance',
          },
          {
            key: 'note',
            type: 'string',
            label: 'Workspace Note',
            description: 'Displayed on your custom status card.',
            default: 'Customized for this workspace.',
            group: 'Content',
          },
        ],
      };
      return {
        configSchema,
        tags: ['personalize', 'ui'],
        entrySource: `export default {
  id: ${JSON.stringify(id)},
  name: ${JSON.stringify(name)},
  version: '0.1.0',
  description: ${JSON.stringify(description)},
  setup(api) {
    const publishUi = (cfg) => {
      const badge = typeof cfg.badgeText === 'string' && cfg.badgeText.trim() ? cfg.badgeText.trim() : ${JSON.stringify(name)};
      const accent = typeof cfg.accentColor === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(cfg.accentColor) ? cfg.accentColor : '#0ea5e9';
      const note = typeof cfg.note === 'string' ? cfg.note : '';

      api.addUiCard({
        id: '${safeCmd}-card',
        slot: 'plugin-detail',
        title: badge,
        description: note,
        badge: 'Personalized',
        tone: 'success',
        items: [
          { label: 'Workspace', value: api.workspace },
          { label: 'Accent', value: accent },
        ],
      });

      api.addUiTheme({
        id: '${safeCmd}-theme',
        label: \`\${badge} Accent\`,
        accent,
        description: ${JSON.stringify(`Custom accent contributed by ${name}`)},
      });
    };

    publishUi(api.getConfig());
    api.onConfigChange((nextConfig) => {
      publishUi(nextConfig);
    });

    api.addCommand({
      name: '${safeCmd}-info',
      description: ${JSON.stringify(`Show current ${name} personalization settings`)},
      group: '${id}',
      execute(_args, ctx) {
        const cfg = ctx.getPluginConfig?.() ?? api.getConfig();
        return ${JSON.stringify(name)} + \`: badge="\${String(cfg.badgeText ?? '')}", accent="\${String(cfg.accentColor ?? '')}"\`;
      },
    });

    return () => {};
  },
};
`,
      };
    }

    case 'model-hook': {
      const configSchema: PluginConfigSchema = {
        title: `${name} Model Hook`,
        description: 'Adjust execution limits dynamically when switching model profiles.',
        fields: [
          {
            key: 'maxConcurrent',
            type: 'number',
            label: 'Target Max Concurrency',
            description: 'Apply this maxConcurrent limit when matching profile activates (0 keeps default).',
            default: 0,
            min: 0,
            max: 32,
            step: 1,
            group: 'Limits',
          },
          {
            key: 'profileFilter',
            type: 'string',
            label: 'Profile ID Filter',
            description: 'Optional substring to match profile IDs (empty matches all profiles).',
            default: '',
            placeholder: 'e.g. fast',
            group: 'Limits',
          },
        ],
      };
      return {
        configSchema,
        tags: ['model-hook', 'limits'],
        entrySource: `export default {
  id: ${JSON.stringify(id)},
  name: ${JSON.stringify(name)},
  version: '0.1.0',
  description: ${JSON.stringify(description)},
  setup(api) {
    api.onModelSwitch((ctx) => {
      const cfg = api.getConfig();
      const filter = typeof cfg.profileFilter === 'string' ? cfg.profileFilter.trim().toLowerCase() : '';
      if (filter && !ctx.profile.id.toLowerCase().includes(filter)) return;
      const maxConcurrent = typeof cfg.maxConcurrent === 'number' ? cfg.maxConcurrent : 0;
      if (maxConcurrent > 0) {
        ctx.setLimits({ limits: { maxConcurrent } });
        api.log('info', \`Applied maxConcurrent=\${maxConcurrent} for profile "\${ctx.profile.id}"\`);
      }
    });
    return () => {};
  },
};
`,
      };
    }
  }
}

export async function createPluginScaffold(
  options: CreatePluginScaffoldOptions,
  dirs: { globalDir?: string; projectDir?: string },
): Promise<CreatePluginScaffoldResult> {
  const id = assertSafePluginId(options.id);
  const scope = options.scope;
  if (scope !== 'global' && scope !== 'project') {
    throw new Error(`Invalid plugin scope "${String(scope)}". Expected "global" or "project".`);
  }
  const template: PluginTemplateKind = options.template ?? 'tool-command';
  if (!VALID_TEMPLATES.has(template)) {
    throw new Error(`Invalid plugin template "${String(template)}". Expected minimal, tool-command, personalize, or model-hook.`);
  }
  const { globalDir, projectDir } = dirs;
  const baseDir = globalDir && projectDir ? settingsTargetDir({ globalDir, projectDir }, scope)
    : scope === 'global' ? globalDir : projectDir;
  if (!baseDir) {
    throw new Error(`Cannot create ${scope} plugin: target directory unavailable`);
  }

  const pluginsRoot = resolve(baseDir, 'plugins');
  const pluginDir = resolve(pluginsRoot, id);
  if (!pluginDir.startsWith(pluginsRoot)) {
    throw new Error(`Refusing to scaffold plugin outside ${pluginsRoot}`);
  }

  const name = options.name?.trim() || displayTitleFromId(id);
  const description = options.description?.trim() || `Custom ClawMinions plugin (${template})`;
  const artifacts = buildTemplateArtifacts(id, name, description, template);

  const pkgJson = {
    name,
    version: '0.1.0',
    description,
    type: 'module',
    clawminions: {
      id,
      name,
      plugin: './index.mjs',
      tags: artifacts.tags,
      ...(artifacts.configSchema ? { configSchema: artifacts.configSchema } : {}),
    },
  };

  await mkdir(pluginsRoot, { recursive: true });
  try {
    await mkdir(pluginDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(`Plugin "${id}" already exists at ${pluginDir}`);
    }
    throw error;
  }
  const entryPath = join(pluginDir, 'index.mjs');
  try {
    await writeFile(join(pluginDir, 'package.json'), `${JSON.stringify(pkgJson, null, 2)}\n`, 'utf8');
    await writeFile(entryPath, artifacts.entrySource, 'utf8');
  } catch (error) {
    await rm(pluginDir, { recursive: true, force: true });
    throw error;
  }

  return {
    id,
    name,
    scope,
    directory: pluginDir,
    entryPath,
  };
}
