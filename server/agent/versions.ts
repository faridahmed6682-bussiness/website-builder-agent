// S1 — Version checkpoints + restore (AI Studio-style Versions tab).
//
// After a build turn finishes, the session's project directory
// (`projects/<sessionId>/`) is snapshotted copy-on-write to
// `data/versions/<sessionId>/<versionId>/`, together with a small
// `meta.json` (turn prompt, time, file count, fingerprint). The UI lists
// them and a 1-click Restore copies a snapshot back over the project
// (the pre-restore state is snapshotted first, so a restore can itself
// be undone by restoring the auto-saved "restore-এর আগে" version).
//
// Limits (disk is the honest cost — Render Free disk is ephemeral, same
// as the chat/project store in memory.ts):
// - MAX_VERSIONS_PER_PROJECT (20): oldest versions are pruned on create.
// - MEM-L7 global budget (500 versions / 500 MB across ALL projects):
//   oldest-first pruning on create, so one busy project cannot fill
//   the disk with checkpoints while others keep theirs.
// - Files over MAX_FILE_BYTES (10 MB) are skipped, mirroring the copy
//   cap in memory.ts `copyDirRecursive`.
// - Identical content creates NO new version: the fingerprint (sorted
//   relative paths + per-file sha256) is compared with the newest
//   version, so no-op turns do not spam the list.
//
// Path safety: session/version ids are validated against
// /^[a-zA-Z0-9_-]{1,80}$/ (no `..`, no `/`) and every resolved path is
// confined under its root dir before any read/write/delete.
import fs from 'fs/promises';
import { createReadStream } from 'fs';
import path from 'path';
import crypto from 'crypto';
import { isArchiveExcludedPath } from './secretDenyList.ts';
import { projectDirStem, withProjectDirLock, getSessionOwner } from './sessionOwnership.ts';
import { atomicWriteFile } from './atomicFile.ts';

export const MAX_VERSIONS_PER_PROJECT = 20;
export const MAX_VERSIONS_GLOBAL = 500; // max version dirs across all projects
export const MAX_VERSIONS_GLOBAL_BYTES = 500 * 1024 * 1024; // 500 MB across all projects
// R2P3-S22-M3: per-snapshot budget, enforced DURING the walk/copy —
// the global prune runs only after the copy and always keeps the
// just-created version, so one huge project (20k files / several GB
// of <=10 MB assets) was duplicated in full before any budget
// applied. Over-budget snapshots are refused (createVersion returns
// null, partial dest removed) instead of filling the disk.
export const MAX_SNAPSHOT_FILES = 10_000;
export const MAX_SNAPSHOT_ENTRIES = 20_000;
// Pass2 B28-M7: one snapshot may not claim the whole global budget.
export const MAX_SNAPSHOT_BYTES = 256 * 1024 * 1024;
const MAX_FILE_BYTES = 10 * 1024 * 1024; // mirror memory.ts copy cap
const META_FILENAME = '.nexus-version.json';

const PROJECTS_DIR = path.resolve(process.cwd(), 'projects');
const VERSIONS_DIR = path.resolve(process.cwd(), 'data', 'versions');

export interface ProjectVersion {
  id: string;
  createdAt: number;
  /** Turn prompt that produced this snapshot (truncated, Bengali-first UI shows it). */
  label: string;
  files: number;
  sizeBytes: number;
}

interface VersionMeta extends ProjectVersion {
  fingerprint: string;
  /** B14-M4: rel+size+mtime fingerprint — unchanged check without
   * hashing every file on every turn. */
  cheapFingerprint?: string;
}

/** S14-H3 (round-2): snapshots copied everything under the project dir
 * — node_modules, dist, .git and secret files included — so a snapshot
 * was huge and slow, and restoring one could resurrect a secret the user
 * had deleted (S14-M5). Generated dirs and server-secret basenames are
 * never snapshotted now.
 * A20-M85: the secret set is the SHARED deny-list (secretDenyList.ts),
 * not a hand-kept set — the old list here missed .env / .env.*,
 * google-services.json, *.key, firebase.js and .secrets.json.corrupt-*,
 * so a snapshot could still resurrect a deleted secret. */
const SNAPSHOT_IGNORE_DIRS = new Set(['node_modules', 'dist', '.git', '.versions', '.next', 'coverage']);
function isSnapshotSkipped(name: string, rel?: string): boolean {
  if (SNAPSHOT_IGNORE_DIRS.has(name)) return true;
  // Pass2 B22-H1: path-aware exclusion — `.aws/config`,
  // `.docker/config.json`, `.kube/config`, `.ssh/*` and arbitrary
  // dotfiles were snapshotted because only the basename was judged.
  if (isArchiveExcludedPath(rel ?? name)) return true;
  if (name.startsWith('github-token-') && name.endsWith('.enc.json')) return true;
  return false;
}

const ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;

/** Reject `..`, `/`, empty and over-long ids — the only ids ever used in a path. */
export function isSafeVersionId(id: string): boolean {
  return ID_RE.test(id || '');
}

function isPathInside(dir: string, target: string): boolean {
  const d = path.resolve(dir);
  const t = path.resolve(target);
  return t === d || t.startsWith(d + path.sep);
}

function projectDir(sessionId: string): string {
  return path.join(PROJECTS_DIR, sessionId);
}

function sessionVersionsDir(sessionId: string): string {
  return path.join(VERSIONS_DIR, sessionId);
}

function versionDir(sessionId: string, versionId: string): string {
  return path.join(sessionVersionsDir(sessionId), versionId);
}

function metaPath(sessionId: string, versionId: string): string {
  return path.join(versionDir(sessionId, versionId), META_FILENAME);
}

function labelFrom(text: string | undefined): string {
  return (text || '').trim().replace(/\s+/g, ' ').slice(0, 80) || 'স্বয়ংক্রিয় সংস্করণ';
}

interface WalkedFile {
  rel: string;
  abs: string;
  size: number;
  mtimeMs: number;
}

/** Mutable per-snapshot budget counters (R2P3-S22-M3). */
interface SnapshotBudget {
  entries: number;
  files: number;
  bytes: number;
}

class SnapshotBudgetError extends Error {}

function chargeSnapshotEntry(budget: SnapshotBudget | undefined): void {
  if (!budget) return;
  budget.entries += 1;
  if (budget.entries > MAX_SNAPSHOT_ENTRIES) {
    throw new SnapshotBudgetError(`snapshot entry budget exceeded (${String(MAX_SNAPSHOT_ENTRIES)})`);
  }
}

function chargeSnapshotFile(budget: SnapshotBudget | undefined, size: number): void {
  if (!budget) return;
  budget.files += 1;
  budget.bytes += size;
  if (budget.files > MAX_SNAPSHOT_FILES || budget.bytes > MAX_SNAPSHOT_BYTES) {
    throw new SnapshotBudgetError('snapshot file/byte budget exceeded');
  }
}

/** Recursive file walk of a directory (skips oversized files, same cap as memory.ts). */
async function walkDir(dir: string, base: string, budget?: SnapshotBudget, depth: number = 0): Promise<WalkedFile[]> {
  if (depth > 32) return []; // Pass3 C22-M4: deep-recursion bound
  const out: WalkedFile[] = [];
  let entries: import('fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    // R2P3-S22-M3: budget errors must escape the per-file catch below.
    chargeSnapshotEntry(budget);
    const abs = path.join(dir, e.name);
    if (isSnapshotSkipped(e.name, path.relative(base, abs))) continue;
    if (e.isDirectory()) {
      out.push(...(await walkDir(abs, base, budget, depth + 1)));
    } else if (e.isFile()) {
      let st: import('fs').Stats;
      try {
        st = await fs.stat(abs);
      } catch { continue; /* ignore */ }
      if (st.size > MAX_FILE_BYTES) continue;
      chargeSnapshotFile(budget, st.size);
      out.push({ rel: path.relative(base, abs), abs, size: st.size, mtimeMs: st.mtimeMs });
    }
  }
  return out;
}

async function copyDirRecursive(src: string, dest: string, budget?: SnapshotBudget, base: string = src, depth: number = 0): Promise<{ files: number; sizeBytes: number }> {
  if (depth > 32) throw new SnapshotBudgetError('snapshot depth budget exceeded'); // Pass3 C22-M4
  await fs.mkdir(dest, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  // B14-M4: bounded-parallel (8) instead of one copyFile at a time.
  // NOT hardlinked from the live tree: an in-place edit of a live
  // file would silently rewrite the snapshot sharing its inode.
  // Budget charges stay synchronous per entry before async work.
  let files = 0;
  let sizeBytes = 0;
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < entries.length) {
      const e = entries[cursor++];
      chargeSnapshotEntry(budget);
      const s = path.join(src, e.name);
      if (isSnapshotSkipped(e.name, path.relative(base, s))) continue;
      const d = path.join(dest, e.name);
      if (e.isDirectory()) {
        const sub = await copyDirRecursive(s, d, budget, base, depth + 1);
        files += sub.files;
        sizeBytes += sub.sizeBytes;
      } else if (e.isFile()) {
        const st = await fs.stat(s);
        if (st.size > MAX_FILE_BYTES) continue;
        chargeSnapshotFile(budget, st.size);
        await fs.copyFile(s, d);
        await fs.utimes(d, st.atime, st.mtime).catch(() => undefined);
        files++;
        sizeBytes += st.size;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, entries.length) }, () => worker()));
  return { files, sizeBytes };
}

async function fingerprintOf(files: WalkedFile[]): Promise<string> {
  const hash = crypto.createHash('sha256');
  const sorted = [...files].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  for (const f of sorted) {
    // Pass2 B22-L5: length-prefixed fields — bare concatenation let
    // different (rel, size, content) splits hash identically.
    hash.update(`${String(f.rel.length)}:${f.rel}:${String(f.size)}:`);
    try {
      // Stream the file through the hash instead of reading it whole
      // into memory (a 10 MB file per snapshot added up fast).
      await new Promise<void>((resolve, reject) => {
        const stream = createReadStream(f.abs);
        stream.on('data', (chunk: string | Buffer) => hash.update(chunk));
        stream.on('error', reject);
        stream.on('end', () => { resolve(); });
      });
    } catch { /* unreadable file — size + path still identify it */ }
    hash.update('\0');
  }
  return hash.digest('hex');
}

/** B14-M4: cheap unchanged-check fingerprint (rel+size+mtime). A
 * match means no file changed since the snapshot — no content hash
 * needed. A mismatch falls back to the full content fingerprint. */
async function cheapFingerprintOf(files: WalkedFile[]): Promise<string> {
  const hash = crypto.createHash('sha256');
  for (const f of [...files].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))) {
    hash.update(`${f.rel}\0${String(f.size)}\0${String(Math.round(f.mtimeMs))}\n`);
    // Pass3 C22-L5: rel+size+mtime alone trusted a same-size edit
    // with a restored mtime as "unchanged" and skipped the snapshot.
    // Small files (the common source file) are content-hashed too;
    // large files keep the cheap check and the full-fingerprint
    // fallback on mismatch.
    if (f.size <= 64 * 1024) {
      try { hash.update(await fs.readFile(f.abs)); } catch { /* unreadable — size+mtime still identify */ }
      hash.update('\0');
    }
  }
  return hash.digest('hex');
}

async function readMeta(sessionId: string, versionId: string): Promise<VersionMeta | null> {
  try {
    const raw = await fs.readFile(metaPath(sessionId, versionId), 'utf-8');
    const meta = JSON.parse(raw) as VersionMeta | null;
    if (!meta || typeof meta.createdAt !== 'number') return null;
    // Pass2 B22-M4: meta.id is attacker-writable file content — the
    // directory name is the id. Trusting meta.id let a crafted
    // `../<other>/<ver>` meta make prune delete a foreign checkpoint.
    return {
      id: versionId,
      // Pass3 C22-M7: meta numbers are attacker-writable file
      // content and were trusted for global pruning — a crafted
      // sizeBytes: 1e15 pruned every other project's versions, a
      // future createdAt never aged out. Clamp to what a real
      // snapshot can hold.
      createdAt: Number.isFinite(meta.createdAt)
        ? Math.min(Math.max(0, meta.createdAt), Date.now() + 5 * 60_000)
        : 0,
      label: typeof meta.label === 'string' ? meta.label.slice(0, 200) : '',
      files: typeof meta.files === 'number' && Number.isFinite(meta.files)
        ? Math.min(Math.max(0, Math.floor(meta.files)), MAX_SNAPSHOT_FILES) : 0,
      sizeBytes: typeof meta.sizeBytes === 'number' && Number.isFinite(meta.sizeBytes)
        ? Math.min(Math.max(0, Math.floor(meta.sizeBytes)), MAX_SNAPSHOT_BYTES) : 0,
      fingerprint: typeof meta.fingerprint === 'string' ? meta.fingerprint : '',
      ...(typeof meta.cheapFingerprint === 'string' ? { cheapFingerprint: meta.cheapFingerprint } : {}),
    };
  } catch {
    return null;
  }
}

/** All versions for a project, newest first. Unknown/corrupt entries are skipped. */
export async function listVersions(rawSessionId: string): Promise<ProjectVersion[]> {
  // Pass2 B01-H1/B22-C1: one id→dir mapping everywhere — the stem.
  const sessionId = projectDirStem(rawSessionId);
  const dir = sessionVersionsDir(sessionId);
  if (!isPathInside(VERSIONS_DIR, dir)) return [];
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return [];
  }
  const out: ProjectVersion[] = [];
  for (const name of entries) {
    if (!isSafeVersionId(name)) continue;
    const meta = await readMeta(sessionId, name);
    if (!meta) continue;
    const pub: ProjectVersion = {
      id: meta.id,
      createdAt: meta.createdAt,
      label: meta.label,
      files: meta.files,
      sizeBytes: meta.sizeBytes,
    };
    out.push(pub);
  }
  out.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1));
  return out;
}

async function pruneOldVersions(sessionId: string): Promise<void> {
  globalTotalsCache = null; // C14-M5 cache invalidation
  const versions = await listVersions(sessionId);
  const excess = versions.slice(MAX_VERSIONS_PER_PROJECT);
  for (const v of excess) {
    const dir = versionDir(sessionId, v.id);
    if (!isPathInside(VERSIONS_DIR, dir)) continue;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** MEM-L7: global versions budget — oldest-first pruning ACROSS all
 * projects until the total count and byte budgets hold. The per-project
 * cap (20) alone is unbounded: 50 busy projects hold 1,000 versions.
 * The version that triggered the prune (`keepSessionId`/`keepVersionId`)
 * is never deleted — the newest version always survives; older ones
 * pay. Best-effort: never throws. */
let globalTotalsCache: { count: number; bytes: number } | null = null;
export async function pruneGlobalVersions(keepSessionId?: string, keepVersionId?: string, opts?: { maxBytes?: number; maxCount?: number }): Promise<void> {
  // NOTE: no cache skip — totals cached from an earlier prune go
  // stale when versions appear outside createVersion (another
  // process, restore, manual copy); an explicit prune must judge
  // the disk as it is now. globalTotalsCache is kept updated below
  // for observability only.
  try {
    let sessions: string[];
    try {
      sessions = await fs.readdir(VERSIONS_DIR);
    } catch {
      return; // no versions dir yet
    }
    const all: Array<{ sessionId: string; id: string; createdAt: number; sizeBytes: number }> = [];
    for (const sessionId of sessions) {
      if (!isSafeVersionId(sessionId)) continue;
      for (const v of await listVersions(sessionId)) {
        all.push({ sessionId, id: v.id, createdAt: v.createdAt, sizeBytes: typeof v.sizeBytes === 'number' ? v.sizeBytes : 0 });
      }
    }
    let totalBytes = all.reduce((n, v) => n + v.sizeBytes, 0);
    globalTotalsCache = { count: all.length, bytes: totalBytes };
    // Oldest first (createdAt ascending; id breaks ties deterministically).
    // Iterate a snapshot — deleting from `all` mid-loop would skip entries.
    // Pass3 C28-M7: evict the triggering owner's own oldest
    // versions before other owners' — a churner rotating sessions
    // used to evict the site owner's history first.
    const keepOwner = keepSessionId ? getSessionOwner(keepSessionId) : null;
    const ownerRank = (sessionId: string): number => {
      if (!keepSessionId) return 0;
      if (sessionId === keepSessionId) return 0;
      return keepOwner !== null && getSessionOwner(sessionId) === keepOwner ? 0 : 1;
    };
    const sorted = [...all].sort((a, b) =>
      ownerRank(a.sessionId) - ownerRank(b.sessionId)
      || a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
    let remaining = all.length;
    let remainingBytes = totalBytes;
    const maxCount = opts?.maxCount ?? MAX_VERSIONS_GLOBAL;
    const maxBytes = opts?.maxBytes ?? MAX_VERSIONS_GLOBAL_BYTES;
    for (const v of sorted) {
      if (remaining <= maxCount && remainingBytes <= maxBytes) break;
      if (v.sessionId === keepSessionId && v.id === keepVersionId) continue;
      const dir = versionDir(v.sessionId, v.id);
      if (!isPathInside(VERSIONS_DIR, dir)) continue;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      remaining -= 1;
      remainingBytes -= v.sizeBytes;
    }
    globalTotalsCache = { count: remaining, bytes: remainingBytes };
  } catch {
    // Best-effort — a failed prune must never fail the turn.
  }
}

/**
 * Snapshot `projects/<sessionId>/` as a new version. Returns the version
 * (or the existing newest one when the content is unchanged), or null
 * when there is no project directory to snapshot. Never throws — a
 * failed snapshot must never fail the turn that triggered it.
 */
export async function createVersion(rawSessionId: string, labelText?: string): Promise<ProjectVersion | null> {
  // Pass2 B22-M9: serialise per project dir.
  return withProjectDirLock(rawSessionId, () => createVersionUnlocked(rawSessionId, labelText));
}

async function createVersionUnlocked(rawSessionId: string, labelText?: string): Promise<ProjectVersion | null> {
  const sessionId = projectDirStem(rawSessionId);
  try {
    const src = projectDir(sessionId);
    if (!isPathInside(PROJECTS_DIR, src)) return null;
    let st: import('fs').Stats;
    try {
      st = await fs.stat(src);
    } catch {
      return null; // no project dir yet — nothing to snapshot
    }
    if (!st.isDirectory()) return null;
    // R2P3-S22-M3: budgeted walk first — an over-budget project is
    // refused before fingerprinting or copying a single byte (the
    // outer catch turns the budget error into the usual null).
    const files = await walkDir(src, src, { entries: 0, files: 0, bytes: 0 });
    if (files.length === 0) return null;
    const cheapFingerprint = await cheapFingerprintOf(files);
    // C14-M5: unchanged check FIRST — the global prune scan ran on
    // every snapshot (even no-change) and could delete a version to
    // make room for a snapshot that was never created.
    const existing = await listVersions(sessionId);
    let fingerprint: string | null = null;
    if (existing.length > 0) {
      const newest = await readMeta(sessionId, existing[0].id);
      if (newest?.cheapFingerprint && newest.cheapFingerprint === cheapFingerprint) return existing[0];
      fingerprint = await fingerprintOf(files);
      if (newest && newest.fingerprint === fingerprint) return existing[0];
    }
    const incomingBytes = files.reduce((sum, f) => sum + f.size, 0);
    // Skip the global scan when cached totals + incoming are in budget.
    const cache = globalTotalsCache;
    if (!cache || cache.count + 1 > MAX_VERSIONS_GLOBAL || cache.bytes + incomingBytes > MAX_VERSIONS_GLOBAL_BYTES) {
      await pruneGlobalVersions(undefined, undefined, {
        maxBytes: Math.max(0, MAX_VERSIONS_GLOBAL_BYTES - incomingBytes),
        maxCount: Math.max(0, MAX_VERSIONS_GLOBAL - 1),
      }).catch(() => {});
    }
    // Pass3 C22-M7: the make-room global prune used to run BEFORE
    // the unchanged check — a no-op snapshot pruned other projects'
    // versions and then returned. It runs only once a real copy is
    // certain. Pass3 C28-M7: reserve the incoming bytes in-flight
    // first, so concurrent snapshots cannot all prune against the
    // same stale total and overshoot the global budget together.
    const incomingBytes = files.reduce((sum, f) => sum + f.size, 0);
    if (snapshotsInFlight >= MAX_CONCURRENT_SNAPSHOTS) return null;
    snapshotsInFlight += 1;
    snapshotReservedBytes += incomingBytes;
    try {
      return await copySnapshot(sessionId, src, cheapFingerprint, fingerprint, labelText);
    } finally {
      snapshotsInFlight -= 1;
      snapshotReservedBytes = Math.max(0, snapshotReservedBytes - incomingBytes);
    }
  } catch {
    return null;
  }
}

// Pass3 C28-M7: in-flight snapshot reservation (see createVersionUnlocked).
let snapshotsInFlight = 0;
let snapshotReservedBytes = 0;
const MAX_CONCURRENT_SNAPSHOTS = 4;

async function copySnapshot(
  sessionId: string,
  src: string,
  cheapFingerprint: string,
  fingerprint: string | null,
  labelText?: string,
): Promise<ProjectVersion | null> {
  // Charge the global budget BEFORE copying, including other
  // in-flight reservations (snapshotReservedBytes already counts
  // this snapshot's incomingBytes).
  await pruneGlobalVersions(sessionId, undefined, {
    maxBytes: Math.max(0, MAX_VERSIONS_GLOBAL_BYTES - snapshotReservedBytes),
    maxCount: Math.max(0, MAX_VERSIONS_GLOBAL - snapshotsInFlight),
  }).catch(() => {});
  let versionId = String(Date.now());
  // S22-L1: claim the directory atomically — the old stat-then-create
  // check-then-act let two same-millisecond snapshots both observe
  // the dir as free and copy into it concurrently, interleaving files
  // and overwriting each other's meta.json. mkdir without `recursive`
  // is exclusive: EEXIST means taken, anything else is a real error.
  await fs.mkdir(sessionVersionsDir(sessionId), { recursive: true });
  let dest: string;
  for (;;) {
    dest = versionDir(sessionId, versionId);
    if (!isPathInside(VERSIONS_DIR, dest)) return null;
    try {
      await fs.mkdir(dest);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
        versionId = String(Number(versionId) + 1);
        continue;
      }
      throw e;
    }
  }
  // R2P2-S22-L5: copy + fingerprint + meta are one unit — ANY
  // failure after the exclusive mkdir removes dest. The old code
  // only cleaned up a meta-write failure, so a copy failure left a
  // meta-less orphan dir no pruner ever removed.
  let meta: VersionMeta;
  try {
    await copyDirRecursive(src, dest, { entries: 0, files: 0, bytes: 0 });
    // S22-L2: fingerprint the COPIED snapshot, not the pre-copy walk —
    // the old code fingerprinted the first walk and stored it with the
    // second walk's bytes, so a file changed in between got a stored
    // fingerprint describing content that is not in the snapshot. The
    // file count and byte total come from the same snapshot walk, so
    // the meta describes exactly what is on disk.
    const snapshotFiles = await walkDir(dest, dest, { entries: 0, files: 0, bytes: 0 });
    const snapshotCheap = await cheapFingerprintOf(snapshotFiles);
    // B14-M4: snapshot cheap-fingerprint matches the source walk
    // (hardlink/utimes preserved mtimes) — the pre-copy content
    // fingerprint already describes it; no full re-hash. Only a
    // mismatch (file changed mid-copy) pays the content hash.
    const snapshotFingerprint = snapshotCheap === cheapFingerprint && fingerprint !== null
      ? fingerprint
      : await fingerprintOf(snapshotFiles);
    meta = {
      id: versionId,
      createdAt: Date.now(),
      label: labelFrom(labelText),
      files: snapshotFiles.length,
      sizeBytes: snapshotFiles.reduce((sum, f) => sum + f.size, 0),
      fingerprint: snapshotFingerprint,
      cheapFingerprint: snapshotCheap,
    };
    if (globalTotalsCache) {
      globalTotalsCache = { count: globalTotalsCache.count + 1, bytes: globalTotalsCache.bytes + meta.sizeBytes };
    }
    await atomicWriteFile(metaPath(sessionId, versionId), JSON.stringify(meta, null, 2));
  } catch (e) {
    await fs.rm(dest, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
  await pruneOldVersions(sessionId).catch(() => {});
  await pruneGlobalVersions(sessionId, versionId).catch(() => {});
  const pub: ProjectVersion = {
    id: meta.id,
    createdAt: meta.createdAt,
    label: meta.label,
    files: meta.files,
    sizeBytes: meta.sizeBytes,
  };
  return pub;
}


/** MEM-H1: collect the live entries a snapshot does NOT cover — the
 * entries the restore must preserve, not destroy. A snapshot skips
 * ignored dirs (node_modules, dist, .git, …), secret basenames and
 * files over MAX_FILE_BYTES, so a wholesale `rm` of the project dir
 * used to destroy them: .git history and >10 MB user assets are not
 * rebuildable, and even a live .env the user still needs was deleted
 * and never restored. This walk mirrors walkDir's skip rules exactly
 * (same predicate, same size cap) and returns the TOP-MOST excluded
 * entries (an excluded dir is one entry — its subtree moves as one).
 * Symlinks are excluded from snapshots too, so they are preserved
 * like any other uncovered entry. */
async function collectExcludedEntries(dir: string, base: string): Promise<string[]> {
  const out: string[] = [];
  let entries: import('fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const abs = path.join(dir, e.name);
    const rel = path.relative(base, abs);
    if (isSnapshotSkipped(e.name, rel)) {
      out.push(rel);
      continue;
    }
    if (e.isSymbolicLink()) {
      out.push(rel);
      continue;
    }
    if (e.isDirectory()) {
      out.push(...(await collectExcludedEntries(abs, base)));
    } else if (e.isFile()) {
      try {
        const st = await fs.stat(abs);
        if (st.size > MAX_FILE_BYTES) out.push(rel);
      } catch { /* unreadable — the restore's rm would drop it anyway; leave it to the snapshot */ }
    }
  }
  return out;
}

/**
 * Restore a snapshot over `projects/<sessionId>/`: the current state is
 * snapshotted first (so the restore itself can be undone), then the
 * project dir is replaced wholesale by the snapshot copy — files the
 * snapshot does not have do not linger. Returns the restored version,
 * or null when the session/version does not exist. Throws on bad ids.
 */
export async function restoreVersion(rawSessionId: string, versionId: string): Promise<ProjectVersion | null> {
  globalTotalsCache = null; // C14-M5
  // Pass2 B22-M9: serialise per project dir (the safety snapshot
  // below uses the unlocked create to avoid self-deadlock).
  return withProjectDirLock(rawSessionId, () => restoreVersionUnlocked(rawSessionId, versionId));
}

async function restoreVersionUnlocked(rawSessionId: string, versionId: string): Promise<ProjectVersion | null> {
  const sessionId = projectDirStem(rawSessionId);
  if (!isSafeVersionId(versionId)) {
    throw new Error('Invalid project or version id.');
  }
  const src = versionDir(sessionId, versionId);
  const dest = projectDir(sessionId);
  if (!isPathInside(VERSIONS_DIR, src) || !isPathInside(PROJECTS_DIR, dest)) {
    throw new Error('Invalid project or version id.');
  }
  const meta = await readMeta(sessionId, versionId);
  if (!meta) return null;
  try {
    await fs.stat(src);
  } catch {
    return null;
  }
  // Safety net first: snapshot the live state so this restore is undoable.
  await createVersionUnlocked(sessionId, 'ফেরানোর আগে সংরক্ষিত').catch(() => {});
  // MEM-H1: move the snapshot-excluded entries aside BEFORE the
  // wholesale rm, and move them back after the snapshot copy — the old
  // code deleted .git, node_modules, dist, >10 MB files and live secret
  // files outright, and the (same-exclusion) safety snapshot could not
  // bring them back. The keep dir is a sibling of the project dir (same
  // filesystem, so the moves are renames). If any move-aside fails, the
  // restore is ABORTED — a half-moved project must never meet the rm.
  const keepDir = path.join(PROJECTS_DIR, `.restore-keep-${sessionId}-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`);
  const kept: string[] = [];
  try {
    await fs.mkdir(keepDir, { recursive: true });
    const excluded = await collectExcludedEntries(dest, dest);
    for (const rel of excluded) {
      const from = path.join(dest, rel);
      const to = path.join(keepDir, rel);
      await fs.mkdir(path.dirname(to), { recursive: true });
      await fs.rename(from, to);
      kept.push(rel);
    }
  } catch (e) {
    // Move back whatever was already moved aside, then abort — the live
    // project is untouched and no data is lost.
    for (const rel of kept.reverse()) {
      try {
        await fs.mkdir(path.dirname(path.join(dest, rel)), { recursive: true });
        await fs.rename(path.join(keepDir, rel), path.join(dest, rel));
      } catch { /* best effort — the keep dir below names where it is */ }
    }
    // Never delete the keep dir while it still holds entries — a failed
    // move-back leaves live user data in it; log its path for recovery.
    try {
      const leftovers = await fs.readdir(keepDir);
      if (leftovers.length === 0) {
        await fs.rm(keepDir, { recursive: true, force: true }).catch(() => {});
      } else {
        console.error(`[versions] Restore of ${sessionId} aborted with ${String(leftovers.length)} preserved entries left in ${keepDir} — move them back by hand.`);
      }
    } catch { /* the keep dir is already gone */ }
    throw new Error(`Restore aborted: could not preserve the project's snapshot-excluded files (${e instanceof Error ? e.message : String(e)}). Nothing was changed.`);
  }
  // S22-M5: stage the snapshot copy in a temp sibling dir, then swap it
  // into place with renames — the old code deleted the live dir FIRST
  // and copied into it, so a copy failure mid-restore (disk full, a
  // file vanishing, permission error) left the live project
  // half-populated with no rollback. Now a copy failure leaves the live
  // project untouched, and a failed swap rolls the old dir back.
  const rand = `${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`;
  const tmpDir = path.join(PROJECTS_DIR, `.restore-tmp-${sessionId}-${rand}`);
  const backupDir = path.join(PROJECTS_DIR, `.restore-backup-${sessionId}-${rand}`);
  try {
    await fs.mkdir(tmpDir, { recursive: true });
    const entries = await fs.readdir(src, { withFileTypes: true });
    // Pass3 C22-H1: the restore staging copy was unbudgeted — a
    // crafted version dir could stage unbounded bytes. Same budget
    // as snapshot creation.
    const restoreBudget: SnapshotBudget = { entries: 0, files: 0, bytes: 0 };
    for (const e of entries) {
      if (e.name === META_FILENAME) continue;
      const s = path.join(src, e.name);
      const d = path.join(tmpDir, e.name);
      if (e.isDirectory()) {
        await copyDirRecursive(s, d, restoreBudget);
      } else if (e.isFile()) {
        const st = await fs.stat(s);
        chargeSnapshotEntry(restoreBudget);
        chargeSnapshotFile(restoreBudget, st.size);
        await fs.copyFile(s, d);
      }
    }
    // Swap: live -> backup, staged -> live. Same-filesystem renames,
    // so there is no half-restored window.
    // R2P2-S22-L6: the live dir may be missing entirely (deleted
    // project, wiped disk with versions surviving) — that is exactly
    // when restore matters most, so a missing dest skips the
    // live->backup rename and the staged dir renames straight in.
    const destExists = await fs.stat(dest).then(() => true).catch(() => false);
    if (destExists) await fs.rename(dest, backupDir);
    try {
      await fs.mkdir(PROJECTS_DIR, { recursive: true });
      await fs.rename(tmpDir, dest);
    } catch (swapErr) {
      // Roll the live dir back — the restore failed, the old state returns.
      if (destExists) await fs.rename(backupDir, dest).catch(() => {});
      throw swapErr;
    }
    // Move the preserved entries back (the snapshot cannot contain them
    // by construction, so there is nothing to overwrite).
    for (const rel of kept) {
      const from = path.join(keepDir, rel);
      const to = path.join(dest, rel);
      await fs.mkdir(path.dirname(to), { recursive: true });
      await fs.rename(from, to);
    }
    // Old live state no longer needed.
    await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
  } catch (e) {
    // Copy/swap failure: the live project was never touched (the copy
    // staged in tmpDir) or was rolled back above. Move the kept entries
    // back into it and clean up the staging dirs — but NEVER delete the
    // backup while the live dir is missing: it IS the live project.
    for (const rel of kept.reverse()) {
      try {
        await fs.mkdir(path.dirname(path.join(dest, rel)), { recursive: true });
        await fs.rename(path.join(keepDir, rel), path.join(dest, rel));
      } catch { /* best effort — the keep dir below names where it is */ }
    }
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    try {
      const destExists = await fs.stat(dest).then(() => true).catch(() => false);
      if (destExists) {
        await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
      } else if (await fs.stat(backupDir).then(() => true).catch(() => false)) {
        console.error(`[versions] Restore of ${sessionId} failed mid-swap — live project preserved in ${backupDir} — move it back by hand.`);
      }
      // else: the swap never started (the live dir was already missing
      // and no backup was made) — nothing to preserve, nothing to log.
    } catch { /* backup already gone */ }
    throw e;
  } finally {
    // The keep dir must be empty now; if a move-back failed, NEVER
    // delete it — it holds live user data. Log its path for recovery.
    try {
      const leftovers = await fs.readdir(keepDir);
      if (leftovers.length === 0) {
        await fs.rm(keepDir, { recursive: true, force: true });
      } else {
        console.error(`[versions] Restore of ${sessionId} left ${String(leftovers.length)} preserved entries in ${keepDir} — move them back by hand.`);
      }
    } catch { /* the keep dir is already gone */ }
  }
  const pub: ProjectVersion = {
    id: meta.id,
    createdAt: meta.createdAt,
    label: meta.label,
    files: meta.files,
    sizeBytes: meta.sizeBytes,
  };
  return pub;
}
