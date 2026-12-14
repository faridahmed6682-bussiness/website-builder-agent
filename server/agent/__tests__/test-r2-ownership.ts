// Round-2 final audit, ownership cluster G1b (2026-12-02): model + HTTP
// file-tool ownership (S01 H-1/H-5/H-4/M-5/H-2/H-3/M-2/M-3/M-6/M-7,
// S03 L1, S01 L-1/L-2/L-3).
//
// Every check below is a NEGATIVE CONTROL: pairing B must NOT reach
// pairing A's project, tasks, keys or files through the model tools —
// each assertion FAILS on the pre-fix behaviour (no owner on
// executeServerTool, run_command reading data/ through the command
// string, unfiltered analyze-project/debug-analyze/list-dir, global
// manage-task, unfiltered router keys, unbound OAuth state) and passes
// only with the fix.
//
// Run: npx tsx server/agent/__tests__/test-r2-ownership.ts
// Exit 0 on pass, non-zero on failure.
//
// No live services needed: all state lives in a temp cwd's data/ dir
// (chdir BEFORE importing — the agent modules resolve data paths at
// load), keys are fake values, Firestore is absent. HTTP-route guards
// that live inside startServer() are asserted at the source level, the
// pattern test-r1-server-auth.ts already uses for the same routes.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const PAIRING_A = 'aa'.repeat(16);
const PAIRING_B = 'bb'.repeat(16);

const MARKER_A = 'r2-ownership-marker-A-111';
const MARKER_B = 'r2-ownership-marker-B-222';
const SHARED_MARKER = 'r2-ownership-shared-333';

process.env.SERVER_AUTH_TOKEN = 'test-server-token-for-r2-ownership';
process.env.GITHUB_TOKEN_ENCRYPTION_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.GEMINI_API_KEY = 'test-gemini-key';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';

const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r2-ownership-'));
process.chdir(TMP_DIR);

// Claim the sessions FIRST — like production, where the chat route claims
// a session on first use before any file exists for it.
const { claimSession, setSessionOwnersFileForTests } = await import('../sessionOwnership.ts');
setSessionOwnersFileForTests(path.join(TMP_DIR, 'data', 'session-owners.json'));
claimSession('session_a', PAIRING_A);
claimSession('session_b', PAIRING_B);

await fs.mkdir(path.join(TMP_DIR, 'data', 'chats'), { recursive: true });
await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_a'), { recursive: true });
await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_b'), { recursive: true });
await fs.mkdir(path.join(TMP_DIR, 'src'), { recursive: true });
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_a', 'index.html'), `<html><body>${MARKER_A}</body></html>`, 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_a', 'notes.txt'), `notes ${SHARED_MARKER} ${MARKER_A}\n`, 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_b', 'index.html'), `<html><body>${MARKER_B}</body></html>`, 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'src', 'allowed.txt'), `shared ${SHARED_MARKER}\n`, 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'data', 'chats', 'session_a.json'), JSON.stringify({ messages: [{ text: MARKER_A }] }), 'utf-8');
// Router + secrets pools for the M-2/M-7 checks (fake values only).
await fs.writeFile(path.join(TMP_DIR, 'data', 'router-keys.json'), JSON.stringify([
  { id: 'rk-a', provider: 'gemini', key: 'fake-router-key-a', addedBy: PAIRING_A },
  { id: 'rk-b', provider: 'gemini', key: 'fake-router-key-b', addedBy: PAIRING_B },
  { id: 'rk-legacy', provider: 'groq', key: 'fake-router-key-legacy' },
]), 'utf-8');
await fs.writeFile(path.join(TMP_DIR, '.secrets.json'), JSON.stringify([
  { id: 'sk-a', provider: 'gemini', name: 'A key', apiKey: 'fake-secret-key-a', isActive: true, addedBy: PAIRING_A },
  { id: 'sk-b', provider: 'groq', name: 'B key', apiKey: 'fake-secret-key-b', isActive: true, addedBy: PAIRING_B },
  { id: 'sk-legacy', provider: 'openrouter', name: 'legacy key', apiKey: 'fake-secret-key-legacy', isActive: true },
]), 'utf-8');

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL: ${name}: ${msg}`);
  }
}

const { executeServerTool, isModelPathReadableByOwner, modelPathWriteDenied, modelToolOwnerKey, manageBackgroundTask, listBackgroundTasks, runDebugErrorAnalysis, isPrivateOrReservedIp, fetchUrlRefusal } =
  await import('../geminiService.ts');
const { routerKeyStatus, listRouterKeys, isRouterKeyVisibleTo } = await import('../../router/keys.ts');
const { newOAuthState, consumeOAuthState, consumeOAuthStateOwner } = await import('../githubAuth.ts');

type ToolOut = Record<string, unknown> | string;
async function toolAs(pairing: string | null, sessionId: string, name: string, args: Record<string, unknown>): Promise<ToolOut> {
  const out: unknown = await executeServerTool(name, args, () => {}, { sessionId, pairingId: pairing });
  if (typeof out === 'string') return out;
  if (!out || typeof out !== 'object') throw new Error(`${name} returned non-object`);
  return out as ToolOut;
}
const toolA = (name: string, args: Record<string, unknown>): Promise<ToolOut> => toolAs(PAIRING_A, 'session_a', name, args);
const toolB = (name: string, args: Record<string, unknown>): Promise<ToolOut> => toolAs(PAIRING_B, 'session_b', name, args);
// R4 S01 F2: run_command is owner-only now, so the run_command positive
// controls run as the legacy owner (pairing null), not as B.
const toolLegacy = (name: string, args: Record<string, unknown>): Promise<ToolOut> => toolAs(null, 'session_b', name, args);
function errText(r: ToolOut): string {
  return typeof r === 'object' && typeof r.error === 'string' ? r.error : '';
}
function asStr(r: ToolOut): string {
  return typeof r === 'string' ? r : JSON.stringify(r);
}

// ---------------------------------------------------------------------------
// H-1 — model view/write/replace/delete/move: B must NOT touch A's project.
// ---------------------------------------------------------------------------
await check('H-1 B cannot view_file A project', async () => {
  const r = await toolB('view_file', { AbsolutePath: 'projects/session_a/index.html' });
  assert.ok(errText(r).includes('belongs to another browser'), `expected ownership refusal, got ${JSON.stringify(r)}`);
});
await check('H-1 A can view_file its own project; B cannot read repo source files', async () => {
  const own = await toolA('view_file', { AbsolutePath: 'projects/session_a/index.html' });
  assert.ok(asStr(own).includes(MARKER_A), `A should read its own file, got ${JSON.stringify(own)}`);
  const shared = await toolB('view_file', { AbsolutePath: 'src/allowed.txt' });
  assert.ok(!asStr(shared).includes(SHARED_MARKER), `repo source must not leak to a non-owner, got ${JSON.stringify(shared)}`);
  assert.ok(errText(shared).length > 0, `expected an error/denial for repo source, got ${JSON.stringify(shared)}`);
});
await check('H-1 B cannot write_to_file into A project (new file)', async () => {
  const r = await toolB('write_to_file', { TargetFile: 'projects/session_a/pwned.txt', CodeContent: 'x', Description: 'x' });
  assert.ok(errText(r).includes('belongs to another browser'), `expected ownership refusal, got ${JSON.stringify(r)}`);
});
await check('H-1 A can write_to_file into its own project (positive control)', async () => {
  const r = await toolA('write_to_file', { TargetFile: 'projects/session_a/own.txt', CodeContent: 'own file\n', Description: 'x' });
  assert.strictEqual(typeof r === 'object' && (r).success, true, `expected success, got ${JSON.stringify(r)}`);
});
await check('H-1 B cannot replace_file_content in A project', async () => {
  const r = await toolB('replace_file_content', { TargetFile: 'projects/session_a/notes.txt', TargetContent: MARKER_A, ReplacementContent: 'pwned', Description: 'x', Instruction: 'x' });
  assert.ok(errText(r).includes('belongs to another browser'), `expected ownership refusal, got ${JSON.stringify(r)}`);
});
await check('H-1 B cannot delete_file in A project; A can delete its own file', async () => {
  await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_a', 'sacrifice.txt'), 'x', 'utf-8');
  const denied = await toolB('delete_file', { TargetFile: 'projects/session_a/sacrifice.txt' });
  assert.ok(errText(denied).includes('belongs to another browser'), `expected ownership refusal, got ${JSON.stringify(denied)}`);
  const allowed = await toolA('delete_file', { TargetFile: 'projects/session_a/sacrifice.txt' });
  assert.strictEqual(typeof allowed === 'object' && (allowed).success, true, `expected success, got ${JSON.stringify(allowed)}`);
});
await check('H-1 B cannot delete_dir A project; A can delete its own empty subdir', async () => {
  const denied = await toolB('delete_dir', { DirectoryPath: 'projects/session_a', Force: true });
  assert.ok(errText(denied).includes('belongs to another browser'), `expected ownership refusal, got ${JSON.stringify(denied)}`);
  await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_a', 'empty-sub'), { recursive: true });
  const allowed = await toolA('delete_dir', { DirectoryPath: 'projects/session_a/empty-sub', Force: true });
  assert.strictEqual(typeof allowed === 'object' && (allowed).success, true, `expected success, got ${JSON.stringify(allowed)}`);
});
await check('H-1 B cannot move A file into its own project', async () => {
  const r = await toolB('move', { SourcePath: 'projects/session_a/notes.txt', DestinationPath: 'projects/session_b/stolen.txt' });
  assert.ok(errText(r).includes('belongs to another browser'), `expected ownership refusal, got ${JSON.stringify(r)}`);
});
await check('H-1 B cannot move its own file into A project', async () => {
  const r = await toolB('move', { SourcePath: 'projects/session_b/index.html', DestinationPath: 'projects/session_a/stolen.html' });
  assert.ok(errText(r).includes('belongs to another browser'), `expected ownership refusal, got ${JSON.stringify(r)}`);
});
await check('H-1 modelPathWriteDenied mirrors the HTTP rule (incl. first-use claim)', () => {
  assert.strictEqual(modelPathWriteDenied('projects/session_a/index.html', { sessionId: 'session_a', pairingId: PAIRING_B }), true);
  assert.strictEqual(modelPathWriteDenied('projects/session_a/index.html', { sessionId: 'session_a', pairingId: PAIRING_A }), false);
  assert.strictEqual(modelPathWriteDenied('projects/session_r2_new/index.html', { sessionId: 'session_r2_new', pairingId: PAIRING_B }), false);
  assert.strictEqual(modelPathWriteDenied('src/allowed.txt', { sessionId: 'session_a', pairingId: PAIRING_B }), false);
  assert.strictEqual(isModelPathReadableByOwner('projects/session_a/index.html', PAIRING_B), false);
  assert.strictEqual(isModelPathReadableByOwner('projects/session_a/index.html', PAIRING_A), true);
  assert.strictEqual(isModelPathReadableByOwner('src/allowed.txt', PAIRING_B), false);
  assert.strictEqual(modelToolOwnerKey({ pairingId: PAIRING_B }), PAIRING_B);
  assert.strictEqual(modelToolOwnerKey({}), 'legacy');
  assert.strictEqual(modelToolOwnerKey(undefined), 'legacy');
});

// ---------------------------------------------------------------------------
// H-1 — model list_dir / grep / find / analyze: no foreign enumeration.
// ---------------------------------------------------------------------------
await check('H-1 model list_dir projects/ hides A session from B, shows it to A', async () => {
  const b = await toolB('list_dir', { DirectoryPath: 'projects' });
  const bItems = (typeof b === 'object' && Array.isArray(b.items) ? b.items : []) as Array<Record<string, unknown>>;
  assert.ok(!bItems.some((i) => i.name === 'session_a'), `B must not see session_a, got ${JSON.stringify(bItems)}`);
  assert.ok(bItems.some((i) => i.name === 'session_b'), `B must see its own session, got ${JSON.stringify(bItems)}`);
  const a = await toolA('list_dir', { DirectoryPath: 'projects' });
  const aItems = (typeof a === 'object' && Array.isArray(a.items) ? a.items : []) as Array<Record<string, unknown>>;
  assert.ok(aItems.some((i) => i.name === 'session_a'), `A must see its own session, got ${JSON.stringify(aItems)}`);
});
await check('H-1 model list_dir refuses a foreign session dir outright', async () => {
  const r = await toolB('list_dir', { DirectoryPath: 'projects/session_a' });
  assert.ok(errText(r).includes('belongs to another browser'), `expected ownership refusal, got ${JSON.stringify(r)}`);
});
await check('H-1 model grep_search across the workspace never returns A marker to B', async () => {
  const r = await toolB('grep_search', { Pattern: MARKER_A });
  const matches = (typeof r === 'object' && Array.isArray(r.matches) ? r.matches : []) as string[];
  assert.ok(!matches.join('\n').includes(MARKER_A), `A marker leaked to B: ${JSON.stringify(matches)}`);
  assert.ok(!matches.some((m) => m.includes('projects/session_a')), `foreign project hit: ${JSON.stringify(matches)}`);
});
await check('H-1 model grep_search refuses a foreign search path; A still finds its own marker', async () => {
  const denied = await toolB('grep_search', { Pattern: MARKER_A, SearchPath: 'projects/session_a' });
  assert.ok(errText(denied).includes('belongs to another browser'), `expected ownership refusal, got ${JSON.stringify(denied)}`);
  const allowed = await toolA('grep_search', { Pattern: MARKER_A });
  const matches = (typeof allowed === 'object' && Array.isArray(allowed.matches) ? allowed.matches : []) as string[];
  assert.ok(matches.some((m) => m.includes('projects/session_a')), `A should find its own marker, got ${JSON.stringify(matches)}`);
});
await check('H-1 model find_by_name refuses a foreign dir; B finds no A files workspace-wide', async () => {
  const denied = await toolB('find_by_name', { Pattern: '*.html', SearchDirectory: 'projects/session_a' });
  assert.ok(errText(denied).includes('belongs to another browser'), `expected ownership refusal, got ${JSON.stringify(denied)}`);
  const r = await toolB('find_by_name', { Pattern: '*.html' });
  const files = (typeof r === 'object' && Array.isArray(r.files) ? r.files : []) as string[];
  assert.ok(!files.some((f) => f.includes('projects/session_a')), `foreign project file enumerated: ${JSON.stringify(files)}`);
});
await check('H-1 model analyze_project lists no foreign project files to B', async () => {
  const r = await toolB('analyze_project', {});
  const files = (typeof r === 'object' && Array.isArray(r.files) ? r.files : []) as string[];
  assert.ok(!files.some((f) => f.includes('projects/session_a')), `foreign project file in analyze: ${JSON.stringify(files)}`);
  const denied = await toolB('analyze_project', { TargetDirectory: 'projects/session_a' });
  assert.ok(errText(denied).includes('belongs to another browser'), `expected ownership refusal, got ${JSON.stringify(denied)}`);
});
await check('H-1 read_multiple_files + compute_file_diff refuse foreign files per file', async () => {
  const multi = await toolB('read_multiple_files', { FilePaths: ['projects/session_a/index.html', 'src/allowed.txt'] });
  const files = (typeof multi === 'object' && Array.isArray(multi.files) ? multi.files : []) as Array<Record<string, unknown>>;
  assert.ok(files.some((f) => typeof f.error === 'string' && (f.error).includes('belongs to another browser')), `foreign file must error, got ${JSON.stringify(files)}`);
  assert.ok(!JSON.stringify(files).includes(MARKER_A), `A marker leaked via read_multiple_files: ${JSON.stringify(files)}`);
  const diff = await toolB('compute_file_diff', { TargetFile: 'projects/session_a/index.html' });
  assert.ok(errText(diff).includes('belongs to another browser'), `expected ownership refusal, got ${JSON.stringify(diff)}`);
});

// ---------------------------------------------------------------------------
// H-1 — run_command: no data/ reads, no cross-session reads, no escapes.
// ---------------------------------------------------------------------------
await check('H-1 run_command cannot cat another pairing chat via ../../data', async () => {
  const r = await toolB('run_command', { CommandLine: `cat ../../data/chats/session_a.json` });
  assert.ok(errText(r).includes('Command refused'), `expected refusal, got ${JSON.stringify(r)}`);
  assert.ok(!asStr(r).includes(MARKER_A), `A chat content leaked: ${JSON.stringify(r)}`);
});
await check('H-1 run_command cannot cat the session-owners registry', async () => {
  const r = await toolB('run_command', { CommandLine: 'cat ../../data/session-owners.json' });
  assert.ok(errText(r).includes('Command refused'), `expected refusal, got ${JSON.stringify(r)}`);
});
await check('H-1 run_command cannot read a foreign project via ../session_a', async () => {
  const r = await toolB('run_command', { CommandLine: 'cat ../session_a/index.html' });
  assert.ok(errText(r).includes('Command refused'), `expected refusal, got ${JSON.stringify(r)}`);
  assert.ok(!asStr(r).includes(MARKER_A), `A project content leaked: ${JSON.stringify(r)}`);
});
await check('H-1 run_command cannot escape via redirect, $HOME expansion, or $(...) cat', async () => {
  const redir = await toolB('run_command', { CommandLine: 'echo hi > ../../evil.txt' });
  assert.ok(errText(redir).includes('Command refused'), `redirect escape not refused: ${JSON.stringify(redir)}`);
  const home = await toolB('run_command', { CommandLine: 'cat $HOME/.ssh/id_rsa' });
  assert.ok(errText(home).includes('Command refused'), `$HOME expansion not refused: ${JSON.stringify(home)}`);
  const subst = await toolB('run_command', { CommandLine: 'echo $(cat ../../data/chats/session_a.json)' });
  assert.ok(errText(subst).includes('Command refused'), `command substitution not refused: ${JSON.stringify(subst)}`);
});
await check('H-1 run_command from the workspace root cannot read data/ or foreign projects', async () => {
  const noSession = await executeServerTool('run_command', { CommandLine: 'cat data/chats/session_a.json' }, () => {}, { pairingId: PAIRING_B });
  assert.ok(typeof noSession === 'object' && typeof (noSession as Record<string, unknown>).error === 'string' && ((noSession as Record<string, unknown>).error as string).includes('Command refused'), `expected refusal, got ${JSON.stringify(noSession)}`);
  const foreign = await executeServerTool('run_command', { CommandLine: 'cat projects/session_a/index.html' }, () => {}, { pairingId: PAIRING_B });
  assert.ok(typeof foreign === 'object' && typeof (foreign as Record<string, unknown>).error === 'string' && ((foreign as Record<string, unknown>).error as string).includes('Command refused'), `expected refusal, got ${JSON.stringify(foreign)}`);
});
await check('H-1 run_command still runs harmless commands for the owner (R4: owner-only — B is refused, see test-r4-model-gates)', async () => {
  const echo = await toolLegacy('run_command', { CommandLine: 'echo hello-r2' });
  assert.ok(asStr(echo).includes('hello-r2'), `echo should work, got ${JSON.stringify(echo)}`);
  const own = await toolLegacy('run_command', { CommandLine: 'cat index.html' });
  assert.ok(asStr(own).includes(MARKER_B), `owner should read the project file, got ${JSON.stringify(own)}`);
  const refused = await toolB('run_command', { CommandLine: 'echo hello-r2' });
  assert.ok(errText(refused).includes('Command refused'), `B must be refused run_command, got ${JSON.stringify(refused)}`);
});

// ---------------------------------------------------------------------------
// H-5 — debug-analyze file preview: B gets a refusal, never A's content.
// ---------------------------------------------------------------------------
await check('H-5 model debug_error_analysis refuses a foreign targetFile', async () => {
  const r = await toolB('debug_error_analysis', { TargetFile: 'projects/session_a/index.html' });
  const preview = typeof r === 'object' && typeof (r).filePreview === 'string' ? (r).filePreview : '';
  assert.ok(preview.includes('belongs to another browser'), `expected ownership refusal in preview, got ${JSON.stringify(r)}`);
  assert.ok(!preview.includes(MARKER_A), `A content leaked in preview: ${preview}`);
});
await check('H-5 model debug_error_analysis still previews the own file', async () => {
  const r = await toolA('debug_error_analysis', { TargetFile: 'projects/session_a/index.html' });
  const preview = typeof r === 'object' && typeof (r).filePreview === 'string' ? (r).filePreview : '';
  assert.ok(preview.includes(MARKER_A), `A should see its own preview, got ${preview}`);
});
await check('H-5 runDebugErrorAnalysis with no owner keeps the old behaviour (internal callers)', async () => {
  const r = await runDebugErrorAnalysis('boom', 'src/allowed.txt');
  const preview = typeof r.filePreview === 'string' ? r.filePreview : '';
  assert.ok(preview.includes(SHARED_MARKER), `owner-less call must still preview, got ${preview}`);
});

// ---------------------------------------------------------------------------
// M-5 — background tasks are pairing-scoped (model manage_task + direct API).
// ---------------------------------------------------------------------------
const daemonIds: string[] = [];
await check('M-5 B cannot list, status, or kill the owner daemon task; the owner can manage its own', async () => {
  // R4 S01 F2: the daemon is spawned by the legacy owner (run_command
  // is owner-only now); B must still not see or touch it.
  const started = await toolLegacy('run_command', { CommandLine: 'sleep 20', IsDaemon: true });
  const taskId = typeof started === 'object' && typeof (started).taskId === 'string'
    ? (started).taskId : '';
  assert.ok(taskId.startsWith('task_'), `expected a daemon taskId, got ${JSON.stringify(started)}`);
  daemonIds.push(taskId);
  const bList = await toolB('manage_task', { Action: 'list' });
  const bTasks = (typeof bList === 'object' && Array.isArray((bList).tasks) ? (bList).tasks : []) as Array<Record<string, unknown>>;
  assert.ok(!bTasks.some((t) => t.id === taskId), `B must not see the owner task, got ${JSON.stringify(bTasks)}`);
  const bStatus = await toolB('manage_task', { Action: 'status', TaskId: taskId });
  assert.ok(errText(bStatus).includes('not found'), `B status must read as not found, got ${JSON.stringify(bStatus)}`);
  const bKill = await toolB('manage_task', { Action: 'kill', TaskId: taskId });
  assert.ok(errText(bKill).includes('not found'), `B kill must read as not found, got ${JSON.stringify(bKill)}`);
  const aStatus = await toolLegacy('manage_task', { Action: 'status', TaskId: taskId });
  assert.ok(typeof aStatus === 'object' && (aStatus).id === taskId, `owner must see its own task, got ${JSON.stringify(aStatus)}`);
  const aList = listBackgroundTasks('legacy');
  assert.ok(aList.some((t) => t.id === taskId), 'direct listBackgroundTasks(legacy) must include the task');
  assert.ok(!listBackgroundTasks(PAIRING_B).some((t) => t.id === taskId), 'direct listBackgroundTasks(B) must not include the task');
  const aKill = manageBackgroundTask('kill', taskId, undefined, 'legacy');
  assert.strictEqual((aKill as Record<string, unknown>).success, true, `owner kill must succeed, got ${JSON.stringify(aKill)}`);
});

// ---------------------------------------------------------------------------
// H-1 (nexus) — file_grep / local_rag never surface a foreign project.
// ---------------------------------------------------------------------------
await check('H-1 nexus file_grep finds no A marker for B, finds it for A', async () => {
  const b = await executeServerTool('file_grep', { query: MARKER_A }, () => {}, { sessionId: 'session_b', pairingId: PAIRING_B });
  const bMsg = typeof b === 'object' && typeof (b as Record<string, unknown>).message === 'string' ? (b as Record<string, unknown>).message as string : '';
  assert.ok(bMsg.startsWith('No matches for'), `B must get no file_grep hits, got: ${bMsg}`);
  const a = await executeServerTool('file_grep', { query: MARKER_A }, () => {}, { sessionId: 'session_a', pairingId: PAIRING_A });
  const aMsg = typeof a === 'object' && typeof (a as Record<string, unknown>).message === 'string' ? (a as Record<string, unknown>).message as string : '';
  assert.ok(aMsg.includes('projects/session_a'), `A must get its own file_grep hit, got: ${aMsg}`);
});
await check('H-1 nexus local_rag finds no A content for B, finds it for A', async () => {
  const b = await executeServerTool('local_rag', { query: MARKER_A }, () => {}, { sessionId: 'session_b', pairingId: PAIRING_B });
  const bMsg = typeof b === 'object' && typeof (b as Record<string, unknown>).message === 'string' ? (b as Record<string, unknown>).message as string : '';
  assert.ok(!bMsg.includes(MARKER_A), `A content leaked into B local_rag: ${bMsg}`);
  const a = await executeServerTool('local_rag', { query: MARKER_A }, () => {}, { sessionId: 'session_a', pairingId: PAIRING_A });
  const aMsg = typeof a === 'object' && typeof (a as Record<string, unknown>).message === 'string' ? (a as Record<string, unknown>).message as string : '';
  assert.ok(aMsg.includes(MARKER_A), `A must find its own content via local_rag, got: ${aMsg}`);
});

// ---------------------------------------------------------------------------
// M-2/M-7 — router key listing/selection filtered by the addedBy stamp.
// ---------------------------------------------------------------------------
await check('M-2 routerKeyStatus lists only the caller’s keys + env keys', async () => {
  const aKeys = await routerKeyStatus(PAIRING_A);
  const aIds = aKeys.map((k) => k.id);
  assert.ok(aIds.includes('rk-a') && aIds.includes('sk-a'), `A must see its own keys, got ${JSON.stringify(aIds)}`);
  assert.ok(!aIds.includes('rk-b') && !aIds.includes('sk-b'), `A must not see B keys, got ${JSON.stringify(aIds)}`);
  assert.ok(!aIds.includes('rk-legacy') && !aIds.includes('sk-legacy'), `A must not see unstamped legacy keys, got ${JSON.stringify(aIds)}`);
  const bKeys = await routerKeyStatus(PAIRING_B);
  const bIds = bKeys.map((k) => k.id);
  assert.ok(bIds.includes('rk-b') && bIds.includes('sk-b') && !bIds.includes('rk-a'), `B must see only its own keys, got ${JSON.stringify(bIds)}`);
  const legacyKeys = await routerKeyStatus('legacy');
  const legacyIds = legacyKeys.map((k) => k.id);
  assert.ok(!legacyIds.includes('rk-legacy') && !legacyIds.includes('sk-legacy'), `B02-H1: bare legacy owns nothing, got ${JSON.stringify(legacyIds)}`);
  assert.ok(!legacyIds.includes('rk-a') && !legacyIds.includes('sk-a'), `legacy must not see A keys, got ${JSON.stringify(legacyIds)}`);
  const allKeys = await routerKeyStatus(undefined, undefined, { unfiltered: true }) /* C03-L8: unscoped status fails closed; internal listing is explicit */;
  assert.ok(allKeys.length >= 6, `unfiltered listing must still return everything, got ${String(allKeys.length)}`);
});
await check('M-7 listRouterKeys with an owner never selects a foreign key', async () => {
  const aGemini = await listRouterKeys('gemini', { ownerKey: PAIRING_A });
  const aIds = aGemini.map((k) => k.id);
  assert.ok(aIds.includes('rk-a') && aIds.includes('sk-a'), `A pool must hold its own keys, got ${JSON.stringify(aIds)}`);
  assert.ok(!aIds.includes('rk-b') && !aIds.includes('sk-b'), `A pool must not hold B keys, got ${JSON.stringify(aIds)}`);
  // R3 L1: the unscoped default is now FAIL-CLOSED (env-only) — a
  // caller that forgets its ownerKey must never spend another
  // pairing's dashboard/secrets keys. The explicit { unfiltered: true }
  // flag is the only unscoped escape hatch (server-side catalog reads).
  const unscoped = await listRouterKeys('gemini');
  assert.strictEqual(unscoped.length, 0, 'unscoped listRouterKeys returns nothing (env owner-only)');
  assert.ok(unscoped.every((k) => k.source === 'env'), `unscoped listRouterKeys must be env-only, got ${JSON.stringify(unscoped.map((k) => k.id))}`);
  assert.ok(!unscoped.some((k) => k.id === 'rk-b'), 'unscoped listRouterKeys must not hand out B’s dashboard key');
  const catalog = await listRouterKeys('gemini', { unfiltered: true });
  assert.ok(catalog.some((k) => k.id === 'rk-b'), `unfiltered listRouterKeys keeps the old behaviour for catalog reads, got ${JSON.stringify(catalog.map((k) => k.id))}`);
});
await check('M-2/M-7 isRouterKeyVisibleTo follows the GET /api/secrets rule', () => {
  assert.strictEqual(isRouterKeyVisibleTo({ id: 'x', source: 'env', addedBy: null }, PAIRING_B), false);
  assert.strictEqual(isRouterKeyVisibleTo({ id: 'env-gemini-0', source: 'secrets', addedBy: null }, PAIRING_B), false);
  assert.strictEqual(isRouterKeyVisibleTo({ id: 'x', source: 'dashboard', addedBy: PAIRING_A }, PAIRING_A), true);
  assert.strictEqual(isRouterKeyVisibleTo({ id: 'x', source: 'dashboard', addedBy: PAIRING_A }, PAIRING_B), false);
  assert.strictEqual(isRouterKeyVisibleTo({ id: 'x', source: 'dashboard', addedBy: null }, 'legacy'), false, 'B02-H1: bare legacy owns nothing');
  assert.strictEqual(isRouterKeyVisibleTo({ id: 'x', source: 'dashboard', addedBy: PAIRING_A }, 'legacy'), false);
});

// ---------------------------------------------------------------------------
// M-6 — OAuth state is bound to the pairing that started the flow.
// ---------------------------------------------------------------------------
await check('M-6 a state bound to B consumes to B, once only; unknown states fail', async () => {
  const state = await newOAuthState(PAIRING_B);
  const first = await consumeOAuthStateOwner(state);
  assert.deepStrictEqual(first, { ok: true, pairingId: PAIRING_B }, `B state must consume to B, got ${JSON.stringify(first)}`);
  const second = await consumeOAuthStateOwner(state);
  assert.strictEqual(second.ok, false, 'a consumed state must not consume twice');
  const unknown = await consumeOAuthStateOwner('no-such-state');
  assert.strictEqual(unknown.ok, false, 'an unknown state must fail');
});
await check('M-6 a legacy-started state consumes to the legacy slot (null binding)', async () => {
  const state = await newOAuthState(null);
  const consumed = await consumeOAuthStateOwner(state);
  assert.deepStrictEqual(consumed, { ok: true, pairingId: null }, `legacy state must consume to null, got ${JSON.stringify(consumed)}`);
});
await check('M-6 boolean consumeOAuthState still works for existing callers', async () => {
  const state = await newOAuthState(PAIRING_A);
  assert.strictEqual(await consumeOAuthState(state), true);
  assert.strictEqual(await consumeOAuthState(state), false);
});

// ---------------------------------------------------------------------------
// L-3 — SSRF allowlist (server fetch routes + model webFetch share it).
// ---------------------------------------------------------------------------
await check('L-3 fetchUrlRefusal blocks loopback/private/reserved, allows public IPs', async () => {
  for (const url of ['http://127.0.0.1:3000/api/secrets', 'http://localhost:3000/api/chats', 'http://10.0.0.5/x', 'http://192.168.1.1/x', 'http://172.16.0.9/x', 'http://169.254.169.254/latest/meta-data/', 'http://[::1]/x', 'ftp://example.com/x', 'not-a-url']) {
    assert.notStrictEqual(await fetchUrlRefusal(url), null, `${url} must be refused`);
  }
  assert.strictEqual(await fetchUrlRefusal('https://8.8.8.8/'), null, 'a public IP must be fetchable');
  assert.strictEqual(isPrivateOrReservedIp('127.0.0.1'), true);
  assert.strictEqual(isPrivateOrReservedIp('8.8.8.8'), false);
  assert.strictEqual(isPrivateOrReservedIp('::1'), true);
  assert.strictEqual(isPrivateOrReservedIp('fe80::1'), true);
  assert.strictEqual(isPrivateOrReservedIp('2001:4860:4860::8888'), false);
});
await check('L-3 model webFetch refuses a loopback URL outright', async () => {
  const r = await toolB('webFetch', { url: 'http://127.0.0.1:3000/api/secrets' });
  assert.ok(errText(r).includes('refusing to fetch'), `expected SSRF refusal, got ${JSON.stringify(r)}`);
});

// ---------------------------------------------------------------------------
// S03 L1 — the dead live-session registry is gone from sessionOwnership.ts.
// ---------------------------------------------------------------------------
await check('S03 L1 sessionOwnership.ts no longer exports the dead live-session map', async () => {
  const src = await fs.readFile(new URL('../sessionOwnership.ts', import.meta.url), 'utf-8');
  for (const dead of ['export function recordLiveSessionOwner', 'export function liveSessionOwner', 'export function checkLiveSessionAccess', 'export function liveSessionCountFor', 'export function liveSessionCapFor', 'export function releaseLiveSession', 'const liveOwners = new Map', 'export const LIVE_SESSIONS_PER_PAIRING', 'export const LIVE_SESSIONS_LEGACY']) {
    assert.ok(!src.includes(dead), `dead live-session code still present: ${dead}`);
  }
  assert.ok(src.includes('browserWorker.ts'), 'the header must point at the live map in browserWorker.ts');
});

// ---------------------------------------------------------------------------
// Source-level: HTTP-route guards inside startServer() (R1 pattern — the
// routes cannot be exercised without booting the app in this test).
// ---------------------------------------------------------------------------
const serverText = await (async (): Promise<string> => {
  // The worktree root is the cwd's parent chain: this test runs from
  // <worktree>/server/agent/__tests__, so server.ts is three levels up
  // from the test file's directory.
  const testDir = path.dirname(new URL(import.meta.url).pathname);
  return fs.readFile(path.join(testDir, '..', '..', '..', 'server.ts'), 'utf-8');
})();
const orchestratorText = await (async (): Promise<string> => {
  const testDir = path.dirname(new URL(import.meta.url).pathname);
  return fs.readFile(path.join(testDir, '..', 'apiOrchestrator.ts'), 'utf-8');
})();
await check('source: analyze-project filters by isToolPathReadableByOwner', () => {
  assert.ok(serverText.includes('isToolPathReadableByOwner(rel, owner)'), 'analyze-project must filter through isToolPathReadableByOwner');
});
await check('source: debug-analyze 403s a foreign targetFile before reading', () => {
  assert.ok(serverText.includes("return res.status(403).json({ error: 'Access denied — this file belongs to another browser.' });"), 'debug-analyze must 403 foreign files');
});
await check('source: set-env-variable is legacy-only with a sensitive-key blocklist', () => {
  assert.ok(serverText.includes("error: 'Setting environment variables belongs to the owner.'"), 'set-env-variable must be legacy-only');
  assert.ok(serverText.includes('Refusing to set ${key} through this route'), 'set-env-variable must refuse sensitive keys');
});
await check('source: Firebase connect/disconnect/setup/rules/deploy are legacy-only', () => {
  const hits = (serverText.match(/Firebase configuration belongs to the owner\./g) || []).length;
  assert.ok(hits >= 5, `expected >=5 legacy-only Firebase gates, got ${String(hits)}`);
});
await check('source: Firebase add-to-project requires an owned sessionId', () => {
  assert.ok(serverText.includes("error: 'sessionId is required to add Firebase to a project.'"), 'add-to-project must require sessionId');
});
await check('source: router keys listing passes the caller owner', () => {
  // 4f59430 added googleSub as the 2nd arg (the signed-in account's
  // Firestore pool is listed only for that uid, keys.ts routerKeyStatus)
  // — the owner is still passed 1st, and the filter is strictly
  // narrower than owner-only: isRouterKeyVisibleTo shows a googleSub-
  // stamped key only to that uid, whatever the pairing stamp says.
  assert.ok(serverText.includes('routerKeyStatus(ownerKeyForPairing(resolvePairingId(req)), await googleSubForRequest(req))'), 'GET /api/router/keys must pass the owner');
});
await check('source: test-key/models are legacy-only', () => {
  assert.ok(serverText.includes('Testing a key directly belongs to the owner'), 'test-key must be legacy-only');
  assert.ok(serverText.includes('Listing provider models with a key belongs to the owner'), 'models must be legacy-only');
});
await check('source: OAuth start binds the state; callback uses the binding, not the cookie', () => {
  // C1b: start resolves the pairing once, refuses cookie-less/revoked
  // starts, and binds the state to that pairing.
  assert.ok(serverText.includes('const pairingId = resolvePairingId(req);'), 'oauth/start must resolve the pairing');
  assert.ok(serverText.includes('newOAuthState(pairingId,'), 'oauth/start must bind the state to the pairing');
  assert.ok(serverText.includes('consumeOAuthStateOwner(state)'), 'oauth/callback must consume via the binding');
  assert.ok(serverText.includes('storeGitHubToken(token, \'oauth\', bound.pairingId)'), 'oauth/callback must store into the bound slot');
});
await check('source: /generated is NOT behind the server lock anymore (lock removed 2026-12-05)', () => {
  assert.ok(!serverText.includes("app.use('/generated', requireServerAuth,"), '/generated must NOT sit behind requireServerAuth anymore');
  assert.ok(serverText.includes("app.use('/generated', express.static("), '/generated must still be served statically');
  assert.ok(!serverText.includes('serverAuthTokenFresh'), 'the token-print block is deleted with the lock');
});
await check('source: SSRF gate wired into all four server-side fetch routes', () => {
  // R3 S01 M-3: the gate is fetchAllowlisted (redirect-safe — it
  // re-validates every redirect target). fetchUrlRefusal now lives
  // inside server/agent/ssrfFetch.ts; the routes call fetchAllowlisted.
  const hits = (serverText.match(/fetchAllowlisted\(/g) || []).length;
  assert.ok(hits >= 4, `expected >=4 fetchAllowlisted call sites, got ${String(hits)}`);
});
await check('source: chat-turn key pool filtered to the caller’s keys', () => {
  // 4f59430: the filter entry now also carries the key's googleSub stamp
  // and the turn's uid is passed as 3rd arg — a googleSub-stamped key
  // is visible only to that uid (keys.ts isRouterKeyVisibleTo, fail
  // closed), so the owner filter is strictly narrower than before.
  assert.ok(orchestratorText.includes('isRouterKeyVisibleTo({ id: k.id, source: \'secrets\', addedBy: k.addedBy ?? null, googleSub: k.googleSub ?? null }, turnOwnerKey, turnGoogleSub)'), 'handleOrchestratedChat must filter diskSecrets by owner');
  assert.ok(orchestratorText.includes('getCachedToolResult(direct.tool, direct.args, ownerKeyForPairing(req.pairingId ?? null), sessionId)'), 'direct-tool cache lookups must be owner-scoped');
});
await check('source: HTTP list-dir filters projects/ by ownership', () => {
  assert.ok(serverText.includes("if (relSlash === 'projects' && !ownerMatches(getSessionOwner(entry.name) ?? 'legacy', listOwner)) return false;"), 'list-dir must filter projects/ entries by owner (owner pairing still sees legacy-owned entries, R3 S01 C-1)');
});

// Cleanup: kill any daemon task left running (the M-5 check kills its own,
// but a failure mid-check must not leave a sleep behind).
for (const id of daemonIds) {
  try { manageBackgroundTask('kill', id, undefined, PAIRING_A); } catch { /* already dead */ }
}

if (failures.length > 0) {
  console.error(`r2-ownership: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`r2-ownership: all ${String(checks)} checks passed.`);
