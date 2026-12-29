import React, { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { buildForest, type TreeNode } from '@claw-view';
import { usePresence } from '../../hooks/usePresence';
import { Avatar } from '../Avatar';
import { Dialog } from '../Dialog';
import { Icon } from '../Icons';
import { MemberPrompt } from './MemberPrompt';
import type { RoomMember } from './types';
import '../../styles/team-sidebar.css';

interface TeamSidebarProps {
  members: RoomMember[];
  activeRoom: string;
  disconnected: boolean;
  onSelectRoom: (room: string) => void;
}

type Panel = 'team' | 'profile';
const labels: Record<string, string> = {
  running: '执行中', retry: '重试中', waiting: '等待中', queued: '排队中', idle: '空闲',
  asking: '提问者', 'peer-wait': '等待协同', done: '已完成', failed: '执行失败', retired: '已离开',
};

function MemberStatus({ member }: { member: RoomMember }) {
  const tone = member.activityTone ?? member.state;
  return <span className={`directory-status ${tone}`}>
    <span className={`member-dot tone-${tone}`} aria-hidden="true" />
    {member.activityBadge ?? (member.zeroTokSleeping ? '休眠待命' : labels[member.state] ?? member.state)}
  </span>;
}

function TeamTree({ members, selected, onProfile }: {
  members: RoomMember[];
  selected: RoomMember;
  onProfile: (member: RoomMember) => void;
}) {
  const canvas = useRef<HTMLDivElement>(null);
  const cursor = useRef<HTMLButtonElement>(null);
  const pan = useRef<{ pointer: number; x: number; y: number } | null>(null);
  const dragged = useRef(false);
  const [panning, setPanning] = useState(false);

  useLayoutEffect(() => {
    const region = canvas.current!;
    const card = cursor.current!;
    const tree = card.closest('.org-forest > li')!;
    // Center a compact team as a unit. For larger trees, start on the current member.
    const anchor = tree.clientWidth <= region.clientWidth && tree.clientHeight <= region.clientHeight ? tree : card;
    anchor.scrollIntoView({ block: 'center', inline: 'center' });
  }, [selected.id]);

  function beginPan(e: React.PointerEvent<HTMLDivElement>) {
    dragged.current = false;
    // Leave touch scrolling and native scrollbar presses to the browser.
    if (e.pointerType !== 'mouse' || e.button !== 0 || e.target === e.currentTarget) return;
    const card = (e.target as Element).closest('button');
    (card ?? e.currentTarget).setPointerCapture(e.pointerId);
    pan.current = { pointer: e.pointerId, x: e.clientX, y: e.clientY };
  }

  function movePan(e: React.PointerEvent<HTMLDivElement>) {
    const last = pan.current;
    if (last?.pointer !== e.pointerId) return;
    const dx = last.x - e.clientX;
    const dy = last.y - e.clientY;
    if (!dragged.current) {
      if (Math.hypot(dx, dy) < 4) return;
      dragged.current = true;
      setPanning(true);
    }
    e.currentTarget.scrollBy(dx, dy);
    last.x = e.clientX;
    last.y = e.clientY;
  }

  function renderBranch({ m: member, children }: TreeNode<RoomMember>): React.ReactNode {
    return (
      <li key={member.id}>
        <button
          className="org-card"
          ref={member === selected ? cursor : undefined}
          aria-current={member === selected}
          title={`${member.name} · ${member.activity}`}
          onClick={(e) => { if (!dragged.current || e.detail === 0) onProfile(member); }}
        >
          <Avatar {...member.avatar()} dim={member.retired} />
          <strong>{member.name}</strong>
          <MemberStatus member={member} />
          {member.activityDetail && <small>{member.activityDetail}</small>}
        </button>
        {children.length > 0 && <ul>{children.map(renderBranch)}</ul>}
      </li>
    );
  }
  return (
    <div
      ref={canvas} className={`org-canvas${panning ? ' is-panning' : ''}`}
      tabIndex={0} role="region" aria-label="团队成员树"
      onPointerDown={beginPan}
      onPointerMove={movePan}
      onLostPointerCapture={(e) => {
        if (pan.current?.pointer !== e.pointerId) return;
        pan.current = null;
        setPanning(false);
      }}
    >
      <ul className="org-forest">{buildForest(members).map(renderBranch)}</ul>
    </div>
  );
}

function MemberProfile({ member, parent, onClose }: {
  member: RoomMember;
  parent?: RoomMember;
  onClose: () => void;
}) {
  const profile = member.profile();
  const { capabilities, contacts, writablePaths, waitingFor, touchedFiles, onOpenFile } = profile;
  const displayName = profile.name || member.name;
  return (
    <div className="directory-profile">
      <div className="directory-identity">
        <Avatar {...member.avatar()} size="lg" />
        <div>
          <h2>{displayName}</h2>
          <span>{[member.roleBadge, profile.model].filter(Boolean).join(' · ')}</span>
        </div>
        <MemberStatus member={member} />
      </div>
      <div className="directory-activity">
        {member.activityDetail ?? member.activity}
        {!!member.lastAt && <time title={new Date(member.lastAt).toLocaleString()}>最近活动 {new Date(member.lastAt).toLocaleTimeString('zh-CN', { hour12: false })}</time>}
      </div>
      {profile.brief && <div className="directory-brief">{profile.brief}</div>}
      <MemberPrompt id={member.id} profile={profile} />
      <section>
        <h3><Icon name="shield" />权限与工具</h3>
        <dl>
          {parent && <><dt>上级</dt><dd>{parent.name}</dd></>}
          {!!waitingFor?.length && <><dt>正在等待</dt><dd>{waitingFor.join('、')}</dd></>}
          <dt>直连对象</dt><dd>{contacts.join('、') || '无'}</dd>
          <dt>可写范围</dt><dd>{writablePaths.join(' · ') || '整个工作区'}</dd>
          <dt>工具授权</dt>
          <dd className="directory-grants">
            {capabilities.length ? capabilities.map((cap) => (
              <span key={cap.name}>{cap.name}
                {cap.delegable && <small>可转授</small>}
                {cap.deferred && <small>延迟激活</small>}
              </span>
            )) : '无工具记录'}
          </dd>
        </dl>
      </section>
      {!!touchedFiles?.length && onOpenFile && (
        <section>
          <h3><Icon name="file" />变更文件 · {touchedFiles.length}</h3>
          <div className="profile-files">
            {touchedFiles.map((file) => (
              <button key={file} title={`查看 ${file} 差异`} onClick={() => { onClose(); onOpenFile(file); }}>{file}</button>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

export function TeamSidebar({ members, activeRoom, disconnected, onSelectRoom }: TeamSidebarProps) {
  const [open, setOpen] = useState(false);
  const [panel, setPanel] = useState<Panel>('team');
  const [selectedId, setSelectedId] = useState<string>();
  const { mounted, state } = usePresence(open);
  const chip = useRef<HTMLButtonElement>(null);
  const selected = members.find((m) => m.id === selectedId) ?? members.find((m) => m.room === 'root') ?? members[0]!;
  const show = (next: Panel) => {
    if (!open) setSelectedId(members.find((m) => m.room === activeRoom)?.id);
    setPanel(next);
    setOpen(true);
  };
  const close = () => setOpen(false);
  useLayoutEffect(() => {
    if (open && panel === 'profile') {
      chip.current?.focus({ preventScroll: true });
      chip.current?.scrollIntoView({ block: 'nearest', inline: 'center' });
    }
  }, [open, panel, selected.id]);

  const failed = members.filter((m) => m.state === 'failed');
  const enter = (m: RoomMember) => { close(); onSelectRoom(m.room); };
  const buttons = (
    <>
      {(members.length > 1 || failed.length > 0) && (
        <button type="button" className="pane-tool-btn" title="团队概览"
          aria-label={failed.length ? `团队，${failed.length} 位成员执行失败` : '团队'}
          aria-haspopup="dialog" aria-expanded={open && panel === 'team'} onClick={() => show('team')}>
          <Icon name="group" />
          {failed.length > 0 && <b className="directory-failure-count">{failed.length}</b>}
        </button>
      )}
      <button type="button" className="pane-tool-btn" title="成员资料" aria-label="资料" aria-haspopup="dialog" aria-expanded={open && panel === 'profile'} onClick={() => show('profile')}><Icon name="user" /></button>
    </>
  );
  const counts = new Map<string, number>();
  if (mounted && panel === 'team') {
    for (const m of members) {
      if (m.state === 'failed') continue;
      const tone = m.activityTone ?? m.state;
      counts.set(tone, (counts.get(tone) ?? 0) + 1);
    }
  }
  return <>{buttons}{mounted && createPortal(
    <Dialog title={panel === 'team' ? '团队概览' : '成员资料'} className="team-sidebar" state={state} onClose={close}>
      <header className="directory-head">
        <button aria-pressed={panel === 'team'} onClick={() => show('team')}><Icon name="branch" />团队概览</button>
        <button aria-pressed={panel === 'profile'} onClick={() => show('profile')}><Icon name="user" />成员资料</button>
        <button className="icon-btn" aria-label="关闭侧栏" onClick={close}><Icon name="x" /></button>
      </header>
      {disconnected && <div className="directory-summary" role="status">连接已断开，显示最后收到的状态</div>}
      {panel === 'team' ? (
        <>
          <div className="directory-summary">
            <strong>{members.length} 位成员</strong>
            {Array.from(counts, ([status, count]) => <span key={status}>{count} {labels[status] ?? status}</span>)}
          </div>
          {failed.length > 0 && (
            <nav className="directory-failures" aria-label="进入失败成员的聊天">
              <strong>{failed.length} 位执行失败</strong>
              {failed.map((m) => (
                <button key={m.id} title={`${m.name} · ${m.activity}`} onClick={() => enter(m)}>
                  <span>{m.name}</span><Icon name="right" className="ico-xs" />
                </button>
              ))}
            </nav>
          )}
          <TeamTree members={members} selected={selected} onProfile={(m) => { setSelectedId(m.id); show('profile'); }} />
          <footer className="directory-footer">拖动画布 · 点击成员查看资料</footer>
        </>
      ) : (
        <>
          {members.length > 1 && (
            <nav className="directory-switch" aria-label="切换成员">
              {members.map((m) => (
                <button key={m.id} ref={m === selected ? chip : undefined} aria-current={m === selected} title={m.name} onClick={() => setSelectedId(m.id)}>
                  <Avatar {...m.avatar()} sm dim={m.retired} /><span>{m.name}</span>
                </button>
              ))}
            </nav>
          )}
          <MemberProfile key={selected.id} member={selected} parent={members.find((m) => m.id === selected.parentId && m !== selected)} onClose={close} />
          <footer className="directory-footer">
            <button onClick={() => enter(selected)}><Icon name="chat" />进入聊天</button>
          </footer>
        </>
      )}
    </Dialog>, document.body,
  )}</>;
}
