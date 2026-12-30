import { resolve } from 'node:path';
import type { ModelConfig } from '../../core/types/index.js';
import type { ClawConfig } from '../../config/index.js';
import type { DiscoveredEnvironment } from './environment.js';
import { checkModelCredentials } from '../../config/index.js';
import type { ModelProfileInfo } from '../contracts.js';

export function buildProfileList(options: {
  discoveredEnv?: DiscoveredEnvironment;
  modelConfigs: Record<string, ModelConfig>;
  explicitConfigPath?: string;
  config: ClawConfig;
}): ModelProfileInfo[] {
  const { discoveredEnv, modelConfigs, explicitConfigPath, config } = options;
  if (!discoveredEnv) {
    const creds = checkModelCredentials(modelConfigs);
    return [{
      id: 'config',
      name: explicitConfigPath ?? 'config',
      source: 'config',
      filePath: resolve(explicitConfigPath ?? 'claw.config.local.json'),
      defaultModel: config.defaultModel,
      aliases: Object.keys(modelConfigs),
      models: structuredClone(modelConfigs),
      ready: creds.ready,
      missingEnv: creds.missingEnv,
      active: true,
    }];
  }
  return discoveredEnv.profiles.map(p => {
    const creds = checkModelCredentials(p.models);
    return {
      id: p.id,
      name: p.name,
      ...(p.description ? { description: p.description } : {}),
      source: p.source,
      filePath: p.filePath,
      defaultModel: p.defaultModel,
      aliases: Object.keys(p.models),
      models: structuredClone(p.models),
      ...(p.meta ? { meta: structuredClone(p.meta) } : {}),
      ready: creds.ready,
      missingEnv: creds.missingEnv,
      active: discoveredEnv?.activeProfile?.id === p.id,
    };
  });
};

