// Live screencast WebSocket proxy — the site's Browser tab talks to this
// server, and this server talks to the browser worker's CDP screencast
// WebSocket (GET /api/live/:id/stream). The worker key stays server-side:
// browsers cannot set headers on a WS handshake, so the worker takes the
// key as a ?key= query param — this proxy supplies it, the browser never
// does. SERVER LOCK REMOVED (2026-12-05, user order): no server-token
// gate on this side anymore; pairing revocation / pairing-id /
// ownership checks below stay in force.
//
// Frames arrive change-driven from the worker (smoother than the 600 ms
// screenshot polling of the SSE stream). If the worker WS is down, the
// browser socket is closed and the panel falls back to SSE polling —
// the stream never breaks because the WS is unavailable.
//
// Keep-alive: the WS carries frames but never touches the worker session,
// and a silent WS does not count as HTTP traffic for Render's 15-min
// sleep. While a proxy is open, startLiveKeepAlive fetches one frame
// every 5 min (touches the session + keeps the instance awake) and stops
// the moment the socket closes. No 24/7 pinger, no separate service.

import http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { resolvePairingId } from '../auth.ts';
import { ensurePairingRegistryReady, isPairingRevoked, listPairings } from './pairingRegistry.ts';
import { claimUpgradeSocket } from './upgradeFallback.ts';
import { canAccessLiveSession, ensureLiveSessionOwnersReady, getWorkerConfig, startLiveKeepAlive, workerBaseForLiveSession } from './browserWorker.ts';
import { ownerKeyForPairing } from './sessionOwnership.ts';
import { SlidingWindowBuckets, clientIpFromForwarded, throttleIpKey, trustProxyEnabled } from './auditPass1Guards.ts';

/** WS path the Browser tab connects to (same origin as the site). */
export const LIVE_SCREENCAST_WS_PATH = '/api/browser/live/stream-ws';

export interface LiveScreencastProxyOptions {
  /** Keep-alive touch interval while a proxy is open (default 5 min). */
  keepAliveIntervalMs?: number;
  /** How long to wait for the worker WS to open (default 10 s). */
  workerOpenTimeoutMs?: number;
  /** Keep-alive starter (default startLiveKeepAlive) — injectable for tests. */
  startKeepAlive?: (sessionId: string, intervalMs?: number) => () => void;
  /** Pass2 B07-L2: own-key gate recheck on upgrade (true = gated).
   * HTTP live routes re-check; the WS stream checked ownership only,
   * so a session kept streaming after the caller's keys were removed. */
  ownKeyGate?: (req: http.IncomingMessage) => Promise<boolean>;
}

/** Worker screencast URL for a session: http(s) -> ws(s), key as a query
 * param (the worker's own auth — this URL never leaves the server).
 * A20 L45 — ACCEPTED RISK (recorded, not fixed): the key travels as
 * `?key=` because the worker's WS endpoint only accepts the query
 * param — no Authorization-header or WS-subprotocol auth exists for
 * it in this repo, and the worker is the user's own service. A query
 * string is the URL part most likely to land in worker/proxy access
 * logs, so if the worker ever accepts a header/subprotocol, prefer
 * that here instead. */

export function buildWorkerStreamUrl(workerUrl: string, sessionId: string, apiKey: string): string {
  // S18 H1: the worker URL comes from env (or a recorded secondary
  // worker base) and used to be trusted blindly — a schemeless value
  // like `localhost:8080` sailed through the string replace below and
  // made `new WebSocket()` throw synchronously inside the upgrade
  // callback, which floated up as an unhandled rejection and exited
  // the server (server.ts exits(1) on unhandledRejection). Validate
  // here so a bad URL fails loudly at build time, where the caller
  // can answer 1011 / SSE fallback instead of crashing.
  let parsed: URL;
  try {
    parsed = new URL(workerUrl);
  } catch {
    throw new Error('Invalid browser worker URL: not a valid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Invalid browser worker URL: scheme must be http or https');
  }
  const base = workerUrl.replace(/\/$/, '');
  const wsBase = base.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:');
  return `${wsBase}/api/live/${encodeURIComponent(sessionId)}/stream?key=${encodeURIComponent(apiKey)}`;
}

const attachedServers = new WeakSet<http.Server>();
/** Pass3 C07-M3: upgrade throttle + pending cap, mirroring voice. */
const screencastUpgradeBuckets = new SlidingWindowBuckets(2000);
let pendingScreencastUpgrades = 0;
export const SCREENCAST_UPGRADE_MAX_PENDING = 20;
const activeSockets = new Set<WebSocket>();
/** R2 L-4: owner per proxied socket, so a pairing revoke can close
 * only that pairing's streams (activeSockets alone carries no owner). */
const socketOwners = new Map<WebSocket, string>();
/** R2-P2-S08-M2: stream slot per proxied socket, so close-all /
 * pairing-revoke can release slots eagerly instead of relying on a
 * socket 'close' event that may never fire. */
const socketSlots = new Map<WebSocket, { ownerKey: string; sessionId: string }>();
/** R2-P3-S08-L3: per-socket teardown (worker socket close + keep-alive
 * stop + open-timer clear, idempotent), so close-all / pairing-revoke
 * release everything eagerly instead of relying on the browser
 * socket's 'close' event — a client that never completes the closing
 * handshake (dead phone network, hostile revoked pairing) otherwise
 * left the worker WS open and the 5-minute keep-alive running
 * indefinitely, with no registry entry left to find it by. */
const socketTeardowns = new Map<WebSocket, () => void>();
/** Grace for the browser closing handshake before terminate(). */
export const LIVE_WS_CLOSE_GRACE_MS = 1000;

function closeBrowserSocket(ws: WebSocket, code?: number, reason?: string): void {
  try {
    if (code === undefined) ws.close();
    else ws.close(code, reason);
  } catch {
    /* already closed */
  }
  // R2-P3-S08-L3: a peer that never answers the closing handshake must
  // not hold the socket (and its buffers) open indefinitely.
  const timer = setTimeout(() => {
    if (ws.readyState !== WebSocket.CLOSED) {
      try {
        ws.terminate();
      } catch {
        /* already closed */
      }
    }
  }, LIVE_WS_CLOSE_GRACE_MS);
  timer.unref?.();
}

/** R2-P2-S08-M3 (owns deduped S18-M6): payload/backpressure bounds.
 * Browser→server carries only tiny ping JSON; worker→server frames
 * are base64 JPEGs (the frame cap is 5 MB → ~6.7 MB encoded), so
 * 8 MB admits the largest legitimate frame. ws's 100 MB default
 * let one message allocate ~100 MB on the 512 MB instance, and
 * forwarding with no bufferedAmount check queued frames unboundedly
 * behind a slow panel client. Frames are replaceable — drop, never
 * queue. */
export const LIVE_WS_BROWSER_MAX_PAYLOAD_BYTES = 16 * 1024;
export const LIVE_WS_WORKER_MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;
export const LIVE_WS_MAX_BUFFERED_BYTES = 8 * 1024 * 1024;

/** A20 L46 — per-pairing concurrency cap on live streams: one SSE
 * stream + one WS screencast proxy per (pairing, session). Without it
 * a caller opening many streams multiplied frame-fetch load on the
 * shared 4-context worker pool. The slot is keyed by owner + session
 * + kind ('sse' | 'ws'); extras are answered 429 (SSE) or closed
 * with a message (WS). Slots are released on stream close. */
const liveStreamSlots = new Map<string, { kind: 'sse' | 'ws'; ownerKey: string; sessionId: string }>();

export function liveStreamSlotKey(ownerKey: string, sessionId: string, kind: 'sse' | 'ws'): string {
  return `${ownerKey}::${sessionId}::${kind}`;
}

/** Try to take a stream slot; false when one is already held. */
export function acquireLiveStreamSlot(ownerKey: string, sessionId: string, kind: 'sse' | 'ws'): boolean {
  const key = liveStreamSlotKey(ownerKey, sessionId, kind);
  if (liveStreamSlots.has(key)) return false;
  liveStreamSlots.set(key, { kind, ownerKey, sessionId });
  return true;
}

/** Release a stream slot (idempotent). */
export function releaseLiveStreamSlot(ownerKey: string, sessionId: string, kind: 'sse' | 'ws'): void {
  liveStreamSlots.delete(liveStreamSlotKey(ownerKey, sessionId, kind));
}

/** How many stream slots are held (for tests). */
export function activeLiveStreamSlotCount(): number {
  return liveStreamSlots.size;
}

/** Browser sockets currently proxied (for tests / shutdown). */
export function activeLiveScreencastCount(): number {
  return activeSockets.size;
}

/** Close every proxied browser socket (their close handlers tear down
 * the worker sockets and keep-alives). */
export function closeAllLiveScreencasts(): void {
  for (const ws of [...activeSockets]) {
    // R2-P3-S08-L3: tear down the worker socket + keep-alive now, not
    // whenever (if ever) the browser close handshake completes.
    socketTeardowns.get(ws)?.();
    closeBrowserSocket(ws);
  }
  activeSockets.clear();
  socketOwners.clear();
  socketTeardowns.clear();
  // R2-P2-S08-M2: release every WS slot eagerly — a socket whose
  // 'close' never fires must not wedge its (pairing, session) slot
  // until restart. (SSE slots are not in socketSlots and are
  // untouched.)
  for (const slot of socketSlots.values()) {
    releaseLiveStreamSlot(slot.ownerKey, slot.sessionId, 'ws');
  }
  socketSlots.clear();
}

/** R2 L-4: close only one pairing's screencast sockets (pairing
 * revoke). The socket close handlers tear down the worker sockets and
 * keep-alives; the owner entry is dropped eagerly so a socket whose
 * close event never fires cannot linger in the map. */
export function closeLiveScreencastsForOwner(ownerKey: string): void {
  const target = ownerKeyForPairing(ownerKey);
  for (const [ws, owner] of [...socketOwners]) {
    if (owner !== target) continue;
    socketOwners.delete(ws);
    activeSockets.delete(ws);
    // R2-P2-S08-M2: release the slot eagerly (see closeAll).
    const slot = socketSlots.get(ws);
    if (slot) {
      releaseLiveStreamSlot(slot.ownerKey, slot.sessionId, 'ws');
      socketSlots.delete(ws);
    }
    // R2-P3-S08-L3: eager teardown (see closeAll) — a revoked pairing
    // that never answers the close handshake must not keep the worker
    // socket / keep-alive alive.
    socketTeardowns.get(ws)?.();
    socketTeardowns.delete(ws);
    closeBrowserSocket(ws, 1008, 'Pairing revoked');
  }
}

function rejectUpgrade(socket: Duplex, status: number, statusText: string, message: string): void {
  // L4: socket.end(data) flushes the queued 403 bytes before closing —
  // the old write()+destroy() could discard them before the flush.
  try {
    socket.end(
      `HTTP/1.1 ${String(status)} ${statusText}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n${JSON.stringify({ error: message })}`,
    );
  } catch {
    /* socket already gone */
  }
}

/** Decode a `ws` message payload to text without Object's default toString. */
function wsDataToString(d: WebSocket.RawData): string {
  if (typeof d === 'string') return d;
  if (Buffer.isBuffer(d)) return d.toString('utf-8');
  if (Array.isArray(d)) return Buffer.concat(d).toString('utf-8');
  return Buffer.from(d).toString('utf-8');
}

/**
 * Attach WS /api/browser/live/stream-ws to the existing httpServer (same
 * port, dev + prod). Uses `noServer: true` + a manual 'upgrade' listener
 * that ONLY handles this path and returns otherwise — a `new
 * WebSocketServer({ server, path })` would 400-abort every other upgrade,
 * which breaks Vite HMR in dev (HMR shares this same server). Attaching
 * twice to the same server is a no-op.
 */
export function attachLiveScreencast(
  httpServer: http.Server,
  options: LiveScreencastProxyOptions = {},
): void {
  if (attachedServers.has(httpServer)) return;
  attachedServers.add(httpServer);
  // R2-P2-S08-M3: browser→server is ping-only — cap it at 16 KB
  // instead of ws's 100 MB default.
  const wss = new WebSocketServer({ noServer: true, maxPayload: LIVE_WS_BROWSER_MAX_PAYLOAD_BYTES });
  const keepAliveIntervalMs = options.keepAliveIntervalMs ?? 5 * 60 * 1000;
  const workerOpenTimeoutMs = options.workerOpenTimeoutMs ?? 10000;
  const startKeepAlive = options.startKeepAlive ?? startLiveKeepAlive;

  // R3 S03-L5 (rewritten R3 M-1): ONE keep-alive per live session,
  // owned by the single proxy socket the A20 L46 slot allows. The
  // L46 cap (one WS screencast proxy per (pairing, session), second
  // socket refused 429) landed after this refcount, and the two
  // contracts contradicted each other — the old L5 test opened two
  // sockets and expected ONE shared keep-alive, which the slot now
  // refuses. The slot is the contract: a second socket gets 429 and
  // the panel falls back to SSE polling. The refcount below is kept
  // as defence-in-depth (it is correct if the slot policy ever
  // allows a second socket again), but under L46 its refs can never
  // exceed 1 — the keep-alive starts when the (only) socket's worker
  // WS opens and stops when that socket closes. Ownership is
  // enforced at upgrade, so one session has exactly one owner here.
  const sessionKeepAlives = new Map<string, { stop: () => void; refs: number }>();
  const acquireSessionKeepAlive = (sessionId: string): (() => void) => {
    const existing = sessionKeepAlives.get(sessionId);
    if (existing) {
      existing.refs += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        existing.refs -= 1;
        if (existing.refs <= 0) {
          sessionKeepAlives.delete(sessionId);
          existing.stop();
        }
      };
    }
    const entry = { stop: startKeepAlive(sessionId, keepAliveIntervalMs), refs: 1 };
    sessionKeepAlives.set(sessionId, entry);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      entry.refs -= 1;
      if (entry.refs <= 0) {
        sessionKeepAlives.delete(sessionId);
        entry.stop();
      }
    };
  };

  // R4 S03-M5: the handler awaits the durable live-session hydrate
  // before the gate, so it is async — but httpServer.on('upgrade')
  // expects a void listener, so the async work runs through a named
  // function called with `void` (a floating promise here would be a
  // lint error and an unhandled rejection on failure).
  const handleUpgrade = async (req: http.IncomingMessage, socket: Duplex, head: Buffer): Promise<void> => {
    let pathname = '';
    let sessionId = '';
    try {
      const url = new URL(req.url || '', 'http://localhost');
      pathname = url.pathname;
      sessionId = url.searchParams.get('sessionId') || '';
    } catch {
      try {
        socket.destroy();
      } catch {
        /* already destroyed */
      }
      return;
    }
    if (pathname !== LIVE_SCREENCAST_WS_PATH) return; // not ours — voice live / Vite HMR etc.
    // Pass3 C01-H1: claim synchronously (see upgradeFallback.ts).
    claimUpgradeSocket(socket);
    // Pass1 A07-L9: explicit Origin check (defence in depth beyond
    // SameSite=Lax) — a present Origin must be same-host.
    const origin = req.headers.origin;
    if (typeof origin === 'string' && origin) {
      let originHost = '';
      try { originHost = new URL(origin).host.toLowerCase(); } catch { originHost = ''; }
      if (!originHost || originHost !== String(req.headers.host || '').toLowerCase()) {
        rejectUpgrade(socket, 403, 'Forbidden', 'Cross-origin live stream refused.');
        return;
      }
    }
    if (!sessionId) {
      rejectUpgrade(socket, 400, 'Bad Request', 'sessionId is required');
      return;
    }
    {
      const ip = throttleIpKey(clientIpFromForwarded(
        req.headers['x-forwarded-for'],
        req.socket.remoteAddress,
        trustProxyEnabled(process.env),
      ));
      const verdict = screencastUpgradeBuckets.check([`ip:${ip}`, 'global'], [60, 240], 60_000);
      if (!verdict.allowed) {
        rejectUpgrade(socket, 429, 'Too Many Requests', 'Too many live stream attempts — wait a minute and retry.');
        return;
      }
    }
    if (pendingScreencastUpgrades >= SCREENCAST_UPGRADE_MAX_PENDING) {
      rejectUpgrade(socket, 429, 'Too Many Requests', 'Too many live stream attempts — wait a minute and retry.');
      return;
    }
    pendingScreencastUpgrades += 1;
    const pendingTimer = setTimeout(() => {
      try { socket.destroy(); } catch { /* gone */ }
    }, 20_000);
    pendingTimer.unref?.();
    try {
      await handleUpgradeGated(req, socket, head, sessionId);
    } finally {
      clearTimeout(pendingTimer);
      pendingScreencastUpgrades -= 1;
    }
  };
  const handleUpgradeGated = async (req: http.IncomingMessage, socket: Duplex, head: Buffer, sessionId: string): Promise<void> => {
    // SERVER LOCK REMOVED (2026-12-05, user order): the WS upgrade no
    // longer requires the server token (the 401 branch is deleted).
    // The pairing checks below (revocation, pairing id, ownership)
    // are independent and stay in force.
    // R2-P3-S07-M5: hydrate BOTH registries before the revocation
    // read (the live-owners ensure used to run after it, and the
    // pairing registry was never ensured on this path at all).
    await Promise.all([ensurePairingRegistryReady(), ensureLiveSessionOwnersReady()]);
    // R2 L-4: a revoked pairing may not open a new screencast stream.
    if (isPairingRevoked(resolvePairingId(req))) {
      rejectUpgrade(socket, 403, 'Forbidden', 'This browser pairing has been revoked.');
      return;
    }
    // SEC-H1 (Phase 2): no pairing id means no data access. The WS
    // upgrade path never goes through the /api middleware, so without
    // this a revoked browser that drops its pairing cookie could still
    // watch a legacy-owned live tab. A paired browser always carries
    // its cookie on a same-origin WS upgrade; anything else must pair
    // first (POST /api/auth/pair).
    if (resolvePairingId(req) === null) {
      rejectUpgrade(socket, 403, 'Forbidden', 'This browser is not paired with the server. Pair again to continue.');
      return;
    }
    // Pass1 A07-C1: an invented 32-hex id is not an identity — the
    // pairing must be registered server-side.
    const presentedPairing = resolvePairingId(req) as string;
    if (!listPairings().some((entry) => entry.id === presentedPairing)) {
      rejectUpgrade(socket, 403, 'Forbidden', 'This browser is not paired with the server. Pair again to continue.');
      return;
    }
    if (options.ownKeyGate) {
      let gated = false;
      try {
        gated = await options.ownKeyGate(req);
      } catch {
        rejectUpgrade(socket, 503, 'Service Unavailable', 'Could not verify your keys — please try again.');
        return;
      }
      if (gated) {
        rejectUpgrade(socket, 403, 'Forbidden', 'Live browser needs your own API key — add one in the Keys tab.');
        return;
      }
    }
    // Pass3 C01-M3: re-check revocation/registration after the
    // own-key gate await (revoke during the gate must not stream).
    if (isPairingRevoked(resolvePairingId(req))
      || !listPairings().some((entry) => entry.id === presentedPairing)) {
      rejectUpgrade(socket, 403, 'Forbidden', 'This browser pairing has been revoked.');
      return;
    }
    // S18-H8: the screencast stream shows the live page — a second
    // pairing must never be able to watch (or keep-alive) a session it
    // did not open. Sessions that predate ownership tracking belong to
    // the legacy owner only.
    if (!canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))) {
      rejectUpgrade(socket, 403, 'Forbidden', 'This live browser session belongs to another browser.');
      return;
    }
    const cfg = getWorkerConfig();
    if (!cfg) {
      rejectUpgrade(socket, 503, 'Service Unavailable', 'Browser worker is not configured.');
      return;
    }
    // R2-P2-S08-M2: validate the WS handshake BEFORE taking the
    // stream slot. ws aborts an invalid upgrade (missing/invalid
    // Sec-WebSocket-Key or version) without ever invoking the
    // handleUpgrade callback, so a slot acquired first leaked
    // permanently — every later screencast for the tab got 429
    // until restart.
    const wsKey = req.headers['sec-websocket-key'];
    const wsVersion = req.headers['sec-websocket-version'];
    if (typeof wsKey !== 'string' || !wsKey || String(wsVersion) !== '13') {
      rejectUpgrade(socket, 400, 'Bad Request', 'Invalid WebSocket upgrade.');
      return;
    }
    const ownerKey = ownerKeyForPairing(resolvePairingId(req));
    // A20 L46: one WS screencast proxy per (pairing, session) — an
    // extra socket is refused instead of opening a second worker WS
    // for the same tab. The slot is released on socket close.
    if (!acquireLiveStreamSlot(ownerKey, sessionId, 'ws')) {
      rejectUpgrade(socket, 429, 'Too Many Requests', 'This live tab already has a screencast stream open in another window.');
      return;
    }
    // R2-P2-S08-M2 (defence in depth): if the handshake still fails
    // after validation, ws destroys the raw socket without invoking
    // the callback — release the slot on raw close/error unless the
    // upgrade completed (then the ws 'close' handler owns release).
    let upgraded = false;
    const releaseIfNotUpgraded = (): void => {
      if (!upgraded) releaseLiveStreamSlot(ownerKey, sessionId, 'ws');
    };
    socket.once('close', releaseIfNotUpgraded);
    socket.once('error', releaseIfNotUpgraded);
    wss.handleUpgrade(req, socket, head, (ws) => {
      upgraded = true;
      activeSockets.add(ws);
      socketOwners.set(ws, ownerKey);
      socketSlots.set(ws, { ownerKey, sessionId });
      // R2 M-1: dial the worker the session actually runs on — a
      // session created on the secondary (primary down at create
      // time) does not exist on the primary, so dialling the primary
      // never opened the worker WS and the panel silently fell back
      // to ~600 ms SSE polling. workerBaseForLiveSession returns the
      // recorded worker, else the primary (pre-fix sessions).
      // S18 H1: both the URL build (invalid worker URL) and the
      // WebSocket constructor (invalid URL) throw synchronously — with
      // no catch here the throw escaped handleUpgrade as a floating
      // rejection and server.ts exited(1), leaking the stream slot
      // acquired above. Answer 1011 instead so the panel falls back
      // to SSE polling, and release the slot. (The browser socket's
      // 'close' handler is not attached yet at this point, so the
      // teardown below is done explicitly.)
      let workerWs: WebSocket;
      try {
        const workerUrl = buildWorkerStreamUrl(workerBaseForLiveSession(cfg, sessionId), sessionId, cfg.apiKey);
        // R2-P2-S08-M3: cap worker frames at 8 MB (largest legit
        // base64 JPEG frame) instead of ws's 100 MB default.
        workerWs = new WebSocket(workerUrl, { maxPayload: LIVE_WS_WORKER_MAX_PAYLOAD_BYTES });
      } catch {
        releaseLiveStreamSlot(ownerKey, sessionId, 'ws');
        activeSockets.delete(ws);
        socketOwners.delete(ws);
        socketSlots.delete(ws);
        closeBrowserSocket(ws, 1011, 'Worker stream unavailable');
        return;
      }
      let workerOpen = false;
      let stopKeepAlive: (() => void) | null = null;
      // Worker never answered — close the browser socket so the panel
      // falls back to SSE polling instead of hanging on a dead WS.
      const openTimer = setTimeout(() => {
        if (!workerOpen) {
          closeBrowserSocket(ws, 1011, 'Worker stream unavailable');
          try {
            workerWs.close();
          } catch {
            /* already closed */
          }
        }
      }, workerOpenTimeoutMs);
      const stopKeepAliveIfRunning = (): void => {
        if (stopKeepAlive) {
          stopKeepAlive();
          stopKeepAlive = null;
        }
      };
      // R2-P3-S08-L3: the one teardown every path runs (browser close,
      // close-all, pairing revoke) — idempotent, so a late browser
      // 'close' after an eager revoke is a no-op.
      let tornDown = false;
      const teardown = (): void => {
        if (tornDown) return;
        tornDown = true;
        clearTimeout(openTimer);
        stopKeepAliveIfRunning();
        try {
          workerWs.terminate();
        } catch {
          try {
            workerWs.close();
          } catch {
            /* already closed */
          }
        }
      };
      socketTeardowns.set(ws, teardown);
      // Worker WS gone: close the browser socket too, whether or not
      // frames already flowed. The panel falls back to SSE polling on
      // close (the R1 M3 path), so leaving the socket open after a
      // mid-stream worker death only lingered a dead socket in
      // activeSockets with its keep-alive already stopped.
      const onWorkerGone = (): void => {
        clearTimeout(openTimer);
        stopKeepAliveIfRunning();
        if (ws.readyState === WebSocket.OPEN) {
          closeBrowserSocket(ws, 1011, 'Worker stream unavailable');
        }
      };
      workerWs.on('open', () => {
        // R2-P3-S08-L3: revoked/closed before the worker answered —
        // never start a keep-alive for a torn-down stream.
        if (tornDown) return;
        workerOpen = true;
        clearTimeout(openTimer);
        stopKeepAlive = acquireSessionKeepAlive(sessionId);
      });
      workerWs.on('message', (data) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        // R2-P2-S08-M3: backpressure — a slow/stalled panel client
        // (phone on bad network) must not make the server queue
        // frames unboundedly. Frames are replaceable: drop this one,
        // the next change-driven frame supersedes it.
        if (ws.bufferedAmount > LIVE_WS_MAX_BUFFERED_BYTES) return;
        ws.send(wsDataToString(data));
      });
      workerWs.on('close', onWorkerGone);
      workerWs.on('error', onWorkerGone);
      let lastPingForwardAtMs = 0;
      let lastRecheckAtMs = Date.now();
      const inboundWindow: number[] = [];
      ws.on('message', (data) => {
        // Pass3 C07-M3: inbound rate bound (parse cost included).
        {
          const nowMs = Date.now();
          while (inboundWindow.length > 0 && nowMs - (inboundWindow[0] ?? 0) >= 10_000) inboundWindow.shift();
          inboundWindow.push(nowMs);
          if (inboundWindow.length > 600) { closeBrowserSocket(ws, 1008, 'Message flood'); return; }
          if (inboundWindow.length > 300) return;
        }
        // Pass3 C07-M2: periodic revocation/gate recheck on ping.
        if (Date.now() - lastRecheckAtMs >= 30_000) {
          lastRecheckAtMs = Date.now();
          void (async () => {
            const pairingId = resolvePairingId(req);
            let allowed = pairingId !== null && !isPairingRevoked(pairingId)
              && canAccessLiveSession(sessionId, ownerKey);
            if (allowed && options.ownKeyGate) {
              try { allowed = !(await options.ownKeyGate(req)); } catch { allowed = false; }
            }
            if (!allowed) closeBrowserSocket(ws, 1008, 'Live browser access was revoked.');
          })().catch(() => undefined);
        }
        // The panel sends nothing but pings; forward them so the worker
        // answers pong. Anything else is ignored (no input rides the WS —
        // clicks/keys go through the /api/browser/live/* HTTP routes).
        // R2-P2-S08-M3: maxPayload already caps this at 16 KB; the
        // length guard keeps the parse bounded even if that changes.
        const rawLength = Array.isArray(data) ? data.reduce((n: number, b: Buffer) => n + b.length, 0) : data.byteLength;
        if (rawLength > LIVE_WS_BROWSER_MAX_PAYLOAD_BYTES) return;
        try {
          const msg = JSON.parse(wsDataToString(data)) as { type?: string };
          // Pass2 B07-L2: ping forwarding is rate-limited (panel
          // pings every 5 s; 1/s is generous).
          if (msg.type === 'ping' && workerWs.readyState === WebSocket.OPEN
            && Date.now() - lastPingForwardAtMs >= 1000) {
            lastPingForwardAtMs = Date.now();
            workerWs.send(JSON.stringify({ type: 'ping' }));
          }
        } catch {
          /* non-JSON — ignore */
        }
      });
      ws.on('close', () => {
        activeSockets.delete(ws);
        socketOwners.delete(ws);
        socketTeardowns.delete(ws);
        // R2-P2-S08-M2: release only if the slot is still this
        // socket's — close-all/revoke may have released it eagerly
        // and a NEW stream may since have taken the same slot, which
        // this late close must not free.
        if (socketSlots.delete(ws)) releaseLiveStreamSlot(ownerKey, sessionId, 'ws');
        teardown();
      });
      ws.on('error', () => {
        /* 'close' handles teardown */
      });
    });
  };

  httpServer.on('upgrade', (req, socket, head) => {
    // S18 H1: never let a throw inside the screencast upgrade path
    // become a floating rejection — server.ts exits(1) on unhandled
    // rejections (ERR-M5, deliberate, asserted by test-err-fixes.ts),
    // so the crash is fixed at this source, not by weakening that
    // handler. The per-branch handling above answers the client;
    // this only logs anything unexpected.
    void handleUpgrade(req, socket, head).catch((err: unknown) => {
      console.error('[live-screencast] upgrade failed:', err instanceof Error ? err.message : String(err));
      // Pass3 C01-H1: a throw used to leave the claimed socket open
      // forever (claimed, so the fallback skips it) — destroy it.
      try { socket.destroy(); } catch { /* already destroyed */ }
    });
  });
}
