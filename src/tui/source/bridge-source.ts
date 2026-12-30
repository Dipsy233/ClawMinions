import type { AttachmentRef } from '../../core/types/index.js';
import type {
  ClawLimitsConfig,
} from '../../config/index.js';
import type {
  RecentRunSummary,
} from '../../runs/index.js';
import type {
  CliRuntimeBridge,
  ModelProfileInfo,
  ResourceStatusSummary,
  ShellCommandResult,
} from '../../backend/contracts.js';
import type {
  CreatePluginScaffoldOptions,
  CreatePluginScaffoldResult,
  PluginConfigPayload,
  PluginScope,
  PluginSlashCommand,
} from '../../plugins/index.js';
import type { UpdateCheckResult } from '../../updates/index.js';
import type { Prices, RawEvent } from '../../presentation/view/index.js';
import type { RunSource } from './types.js';

export class BridgeSource implements RunSource {
  readonly workspace: string;
  private focusedDir: string;
  get runDir(): string { return this.focusedDir; }
  get label(): string { return this.focusedDir; }
  private onFocusChange?: () => void;
  readonly appVersion?: string;
  prices: Prices;
  readonly hosted = true;
  private unsubEvent?: () => void;
  private unsubState?: () => void;

  constructor(private readonly bridge: CliRuntimeBridge) {
    this.workspace = bridge.workspace;
    this.focusedDir = bridge.runDir;
    this.appVersion = bridge.appVersion;
    this.prices = bridge.models;
    if (bridge.startGoal) {
      this.startGoal = async (goal, attachments) => {
        await bridge.startGoal!(goal, attachments?.length ? { attachments } : undefined);
      };
    }
    if (bridge.stageAttachment) {
      this.stageAttachment = input => bridge.stageAttachment!(input);
    }
    if (bridge.runCommand) {
      this.runCommand = (command, options) => bridge.runCommand!(command, options);
    }
    if (bridge.startNewSession) {
      this.startNewSession = async (goal, attachments) => {
        try {
          await bridge.startNewSession!(goal, attachments?.length ? { attachments } : undefined);
        } finally {
          this.syncFocus(); // /new without a goal enters standby without emitting state.
        }
      };
    }
    if (bridge.listRecentRuns) {
      this.listRecentRuns = () => bridge.listRecentRuns!();
    }
    if (bridge.switchSessionToRun) {
      this.switchSessionToRun = async id => {
        await bridge.switchSessionToRun!(id);
        this.syncFocus(); // A live run may not have published its first snapshot yet.
      };
    }
    if (bridge.listModelProfiles) {
      this.listModelProfiles = () => bridge.listModelProfiles!();
    }
    if (bridge.switchModelProfile) {
      this.switchModelProfile = async id => {
        const next = await bridge.switchModelProfile!(id);
        this.prices = { ...next.models };
        return next;
      };
    }
    if (bridge.getLimitsConfig) {
      this.getLimitsConfig = () => bridge.getLimitsConfig!();
    }
    if (bridge.updateLimitsConfig) {
      this.updateLimitsConfig = (patch, opts) => bridge.updateLimitsConfig!(patch, opts);
    }
    if (bridge.getResourceStatus) {
      this.getResourceStatus = () => bridge.getResourceStatus!();
    }
    if (bridge.toggleResource) {
      this.toggleResource = (kind, id, enabled) => bridge.toggleResource!(kind, id, enabled);
    }
    if (bridge.reloadResources) {
      this.reloadResources = async () => {
        const res = await bridge.reloadResources!();
        this.prices = { ...bridge.models };
        return res;
      };
    }
    if (bridge.getPluginConfig) {
      this.getPluginConfig = pluginId => bridge.getPluginConfig!(pluginId);
    }
    if (bridge.updatePluginConfig) {
      this.updatePluginConfig = (pluginId, scope, values, opts) => bridge.updatePluginConfig!(pluginId, scope, values, opts);
    }
    if (bridge.createPluginScaffold) {
      this.createPluginScaffold = options => bridge.createPluginScaffold!(options);
    }
    if (bridge.expandSkillCommand) {
      this.expandSkillCommand = (name, task) => bridge.expandSkillCommand!(name, task);
    }
    if (bridge.exportTraceReport) {
      this.exportTraceReport = path => bridge.exportTraceReport!(path);
    }
    if (bridge.listPluginCommands) {
      this.listPluginCommands = () => bridge.listPluginCommands!();
    }
    if (bridge.runPluginCommand) {
      this.runPluginCommand = (name, args, notify) => bridge.runPluginCommand!(name, args, notify);
    }
    if (bridge.checkForUpdates) {
      this.checkForUpdates = () => bridge.checkForUpdates!();
    }
  }

  startGoal?: (goal: string, attachments?: AttachmentRef[]) => Promise<void>;
  stageAttachment?: (input: { path?: string; bytes?: Uint8Array; name?: string; mime?: string; caption?: string }) => Promise<AttachmentRef>;
  runCommand?: (command: string, options: { signal: AbortSignal; timeoutMs?: number; outputLimit?: number }) => Promise<ShellCommandResult>;
  startNewSession?: (goal?: string, attachments?: AttachmentRef[]) => Promise<void>;
  listRecentRuns?: () => Promise<RecentRunSummary[]>;
  switchSessionToRun?: (runIdOrDir: string) => Promise<void>;
  listModelProfiles?: () => ModelProfileInfo[];
  switchModelProfile?: (profileId: string) => Promise<ModelProfileInfo>;
  getLimitsConfig?: () => ClawLimitsConfig;
  updateLimitsConfig?: (patch: ClawLimitsConfig, options?: { persist?: boolean }) => Promise<ClawLimitsConfig>;
  getResourceStatus?: () => ResourceStatusSummary;
  toggleResource?: (kind: 'plugin' | 'mcp' | 'skill', id: string, enabled?: boolean) => Promise<boolean>;
  reloadResources?: () => Promise<ResourceStatusSummary>;
  getPluginConfig?: (pluginId: string) => Promise<PluginConfigPayload>;
  updatePluginConfig?: (
    pluginId: string,
    scope: PluginScope,
    values: Record<string, unknown>,
    options?: { reset?: boolean },
  ) => Promise<{ config: PluginConfigPayload; resources: ResourceStatusSummary }>;
  createPluginScaffold?: (
    options: CreatePluginScaffoldOptions,
  ) => Promise<{ created: CreatePluginScaffoldResult; resources: ResourceStatusSummary }>;
  expandSkillCommand?: (skillName: string, taskText?: string) => Promise<string>;
  exportTraceReport?: (outputPath?: string) => Promise<string>;
  listPluginCommands?: () => ReadonlyArray<PluginSlashCommand>;
  runPluginCommand?: (name: string, args: string, notify: (msg: string) => void) => Promise<string | void>;
  checkForUpdates?: () => Promise<UpdateCheckResult>;

  // Snapshots can arrive synchronously before switchSessionToRun resolves. Until the
  // bridge actually switches, background events still belong to the current view.
  private syncFocus(): void {
    const next = this.bridge.runDir;
    if (next === this.focusedDir) return;
    this.focusedDir = next;
    this.onFocusChange?.();
  }

  async start(onEvent: (e: RawEvent) => void, onState?: (state: unknown) => void, onFocusChange?: () => void): Promise<void> {
    this.onFocusChange = onFocusChange;
    if (onState) this.unsubState = this.bridge.onState(state => {
      this.syncFocus();
      onState(state);
    });
    this.unsubEvent = this.bridge.onEvent(e => {
      this.syncFocus();
      onEvent(e as RawEvent);
    });
  }

  async reply(answer: string, attachments?: AttachmentRef[]): Promise<void> {
    if (this.bridge.submitAnswer) await this.bridge.submitAnswer(answer, undefined, attachments);
    else await this.bridge.replyQuestion(answer, undefined, attachments);
  }

  async followUp(goal: string, attachments?: AttachmentRef[]): Promise<void> {
    const options = attachments?.length ? { attachments } : undefined;
    // The host tracks turn errors after acceptance. Only a rejected submission is retryable here.
    if (this.bridge.submitContinuation) await this.bridge.submitContinuation(goal, options);
    else await this.bridge.continueRun(goal, options);
  }

  sendNote(content: string, targetId?: string, attachments?: AttachmentRef[]): void {
    this.bridge.sendFromUser(content, targetId, undefined, attachments);
  }

  cancelRun(reason?: string): void {
    this.bridge.stop(reason ?? 'Stopped by user');
  }

  stop(): void {
    this.onFocusChange = undefined;
    this.unsubEvent?.();
    this.unsubState?.();
    this.bridge.stop('Interrupted by user');
  }
}
