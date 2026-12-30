import type { ConnectionStatus } from '../../types/lan';

/** A revoked pairing cannot be repaired with the saved token; the user must pair again. */
export function shouldShowReconnect(status: ConnectionStatus, hasCredentials: boolean): boolean {
  return hasCredentials && status !== 'connected' && status !== 'unauthorized';
}
