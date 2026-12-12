// Streaming ZIP writer (R3 MEMORY M1).
//
// The backup / project-download endpoints used to build the whole archive
// with AdmZip (`zip.toBuffer()`): every file's Buffer plus a final copy of
// the archive, transient ≈ 2× the archived bytes in one request, with no
// total cap — a single click could spike the process over Render Free's
// 512 MB and get it killed mid-response.
//
// This writer streams instead: one file at a time is read, deflated and
// written to the response, so peak extra memory is one file (bounded by
// ZIP_ENTRY_MAX_BYTES) instead of the whole archive. The central directory
// is kept in memory (46 + name bytes per file — ~100 B/file), and the
// archive is valid ZIP (deflate, UTF-8 names) readable by any unzipper,
// including AdmZip (the test proves the round-trip).
//
// No new dependency: raw deflate comes from node:zlib, CRC-32 is a small
// table implementation below. Nothing here needs the precompile bundle to
// do anything special — node builtins only, no dynamic imports.

import fs from 'node:fs/promises';
import { deflateRawSync } from 'node:zlib';

/** One file inside a streamed archive is at most this big — larger files
 * are skipped (and listed in the archive's `_skipped-large-files.txt`
 * entry) instead of blowing the per-file memory bound. Matches the
 * 5 MB per-file cap the backup path already had; the whole-workspace
 * download had no per-file cap at all before this. */
export const ZIP_ENTRY_MAX_BYTES = 5 * 1024 * 1024;

/** R4 MEMORY F-07: the archive is capped by ENTRY COUNT as well as by
 * per-file size. The central directory holds ~100 B per file with no
 * cap before this, and the callers' `skipped[]` path lists grew with
 * it — a workspace with 100k files held ~10 MB of central directory +
 * readdir arrays for the whole download. 20k entries is far past any
 * built project (tens to low hundreds of files); past it, further
 * files are reported as skipped (same `_skipped-large-files.txt`
 * mechanism as oversized files) instead of being added. */
export const ZIP_MAX_ENTRIES = 20_000;
/** The `_skipped-large-files.txt` entry itself is capped at this many
 * paths — past it the list is truncated with a note, so the entry
 * buffer (built whole by the caller) stays small. */
export const ZIP_MAX_SKIPPED_LISTED = 1000;

/** RAM S13 (R11 F3): bounded collector for skipped paths. Callers used
 * to push every skipped path into a plain string[] — a 100k-file tree
 * past the entry cap held 100k path strings for the whole download,
 * sliced to ZIP_MAX_SKIPPED_LISTED only when the list was rendered.
 * This keeps at most that many paths and merely COUNTS the rest, so
 * the truncation note still names the exact omitted total. */
export class SkippedList {
  private listed: string[] = [];
  private total = 0;
  private walkStopped = false;

  push(skippedPath: string): void {
    this.total += 1;
    if (this.listed.length < ZIP_MAX_SKIPPED_LISTED) this.listed.push(skippedPath);
  }

  /** Total skipped paths seen, listed or not. */
  get length(): number {
    return this.total;
  }

  /** True once the stored list is full (further pushes only count). */
  get isCapped(): boolean {
    return this.listed.length >= ZIP_MAX_SKIPPED_LISTED;
  }

  /** The stored paths (at most ZIP_MAX_SKIPPED_LISTED). */
  get paths(): readonly string[] {
    return this.listed;
  }

  /** Mark that a walker stopped descending because BOTH the archive
   * entry cap and this list's cap were hit — the total is then a
   * lower bound, and the rendered note must say so. */
  markWalkStopped(): void {
    this.walkStopped = true;
  }

  get wasWalkStopped(): boolean {
    return this.walkStopped;
  }
}

/** Extensions whose payloads are already compressed: deflating them
 * burns event-loop CPU and allocates a compressed copy only to store
 * the raw bytes anyway when it fails to shrink (R11 F3). Such entries
 * are stored raw (method 0), which every unzipper reads. */
const STORED_RAW_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'heic', 'heif',
  'mp4', 'm4v', 'webm', 'mov', 'mp3', 'm4a', 'aac', 'ogg', 'opus', 'flac',
  'zip', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'zst', 'br',
  'pdf', 'woff', 'woff2',
  'jar', 'war', 'ear', 'apk', 'epub', 'docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp',
]);

/** True when an entry name should be stored raw instead of deflated. */
export function isStoredRawZipName(name: string): boolean {
  const base = name.split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return false;
  return STORED_RAW_EXTENSIONS.has(base.slice(dot + 1).toLowerCase());
}

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** Standard CRC-32 (IEEE) over a Buffer. */
export function zipCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    const byte = buf[i] ?? 0;
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(d: Date): { time: number; date: number } {
  const time =
    ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | (Math.floor(d.getSeconds() / 2) & 0x1f);
  const date =
    (((d.getFullYear() - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0xf) << 5) | (d.getDate() & 0x1f);
  return { time, date };
}

/** True when the output stream is already torn down. `destroyed`
 * is not on the NodeJS.WritableStream type, but every real Writable
 * (Express res, file stream, PassThrough) exposes it. */
function isStreamDestroyed(out: NodeJS.WritableStream): boolean {
  return (out as { destroyed?: unknown }).destroyed === true;
}

interface CentralEntry {
  name: Buffer;
  crc: number;
  compSize: number;
  uncompSize: number;
  method: number;
  time: number;
  date: number;
  offset: number;
  /** R2-P2-S13-L11: unix mode in the high 16 bits (exec bit survives). */
  externalAttributes: number;
}

export type ZipAddFileResult =
  | 'added'
  | 'skipped-too-large'
  | 'skipped-missing'
  | 'skipped-too-many'
  | 'skipped-archive-full'
  | 'skipped-name-too-long';

/** Writes a ZIP archive entry-by-entry to a Writable (an Express `res`
 * or a file stream). Callers write entries, then `finish()`; the caller
 * owns ending the stream (for `res`, call `res.end()` after `finish()`).
 * Sizes are known up front (each entry is a Buffer), so no data
 * descriptors are needed. */
export class StreamingZipWriter {
  private offset = 0;
  /** R2-P2-S13-L9: projected central-directory size, reserved in
   * every add so finish() can always complete an archive that
   * accepted its entries (the old check let the archive fill to
   * just under 4 GiB, then finish() threw mid-stream). */
  private centralDirectoryBytes = 0;
  private central: CentralEntry[] = [];
  private finished = false;
  private readonly out: NodeJS.WritableStream;

  // NOTE: no parameter properties (`constructor(private out ...)`) —
  // they are non-erasable TypeScript: Node 24 type-stripping refuses
  // them (`ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`) and plain `node
  // server.ts` will not boot. The field is assigned explicitly.
  constructor(out: NodeJS.WritableStream) {
    this.out = out;
  }

  private async write(chunk: Buffer): Promise<void> {
    this.offset += chunk.length;
    if (!this.out.write(chunk)) {
      // L6: wait for 'drain' OR 'close'/'error'. A client disconnect
      // destroys the stream, which emits 'close' without a later
      // 'drain' (and without an 'error' in the no-callback write
      // path) — waiting on 'drain' alone would hang this handler
      // forever instead of aborting the download.
      //
      // A stream destroyed BEFORE this write needs the explicit
      // check below: write() on it just returns false and emits
      // nothing further (no 'close' — that already fired — no
      // 'drain', no 'error'), so the listeners alone would still
      // hang. A destroy that lands after the write is caught by the
      // 'close'/'error' listeners (destroy emits 'close' async).
      if (isStreamDestroyed(this.out)) {
        throw new Error('StreamingZipWriter: output stream is destroyed (client disconnected?)');
      }
      await new Promise<void>((resolve, reject) => {
        const cleanup = (): void => {
          this.out.removeListener('drain', onDrain);
          this.out.removeListener('close', onClose);
          this.out.removeListener('error', onError);
        };
        const onDrain = (): void => {
          cleanup();
          resolve();
        };
        const onClose = (): void => {
          cleanup();
          reject(new Error('StreamingZipWriter: output stream closed before drain (client disconnected?)'));
        };
        const onError = (err: Error): void => {
          cleanup();
          reject(err);
        };
        this.out.once('drain', onDrain);
        this.out.once('close', onClose);
        this.out.once('error', onError);
      });
    }
  }

  /** How many entries the archive holds so far (for the count cap). */
  get entryCount(): number {
    return this.central.length;
  }

  /** True when the archive has hit the entry-count cap. */
  get isFull(): boolean {
    return this.central.length >= ZIP_MAX_ENTRIES;
  }

  /** True when no further file/directory entry can be added (the last
   * slot is reserved for `_skipped-large-files.txt`). Walkers stop
   * descending once this AND the skipped-list cap are both hit. */
  get isEntryCapReached(): boolean {
    return this.central.length >= ZIP_MAX_ENTRIES - 1;
  }

  /** Render a bounded `_skipped-large-files.txt` body for a skipped-path
   * list: at most ZIP_MAX_SKIPPED_LISTED paths, then a truncation note.
   * Accepts the bounded SkippedList collector (the count stays exact
   * even though only the first paths are stored) or a plain array. */
  static skippedListText(header: string, skipped: SkippedList | string[]): string {
    const listed = skipped instanceof SkippedList
      ? skipped.paths
      : skipped.slice(0, ZIP_MAX_SKIPPED_LISTED);
    const extra = skipped.length - listed.length;
    const stopped = skipped instanceof SkippedList && skipped.wasWalkStopped;
    return `${header}\n${listed.join('\n')}\n${extra > 0 || stopped ? `…and ${stopped ? 'at least ' : ''}${String(extra)} more skipped files (list truncated at ${String(ZIP_MAX_SKIPPED_LISTED)}${stopped ? '; the walk stopped once the archive and list caps were both reached, so further skipped files were not counted' : ''}).\n` : ''}`;
  }

  /** Add one in-memory entry. Deflate is used unless it does not shrink
   * the data (tiny files), in which case the entry is stored raw.
   * R4 F-07: a payload over ZIP_ENTRY_MAX_BYTES is rejected instead of
   * being buffered whole — every in-memory caller (memory.md ≤ 512 KB,
   * the bounded skipped list) is far under it. */
  async addBuffer(
    name: string,
    data: Buffer,
    mtime: Date = new Date(),
    opts?: { mode?: number; isDirectory?: boolean },
  ): Promise<void> {
    if (this.finished) throw new Error('StreamingZipWriter: cannot add after finish()');
    if (data.length > ZIP_ENTRY_MAX_BYTES) {
      throw new Error(`StreamingZipWriter: entry "${name}" is ${String(data.length)} bytes, over the ${String(ZIP_ENTRY_MAX_BYTES)}-byte per-entry cap`);
    }
    if (this.central.length >= ZIP_MAX_ENTRIES) {
      throw new Error(`StreamingZipWriter: archive already holds ${String(ZIP_MAX_ENTRIES)} entries (entry cap)`);
    }
    const nameBuf = Buffer.from(name, 'utf-8');
    // R2-P2-S13-L10: ZIP32 name length is UInt16 — refuse BEFORE
    // writing anything instead of a RangeError mid-stream.
    if (nameBuf.length > 0xffff) {
      throw new Error(`StreamingZipWriter: entry name is ${String(nameBuf.length)} bytes, over the 65535-byte ZIP32 name limit — refusing (name too long)`);
    }
    const crc = zipCrc32(data);
    // RAM S13 (R11 F3): already-compressed types are stored raw — a
    // level-6 deflate of a PNG/MP4/ZIP only allocated a same-size copy
    // on the event loop before the size check below stored it raw
    // anyway. Everything else deflates at level 1: several× faster
    // than level 6 on shared CPU for ~5–10% larger archives, the
    // right trade while SSE/chat share this loop.
    let method = 0;
    // Typed as Buffer (not the deflate return's NonSharedBuffer): the
    // stored-entry branch below reassigns the caller's Buffer.
    let payload: Buffer = data;
    if (data.length > 0 && !isStoredRawZipName(name)) {
      const deflated: Buffer = deflateRawSync(data, { level: 1 });
      if (deflated.length < data.length) {
        method = 8;
        payload = deflated;
      }
    }
    // L5: ZIP32 stores offsets/sizes as UInt32 — past 4 GiB they wrap
    // silently and the archive corrupts. Refuse the entry instead:
    // the 20k-entry × 5 MiB cap allows ~100 GiB in theory, so the
    // guard, not the caps, is what keeps the archive valid.
    const entryBytes = 30 + nameBuf.length + payload.length;
    // L9: reserve this entry's central-directory record + the EOCD.
    const projectedCd = this.centralDirectoryBytes + 46 + nameBuf.length;
    if (this.offset + entryBytes + projectedCd + 22 > 0xffffffff) {
      throw new Error(`StreamingZipWriter: archive would exceed the 4 GiB ZIP32 limit by adding "${name}" — refusing (ZIP64 is not supported)`);
    }
    const { time, date } = dosDateTime(mtime);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0); // local file header signature
    header.writeUInt16LE(20, 4); // version needed to extract
    header.writeUInt16LE(0x0800, 6); // flags: UTF-8 filenames
    header.writeUInt16LE(method, 8);
    header.writeUInt16LE(time, 10);
    header.writeUInt16LE(date, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(payload.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(nameBuf.length, 26);
    header.writeUInt16LE(0, 28); // extra field length
    const localOffset = this.offset;
    await this.write(header);
    await this.write(nameBuf);
    await this.write(payload);
    // L11: preserve the unix mode (incl. executable bit); directory
    // entries also carry the DOS directory bit. Default regular file.
    const mode = opts?.mode ?? (opts?.isDirectory ? 0o40755 : 0o100644);
    const externalAttributes = (((mode & 0xffff) << 16) | (opts?.isDirectory ? 0x10 : 0)) >>> 0;
    this.central.push({ name: nameBuf, crc, compSize: payload.length, uncompSize: data.length, method, time, date, offset: localOffset, externalAttributes });
    this.centralDirectoryBytes = projectedCd;
  }

  /** R2-P2-S13-L11: add a directory entry so empty directories are
   * represented in the archive. Degrades to a skipped status past
   * the caps (reserving the final slot for the skipped list). */
  async addDirectory(name: string): Promise<'added' | 'skipped-too-many' | 'skipped-archive-full' | 'skipped-name-too-long'> {
    if (this.central.length >= ZIP_MAX_ENTRIES - 1) return 'skipped-too-many';
    const dirName = name.endsWith('/') ? name : `${name}/`;
    if (Buffer.byteLength(dirName, 'utf-8') > 0xffff) return 'skipped-name-too-long';
    try {
      await this.addBuffer(dirName, Buffer.alloc(0), new Date(), { isDirectory: true });
    } catch (err: unknown) {
      if (err instanceof Error && err.message.includes('entry cap')) return 'skipped-too-many';
      if (err instanceof Error && err.message.includes('4 GiB ZIP32 limit')) return 'skipped-archive-full';
      if (err instanceof Error && err.message.includes('name too long')) return 'skipped-name-too-long';
      throw err;
    }
    return 'added';
  }

  /** Add one file from disk. Files over ZIP_ENTRY_MAX_BYTES are skipped
   * (the caller lists them in the archive) instead of being read into
   * memory; missing/non-file paths are skipped the same way. Past the
   * entry-count cap the file is reported as 'skipped-too-many' — the
   * caller lists it in `_skipped-large-files.txt` like an oversized file.
   * R2-P1-S13-L3: past the 4 GiB ZIP32 archive cap the file is reported
   * as 'skipped-archive-full' the same way, instead of the guard's
   * throw escaping mid-stream and leaving a truncated ZIP.
   * R1 L3: lstat, not stat — a symlink inside a project used to be
   * followed and its target zipped under the innocent name (a
   * `notes.txt -> ../../data/router-keys.json` link would have leaked
   * the key store). Symlinks are skipped like missing files; the
   * download walkers also skip them before calling here. */
  async addFile(name: string, filePath: string): Promise<ZipAddFileResult> {
    // Reserve the final slot for the caller's `_skipped-large-files.txt`
    // entry, so the list of what was left out can always be added.
    if (this.central.length >= ZIP_MAX_ENTRIES - 1) return 'skipped-too-many';
    // L10: over-long entry names degrade to a status, never a throw.
    if (Buffer.byteLength(name, 'utf-8') > 0xffff) return 'skipped-name-too-long';
    let st: import('fs').Stats;
    try {
      st = await fs.lstat(filePath);
    } catch {
      return 'skipped-missing';
    }
    if (st.isSymbolicLink()) return 'skipped-missing';
    if (!st.isFile() || st.size > ZIP_ENTRY_MAX_BYTES) return 'skipped-too-large';
    // M4: the lstat→read window is a race — the file can be deleted
    // (readFile throws ENOENT) or grow past the cap (addBuffer
    // throws) between the two calls. Both degrade to the documented
    // status return instead of throwing out of a mid-stream backup
    // and leaving the client a truncated, corrupt partial ZIP.
    // R2-P1-S13-L4: the read itself goes through an opened handle
    // whose fstat must still be the SAME regular file the lstat
    // checked (dev/ino) — a symlink swapped in between the lstat and
    // the read would be followed by a plain readFile, leaking its
    // target into the archive under the innocent name. A swapped-in
    // file (different dev/ino, or no longer a regular file) is
    // skipped like a missing one; a symlink to the very same file
    // has the same dev/ino and its identical content is harmless.
    let data: Buffer;
    let handle: import('fs/promises').FileHandle | null = null;
    try {
      handle = await fs.open(filePath, 'r');
      const fst = await handle.stat();
      if (!fst.isFile() || fst.dev !== st.dev || fst.ino !== st.ino) return 'skipped-missing';
      if (fst.size > ZIP_ENTRY_MAX_BYTES) return 'skipped-too-large';
      // R2-P2-S13-L10: bounded read — at most cap+1 bytes however
      // much the file grows after fstat (the old readFile buffered
      // the grown file whole before the size check ran).
      // RAM S13 (R11 F3): allocate for THIS file (fstat size + 1, so
      // growth past the statted size is still detected), not a
      // zero-filled 5 MB buffer for every entry however small — a
      // 500-file project churned 2.5 GB of touched memory per
      // download. A file that really grew after fstat grows the
      // buffer (doubling, still bounded by cap+1) and is included
      // whole, exactly as before; past the cap it is skipped.
      let buf = Buffer.alloc(Math.min(fst.size + 1, ZIP_ENTRY_MAX_BYTES + 1));
      let total = 0;
      for (;;) {
        if (total === buf.length) {
          if (buf.length > ZIP_ENTRY_MAX_BYTES) break;
          const grown = Buffer.alloc(Math.min(buf.length * 2, ZIP_ENTRY_MAX_BYTES + 1));
          buf.copy(grown, 0, 0, total);
          buf = grown;
        }
        const { bytesRead } = await handle.read(buf, total, buf.length - total, total);
        if (bytesRead === 0) break;
        total += bytesRead;
      }
      if (total > ZIP_ENTRY_MAX_BYTES) return 'skipped-too-large';
      data = buf.subarray(0, total);
    } catch {
      return 'skipped-missing';
    } finally {
      if (handle) await handle.close().catch(() => undefined);
    }
    if (data.length > ZIP_ENTRY_MAX_BYTES) return 'skipped-too-large';
    try {
      await this.addBuffer(name, data, st.mtime, { mode: st.mode });
    } catch (err: unknown) {
      // The entry-count cap can be hit between this method's own
      // check and the add (a concurrent add during the read above).
      if (err instanceof Error && err.message.includes('entry cap')) return 'skipped-too-many';
      // R2-P1-S13-L3: the 4 GiB ZIP32 refusal degrades the same way —
      // the archive finishes valid and the file is listed as skipped
      // by the caller, instead of dying mid-stream with a truncated ZIP.
      if (err instanceof Error && err.message.includes('4 GiB ZIP32 limit')) return 'skipped-archive-full';
      if (err instanceof Error && err.message.includes('name too long')) return 'skipped-name-too-long';
      throw err;
    }
    return 'added';
  }

  /** Write the central directory + end-of-central-directory record.
   * After this the archive is complete; the caller ends the stream. */
  async finish(): Promise<void> {
    if (this.finished) throw new Error('StreamingZipWriter: finish() called twice');
    this.finished = true;
    const cdOffset = this.offset;
    // L5: the central directory + EOCD must also fit under 4 GiB —
    // check before writing any of it, so a too-large archive fails
    // here instead of wrapping its UInt32 sizes mid-write.
    let cdSize = 0;
    for (const e of this.central) cdSize += 46 + e.name.length;
    if (cdOffset + cdSize + 22 > 0xffffffff) {
      throw new Error('StreamingZipWriter: archive would exceed the 4 GiB ZIP32 limit in the central directory — refusing (ZIP64 is not supported)');
    }
    for (const e of this.central) {
      const h = Buffer.alloc(46);
      h.writeUInt32LE(0x02014b50, 0); // central directory signature
      h.writeUInt16LE((3 << 8) | 20, 4); // version made by: unix + 2.0 (mode in external attrs)
      h.writeUInt16LE(20, 6); // version needed to extract
      h.writeUInt16LE(0x0800, 8); // flags: UTF-8 filenames
      h.writeUInt16LE(e.method, 10);
      h.writeUInt16LE(e.time, 12);
      h.writeUInt16LE(e.date, 14);
      h.writeUInt32LE(e.crc, 16);
      h.writeUInt32LE(e.compSize, 20);
      h.writeUInt32LE(e.uncompSize, 24);
      h.writeUInt16LE(e.name.length, 28);
      h.writeUInt16LE(0, 30); // extra field length
      h.writeUInt16LE(0, 32); // comment length
      h.writeUInt16LE(0, 34); // disk number
      h.writeUInt16LE(0, 36); // internal attributes
      h.writeUInt32LE(e.externalAttributes, 38); // external attributes (unix mode << 16)
      h.writeUInt32LE(e.offset, 42); // local header offset
      await this.write(h);
      await this.write(e.name);
    }
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0); // end of central directory signature
    eocd.writeUInt16LE(0, 4); // disk number
    eocd.writeUInt16LE(0, 6); // central directory disk
    eocd.writeUInt16LE(this.central.length, 8); // entries on this disk
    eocd.writeUInt16LE(this.central.length, 10); // total entries
    eocd.writeUInt32LE(cdSize, 12);
    eocd.writeUInt32LE(cdOffset, 16);
    eocd.writeUInt16LE(0, 20); // comment length
    await this.write(eocd);
  }
}
