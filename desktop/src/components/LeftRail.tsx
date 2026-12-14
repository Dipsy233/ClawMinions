import React from 'react';
import type { RunView } from '@claw-tui/model/view-model';
import { rootId } from '@claw-tui/adapter/reduce';
import { Avatar } from './Avatar';
import { resolveMemberVisual } from '../lib/avatars';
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

export function LeftRail({
  mode,
  view,
  touchedFiles,
  room,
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
  const sp = SPIN_FRAMES[frame % SPIN_FRAMES.length]!;

  if (mode === 'demo') {
    const ms = getDemoMessages(demoStep, demoAnswerText);
    const lastTeam = ms[ms.length - 1];
    const rootWorking = isDemoWorking(demoStep, 0);
    const rootFace = (() => {
      const m = DEMO_CREW[0]!;
      if (rootWorking && frame % 16 === 0) return '-ᴗ-';
      return m.face;
    })();

    const visibleCrew = demoStep >= 1 ? [1, 2, 3] : [];

    return (
      <aside className="left-rail">
        <button className={`li ${room === 'main' ? 'on' : ''}`} onClick={() => onSelectRoom('main')}>
          <span className="avw">
            <Avatar face={rootFace} cls="aroot" />
          </span>
          <span className="nm">
            <span className="y w">总包</span>
          </span>
          <span className="tm">
            {DEMO_TIMES[demoStep]}
            {demoStep === 3 && <span className="unread ask">!</span>}
          </span>
          <span className="pv">
            {demoStep === 3 ? (
              <span className="b2">在等你回复…</span>
            ) : demoStep === 5 ? (
              '✓ 已交付'
            ) : rootWorking ? (
              <span className="y">
                {sp} {DEMO_STATES[0]![demoStep]}
              </span>
            ) : (
              DEMO_STATES[0]![demoStep]
            )}
          </span>
        </button>

        {demoStep >= 1 && (
          <button className={`li ${room === 'team' ? 'on' : ''}`} onClick={() => onSelectRoom('team')}>
            <span className="avw">
              <Avatar kind="group" />
            </span>
            <span className="nm">
              团队群聊 <span className="d">{DEMO_CREW.length}</span>
            </span>
            <span className="tm">{lastTeam ? lastTeam[3] : DEMO_TIMES[demoStep]}</span>
            <span className="pv">
              {lastTeam ? `${DEMO_CREW[lastTeam[1]]!.name}：${lastTeam[4]}` : '成员已加入群聊'}
            </span>
          </button>
        )}

        {visibleCrew.length > 0 && (
          <>
            <div className="grp">
              <span>成员 · {visibleCrew.length}</span>
            </div>
            {visibleCrew.map((i) => {
              const m = DEMO_CREW[i]!;
              const working = isDemoWorking(demoStep, i);
              let face = m.face;
              if (working && (frame + i * 5) % 16 === 0) {
                const chars = [...face];
                chars[0] = '-';
                chars[chars.length - 1] = '-';
                face = chars.join('');
              }
              const dimmed = !working && demoStep >= 3;
              return (
                <button
                  key={m.id}
                  className={`li ${room === String(i) ? 'on' : ''}`}
                  onClick={() => onSelectRoom(String(i))}
                >
                  <span className="avw">
                    <Avatar face={face} cls={m.cls} dim={dimmed} />
                  </span>
                  <span className="nm">
                    {working ? (
                      <span className="y">{sp}</span>
                    ) : demoStep === 5 ? (
                      <span className="g">✓</span>
                    ) : demoStep === 3 && i === 2 ? (
                      <span className="b2">●</span>
                    ) : (
                      <span className="d">○</span>
                    )}
                    <span>{m.name}</span>
                  </span>
                  <span className="tm">{m.model}</span>
                  <span className="pv">
                    {working ? (
                      <span className="y">{DEMO_STATES[i]![demoStep]}</span>
                    ) : demoStep === 3 && i === 2 ? (
                      <span className="b2">{DEMO_STATES[i]![demoStep]}</span>
                    ) : (
                      DEMO_STATES[i]![demoStep]
                    )}
                  </span>
                </button>
              );
            })}
          </>
        )}

        {demoStep >= 2 && (
          <>
            <div className="grp">
              <span>文件变更 · {DEMO_FILES.length}</span>
            </div>
            {DEMO_FILES.map((f, idx) => (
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
  const peerMessages = view.items.filter((it) => it.kind === 'msg');
  const lastPeerMsg = peerMessages[peerMessages.length - 1];

  const elapsedMs =
    view.status === 'idle'
      ? 0
      : view.status === 'running'
        ? Math.max(0, nowMs - view.startedAt)
        : Math.max(0, (view.lastAt || nowMs) - view.startedAt);
  const totalTok = totalViewTokens(view);
  const speedup = elapsedMs > 500 && view.modelMs > 0 ? Math.max(1, view.modelMs / elapsedMs) : 1;

  const rootSub = (() => {
    if (view.status === 'waiting') return <span className="b2">在等你回复…</span>;
    if (view.status === 'completed') return '✓ 已交付';
    if (view.status === 'stopped') return <span className="r">已停止</span>;
    if (!rootMember) return '输入目标开始协同';
    const text = memberStatusText(view, rootMember);
    if (rootMember.status === 'running') {
      return (
        <span className="y">
          {sp} {text}
        </span>
      );
    }
    return text;
  })();

  return (
    <aside className="left-rail">
      <button className={`li ${room === 'main' ? 'on' : ''}`} onClick={() => onSelectRoom('main')}>
        <span className="avw">
          <Avatar face={rootVisual.face} cls={rootVisual.cls} />
        </span>
        <span className="nm">
          <span className="y w">总包</span>
        </span>
        <span className="tm">
          {elapsedMs > 0 ? fmtElapsed(elapsedMs) : '00:00'}
          {view.status === 'waiting' && <span className="unread ask">!</span>}
        </span>
        <span className="pv">{rootSub}</span>
      </button>

      {(peers.length > 0 || peerMessages.length > 0) && (
        <button className={`li ${room === 'team' ? 'on' : ''}`} onClick={() => onSelectRoom('team')}>
          <span className="avw">
            <Avatar kind="group" />
          </span>
          <span className="nm">
            团队群聊 <span className="d">{view.order.length}</span>
          </span>
          <span className="tm">
            {lastPeerMsg ? fmtRelTime(lastPeerMsg.at, view.startedAt) : fmtElapsed(elapsedMs)}
          </span>
          <span className="pv">
            {lastPeerMsg
              ? `${actorLabel(view, lastPeerMsg.from)}：${lastPeerMsg.text.replace(/\s+/g, ' ')}`
              : '成员已加入群聊'}
          </span>
        </button>
      )}

      {peers.length > 0 && (
        <>
          <div className="grp">
            <span>成员 · {peers.length}</span>
          </div>
          {peers.map((m) => {
            const vis = resolveMemberVisual(view, m, false, frame);
            const working = m.status === 'running' || m.status === 'retry';
            const statusText = memberStatusText(view, m);
            return (
              <button
                key={m.id}
                className={`li ${room === `member:${m.id}` ? 'on' : ''} ${m.status === 'retired' ? 'gone' : ''}`}
                onClick={() => onSelectRoom(`member:${m.id}`)}
              >
                <span className="avw">
                  <Avatar face={vis.face} cls={vis.cls} dim={vis.dimmed} />
                </span>
                <span className="nm">
                  {working ? (
                    <span className="y">{sp}</span>
                  ) : m.status === 'done' ? (
                    <span className="g">✓</span>
                  ) : m.status === 'waiting' ? (
                    <span className="b2">●</span>
                  ) : m.status === 'failed' ? (
                    <span className="r">✗</span>
                  ) : (
                    <span className="d">○</span>
                  )}
                  <span>{m.name}</span>
                </span>
                <span className="tm">{m.model || '-'}</span>
                <span className="pv">
                  {working ? (
                    <span className="y">{statusText}</span>
                  ) : m.status === 'waiting' ? (
                    <span className="b2">{statusText}</span>
                  ) : m.status === 'failed' ? (
                    <span className="r">{statusText}</span>
                  ) : (
                    statusText
                  )}
                </span>
              </button>
            );
          })}
        </>
      )}

      {touchedFiles.length > 0 && (
        <>
          <div className="grp">
            <span>文件变更 · {touchedFiles.length}</span>
          </div>
          {touchedFiles.map((f) => (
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
