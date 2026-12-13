// Generated-image storage discipline, shared by generate_image
// (geminiService) and generate_image_pollinations (nexusTools).
//
// Pass1 A05-M8: generate_image buffered an unbounded download and
// wrote public/generated/<ImageName>.png for any pairing —
// same-name overwrite, no quota/TTL, symlinked dir not
// canonicalized. The pollinations path already had the right
// discipline (10 MB stream cap, content-type check, 500-file /
// 200 MB quota, 7-day TTL, session-scoped names); this module is
// that discipline, extracted so both tools share it.

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { canonicalizePath } from './pathSafety.ts';
import { generatedImageExtension } from './auditPass1Guards.ts';

export const MAX_GENERATED_IMAGE_BYTES = 10 * 1024 * 1024;
const GENERATED_TTL_MS = 7 * 24 * 3600_000;
const GENERATED_MAX_FILES = 500;
const GENERATED_MAX_TOTAL_BYTES = 200 * 1024 * 1024;

export const IMAGE_EXT_BY_CONTENT_TYPE: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

/** Stream a response body with a hard byte cap. Returns null when
 * the cap is crossed (the reader is cancelled, not drained). */
export async function readCappedImageBody(
  res: Response,
  maxBytes: number = MAX_GENERATED_IMAGE_BYTES,
): Promise<Buffer | null> {
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length > maxBytes ? null : buf;
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

/**
 * Save a generated image under public/generated/ with quota + TTL
 * pruning and a session-scoped unique filename (never a
 * caller-chosen exact name, so one pairing cannot overwrite
 * another's asset). The directory is canonicalized: a symlinked
 * public/generated escaping public/ is refused.
 */
export async function saveGeneratedImage(
  buf: Buffer,
  ext: string,
  opts?: { sessionId?: string; namePrefix?: string },
): Promise<{ fileName: string; url: string } | { error: string }> {
  if (buf.length > MAX_GENERATED_IMAGE_BYTES) {
    return { error: 'Generated image is over the 10 MB cap.' };
  }
  if (buf.length < 1024) {
    return { error: 'Generated image is empty or truncated. Try a different prompt.' };
  }
  // A22-M2: magic bytes must agree with the claimed extension —
  // provider Content-Type is not trusted.
  if (generatedImageExtension(buf) !== ext) {
    return { error: 'Generated image data is not a valid image of the claimed type.' };
  }
  const publicDir = path.resolve(process.cwd(), 'public');
  const dir = path.join(publicDir, 'generated');
  await fs.mkdir(dir, { recursive: true });
  const realDir = canonicalizePath(dir);
  const realPublic = canonicalizePath(publicDir);
  if (realDir !== realPublic && !realDir.startsWith(realPublic + path.sep)) {
    return { error: 'Generated-image directory resolves outside public/ — refusing to write through a symlink.' };
  }
  let totalBytes = 0;
  let fileCount = 0;
  for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
    const st = await fs.stat(path.join(dir, name)).catch(() => null);
    if (!st?.isFile()) continue;
    // A22-M2: TTL-prune only generated-shaped names — never another
    // session's (or a hand-placed) named asset.
    if (Date.now() - st.mtimeMs > GENERATED_TTL_MS && /-[0-9a-f]{8}-[0-9a-f-]{36}\.(?:png|jpg|webp|gif)$/i.test(name)) {
      await fs.unlink(path.join(dir, name)).catch(() => undefined);
      continue;
    }
    totalBytes += st.size;
    fileCount += 1;
  }
  if (fileCount >= GENERATED_MAX_FILES || totalBytes + buf.length > GENERATED_MAX_TOTAL_BYTES) {
    return { error: 'Generated-image storage is full right now — try again later.' };
  }
  const sessionTag = opts?.sessionId
    ? crypto.createHash('sha256').update(opts.sessionId).digest('hex').slice(0, 8)
    : 'shared';
  const prefix = (opts?.namePrefix || 'image').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40) || 'image';
  const fileName = `${prefix}-${sessionTag}-${crypto.randomUUID()}.${ext}`;
  await fs.writeFile(path.join(dir, fileName), buf);
  return { fileName, url: `/generated/${fileName}` };
}
