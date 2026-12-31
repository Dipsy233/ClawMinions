/** Model-facing address only. Persist the full content ID and reject ambiguous prefixes on lookup. */
export function attachmentHandle(ref: { kind: string; uri: string; sha256: string }): string {
  return ref.kind === 'staged' && /^[0-9a-f]{64}$/.test(ref.sha256) && ref.uri.startsWith(`attachment://${ref.sha256}.`)
    ? `att:${ref.sha256.slice(0, 16)}` : ref.uri;
}

export function isAttachmentHandle(input: string): boolean {
  return /^att:[0-9a-f]{16}$/.test(input);
}

/** Plain text attachments and seed files allow TAB, LF and CR, but not other C0/C1 controls. */
export function hasBinaryControls(text: string): boolean {
  return /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text);
}
