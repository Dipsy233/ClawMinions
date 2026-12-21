import React, { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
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
  running: '执行中', retry: '重试', waiting: '等待', queued: '排队', idle: '休眠',
  done: '完成', failed: '失败', retired: '已离开',
};

function MemberStatus({ member }: { member: RoomMember }) {
  return <span className={`directory-status ${member.state}`}>
    {member.zeroTokSleeping ? '0 tok 休眠' : labels[member.state] ?? member.state}
  </span>;
}

interface Branch { member: RoomMember; children: Branch[] }

/** Resolve parents independently of arrival order. Keep orphans and break one edge of each cycle. */
function buildForest(members: RoomMember[]) {
  const nodes = new Map<string, Branch>();
  for (const member of members) nodes.set(member.id, { member, children: [] });
  const roots: Branch[] = [];
  const visited = new Set<Branch>();
  const parentOf = (node: Branch) => node.member.parentId ? nodes.get(node.member.parentId) : undefined;
  for (const node of nodes.values()) {
    const parent = parentOf(node);
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  for (const start of nodes.values()) {
    if (visited.has(start)) continue;
    const path = new Set<Branch>();
    let node: Branch | undefined = start;
    while (node && !visited.has(node)) {
      path.add(node);
      visited.add(node);
      node = parentOf(node);
    }
    if (node && path.has(node)) {
      const parent = parentOf(node)!;
      parent.children.splice(parent.children.indexOf(node), 1);
      roots.push(node);
    }
  }
  return roots;
}

function TeamTree({ members, selected, onProfile }: {
  members: RoomMember[];
  selected: RoomMember;
  onProfile: (member: RoomMember) => void;
}) {
  const cursor = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    cursor.current?.scrollIntoView({ block: 'center', inline: 'center' });
  }, [selected.id, members.length]);

  function renderBranch({ member, children }: Branch): React.ReactNode {
    return (
      <li key={member.id}>
        <button
          className="org-card"
          ref={member === selected ? cursor : undefined}
          aria-current={member === selected}
          title={`${member.name} · ${member.activity}`}
          onClick={() => onProfile(member)}
        >
          <Avatar {...member.avatar()} dim={member.retired} />
          <strong>{member.name}</strong>
          <MemberStatus member={member} />
        </button>
        {children.length > 0 && <ul>{children.map(renderBranch)}</ul>}
      </li>
    );
  }
  return (
    <div className="org-canvas" tabIndex={0} role="region" aria-label="团队成员树">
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
        {member.activity}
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

  const buttons = (
    <>
      {members.length > 1 && <button type="button" className="pane-tool-btn" title="团队概览" aria-label="团队" aria-haspopup="dialog" aria-expanded={open && panel === 'team'} onClick={() => show('team')}><Icon name="group" /><span>团队</span></button>}
      <button type="button" className="pane-tool-btn" title="成员资料" aria-label="资料" aria-haspopup="dialog" aria-expanded={open && panel === 'profile'} onClick={() => show('profile')}><Icon name="user" /><span>资料</span></button>
    </>
  );
  const counts = new Map<string, number>();
  if (mounted && panel === 'team') {
    for (const m of members) counts.set(m.state, (counts.get(m.state) ?? 0) + 1);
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
          <TeamTree members={members} selected={selected} onProfile={(m) => { setSelectedId(m.id); show('profile'); }} />
          <footer className="directory-footer">选择成员查看资料</footer>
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
            <button onClick={() => { close(); onSelectRoom(selected.room); }}><Icon name="chat" />进入聊天</button>
          </footer>
        </>
      )}
    </Dialog>, document.body,
  )}</>;
}
