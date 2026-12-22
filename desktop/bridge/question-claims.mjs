/** Per-session admission CAS for multi-client answers; this is not a second runtime/question store. */
export function createQuestionClaims(loadSnapshot) {
  const claimed = new Map();
  return async (resolved, expected, projectText) => {
    if (!expected || typeof expected.text !== 'string' || !Number.isFinite(expected.at)) {
      throw Object.assign(new Error('Invalid pending question reference'), { status: 400 });
    }
    const scope = resolved.sessionKey || resolved.runId;
    const raw = await loadSnapshot(scope, { sessionKey: resolved.sessionKey, workspaceKey: resolved.workspaceKey });
    const events = raw.events || [];
    const question = events.findLast(event => event.type === 'user.question');
    const resumed = events.findLastIndex(event => ['user.resume', 'runtime.complete', 'runtime.stop', 'runtime.persistence_error'].includes(event.type));
    const questionIndex = events.lastIndexOf(question);
    const text = question?.data?.mergedQuestion || question?.data?.question || raw.state?.question;
    const at = question?.timestamp ? Date.parse(question.timestamp) : undefined;
    // Compare the text shown to this client, but share one claim across PC and LAN.
    const visibleText = projectText ? projectText(text) : text;
    const key = `${question?.seq ?? ''}:${at ?? ''}`;
    if (!question || questionIndex <= resumed || visibleText !== expected.text || at !== expected.at || claimed.get(scope) === key) {
      throw Object.assign(new Error('This question has already been answered or changed; refresh the conversation.'), { code: 'QUESTION_CONFLICT', status: 409 });
    }
    // No await between comparison and claim: simultaneous PC/mobile requests have one winner.
    claimed.set(scope, key);
    while (claimed.size > 256) claimed.delete(claimed.keys().next().value);
    return () => { if (claimed.get(scope) === key) claimed.delete(scope); };
  };
}
