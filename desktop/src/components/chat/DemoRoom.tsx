import React from 'react';
import { Avatar } from '../Avatar';
import { ChatBubble } from '../ChatBubble';
import { makeIdentity } from '../../lib/mentions';
import { CollapsibleTrace } from '../CollapsibleTrace';
import { AnswerComposer } from '../ChatComposer';
import {
  DEMO_ANSWER_AT,
  DEMO_ASK_AT,
  DEMO_CHOICES,
  DEMO_CREW,
  DEMO_FILES,
  DEMO_GOAL,
  DEMO_PLAN,
  DEMO_QUESTION,
  DEMO_TEAM_AT,
  DEMO_UPDATES,
  currentDemoWork,
  demoActivity,
  demoCrew,
  demoDelivery,
  demoEnd,
  demoMessages,
  demoNavDoneAt,
  demoPassAt,
  demoTestCount,
  demoTime,
  demoWork,
  isDemoAsking,
  isDemoDone,
  isDemoRunning,
  type DemoWork,
} from '../../lib/demoData';
import { ProcessGroup } from './ProcessGroup';
import { FeedEntry } from './FeedEntry';
import type { ChatPaneProps, Conversation } from './types';

/**
 * Offline demo rooms (dm / team / member) rendered from scripted demo data.
 *
 * Pure projection: every input comes from props, nothing is read from the live run.
 * Kept separate from the live renderer so demo fixtures can evolve without touching
 * production room logic.
 */
export interface DemoRoomInput {
  props: ChatPaneProps;
  /** Normalized demo room id: 'dm' | 'team' | 'root' | '<memberIndex>'. */
  safeDemoRoom: string;
  inbox: boolean;
  group: boolean;
  searchQuery: string;
  typeFilter: import('../../lib/chatModel').MessageFilter;
  teamMemberFilter: string;
  tracesEnabled: boolean;
  expandedTraces: Record<string, boolean>;
  toggleTrace: (key: string) => void;
  scrollToBottom: () => void;
  messageComposer: (defaultTarget: string, placeholder?: string, before?: React.ReactNode) => React.ReactNode;
  composerRef: React.RefObject<import('../ChatComposer').ComposerHandle | null>;
  /** Whether the room shows thinking/tool traces. */
  showTraces: boolean;
  /** Active room id used for demo follow-up routing. */
  activeRoom: string;
}

export function buildDemoConversation(input: DemoRoomInput): Conversation {
  const {
    props, safeDemoRoom, inbox, group, searchQuery, teamMemberFilter, typeFilter,
    tracesEnabled, expandedTraces, toggleTrace, scrollToBottom, messageComposer,
    composerRef, showTraces, activeRoom,
  } = input;
  const {
    demoMoment: demo, demoOption, demoDraft, demoFollowUps,
    onSelectRoom, onOpenDemoFile, onOpenPreview, onSelectDemoOption,
    onChangeDemoDraft, onSubmitDemoAnswer,
  } = props;

  const asking = isDemoAsking(demo);
  const work = demoWork(demo);
  const crew = demoCrew(demo);
  const needle = searchQuery.trim().toLowerCase();

  const demoRoomForMemberIdx = (idx: number) => (idx === 0 ? 'root' : String(idx));
  const demoIdentities = DEMO_CREW.map((m) => makeIdentity(String(m.id), m.name, m.color, { face: m.face, cls: m.cls }));

  const demoMemberObj =
    safeDemoRoom === 'root'
      ? DEMO_CREW[0]!
      : safeDemoRoom !== 'dm' && safeDemoRoom !== 'team'
        ? DEMO_CREW[Number(safeDemoRoom)]
        : undefined;

  const renderDemoMsg = (
    who: number,
    time: string,
    rawText: string,
    opts: {
      to?: number | null;
      toUser?: boolean;
      variant?: 'default' | 'ask' | 'deliver' | 'notify' | 'peer';
      badge?: string;
      key?: string | number;
      children?: React.ReactNode;
      compact?: boolean;
      animatePop?: boolean;
      clickable?: boolean;
      allowMention?: boolean;
    } = {},
  ) => {
    if (who === -1) {
      const rcpt = opts.to !== undefined && opts.to !== null ? DEMO_CREW[opts.to] : undefined;
      const rcptRoom = rcpt ? demoRoomForMemberIdx(rcpt.id) : undefined;
      return (
        <ChatBubble
          key={opts.key}
          role="user"
          senderName="你"
          senderColor="var(--m-you)"
          recipients={rcpt ? [{
            id: String(rcpt.id),
            name: rcpt.name,
            color: rcpt.color,
            identity: makeIdentity(String(rcpt.id), rcpt.name, rcpt.color, rcpt),
            onClick: rcptRoom && opts.clickable && rcptRoom !== safeDemoRoom
              ? () => onSelectRoom(rcptRoom)
              : undefined,
          }] : undefined}
          mentions={demoIdentities}
          time={time}
          text={rawText}
          animatePop={opts.animatePop}
        >
          {opts.children}
        </ChatBubble>
      );
    }
    const m = DEMO_CREW[who]!;
    const rcpt = opts.to !== undefined && opts.to !== null ? DEMO_CREW[opts.to] : undefined;
    const recipientName = opts.toUser ? '你' : rcpt?.name;
    const recipientColor = opts.toUser ? 'var(--m-you)' : rcpt?.color;
    const senderTargetRoom = demoRoomForMemberIdx(who);
    const rcptTargetRoom = rcpt ? demoRoomForMemberIdx(rcpt.id) : undefined;
    return (
      <ChatBubble
        key={opts.key}
        role="agent"
        senderName={m.name}
        senderColor={m.color}
        avatarFace={m.face}
        avatarCls={m.cls}
        recipients={recipientName ? [{
          id: opts.toUser ? 'user' : rcpt ? String(rcpt.id) : undefined,
          name: recipientName,
          color: recipientColor,
          identity: opts.toUser
            ? demoIdentities.find((identity) => identity.isUser) ?? makeIdentity('user', recipientName, recipientColor)
            : rcpt ? makeIdentity(String(rcpt.id), rcpt.name, rcpt.color, rcpt) : undefined,
          onClick: opts.clickable && rcptTargetRoom && rcptTargetRoom !== safeDemoRoom
            ? () => onSelectRoom(rcptTargetRoom)
            : undefined,
        }] : undefined}
        mentions={demoIdentities}
        onClickSender={
          opts.clickable && senderTargetRoom !== safeDemoRoom
            ? () => onSelectRoom(senderTargetRoom)
            : undefined
        }
        onMentionSender={
          opts.allowMention && !(asking && (safeDemoRoom === 'dm' || safeDemoRoom === 'team'))
            ? () => composerRef.current?.mention(String(who))
            : undefined
        }
        time={time}
        variant={opts.variant}
        badge={opts.badge}
        text={rawText}
        compact={opts.compact}
        animatePop={opts.animatePop}
      >
        {opts.children}
      </ChatBubble>
    );
  };

  const renderWork = (item: DemoWork, key: string, showAgent = false, indented = true) => {
    const m = DEMO_CREW[item.from]!;
    const running = isDemoRunning(item, demo);
    const targetRoom = demoRoomForMemberIdx(item.from);
    const openFile = item.file === undefined ? undefined : () => onOpenDemoFile(item.file!);
    return (
      <CollapsibleTrace
        key={key}
        kind={item.kind === 'think' ? 'think' : 'tool'}
        status={running ? 'running' : item.exitCode ? 'error' : 'done'}
        agentName={showAgent ? m.name : undefined}
        agentColor={showAgent ? m.color : undefined}
        toolName={item.toolName}
        summary={item.summary}
        detailText={item.detail}
        resultText={running ? undefined : item.result}
        exitCode={running ? undefined : item.exitCode}
        durationMs={running ? undefined : (item.end - item.start) * 1000}
        diffFilePath={openFile && item.summary}
        onOpenDiff={openFile}
        onJumpAgent={showAgent && targetRoom !== safeDemoRoom ? () => onSelectRoom(targetRoom) : undefined}
        open={Boolean(expandedTraces[key])}
        onToggleOpen={() => toggleTrace(key)}
        indented={indented}
      />
    );
  };

  type DemoFeedNode = { at: number; key: string; searchText: string; actors: number[]; node: React.ReactNode };

  /** What this room shows over the whole script; the clock decides how much of it has happened. */
  const demoNodes: DemoFeedNode[] = (() => {
    const list: DemoFeedNode[] = [];
    const memberId = demoMemberObj?.id;
    const shows = (...rooms: Array<'dm' | 'team' | number>) =>
      rooms.some((room) => (room === 'dm' ? inbox : room === 'team' ? group : room === memberId));
    /** Rooms shared with other members spell out who is being addressed. */
    const shared = inbox || group;
    const say = (
      id: string, at: number, who: number, text: string, actors: number[],
      opts: Parameters<typeof renderDemoMsg>[3] = {},
    ) => {
      const key = `${safeDemoRoom}-${id}`;
      list.push({
        at, key, actors, searchText: `${actors.map((i) => DEMO_CREW[i]!.name).join(' ')} ${opts.badge ?? ''} ${text}`,
        node: renderDemoMsg(who, demoTime(at), text, { key, clickable: true, allowMention: who >= 0, ...opts }),
      });
    };
    const note = (id: string, at: number, text: string, actors: number[], action?: React.ReactNode) => {
      const key = `${safeDemoRoom}-${id}`;
      list.push({
        at, key, actors, searchText: text,
        node: <div className="sys-pill-row" key={key}><span>{text} · {demoTime(at)}{action}</span></div>,
      });
    };

    // Work comes first: at the same second it ends before its message goes out.
    if (!inbox && showTraces) {
      for (const item of work) {
        // Running work in the team room sits below the history until it finishes.
        if (!shows('team', item.from) || (group && isDemoRunning(item, demo))) continue;
        const key = `${safeDemoRoom}-work-${item.id}`;
        list.push({
          at: isDemoRunning(item, demo) ? item.start : item.end, key, actors: [item.from],
          searchText: `${DEMO_CREW[item.from]!.name} ${item.label} ${item.summary} ${item.detail} ${item.result ?? ''}`,
          node: renderWork(item, key, group),
        });
      }
    }

    if (shows('dm', 'team', 0)) {
      say('goal', 0, -1, DEMO_GOAL, [0], shared ? { to: 0 } : {});
      if (shared) {
        note('join', DEMO_TEAM_AT, inbox ? '领队 组建了团队：theme、nav、check' : '领队 邀请 theme、nav、check 加入群聊', [0, 1, 2, 3],
          inbox && <button type="button" className="sys-pill-link" onClick={() => onSelectRoom('team')}>进入群聊 →</button>);
      }
      if (!group) say('plan', DEMO_TEAM_AT, 0, DEMO_PLAN, [0]);
      say('ask', DEMO_ASK_AT, 0, DEMO_QUESTION, [0], {
        toUser: group, variant: asking ? 'ask' : 'default', badge: '请示',
        children: (
          <div className="chat-plain">
            {DEMO_QUESTION}
            {asking && <button className="inline-link" onClick={onOpenPreview}>查看 320px 预览 →</button>}
          </div>
        ),
      });
      say('answer', DEMO_ANSWER_AT, -1, demo.answer, [0], shared ? { to: 0 } : {});
      say('delivery', demoEnd(demo.choice), 0, demoDelivery(demo.choice), [0], { toUser: group, variant: 'deliver', badge: '交付' });
    }
    if (shows('dm', 'team', 2)) {
      say('update', demoNavDoneAt(demo.choice), 2, DEMO_UPDATES[demo.choice], [2], {
        toUser: group, variant: 'notify', badge: '进展',
        children: (
          <div className="chat-plain">
            {DEMO_UPDATES[demo.choice]}
            <button className="inline-link" onClick={() => onOpenDemoFile(1)}>查看 Nav.tsx 改动 →</button>
          </div>
        ),
      });
    }
    if (shared) note('pass', demoPassAt(demo.choice), `✓ ${demoTestCount(demo.choice)} 项测试通过`, [3]);

    if (!inbox) {
      for (const message of demoMessages(demo)) {
        if (!shows('team', message.from, message.to)) continue;
        say(`msg-${message.at}`, message.at, message.from, message.text, [message.from, message.to],
          { to: message.to, ...(group ? {} : { variant: 'peer', badge: '协作' }) });
      }
    }

    const seconds = (time: string) => time.split(':').reduce((sum, part) => sum * 60 + Number(part), 0);
    demoFollowUps.forEach((followUp, index) => {
      const to = followUp.toIdx ?? (/^[1-3]$/.test(followUp.room) ? Number(followUp.room) : 0);
      if (!shows('dm', 'team', to)) return;
      say(`follow-${index}`, seconds(followUp.t), -1, followUp.text, [to], { animatePop: true, ...(shared ? { to } : {}) });
    });

    return list.filter((entry) => {
      if (entry.at > demo.clock) return false;
      if (teamMemberFilter && !entry.actors.includes(Number(teamMemberFilter))) return false;
      if (typeFilter) {
        const node = React.isValidElement(entry.node) ? entry.node.props as { kind?: string; variant?: string; className?: string } : {};
        const category = node.kind === 'think' || node.kind === 'tool' ? 'trace' : node.variant === 'deliver' ? 'deliver' : node.className === 'sys-pill-row' ? 'system' : 'message';
        if (category !== typeFilter) return false;
      }
      return !needle || entry.searchText.toLowerCase().includes(needle);
    }).sort((a, b) => a.at - b.at);
  })();

  const members = crew.map((m) => {
    const working = Boolean(currentDemoWork(m.id, demo));
    return {
      activity: demoActivity(m.id, demo),
      state: working ? 'running' : isDemoDone(demo) ? 'done' : 'idle',
      id: String(m.id),
      name: m.name,
      room: demoRoomForMemberIdx(m.id),
      working,
      parentId: m.root ? null : '0',
      avatar: () => m,
      profile: () => ({
        name: m.name,
        model: m.model,
        initialInstructions: m.role,
        writablePaths: [m.paths],
        contacts: [
          ...(m.root || m.id === 2 ? ['你'] : []),
          ...crew.filter((peer) => peer !== m).map((peer) => peer.name),
        ],
        capabilities: m.tools.map((name) => ({ name, delegable: m.root, deferred: false })),
        touchedFiles: DEMO_FILES.filter((file) => file.owner === m.id && file.writtenAt <= demo.clock).map((file) => file.dir + file.name),
        onOpenFile: (path: string) => onOpenDemoFile(DEMO_FILES.findIndex((file) => file.dir + file.name === path)),
      }),
      zeroTokSleeping: !working && !isDemoDone(demo),
      roleBadge: m.id === 0 ? '领队' : m.id === 2 ? '直连' : '内部邮箱',
    };
  });
  const workingCount = members.filter((m) => m.working).length;
  const pending = asking ? DEMO_CREW[0]!.name : undefined;
  const answering = !!pending && (inbox || group || activeRoom === 'root');
  const choices = DEMO_CHOICES.map((label, i) => ({ key: i ? 'B' : 'A', label }));
  const feedback = group && tracesEnabled && !needle && (!typeFilter || typeFilter === 'trace')
    ? work.filter((item) => isDemoRunning(item, demo) && (!teamMemberFilter || teamMemberFilter === String(item.from)))
    : [];
  return {
    name: demoMemberObj?.name ?? (inbox ? '我的消息' : '团队群聊'),
    subtitle: demoMemberObj
      ? `${demoMemberObj.model} · ${demoActivity(demoMemberObj.id, demo)}`
      : inbox ? (pending ? `${pending} 等你回复` : '你与成员之间的消息')
        : workingCount ? `${members.length} 名成员 · ${workingCount} 人工作中` : `${members.length} 名成员`,
    avatar: demoMemberObj
      ? <Avatar face={demoMemberObj.face} cls={demoMemberObj.cls} />
      : <Avatar kind={inbox ? 'dm' : 'group'} />,
    members,
    pending,
    answering,
    count: demoNodes.length,
    keys: demoNodes.map(n => n.key),
    renderPage: (start, end) => {
      const rows: React.ReactNode[] = [];
      const traceKind = (n: DemoFeedNode | undefined) => {
        if (!n || !React.isValidElement(n.node)) return undefined;
        const p = n.node.props as { kind?: string; status?: string };
        return p.status === 'done' && (p.kind === 'tool' || p.kind === 'think') ? p.kind : undefined;
      };
      for (let i = start; i < Math.min(end, demoNodes.length); i++) {
        const n = demoNodes[i]!;
        let last = i;
        if (!needle && traceKind(n)) while (last + 1 < Math.min(end, demoNodes.length) && traceKind(demoNodes[last + 1])) last++;
        const row = (node: React.ReactNode) => <FeedEntry key={n.key} entryKey={n.key} expanded={expandedTraces[`bubble_${n.key}`]} onToggle={() => toggleTrace(`bubble_${n.key}`)}>{node}</FeedEntry>;
        if (last > i) {
          const batch = demoNodes.slice(i, last + 1);
          const tools = batch.filter(n => traceKind(n) === 'tool').length;
          const key = `process_${n.key}`;
          rows.push(row(<ProcessGroup tools={tools} thoughts={batch.length - tools} members={batch.flatMap(n => n.actors.map(id => DEMO_CREW[id]!.name))} open={Boolean(expandedTraces[key])} onToggle={() => toggleTrace(key)}>{() => batch.map(n => <React.Fragment key={n.key}>{n.node}</React.Fragment>)}</ProcessGroup>));
          i = last;
        } else rows.push(row(n.node));
      }
      return rows;
    },
    feedback: feedback.length ? feedback.map((item) => renderWork(item, `dock-${item.id}`, true, false)) : null,
    composer: answering ? (
      <AnswerComposer
        name={pending!} choices={choices} selected={choices[demoOption]!.key} note={demoDraft}
        onSelect={(key) => onSelectDemoOption(key === 'A' ? 0 : 1)} onNote={onChangeDemoDraft}
        onPreview={onOpenPreview} onSend={() => { scrollToBottom(); onSubmitDemoAnswer(); }}
      />
    ) : messageComposer(String(demoMemberObj?.id ?? 0)),
  };
}
