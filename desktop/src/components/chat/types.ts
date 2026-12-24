import type React from 'react';
import type { ConvItem, Member, RunView } from '@claw-view';
import type { SessionRoutingOptions } from '../../lib/transport';
import type { FeedEntry } from '../../lib/chatModel';
import type { BubbleGroupPos } from '../ChatBubble';
import type { Draft } from '../ChatComposer';
import type { DemoChoice, DemoMoment } from '../../lib/demoData';
import type {
  AppMode,
  AttachmentRef,
  LimitsConfig,
  ModelProfileInfo,
  PluginCommandInfo,
  RecentRunSummary,
  ResourceStatusSummary,
} from '../../types/bridge';
import type { SemanticMemberTone, TouchedFileEntry } from '../../lib/format';

/** One scripted demo follow-up message shown in the offline demo rooms. */
export interface DemoFollowUp {
  t: string;
  text: string;
  room: string;
  toIdx?: number;
}

/** Props accepted by {@link ChatPane}; also the contract every room renderer receives. */
export interface ChatPaneProps {
  mode: AppMode;
  view: RunView;
  room: string;
  touchedFiles: TouchedFileEntry[];
  revision: number;
  seenSeq: number;
  onRead: (room: string, seq: number) => void;
  disconnected: boolean;
  bridgePhase?: import('../../lib/bridgeSession').BridgePhase;
  bridgeError?: string | null;
  switchingSession?: boolean;
  autoFollowDmTarget?: boolean;
  resetDirectedTargetAfterSend?: boolean;
  /** Scroll to what was happening at this instant; a new object repeats the jump, `null` follows the end. */
  lookAt?: { at: number } | null;
  fileSearch: { path: string } | null;
  onFileSearchHandled: () => void;
  workspacePath: string;
  activeSessionKey?: string;
  activeWorkspaceKey?: string;
  onErrorToast?: (message: string) => void;
  profiles: ModelProfileInfo[];
  recentRuns: RecentRunSummary[];
  limits: LimitsConfig;
  resources: ResourceStatusSummary | null;
  pluginCommands: PluginCommandInfo[];
  tauriAvailable: boolean;
  // Demo state
  demoMoment: DemoMoment;
  demoOption: DemoChoice;
  demoDraft: string;
  demoFollowUps: DemoFollowUp[];
  // Handlers
  onSelectRoom: (room: string) => void;
  onOpenLiveFile: (path: string) => void;
  onOpenDemoFile: (idx: number) => void;
  onOpenPreview: () => void;
  onSelectDemoOption: (choice: DemoChoice) => void;
  onChangeDemoDraft: (v: string) => void;
  onSubmitDemoAnswer: () => void;
  onSubmitDemoFollowUp: (text: string, targetRoom: string, toIdx?: number) => void;
  // Live handlers
  onSubmitLiveInput: (text: string, targetIds?: string[], attachments?: AttachmentRef[]) => Promise<boolean>;
  onRunSlashCommand: (cmdLine: string) => Promise<void>;
  onReplyLiveQuestion: (answer: string, renderedQuestion: string, attachments?: AttachmentRef[]) => Promise<boolean>;
  onStopLiveRun: () => Promise<void>;
  onStopMinion?: (targetId: string) => Promise<void>;
  onRetryMinion?: (targetId: string) => Promise<void>;
  onCompactMinion?: (targetId: string, resumeAfter?: boolean) => Promise<void>;
  onResumeRun: (runIdOrDir: string, sessionKey?: string) => Promise<void>;
  onOpenModal: (modal: 'models' | 'runs' | 'resources' | 'budget') => void;
  onSwitchMode: (mode: AppMode) => void;
}

/** A member row shown in a room header / team topology overview. */
export interface RoomMember {
  id: string;
  name: string;
  room: string;
  working: boolean;
  retired?: boolean;
  activity: string;
  activityBadge?: string;
  activityDetail?: string;
  activityTone?: SemanticMemberTone;
  state: string;
  lastAt?: number;
  parentId?: string | null;
  avatar: () => { face: string; cls: string; color: string };
  profile: () => RoomMemberProfile;
  zeroTokSleeping?: boolean;
  roleBadge?: string;
}

export interface RoomMemberProfile extends Pick<Member, 'name' | 'model' | 'brief' | 'instructions' | 'initialInstructions' | 'capabilities' | 'writablePaths' | 'contacts'> {
  waitingFor?: string[];
  touchedFiles?: string[];
  onOpenFile?: (path: string) => void;
  lookup?: SessionRoutingOptions & { runId: string };
}

/** Milestone tick rendered in the minimalist right-edge `.turn-navigator`. */
export interface TurnMilestone {
  key: string;
  kind: 'user' | 'ask' | 'msg' | 'deliver';
  tip: string;
}

/** Layout-agnostic description of one conversation surface. */
export interface Conversation {
  name: string;
  subtitle: string;
  /** Short explanation of the current work state, shown above the history. */
  statusDetail?: string;
  statusTone?: 'working' | 'waiting' | 'peer-wait' | 'done' | 'idle' | 'stopped';
  statusBadge?: string;
  /** Optional quick action rendered on the right of the focus/status strip (e.g. retry failed member). */
  statusAction?: React.ReactNode;
  /** Optional action buttons rendered inside the room header toolbar (e.g. compact/stop/retry member). */
  headerActions?: React.ReactNode;
  touchedFileCount?: number;
  onOpenFirstFile?: () => void;
  attentionEntryKey?: string;
  attentionLabel?: string;
  attentionDismissible?: boolean;
  members: RoomMember[];
  milestones?: TurnMilestone[];
  avatar: React.ReactNode;
  pending?: string;
  answering: boolean;
  count: number;
  content?: React.ReactNode;
  keys: string[];
  renderPage?: (start: number, end: number) => React.ReactNode;
  feedback?: React.ReactNode;
  composer: React.ReactNode;
}

/** Per-room draft storage shared across room switches. */
export interface DraftStore {
  drafts: Map<string, Draft>;
  draftKey: string;
}

export function isFileEditTool(item: ConvItem): boolean {
  const n = (item.toolName || '').replace(/^workspace\./, '');
  if (n === 'write' || n === 'edit') return true;
  return /^(?:workspace\.)?(?:write|edit)\b/.test(item.text);
}

export function extractEditedFilePath(item: ConvItem): string | undefined {
  if (!isFileEditTool(item)) return undefined;
  if (item.toolArgs) {
    try {
      const args = JSON.parse(item.toolArgs) as { path?: unknown };
      if (typeof args.path === 'string' && args.path.trim()) return args.path.trim();
    } catch { /* Older events may only contain the display target. */ }
  }
  if (item.toolTarget?.trim()) return item.toolTarget.trim().replace(/:\d+(?::\d+)?$/, '');
  const m = item.text.match(/^(?:workspace\.)?(?:write|edit)\s+(.+)$/);
  return m?.[1]?.trim();
}

export const TURN_GAP_MS = 15 * 60 * 1000;

function entryRecipientKey(entry: Extract<FeedEntry, { kind: 'item' }>): string {
  return entry.mergedTo?.length ? entry.mergedTo.join('\u0000') : (entry.item.to ?? '');
}

export function canGroupLiveBubbles(prev: FeedEntry | undefined, curr: FeedEntry | undefined): boolean {
  if (!prev || !curr || prev.kind !== 'item' || curr.kind !== 'item') return false;
  const p = prev.item;
  const c = curr.item;
  if (p.kind !== c.kind) return false;
  if (c.kind !== 'msg' && c.kind !== 'user' && c.kind !== 'notify') return false;
  if (p.from !== c.from || entryRecipientKey(prev) !== entryRecipientKey(curr)) return false;
  return Math.abs(c.at - p.at) <= 120_000;
}

export function computeLiveBubbleGroupPos(
  entries: FeedEntry[],
  idx: number,
  unreadAnchorIdx = -1,
): { grouped: boolean; groupPos: BubbleGroupPos } {
  const entry = entries[idx];
  if (!entry || entry.kind !== 'item') return { grouped: false, groupPos: 'single' };
  const prev = idx > 0 ? entries[idx - 1] : undefined;
  const next = idx + 1 < entries.length ? entries[idx + 1] : undefined;
  // Break consecutive grouping across an unread divider
  const groupedPrev = idx !== unreadAnchorIdx && canGroupLiveBubbles(prev, entry);
  const groupedNext =
    idx + 1 !== unreadAnchorIdx &&
    canGroupLiveBubbles(entry, next);

  if (!groupedPrev && !groupedNext) return { grouped: false, groupPos: 'single' };
  if (!groupedPrev && groupedNext) return { grouped: false, groupPos: 'first' };
  if (groupedPrev && groupedNext) return { grouped: true, groupPos: 'middle' };
  return { grouped: true, groupPos: 'last' };
}

export const clock = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

/** Re-exported so room renderers and tests can reach the view model through one entry. */
export type { RunView, ConvItem, FeedEntry };
