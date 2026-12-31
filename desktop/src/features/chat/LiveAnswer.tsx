import React, { useRef, useState } from 'react';
import { releasePreview } from './useComposerFiles';
import { AnswerComposer, stripPreviewFields, type Draft } from './ChatComposer';
import type { extractQuestionChoices } from '@claw-web/lib/format';
import type { SessionRoutingOptions } from '../../bridge/transport';
import type { AttachmentRef } from '../../bridge/types';

/**
 * In-room answer composer for a pending question from a member.
 * Owns only its local draft; persistence is delegated through `save`.
 */
export function LiveAnswer({ name, choices, initial, routing, workspacePath, onError, save, send }: {
  name: string;
  choices: ReturnType<typeof extractQuestionChoices>;
  initial?: Draft;
  routing?: SessionRoutingOptions;
  workspacePath?: string;
  onError?: (message: string) => void;
  save: (draft: Draft) => void;
  send: (text: string, attachments?: AttachmentRef[]) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState(initial ?? { text: '' });
  const latest = useRef(draft);
  function update(patch: Partial<Draft>) {
    const next = { ...latest.current, ...patch };
    latest.current = next;
    save(next);
    setDraft(next);
  }
  const choice = choices.find((c) => c.key === draft.choiceKey);
  return (
    <AnswerComposer
      name={name} choices={choices} selected={choice?.key ?? ''} note={draft.text}
      attachments={draft.attachments}
      routing={routing}
      workspacePath={workspacePath}
      onError={onError}
      onSelect={(key) => update({ choiceKey: choice?.key === key ? undefined : key })}
      onNote={(text) => update({ text })}
      onAttachments={(attachments) => update({ attachments: attachments.length ? attachments : undefined })}
      onSend={async () => {
        const selected = choice ? `${choice.key}: ${choice.label}` : '';
        const sent = await send([selected, draft.text.trim()].filter(Boolean).join('。'), stripPreviewFields(draft.attachments));
        if (sent) {
          draft.attachments?.forEach(releasePreview);
          latest.current = { text: '' };
          setDraft(latest.current);
        }
      }}
    />
  );
}
