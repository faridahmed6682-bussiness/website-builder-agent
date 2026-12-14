// Shared durable-file helpers (A20 H7/M1/L3/L4, A14-L4): atomic
// tmp+fsync+rename writes, size-capped sync reads, corrupt-file
// preservation with bounded backups, unique tmp names.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function readFileSyncCapped(file: string, maxBytes = 4 * 1024 * 1024): string {
  const st = fs.statSync(file);
  if (st.size > maxBytes) throw new Error(`file too large: ${path.basename(file)} (${String(st.size)} bytes)`);
  return fs.readFileSync(file, 'utf-8');
}

export function atomicWriteFileSync(file: string, data: string | Buffer, opts?: { mode?: number }): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${String(process.pid)}-${crypto.randomBytes(16).toString('hex')}`;
  try {
    const fd = fs.openSync(tmp, 'wx', opts?.mode ?? 0o666); // C20-L6 O_EXCL: no pre-planted symlink tmp
    try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    if (opts?.mode !== undefined) fs.chmodSync(tmp, opts.mode);
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    throw err;
  }
  try {
    const dirFd = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  } catch { /* dir fsync unsupported on some platforms */ }
}

export async function atomicWriteFile(file: string, data: string | Buffer, opts?: { mode?: number }): Promise<void> {
  const fsp = await import('node:fs/promises');
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${String(process.pid)}-${crypto.randomBytes(16).toString('hex')}`;
  try {
    const handle = await fsp.open(tmp, 'wx', opts?.mode ?? 0o666); // C20-L6 O_EXCL
    try { await handle.writeFile(data); await handle.sync(); } finally { await handle.close(); }
    // B20-M7: mode must land before the rename (a restored secret file
    // was world-readable 0644); dir fsync so the rename itself is
    // durable; tmp unlinked on any failure instead of orphaned.
    if (opts?.mode !== undefined) await fsp.chmod(tmp, opts.mode);
    await fsp.rename(tmp, file);
    try {
      const dir = await fsp.open(path.dirname(file), 'r');
      try { await dir.sync(); } finally { await dir.close(); }
    } catch { /* dir fsync unsupported on some platforms */ }
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

/** B14-L2: ranged head read — sniff only the first `maxBytes`
 * instead of buffering a whole (possibly multi-MB) file to slice it.
 * Returns '' on any error when `fallbackEmpty` (default true). */
export async function readFileHead(file: string, maxBytes: number): Promise<string> {
  const fsp = await import('node:fs/promises');
  let handle: Awaited<ReturnType<typeof fsp.open>> | null = null;
  try {
    handle = await fsp.open(file, 'r');
    const buf = Buffer.alloc(Math.max(0, maxBytes));
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    return buf.toString('utf-8', 0, bytesRead);
  } catch {
    return '';
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Preserve a corrupt file as .corrupt-<ts>-<rand>, prune to newest
 * 3 backups for that file. Returns backup path or null. If preserve
 * fails, caller must NOT overwrite (M1). */
export function preserveCorruptFile(file: string): string | null {
  try {
    // Only a regular file can be corrupt JSON — a directory at the
    // path is a persist obstacle that must stay put (moving it aside
    // silently turned a failed save into a successful one).
    if (!fs.statSync(file).isFile()) return null;
    const backup = `${file}.corrupt-${String(Date.now())}-${crypto.randomBytes(3).toString('hex')}`;
    fs.renameSync(file, backup);
    pruneCorruptBackups(file, 3);
    return backup;
  } catch { return null; }
}

export function pruneCorruptBackups(file: string, keep = 3): void {
  try {
    const dir = path.dirname(file); const base = path.basename(file);
    const backups = fs.readdirSync(dir)
      .filter((n) => n.startsWith(`${base}.corrupt-`))
      .sort().reverse();
    for (const old of backups.slice(keep)) {
      try { fs.unlinkSync(path.join(dir, old)); } catch { /* ignore */ }
    }
    // Sweep orphaned tmp files for this file older than 1h (L4).
    for (const n of fs.readdirSync(dir)) {
      if (!n.startsWith(`${base}.tmp-`)) continue;
      const p = path.join(dir, n);
      try { if (Date.now() - fs.statSync(p).mtimeMs > 3_600_000) fs.unlinkSync(p); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

/** Load JSON with cap + preserve-or-refuse. Returns parsed or null
 * (missing). Throws on corrupt/unreadable after preserving, so
 * callers fail closed instead of overwriting the only copy. */
export function loadJsonFilePreserving<T>(file: string, maxBytes = 4 * 1024 * 1024): T | null {
  let raw: string;
  try { raw = readFileSyncCapped(file, maxBytes); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    // C20-L6: an over-cap but possibly VALID file is not corrupt —
    // preserving (renaming) it away stranded the real data in a
    // backup nobody reads while callers created a fresh store.
    if (err instanceof Error && err.message.startsWith('file too large:')) throw err;
    preserveCorruptFile(file);
    throw err;
  }
  try { return JSON.parse(raw) as T; }
  catch (err) { preserveCorruptFile(file); throw err; }
}
