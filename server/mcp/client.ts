// MCP client core — per-server lifecycle, lazy start, failure isolation.
//
// One McpClientManager owns every (user, server) pair. NOTHING happens
// at boot or at import: no spawn, no network, no config read. A server
// starts on first use and only then. RAM Wave2 S02: validated tool
// declarations are cached OUTSIDE the runtime (keyed by runtimeKey —
// uid::server, github uid::server::pairing, never server alone), so
// after the first successful list, listTools serves the cache WITHOUT
// spawning and only callTool spawns. The cache survives idle/cap
// eviction of the child; it is purged together with the child on
// close()/closeByPairing() (every credential/config change routes
// through those) and on failure, so a revoked credential's
// declarations never outlive the disconnect. Stale bound (AUDIT2
// F4): MCP_DECLARATION_CACHE_TTL_MS from listing is the maximum
// staleness — a hit refreshes LRU order only, never the TTL —
// and empty listings are never cached (a down server must recover
// on the next turn, mirroring the remote cache). Cached arrays are
// handed out as copies (AUDIT3 L4). Owner/signed-out gates
// stay upstream (tools.ts) — the cache is consulted only inside
// listTools, downstream of them, and a signed-out (empty-uid) list
// still returns [] before any cache read.
//
// FAILURE ISOLATION (the hard rule — same lesson as the key-path F11):
// a dead/failing MCP server must NEVER break a turn or a boot. Every
// public method catches internally and returns an honest error value;
// a failed server is marked down with a retry-after and the turn
// continues with the servers that work. No method here throws for a
// per-server failure (only a programming error — an unknown server id
// passed by the caller — is refused with a plain error value).
//
// Secrets: child env carries tokens only in memory; stderr is piped
// and DISCARDED (never logged — a server could echo its env); error
// messages name servers/tools/env-var NAMES only, never values, never
// call arguments.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { resolveServerEntry } from './resolveEntry.ts';
import { scrubKeyMaterial, scrubDeep } from '../agent/keyScrub.ts';
import { resolveMcpCredential } from './config.ts';
import { isHeavyChildModeActive, onHeavyChildModeChange } from '../agent/childRamBudget.ts';
import { listServerDefs } from './registry.ts';
import {
  MCP_CHILD_MAX_OLD_SPACE_MB,
  MCP_DECLARATION_CACHE_MAX_ENTRIES,
  MCP_DECLARATION_CACHE_TTL_MS,
  MCP_DEFAULT_CALL_TIMEOUT_MS,
  MCP_DEFAULT_START_TIMEOUT_MS,
  MCP_FAILED_RETRY_AFTER_MS,
  MCP_IDLE_SWEEP_MS,
  MCP_IDLE_TTL_MS,
  MCP_MAX_LIVE_RUNTIMES,
  isMcpConfigTransientError,
  type McpHttpServerDef,
  type McpListedTool,
  type McpServerDef,
  type McpServerId,
  type McpServerStatus,
} from './types.ts';

/** Cap on tool-result text handed back to the model (context guard). */
export const MCP_MAX_TOOL_TEXT_CHARS = 12_000;

/** R2-P3-S21-L6: bounds on one listed tool. A bloated upstream
 * listing (caret-range minor release) must not poison every turn's
 * declarations: descriptions are truncated, an oversized/deep
 * inputSchema skips the tool, an oversized outputSchema is dropped. */
export const MCP_MAX_TOOL_DESCRIPTION_CHARS = 2_000;
export const MCP_MAX_TOOL_SCHEMA_CHARS = 12_000;
export const MCP_MAX_TOOL_NAME_CHARS = 128;
const MCP_MAX_TOOL_SCHEMA_DEPTH = 32;

export interface McpCallResult {
  ok: boolean;
  /** Joined text content (truncated) on success. */
  text?: string;
  /** structuredContent passthrough when the server returned it. */
  structuredContent?: Record<string, unknown>;
  /** Honest, value-free error on failure. */
  error?: string;
  /** S07/P12: true only when the call provably never executed
   * (refused before spawn: cap full of busy servers, not
   * configured, retry-after, start failure). The remote transport
   * may then fall back to local execution; a mid-call transport
   * failure or tool error never sets this. */
  notExecuted?: boolean;
}

export interface McpServerSnapshot {
  serverId: string;
  name: string;
  status: McpServerStatus;
  /** Value-free last error (server/tool/env-var names only). */
  lastError: string | null;
  toolCount: number;
  readOnly: boolean;
  ownerOnly: boolean;
}

export type McpTransportFactory = (
  def: McpServerDef,
  env: Record<string, string>,
  entry: string,
  extraArgs: string[],
) => Transport | Promise<Transport>;

export interface McpClientManagerOptions {
  /** Defs to serve (default: the allow-list from the registry). */
  defs?: McpServerDef[];
  /** Test hook: build the transport instead of spawning. */
  transportFactory?: McpTransportFactory;
  /** Test hook: resolve one generic credential field. */
  resolveCredential?: (
    uid: string,
    serverId: McpServerId,
    credentialField: string,
  ) => Promise<string | null>;
  now?: () => number;
  /** Test hook: live-runtime cap override (default MCP_MAX_LIVE_RUNTIMES). */
  maxLiveRuntimes?: number;
  /** Test hook: idle-sweep period override (default MCP_IDLE_SWEEP_MS;
   * 0 disables the timer). Production never sets it. */
  idleSweepMs?: number;
}

interface ServerRuntime {
  def: McpServerDef;
  uid: string;
  /** Pairing the runtime was spawned for. Only GitHub's credential is
   * pairing-scoped, so only its runtime key carries the pairing
   * (R2-P2-S21-M4); other servers key by uid alone. */
  pairingId: string | null;
  /** A close() arrived mid-start: retire as soon as the start settles
   * instead of serving the pre-close config (R2-P2-S21-L1). */
  closePending: boolean;
  status: McpServerStatus;
  lastError: string | null;
  retryAfterMs: number;
  tools: McpListedTool[] | null;
  client: Client | null;
  transport: Transport | null;
  startPromise: Promise<boolean> | null;
  closing: boolean;
  /** Last real use (ms epoch) — idle eviction (low b). Stamped on
   * start and on tool calls / fresh listings only: a cached-list hit
   * must NOT refresh it (R2-P3-S21-M1), or listing every turn keeps
   * every child alive forever and the idle TTL never fires. */
  lastUsedMs: number;
  /** R2-P3-S21-L5: calls/fresh listings currently in flight on this
   * runtime. Busy runtimes are never cap/idle victims — closing one
   * mid-call fails work that may still complete server-side and
   * invites a duplicate retry of a write. */
  inFlight: number;
  /** RAM Wave2 S02: the last start attempt was refused only because
   * the live-runtime cap was full of busy servers. listTools
   * retries those (bounded) instead of declaring nothing — with
   * cap 4 and 8 servers listed in parallel on a cold owner turn,
   * a refusal would otherwise permanently hide servers 5-8 (never
   * cached, never declared, never called). */
  capRefused: boolean;
  tmpDir?: string;
  /** C06-L5: transport closed while starting. */
  exitedDuringStart?: boolean;
  /** C06-M6: retire after last in-flight call settles. */
  retireAfterInFlight?: boolean;
}

function runtimeKey(uid: string, serverId: string, pairingId?: string | null): string {
  // R2-P2-S21-M4: the GitHub token is pairing-scoped, so its runtime
  // is too — two pairings under one uid must never share whichever
  // GitHub account spawned first.
  return serverId === 'github'
    ? `${uid}::${serverId}::${pairingId ?? ''}`
    : `${uid}::${serverId}`;
}

/** Cancellation token for one start attempt (R2-P2-S21-M3): the
 * start-timeout race cannot cancel startInner, so the timeout marks
 * the token abandoned and startInner checks it after every await —
 * an abandoned start closes whatever it just built instead of
 * leaving an orphaned credential-holding child. */
interface StartToken { abandoned: boolean }

/** Cap structuredContent like tool text (R2-P2-S21-M2): it used to
 * pass through untruncated. Oversized payloads become a truncated
 * preview object; unserializable ones are dropped. */
export function capStructuredContent(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  let json: string;
  try { json = JSON.stringify(value); } catch { return undefined; }
  if (json.length <= MCP_MAX_TOOL_TEXT_CHARS) return scrubDeep(value) as Record<string, unknown>;
  return { truncated: true, preview: scrubKeyMaterial(json.slice(0, MCP_MAX_TOOL_TEXT_CHARS)) };
}

/** Race a promise against a timeout that is CLEARED on settle (low
 * c): the old timeoutError helper left a dangling 30–35 s timer
 * behind every call even on success. The timer is cleared in a
 * finally, so a settled race holds no timer and no event-loop time. */
function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/** B06-L3: deep-copy listed tools on cache put/get — a shallow array
 * copy handed out shared inputSchema objects, so downstream schema
 * mutation poisoned the cached listing for every later turn. */
export function cloneListedTools(tools: McpListedTool[]): McpListedTool[] {
  try { return structuredClone(tools); } catch { return tools.map((t) => ({ ...t })); }
}

/** One cached declaration list (RAM Wave2 S02). Lives outside the
 * runtime so it survives the child's idle/cap eviction. */
interface DeclarationCacheEntry {
  tools: McpListedTool[];
  cachedAtMs: number;
}

export class McpClientManager {
  private readonly defs: Map<string, McpServerDef>;
  private readonly runtimes = new Map<string, ServerRuntime>();
  /** Declaration cache keyed by runtimeKey (uid::server, github
   * uid::server::pairing — NEVER server alone, or one user's
   * credential-shaped listing could be declared to another).
   * Insertion order doubles as LRU order (hits re-insert). */
  private readonly declarationCache = new Map<string, DeclarationCacheEntry>();
  private readonly transportFactory?: McpTransportFactory;
  private readonly resolveCredentialFn: (
    uid: string,
    serverId: McpServerId,
    credentialField: string,
  ) => Promise<string | null>;
  private readonly nowFn: () => number;
  private readonly maxLiveRuntimes: number;
  private readonly idleSweepMs: number;
  /** Unref'd idle-sweep timer, started lazily on first spawn. */
  private idleSweepTimer: NodeJS.Timeout | null = null;
  /** RAM Wave2 S02: cold-listing semaphore. At most
   * maxLiveRuntimes cache-miss listings spawn+list concurrently;
   * the rest queue FIFO. Without it, a cold owner turn listing 8
   * servers in parallel against cap 4 gets 4 cap refusals (all
   * slots busy starting, no evictable victim) and those servers
   * never cache/declare. Queued listings proceed as earlier ones
   * finish and become evictable idle victims — live children
   * still never exceed the cap. */
  private coldListActive = 0;
  private readonly coldListWaiters: Array<() => void> = [];
  private globalInFlightCalls = 0;
  // B06-H1/B14-H1: a manager first created DURING a verify/heavy job
  // starts capped at 1 — the refcount lives in childRamBudget, not
  // only in whoever happened to exist when the job started.
  /** C06-M1: explicit verify flag only — effective mode is DERIVED
   * (explicit || heavy-child mode) so verify exit cannot uncap MCP
   * beside a still-running heavy child, nor vice versa. */
  private explicitVerifyRamMode = false;
  /** Pass4 C1: verify mutual-exclusion gate (worker only, set by
   * purgeAllForVerifyExclusion). While on, no credential-holding
   * child may spawn or serve calls — verify project
   * code on the same box could read its env via /proc. Cached
   * declarations still serve (not credentials). */
  private verifyExclusion = false;
  private budgetAttached = false;
  private budgetUnregister: (() => void) | null = null;
  /** C06-M3: runtimes whose close timed out — counted against the
   * cap until process exit is observed. */
  private readonly orphanRuntimes = new Set<ServerRuntime>();
  /** Join the joint child-RAM budget (B14-H1): heavy-child admission
   * evicts idle MCP children + caps at 1; heavy exit restores cap.
   * Idempotent; called for the process-wide managers (API + worker). */
  attachToChildRamBudget(): void {
    if (this.budgetAttached) return;
    this.budgetAttached = true;
    this.budgetUnregister = onHeavyChildModeChange(async (active) => {
      if (active) await this.evictIdleForVerify();
      // C06-M1: no explicit uncap on heavy exit — derived mode
      // recomputes from explicit-verify || heavy.
    });
  }
  /** Test/observability: is the cap-1 RAM mode currently on? */
  verifyRamModeActive(): boolean { return this.explicitVerifyRamMode || isHeavyChildModeActive(); }
  setVerifyRamMode(on: boolean): void { this.explicitVerifyRamMode = on; }
  private effectiveCap(): number { return this.verifyRamModeActive() ? Math.min(1, this.maxLiveRuntimes) : this.maxLiveRuntimes; }
  /** Evict every idle (non-busy, non-starting) child; declarations
   * stay cached. Used before verify admission. */
  async evictIdleForVerify(): Promise<void> {
    const toClose: ServerRuntime[] = [];
    for (const [key, rt] of [...this.runtimes.entries()]) {
      if (rt.status === 'starting' || rt.startPromise || rt.inFlight > 0) continue;
      if (!rt.client) continue;
      this.runtimes.delete(key); toClose.push(rt);
    }
    await Promise.all(toClose.map(async (rt) => { await this.closeRuntime(rt).catch(() => undefined); rt.status = 'down'; })); // C06-L1 parallel
  }

  /** Pass4 C1: purge EVERY runtime — busy and mid-start included —
   * before a verify job runs project code on this box.
   * Warm MCP children carry spawn credentials in env, readable by
   * same-UID verify code via /proc/<pid>/environ; idle-only eviction
   * (above, a RAM measure) leaves busy children exposed. Mid-start
   * runtimes retire via closePending and are awaited here so the
   * credential-holding child is actually gone before verify starts,
   * bounded by timeoutMs (a hung close must not wedge verify; the
   * closeRuntime SIGTERM/SIGKILL escalation keeps running past the
   * bound). Declaration cache is kept: declarations are not
   * credentials and listTools can serve them without spawning.
   * In-flight calls on purged children fail — the honest cost of
   * mutual exclusion, only paid when the verify /proc sandbox is
   * unavailable. Unlike closeAll, the manager stays usable (idle
   * sweep + RAM-budget registration untouched). */
  async purgeAllForVerifyExclusion(timeoutMs = 10_000): Promise<void> {
    // Gate FIRST, synchronously, so a list/call handler already past
    // the mcpExecutor gate cannot spawn a fresh child behind the
    // purge snapshot (ensureStarted/listTools/callTool re-check).
    this.verifyExclusion = true;
    const waits: Array<Promise<unknown>> = [];
    for (const [key, rt] of [...this.runtimes.entries()]) {
      if (rt.status === 'starting' || rt.startPromise) {
        rt.closePending = true;
        if (rt.startPromise) waits.push(rt.startPromise.catch(() => undefined));
        continue;
      }
      this.runtimes.delete(key);
      if (rt.client || rt.transport || rt.tmpDir) {
        waits.push(this.closeRuntime(rt).catch(() => undefined).then(() => { rt.status = 'down'; }));
      } else {
        rt.status = 'down';
      }
    }
    if (waits.length === 0) return;
    await Promise.race([
      Promise.all(waits),
      new Promise((resolve) => { const t = setTimeout(resolve, timeoutMs); t.unref(); }),
    ]);
  }

  /** Pass4 C1: lift the mutual-exclusion gate (verify finished).
   * The mcpExecutor refcount owns pairing; this only mirrors it. */
  clearVerifyExclusion(): void { this.verifyExclusion = false; }
  /** Test/observability: is the exclusion gate on? */
  verifyExclusionActive(): boolean { return this.verifyExclusion; }

  constructor(opts: McpClientManagerOptions = {}) {
    const defs = opts.defs ?? listServerDefs();
    this.defs = new Map(defs.map((d) => [d.id, d]));
    this.transportFactory = opts.transportFactory;
    this.resolveCredentialFn =
      opts.resolveCredential ?? ((uid, serverId, field) => resolveMcpCredential(uid, serverId, field));
    this.nowFn = opts.now ?? Date.now;
    this.maxLiveRuntimes = opts.maxLiveRuntimes ?? MCP_MAX_LIVE_RUNTIMES;
    this.idleSweepMs = opts.idleSweepMs ?? MCP_IDLE_SWEEP_MS;
  }

  /** RAM Wave2 S02: start the periodic idle sweep on first spawn.
   * Unref'd — it must never hold the process open (Render sleep /
   * shutdown proceed regardless). Calls the SAME evictIdleRuntimes
   * as the entry-point sweeps, so busy/mid-start protection is
   * identical; this only closes the "no MCP turn ever comes back,
   * child lives all day" hole. */
  private ensureIdleSweepTimer(): void {
    if (this.idleSweepTimer || this.idleSweepMs <= 0) return;
    this.idleSweepTimer = setInterval(() => {
      void this.evictIdleRuntimes().catch(() => undefined);
    }, this.idleSweepMs);
    this.idleSweepTimer.unref();
  }

  private stopIdleSweepTimer(): void {
    if (this.idleSweepTimer) {
      clearInterval(this.idleSweepTimer);
      this.idleSweepTimer = null;
    }
  }

  /** Cached declarations for one runtimeKey, or null. Expired
   * entries (backstop TTL — the stale bound, measured from
   * listing) are dropped and read as a miss. A hit re-inserts for
   * LRU order but never extends cachedAtMs; it does NOT touch any
   * runtime's lastUsedMs — declaring from cache must not keep a
   * child alive. Returns a copy: the stored array must survive
   * caller mutation (AUDIT3 L4). */
  private cachedDeclarations(key: string): McpListedTool[] | null {
    const entry = this.declarationCache.get(key);
    if (!entry) return null;
    if (this.nowFn() - entry.cachedAtMs >= MCP_DECLARATION_CACHE_TTL_MS) {
      this.declarationCache.delete(key);
      return null;
    }
    this.declarationCache.delete(key);
    this.declarationCache.set(key, entry);
    return cloneListedTools(entry.tools);
  }

  private async acquireColdListSlot(): Promise<boolean> {
    const limit = Math.max(1, this.effectiveCap());
    if (this.coldListActive < limit) { this.coldListActive += 1; return true; }
    // A06-M7: bounded queue + timeout -> [] (declare next turn).
    if (this.coldListWaiters.length >= 16) return false;
    return await new Promise<boolean>((resolve) => {
      const waiter = (): void => { clearTimeout(timer); resolve(true); };
      const timer = setTimeout(() => {
        const i = this.coldListWaiters.indexOf(waiter);
        if (i >= 0) this.coldListWaiters.splice(i, 1);
        resolve(false);
      }, 30_000);
      timer.unref();
      this.coldListWaiters.push(waiter);
    });
  }

  private releaseColdListSlot(): void {
    const next = this.coldListWaiters.shift();
    if (next) next();
    else this.coldListActive -= 1;
  }

  private cacheDeclarations(key: string, tools: McpListedTool[]): void {
    // Empty listings are never cached (AUDIT2 F4, mirroring the
    // remote cache): a server that listed nothing — down, still
    // starting, transiently broken — must re-list next turn
    // instead of declaring [] for the whole TTL.
    if (tools.length === 0) return;
    this.declarationCache.delete(key);
    this.declarationCache.set(key, { tools: cloneListedTools(tools), cachedAtMs: this.nowFn() });
    while (this.declarationCache.size > MCP_DECLARATION_CACHE_MAX_ENTRIES) {
      const oldest = this.declarationCache.keys().next().value;
      if (oldest === undefined) break;
      this.declarationCache.delete(oldest);
    }
  }

  getDef(serverId: string): McpServerDef | null {
    return this.defs.get(serverId) ?? null;
  }

  listDefs(): McpServerDef[] {
    return [...this.defs.values()];
  }

  /** Snapshot of every known server for one user (or 'down' defaults
   * when no runtime exists yet). Safe to serve from /api/mcp/status. */
  statusSnapshot(uid: string | null | undefined): McpServerSnapshot[] {
    void this.evictIdleRuntimes();
    return [...this.defs.values()].map((def) => {
      // GitHub runtimes are pairing-keyed; the snapshot has no
      // pairing, so report any live runtime for this uid+server.
      const rt = uid
        ? [...this.runtimes.values()].find((r) => r.uid === uid && r.def.id === def.id && r.status === 'ready')
          ?? [...this.runtimes.values()].find((r) => r.uid === uid && r.def.id === def.id)
        : undefined;
      // RAM Wave2 S02: after idle eviction the child is 'down' but
      // its declarations may still be cached (and declared next
      // turn without spawning) — report that count. Matched on the
      // exact uid::server key or a uid::server::pairing key, never
      // another uid's entry.
      let cachedToolCount = 0;
      if (uid && !rt?.tools) {
        const base = `${uid.trim()}::${def.id}`;
        for (const [key, entry] of this.declarationCache.entries()) {
          if (key === base || key.startsWith(`${base}::`)) {
            cachedToolCount = entry.tools.length;
            break;
          }
        }
      }
      return {
        serverId: def.id,
        name: def.name,
        status: rt?.status ?? 'down',
        lastError: rt?.lastError ?? null,
        toolCount: rt?.tools?.length ?? cachedToolCount,
        readOnly: def.readOnly,
        ownerOnly: def.ownerOnly,
      };
    });
  }

  private runtimeFor(def: McpServerDef, uid: string, pairingId?: string | null): ServerRuntime {
    const key = runtimeKey(uid, def.id, pairingId);
    let rt = this.runtimes.get(key);
    if (!rt) {
      rt = {
        def,
        uid,
        pairingId: pairingId ?? null,
        closePending: false,
        status: 'down',
        lastError: null,
        retryAfterMs: 0,
        tools: null,
        client: null,
        transport: null,
        startPromise: null,
        closing: false,
        lastUsedMs: this.nowFn(),
        inFlight: 0,
        capRefused: false,
      };
      // C06-M5: cap the runtimes map — drop oldest down/failed
      // entries (credential-rotation churn grew it unboundedly).
      if (this.runtimes.size >= 64) {
        for (const [k, old] of [...this.runtimes.entries()].sort((a, b) => a[1].lastUsedMs - b[1].lastUsedMs)) {
          if (this.runtimes.size < 64) break;
          if ((old.status === 'down' || old.status === 'failed') && !old.client && !old.startPromise && old.inFlight === 0) {
            this.runtimes.delete(k);
          }
        }
      }
      this.runtimes.set(key, rt);
    }
    return rt;
  }

  /** Idle eviction (low b): close + drop every runtime idle longer
   * than MCP_IDLE_TTL_MS. Called at the top of the public entry
   * points AND by the unref'd periodic sweep (RAM Wave2 S02 — the
   * lazy-only sweep let a child live indefinitely when no
   * MCP-relevant turn ever came back; unref means still no
   * keep-alive). The declaration cache is deliberately NOT purged
   * here: surviving eviction is its whole point. A runtime
   * mid-start is never evicted. L7 (audit
   * slice 21): the map deletion happens synchronously, BEFORE the
   * first await — statusSnapshot calls this fire-and-forget, so an
   * idle runtime used to be reported as `ready` on that call because
   * the snapshot was built before the async eviction completed. The
   * closes still await below; only the deletion (what the snapshot
   * reads) is synchronous. */
  private async evictIdleRuntimes(): Promise<void> {
    const now = this.nowFn();
    const toClose: ServerRuntime[] = [];
    for (const [key, rt] of [...this.runtimes.entries()]) {
      if (rt.status === 'starting' || rt.startPromise) continue;
      // R2-P3-S21-L5: never evict a runtime with work in flight.
      if (rt.inFlight > 0) continue;
      if (now - rt.lastUsedMs < MCP_IDLE_TTL_MS) continue;
      this.runtimes.delete(key);
      toClose.push(rt);
    }
    await Promise.all(toClose.map(async (rt) => { await this.closeRuntime(rt).catch(() => undefined); rt.status = 'down'; }));
  }

  /** R2-P2-S21-M2: bound live children across all users. Beyond the
   * cap, close least-recently-used ready runtimes (never the one
   * that just started, never one mid-start, never one with work in
   * flight — R2-P3-S21-L5; if every candidate is busy the cap is
   * exceeded temporarily rather than closing live work). This is
   * now only the backstop: the cap is reserved BEFORE spawning
   * (reserveStartSlot, R2-P3-S21-M1), so parallel first turns can
   * no longer all spawn before enforcement runs. */
  private async enforceRuntimeCap(except: ServerRuntime): Promise<void> {
    for (;;) {
      const live = [...this.runtimes.entries()].filter(([, r]) => r.client || r.startPromise || this.orphanRuntimes.has(r));
      if (live.length <= this.effectiveCap()) return;
      const victim = live
        .filter(([, r]) => r !== except && !r.startPromise && r.status !== 'starting' && r.inFlight === 0)
        .sort((a, b) => a[1].lastUsedMs - b[1].lastUsedMs)[0];
      if (!victim) return;
      this.runtimes.delete(victim[0]);
      await this.closeRuntime(victim[1]).catch(() => undefined);
      victim[1].status = 'down';
    }
  }

  /** R2-P3-S21-M1: reserve a live-runtime slot BEFORE spawning,
   * counting starting runtimes against the budget. Synchronous —
   * the caller marks itself 'starting' in the same tick, so N
   * parallel first turns cannot all pass the check (the old
   * post-start enforcement excluded every mid-start victim and
   * peak children were unbounded). When the budget is full, LRU
   * idle ready runtimes (never busy — L5) are selected as victims,
   * removed from the map here and closed by the caller BEFORE it
   * spawns; when no victim can free a slot the start is refused
   * (null) instead of spawning past the cap. Returns the victims
   * to close (possibly empty). */
  private reserveStartSlot(rt: ServerRuntime): ServerRuntime[] | null {
    const live = [...this.runtimes.entries()]
      .filter(([, r]) => r !== rt && (r.client || r.startPromise || this.orphanRuntimes.has(r)));
    if (live.length < this.effectiveCap()) return [];
    const victims: ServerRuntime[] = [];
    const candidates = live
      .filter(([, r]) => !r.startPromise && r.status !== 'starting' && r.inFlight === 0)
      .sort((a, b) => a[1].lastUsedMs - b[1].lastUsedMs);
    let count = live.length;
    for (const [key, victim] of candidates) {
      if (count < this.effectiveCap()) break;
      this.runtimes.delete(key);
      victims.push(victim);
      count -= 1;
    }
    if (count >= this.effectiveCap()) {
      // No slot could be freed — put the victims back untouched and
      // refuse this start rather than spawning past the cap.
      for (const victim of victims) {
        this.runtimes.set(runtimeKey(victim.uid, victim.def.id, victim.pairingId), victim);
      }
      return null;
    }
    return victims;
  }

  private markFailed(rt: ServerRuntime, message: string): void {
    rt.status = 'failed';
    rt.lastError = scrubKeyMaterial(message).slice(0, 500);
    rt.retryAfterMs = this.nowFn() + MCP_FAILED_RETRY_AFTER_MS;
    rt.tools = null;
    // RAM Wave2 S02: a failed server's cached declarations are
    // purged too — otherwise the model keeps being offered tools
    // that always error, and a listing-shape change behind the
    // failure (config/credential drift) would be served stale
    // forever. Next list re-spawns + re-lists (after retry-after).
    // Idle/cap eviction does NOT come through here, so the cache
    // still survives eviction.
    this.declarationCache.delete(runtimeKey(rt.uid, rt.def.id, rt.pairingId));
  }

  private async closeRuntime(rt: ServerRuntime): Promise<void> {
    rt.closing = true;
    const tmpDir = rt.tmpDir; rt.tmpDir = undefined;
    const client = rt.client;
    const transport = rt.transport;
    rt.client = null;
    rt.transport = null;
    rt.tools = null;
    if (client) {
      const closed = await withTimeout(client.close(), 5_000, `MCP server ${rt.def.id} close`)
        .then(() => true).catch(() => false);
      if (!closed) {
        // C06-M3: escalate — transport close, then SIGTERM/SIGKILL the
        // stdio pid; keep the runtime counted as an orphan against
        // the cap until exit is observed. Never abandon a live
        // credential-holding child outside all accounting.
        this.orphanRuntimes.add(rt);
        if (transport) await withTimeout(transport.close(), 2_000, 'MCP transport close').catch(() => undefined);
        const pid = transport instanceof StdioClientTransport ? transport.pid : null;
        if (pid) {
          try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
          setTimeout(() => { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }, 2_000).unref?.();
          const poll = setInterval(() => {
            try { process.kill(pid, 0); } catch { this.orphanRuntimes.delete(rt); clearInterval(poll); }
          }, 1_000);
          poll.unref?.();
          setTimeout(() => { clearInterval(poll); this.orphanRuntimes.delete(rt); }, 60_000).unref?.();
        } else {
          setTimeout(() => this.orphanRuntimes.delete(rt), 30_000).unref?.();
        }
      }
    }
    // C06-L1: bounded rm (rename-aside + async delete on timeout).
    if (tmpDir) {
      const removed = await withTimeout(fs.rm(tmpDir, { recursive: true, force: true }), 3_000, 'MCP tmp rm')
        .then(() => true).catch(() => false);
      if (!removed) {
        const aside = `${tmpDir}.deleting-${String(Date.now())}`;
        await fs.rename(tmpDir, aside).catch(() => undefined);
        void fs.rm(aside, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    rt.closing = false;
  }

  /** B06-M2: discard artifacts of an abandoned/failed start — close
   * what was built, remove the tmp HOME, null the refs — so the next
   * start cannot orphan the previous tmpDir/client by overwriting. */
  private async discardStartArtifacts(
    rt: ServerRuntime,
    artifacts: { client?: Client | null; transport?: Transport | null; tmpDir?: string },
  ): Promise<void> {
    if (artifacts.client) {
      await withTimeout(artifacts.client.close(), 5_000, `MCP server ${rt.def.id} abandoned close`).catch(() => undefined);
    } else if (artifacts.transport) {
      await withTimeout(artifacts.transport.close(), 5_000, `MCP server ${rt.def.id} abandoned close`).catch(() => undefined);
    }
    if (rt.client === artifacts.client) rt.client = null;
    if (rt.transport === artifacts.transport) rt.transport = null;
    const tmpDir = artifacts.tmpDir ?? rt.tmpDir;
    if (rt.tmpDir === tmpDir) rt.tmpDir = undefined;
    if (tmpDir) await withTimeout(fs.rm(tmpDir, { recursive: true, force: true }), 3_000, 'MCP tmp rm').catch(() => undefined);
  }

  /** Start (or reuse) one user's server. Single-flight: concurrent
   * callers share the one start promise. Returns false (never throws)
   * when the server cannot start; the runtime carries the reason. */
  async ensureStarted(def: McpServerDef, uid: string, pairingId: string | null): Promise<boolean> {
    const cleanUid = (uid || '').trim();
    if (!cleanUid) return false;
    // Pass4 C1 backstop: never spawn/reuse a credential child while
    // verify exclusion holds, even for a caller that entered before
    // the gate engaged.
    if (this.verifyExclusion) return false;
    await this.evictIdleRuntimes();
    if (this.verifyExclusion) return false;
    const rt = this.runtimeFor(def, cleanUid, pairingId);
    // R2-P3-S21-M1: no lastUsedMs stamp here — reusing a ready
    // runtime for a cached listing is not "use" that should defer
    // idle eviction. Stamps happen on start success and on calls.
    if (rt.status === 'ready' && rt.client) return true;
    if (rt.status === 'starting' && rt.startPromise) return rt.startPromise;
    if (rt.status === 'failed' && this.nowFn() < rt.retryAfterMs) return false;
    // R2-P3-S21-M1: reserve the cap slot synchronously, in the same
    // tick that marks this runtime 'starting' below — parallel
    // starts count each other and cannot overshoot the cap.
    const capVictims = this.reserveStartSlot(rt);
    if (capVictims === null) {
      rt.status = 'down';
      rt.capRefused = true;
      rt.lastError = `MCP server ${def.id} was not started: the live-runtime cap (${this.maxLiveRuntimes}) is full of busy servers. Try again shortly.`;
      return false;
    }
    rt.capRefused = false;
    const startTimeout = def.startTimeoutMs ?? MCP_DEFAULT_START_TIMEOUT_MS;
    const token: StartToken = { abandoned: false };
    // RAM Wave2 S02: first spawn arms the unref'd idle sweep.
    this.ensureIdleSweepTimer();
    rt.status = 'starting';
    rt.startPromise = (async (): Promise<boolean> => {
      try {
        // Close cap victims BEFORE spawning, so peak children never
        // exceed the cap even while a victim is shutting down. A
        // victim close is time-bounded — a hung close must not hang
        // this start (the victim is already out of the map).
        for (const victim of capVictims) {
          await withTimeout(this.closeRuntime(victim), 5_000, `MCP server ${victim.def.id} cap close`)
            .catch(() => undefined);
          victim.status = 'down';
        }
        const ok = await withTimeout(
          this.startInner(rt, def, cleanUid, pairingId, token),
          startTimeout + 5_000,
          `MCP server ${def.id} start`,
        );
        if (ok && rt.exitedDuringStart) {
          rt.exitedDuringStart = false;
          await this.closeRuntime(rt).catch(() => undefined);
          this.markFailed(rt, `MCP server ${def.id} exited during start.`);
          return false;
        }
        if (ok) {
          rt.status = 'ready';
          rt.lastError = null;
          rt.lastUsedMs = this.nowFn();
          if (rt.closePending) return await this.retireClosePending(rt);
          await this.enforceRuntimeCap(rt);
          // R2-P3-S21-L1: a close() arriving DURING cap enforcement
          // only sets closePending (startPromise is still non-null)
          // — re-check after that last await or the close is dropped
          // and the runtime serves pre-close config indefinitely.
          if (rt.closePending) return await this.retireClosePending(rt);
          return true;
        }
        if (rt.closePending) return await this.retireClosePending(rt);
        // B06-M2: a non-ready settle must not leave client/tmpDir
        // referenced for the next start to orphan.
        if (rt.client || rt.tmpDir) await this.closeRuntime(rt).catch(() => undefined);
        return false;
      } catch (err) {
        token.abandoned = true;
        await this.closeRuntime(rt).catch(() => undefined);
        if (isMcpConfigTransientError(err)) {
          // C06-M4: transient credential/config failure is no-fail —
          // no declaration-cache purge, no 60 s retry-after.
          rt.status = 'down';
          rt.lastError = `MCP server ${def.id} temporarily unavailable (credential store unreachable) — retry shortly.`;
          rt.retryAfterMs = 0;
        } else {
          this.markFailed(rt, `MCP server ${def.id} failed to start: ${err instanceof Error ? err.message : 'unknown error'}`);
        }
        if (rt.closePending) return await this.retireClosePending(rt);
        return false;
      } finally {
        rt.startPromise = null;
        if (rt.status === 'starting') rt.status = rt.client ? 'ready' : 'down';
      }
    })();
    return rt.startPromise;
  }

  /** R2-P2-S21-L1: a close() that arrived mid-start retires the
   * runtime the moment the start settles — removed from the map (so
   * no retry-after blocks the new config), child closed, caller told
   * the start did not count. */
  private async retireClosePending(rt: ServerRuntime): Promise<boolean> {
    rt.closePending = false;
    const key = runtimeKey(rt.uid, rt.def.id, rt.pairingId);
    if (this.runtimes.get(key) === rt) this.runtimes.delete(key);
    // RAM Wave2 S02: cache purges with the child (close() already
    // purged it; repeat here so no interleaving can leave the
    // pre-close listing cached).
    this.declarationCache.delete(key);
    await this.closeRuntime(rt).catch(() => undefined);
    rt.status = 'down';
    rt.lastError = null;
    rt.retryAfterMs = 0;
    return false;
  }

  private async startInner(
    rt: ServerRuntime,
    def: McpServerDef,
    uid: string,
    pairingId: string | null,
    token: StartToken,
  ): Promise<boolean> {
    // HTTP defs (gemini-docs only): no entry point, no child process,
    // no credentials — a separate, heavily guarded start path.
    if (def.transport === 'http') {
      return this.startHttpInner(rt, def, uid, pairingId, token);
    }
    // 1. Entry point (allow-listed, from node_modules — never npx).
    const entry = resolveServerEntry(def);
    if (!entry) {
      this.markFailed(rt, `MCP server ${def.id} is not installed (entry point ${def.packageName}/${def.entry} not found).`);
      return false;
    }
    // 2. Credentials: per-server hook wins (github OAuth, supabase);
    // otherwise the generic env specs from per-user config/env. A hook
    // resolves credentials for ONE pairing's account — a null pairing
    // must never resolve the legacy slot's token (H1/C1), so the
    // server stays down instead.
    let spawnEnv: Record<string, string> = {};
    let extraArgs: string[] = [];
    if (def.resolveCredentials) {
      if (!pairingId) {
        this.markFailed(rt, `MCP server ${def.id} needs a signed-in browser session.`);
        return false;
      }
      const resolved = await def.resolveCredentials({ uid, pairingId });
      if (token.abandoned) return false;
      if (!resolved) {
        this.markFailed(rt, `MCP server ${def.id} is not configured for this user.`);
        return false;
      }
      spawnEnv = resolved.env;
      extraArgs = resolved.args;
    } else {
      for (const spec of def.env ?? []) {
        const value = await this.resolveCredentialFn(uid, def.id, spec.credentialField);
        if (token.abandoned) return false;
        if (value) {
          spawnEnv[spec.name] = value;
        } else if (spec.required) {
          this.markFailed(rt, `MCP server ${def.id} is not configured for this user (missing ${spec.name}).`);
          return false;
        }
      }
    }
    // 3. Transport + client (stderr piped and discarded — never logged).
    // A06-M1: per-runtime tmp HOME/cwd/XDG — no shared HOME config,
    // CLI caches or relative-file state across users/pairings, and
    // no SHELL/USER/LOGNAME inheritance.
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-mcp-'));
    rt.tmpDir = tmpDir;
    const baseEnv = getDefaultEnvironment();
    delete baseEnv.SHELL; delete baseEnv.USER; delete baseEnv.LOGNAME;
    const env: Record<string, string> = { ...baseEnv, ...spawnEnv,
      HOME: tmpDir, TMPDIR: tmpDir,
      XDG_CACHE_HOME: path.join(tmpDir, '.cache'),
      XDG_CONFIG_HOME: path.join(tmpDir, '.config'),
      XDG_DATA_HOME: path.join(tmpDir, '.local', 'share'),
      XDG_STATE_HOME: path.join(tmpDir, '.local', 'state') };
    const transport = await this.buildTransport(def, env, entry, extraArgs, tmpDir);
    if (token.abandoned) {
      // Built after the timeout fired: close it here — nobody else
      // holds a reference (R2-P2-S21-M3). B06-M2: tmp HOME too.
      await this.discardStartArtifacts(rt, { transport, tmpDir });
      return false;
    }
    return this.connectTransport(rt, def, transport, token, tmpDir);
  }

  /** HTTP start (gemini-docs): connect to the def's fixed public
   * endpoint. Fail-closed guards, re-checked here rather than
   * trusted from the def literal, so a future def edit cannot
   * quietly turn this into a credentialed/write-capable remote
   * server: read-only, requiresAuth 'none', non-owner-only, no env
   * specs, plain https URL with no embedded credentials. A
   * resolveCredentials hook (the worker's per-RPC clone is the only
   * one an http def ever carries) must resolve to EMPTY env/args —
   * anything else would put a credential on the wire to a third
   * party, so the start is refused instead. */
  private async startHttpInner(
    rt: ServerRuntime,
    def: McpHttpServerDef,
    uid: string,
    pairingId: string | null,
    token: StartToken,
  ): Promise<boolean> {
    let url: URL | null = null;
    try { url = new URL(def.url); } catch { url = null; }
    if (!def.readOnly || def.requiresAuth !== 'none' || def.ownerOnly
      || (def.env?.length ?? 0) > 0
      || !url || url.protocol !== 'https:' || url.username || url.password) {
      this.markFailed(rt, `MCP server ${def.id} has an invalid http definition (http defs must be read-only, keyless and https).`);
      return false;
    }
    if (def.resolveCredentials) {
      if (!pairingId) {
        this.markFailed(rt, `MCP server ${def.id} needs a signed-in browser session.`);
        return false;
      }
      const resolved = await def.resolveCredentials({ uid, pairingId });
      if (token.abandoned) return false;
      if (!resolved) {
        this.markFailed(rt, `MCP server ${def.id} is not configured for this user.`);
        return false;
      }
      if (Object.keys(resolved.env).length > 0 || resolved.args.length > 0) {
        this.markFailed(rt, `MCP server ${def.id} refused credentials on an http transport.`);
        return false;
      }
    }
    const transport = await this.buildTransport(def, {}, '', []);
    if (token.abandoned) {
      await this.discardStartArtifacts(rt, { transport });
      return false;
    }
    return this.connectTransport(rt, def, transport, token);
  }

  /** Shared tail of both start paths: adopt the transport, wire the
   * close handler, connect the client with the start timeout, and
   * discard everything if the start was abandoned mid-flight. */
  private async connectTransport(
    rt: ServerRuntime,
    def: McpServerDef,
    transport: Transport,
    token: StartToken,
    tmpDir?: string,
  ): Promise<boolean> {
    rt.transport = transport;
    if (transport instanceof StdioClientTransport && transport.stderr) {
      transport.stderr.on('data', () => {
        // Discard: server stderr may echo env/args; never logged.
      });
    }
    transport.onclose = () => {
      if (rt.transport === transport && rt.status === 'starting') rt.exitedDuringStart = true; // C06-L5
      if (!rt.closing && rt.status === 'ready' && rt.transport === transport) {
        this.markFailed(rt, `MCP server ${def.id} exited.`);
        // B06-M2: exited child leaves client/transport/tmpDir behind;
        // clean now or the post-retry restart orphans them.
        void this.closeRuntime(rt).catch(() => undefined);
      }
    };
    const client = new Client(
      { name: 'nexus-mcp-client', version: '1.0.0' },
      { capabilities: {} },
    );
    rt.client = client;
    try {
      await client.connect(transport, { timeout: def.startTimeoutMs ?? MCP_DEFAULT_START_TIMEOUT_MS });
    } catch (err) {
      if (token.abandoned) {
        await this.discardStartArtifacts(rt, { client, transport, tmpDir });
        return false;
      }
      throw err;
    }
    if (token.abandoned) {
      // Connected after the timeout fired: close the late transport
      // instead of leaving it unreachable (R2-P2-S21-M3).
      await this.discardStartArtifacts(rt, { client, transport, tmpDir });
      return false;
    }
    return true;
  }

  private async buildTransport(
    def: McpServerDef,
    env: Record<string, string>,
    entry: string,
    extraArgs: string[],
    cwd?: string,
  ): Promise<Transport> {
    if (this.transportFactory) return this.transportFactory(def, env, entry, extraArgs);
    if (def.transport === 'http') {
      // Keyless read-only docs endpoint (gemini-docs). No auth
      // provider, no headers, nothing credential-shaped is ever
      // attached. Redirects: same-origin policy (SDK default, made
      // explicit) plus redirect:'error' on the message POSTs, so a
      // compromised/moved endpoint cannot bounce queries (which can
      // carry model-chosen text) to another origin.
      return new StreamableHTTPClientTransport(new URL(def.url), {
        redirectPolicy: 'same-origin',
        requestInit: { redirect: 'error' },
      });
    }
    return new StdioClientTransport({
      command: def.command,
      // RAM Wave2 S02: per-child heap cap as node argv (before the
      // entry point, so it can never be confused with a server arg;
      // argv carries no secret). The parent's NODE_OPTIONS is not
      // inherited through the SDK env whitelist.
      args: [`--max-old-space-size=${MCP_CHILD_MAX_OLD_SPACE_MB}`, entry, ...(def.args ?? []), ...extraArgs],
      env,
      stderr: 'pipe',
      ...(cwd ? { cwd } : {}),
      maxBufferSize: 2 * 1024 * 1024,
    });
  }

  /** List one server's tools. RAM Wave2 S02: declarations are
   * cached outside the runtime (runtimeKey-keyed), so once a server
   * has listed successfully for this uid/pairing, listing serves
   * the cache WITHOUT spawning — a relevant turn that never calls
   * an MCP tool costs zero child RAM, and the child spawns on the
   * first actual callTool. Only a cache miss spawns + lists live
   * (cold first turn unchanged). Malformed tools are skipped,
   * never fatal. Returns [] (never throws) when the server is down
   * or listing fails. Signed-out (empty uid) returns [] before any
   * cache read; owner/enabled gates stay upstream in tools.ts. */
  async listTools(def: McpServerDef, uid: string, pairingId: string | null): Promise<McpListedTool[]> {
    const cleanUid = (uid || '').trim();
    if (!cleanUid) return [];
    await this.evictIdleRuntimes();
    const key = runtimeKey(cleanUid, def.id, pairingId);
    const cached = this.cachedDeclarations(key);
    // R2-P3-S21-M1: a cached-list hit does not refresh lastUsedMs —
    // listing every turn must not keep the child alive forever.
    if (cached) return cached;
    const rt = this.runtimeFor(def, cleanUid, pairingId);
    if (rt.tools && rt.tools.length > 0) {
      // Runtime still holds a listing the cache lost (LRU) — serve
      // and re-cache it without touching the child. An empty
      // rt.tools is not a listing to serve: fall through and
      // re-list live (empty is never cached).
      this.cacheDeclarations(key, rt.tools);
      return cloneListedTools(rt.tools);
    }
    // Pass4 C1: exclusion — cached declarations above still serve,
    // but a cold listing would spawn a credential child beside
    // verify project code. Empty is never cached; next turn
    // re-lists.
    if (this.verifyExclusion) return [];
    // RAM Wave2 S02: cold listings queue on the semaphore (see
    // coldListActive) so parallel first listings beyond the cap
    // wait for an evictable slot instead of being refused and
    // never declaring. Cache hits above never queue.
    if (!(await this.acquireColdListSlot())) return [];
    try {
      return await this.listToolsLive(def, cleanUid, pairingId, key, rt);
    } finally {
      this.releaseColdListSlot();
    }
  }

  /** Cold path of listTools: spawn (bounded cap-refusal retry) +
   * list live + populate the declaration cache. Caller holds a
   * cold-list slot. */
  private async listToolsLive(
    def: McpServerDef,
    cleanUid: string,
    pairingId: string | null,
    key: string,
    rt: ServerRuntime,
  ): Promise<McpListedTool[]> {
    // A queued listing may find the cache/runtime filled by the
    // listing it waited behind (same uid+server in parallel).
    const cached = this.cachedDeclarations(key);
    if (cached) return cached;
    if (rt.tools && rt.tools.length > 0) {
      this.cacheDeclarations(key, rt.tools);
      return cloneListedTools(rt.tools);
    }
    // Bounded retry only for cap refusals (slots held by busy
    // calls, which the semaphore cannot see): ~3 s, then the
    // honest [] — the next turn retries the cold list.
    let started = await this.ensureStarted(def, cleanUid, pairingId);
    for (let attempt = 0; !started && rt.capRefused && attempt < 12; attempt += 1) {
      await new Promise((r) => { setTimeout(r, 250); });
      started = await this.ensureStarted(def, cleanUid, pairingId);
    }
    if (!started || !rt.client) return [];
    rt.inFlight += 1;
    try {
      const res = await withTimeout(
        rt.client.listTools(undefined, { timeout: def.callTimeoutMs ?? MCP_DEFAULT_CALL_TIMEOUT_MS }),
        (def.callTimeoutMs ?? MCP_DEFAULT_CALL_TIMEOUT_MS) + 5_000,
        `MCP server ${def.id} listTools`,
      );
      const tools: McpListedTool[] = [];
      for (const tool of res.tools ?? []) {
        const parsed = validateListedTool(tool);
        if (parsed) tools.push(parsed);
        else console.warn(`[mcp] Skipping malformed tool from server ${def.id}: ${typeof tool === 'object' && tool !== null && 'name' in tool ? String((tool as Record<string, unknown>).name) : '(unnamed)'}`);
      }
      rt.tools = tools;
      rt.lastUsedMs = this.nowFn();
      // RAM Wave2 S02: populate the declaration cache so later
      // turns declare without spawning, even after this child is
      // idle/cap-evicted. Only while this runtime is still the
      // mapped one — a close() during the listing already purged
      // the cache for a credential/config change, and re-caching
      // the pre-close listing would resurrect it.
      if (this.runtimes.get(key) === rt) this.cacheDeclarations(key, tools);
      return cloneListedTools(tools);
    } catch (err) {
      // Only fail the runtime if it is still the mapped one — an
      // explicit close during the listing already retired it, and
      // markFailed on the orphan would resurrect stale state (L5).
      if (this.runtimes.get(runtimeKey(rt.uid, rt.def.id, rt.pairingId)) === rt) {
        // C06-M6: don't close under sibling in-flight calls.
        if (rt.inFlight > 1) rt.retireAfterInFlight = true;
        else {
          await this.closeRuntime(rt).catch(() => undefined);
          this.markFailed(rt, `MCP server ${def.id} failed to list tools: ${err instanceof Error ? err.message : 'unknown error'}`);
        }
      }
      return [];
    } finally {
      rt.inFlight -= 1;
      await this.maybeRetireAfterInFlight(rt);
    }
  }

  /** C06-M6: retire a runtime marked down-pending once its last
   * in-flight call settles. */
  private async maybeRetireAfterInFlight(rt: ServerRuntime): Promise<void> {
    if (!rt.retireAfterInFlight || rt.inFlight > 0) return;
    rt.retireAfterInFlight = false;
    if (this.runtimes.get(runtimeKey(rt.uid, rt.def.id, rt.pairingId)) === rt) {
      await this.closeRuntime(rt).catch(() => undefined);
      this.markFailed(rt, `MCP server ${rt.def.id} transport failed during a concurrent call.`);
    }
  }

  /** Call one tool. Returns an honest { ok, text } / { ok: false,
   * error } — never throws for a per-server failure. */
  async callTool(
    def: McpServerDef,
    toolName: string,
    args: Record<string, unknown>,
    uid: string,
    pairingId: string | null,
  ): Promise<McpCallResult> {
    const cleanUid = (uid || '').trim();
    if (!cleanUid) return { ok: false, error: 'MCP tools need a signed-in user.', notExecuted: true };
    // Pass4 C1: exclusion refusal deliberately omits notExecuted —
    // the API side must not fall back to a local credential child
    // beside its own local verify path. Retry after verify.
    if (this.verifyExclusion) {
      return { ok: false, error: 'MCP is paused while a build verification runs on the worker — retry shortly.' };
    }
    await this.evictIdleRuntimes();
    const started = await this.ensureStarted(def, cleanUid, pairingId);
    const rt = this.runtimeFor(def, cleanUid, pairingId);
    if (!started || !rt.client) {
      // Pre-execution refusal (cap / not-configured / retry-after /
      // start failure): the tool never ran (S07/P12).
      return { ok: false, error: rt.lastError ?? `MCP server ${def.id} is unavailable.`, notExecuted: true };
    }
    // A06-M7: per-runtime + global in-flight call caps, honest refusal.
    if (rt.inFlight >= 4 || this.globalInFlightCalls >= 8) {
      return { ok: false, error: `MCP server ${def.id} is busy (too many concurrent calls) — try again shortly.`, notExecuted: true };
    }
    rt.lastUsedMs = this.nowFn();
    rt.inFlight += 1; this.globalInFlightCalls += 1;
    try {
      const res = await withTimeout(
        rt.client.callTool(
          { name: toolName, arguments: args },
          undefined,
          { timeout: def.callTimeoutMs ?? MCP_DEFAULT_CALL_TIMEOUT_MS },
        ),
        (def.callTimeoutMs ?? MCP_DEFAULT_CALL_TIMEOUT_MS) + 5_000,
        `MCP tool ${def.id}/${toolName}`,
      );
      rt.lastUsedMs = this.nowFn();
      if (res.isError) {
        return { ok: false, error: scrubKeyMaterial(`MCP tool ${def.id}/${toolName} reported an error: ${extractToolText(res.content) || 'unknown error'}`).slice(0, 2000) };
      }
      const out: McpCallResult = { ok: true, text: scrubKeyMaterial(extractToolText(res.content)) };
      const structured = capStructuredContent(res.structuredContent);
      if (structured) out.structuredContent = structured;
      return out;
    } catch (err) {
      // M2 (MCP audit): a transport/request failure marks the server
      // down (fail fast until retry-after) instead of leaving it
      // 'ready' so every later call pays another full timeout. A
      // tool-level isError above is NOT a server failure and does not
      // mark it down. Only when this runtime is still the mapped
      // one — an explicit close mid-call already retired it (L5).
      if (this.runtimes.get(runtimeKey(rt.uid, rt.def.id, rt.pairingId)) === rt) {
        if (rt.inFlight > 1) rt.retireAfterInFlight = true; // C06-M6
        else {
          await this.closeRuntime(rt).catch(() => undefined);
          this.markFailed(rt, `MCP server ${def.id} failed during call to ${toolName}: ${err instanceof Error ? err.message : 'unknown error'}`);
        }
      }
      return { ok: false, error: scrubKeyMaterial(`MCP tool ${def.id}/${toolName} failed: ${err instanceof Error ? err.message : 'unknown error'}`).slice(0, 500) };
    } finally {
      rt.inFlight -= 1; this.globalInFlightCalls -= 1;
      rt.lastUsedMs = this.nowFn();
      await this.maybeRetireAfterInFlight(rt);
    }
  }

  /** Close one user's server (or all servers for that user). A
   * runtime mid-start is SKIPPED (same guard as
   * evictIdleRuntimes): closing it while rt.client is still null
   * closes nothing, and startInner then finishes on a runtime
   * object that is no longer in the map — an orphaned child
   * holding the old config/token, never evicted. The skipped
   * runtime is marked closePending and retired the moment its
   * start settles (R2-P2-S21-L1) — under active use it would never
   * idle out, so relying on the sweep served stale config forever.
   * L3 (audit round 2). */
  async close(uid: string, serverId?: string): Promise<void> {
    // RAM Wave2 S02: purge the declaration cache together with the
    // child — including entries whose child already idle-evicted
    // (no runtime in the map): a config/credential change after
    // eviction must not leave the old listing declared. Key match
    // is boundary-exact (uid:: / uid::server[::pairing]).
    const prefix = serverId ? `${uid}::${serverId}` : `${uid}::`;
    for (const key of [...this.declarationCache.keys()]) {
      if (key === prefix || key.startsWith(serverId ? `${prefix}::` : prefix)) {
        this.declarationCache.delete(key);
      }
    }
    const closes: Array<Promise<void>> = [];
    for (const [key, rt] of [...this.runtimes.entries()]) {
      if (rt.uid !== uid) continue;
      if (serverId && rt.def.id !== serverId) continue;
      this.declarationCache.delete(key);
      if (rt.status === 'starting' || rt.startPromise) { rt.closePending = true; continue; }
      this.runtimes.delete(key);
      closes.push(this.closeRuntime(rt).catch(() => undefined).then(() => { rt.status = 'down'; }));
    }
    await Promise.all(closes); // C06-L1 parallel closes
  }

  /** R2-P3-S21-M2: close every runtime spawned for one pairing
   * (optionally one server), whatever uid it was spawned under.
   * The GitHub credential is pairing-scoped, so its lifecycle
   * routes (connect / disconnect / unpair / revoke) retire the warm
   * runtime by pairing — a ready runtime is otherwise reused
   * without re-resolving credentials and the old token (a PAT stays
   * valid at GitHub after disconnect) would keep serving under
   * active use. Mid-start runtimes get closePending, same as
   * close(). A null pairing closes nothing. */
  async closeByPairing(pairingId: string | null | undefined, serverId?: string): Promise<void> {
    const clean = (pairingId || '').trim();
    if (!clean) return;
    // RAM Wave2 S02: purge cached declarations for this pairing
    // together with the child — including entries whose child
    // already idle-evicted. Pairing-carrying keys are
    // uid::server::pairing (github); suffix match is exact.
    const suffix = serverId ? `::${serverId}::${clean}` : `::${clean}`;
    for (const key of [...this.declarationCache.keys()]) {
      // Only pairing-carrying keys match — a 2-segment uid::server
      // key must never purge by pairing. Shapes (P12 §2): local
      // uid::server::pairing (3 segments, suffix match) and worker
      // uid::pairing::credHash::server (4) / worker github
      // uid::pairing::credHash::github::pairing (5), where the
      // pairing is segment 1 and the server segment 3. Without the
      // worker shapes a purge RPC killed the children but left the
      // cached declarations serving.
      const segments = key.split('::');
      const localShape = segments.length === 3 && key.endsWith(suffix);
      const workerShape = segments.length >= 4 && segments[1] === clean
        && (!serverId || segments[3] === serverId);
      if (localShape || workerShape) {
        this.declarationCache.delete(key);
      }
    }
    const closes: Array<Promise<void>> = [];
    for (const [key, rt] of [...this.runtimes.entries()]) {
      if (rt.pairingId !== clean) continue;
      if (serverId && rt.def.id !== serverId) continue;
      this.declarationCache.delete(key);
      if (rt.status === 'starting' || rt.startPromise) { rt.closePending = true; continue; }
      this.runtimes.delete(key);
      closes.push(this.closeRuntime(rt).catch(() => undefined).then(() => { rt.status = 'down'; }));
    }
    await Promise.all(closes); // C06-L1 parallel closes
  }

  /** Close every runtime spawned under one uid (optionally one
   * server) + purge its cached declarations (P12 §3 purge RPC,
   * config-save path: the save is uid-scoped, so every pairing of
   * that uid must retire, not just the saving browser's). On the
   * worker, rt.uid is the full runtimeKey uid::pairing::credHash,
   * so match uid exactly or as a ::-boundary prefix; declaration
   * keys are uid::pairing::credHash::server (github +::pairing).
   * Locally rt.uid is the bare uid and keys are uid::server[::pairing],
   * which the same prefix rules cover. Mid-start runtimes get
   * closePending, same as close(). */
  async closeByUidPrefix(uid: string, serverId?: string): Promise<void> {
    const clean = (uid || '').trim();
    if (!clean) return;
    for (const key of [...this.declarationCache.keys()]) {
      if (!key.startsWith(`${clean}::`)) continue;
      if (serverId) {
        const segments = key.split('::');
        // Local uid::server[::pairing]: server is segment 1.
        // Worker uid::pairing::hash::server[::pairing]: segment 3.
        const serverSegment = segments.length >= 4 ? segments[3] : segments[1];
        if (serverSegment !== serverId) continue;
      }
      this.declarationCache.delete(key);
    }
    const closes: Array<Promise<void>> = [];
    for (const [key, rt] of [...this.runtimes.entries()]) {
      if (rt.uid !== clean && !rt.uid.startsWith(`${clean}::`)) continue;
      if (serverId && rt.def.id !== serverId) continue;
      this.declarationCache.delete(key);
      if (rt.status === 'starting' || rt.startPromise) { rt.closePending = true; continue; }
      this.runtimes.delete(key);
      closes.push(this.closeRuntime(rt).catch(() => undefined).then(() => { rt.status = 'down'; }));
    }
    await Promise.all(closes); // C06-L1 parallel closes
  }

  /** Close every runtime + purge every cached declaration + stop
   * the idle sweep. Wired into graceful shutdown (server.ts) so no
   * credential-holding child outlives the parent. Mid-start
   * runtimes retire via closePending when their start settles. */
  async closeAll(): Promise<void> {
    this.stopIdleSweepTimer();
    // C06-L4: unregister from the child-RAM budget (listener leak
    // across manager recreation).
    this.budgetUnregister?.();
    this.budgetUnregister = null;
    this.budgetAttached = false;
    const closes: Array<Promise<void>> = [];
    this.declarationCache.clear();
    for (const [key, rt] of [...this.runtimes.entries()]) {
      this.declarationCache.delete(key);
      if (rt.status === 'starting' || rt.startPromise) { rt.closePending = true; continue; }
      this.runtimes.delete(key);
      closes.push(this.closeRuntime(rt).catch(() => undefined).then(() => { rt.status = 'down'; }));
    }
    await Promise.all(closes); // C06-L1 parallel closes
  }
}

/** R2-P3-S21-L6: serialized-size + depth bound for one schema.
 * Iterative walk (a deeply nested schema must not blow the stack
 * while being measured); unserializable/circular reads as oversized. */
function schemaWithinBounds(schema: Record<string, unknown>): boolean {
  let json: string;
  try { json = JSON.stringify(schema); } catch { return false; }
  if (json.length > MCP_MAX_TOOL_SCHEMA_CHARS) return false;
  const stack: Array<{ value: unknown; depth: number }> = [{ value: schema, depth: 0 }];
  while (stack.length > 0) {
    const { value, depth } = stack.pop() as { value: unknown; depth: number };
    if (depth > MCP_MAX_TOOL_SCHEMA_DEPTH) return false;
    if (value && typeof value === 'object') {
      for (const child of Object.values(value as Record<string, unknown>)) {
        stack.push({ value: child, depth: depth + 1 });
      }
    }
  }
  return true;
}

/** Validate one listed tool: name must be a non-empty string and
 * inputSchema must be a JSON-schema object (type 'object'); a missing
 * inputSchema defaults to an empty object schema. Returns null for a
 * malformed tool (skip it, never crash). R2-P3-S21-L6 size bounds:
 * name capped, description truncated, oversized/deep inputSchema
 * skips the tool, oversized outputSchema is dropped (the tool stays
 * callable; its response schema is advisory). */
export function validateListedTool(tool: unknown): McpListedTool | null {
  if (!tool || typeof tool !== 'object') return null;
  const t = tool as Record<string, unknown>;
  if (typeof t.name !== 'string' || !t.name || t.name.length > MCP_MAX_TOOL_NAME_CHARS) return null;
  const rawSchema = t.inputSchema;
  let inputSchema: Record<string, unknown>;
  if (rawSchema === undefined) {
    inputSchema = { type: 'object', properties: {} };
  } else if (!rawSchema || typeof rawSchema !== 'object' || Array.isArray(rawSchema)) {
    return null;
  } else {
    inputSchema = rawSchema as Record<string, unknown>;
    if (inputSchema.type !== undefined && inputSchema.type !== 'object') return null;
    if (inputSchema.properties !== undefined && (typeof inputSchema.properties !== 'object' || Array.isArray(inputSchema.properties))) return null;
    if (!schemaWithinBounds(inputSchema)) return null;
  }
  const description = typeof t.description === 'string'
    ? (t.description.length > MCP_MAX_TOOL_DESCRIPTION_CHARS
      ? `${t.description.slice(0, MCP_MAX_TOOL_DESCRIPTION_CHARS - 1)}…`
      : t.description)
    : undefined;
  const out: McpListedTool = {
    name: t.name,
    ...(description !== undefined ? { description } : {}),
    inputSchema,
  };
  if (t.outputSchema && typeof t.outputSchema === 'object' && !Array.isArray(t.outputSchema)
    && schemaWithinBounds(t.outputSchema as Record<string, unknown>)) {
    out.outputSchema = t.outputSchema as Record<string, unknown>;
  }
  return out;
}

/** Join an MCP tool result's content blocks to text. Text/resource
 * blocks carry text; image/audio/resource-link blocks become a short
 * placeholder (the model cannot use the bytes). Truncated. */
export function extractToolText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as Record<string, unknown>;
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
    else if (b.type === 'resource' && b.resource && typeof b.resource === 'object') {
      const r = b.resource as Record<string, unknown>;
      if (typeof r.text === 'string') parts.push(r.text);
      else parts.push('[MCP result: resource]');
    } else if (typeof b.type === 'string') {
      parts.push(`[MCP result: ${b.type}]`);
    }
  }
  const joined = parts.join('\n');
  return joined.length > MCP_MAX_TOOL_TEXT_CHARS
    ? joined.slice(0, MCP_MAX_TOOL_TEXT_CHARS) + '\n…[truncated]'
    : joined;
}

// --- Module singleton (lazy: constructing it spawns nothing) --------

let defaultManager: McpClientManager | null = null;

/** The process-wide manager (allow-listed registry defs). */
export function getMcpManager(): McpClientManager {
  if (!defaultManager) {
    defaultManager = new McpClientManager();
    // B14-H1: API-side joint budget — heavy-child admission evicts
    // idle local MCP children and caps spawns at 1 beside the heavy
    // child (worker-asleep local fallback included).
    defaultManager.attachToChildRamBudget();
  }
  return defaultManager;
}

/** Test-only manager override. Production never calls it. */
export function setMcpManagerForTests(manager: McpClientManager | null): void {
  defaultManager = manager;
}
