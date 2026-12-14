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
import { generatedImageExtension } from './auditPass1Guards.ts';
import { projectDirStem } from './sessionOwnership.ts';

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

export type GeneratedImageExt = 'png' | 'jpg' | 'webp' | 'gif';

/** Magic-byte sniff; returns null for anything that is not a real
 * png/jpeg/webp/gif (SVG/HTML masquerading as .png is refused). */
export function sniffImageExt(buf: Buffer): GeneratedImageExt | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length >= 6 && buf.toString('ascii', 0, 4) === 'GIF8') return 'gif';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return null;
}

/** Stream-capped body read; cancels the reader on overflow (A16-L7). */
export async function readBodyCapped(res: Response, cap = GENERATED_MAX_BYTES): Promise<Buffer> {
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > cap) throw new Error(`response over the ${String(Math.round(cap / 1024 / 1024))} MB cap`);
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > cap) {
      await reader.cancel().catch(() => {});
      throw new Error(`response over the ${String(Math.round(cap / 1024 / 1024))} MB cap`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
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
export function reserveGeneratedSlot(sessionTag: string): (() => void) | null {
  const total = [...inFlight.values()].reduce((a, b) => a + b, 0);
  if (total >= 4 || (inFlight.get(sessionTag) ?? 0) >= 2) return null;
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
  return sessionId
    ? crypto.createHash('sha256').update(sessionId).digest('hex').slice(0, 8)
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
  bytes: number;
  ext: GeneratedImageExt;
}

export async function saveGeneratedImage(
  buf: Buffer,
  opts?: { sessionId?: string | null; label?: string },
): Promise<SavedGeneratedImage>;
export async function saveGeneratedImage(
  buf: Buffer,
  claimedExt: string,
  opts?: { sessionId?: string | null; namePrefix?: string },
): Promise<SavedGeneratedImage | { error: string }>;
export async function saveGeneratedImage(
  buf: Buffer,
  optsOrExt: { sessionId?: string | null; label?: string } | string = {},
  maybeOpts: { sessionId?: string | null; namePrefix?: string } = {},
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

async function saveGeneratedImageChecked(
  buf: Buffer,
  claimedExt: string | null,
  opts: { sessionId?: string | null; label?: string; namePrefix?: string },
): Promise<SavedGeneratedImage> {
  const ext = sniffImageExt(buf);
  if (!ext || generatedImageExtension(buf) !== ext) {
    throw new Error('generated bytes are not a png/jpeg/webp/gif image');
  }
  if (claimedExt !== null && claimedExt !== ext) {
    throw new Error('Generated image data is not a valid image of the claimed type.');
  }
  if (buf.length < 1024) throw new Error('Generated image is empty or truncated. Try a different prompt.');
  if (buf.length > GENERATED_MAX_BYTES) throw new Error('generated image over the 10 MB cap');
  const tag = generatedSessionTag(opts.sessionId);
  const publicDir = path.resolve(process.cwd(), 'public');
  const dir = path.join(publicDir, 'generated');
  await fs.mkdir(dir, { recursive: true });
  // A05-M8: a symlinked public/generated escaping public/ is refused.
  const realDir = canonicalizePath(dir);
  const realPublic = canonicalizePath(publicDir);
  if (realDir !== realPublic && !realDir.startsWith(realPublic + path.sep)) {
    throw new Error('Generated-image directory resolves outside public/ — refusing to write through a symlink.');
  }
  let totalBytes = 0;
  let fileCount = 0;
  let sessionBytes = 0;
  let sessionCount = 0;
  for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
    const st = await fs.stat(path.join(dir, name)).catch(() => null);
    if (!st?.isFile()) continue;
    // A22-M2: TTL-prune only generated-shaped names — never another
    // session's (or a hand-placed) named asset.
    if (Date.now() - st.mtimeMs > TTL_MS && /-[0-9a-f]{8}-[0-9a-f-]{36}\.(?:png|jpg|webp|gif)$/i.test(name)) {
      await fs.unlink(path.join(dir, name)).catch(() => {});
      continue;
    }
    totalBytes += st.size;
    fileCount += 1;
    if (name.startsWith(`image-${tag}-`)) { sessionBytes += st.size; sessionCount += 1; }
  }
  if (fileCount >= GLOBAL_MAX_FILES || totalBytes + buf.length > GLOBAL_MAX_BYTES) {
    throw new Error('Generated-image storage is full right now — try again later.');
  }
  if (sessionCount >= SESSION_MAX_FILES || sessionBytes + buf.length > SESSION_MAX_BYTES) {
    throw new Error('This session has reached its generated-image limit — reuse an earlier image or start a new chat.');
  }
  const fileName = `image-${tag}-${crypto.randomUUID()}.${ext}`;
  await fs.writeFile(path.join(dir, fileName), buf);
  let projectPath: string | undefined;
  // Pass2 B01-H1: project copy lands in the stem dir.
  const sessionId = opts.sessionId ? projectDirStem(opts.sessionId) : '';
  if (sessionId) {
    try {
      const projDir = path.resolve(process.cwd(), 'projects', sessionId, 'generated');
      await fs.mkdir(projDir, { recursive: true });
      await fs.writeFile(path.join(projDir, fileName), buf);
      projectPath = `generated/${fileName}`;
    } catch { /* preview copy still works; project copy is best-effort */ }
  }
  return { fileName, imageUrl: `/generated/${fileName}`, url: `/generated/${fileName}`, projectPath, bytes: buf.length, ext };
}

/** Surrogate-safe prompt slice (A16-L2). */
export function slicePrompt(prompt: string, max: number): { text: string; truncated: boolean } {
  const chars = Array.from(prompt);
  if (chars.length <= max) return { text: prompt, truncated: false };
  return { text: chars.slice(0, max).join(''), truncated: true };
}
