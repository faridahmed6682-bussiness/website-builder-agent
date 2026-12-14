// Learning from mistakes — a server-side lessons file (lessons.md), same
// pattern as a developer's own lessons file. Every time a build fails and
// gets fixed, the error + the fix are recorded. The agent reads lessons.md
// at the start of every session and checks it before writing similar code,
// so the same mistake is not repeated.
//
// Recording is automatic: the verify-then-fix loop records a lesson whenever
// a repair round fixes a verification failure, and the reviewer pass records
// one whenever it finds + fixes an issue. The agent can also record one via
// the save_lesson tool. The file is plain text — the user can read and edit it.
import fs from 'fs/promises';
import path from 'path';
import { ownerKeyForPairing, pairingFileStem } from './sessionOwnership.ts';
import { scrubKeyMaterial } from './keyScrub.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
export const LESSONS_FILE = path.join(DATA_DIR, 'lessons.md');

/** R4 S06 F-04: per-pairing lessons file, mirroring memoryFileFor
 * (S18-H3 for memory.md). The owner keeps data/lessons.md; every other
 * pairing gets its own data/lessons-<pairing>.md, so one pairing can
 * never plant a crafted "lesson" that is then injected into the owner's
 * turns (the shared file was injected into EVERY prompt). A non-owner
 * turn is injected with the owner's lessons PLUS its own — never the
 * reverse. The owner's seed entries are NEVER copied into a second
 * pairing's file; a fresh per-pairing file starts from a short header. */
export function lessonsFileFor(ownerKey?: string): string {
  const owner = ownerKeyForPairing(ownerKey ?? null);
  if (!owner || owner === 'legacy') return LESSONS_FILE;
  return path.join(DATA_DIR, `lessons-${pairingFileStem(owner)}.md`);
}

const DEFAULT_LESSONS_OTHER = `# Lessons — mistakes this agent has made and fixed (plain text, editable).
# The agent reads this at the start of every session and checks it before
# writing similar code. New lessons are appended automatically when a build
# fails and gets fixed. Format: one dated entry per lesson (error + fix).
`;

const DEFAULT_LESSONS = `# Lessons — mistakes this agent has made and fixed (plain text, editable).
# The agent reads this at the start of every session and checks it before
# writing similar code. New lessons are appended automatically when a build
# fails and gets fixed. Format: one dated entry per lesson (error + fix).

## 2026-11-27 — Never present a broken build as done
- Error: the agent finished a build and said "done" while the live preview was still failing (blank page / JS error).
- Fix: after writing files, always run verify_live_preview (HTTP 200, HTML structure, inline-JS syntax, asset links). On failure, feed the error back and repair (max 3 rounds). If still failing, say so honestly in the final message — never claim success.

## 2026-11-27 — Model IDs must be verified live, never assumed
- Error: the chain used hardcoded free-model IDs (qwen3-coder-480b:free, deepseek-r1:free, llama-3.3-70b:free) that OpenRouter no longer serves free — calls failed with 404/model-not-found.
- Fix: fetch the live free list at boot and daily (FreeLLMAPI /v1/models + OpenRouter /v1/models :free). An ID enters a chain only after being verified present. Paid-only models (Argon, Neon, Carbon, Pro Preview) and retired models (3.7 Flash, 3.5 Flash) are blocklisted at discovery.

## 2026-11-27 — Tool outputs must be truncated, never dumped raw
- Error: full tool outputs (long file reads, search results) were fed back into the model, wasting context and hitting per-minute token limits.
- Fix: truncate every tool result to ~3000 chars (TOOL_RESULT_MAX_CHARS) and pass the model a short brief instead of raw dumps. The model reads only the files it needs.
`;

async function ensureDataDir(): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
}

async function readLessonsFile(file: string, seed: string, failOnUnreadable = false): Promise<string> {
  try {
    return await fs.readFile(file, 'utf-8');
  } catch (err: unknown) {
    // R2-P1-S17-L1: only ENOENT means "no file yet" (first boot) — the
    // old code treated ANY read error as "no file yet" and wrote the
    // seed over the live file, so a transient read failure (EMFILE,
    // EACCES) at turn start wiped up to 64 KB of learned lessons.
    // R2-P2-S17-L1: the Pass 1 fix renamed the file to
    // *.unreadable-<ts> and returned the seed — but the rename itself
    // took the live lessons out of service: the next read hit ENOENT,
    // wrote the seed as the new live file, and the orphaned backup was
    // never read back. The file now stays IN PLACE for the next
    // successful read; the seed is returned for this turn only. On the
    // record path (failOnUnreadable) the error is rethrown instead, so
    // recordLessonNow can never append onto the seed and rename it
    // over the unreadable live file.
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      console.error('[lessons] lessons file could not be read — leaving it in place for the next read, using defaults this turn:', err);
      if (failOnUnreadable) throw err;
      return seed;
    }
    await ensureDataDir();
    // R2-P3-S17-L5: the seed write is EXCLUSIVE ('wx') and this read
    // path runs outside recordLesson's save queue — a plain writeFile
    // delayed past a concurrent recordLessonNow (which seeded,
    // appended, and renamed its entry into place) truncated the file
    // back to the seed and silently deleted the recorded lesson.
    // With 'wx' the late seed fails with EEXIST instead; re-read and
    // return the file that appeared (it may already carry the lesson).
    try {
      await fs.writeFile(file, seed, { encoding: 'utf-8', flag: 'wx' });
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException)?.code === 'EEXIST') {
        try {
          return await fs.readFile(file, 'utf-8');
        } catch (readErr: unknown) {
          if (failOnUnreadable) throw readErr;
          return seed;
        }
      }
      console.error('[lessons] Failed to persist default lessons:', e);
    }
    return seed;
  }
}

/** Lessons for a turn: the owner's (legacy) lessons, plus the caller's
 * own file when the caller is a second pairing. A second pairing's
 * lessons are never injected into an owner turn. No argument (or
 * 'legacy') keeps the old behaviour — the legacy file only. */
export async function readLessons(ownerKey?: string): Promise<string> {
  const owner = ownerKeyForPairing(ownerKey ?? null);
  const base = await readLessonsFile(LESSONS_FILE, DEFAULT_LESSONS);
  if (!owner || owner === 'legacy') return base;
  const ownFile = lessonsFileFor(owner);
  let own = '';
  try {
    own = await fs.readFile(ownFile, 'utf-8');
  } catch {
    own = '';
  }
  if (!own.trim() || own.trim() === DEFAULT_LESSONS_OTHER.trim()) return base;
  return `${base}\n${own}`;
}

/** Append one lesson. Keeps the file bounded (~64 KB) by trimming the oldest entries.
 * The lesson lands in the caller's own file (ownerKey, default legacy) —
 * never in another pairing's file. */
/** R4 MEMORY F-11: saves serialised through one in-process promise
 * chain (the saveSecretsQueue / keyState saveQueue pattern) with a
 * unique tmp name per save — the old code used one pid-only tmp name
 * with no chain, so two concurrent recordLesson calls could read the
 * same current text, stringify/write in either order, and the older
 * snapshot won the rename (lost update). The whole read-compute-write
 * runs inside the chain, so a later call always reads the earlier
 * call's write. */
let saveQueue: Promise<void> = Promise.resolve();
/** B20-H6: shutdown flush. */
export async function flushLessonsWrites(): Promise<void> { await saveQueue.catch(() => undefined); }

export async function recordLesson(error: string, fix: string, context?: string, ownerKey?: string): Promise<void> {
  const task = saveQueue.then(() => recordLessonNow(error, fix, context, ownerKey));
  // The chain itself must never break on a failure — the caller still
  // sees the rejection via `task`, while the next save runs normally.
  // ERR-L4: log the failure anyway, like the secrets queue does.
  saveQueue = task.catch((e: unknown) => { console.error('[lessons] Failed to persist lesson:', e); });
  return task;
}

async function recordLessonNow(error: string, fix: string, context?: string, ownerKey?: string): Promise<void> {
  const owner = ownerKeyForPairing(ownerKey ?? null);
  const file = lessonsFileFor(owner);
  const seed = file === LESSONS_FILE ? DEFAULT_LESSONS : DEFAULT_LESSONS_OTHER;
  const e = scrubKeyMaterial((error || '').trim()).slice(0, 500);
  const f = scrubKeyMaterial((fix || '').trim()).slice(0, 500);
  if (!e || !f) return;
  const now = new Date();
  const stamp = now.toISOString().slice(0, 16).replace('T', ' ');
  const entry = `\n## ${stamp}${context ? ` — ${scrubKeyMaterial(context).slice(0, 80)}` : ''}\n- Error: ${e}\n- Fix: ${f}\n`;
  const current = await readLessonsFile(file, seed, true);
  // VER-L9: dedup on the full normalised `Error:` line — the old
  // 120-char substring match treated two different errors sharing a
  // 120-char prefix as the same lesson and dropped the second.
  if (current.includes(`- Error: ${e}\n`)) return; // same lesson already recorded
  let next = current + entry;
  if (next.length > 64 * 1024) {
    // Trim oldest lesson entries, keeping the header.
    const lines = next.split('\n');
    const headerEnd = lines.findIndex((l) => l.startsWith('## '));
    const body = lines.slice(headerEnd);
    while (body.join('\n').length > 56 * 1024 && body.length > 3) {
      const nextHeader = body.findIndex((l, i) => i > 0 && l.startsWith('## '));
      if (nextHeader === -1) break;
      body.splice(0, nextHeader);
    }
    next = [...lines.slice(0, headerEnd), ...body].join('\n');
  }
  // L4: atomic save — write to a tmp file and rename, so a crash mid-write
  // can never leave a half-written lessons.md behind. R4 F-11: unique tmp
  // name (pid + timestamp + random), like usage.ts — two concurrent saves
  // must never share one tmp path. The tmp sits beside the caller's own
  // lessons file (per-pairing), not the legacy file.
  const tmp = `${file}.tmp-${String(process.pid)}-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`;
  // VER-L9: a failed persist must be LOUD, not swallowed — the old
  // `.catch(() => {})` dropped lessons silently (a full disk or a
  // permissions fault looked like "no lessons yet").
  // Slice 17 M2: the old code caught the writeFile failure, logged it,
  // and fell through to the rename unconditionally — a partial write
  // (disk full / ENOSPC, the exact fault VER-L9 cites) was then
  // promoted over the live lessons.md, destroying up to 64 KB of
  // learned lessons while recordLesson returned normally. A failed
  // write now aborts BEFORE the rename (best-effort tmp cleanup) and
  // rethrows, so the caller sees the failure and the live file is
  // untouched. The saveQueue chain logs it and keeps running.
  try {
    await fs.writeFile(tmp, next, 'utf-8');
  } catch (err: unknown) {
    console.error('[lessons] Failed to persist lesson:', err instanceof Error ? err.message : String(err));
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
  // R2-P1-S17-L2: a failed rename must be LOUD like a failed write
  // (same VER-L9 / slice-17-M2 rule) — the old code caught it, logged
  // it, and returned normally, so recordLesson resolved, the
  // save_lesson tool reported success, and the lesson was silently
  // lost. Rethrow so the caller sees the rejection, and unlink the
  // orphaned tmp file (the write-failure path already does this) so
  // repeated rename failures do not accumulate lessons*.tmp-* files.
  try {
    await fs.rename(tmp, file);
  } catch (err: unknown) {
    console.error('[lessons] Failed to persist lesson:', err instanceof Error ? err.message : String(err));
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }

}
