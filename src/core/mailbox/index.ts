import type { Message } from '../types/index.js';

/** Synchronous enqueue/drain is atomic between JavaScript turns; no polling loop. */
export class Mailboxes {
  private readonly queues = new Map<string, Message[]>();
  private readonly links = new Map<string, Set<string>>();

  add(id: string): void { this.queues.set(id, []); this.links.set(id, new Set()); }
  connect(left: string, right: string): void {
    const a = this.links.get(left), b = this.links.get(right);
    if (!a || !b) throw new Error('Unknown mailbox endpoint');
    a.add(right); b.add(left);
  }
  connected(left: string, right: string): boolean {
    return left === right || (this.links.get(left)?.has(right) ?? false);
  }
  contacts(id: string): string[] { return [...(this.links.get(id) ?? [])]; }
  replaceContacts(id: string, contacts: string[]): void {
    if (!this.links.has(id) || contacts.some(contact => !this.links.has(contact))) {
      throw new Error('Unknown mailbox endpoint');
    }
    this.unlink(id);
    this.links.set(id, new Set());
    for (const contact of contacts) this.connect(id, contact);
  }
  enqueue(message: Message): void {
    const queue = this.queues.get(message.to);
    if (!queue) throw new Error(`Unknown mailbox: ${message.to}`);
    queue.push(structuredClone(message));
  }
  pending(id: string): number { return this.queues.get(id)?.length ?? 0; }
  /** Earliest queued message timestamp (or undefined if empty), used for fair FIFO scheduling. */
  oldestTimestamp(id: string): string | undefined { return this.queues.get(id)?.[0]?.timestamp; }
  drain(id: string): Message[] { return this.queues.get(id)?.splice(0) ?? []; }
  /** Hand messages back ahead of anything that arrived meanwhile, preserving original order. */
  requeue(id: string, messages: Message[]): void {
    const queue = this.queues.get(id);
    if (!queue) throw new Error(`Unknown mailbox: ${id}`);
    queue.unshift(...messages.map(message => structuredClone(message)));
  }
  peek(id: string): Message[] { return structuredClone(this.queues.get(id) ?? []); }
  private unlink(id: string): void {
    for (const peer of this.links.get(id) ?? []) this.links.get(peer)?.delete(id);
  }
  remove(id: string): void {
    this.unlink(id);
    this.queues.delete(id); this.links.delete(id);
  }
}
