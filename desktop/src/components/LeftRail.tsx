import React, { useMemo, useState } from 'react';
import type { RunView } from '@claw-tui/model/view-model';
import { rootId } from '@claw-tui/adapter/reduce';
import { Avatar } from './Avatar';
import { Icon } from './Icons';
import { resolveMemberVisual } from '../lib/avatars';
import {
  dedupeViewItems,
  formatRoomPreviewLine,
  getAskerMemberRoomId,
  getRoomLastPreview,
} from '../lib/chatModel';
import {
  actorLabel,
  fmtElapsed,
  fmtRelTime,
  fmtRunCost,
  fmtTokens,
  memberStatusText,
  SPIN_FRAMES,
  totalViewTokens,
  type TouchedFileEntry,
} from '../lib/format';
import {
  DEMO_CREW,
  DEMO_FILES,
  DEMO_GOAL,
  DEMO_STATES,
  DEMO_TIMES,
  DEMO_TOKENS,
  getDemoMessages,
  isDemoWorking,
} from '../lib/demoData';
import type { AppMode, DrawerTab } from '../types/bridge';

export interface LeftRailProps {
  mode: AppMode;
  view: RunView;
  touchedFiles: TouchedFileEntry[];
  room: string;
  unreadByRoom: Record<string, number>;
  panelOpen: boolean;
  drawerTab: DrawerTab;
  selectedFilePath: string;
  demoStep: number;
  demoAnswerText: string;
  demoFileIdx: number;
  frame: number;
  nowMs: number;
  onSelectRoom: (room: string) => void;
  onSelectLiveFile: (path: string) => void;
  onSelectDemoFile: (idx: number) => void;
}

function fmtUnread(n: number | undefined): string {
  if (!n || n <= 0) return '';
  return n > 99 ? '99+' : String(n);
}

export function LeftRail({
  mode,
  view,
  touchedFiles,
  room,
  unreadByRoom,
  panelOpen,
  drawerTab,
  selectedFilePath,
  demoStep,
  demoAnswerText,
  demoFileIdx,
  frame,
  nowMs,
  onSelectRoom,
  onSelectLiveFile,
  onSelectDemoFile,
}: LeftRailProps) {
  const [filesCollapsed, setFilesCollapsed] = useState(false);
  const sp = SPIN_FRAMES[frame % SPIN_FRAMES.length]!;

  const dedupedItems = useMemo(
    () => (mode === 'live' ? dedupeViewItems(view.items) : []),
    [mode, view.items, view.items.length, view.seq],
  );

  if (mode === 'demo') {
    const ms = getDemoMessages(demoStep, demoAnswerText);
    const lastTeam = ms[ms.length - 1];
    const anyWorking = [0, 1, 2, 3].some((i) => isDemoWorking(demoStep, i));
    const visibleMembers = demoStep >= 1 ? [0, 1, 2, 3] : [0];
    const dmUnread = fmtUnread(unreadByRoom.dm);
    const teamUnread = fmtUnread(unreadByRoom.team);

    const demoDmPreview = (() => {
      if (demoStep === 3) return <span className="b2">总包 在等你回复…</span>;
      if (demoStep === 5) return '总包：暗色模式与移动端导航优化已完成…';
      if (demoStep === 4) return 'nav：窄屏布局已更新，可查看改动…';
      if (demoStep >= 1) return '总包：我让 theme 和 nav 并行实现…';
      return `你：${DEMO_GOAL}`;
    })();

    const demoTeamPreview = (() => {
      if (demoStep === 5) return '总包 → 你：暗色模式与移动端导航优化已完成…';
      if (demoStep === 3) return '总包 → 你：320px 下导航栏会溢出 12px…';
      if (lastTeam) {
        return `${DEMO_CREW[lastTeam[1]]!.name} → ${DEMO_CREW[lastTeam[2]]!.name}：${lastTeam[4]}`;
      }
      return '成员已加入群聊';
    })();

    return (
      <aside className="left-rail">
        <button className={`li ${room === 'dm' ? 'on' : ''}`} onClick={() => onSelectRoom('dm')}>
          <span className="avw">
            <Avatar kind="dm" />
            <span
              className={`status-ring ${
                demoStep === 3 ? 'waiting' : demoStep === 5 ? 'done' : anyWorking ? 'working' : ''
              }`}
            />
          </span>
          <span className="nm">
            <span className="y w">私聊</span>
            <span className="mtag">给我</span>
          </span>
          <span className="tm">
            {DEMO_TIMES[demoStep]}
            {demoStep === 3 ? (
              <span className="unread ask">!</span>
            ) : dmUnread ? (
              <span className="unread">{dmUnread}</span>
            ) : null}
          </span>
          <span className="pv">{demoDmPreview}</span>
        </button>

        {demoStep >= 1 && (
          <button className={`li ${room === 'team' ? 'on' : ''}`} onClick={() => onSelectRoom('team')}>
            <span className="avw">
              <Avatar kind="group" />
            </span>
            <span className="nm">
              <span>团队群聊</span>
              <span className="d">{DEMO_CREW.length}</span>
            </span>
            <span className="tm">
              {demoStep === 5 ? '02:04' : demoStep === 3 ? '01:28' : lastTeam ? lastTeam[3] : DEMO_TIMES[demoStep]}
              {teamUnread && <span className="unread">{teamUnread}</span>}
            </span>
            <span className="pv">{demoTeamPreview}</span>
          </button>
        )}

        <div className="grp">
          <span>成员 · {visibleMembers.length}</span>
        </div>
        {visibleMembers.map((i) => {
          const m = DEMO_CREW[i]!;
          const memberRoom = i === 0 ? 'root' : String(i);
          const working = isDemoWorking(demoStep, i);
          let face = m.face;
          if (working && (frame + i * 5) % 16 === 0) {
            if (i === 0) {
              face = '-ᴗ-';
            } else {
              const chars = [...face];
              chars[0] = '-';
              chars[chars.length - 1] = '-';
              face = chars.join('');
            }
          }
          const dimmed = i !== 0 && !working && demoStep >= 3;
          const memberMsgs = ms.filter((a) => a[1] === i || a[2] === i);
          const lastMsg = memberMsgs[memberMsgs.length - 1];
          const lastTime =
            i === 0 && demoStep === 5
              ? '02:04'
              : i === 0 && demoStep === 3
                ? '01:28'
                : lastMsg
                  ? lastMsg[3]
                  : DEMO_TIMES[demoStep];
          const unreadStr = fmtUnread(unreadByRoom[memberRoom]);
          const isAsking = i === 0 && demoStep === 3;

          const previewContent = isAsking ? (
            <span className="b2">在等你回复…</span>
          ) : working ? (
            <span className="y">{DEMO_STATES[i]![demoStep]}</span>
          ) : demoStep === 3 && i === 2 ? (
            <span className="b2">{DEMO_STATES[i]![demoStep]}</span>
          ) : lastMsg ? (
            lastMsg[1] === i
              ? `→ ${DEMO_CREW[lastMsg[2]]!.name}：${lastMsg[4]}`
              : `${DEMO_CREW[lastMsg[1]]!.name}：${lastMsg[4]}`
          ) : (
            DEMO_STATES[i]![demoStep]
          );

          return (
            <button
              key={m.id}
              className={`li ${room === memberRoom ? 'on' : ''}`}
              onClick={() => onSelectRoom(memberRoom)}
            >
              <span className="avw">
                <Avatar face={face} cls={m.cls} dim={dimmed} />
                <span
                  className={`status-ring ${
                    isAsking
                      ? 'waiting'
                      : working
                        ? 'working'
                        : demoStep === 5
                          ? 'done'
                          : demoStep === 3 && i === 2
                            ? 'waiting'
                            : ''
                  }`}
                />
              </span>
              <span className="nm">
                {working ? (
                  <span className="y">{sp}</span>
                ) : demoStep === 5 ? (
                  <span className="g">✓</span>
                ) : isAsking || (demoStep === 3 && i === 2) ? (
                  <span className="b2">●</span>
                ) : (
                  <span className="d">○</span>
                )}
                <span className={i === 0 ? 'y w' : undefined}>{m.name}</span>
                <span className="mtag">{m.model}</span>
              </span>
              <span className="tm">
                {lastTime}
                {isAsking ? (
                  <span className="unread ask">!</span>
                ) : unreadStr ? (
                  <span className="unread">{unreadStr}</span>
                ) : null}
              </span>
              <span className="pv">{previewContent}</span>
            </button>
          );
        })}

        {demoStep >= 2 && (
          <>
            <button
              type="button"
              className="grp grp-btn"
              onClick={() => setFilesCollapsed((v) => !v)}
            >
              <span>文件变更 · {DEMO_FILES.length}</span>
              <Icon name={filesCollapsed ? 'right' : 'down'} className="ico-xs" />
            </button>
            {!filesCollapsed &&
              DEMO_FILES.map((f, idx) => (
                <button
                  key={f.name}
                  className={`f-row ${panelOpen && drawerTab === 'diff' && demoFileIdx === idx ? 'on' : ''}`}
                  onClick={() => onSelectDemoFile(idx)}
                >
                  <span>{f.name}</span>
                  <span className={`op ${f.op === 'A' ? 'g' : 'y'}`}>{f.op}</span>
                </button>
              ))}
          </>
        )}

        <div className="rail-spacer" />
        <div className="rail-foot">
          <button className={`li ${room === 'ledger' ? 'on' : ''}`} onClick={() => onSelectRoom('ledger')}>
            <span className="avw">
              <Avatar kind="ledger" />
            </span>
            <span className="nm">统计</span>
            <span className="tm">{DEMO_TOKENS[demoStep]}</span>
            <span className="pv">用时 {DEMO_TIMES[demoStep]} · 并行 2.1x · ≈ $0.16</span>
          </button>
        </div>
      </aside>
    );
  }

  // Live mode
  const rId = rootId(view);
  const rootMember = rId ? view.members[rId] : undefined;
  const rootVisual = resolveMemberVisual(view, rootMember, true, frame);
  const peers = view.order
    .filter((id) => id !== rId)
    .map((id) => view.members[id])
    .filter((m): m is NonNullable<typeof m> => Boolean(m));
  const peerMessages = dedupedItems.filter((it) => it.kind === 'msg');
  const askerMemberRoom = view.status === 'waiting' && view.question ? getAskerMemberRoomId(view) : undefined;
  const askerName = view.question ? actorLabel(view, view.question.actorId ?? rId) : '总包';

  const dmPreview = getRoomLastPreview(view, 'dm', dedupedItems);
  const teamPreview = getRoomLastPreview(view, 'team', dedupedItems);
  const rootPreview = getRoomLastPreview(view, 'root', dedupedItems);

  const elapsedMs =
    view.status === 'idle'
      ? 0
      : view.status === 'running'
        ? Math.max(0, nowMs - view.startedAt)
        : Math.max(0, (view.lastAt || nowMs) - view.startedAt);
  const totalTok = totalViewTokens(view);
  const speedup = elapsedMs > 500 && view.modelMs > 0 ? Math.max(1, view.modelMs / elapsedMs) : 1;

  const dmSub = (() => {
    if (view.status === 'waiting') return <span className="b2">{askerName} 在等你回复…</span>;
    if (dmPreview) return formatRoomPreviewLine(view, 'dm', dmPreview);
    if (view.status === 'completed') return '✓ 已交付';
    if (view.status === 'stopped') return <span className="r">已停止</span>;
    return '输入目标开始协同，支持 @成员 回复';
  })();

  const rootWorking = Boolean(rootMember && (rootMember.status === 'running' || rootMember.status === 'retry'));
  const rootSub = (() => {
    if (askerMemberRoom === 'root') return <span className="b2">在等你回复…</span>;
    if (rootWorking && rootMember) {
      return (
        <span className="y">
          {memberStatusText(view, rootMember)}
        </span>
      );
    }
    if (rootPreview) return formatRoomPreviewLine(view, 'root', rootPreview);
    if (view.status === 'completed') return '✓ 已交付';
    if (view.status === 'stopped') return <span className="r">已停止</span>;
    if (!rootMember) return '待命 · 统筹协调';
    return memberStatusText(view, rootMember);
  })();

  const dmUnread = fmtUnread(unreadByRoom.dm);
  const teamUnread = fmtUnread(unreadByRoom.team);
  const rootUnread = fmtUnread(unreadByRoom.root);
  const memberCount = (rootMember ? 1 : 1) + peers.length;

  return (
    <aside className="left-rail">
      {/* Pinned 1: 私聊 (All messages directly with User) */}
      <button className={`li ${room === 'dm' ? 'on' : ''}`} onClick={() => onSelectRoom('dm')}>
        <span className="avw">
          <Avatar kind="dm" />
          <span
            className={`status-ring ${
              view.status === 'waiting'
                ? 'waiting'
                : view.status === 'completed'
                  ? 'done'
                  : view.status === 'stopped'
                    ? 'failed'
                    : view.status === 'running'
                      ? 'working'
                      : ''
            }`}
          />
        </span>
        <span className="nm">
          <span className="y w">私聊</span>
          <span className="mtag">给我</span>
        </span>
        <span className="tm">
          {dmPreview ? fmtRelTime(dmPreview.at, view.startedAt) : elapsedMs > 0 ? fmtElapsed(elapsedMs) : '00:00'}
          {view.status === 'waiting' ? (
            <span className="unread ask">!</span>
          ) : dmUnread ? (
            <span className="unread">{dmUnread}</span>
          ) : null}
        </span>
        <span className="pv">{dmSub}</span>
      </button>

      {/* Pinned 2: 团队群聊 (Everything across the whole team) */}
      {(peers.length > 0 || peerMessages.length > 0) && (
        <button className={`li ${room === 'team' ? 'on' : ''}`} onClick={() => onSelectRoom('team')}>
          <span className="avw">
            <Avatar kind="group" />
          </span>
          <span className="nm">
            <span>团队群聊</span>
            <span className="d">{view.order.length}</span>
          </span>
          <span className="tm">
            {teamPreview ? fmtRelTime(teamPreview.at, view.startedAt) : fmtElapsed(elapsedMs)}
            {teamUnread && <span className="unread">{teamUnread}</span>}
          </span>
          <span className="pv">
            {teamPreview ? formatRoomPreviewLine(view, 'team', teamPreview) : '成员已加入群聊'}
          </span>
        </button>
      )}

      {/* Unified Member List: 总包 + all other crew members */}
      <div className="grp">
        <span>成员 · {memberCount}</span>
      </div>

      {/* 总包 as first unified member */}
      <button className={`li ${room === 'root' ? 'on' : ''}`} onClick={() => onSelectRoom('root')}>
        <span className="avw">
          <Avatar face={rootVisual.face} cls={rootVisual.cls} />
          <span
            className={`status-ring ${
              askerMemberRoom === 'root'
                ? 'waiting'
                : rootWorking
                  ? 'working'
                  : view.status === 'completed'
                    ? 'done'
                    : view.status === 'stopped'
                      ? 'failed'
                      : ''
            }`}
          />
        </span>
        <span className="nm">
          {rootWorking ? (
            <span className="y">{sp}</span>
          ) : view.status === 'completed' ? (
            <span className="g">✓</span>
          ) : askerMemberRoom === 'root' ? (
            <span className="b2">●</span>
          ) : view.status === 'stopped' ? (
            <span className="r">✗</span>
          ) : (
            <span className="d">○</span>
          )}
          <span className="y w">总包</span>
          {rootMember?.model && <span className="mtag">{rootMember.model}</span>}
        </span>
        <span className="tm">
          {rootPreview ? fmtRelTime(rootPreview.at, view.startedAt) : ''}
          {askerMemberRoom === 'root' ? (
            <span className="unread ask">!</span>
          ) : rootUnread ? (
            <span className="unread">{rootUnread}</span>
          ) : null}
        </span>
        <span className="pv">{rootSub}</span>
      </button>

      {/* Other crew members */}
      {peers.map((m) => {
        const memberRoom = `member:${m.id}`;
        const vis = resolveMemberVisual(view, m, false, frame);
        const working = m.status === 'running' || m.status === 'retry';
        const isAsking = askerMemberRoom === memberRoom;
        const statusText = memberStatusText(view, m);
        const lastPrev = getRoomLastPreview(view, memberRoom, dedupedItems);
        const unreadStr = fmtUnread(unreadByRoom[memberRoom]);

        const previewNode = isAsking ? (
          <span className="b2">在等你回复…</span>
        ) : working ? (
          <span className="y">{statusText}</span>
        ) : m.status === 'failed' ? (
          <span className="r">{statusText}</span>
        ) : lastPrev ? (
          formatRoomPreviewLine(view, memberRoom, lastPrev)
        ) : m.status === 'waiting' ? (
          <span className="b2">{statusText}</span>
        ) : (
          statusText
        );

        return (
          <button
            key={m.id}
            className={`li ${room === memberRoom ? 'on' : ''} ${m.status === 'retired' ? 'gone' : ''}`}
            onClick={() => onSelectRoom(memberRoom)}
          >
            <span className="avw">
              <Avatar face={vis.face} cls={vis.cls} dim={vis.dimmed} />
              <span
                className={`status-ring ${
                  isAsking
                    ? 'waiting'
                    : working
                      ? 'working'
                      : m.status === 'done'
                        ? 'done'
                        : m.status === 'waiting'
                          ? 'waiting'
                          : m.status === 'failed'
                            ? 'failed'
                            : ''
                }`}
              />
            </span>
            <span className="nm">
              {working ? (
                <span className="y">{sp}</span>
              ) : m.status === 'done' ? (
                <span className="g">✓</span>
              ) : isAsking || m.status === 'waiting' ? (
                <span className="b2">●</span>
              ) : m.status === 'failed' ? (
                <span className="r">✗</span>
              ) : (
                <span className="d">○</span>
              )}
              <span>{m.name}</span>
              {m.model && <span className="mtag">{m.model}</span>}
            </span>
            <span className="tm">
              {lastPrev ? fmtRelTime(lastPrev.at, view.startedAt) : ''}
              {isAsking ? (
                <span className="unread ask">!</span>
              ) : unreadStr ? (
                <span className="unread">{unreadStr}</span>
              ) : null}
            </span>
            <span className="pv">{previewNode}</span>
          </button>
        );
      })}

      {touchedFiles.length > 0 && (
        <>
          <button
            type="button"
            className="grp grp-btn"
            onClick={() => setFilesCollapsed((v) => !v)}
          >
            <span>文件变更 · {touchedFiles.length}</span>
            <Icon name={filesCollapsed ? 'right' : 'down'} className="ico-xs" />
          </button>
          {!filesCollapsed &&
            touchedFiles.map((f) => (
              <button
                key={f.path}
                className={`f-row ${panelOpen && drawerTab === 'diff' && selectedFilePath === f.path ? 'on' : ''}`}
                onClick={() => onSelectLiveFile(f.path)}
                title={f.path}
              >
                <span>{f.name}</span>
                <span className={`op ${f.op === 'A' ? 'g' : f.op === 'D' ? 'r' : 'y'}`}>{f.op}</span>
              </button>
            ))}
        </>
      )}

      <div className="rail-spacer" />
      <div className="rail-foot">
        <button className={`li ${room === 'ledger' ? 'on' : ''}`} onClick={() => onSelectRoom('ledger')}>
          <span className="avw">
            <Avatar kind="ledger" />
          </span>
          <span className="nm">统计</span>
          <span className="tm">{fmtTokens(totalTok)}</span>
          <span className="pv">
            用时 {fmtElapsed(elapsedMs)} · 并行 {speedup.toFixed(1)}x · {fmtRunCost(view)}
          </span>
        </button>
      </div>
    </aside>
  );
}
