import { rootId, type RunView } from '@claw-view';
import { getActiveAvatarPreset, resolveMemberVisual } from './avatars';
import { actorLabel, getActiveWordConfig, uiTerm } from './format';

/** Visual + textual identity for a person appearing in chat (sender, recipient, @mention, quote author). */
export interface MemberIdentity {
  id: string;
  /** Display label (respects plain/ship wording pack). */
  label: string;
  /** Tokens accepted after `@` (member name, id, role aliases). */
  aliases: string[];
  face: string;
  /** Avatar color class (`aroot`, `a0`…`a5`, `ayou`). */
  cls: string;
  /** CSS color used for name text, tinted backgrounds and borders. */
  color: string;
  isUser?: boolean;
  isRoot?: boolean;
}

function uniqueAliases(values: Array<string | undefined | null>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const alias = value?.trim();
    if (!alias) continue;
    const key = alias.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(alias);
  }
  return out;
}

/** Build the identity directory for a run view: `user` first, then every member in spawn order. */
export function buildMemberIdentities(view: RunView): MemberIdentity[] {
  const rId = rootId(view);
  const userLabel = uiTerm('you');
  const list: MemberIdentity[] = [{
    id: 'user',
    label: userLabel,
    aliases: uniqueAliases(['user', 'you', userLabel, '你']),
    face: '',
    cls: 'ayou',
    color: 'var(--m-you)',
    isUser: true,
  }];
  for (const id of view.order) {
    const member = view.members[id];
    if (!member) continue;
    const isRoot = id === rId;
    const visual = resolveMemberVisual(view, member, isRoot);
    const label = actorLabel(view, id);
    list.push({
      id,
      label,
      aliases: uniqueAliases([
        member.name,
        id,
        label,
        ...(isRoot ? [uiTerm('root'), 'root', 'orchestrator', '领队'] : []),
      ]),
      face: visual.face,
      cls: visual.cls,
      color: visual.color,
      ...(isRoot ? { isRoot: true } : {}),
    });
  }
  return list;
}

const identityCache = new WeakMap<RunView, { sig: string; list: MemberIdentity[] }>();

/**
 * Cached identity directory for a view. The returned array keeps a stable reference while
 * member names/order, root, avatar preset and wording pack stay unchanged, so memoized chat
 * bubbles do not re-render on every streaming tick.
 */
export function getViewIdentities(view: RunView): MemberIdentity[] {
  const preset = getActiveAvatarPreset();
  const { language, wordStyle } = getActiveWordConfig();
  const sig = [
    preset,
    language,
    wordStyle,
    rootId(view) ?? '',
    ...view.order.map((id) => `${id}:${view.members[id]?.name ?? ''}`),
  ].join('|');
  const cached = identityCache.get(view);
  if (cached?.sig === sig) return cached.list;
  const list = buildMemberIdentities(view);
  identityCache.set(view, { sig, list });
  return list;
}

/** Build a fallback identity for an actor that is not part of the current view directory. */
export function makeIdentity(
  id: string,
  label: string,
  color?: string,
  visual?: { face?: string; cls?: string },
): MemberIdentity {
  if (id === 'user' || id === 'you') {
    return {
      id: 'user',
      label: label || uiTerm('you'),
      aliases: ['user', 'you', label || uiTerm('you')],
      face: '',
      cls: 'ayou',
      color: color ?? 'var(--m-you)',
      isUser: true,
    };
  }
  return {
    id,
    label,
    aliases: uniqueAliases([label, id]),
    face: visual?.face ?? '•ᴗ•',
    cls: visual?.cls ?? 'a0',
    color: color ?? 'var(--mute)',
  };
}

export function findIdentityById(identities: MemberIdentity[] | undefined, id: string | undefined): MemberIdentity | undefined {
  if (!identities || !id) return undefined;
  if (id === 'you') return identities.find((item) => item.id === 'user');
  return identities.find((item) => item.id === id);
}

export function findIdentityByName(identities: MemberIdentity[] | undefined, name: string | undefined): MemberIdentity | undefined {
  const needle = name?.trim().replace(/^[@＠]/, '').toLowerCase();
  if (!identities || !needle) return undefined;
  return identities.find((item) => item.label.toLowerCase() === needle)
    ?? identities.find((item) => item.aliases.some((alias) => alias.toLowerCase() === needle));
}

export type MentionPart =
  | { type: 'text'; text: string }
  | { type: 'mention'; identity: MemberIdentity; text: string };

const PREV_BLOCK_RE = /[A-Za-z0-9._%+-]/;
const ASCII_WORD_RE = /[A-Za-z0-9_]/;
const TRAILING_WORD_RE = /[A-Za-z0-9_-]/;

interface AliasEntry {
  alias: string;
  lower: string;
  identity: MemberIdentity;
}

const aliasIndexCache = new WeakMap<MemberIdentity[], AliasEntry[]>();

function getAliasIndex(identities: MemberIdentity[]): AliasEntry[] {
  const cached = aliasIndexCache.get(identities);
  if (cached) return cached;
  const entries: AliasEntry[] = [];
  const seen = new Set<string>();
  for (const identity of identities) {
    for (const alias of identity.aliases) {
      const trimmed = alias.trim();
      if (!trimmed) continue;
      const lower = trimmed.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      entries.push({ alias: trimmed, lower, identity });
    }
  }
  entries.sort((a, b) => b.alias.length - a.alias.length);
  aliasIndexCache.set(identities, entries);
  return entries;
}

/**
 * Split plain message text into text and `@mention` parts. Only `@` tokens matching a known
 * identity alias (case-insensitive, longest alias wins) become mentions; emails, code and
 * unknown handles stay untouched.
 */
export function tokenizeMentions(text: string, identities: MemberIdentity[] | undefined): MentionPart[] {
  if (!text || !identities?.length || (!text.includes('@') && !text.includes('＠'))) {
    return text ? [{ type: 'text', text }] : [];
  }
  const entries = getAliasIndex(identities);
  if (!entries.length) return [{ type: 'text', text }];

  const parts: MentionPart[] = [];
  let cursor = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch !== '@' && ch !== '＠') {
      i++;
      continue;
    }
    if (i > 0 && PREV_BLOCK_RE.test(text[i - 1]!)) {
      i++;
      continue;
    }
    const rest = text.slice(i + 1);
    const restLower = rest.toLowerCase();
    let matched: AliasEntry | undefined;
    for (const entry of entries) {
      if (rest.length < entry.alias.length || !restLower.startsWith(entry.lower)) continue;
      const nextChar = rest[entry.alias.length];
      const lastAliasChar = entry.alias[entry.alias.length - 1]!;
      if (nextChar && TRAILING_WORD_RE.test(nextChar) && ASCII_WORD_RE.test(lastAliasChar)) continue;
      matched = entry;
      break;
    }
    if (!matched) {
      i++;
      continue;
    }
    if (i > cursor) parts.push({ type: 'text', text: text.slice(cursor, i) });
    const end = i + 1 + matched.alias.length;
    parts.push({ type: 'mention', identity: matched.identity, text: text.slice(i, end) });
    cursor = end;
    i = end;
  }
  if (cursor < text.length) parts.push({ type: 'text', text: text.slice(cursor) });
  return parts;
}