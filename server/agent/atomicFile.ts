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

export function atomicWriteFileSync(file: string, data: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${String(process.pid)}-${crypto.randomBytes(4).toString('hex')}`;
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  try {
    const dirFd = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  } catch { /* dir fsync unsupported on some platforms */ }
}

export async function atomicWriteFile(file: string, data: string | Buffer): Promise<void> {
  const fsp = await import('node:fs/promises');
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${String(process.pid)}-${crypto.randomBytes(4).toString('hex')}`;
  const handle = await fsp.open(tmp, 'w');
  try { await handle.writeFile(data); await handle.sync(); } finally { await handle.close(); }
  await fsp.rename(tmp, file);
}

/** Preserve a corrupt file as .corrupt-<ts>-<rand>, prune to newest
 * 3 backups for that file. Returns backup path or null. If preserve
 * fails, caller must NOT overwrite (M1). */
export function preserveCorruptFile(file: string): string | null {
  try {
    if (!fs.existsSync(file)) return null;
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
    preserveCorruptFile(file);
    throw err;
  }
  try { return JSON.parse(raw) as T; }
  catch (err) { preserveCorruptFile(file); throw err; }
}
