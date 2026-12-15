import React from 'react';

export interface AvatarProps {
  kind?: 'dm' | 'group' | 'ledger' | 'you' | 'member';
  face?: string;
  cls?: string;
  sm?: boolean;
  dim?: boolean;
}

export function Avatar({ kind = 'member', face = '•ᴗ•', cls = 'a0', sm = false, dim = false }: AvatarProps) {
  const sizeCls = sm ? 'sm' : '';
  if (kind === 'dm') {
    return <span className={`av adm ${sizeCls}`}> @ </span>;
  }
  if (kind === 'group') {
    return <span className={`av agrp ${sizeCls}`}> # </span>;
  }
  if (kind === 'ledger') {
    return <span className={`av aled ${sizeCls}`}> ≈ </span>;
  }
  if (kind === 'you') {
    return <span className={`av ayou ${sizeCls}`}>你</span>;
  }
  return <span className={`av ${cls} ${sizeCls} ${dim ? 'dim' : ''}`}>{face}</span>;
}
