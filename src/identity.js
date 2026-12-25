// Stable, opaque service target fingerprint.
// A target is one launch root at one start identity listening on one port set:
// PID + port alone is not enough because macOS can reuse PIDs after a restart.

import { createHash } from 'node:crypto';

/**
 * @param {{rootPid:number, startedAt:number, ports:number[]}} input
 * @returns {string} 24 hex characters (96 bits) of SHA-256 over the canonical
 *   root pid, start epoch milliseconds, and sorted unique ports.
 */
export function serviceTargetId({ rootPid, startedAt, ports }) {
  const sortedPorts = [...new Set(ports)].sort((a, b) => a - b);
  return createHash('sha256')
    .update(JSON.stringify([rootPid, startedAt, sortedPorts]))
    .digest('hex')
    .slice(0, 24);
}
