import React from 'react';
import { Icon } from './Icons';

export interface AvatarProps {
  kind?: 'dm' | 'group' | 'ledger' | 'you' | 'member';
  face?: string;
  cls?: string;
  sm?: boolean;
  dim?: boolean;
}

const ROOM_AVATARS = {
  dm: { cls: 'adm', icon: 'chat' },
  group: { cls: 'agrp', icon: 'group' },
  ledger: { cls: 'aled', icon: 'chart' },
  you: { cls: 'ayou', icon: 'user' },
} as const;

export function Avatar({ kind = 'member', face = '•ᴗ•', cls = 'a0', sm = false, dim = false }: AvatarProps) {
  const room = kind === 'member' ? null : ROOM_AVATARS[kind];
  return (
    <span className={`av ${room?.cls ?? cls} ${sm ? 'sm' : ''} ${dim ? 'dim' : ''}`} aria-hidden="true">
      {room ? <Icon name={room.icon} className="av-icon" /> : face}
    </span>
  );
}
