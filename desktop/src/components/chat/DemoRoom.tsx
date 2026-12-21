import React from 'react';
import { Avatar } from '../Avatar';
import { ChatBubble } from '../ChatBubble';
import { makeIdentity } from '../../lib/mentions';
import { CollapsibleTrace } from '../CollapsibleTrace';
import { AnswerComposer } from '../ChatComposer';
import {
  DEMO_CHOICES,
  DEMO_CREW,
  DEMO_FILES,
  DEMO_GOAL,
  DEMO_LONG_DELIVERY,
  DEMO_MAIN_TRACES,
  DEMO_MEMBER_LOGS,
  DEMO_PLAN,
  DEMO_QUESTION,
  DEMO_STATES,
  DEMO_UPDATES,
  getDemoLiveDockTraces,
  getDemoMessages,
  isDemoWorking,
  type DemoTraceItem,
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
    demoStep, demoOption, demoOpted, demoDraft, demoAnswerText, demoFollowUps,
    onSelectRoom, onOpenDemoFile, onOpenPreview, onSelectDemoOption,
    onChangeDemoDraft, onSubmitDemoAnswer,
  } = props;

  const ms = getDemoMessages(demoStep, demoAnswerText);
  const planText = DEMO_PLAN;
  const askText = DEMO_QUESTION;
  const navUpdate = DEMO_UPDATES[demoOpted]!;
  const workers = [0, 1, 2, 3].filter((i) => isDemoWorking(demoStep, i));
  const demoDockTraces = getDemoLiveDockTraces(demoStep);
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
          senderColor="var(--y)"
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
    const recipientColor = opts.toUser ? 'var(--y)' : rcpt?.color;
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
          opts.allowMention && !(demoStep === 3 && (safeDemoRoom === 'dm' || safeDemoRoom === 'team'))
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

  const renderDemoTrace = (trace: DemoTraceItem, key: string, showAgent = false, indented = true) => {
    const m = DEMO_CREW[trace.from]!;
    const targetRoom = demoRoomForMemberIdx(trace.from);
    return (
      <CollapsibleTrace
        key={key}
        kind={trace.kind}
        status={trace.status}
        agentName={showAgent ? m.name : undefined}
        agentColor={showAgent ? m.color : undefined}
        toolName={trace.toolName}
        summary={trace.summary}
        detailText={trace.detailText}
        resultText={trace.resultText}
        exitCode={trace.exitCode}
        durationMs={trace.durationMs}
        diffFilePath={trace.fileIdx !== undefined ? trace.summary : undefined}
        onOpenDiff={trace.fileIdx !== undefined ? () => onOpenDemoFile(trace.fileIdx!) : undefined}
        onJumpAgent={
          showAgent && targetRoom !== safeDemoRoom ? () => onSelectRoom(targetRoom) : undefined
        }
        open={Boolean(expandedTraces[key])}
        onToggleOpen={() => toggleTrace(key)}
        indented={indented}
      />
    );
  };

  type DemoFeedNode = { t: string; key: string; searchText: string; actors?: number[]; node: React.ReactNode };

  const demoNodes: DemoFeedNode[] = (() => {
    const list: DemoFeedNode[] = [];

    if (safeDemoRoom === 'dm') {
      // Pure "Messages directly with User" inbox (zero peer chatter, zero traces)
      list.push({
        t: '00:00',
        key: 'dm-goal',
        searchText: `你 领队 ${DEMO_GOAL}`,
        node: renderDemoMsg(-1, '00:00', DEMO_GOAL, { to: 0, key: 'dm-goal', clickable: true }),
      });

      if (demoStep >= 1) {
        list.push({
          t: '00:14',
          key: 'dm-spawn',
          searchText: '领队 组建了团队 theme nav check',
          node: (
            <div className="sys-pill-row" key="dm-spawn">
              <span>
                领队 组建了团队：theme、nav、check · 00:14
                <button
                  type="button"
                  className="sys-pill-link"
                  onClick={() => onSelectRoom('team')}
                >
                  进入群聊 →
                </button>
              </span>
            </div>
          ),
        });
        list.push({
          t: '00:14',
          key: 'dm-plan',
          searchText: `领队 ${planText}`,
          node: renderDemoMsg(0, '00:14', planText, {
            key: 'dm-plan',
            clickable: true,
            allowMention: true,
          }),
        });
      }

      if (demoStep >= 3) {
        list.push({
          t: '01:28',
          key: 'dm-ask',
          searchText: `领队 请示 ${askText}`,
          node: renderDemoMsg(0, '01:28', askText, {
            variant: demoStep === 3 ? 'ask' : 'default',
            badge: '请示',
            key: 'dm-ask',
            clickable: true,
            allowMention: true,
            children: (
              <div className="chat-plain">
                {askText}
                {demoStep === 3 && (
                  <button className="inline-link" onClick={onOpenPreview}>
                    查看 320px 预览 →
                  </button>
                )}
              </div>
            ),
          }),
        });
      }

      if (demoStep >= 4) {
        list.push({
          t: '01:29',
          key: 'dm-ans',
          searchText: `你 领队 ${demoAnswerText}`,
          node: renderDemoMsg(-1, '01:29', demoAnswerText, { to: 0, key: 'dm-ans', clickable: true }),
        });
        list.push({
          t: '01:43',
          key: 'dm-nav-fix',
          searchText: `nav ${navUpdate}`,
          node: renderDemoMsg(2, '01:43', navUpdate, {
            variant: 'notify',
            badge: '进展',
            key: 'dm-nav-fix',
            clickable: true,
            allowMention: true,
            children: (
              <div className="chat-plain">
                {navUpdate}
                <button className="inline-link" onClick={() => onOpenDemoFile(1)}>
                  查看 Nav.tsx 改动 →
                </button>
              </div>
            ),
          }),
        });
      }

      if (demoStep >= 5) {
        list.push({
          t: '02:01',
          key: 'dm-pass',
          searchText: '12 项测试通过',
          node: (
            <div className="sys-pill-row" key="dm-pass">
              <span>✓ 12 项测试通过 · 02:01</span>
            </div>
          ),
        });
        list.push({
          t: '02:04',
          key: 'dm-del',
          searchText: `领队 交付 ${DEMO_LONG_DELIVERY}`,
          node: renderDemoMsg(0, '02:04', DEMO_LONG_DELIVERY, {
            variant: 'deliver',
            badge: '交付',
            key: 'dm-del',
            clickable: true,
            allowMention: true,
          }),
        });
      }

      demoFollowUps.forEach((fu, idx) => {
        const toIdx =
          fu.toIdx ??
          (fu.room === 'root' || fu.room === 'dm'
            ? 0
            : ['1', '2', '3'].includes(fu.room)
              ? Number(fu.room)
              : 0);
        list.push({
          t: fu.t,
          key: `dm-fu-${idx}`,
          searchText: `你 ${DEMO_CREW[toIdx]?.name ?? ''} ${fu.text}`,
          node: renderDemoMsg(-1, fu.t, fu.text, {
            to: toIdx,
            key: `dm-fu-${idx}`,
            clickable: true,
            animatePop: true,
          }),
        });
      });

      list.sort((a, b) => a.t.localeCompare(b.t));
    } else if (safeDemoRoom === 'team') {
      // Complete team feed: EVERYTHING chronologically!
      list.push({
        t: '00:00',
        key: 'tm-goal',
        searchText: `你 领队 ${DEMO_GOAL}`,
        actors: [0],
        node: renderDemoMsg(-1, '00:00', DEMO_GOAL, { to: 0, key: 'tm-goal', clickable: true }),
      });

      if (showTraces) {
        DEMO_MAIN_TRACES.filter((t) => t.step <= demoStep).forEach((t, i) => {
          list.push({
            t: t.time,
            key: `tm_tr_${t.step}_${i}`,
            searchText: `${DEMO_CREW[t.from]!.name} ${t.summary} ${t.detailText} ${t.resultText ?? ''}`,
            actors: [t.from],
            node: renderDemoTrace(t, `tm_tr_${t.step}_${i}`, true),
          });
        });
        [1, 2, 3].forEach((mIdx) => {
          (DEMO_MEMBER_LOGS[mIdx] ?? [])
            .filter((x) => x[0] <= demoStep && !(mIdx === 3 && demoStep >= 5 && x[2] === '运行 npm test'))
            .forEach(([_, t, s, fIdx], idx) => {
              const traceKey = `tm_log_${mIdx}_${idx}`;
              const toolName = s.startsWith('运行')
                ? 'shell'
                : s.startsWith('✎')
                  ? 'edit'
                  : s.startsWith('读取')
                    ? 'read'
                    : undefined;
              const m = DEMO_CREW[mIdx]!;
              list.push({
                t,
                key: traceKey,
                searchText: `${m.name} ${s}`,
                actors: [mIdx],
                node: (
                  <CollapsibleTrace
                    key={traceKey}
                    kind="tool"
                    status="done"
                    agentName={m.name}
                    agentColor={m.color}
                    toolName={toolName}
                    summary={s.replace(/^(?:✎\s+[AM]\s+|运行\s+|读取\s+)/, '')}
                    detailText={s}
                    resultText={fIdx !== undefined ? '文件已更新，点击 Diff 可查看具体变更。' : '执行完成。'}
                    diffFilePath={fIdx !== undefined ? s.replace(/^✎\s+[AM]\s+/, '') : undefined}
                    onOpenDiff={fIdx !== undefined ? () => onOpenDemoFile(fIdx) : undefined}
                    onJumpAgent={() => onSelectRoom(String(mIdx))}
                    open={Boolean(expandedTraces[traceKey])}
                    onToggleOpen={() => toggleTrace(traceKey)}
                  />
                ),
              });
            });
        });
      }

      if (demoStep >= 1) {
        list.push({
          t: '00:14',
          key: 'tm-join',
          searchText: '领队 邀请 theme nav check 加入群聊',
          actors: [0, 1, 2, 3],
          node: (
            <div className="sys-pill-row" key="tm-join">
              <span>领队 邀请 theme、nav、check 加入群聊 · 00:14</span>
            </div>
          ),
        });
      }

      ms.forEach(([_, a, b, t, s], idx) => {
        list.push({
          t,
          key: `tm-msg-${idx}`,
          searchText: `${DEMO_CREW[a]!.name} ${DEMO_CREW[b]!.name} ${s}`,
          actors: [a, b],
          node: renderDemoMsg(a, t, s, {
            to: b,
            key: `tm-msg-${idx}`,
            clickable: true,
            allowMention: true,
          }),
        });
      });

      if (demoStep >= 3) {
        list.push({
          t: '01:28',
          key: 'tm-ask',
          searchText: `领队 请示 ${askText}`,
          actors: [0],
          node: renderDemoMsg(0, '01:28', askText, {
            toUser: true,
            variant: demoStep === 3 ? 'ask' : 'default',
            badge: '请示',
            key: 'tm-ask',
            clickable: true,
            allowMention: true,
          }),
        });
      }

      if (demoStep >= 4) {
        list.push({
          t: '01:29',
          key: 'tm-ans',
          searchText: `你 领队 ${demoAnswerText}`,
          actors: [0],
          node: renderDemoMsg(-1, '01:29', demoAnswerText, {
            to: 0,
            key: 'tm-ans',
            clickable: true,
          }),
        });
        list.push({
          t: '01:43',
          key: 'tm-nav-fix',
          searchText: `nav ${navUpdate}`,
          actors: [2],
          node: renderDemoMsg(2, '01:43', navUpdate, {
            toUser: true,
            variant: 'notify',
            badge: '进展',
            key: 'tm-nav-fix',
            clickable: true,
            allowMention: true,
            children: (
              <div className="chat-plain">
                {navUpdate}
                <button className="inline-link" onClick={() => onOpenDemoFile(1)}>
                  查看 Nav.tsx 改动 →
                </button>
              </div>
            ),
          }),
        });
      }

      if (demoStep >= 5) {
        list.push({
          t: '02:01',
          key: 'tm-pass',
          searchText: '验收通过 12 项测试',
          actors: [3],
          node: (
            <div className="sys-pill-row" key="tm-pass">
              <span>✓ 验收通过 · 12 项测试全绿 · 02:01</span>
            </div>
          ),
        });
        list.push({
          t: '02:04',
          key: 'tm-del',
          searchText: `领队 交付 ${DEMO_LONG_DELIVERY}`,
          actors: [0],
          node: renderDemoMsg(0, '02:04', DEMO_LONG_DELIVERY, {
            toUser: true,
            variant: 'deliver',
            badge: '交付',
            key: 'tm-del',
            clickable: true,
            allowMention: true,
          }),
        });
      }

      demoFollowUps.forEach((fu, idx) => {
        const toIdx =
          fu.toIdx ??
          (fu.room === 'root' || fu.room === 'dm'
            ? 0
            : ['1', '2', '3'].includes(fu.room)
              ? Number(fu.room)
              : 0);
        list.push({
          t: fu.t,
          key: `tm-fu-${idx}`,
          searchText: `你 ${DEMO_CREW[toIdx]?.name ?? ''} ${fu.text}`,
          actors: [toIdx],
          node: renderDemoMsg(-1, fu.t, fu.text, {
            to: toIdx,
            key: `tm-fu-${idx}`,
            clickable: true,
            animatePop: true,
          }),
        });
      });

      list.sort((a, b) => a.t.localeCompare(b.t));
    } else {
      // Unified Member Room (BOTH 领队 `root` AND crew `1`/`2`/`3`!):
      // User <-> Member + Member <-> Peers (`协作`) + Member's own traces
      const id = safeDemoRoom === 'root' ? 0 : Number(safeDemoRoom);

      if (id === 0) {
        list.push({
          t: '00:00',
          key: 'r-goal',
          searchText: `你 ${DEMO_GOAL}`,
          node: renderDemoMsg(-1, '00:00', DEMO_GOAL, { key: 'r-goal' }),
        });
        if (demoStep >= 1) {
          list.push({
            t: '00:14',
            key: 'r-plan',
            searchText: `领队 ${planText}`,
            node: renderDemoMsg(0, '00:14', planText, { key: 'r-plan' }),
          });
        }
        if (demoStep >= 3) {
          list.push({
            t: '01:28',
            key: 'r-ask',
            searchText: `领队 请示 ${askText}`,
            node: renderDemoMsg(0, '01:28', askText, {
              variant: demoStep === 3 ? 'ask' : 'default',
              badge: '请示',
              key: 'r-ask',
              children: (
                <div className="chat-plain">
                  {askText}
                  {demoStep === 3 && (
                    <button className="inline-link" onClick={onOpenPreview}>
                      查看 320px 预览 →
                    </button>
                  )}
                </div>
              ),
            }),
          });
        }
        if (demoStep >= 4) {
          list.push({
            t: '01:29',
            key: 'r-ans',
            searchText: `你 ${demoAnswerText}`,
            node: renderDemoMsg(-1, '01:29', demoAnswerText, { key: 'r-ans' }),
          });
        }
        if (demoStep >= 5) {
          list.push({
            t: '02:04',
            key: 'r-del',
            searchText: `领队 交付 ${DEMO_LONG_DELIVERY}`,
            node: renderDemoMsg(0, '02:04', DEMO_LONG_DELIVERY, {
              variant: 'deliver',
              badge: '交付',
              key: 'r-del',
            }),
          });
        }
      }

      if (showTraces) {
        DEMO_MAIN_TRACES.filter((t) => t.from === id && t.step <= demoStep).forEach((t, i) => {
          list.push({
            t: t.time,
            key: `dm_tr_${id}_${i}`,
            searchText: `${t.summary} ${t.detailText} ${t.resultText ?? ''}`,
            node: renderDemoTrace(t, `dm_tr_${id}_${i}`),
          });
        });
        if (id !== 0) {
          (DEMO_MEMBER_LOGS[id] ?? [])
            .filter((x) => x[0] <= demoStep && !(id === 3 && demoStep >= 5 && x[2] === '运行 npm test'))
            .forEach(([_, t, s, fIdx], idx) => {
              const traceKey = `dlog_${id}_${idx}`;
              const toolName = s.startsWith('运行')
                ? 'shell'
                : s.startsWith('✎')
                  ? 'edit'
                  : s.startsWith('读取')
                    ? 'read'
                    : undefined;
              list.push({
                t,
                key: traceKey,
                searchText: s,
                node: (
                  <CollapsibleTrace
                    key={traceKey}
                    kind="tool"
                    status="done"
                    toolName={toolName}
                    summary={s.replace(/^(?:✎\s+[AM]\s+|运行\s+|读取\s+)/, '')}
                    detailText={s}
                    resultText={fIdx !== undefined ? '文件已更新，点击 Diff 可查看具体变更。' : '执行完成。'}
                    diffFilePath={fIdx !== undefined ? s.replace(/^✎\s+[AM]\s+/, '') : undefined}
                    onOpenDiff={fIdx !== undefined ? () => onOpenDemoFile(fIdx) : undefined}
                    open={Boolean(expandedTraces[traceKey])}
                    onToggleOpen={() => toggleTrace(traceKey)}
                  />
                ),
              });
            });
        }
      }

      // Peer messages involving this member (including 领队!)
      ms.filter((a) => a[1] === id || a[2] === id).forEach(([_, a, b, t, s], idx) => {
        list.push({
          t,
          key: `m-${id}-${idx}`,
          searchText: `${DEMO_CREW[a]!.name} ${DEMO_CREW[b]!.name} ${s}`,
          node: renderDemoMsg(a, t, s, {
            to: b,
            key: `m-${id}-${idx}`,
            variant: 'peer',
            badge: '协作',
            clickable: true,
          }),
        });
      });

      // Nav's direct progress update to User at step 4
      if (id === 2 && demoStep >= 4) {
        list.push({
          t: '01:43',
          key: 'dm-nav-fix',
          searchText: `nav ${navUpdate}`,
          node: renderDemoMsg(2, '01:43', navUpdate, {
            variant: 'notify',
            badge: '进展',
            key: 'dm-nav-fix',
            children: (
              <div className="chat-plain">
                {navUpdate}
                <button className="inline-link" onClick={() => onOpenDemoFile(1)}>
                  查看 Nav.tsx 改动 →
                </button>
              </div>
            ),
          }),
        });
      }

      // User follow-ups addressed to this member
      demoFollowUps
        .filter((fu) => fu.toIdx === id || fu.room === safeDemoRoom)
        .forEach((fu, idx) => {
          list.push({
            t: fu.t,
            key: `fu-m-${id}-${idx}`,
            searchText: `你 ${fu.text}`,
            node: renderDemoMsg(-1, fu.t, fu.text, { key: `fu-m-${id}-${idx}`, animatePop: true }),
          });
        });

      list.sort((a, b) => a.t.localeCompare(b.t));
    }

    return list.filter((entry) => {
      if (teamMemberFilter) {
        const idxFilter = Number(teamMemberFilter);
        if (entry.actors ? !entry.actors.includes(idxFilter) : !entry.searchText.includes(DEMO_CREW[idxFilter]?.name ?? ' ')) return false;
      }
      if (typeFilter) {
        const node = React.isValidElement(entry.node) ? entry.node.props as { kind?: string; variant?: string; className?: string } : {};
        const category = node.kind === 'think' || node.kind === 'tool' ? 'trace' : node.variant === 'deliver' ? 'deliver' : node.className === 'sys-pill-row' ? 'system' : 'message';
        if (category !== typeFilter) return false;
      }
      if (needle && !entry.searchText.toLowerCase().includes(needle)) return false;
      return true;
    });
  })();

  const members = DEMO_CREW.slice(0, demoStep >= 1 ? DEMO_CREW.length : 1).map((m) => ({
    activity: DEMO_STATES[m.id]?.[demoStep] ?? '已休眠，收到新消息后自动唤醒',
    state: isDemoWorking(demoStep, m.id) ? 'running' : demoStep === 5 ? 'done' : 'idle',
    id: String(m.id),
    name: m.name,
    room: demoRoomForMemberIdx(m.id),
    working: isDemoWorking(demoStep, m.id),
    parentId: m.root ? null : '0',
    avatar: () => m,
    profile: () => ({
      name: m.name,
      model: m.model,
      initialInstructions: m.role,
      writablePaths: [m.paths],
      contacts: [
        ...(m.root || m.id === 2 ? ['你'] : []),
        ...DEMO_CREW.filter((peer) => peer !== m && (demoStep >= 1 || peer.root)).map((peer) => peer.name),
      ],
      capabilities: m.tools.map((name) => ({ name, delegable: m.root, deferred: false })),
      touchedFiles: demoStep >= 2 ? DEMO_FILES.filter((file) => file.owner === m.id).map((file) => file.dir + file.name) : [],
      onOpenFile: (path: string) => onOpenDemoFile(DEMO_FILES.findIndex((file) => file.dir + file.name === path)),
    }),
    zeroTokSleeping: !isDemoWorking(demoStep, m.id) && demoStep < 5,
    roleBadge: m.id === 0 ? '领队' : m.id === 2 ? '直连' : '内部邮箱',
  }));
  const pending = demoStep === 3 ? DEMO_CREW[0]!.name : undefined;
  const answering = !!pending && (inbox || group || activeRoom === 'root');
  const choices = DEMO_CHOICES.map((label, i) => ({ key: i ? 'B' : 'A', label }));
  const feedback = group && tracesEnabled && !needle && (!typeFilter || typeFilter === 'trace')
    ? demoDockTraces.filter((t) => !teamMemberFilter || teamMemberFilter === String(t.from))
    : [];
  return {
    name: demoMemberObj?.name ?? (inbox ? '我的消息' : '团队群聊'),
    subtitle: demoMemberObj
      ? `${demoMemberObj.model} · ${DEMO_STATES[demoMemberObj.id]?.[demoStep]}`
      : inbox ? (pending ? `${pending} 等你回复` : '你与成员之间的消息')
        : `${members.length} 名成员 · ${workers.length} 人工作中`,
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
          rows.push(row(<ProcessGroup tools={tools} thoughts={batch.length - tools} members={batch.flatMap(n => (n.actors ?? []).map(id => DEMO_CREW[id]?.name ?? String(id)))} open={Boolean(expandedTraces[key])} onToggle={() => toggleTrace(key)}>{() => batch.map(n => <React.Fragment key={n.key}>{n.node}</React.Fragment>)}</ProcessGroup>));
          i = last;
        } else rows.push(row(n.node));
      }
      return rows;
    },
    feedback: feedback.length ? feedback.map((t) => renderDemoTrace(t, `dock_${t.from}_${t.time}`, true, false)) : null,
    composer: answering ? (
      <AnswerComposer
        name={pending!} choices={choices} selected={choices[demoOption]!.key} note={demoDraft}
        onSelect={(key) => onSelectDemoOption(key === 'A' ? 0 : 1)} onNote={onChangeDemoDraft}
        onPreview={onOpenPreview} onSend={() => { scrollToBottom(); onSubmitDemoAnswer(); }}
      />
    ) : messageComposer(String(demoMemberObj?.id ?? 0)),
  };
}
