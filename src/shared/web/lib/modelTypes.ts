export type ModelProtocol =
  | 'openai-chat'
  | 'openai-responses'
  | 'anthropic-messages'
  | 'google-gemini';

export interface ModelAliasEntry {
  model?: string;
  protocol?: string;
  description?: string;
  baseUrl?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  hasApiKey?: boolean;
  contextWindowTokens?: number;
  maxTokens?: number;
  thinkingLevel?: string;
  thinkingField?: string;
  stream?: boolean;
  headers?: Record<string, string>;
  requestOptions?: Record<string, unknown>;
  inputCostPerMillion?: number;
  cachedInputCostPerMillion?: number;
  cacheWriteCostPerMillion?: number;
  outputCostPerMillion?: number;
}

export interface ModelProfileInfo {
  id: string;
  name: string;
  description?: string;
  source: 'global' | 'project' | 'config';
  filePath?: string;
  defaultModel: string;
  aliases: string[];
  models?: Record<string, ModelAliasEntry>;
  ready: boolean;
  missingEnv: string[];
  active: boolean;
}

export interface RawModelProfileDocument extends ModelAliasEntry {
  name?: string;
  description?: string;
  defaultModel: string;
  models: Record<string, ModelAliasEntry>;
}

export interface RawModelProfilePayload {
  id: string;
  source: 'global' | 'project' | 'config';
  filePath?: string;
  active: boolean;
  hasApiKey?: boolean;
  raw: RawModelProfileDocument;
}

export interface FetchedRemoteModel {
  id: string;
  ownedBy: string | null;
  contextWindowTokens?: number;
  maxTokens?: number;
}

export interface FetchRemoteModelsResult {
  models: FetchedRemoteModel[];
  endpointUsed: string;
}