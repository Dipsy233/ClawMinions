import type { AttachmentView, Prices, RawEvent } from '@claw-view';
import type { ModelProfileInfo } from '@claw-web/lib/modelTypes';

export interface Credentials { address: string; token: string; clientId?: string }
export interface LanWorkspaceSummary {
  workspaceKey: string;
  name: string;
  active?: boolean;
  runCount?: number;
  runningCount?: number;
}
export interface RecentRun {
  runId: string;
  workspaceKey?: string;
  workspaceName?: string;
  sessionKey?: string;
  goal: string;
  status: string;
  updatedAt: string;
  directory?: string;
  minions?: number;
  totalTokens?: number;
}

export type {
  ModelProtocol, ModelAliasEntry, ModelProfileInfo, RawModelProfileDocument,
  RawModelProfilePayload, FetchedRemoteModel, FetchRemoteModelsResult,
} from '@claw-web/lib/modelTypes';

export interface LimitsConfig {
  limits?: {
    maxMinions?: number;
    maxConcurrent?: number;
    maxTurns?: number;
    maxTokens?: number;
    warnTokens?: number;
    maxDeadlockWakeups?: number;
  };
  snapshot?: string;
  maxSteps?: number;
  maxStalledSteps?: number;
  commandTimeoutMs?: number;
  requestTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  maxRetryDelayMs?: number;
}

export interface CompactConfig {
  enabled: boolean;
  thresholdPercent: number;
  maxRequests: number;
}

export interface CompactSettings {
  global: CompactConfig;
  project: Partial<CompactConfig>;
  globalFile?: string;
  projectFile?: string;
}

export interface ResourceStatusSummary {
  globalDir?: string;
  projectDir?: string;
  activeProfileId?: string;
  activeProfileName?: string;
  plugins: Array<{
    id: string;
    name: string;
    source: 'global' | 'project' | 'cli';
    enabled: boolean;
    entryPath?: string;
    error?: string;
  }>;
  mcp: Array<{
    name: string;
    connected: boolean;
    toolCount: number;
    error?: string;
    source: 'global' | 'project' | 'config';
    enabled: boolean;
  }>;
  skills: Array<{
    name: string;
    description: string;
    source: 'global' | 'project';
    enabled: boolean;
    disableModelInvocation?: boolean;
  }>;
  warnings: string[];
}

export interface UpdateCheckResult {
  status: 'update-available' | 'up-to-date' | 'not-published' | 'error';
  currentVersion: string;
  latestVersion?: string;
  updateAvailable: boolean;
  releaseName?: string;
  releaseNotes?: string;
  releaseUrl: string;
  publishedAt?: string;
  assets: Array<{ name: string; downloadUrl: string; size: number }>;
  checkedAt: string;
  error?: string;
}

export interface LanRunsMeta {
  sequence?: number;
  projectName: string;
  activeWorkspaceKey?: string;
  workspaces?: LanWorkspaceSummary[];
  appVersion?: string;
  recentRuns: RecentRun[];
  runningRunIds: string[];
  runningSessionKeys?: string[];
  models?: Prices;
  profiles?: ModelProfileInfo[];
  limits?: LimitsConfig;
  resources?: ResourceStatusSummary | null;
}

export interface RuntimeSnapshot {
  runId: string;
  rootId?: string;
  status: string | null;
  members: Array<{ id: string; name: string | null; status: string | null; retryable?: boolean }>;
  pendingMessages?: Record<string, number>;
  askingActors?: string[];
  waitStates?: Record<string, { waitingFor: string[]; waitTargets: string[]; waitMode: 'all' | 'any' }>;
}

interface LanSessionSnapshot extends RuntimeSnapshot {
  type: 'session_snapshot';
  workspaceKey?: string;
  workspaceName?: string;
  sessionKey?: string;
}

export interface LanRunSnapshot {
  sequence?: number;
  runId: string;
  workspaceKey?: string;
  workspaceName?: string;
  sessionKey?: string;
  state: LanSessionSnapshot;
  events: RawEvent[];
  lastSeq?: number;
  touchedFiles?: string[];
  running?: boolean;
}

export interface LanRunHistory {
  runId: string;
  sessionKey?: string;
  workspaceKey?: string;
  events: RawEvent[];
  hasMore: boolean;
}

export type LanFrame =
  | {
      type: 'ready';
      payload: {
        runDir: string;
        projectName: string;
        workspaceKey?: string;
        workspaces?: LanWorkspaceSummary[];
        runningSessionKeys?: string[];
        appVersion?: string;
        models?: Prices;
        profiles?: ModelProfileInfo[];
        limits?: LimitsConfig;
        resources?: ResourceStatusSummary | null;
        recentRuns?: RecentRun[];
      };
    }
  | { type: 'session_reset'; runDir?: string }
  | LanSessionSnapshot
  | {
      type: 'event';
      runId?: string;
      workspaceKey?: string;
      workspaceName?: string;
      sessionKey?: string;
      event: RawEvent;
      replay?: boolean;
    }
  | {
      type: 'events_batch';
      runId?: string;
      workspaceKey?: string;
      workspaceName?: string;
      sessionKey?: string;
      events: RawEvent[];
      replay?: boolean;
    }
  | {
      type: 'models_updated';
      workspaceKey?: string;
      models: Prices;
      profiles?: ModelProfileInfo[];
      limits?: LimitsConfig;
      resources?: ResourceStatusSummary | null;
    }
  | {
      type: 'runs_updated';
      recentRuns: RecentRun[];
      runningRunIds?: string[];
      runningSessionKeys?: string[];
      workspaces?: LanWorkspaceSummary[];
    }
  | {
      type: 'run_deleted';
      runId: string;
      workspaceKey?: string;
      workspaceName?: string;
      sessionKey?: string;
    }
  | {
      type: 'background_runs';
      runningRunIds: string[];
      runningSessionKeys?: string[];
      workspaceKey?: string;
    }
  | {
      type: 'bridge_error';
      runId?: string;
      workspaceKey?: string;
      workspaceName?: string;
      sessionKey?: string;
      error: string;
      fatal?: boolean;
    };
export interface LanSnapshot { sequence: number; frames: LanFrame[] }
export interface LanEvent { sequence: number; frame: LanFrame }
export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'unauthorized';
export interface ArtifactPreview { path: string; mime: string; size: number; content: string }
export interface ArtifactDiffPayload {
  path: string;
  diff?: string;
  lines?: string[];
  additions?: number;
  deletions?: number;
  truncated?: boolean;
}

export type AttachmentRef = AttachmentView;

export type MobileDraftAttachment = {
  localId: string;
  /** Reuse the exact server reference; never upload or persist a preview. */
  ref: AttachmentRef;
  scope: string;
} | {
  localId: string;
  bytes: Uint8Array;
  mime: string;
  name: string;
  width?: number;
  height?: number;
  previewUrl: string;
};

export type LanMethod =
  | 'listRecentRuns'
  | 'getRunSnapshot'
  | 'getRunHistory'
  | 'switchSessionToRun'
  | 'deleteRun'
  | 'startGoal'
  | 'startNewSession'
  | 'continueRun'
  | 'sendFromUser'
  | 'replyQuestion'
  | 'stop'
  | 'stopMinion'
  | 'retryMinion'
  | 'compactMinion'
  | 'readWorkspaceFile'
  | 'getFileDiff'
  | 'listGitChangedFiles'
  | 'listModelProfiles'
  | 'getModelProfileRaw'
  | 'switchModelProfile'
  | 'saveModelProfile'
  | 'deleteModelProfile'
  | 'fetchRemoteModels'
  | 'getLimitsConfig'
  | 'updateLimitsConfig'
  | 'getCompactConfig'
  | 'updateCompactConfig'
  | 'getResourceStatus'
  | 'toggleResource'
  | 'reloadResources'
  | 'checkForUpdates';
