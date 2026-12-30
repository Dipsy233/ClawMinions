import React from 'react';
import type { MemberStatus } from '@claw-view';
import type { SemanticMemberTone } from '@claw-web/lib/format';
import { Icon } from './Icons';

export interface AvatarProps {
  kind?: 'dm' | 'group' | 'ledger' | 'you' | 'err' | 'member';
  face?: string;
  cls?: string;
  size?: 'xs' | 'sm' | 'md' | 'lg';
  sm?: boolean;
  dim?: boolean;
  status?: MemberStatus;
  tone?: SemanticMemberTone;
  pulse?: boolean;
}

const ROOM_AVATARS = {
  dm: { cls: 'adm', icon: 'chat' },
  group: { cls: 'agrp', icon: 'group' },
  ledger: { cls: 'aled', icon: 'chart' },
  you: { cls: 'ayou', icon: 'user' },
} as const;

export function Avatar({
  kind = 'member',
  face = '•ᴗ•',
  cls = 'a0',
  size = 'md',
  sm = false,
  dim = false,
  status,
  tone,
  pulse = false,
}: AvatarProps) {
  const sizeCls = size === 'xs' ? 'xs' : sm || size === 'sm' ? 'sm' : size === 'lg' ? 'lg' : '';

  const core =
    kind === 'err' ? (
      <span className={`av aerr ${sizeCls} ${dim ? 'dim' : ''}`} aria-hidden="true">
        <svg className="av-err-face" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round">
          <path d="M5.6 7.4l3.6 3.6m0-3.6L5.6 11" />
          <path d="M14.8 7.4l3.6 3.6m0-3.6-3.6 3.6" />
          <path d="M8.5 16.4h7" />
        </svg>
      </span>
    ) : (() => {
      const room = kind === 'member' ? null : ROOM_AVATARS[kind];
      return (
        <span className={`av ${room?.cls ?? cls} ${sizeCls} ${dim ? 'dim' : ''}`} aria-hidden="true">
          {room ? <Icon name={room.icon} className="av-icon" /> : <span className="av-kaomoji">{face}</span>}
        </span>
      );
    })();

  if (!status) return core;

  return (
    <span className={`avw ${pulse ? 'is-pulse' : ''}`}>
      {core}
      <span className={`status-ring ${status} ${tone ? `tone-${tone}` : ''}`} aria-hidden="true" />
    </span>
  );
}
