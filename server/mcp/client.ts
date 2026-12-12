// MCP client core — per-server lifecycle, lazy start, failure isolation.
//
// One McpClientManager owns every (user, server) pair. NOTHING happens
// at boot or at import: no spawn, no network, no config read. A server
// starts on first use (first listTools / callTool for that user) and
// only then.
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
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { resolveServerEntry } from './resolveEntry.ts';
import { resolveMcpCredential } from './config.ts';
import { listServerDefs } from './registry.ts';
import {
  MCP_DEFAULT_CALL_TIMEOUT_MS,
  MCP_DEFAULT_START_TIMEOUT_MS,
  MCP_FAILED_RETRY_AFTER_MS,
  MCP_IDLE_TTL_MS,
  MCP_MAX_LIVE_RUNTIMES,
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
  if (json.length <= MCP_MAX_TOOL_TEXT_CHARS) return value as Record<string, unknown>;
  return { truncated: true, preview: json.slice(0, MCP_MAX_TOOL_TEXT_CHARS) };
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

export class McpClientManager {
  private readonly defs: Map<string, McpServerDef>;
  private readonly runtimes = new Map<string, ServerRuntime>();
  private readonly transportFactory?: McpTransportFactory;
  private readonly resolveCredentialFn: (
    uid: string,
    serverId: McpServerId,
    credentialField: string,
  ) => Promise<string | null>;
  private readonly nowFn: () => number;
  private readonly maxLiveRuntimes: number;

  constructor(opts: McpClientManagerOptions = {}) {
    const defs = opts.defs ?? listServerDefs();
    this.defs = new Map(defs.map((d) => [d.id, d]));
    this.transportFactory = opts.transportFactory;
    this.resolveCredentialFn =
      opts.resolveCredential ?? ((uid, serverId, field) => resolveMcpCredential(uid, serverId, field));
    this.nowFn = opts.now ?? Date.now;
    this.maxLiveRuntimes = opts.maxLiveRuntimes ?? MCP_MAX_LIVE_RUNTIMES;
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
      return {
        serverId: def.id,
        name: def.name,
        status: rt?.status ?? 'down',
        lastError: rt?.lastError ?? null,
        toolCount: rt?.tools?.length ?? 0,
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
      };
      this.runtimes.set(key, rt);
    }
    return rt;
  }

  /** Idle eviction (low b): close + drop every runtime idle longer
   * than MCP_IDLE_TTL_MS. Lazy sweep — called at the top of the
   * public entry points, never on a timer, so no process holds a
   * keep-alive. A runtime mid-start is never evicted. L7 (audit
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
    for (const rt of toClose) {
      await this.closeRuntime(rt).catch(() => undefined);
      rt.status = 'down';
    }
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
      const live = [...this.runtimes.entries()].filter(([, r]) => r.client || r.startPromise);
      if (live.length <= this.maxLiveRuntimes) return;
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
      .filter(([, r]) => r !== rt && (r.client || r.startPromise));
    if (live.length < this.maxLiveRuntimes) return [];
    const victims: ServerRuntime[] = [];
    const candidates = live
      .filter(([, r]) => !r.startPromise && r.status !== 'starting' && r.inFlight === 0)
      .sort((a, b) => a[1].lastUsedMs - b[1].lastUsedMs);
    let count = live.length;
    for (const [key, victim] of candidates) {
      if (count < this.maxLiveRuntimes) break;
      this.runtimes.delete(key);
      victims.push(victim);
      count -= 1;
    }
    if (count >= this.maxLiveRuntimes) {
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
    rt.lastError = message;
    rt.retryAfterMs = this.nowFn() + MCP_FAILED_RETRY_AFTER_MS;
    rt.tools = null;
  }

  private async closeRuntime(rt: ServerRuntime): Promise<void> {
    rt.closing = true;
    const client = rt.client;
    rt.client = null;
    rt.transport = null;
    rt.tools = null;
    if (client) {
      try {
        await client.close();
      } catch {
        // Already dead — nothing to do.
      }
    }
    rt.closing = false;
  }

  /** Start (or reuse) one user's server. Single-flight: concurrent
   * callers share the one start promise. Returns false (never throws)
   * when the server cannot start; the runtime carries the reason. */
  async ensureStarted(def: McpServerDef, uid: string, pairingId: string | null): Promise<boolean> {
    const cleanUid = (uid || '').trim();
    if (!cleanUid) return false;
    await this.evictIdleRuntimes();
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
      rt.lastError = `MCP server ${def.id} was not started: the live-runtime cap (${this.maxLiveRuntimes}) is full of busy servers. Try again shortly.`;
      return false;
    }
    const startTimeout = def.startTimeoutMs ?? MCP_DEFAULT_START_TIMEOUT_MS;
    const token: StartToken = { abandoned: false };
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
        return false;
      } catch (err) {
        // R2-P2-S21-M3: abandon the in-flight startInner — it checks
        // the token after each await and closes what it built, so a
        // late-finishing start cannot orphan a child.
        token.abandoned = true;
        await this.closeRuntime(rt).catch(() => undefined);
        this.markFailed(rt, `MCP server ${def.id} failed to start: ${err instanceof Error ? err.message : 'unknown error'}`);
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
    const env: Record<string, string> = { ...getDefaultEnvironment(), ...spawnEnv };
    const transport = await this.buildTransport(def, env, entry, extraArgs);
    if (token.abandoned) {
      // Built after the timeout fired: close it here — nobody else
      // holds a reference (R2-P2-S21-M3).
      try { await transport.close(); } catch { /* already dead */ }
      return false;
    }
    rt.transport = transport;
    if (transport instanceof StdioClientTransport && transport.stderr) {
      transport.stderr.on('data', () => {
        // Discard: server stderr may echo env/args; never logged.
      });
    }
    transport.onclose = () => {
      if (!rt.closing && rt.status === 'ready' && rt.transport === transport) {
        this.markFailed(rt, `MCP server ${def.id} exited.`);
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
        try { await client.close(); } catch { /* already dead */ }
        if (rt.client === client) { rt.client = null; rt.transport = null; }
        return false;
      }
      throw err;
    }
    if (token.abandoned) {
      // Connected after the timeout fired: close the late child
      // instead of leaving it unreachable (R2-P2-S21-M3).
      try { await client.close(); } catch { /* already dead */ }
      if (rt.client === client) { rt.client = null; rt.transport = null; }
      return false;
    }
    return true;
  }

  private async buildTransport(
    def: McpServerDef,
    env: Record<string, string>,
    entry: string,
    extraArgs: string[],
  ): Promise<Transport> {
    if (this.transportFactory) return this.transportFactory(def, env, entry, extraArgs);
    // stdio only (low d): no http def exists, and the HTTP path was
    // dead code — removed rather than left to rot. A def whose
    // transport is not 'stdio' cannot reach here (types.ts allows
    // only 'stdio'); the guard below is defence-in-depth.
    if (def.transport !== 'stdio') {
      throw new Error(`MCP server ${def.id} has unsupported transport ${def.transport}.`);
    }
    return new StdioClientTransport({
      command: def.command,
      args: [entry, ...(def.args ?? []), ...extraArgs],
      env,
      stderr: 'pipe',
    });
  }

  /** List one server's tools (cached per process lifetime, cleared on
   * failure). Malformed tools are skipped, never fatal. Returns []
   * (never throws) when the server is down or listing fails. */
  async listTools(def: McpServerDef, uid: string, pairingId: string | null): Promise<McpListedTool[]> {
    const cleanUid = (uid || '').trim();
    if (!cleanUid) return [];
    await this.evictIdleRuntimes();
    const rt = this.runtimeFor(def, cleanUid, pairingId);
    // R2-P3-S21-M1: a cached-list hit does not refresh lastUsedMs —
    // listing every turn must not keep the child alive forever.
    if (rt.tools) return rt.tools;
    const started = await this.ensureStarted(def, cleanUid, pairingId);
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
      return tools;
    } catch (err) {
      // Only fail the runtime if it is still the mapped one — an
      // explicit close during the listing already retired it, and
      // markFailed on the orphan would resurrect stale state (L5).
      if (this.runtimes.get(runtimeKey(rt.uid, rt.def.id, rt.pairingId)) === rt) {
        await this.closeRuntime(rt).catch(() => undefined);
        this.markFailed(rt, `MCP server ${def.id} failed to list tools: ${err instanceof Error ? err.message : 'unknown error'}`);
      }
      return [];
    } finally {
      rt.inFlight -= 1;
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
    await this.evictIdleRuntimes();
    const started = await this.ensureStarted(def, cleanUid, pairingId);
    const rt = this.runtimeFor(def, cleanUid, pairingId);
    if (!started || !rt.client) {
      // Pre-execution refusal (cap / not-configured / retry-after /
      // start failure): the tool never ran (S07/P12).
      return { ok: false, error: rt.lastError ?? `MCP server ${def.id} is unavailable.`, notExecuted: true };
    }
    rt.lastUsedMs = this.nowFn();
    rt.inFlight += 1;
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
        return { ok: false, error: `MCP tool ${def.id}/${toolName} reported an error: ${extractToolText(res.content) || 'unknown error'}` };
      }
      const out: McpCallResult = { ok: true, text: extractToolText(res.content) };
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
        await this.closeRuntime(rt).catch(() => undefined);
        this.markFailed(rt, `MCP server ${def.id} failed during call to ${toolName}: ${err instanceof Error ? err.message : 'unknown error'}`);
      }
      return { ok: false, error: `MCP tool ${def.id}/${toolName} failed: ${err instanceof Error ? err.message : 'unknown error'}` };
    } finally {
      rt.inFlight -= 1;
      rt.lastUsedMs = this.nowFn();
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
    for (const [key, rt] of [...this.runtimes.entries()]) {
      if (rt.uid !== uid) continue;
      if (serverId && rt.def.id !== serverId) continue;
      if (rt.status === 'starting' || rt.startPromise) { rt.closePending = true; continue; }
      this.runtimes.delete(key);
      await this.closeRuntime(rt).catch(() => undefined);
      rt.status = 'down';
    }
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
    for (const [key, rt] of [...this.runtimes.entries()]) {
      if (rt.pairingId !== clean) continue;
      if (serverId && rt.def.id !== serverId) continue;
      if (rt.status === 'starting' || rt.startPromise) { rt.closePending = true; continue; }
      this.runtimes.delete(key);
      await this.closeRuntime(rt).catch(() => undefined);
      rt.status = 'down';
    }
  }

  async closeAll(): Promise<void> {
    for (const [key, rt] of [...this.runtimes.entries()]) {
      if (rt.status === 'starting' || rt.startPromise) { rt.closePending = true; continue; }
      this.runtimes.delete(key);
      await this.closeRuntime(rt).catch(() => undefined);
      rt.status = 'down';
    }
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
  if (!defaultManager) defaultManager = new McpClientManager();
  return defaultManager;
}

/** Test-only manager override. Production never calls it. */
export function setMcpManagerForTests(manager: McpClientManager | null): void {
  defaultManager = manager;
}
