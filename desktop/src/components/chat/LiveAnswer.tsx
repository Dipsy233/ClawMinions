import React, { useState } from 'react';
import { AnswerComposer, type Draft } from '../ChatComposer';
import type { extractQuestionChoices } from '../../lib/format';

/**
 * In-room answer composer for a pending question from a member.
 * Owns only its local draft; persistence is delegated through `save`.
 */
export function LiveAnswer({ name, choices, initial, save, send }: {
  name: string;
  choices: ReturnType<typeof extractQuestionChoices>;
  initial?: Draft;
  save: (draft: Draft) => void;
  send: (text: string) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState(initial ?? { text: '' });
  function update(next: Draft) {
    save(next);
    setDraft(next);
  }
  const choice = choices.find((c) => c.key === draft.targetId);
  return (
    <AnswerComposer
      name={name} choices={choices} selected={choice?.key ?? ''} note={draft.text}
      onSelect={(key) => update({ ...draft, targetId: choice?.key === key ? undefined : key })}
      onNote={(text) => update({ ...draft, text })}
      onSend={async () => {
        const selected = choice ? `${choice.key}: ${choice.label}` : '';
        const sent = await send([selected, draft.text.trim()].filter(Boolean).join('。'));
        if (sent) setDraft({ text: '' });
      }}
    />
  );
}
