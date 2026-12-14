/**
 * server/agent/boltActions.ts — bolt.diy's action model, adopted as a
 * PATTERN (stackblitz-labs/bolt.diy, ~20k stars, MIT). No bolt.diy code
 * is imported and no WebContainer runs here: the action types, the
 * <boltArtifact>/<boltAction> streaming parser, and the sequential
 * runner are re-implemented against this site's own file tools, Live
 * Preview, and deploy — the three things bolt.diy's executor does for
 * its apps, mapped onto what this server already has.
 *
 * WHAT WAS ADOPTED (bolt.diy main, app/types/actions.ts,
 * app/lib/runtime/message-parser.ts, app/lib/runtime/action-runner.ts,
 * read 2026-12-01):
 *  - ACTION TYPES: file | shell | supabase (+ start | build in the
 *    BoltAction union). The model emits them inside
 *    <boltArtifact title="..."><boltAction type="file"
 *    filePath="...">content</boltAction>…</boltArtifact>.
 *  - STREAMING PARSER: the parser scans for action tags as text
 *    arrives (bolt's MessageParser); file actions are complete once
 *    their close tag arrives, shell actions only then.
 *  - SEQUENTIAL RUNNER: actions run one at a time in order through a
 *    chained promise (bolt's #currentExecutionPromise); each action
 *    carries status pending | running | complete | aborted | failed,
 *    an abort() via AbortController, and an executed flag. A failed
 *    shell/build action raises an alert (type/title/description/
 *    content/source) instead of failing silently.
 *
 * MAPPING ONTO THIS SITE (normalizeBoltAction):
 *  - file    -> write_to_file on projects/<session>/… (this server's
 *               file tool; same traversal guard + size cap as the
 *               GitHub-import path: 200 KB/file, no .git, no
 *               node_modules, no escape from the project dir).
 *  - start   -> Live Preview: no dev server is spawned (the site
 *               serves static projects); the action resolves the
 *               preview URL /projects/<session>/index.html and fails
 *               clearly when nothing is built yet.
 *  - build   -> build check: entry point + file inventory of the
 *               project dir. No host shell build is run for it.
 *  - shell   -> UNSUPPORTED, recorded as failed with the reason.
 *               Deliberate: bolt.diy runs shell inside a WebContainer
 *               sandbox; this server has no sandbox, so executing
 *               model-chosen shell on the Render host would be remote
 *               code execution. The command is preserved in the action
 *               record so the UI can show what was refused.
 *  - supabase -> UNSUPPORTED, recorded as failed with the reason.
 *               This site's backend is Firebase (see firebaseConnect),
 *               not Supabase; a migration/query has no target here.
 *
 * WHAT WAS DELIBERATELY NOT DONE:
 *  - No WebContainers: they need COOP/COEP headers + desktop Chrome
 *    and the WebContainer API carries separate commercial licensing
 *    for for-profit production — wrong for Render Free.
 *  - No host shell execution, for the reason above.
 *  - No Supabase client, migration runner, or query path.
 *
 * Wiring: the `bolt_actions` Nexus tool (server/agent/nexusTools.ts)
 * parses model-supplied artifact text with parseBoltActions and runs
 * it through BoltActionRunner. The parser is also exported for reuse
 * by any loop that wants to consume bolt-style model output.
 */

import fs from 'fs/promises';
import path from 'path';
import { canonicalizePath, canonicalInside } from './pathSafety.ts';
import { resolveProjectDir } from './deployService.ts';
import { projectDirStem } from './sessionOwnership.ts';
import { isArchiveExcludedBasename, isSecretDirName } from './secretDenyList.ts';
import { atomicWriteFile } from './atomicFile.ts';

// ---------------------------------------------------------------------------
// Types — mirrors bolt.diy's app/types/actions.ts
// ---------------------------------------------------------------------------

export type BoltActionType = 'file' | 'shell' | 'supabase' | 'start' | 'build';

export interface FileAction {
  type: 'file';
  filePath: string;
  content: string;
}

export interface ShellAction {
  type: 'shell';
  content: string;
}

export interface StartAction {
  type: 'start';
  content: string;
}

export interface BuildAction {
  type: 'build';
  content: string;
}

export interface SupabaseAction {
  type: 'supabase';
  operation: 'migration' | 'query';
  filePath?: string;
  content: string;
}

export type BoltAction = FileAction | ShellAction | StartAction | BuildAction | SupabaseAction;

export type BoltActionStatus = 'pending' | 'running' | 'complete' | 'aborted' | 'failed';

export interface BoltActionState {
  id: string;
  action: BoltAction;
  status: BoltActionStatus;
  executed: boolean;
  error?: string;
  result?: unknown;
}

export interface BoltActionAlert {
  type: string;
  title: string;
  description: string;
  content: string;
  source?: 'terminal' | 'preview';
}

export const BOLT_ACTION_TYPES: ReadonlySet<string> = new Set(['file', 'shell', 'supabase', 'start', 'build']);

/** Max bytes written by one file action (same 200 KB cap as GitHub import). */
export const BOLT_MAX_FILE_BYTES = 200 * 1024;

// ---------------------------------------------------------------------------
// Parsing — mirrors bolt.diy's MessageParser (<boltArtifact> blocks)
// ---------------------------------------------------------------------------

export interface ParsedBoltArtifact {
  title: string;
  actions: BoltAction[];
  /** R2-P2-S20-L4: actions present in the text but not parseable /
   * not a known type / invalid operation. They used to vanish
   * silently — 1-of-5 dropped was reported as complete success. */
  droppedActions: number;
}

const ARTIFACT_OPEN_RE = /<boltArtifact\b[^>]*>/;
const ARTIFACT_TITLE_RE = /\btitle\s*=\s*(?:"([^"]*)"|'([^']*)')/;
// R2-P2-S20-L4: attributes are parsed order-insensitively, single or
// double quotes, extra attributes tolerated — the old regex required
// type,filePath,operation in that exact order with double quotes, so
// `<boltAction filePath="a.ts" type="file">` vanished silently.
// R2-P3-S20-L5: attributes are required — a bare prose mention
// (`Use <boltAction> tags:`) otherwise matches as an action whose
// "content" swallows the real artifact/action that follows it.
const ACTION_RE = /<boltAction\s+([^>]*)>([\s\S]*?)<\/boltAction>/g;
const ATTR_RE = /([A-Za-z][A-Za-z0-9_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  ATTR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ATTR_RE.exec(raw)) !== null) {
    attrs[m[1]] = m[2] ?? m[3] ?? '';
  }
  return attrs;
}

/** Parse complete artifact text into its title + actions. Unparseable /
 * unknown actions are counted in droppedActions, never silent. */
export function parseBoltActions(text: string): ParsedBoltArtifact[] {
  const artifacts: ParsedBoltArtifact[] = [];
  if (typeof text !== 'string' || !text) return artifacts;
  const blocks = text.split('</boltArtifact>');
  for (const block of blocks) {
    const open = block.match(ARTIFACT_OPEN_RE);
    if (!open) continue;
    const titleMatch = open[0].match(ARTIFACT_TITLE_RE);
    const actions: BoltAction[] = [];
    let droppedActions = 0;
    ACTION_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    // R2-P3-S20-L5: count dropped actions from parse STRUCTURE, not
    // raw substring counts — `<boltAction` inside a matched action's
    // file CONTENT (e.g. documentation about Bolt) used to inflate
    // droppedActions and report a partial application that never
    // happened. Only open tags OUTSIDE matched action spans (an
    // unclosed action) count.
    let scannedTo = 0;
    while ((m = ACTION_RE.exec(block)) !== null) {
      const between = block.slice(scannedTo, m.index);
      droppedActions += (between.match(/<boltAction\b/g) || []).length;
      scannedTo = ACTION_RE.lastIndex;
      const action = actionFromMatch(m);
      if (action) actions.push(action);
      else droppedActions += 1;
    }
    droppedActions += (block.slice(scannedTo).match(/<boltAction\b/g) || []).length;
    artifacts.push({ title: titleMatch?.[1] ?? titleMatch?.[2] ?? '', actions, droppedActions });
  }
  return artifacts;
}

/** R2-P3-S20-L5: a plausible action open tag — `<boltAction` with
 * attributes (`type=…` etc.), closed or still arriving. Bare prose
 * mentions (`Use <boltAction> tags:`) do not count as dropped
 * actions. */
const PLAUSIBLE_ACTION_OPEN_RE = /<boltAction\s+[^>]*?(?:>|$)/g;
function countPlausibleActionOpens(text: string): number {
  PLAUSIBLE_ACTION_OPEN_RE.lastIndex = 0;
  return (text.match(PLAUSIBLE_ACTION_OPEN_RE) || []).length;
}

function actionFromMatch(m: RegExpExecArray): BoltAction | null {
  const attrs = parseAttrs(m[1] || '');
  const type = attrs.type || '';
  const filePath = attrs.filePath || '';
  const operation = attrs.operation || '';
  const content = m[2] || '';
  if (!BOLT_ACTION_TYPES.has(type)) return null;
  if (type === 'file') return { type: 'file', filePath, content };
  if (type === 'shell') return { type: 'shell', content };
  if (type === 'start') return { type: 'start', content };
  if (type === 'build') return { type: 'build', content };
  if (type === 'supabase') {
    if (operation !== 'migration' && operation !== 'query') return null;
    return { type: 'supabase', operation, filePath: filePath || undefined, content };
  }
  return null;
}

/**
 * Streaming parser (bolt's MessageParser shape): feed chunks with
 * parseChunk(); each time a </boltAction> close tag arrives the completed
 * action is delivered to onAction. A tag split across chunks is held in
 * the buffer until its close tag arrives — actions are never emitted
 * half-parsed.
 */
export class BoltActionParser {
  private buffer = '';
  private onAction: (action: BoltAction, artifactTitle: string) => void;
  /** Called when a >1 MB action is dropped instead of emitted (L7) —
   * the parser otherwise has no error channel to report the loss on. */
  private onOversize?: (detail: { droppedChars: number; reason?: string }) => void;
  /** How many >1 MB actions were dropped instead of emitted (L7). */
  private droppedOversizedActions = 0;
  /** R2-P2-S20-L4: actions dropped for any reason (unknown type,
   * invalid operation, incomplete at finish, oversize). */
  private droppedActions = 0;
  private artifactTitle = '';

  constructor(
    onAction: (action: BoltAction, artifactTitle: string) => void,
    onOversize?: (detail: { droppedChars: number; reason?: string }) => void,
  ) {
    this.onAction = onAction;
    this.onOversize = onOversize;
  }

  /** Actions over the 1 MB buffer cap dropped instead of emitted. */
  get droppedOversizedActionCount(): number {
    return this.droppedOversizedActions;
  }

  /** All actions dropped instead of emitted, any reason (R2-P2-S20-L4). */
  get droppedActionCount(): number {
    return this.droppedActions;
  }

  private reportDropped(droppedChars: number, reason: string): void {
    this.droppedActions += 1;
    this.onOversize?.({ droppedChars, reason });
  }

  parseChunk(chunk: string): void {
    this.buffer += typeof chunk === 'string' ? chunk : '';
    // R2-P2-S20-L4: process artifact opens/closes and actions in
    // stream order, resetting the title per artifact — the old code
    // set artifactTitle once and never reset it, so a second
    // artifact's actions were delivered under the first one's title.
    // Unknown/invalid actions are reported as dropped, not silent.
    for (;;) {
      const openMatch = ARTIFACT_OPEN_RE.exec(this.buffer);
      const closeIdx = this.buffer.indexOf('</boltArtifact>');
      ACTION_RE.lastIndex = 0;
      const actionMatch = ACTION_RE.exec(this.buffer);
      type Event = { index: number; end: number; kind: 'open' | 'close' | 'action'; match?: RegExpExecArray };
      const events: Event[] = [];
      if (openMatch) events.push({ index: openMatch.index, end: openMatch.index + openMatch[0].length, kind: 'open', match: openMatch });
      if (closeIdx >= 0) events.push({ index: closeIdx, end: closeIdx + '</boltArtifact>'.length, kind: 'close' });
      if (actionMatch) events.push({ index: actionMatch.index, end: ACTION_RE.lastIndex, kind: 'action', match: actionMatch });
      if (!events.length) break;
      events.sort((a, b) => a.index - b.index);
      const ev = events[0];
      // R2-P3-S20-L5: no incomplete-tag guard here. A genuinely
      // split tag (`<boltArtifact title="T"` at a chunk boundary)
      // has NO complete event after it in the buffer yet — the loop
      // breaks on empty events and the partial tag stays buffered.
      // Once a complete event exists after an "incomplete" tag, that
      // tag can never become a valid enclosing tag (its closing `>`
      // would have to arrive after the event in stream order): it is
      // prose mentioning `<boltAction>`, and the old guard wedged
      // the stream on it forever, dropping every real action.
      if (ev.kind === 'open' && ev.match) {
        const titleMatch = ev.match[0].match(ARTIFACT_TITLE_RE);
        this.artifactTitle = titleMatch?.[1] ?? titleMatch?.[2] ?? '';
      } else if (ev.kind === 'close') {
        this.artifactTitle = '';
      } else if (ev.kind === 'action' && ev.match) {
        const action = actionFromMatch(ev.match);
        if (action) this.onAction(action, this.artifactTitle);
        else this.reportDropped(ev.match[0].length, 'unknown or invalid bolt action');
      }
      this.buffer = this.buffer.slice(ev.end);
    }
    // Bound the buffer: a single action body larger than 1 MB is not a
    // bolt action, it is a paste. L7 (audit slice 20): the old
    // `slice(-1MB)` dropped the HEAD, which could remove the action's
    // `<boltAction …>` open tag — the closing tag then never matched
    // and the action was silently lost. Keep the tail from the last
    // open tag instead (an in-flight action survives); only a single
    // action over the cap is dropped, and that loss is now reported
    // via onOversize / droppedOversizedActionCount instead of silent.
    if (this.buffer.length > 1024 * 1024) {
      const lastOpen = this.buffer.lastIndexOf('<boltAction');
      if (lastOpen > 0 && this.buffer.length - lastOpen <= 1024 * 1024) {
        // R2-P3-S20-L5: the discarded head may hold an incomplete
        // action of its own — report it instead of dropping it
        // silently while keeping the tail.
        const head = this.buffer.slice(0, lastOpen);
        const headDropped = countPlausibleActionOpens(head);
        for (let i = 0; i < headDropped; i++) {
          this.droppedOversizedActions += 1;
          this.reportDropped(head.length, 'oversized bolt action');
        }
        this.buffer = this.buffer.slice(lastOpen);
      } else {
        const droppedChars = this.buffer.length;
        const droppedCount = countPlausibleActionOpens(this.buffer);
        this.buffer = '';
        for (let i = 0; i < droppedCount; i++) {
          this.droppedOversizedActions += 1;
          this.reportDropped(droppedChars, 'oversized bolt action');
        }
      }
    }
  }

  /** Flush any trailing complete action (call at end of stream).
   * R2-P2-S20-L4: a trailing incomplete action is reported as
   * dropped instead of discarded silently. */
  finish(): void {
    this.parseChunk('');
    // R2-P3-S20-L5: only a plausible (attribute-bearing) incomplete
    // action counts — trailing prose mentioning `<boltAction>` is
    // not a dropped action.
    const incomplete = countPlausibleActionOpens(this.buffer);
    for (let i = 0; i < incomplete; i++) {
      this.reportDropped(this.buffer.length, 'incomplete bolt action at end of stream');
    }
    this.buffer = '';
    this.artifactTitle = '';
  }
}

// ---------------------------------------------------------------------------
// Normalization — bolt.diy action types onto this site's tool model
// ---------------------------------------------------------------------------

export type SiteActionKind = 'write_file' | 'preview' | 'build_check' | 'unsupported_shell' | 'unsupported_supabase';

export interface NormalizedBoltAction {
  kind: SiteActionKind;
  action: BoltAction;
  /** The site tool this maps to (null when there is none). */
  tool: string | null;
  /** Human-readable reason when kind is unsupported. */
  reason?: string;
}

const REASON_SHELL =
  'Shell actions are not executed on this server: bolt.diy runs them inside a WebContainer sandbox, and this Render host has no sandbox — running model-chosen shell here would be remote code execution. Use write_to_file for file changes, or describe the command for the agent to do another way.';
const REASON_SUPABASE =
  'Supabase actions have no target here: this site uses Firebase as its backend (see firebaseConnect), not Supabase. A migration/query cannot run; use the Firebase tools instead.';

/** Map one bolt action onto the site's tool/action model. Never throws. */
export function normalizeBoltAction(action: BoltAction): NormalizedBoltAction {
  switch (action.type) {
    case 'file':
      return { kind: 'write_file', action, tool: 'write_to_file' };
    case 'start':
      return { kind: 'preview', action, tool: 'preview' };
    case 'build':
      return { kind: 'build_check', action, tool: 'build_check' };
    case 'shell':
      return { kind: 'unsupported_shell', action, tool: null, reason: REASON_SHELL };
    case 'supabase':
      return { kind: 'unsupported_supabase', action, tool: null, reason: REASON_SUPABASE };
    default:
      return { kind: 'unsupported_shell', action: action, tool: null, reason: `Unknown bolt action type: ${String((action as { type?: string }).type)}` };
  }
}

// ---------------------------------------------------------------------------
// Runner — mirrors bolt.diy's ActionRunner (sequential, abortable)
// ---------------------------------------------------------------------------

export interface BoltRunnerOptions {
  /** Session whose project dir the file actions write to. */
  sessionId?: string;
  /** Override the project dir (tests). Defaults to resolveProjectDir(sessionId). */
  projectDir?: string;
  onUpdate?: (state: BoltActionState) => void;
  onAlert?: (alert: BoltActionAlert) => void;
}

function sanitizeProjectPath(filePath: string): string | null {
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  if (filePath.includes('\0')) return null;
  if (path.isAbsolute(filePath)) return null;
  const clean = filePath.replace(/\\/g, '/').split('/').filter((seg) => seg !== '' && seg !== '.');
  if (clean.some((seg) => seg === '..')) return null;
  if (clean[0] === '.git' || clean.includes('.git') || clean.includes('node_modules')) return null;
  const joined = clean.join('/');
  if (!joined) return null;
  // R2-P3-S20-L6: secret-shaped files (.env, prod.env,
  // router-keys.json, *.pem, credentials, id_rsa, firebase.ts, …)
  // and secret-store directories (.ssh/…) must never be written
  // into the preview-served project — every other write path
  // consults the shared deny-list; Bolt was the bypass.
  if (isArchiveExcludedBasename(joined)) return null;
  if (clean.some((seg) => isSecretDirName(seg))) return null;
  // Pass1 A05-M6: protected basenames — server.ts / package-lock.json
  // are never bolt-written anywhere. Session config files
  // (package.json / tsconfig.json / vite.config.ts) stay writable:
  // the executor now requires an owned session, so they land in the
  // caller's own project, which is the normal bolt flow.
  const base = (clean[clean.length - 1] || '').toLowerCase();
  if (base === 'server.ts' || base === 'package-lock.json') return null;
  return joined;
}

export class BoltActionRunner {
  private projectDir: string;
  private sessionId?: string;
  private onUpdate?: (state: BoltActionState) => void;
  private onAlert?: (alert: BoltActionAlert) => void;
  private states = new Map<string, BoltActionState>();
  private abortControllers = new Map<string, AbortController>();
  private chain: Promise<void> = Promise.resolve();
  private nextId = 0;

  constructor(opts: BoltRunnerOptions = {}) {
    this.sessionId = opts.sessionId;
    this.projectDir = opts.projectDir || resolveProjectDir(opts.sessionId);
    this.onUpdate = opts.onUpdate;
    this.onAlert = opts.onAlert;
  }

  getProjectDir(): string {
    return this.projectDir;
  }

  listActions(): BoltActionState[] {
    return [...this.states.values()];
  }

  addAction(action: BoltAction): BoltActionState {
    const id = String(this.nextId++);
    const controller = new AbortController();
    const state: BoltActionState = {
      id,
      action,
      status: 'pending',
      executed: false,
    };
    this.states.set(id, state);
    this.abortControllers.set(id, controller);
    return state;
  }

  abortAll(): void {
    for (const [id, controller] of this.abortControllers) {
      controller.abort();
      const state = this.states.get(id);
      if (state && (state.status === 'pending' || state.status === 'running')) {
        state.status = 'aborted';
        this.emit(state);
      }
    }
  }

  /** Run actions sequentially, in order (bolt's chained-promise shape). */
  async runAll(actions: BoltAction[]): Promise<BoltActionState[]> {
    const states = actions.map((a) => this.addAction(a));
    for (const state of states) {
      this.chain = this.chain.then(() => this.executeOne(state));
      await this.chain;
    }
    return states;
  }

  private emit(state: BoltActionState): void {
    try {
      this.onUpdate?.({ ...state });
    } catch {
      // Update hooks must never break the run.
    }
  }

  private alert(alert: BoltActionAlert): void {
    try {
      this.onAlert?.(alert);
    } catch {
      // Alert hooks must never break the run.
    }
  }

  private async executeOne(state: BoltActionState): Promise<void> {
    const controller = this.abortControllers.get(state.id);
    if (controller?.signal.aborted) {
      state.status = 'aborted';
      this.emit(state);
      return;
    }
    state.status = 'running';
    this.emit(state);
    try {
      const normalized = normalizeBoltAction(state.action);
      let result: unknown;
      switch (normalized.kind) {
        case 'write_file':
          result = await this.runFileAction(state.action as FileAction, controller?.signal);
          break;
        case 'preview':
          result = await this.runStartAction();
          break;
        case 'build_check':
          result = await this.runBuildAction();
          break;
        case 'unsupported_shell':
        case 'unsupported_supabase': {
          const reason = normalized.reason || 'Unsupported action.';
          state.status = 'failed';
          state.error = reason;
          state.executed = true;
          this.emit(state);
          this.alert({
            type: 'error',
            title: normalized.kind === 'unsupported_shell' ? 'Shell action not run' : 'Supabase action not run',
            description: reason,
            content: (state.action as ShellAction | SupabaseAction).content || '',
            source: 'terminal',
          });
          return;
        }
      }
      state.result = result;
      state.executed = true;
      state.status = controller?.signal.aborted ? 'aborted' : 'complete';
    } catch (err) {
      // R2-P2-S20-L5: an abort that landed before the write is
      // 'aborted' with executed:false — not a failure, and the file
      // was NOT written.
      if (controller?.signal.aborted) {
        state.status = 'aborted';
        state.executed = false;
        this.emit(state);
        return;
      }
      state.status = 'failed';
      state.error = err instanceof Error ? err.message : String(err);
      state.executed = true;
      this.alert({
        type: 'error',
        title: 'Action failed',
        description: state.error,
        content: (state.action as { content?: string }).content || '',
        source: 'terminal',
      });
    }
    this.emit(state);
  }

  private async runFileAction(action: FileAction, signal?: AbortSignal): Promise<{ filePath: string; bytes: number }> {
    const clean = sanitizeProjectPath(action.filePath);
    if (!clean) {
      throw new Error(`Refused file path (must stay inside the project dir, no .git / node_modules / secret-shaped files): ${action.filePath}`);
    }
    const bytes = Buffer.byteLength(action.content || '', 'utf8');
    if (bytes > BOLT_MAX_FILE_BYTES) {
      throw new Error(`File too large (${String(bytes)} bytes > ${String(BOLT_MAX_FILE_BYTES)} cap): ${clean}`);
    }
    const abs = path.join(this.projectDir, clean);
    const root = path.resolve(this.projectDir);
    if (!path.resolve(abs).startsWith(root + path.sep) && path.resolve(abs) !== root) {
      throw new Error(`Refused file path (escapes the project dir): ${action.filePath}`);
    }
    // R2-P1-S20-L4: mkdir ran BEFORE the symlink check below — a
    // symlinked path component made `mkdir -p` create directories
    // OUTSIDE the project before the write was refused. Resolve the
    // nearest existing ancestor of the parent and check it BEFORE
    // creating anything; mkdir only runs inside a verified-real
    // parent. The realpath re-check below stays as a second guard
    // (it also catches a symlinked final file).
    const preRoot = canonicalizePath(root);
    const preParent = canonicalizePath(path.dirname(abs));
    if (!canonicalInside(preRoot, preParent)) {
      throw new Error(`Refused file path (parent resolves outside the project dir): ${action.filePath}`);
    }
    // R2-P2-S13-H1 / R2-P2-S20-M1: the FINAL component gets the same
    // canonical check BEFORE mkdir/write — a dangling symlink as the
    // target file used to pass (realpath ENOENT was read as "missing
    // file inside the project") and writeFile then created the
    // outside target. canonicalizePath now resolves a broken link
    // through its target, so this refuses it.
    if (!canonicalInside(preRoot, abs)) {
      throw new Error(`Refused file path (resolves outside the project dir): ${action.filePath}`);
    }
    await fs.mkdir(path.dirname(abs), { recursive: true });
    // L6 (audit slice 20): re-check after mkdir (the parent now
    // exists) with the same canonical helper — never the old
    // realpath-or-join-basename fallback, which equated a dangling
    // link with a missing file.
    const realRoot = canonicalizePath(root);
    const realAbs = canonicalizePath(abs);
    if (!canonicalInside(realRoot, realAbs)) {
      throw new Error(`Refused file path (resolves outside the project dir): ${action.filePath}`);
    }
    // R2-P2-S20-L5: honour abort immediately before the write — the
    // old code never checked the signal, so an aborted action's file
    // WAS written while its record said 'aborted'.
    if (signal?.aborted) throw new Error('Bolt file action aborted before write.');
    // Pass3 C05-M3: atomic write (tmp+rename, mode preserved).
    await atomicWriteFile(abs, action.content || '');
    return { filePath: clean, bytes };
  }

  private async runStartAction(): Promise<{ previewUrl: string }> {
    const entry = path.join(this.projectDir, 'index.html');
    try {
      const stat = await fs.stat(entry);
      if (!stat.isFile()) throw new Error('not a file');
    } catch {
      throw new Error('Nothing to preview yet — no index.html in this project. Ask the agent to build the site first.');
    }
    // R2-P2-S20-L5 + R2-P3-S19-L5: derive the dir exactly as
    // resolveProjectDir does (projectDirStem) — the raw id could
    // point the preview at a different path than the dir written.
    const safeSession = this.sessionId ? projectDirStem(this.sessionId) : '';
    const prefix = safeSession ? `/projects/${safeSession}/index.html` : '/projects/index.html';
    return { previewUrl: prefix };
  }

  private async runBuildAction(): Promise<{ entry: boolean; files: number }> {
    let entry = false;
    try {
      entry = (await fs.stat(path.join(this.projectDir, 'index.html'))).isFile();
    } catch {
      entry = false;
    }
    if (!entry) {
      throw new Error('No built project found yet — ask the agent to build the site first, then deploy.');
    }
    const files = await this.countFiles(this.projectDir, 0);
    return { entry, files };
  }

  private async countFiles(dir: string, depth: number): Promise<number> {
    if (depth > 4) return 0;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return 0;
    }
    let n = 0;
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      if (e.isDirectory()) n += await this.countFiles(path.join(dir, e.name), depth + 1);
      else if (e.isFile()) n += 1;
      if (n > 500) break;
    }
    return n;
  }
}
