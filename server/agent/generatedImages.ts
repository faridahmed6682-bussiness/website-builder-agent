// Pass1 A16: one shared generated-image store for both generators
// (Pollinations + FreeLLMAPI). Bounded reads, magic-byte verification,
// UUID names, global + per-session quota with in-flight reservation,
// TTL prune of the public copy, and a project copy so built sites keep
// working after deploy/export/TTL (the public /generated URL is only
// a same-origin preview convenience).
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { canonicalizePath } from './pathSafety.ts';
import { projectDirStem } from './sessionOwnership.ts';
import { generatedImageExtension, imageDimensionsFromHeader, MAX_GENERATED_IMAGE_PIXELS } from './auditPass1Guards.ts';

export const GENERATED_MAX_BYTES = 10 * 1024 * 1024;
/** A05-M8 name for the same cap (both generators share one store). */
// B30-L3: one name only (GENERATED_MAX_BYTES); the duplicate alias was removed.
export const IMAGE_EXT_BY_CONTENT_TYPE: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};
const GLOBAL_MAX_FILES = 500;
const GLOBAL_MAX_BYTES = 200 * 1024 * 1024;
const SESSION_MAX_FILES = 50;
const SESSION_MAX_BYTES = 40 * 1024 * 1024;
const TTL_MS = 7 * 24 * 3600_000;
// Pass2 B16-H1: owner-reserved partition — non-owner (free visitor)
// images may use at most this much of the store, so rotating
// session ids can never fill the owner's share. Identity tag is
// hashed from pairing/uid (not the rotatable session id) and a
// per-identity 24h cap bounds free generation rate.
const NON_OWNER_MAX_FILES = 300;
const NON_OWNER_MAX_BYTES = 120 * 1024 * 1024;
const NON_OWNER_DAILY_MAX = 20;
const GENERATED_NAME_RE = /^image-(?:([of])-)?([0-9a-f]{16}|[0-9a-f]{8}|shared)-[0-9a-f-]{36}\.(?:png|jpg|webp|gif)$/i;
// Pass3 C22-M5: new names carry NO identity tag (the 8-hex tag was a
// stable correlator in every public URL); ownership/quota metadata
// lives in a sidecar index under data/ (deny-listed basename, never
// served). Legacy tagged names still parse for quota/TTL.
const GENERATED_NEW_NAME_RE = /^image-[0-9a-f-]{36}\.(?:png|jpg|webp|gif)$/i;
interface GeneratedIndexEntry { tag: string; owner: boolean; at: number }
const GENERATED_INDEX_PATH = path.resolve(process.cwd(), 'data', 'generated-index.json');
async function loadGeneratedIndex(): Promise<Record<string, GeneratedIndexEntry>> {
  try {
    const raw = JSON.parse(await fs.readFile(GENERATED_INDEX_PATH, 'utf-8')) as unknown;
    if (!raw || typeof raw !== 'object') return {};
    const out: Record<string, GeneratedIndexEntry> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const e = v as Partial<GeneratedIndexEntry>;
      if (typeof e?.tag === 'string' && typeof e?.at === 'number') {
        out[k] = { tag: e.tag, owner: e.owner === true, at: e.at };
      }
    }
    return out;
  } catch { return {}; }
}
async function saveGeneratedIndex(index: Record<string, GeneratedIndexEntry>): Promise<void> {
  const entries = Object.entries(index).sort((a, b) => b[1].at - a[1].at).slice(0, 2000);
  await fs.mkdir(path.dirname(GENERATED_INDEX_PATH), { recursive: true }).catch(() => {});
  await fs.writeFile(GENERATED_INDEX_PATH, JSON.stringify(Object.fromEntries(entries))).catch(() => {});
}

export type GeneratedImageExt = 'png' | 'jpg' | 'webp' | 'gif';

/** Magic-byte sniff; returns null for anything that is not a real
 * png/jpeg/webp/gif (SVG/HTML masquerading as .png is refused). */
export function sniffImageExt(buf: Buffer): GeneratedImageExt | null {
  const ext = generatedImageExtension(buf);
  return ext === 'png' || ext === 'jpg' || ext === 'webp' || ext === 'gif' ? ext : null;
}

/** Stream-capped body read; cancels the reader on overflow (A16-L7). */
export async function readBodyCapped(res: Response, cap = GENERATED_MAX_BYTES): Promise<Buffer> {
  const overCap = (): Error => new Error(`response over the ${String(Math.round(cap / 1024 / 1024))} MB cap`);
  if (!res.body) {
    // B16-L5: refuse up front when the declared length is over cap;
    // a body-less response with no length is read once and checked
    // (fetch always provides a stream for real network bodies).
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > cap) throw overCap();
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > cap) throw overCap();
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (bytes + value.byteLength > cap) {
      await reader.cancel().catch(() => {});
      throw overCap();
    }
    // View, not copy — Buffer.concat below makes the single copy.
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    bytes += value.byteLength;
  }
  return Buffer.concat(chunks, bytes);
}

/** A05-M8 capped read: null (not a throw) when the cap is crossed. */
export async function readCappedImageBody(
  res: Response,
  maxBytes: number = GENERATED_MAX_BYTES,
): Promise<Buffer | null> {
  try {
    return await readBodyCapped(res, maxBytes);
  } catch {
    return null;
  }
}

// In-flight reservations (A16-M1): concurrent calls reserve a slot
// before fetching, so check-then-write cannot overshoot the quotas.
const inFlight = new Map<string, number>();
export function reserveGeneratedSlot(sessionTag: string, owner = false): (() => void) | null {
  const total = [...inFlight.values()].reduce((a, b) => a + b, 0);
  // B16-H1 fairness: non-owners may hold at most 3 of 4 slots, so
  // the owner always has a lane.
  if (total >= 4 || (!owner && total >= 3) || (inFlight.get(sessionTag) ?? 0) >= 2) return null;
  inFlight.set(sessionTag, (inFlight.get(sessionTag) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const n = (inFlight.get(sessionTag) ?? 1) - 1;
    if (n <= 0) inFlight.delete(sessionTag); else inFlight.set(sessionTag, n);
  };
}

export function generatedSessionTag(sessionId?: string | null): string {
  // C16-L5: 16 hex chars (64-bit) — 8 hex collided at ~65k identities.
  return sessionId
    ? crypto.createHash('sha256').update(sessionId).digest('hex').slice(0, 16)
    : 'shared';
}

export interface SavedGeneratedImage {
  fileName: string;
  imageUrl: string;
  /** A05-M8 alias of imageUrl. */
  url: string;
  /** Project-relative copy (generated/<file>) when a session project
   * exists — reference THIS from built sites; it survives deploy. */
  projectPath?: string;
  /** C16-L5: set when the project copy failed (preview still works). */
  projectCopyError?: string;
  bytes: number;
  ext: GeneratedImageExt;
}

export async function saveGeneratedImage(
  buf: Buffer,
  opts?: { sessionId?: string | null; label?: string; owner?: boolean; identityKey?: string | null },
): Promise<SavedGeneratedImage>;
export async function saveGeneratedImage(
  buf: Buffer,
  claimedExt: string,
  opts?: { sessionId?: string | null; namePrefix?: string; owner?: boolean; identityKey?: string | null },
): Promise<SavedGeneratedImage | { error: string }>;
export async function saveGeneratedImage(
  buf: Buffer,
  optsOrExt: { sessionId?: string | null; label?: string; owner?: boolean; identityKey?: string | null } | string = {},
  maybeOpts: { sessionId?: string | null; namePrefix?: string; owner?: boolean; identityKey?: string | null } = {},
): Promise<SavedGeneratedImage | { error: string }> {
  // A05-M8 call shape (buf, claimedExt, opts) reports failures as
  // { error }; the A16 shape (buf, opts) throws. Both share the
  // checks below: magic bytes must agree with any claimed ext
  // (A22-M2), quota/TTL, canonicalized dir, UUID name.
  const claimedExt = typeof optsOrExt === 'string' ? optsOrExt : null;
  const opts = typeof optsOrExt === 'string' ? maybeOpts : optsOrExt;
  try {
    return await saveGeneratedImageChecked(buf, claimedExt, opts);
  } catch (err) {
    if (claimedExt === null) throw err;
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

// Pass2 B16-M3: saves are serialised — quota scan + write is one
// critical section, so concurrent saves cannot overshoot.
let saveChain: Promise<unknown> = Promise.resolve();
function withSaveLock<T>(fn: () => Promise<T>): Promise<T> {
  const task = saveChain.then(fn, fn);
  saveChain = task.catch(() => undefined);
  return task;
}

interface StoreCounts {
  totalFiles: number; totalBytes: number;
  nonOwnerFiles: number; nonOwnerBytes: number;
  identityNames: Set<string>; identityNameBytes: Map<string, number>;
  entriesScanned: number;
}

/** Scan one generated dir. C16-H2: ONLY generated-shaped names count
 * toward image quotas — junk a visitor writes into generated/ is the
 * project disk quota's problem and can no longer poison the owner
 * reserve forever. C16-M1: TTL prune applies to the PUBLIC copy
 * only; project copies belong to built sites and must survive.
 * C16-M6: lstat + skip symlinks, never delete through one.
 * C16-M2: entry budget across the whole scan; junk names are skipped
 * by name (no stat), so a 50k-junk dir is a readdir, not 50k stats.
 * Pass3 merge: C22-M5 no-tag names resolve owner/tag via the sidecar
 * index; legacy tagged names still parse. */
const SCAN_ENTRY_BUDGET = 200_000;
async function scanGeneratedDir(
  dir: string, tag: string, counts: StoreCounts,
  index: Record<string, GeneratedIndexEntry>, opts: { pruneTtl: boolean },
): Promise<void> {
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  for (const name of names) {
    counts.entriesScanned += 1;
    if (counts.entriesScanned > SCAN_ENTRY_BUDGET) return;
    const m = GENERATED_NAME_RE.exec(name);
    if (!m && !GENERATED_NEW_NAME_RE.test(name)) continue;
    const st = await fs.lstat(path.join(dir, name)).catch(() => null);
    if (!st?.isFile() || st.isSymbolicLink()) continue;
    if (opts.pruneTtl && Date.now() - st.mtimeMs > TTL_MS) {
      await fs.unlink(path.join(dir, name)).catch(() => {});
      continue;
    }
    counts.totalFiles += 1;
    counts.totalBytes += st.size;
    const indexed = index[name];
    const isOwnerFile = indexed ? indexed.owner : m?.[1] === 'o';
    if (!isOwnerFile) { counts.nonOwnerFiles += 1; counts.nonOwnerBytes += st.size; }
    const fileTag = indexed?.tag ?? m?.[2];
    if (fileTag === tag) {
      // C16-M3: identity caps count IMAGES (unique names), not files
      // x copies — deleting a project copy no longer halves the cap.
      counts.identityNames.add(name);
      counts.identityNameBytes.set(name, Math.max(counts.identityNameBytes.get(name) ?? 0, st.size));
    }
  }
}

/** C16-M3: persisted per-identity daily counter — increment on save,
 * never decrement on delete, so delete-and-regenerate cannot reset
 * the 20/day free cap. Stored under data/ (cwd-relative like the
 * store itself); corrupt/missing file reads as empty. */
interface DailyCounters { [tag: string]: { day: string; count: number } }
function dailyCounterPath(): string {
  return path.resolve(process.cwd(), 'data', 'image-daily-counters.json');
}
async function readDailyCounters(): Promise<DailyCounters> {
  try {
    const parsed = JSON.parse(await fs.readFile(dailyCounterPath(), 'utf-8')) as unknown;
    return parsed && typeof parsed === 'object' ? parsed as DailyCounters : {};
  } catch { return {}; }
}
async function bumpDailyCounter(tag: string): Promise<void> {
  const day = new Date().toISOString().slice(0, 10);
  const counters = await readDailyCounters();
  const cur = counters[tag];
  counters[tag] = { day, count: cur && cur.day === day ? cur.count + 1 : 1 };
  for (const [k, v] of Object.entries(counters)) if (v.day !== day) delete counters[k];
  await fs.mkdir(path.dirname(dailyCounterPath()), { recursive: true }).catch(() => {});
  const tmp = `${dailyCounterPath()}.tmp-${crypto.randomUUID()}`;
  await fs.writeFile(tmp, JSON.stringify(counters)).then(() => fs.rename(tmp, dailyCounterPath()))
    .catch(() => fs.unlink(tmp).catch(() => {}));
}
async function dailyCountFor(tag: string): Promise<number> {
  const day = new Date().toISOString().slice(0, 10);
  const cur = (await readDailyCounters())[tag];
  return cur && cur.day === day ? cur.count : 0;
}

async function saveGeneratedImageChecked(
  buf: Buffer,
  claimedExt: string | null,
  opts: { sessionId?: string | null; label?: string; namePrefix?: string; owner?: boolean; identityKey?: string | null },
): Promise<SavedGeneratedImage> {
  const ext = sniffImageExt(buf);
  if (!ext || generatedImageExtension(buf) !== ext) {
    throw new Error('generated bytes are not a png/jpeg/webp/gif image');
  }
  if (claimedExt !== null && claimedExt !== ext) {
    throw new Error('Generated image data is not a valid image of the claimed type.');
  }
  if (buf.length > GENERATED_MAX_BYTES) throw new Error('generated image over the 10 MB cap');
  // C16-M4: pixel cap for generated images too — a flat 30000x30000
  // PNG under 10 MB must not reach a phone browser. Unparseable
  // dimensions fail closed.
  const dims = imageDimensionsFromHeader(buf);
  if (!dims || dims.width <= 0 || dims.height <= 0
    || dims.width * dims.height > MAX_GENERATED_IMAGE_PIXELS) {
    throw new Error('generated image dimensions are too large or unreadable — try a different prompt.');
  }
  const owner = opts.owner === true;
  const tag = generatedSessionTag(opts.identityKey || opts.sessionId);
  return withSaveLock(async () => {
    const publicDir = path.resolve(process.cwd(), 'public');
    const dir = path.join(publicDir, 'generated');
    await fs.mkdir(dir, { recursive: true });
    const realDir = canonicalizePath(dir);
    const realPublic = canonicalizePath(publicDir);
    if (realDir !== realPublic && !realDir.startsWith(realPublic + path.sep)) {
      throw new Error('Generated-image directory resolves outside public/ — refusing to write through a symlink.');
    }
    const counts: StoreCounts = {
      totalFiles: 0, totalBytes: 0, nonOwnerFiles: 0, nonOwnerBytes: 0,
      identityNames: new Set(), identityNameBytes: new Map(), entriesScanned: 0,
    };
    const index = await loadGeneratedIndex();
    await scanGeneratedDir(dir, tag, counts, index, { pruneTtl: true });
    // Project copies count toward disk quotas but are NOT TTL-pruned
    // (C16-M1). C16-M2: scan ALL project dirs within the entry
    // budget; stop early once already over the global cap.
    const projectsDir = path.resolve(process.cwd(), 'projects');
    const projectNames = await fs.readdir(projectsDir).catch(() => [] as string[]);
    for (const proj of projectNames) {
      if (counts.entriesScanned > SCAN_ENTRY_BUDGET) break;
      if (counts.totalFiles > GLOBAL_MAX_FILES || counts.totalBytes > GLOBAL_MAX_BYTES) break;
      const projGen = path.join(projectsDir, proj, 'generated');
      // C16-M6: never scan through a symlinked generated/ dir.
      const lst = await fs.lstat(projGen).catch(() => null);
      if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) continue;
      await scanGeneratedDir(projGen, tag, counts, index, { pruneTtl: false });
    }
    // The new image lands twice (public + project) when a session
    // exists — account for both copies up front.
    const copies = opts.sessionId ? 2 : 1;
    if (counts.totalFiles + copies > GLOBAL_MAX_FILES
      || counts.totalBytes + buf.length * copies > GLOBAL_MAX_BYTES) {
      throw new Error('Generated-image storage is full right now — try again later.');
    }
    if (!owner && (counts.nonOwnerFiles + copies > NON_OWNER_MAX_FILES
      || counts.nonOwnerBytes + buf.length * copies > NON_OWNER_MAX_BYTES)) {
      throw new Error('Free image storage is full right now — try again later. (The owner reserve is protected.)');
    }
    if (!owner && await dailyCountFor(tag) >= NON_OWNER_DAILY_MAX) {
      throw new Error('আজকের ফ্রি ছবির সীমা শেষ — কাল আবার চেষ্টা করুন। (Daily free-image limit reached — try again tomorrow.)');
    }
    const identityBytes = [...counts.identityNameBytes.values()].reduce((a, b) => a + b, 0);
    if (counts.identityNames.size + 1 > SESSION_MAX_FILES
      || identityBytes + buf.length > SESSION_MAX_BYTES) {
      throw new Error('This session has reached its generated-image limit — reuse an earlier image or start a new chat.');
    }
    // C22-M5: no identity tag in the public name; index carries it.
    const fileName = `image-${crypto.randomUUID()}.${ext}`;
    // C16-L5: temp + rename; a disk-full partial never lands counted.
    const tmpPath = path.join(dir, `.tmp-${crypto.randomUUID()}`);
    try {
      await fs.writeFile(tmpPath, buf);
      await fs.rename(tmpPath, path.join(dir, fileName));
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => {});
      throw err;
    }
    index[fileName] = { tag, owner, at: Date.now() };
    await saveGeneratedIndex(index);
    if (!owner) await bumpDailyCounter(tag);
    let projectPath: string | undefined;
    let projectCopyError: string | undefined;
    if (opts.sessionId) {
      try {
        // B16-L4: same stem rule as every other project dir.
        const projBase = path.resolve(process.cwd(), 'projects', projectDirStem(opts.sessionId));
        const projDir = path.join(projBase, 'generated');
        await fs.mkdir(projDir, { recursive: true });
        // C16-M6: canonical confinement for the project copy too.
        const realProjDir = canonicalizePath(projDir);
        const realProjBase = canonicalizePath(projBase);
        if (realProjDir !== realProjBase && !realProjDir.startsWith(realProjBase + path.sep)) {
          throw new Error('project generated/ resolves outside the project — refusing to write through a symlink');
        }
        const projTmp = path.join(projDir, `.tmp-${crypto.randomUUID()}`);
        try {
          await fs.writeFile(projTmp, buf);
          await fs.rename(projTmp, path.join(projDir, fileName));
        } catch (err) {
          await fs.unlink(projTmp).catch(() => {});
          throw err;
        }
        projectPath = `generated/${fileName}`;
      } catch (err) {
        projectCopyError = err instanceof Error ? err.message : String(err);
      }
    }
    return {
      fileName, imageUrl: `/generated/${fileName}`, url: `/generated/${fileName}`,
      projectPath, ...(projectCopyError ? { projectCopyError } : {}),
      bytes: buf.length, ext,
    };
  });
}

/** Surrogate-safe prompt slice (A16-L2). */
export function slicePrompt(prompt: string, max: number): { text: string; truncated: boolean } {
  const chars = Array.from(prompt);
  if (chars.length <= max) return { text: prompt, truncated: false };
  return { text: chars.slice(0, max).join(''), truncated: true };
}
