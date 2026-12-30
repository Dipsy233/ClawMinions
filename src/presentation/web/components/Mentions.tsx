import React, { createContext, useContext } from 'react';
import {
  tokenizeMentions,
  type MemberIdentity,
} from '../lib/mentions';
import { Avatar } from './Avatar';

const IdentityContext = createContext<MemberIdentity[] | undefined>(undefined);

/** Provide the member identity directory to nested markdown / mention renderers. */
export function IdentityScope({
  identities,
  children,
}: {
  identities: MemberIdentity[] | undefined;
  children: React.ReactNode;
}) {
  if (!identities?.length) return <>{children}</>;
  return <IdentityContext.Provider value={identities}>{children}</IdentityContext.Provider>;
}

export interface IdentityTagProps {
  identity: MemberIdentity;
  /** Prefix the label with `@` (mention chips). */
  showAt?: boolean;
  /** Show the mini avatar in front of the name. */
  showAvatar?: boolean;
  onClick?: () => void;
  title?: string;
  className?: string;
}

/**
 * Colored identity capsule: mini avatar + member-colored name.
 * Used for recipients, @mentions, quote authors and other inline actor references.
 */
export function IdentityTag({
  identity,
  showAt = false,
  showAvatar = true,
  onClick,
  title,
  className = '',
}: IdentityTagProps) {
  const cls = [
    'id-chip',
    identity.isUser ? 'is-user' : '',
    identity.isRoot ? 'is-root' : '',
    className,
  ].filter(Boolean).join(' ');
  const style = { '--id-color': identity.color } as React.CSSProperties;
  const content = (
    <>
      {showAvatar && (
        <Avatar
          kind={identity.isUser ? 'you' : 'member'}
          face={identity.isUser ? undefined : identity.face}
          cls={identity.isUser ? 'ayou' : identity.cls}
          size="xs"
        />
      )}
      <span className="id-chip-label">
        {showAt ? '@' : ''}
        {identity.label}
      </span>
    </>
  );
  return onClick ? (
    <button
      type="button"
      className={`${cls} is-clickable`}
      style={style}
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
      title={title}
    >
      {content}
    </button>
  ) : (
    <span className={cls} style={style} title={title}>{content}</span>
  );
}

/** Render plain text, upgrading known `@mention` tokens to avatar + colored identity chips. */
export function MentionText({
  text,
  identities,
}: {
  text: string;
  identities?: MemberIdentity[];
}) {
  const ctx = useContext(IdentityContext);
  const directory = identities ?? ctx;
  if (!directory?.length || !text) return <>{text}</>;
  const parts = tokenizeMentions(text, directory);
  if (parts.length <= 1 && (parts.length === 0 || parts[0]!.type === 'text')) return <>{text}</>;
  return (
    <>
      {parts.map((part, index) => (
        part.type === 'text'
          ? <React.Fragment key={index}>{part.text}</React.Fragment>
          : (
            <IdentityTag
              key={index}
              identity={part.identity}
              showAt
              className="mention-chip"
              title={part.text}
            />
          )
      ))}
    </>
  );
}