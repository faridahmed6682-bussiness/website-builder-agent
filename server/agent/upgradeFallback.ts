// Pass3 C01-H1: unknown-path WebSocket upgrades used to hang forever.
// Both upgrade handlers (voice live, screencast) return silently for
// paths that are not theirs (so Vite HMR can share the server in
// dev), but in production nothing destroyed the unclaimed socket:
// ~256 upgrade requests to /anything filled maxConnections and the
// whole site stopped accepting connections. Handlers now CLAIM their
// socket synchronously when the path matches; one final fallback
// listener (registered after voice/screencast, and after Vite in
// dev) destroys anything no handler claimed. Vite HMR upgrades carry
// the 'vite-hmr' subprotocol and are left to Vite.
import type http from 'node:http';
import type { Duplex } from 'node:stream';

const claimedSockets = new WeakSet<object>();

/** Mark an upgrade socket as owned by a handler. Must be called
 * synchronously in the upgrade listener, before any await, so the
 * fallback (which runs after all earlier listeners) can tell a
 * claimed socket from an unclaimed one. */
export function claimUpgradeSocket(socket: Duplex): void {
  claimedSockets.add(socket);
}

export function isUpgradeSocketClaimed(socket: Duplex): boolean {
  return claimedSockets.has(socket);
}

/** Destroy any upgrade socket no earlier handler claimed. Register
 * LAST, after voice/screencast (and after Vite in dev). */
export function attachUnknownUpgradeFallback(httpServer: http.Server): void {
  httpServer.on('upgrade', (req, socket) => {
    if (claimedSockets.has(socket)) return;
    const protocol = String(req.headers['sec-websocket-protocol'] ?? '');
    if (protocol.split(',').map((p) => p.trim()).includes('vite-hmr')) return;
    try {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    } catch { /* already gone */ }
    try { socket.destroy(); } catch { /* already destroyed */ }
  });
}
