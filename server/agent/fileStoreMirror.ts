// A20-H5: mirror user-visible file-only stores to Firestore
// (serverState/file-<name>) so a Render redeploy does not silently
// wipe jobs/nexus/lessons/browse/key-state/router/secrets/usage/
// handoff/repo-work/firebase config. Sensitive files are AES-GCM
// encrypted with a key derived from SERVER_AUTH_TOKEN (>=32 chars)
// before mirroring; without that, sensitive mirroring is skipped
// loudly rather than storing plaintext secrets in Firestore.
//
// B20 pass-2 fixes:
// - H1: save direction never overwrites a newer-or-equal cloud record
//   with a stale local file, and stamps the file mtime (not "now") so
//   a rollback can never masquerade as the newest write.
// - H2: a previously-mirrored file that disappears writes a tombstone
//   ({deleted:true}) so deletions propagate instead of resurrecting on
//   redeploy (e.g. a cleared Firebase config). A tombstone newer than
//   a local file also deletes that local file (other-instance delete).
// - M2: oversize files log loudly (once per size) instead of silently
//   stopping mirroring. Chunking >800 KB stores is a residual: the
//   cloud copy is left untouched and the log names the store/size.
// - M3: model-preferences + router-usage added; per-pairing
//   lessons-*/persona-*/memory-* files are discovered by directory
//   scan (bounded) and remembered so their deletion tombstones too.
//   data/versions, data/chat-images and generated images remain
//   file-only (binary/large; documented residual, not mirrored).
// - M11: an undecryptable cloud record (token rotated / too short) is
//   logged distinctly and NEVER overwritten; payloads carry a keyId
//   fingerprint so rotation is diagnosable without exposing the token.
// - L6: per-store in-flight chain — timer/flush/boot never run
//   mirrorOne concurrently for the same store.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWriteFile } from './atomicFile.ts';

interface StoreSpec { name: string; file: string; sensitive?: boolean }
const DATA = path.resolve(process.cwd(), 'data');
const MAX_MIRROR_FILE_BYTES = 800_000;
const MAX_DYNAMIC_SPECS = 200;
/** C20-M2: one budget measured on the ENCODED payload. The registry
 * refuses JSON >900_000 UTF-8 bytes; base64 inflates sensitive files
 * by 4/3 and JSON escaping inflates text, so the file cap alone let
 * stores pass here and fail there silently. */
const MAX_ENCODED_PAYLOAD_BYTES = 880_000;
const TOMBSTONE_TTL_MS = 90 * 24 * 3600_000;

/** Dynamic per-pairing specs seen this process (B20-M3/H2): kept in
 * the spec list after the file disappears so the deletion tombstones. */
const seenDynamicSpecs = new Map<string, StoreSpec>();

function fixedSpecs(): StoreSpec[] {
  return [
    { name: 'jobs', file: path.join(DATA, 'jobs.json') },
    { name: 'nexus-store', file: path.join(DATA, 'nexus-store.json') },
    { name: 'lessons', file: path.join(DATA, 'lessons.md') },
    { name: 'browse-jobs', file: path.join(DATA, 'browse-jobs.json') },
    { name: 'key-state', file: path.join(DATA, 'key-state.json') },
    { name: 'router-keys', file: path.join(DATA, 'router-keys.json'), sensitive: true },
    { name: 'secrets', file: path.resolve(process.cwd(), '.secrets.json'), sensitive: true },
    { name: 'agent-usage', file: path.join(DATA, 'agent-usage.json') },
    { name: 'firebase-config', file: path.join(DATA, 'firebase-config.enc.json'), sensitive: true },
    { name: 'persona', file: path.join(DATA, 'persona.json') },
    { name: 'deploy-services', file: path.join(DATA, 'deploy-services.json') },
    // B20-M3: previously file-only whole stores.
    { name: 'model-preferences', file: path.join(DATA, 'model-preferences.json') },
    { name: 'router-usage', file: path.join(DATA, 'router-usage.json') },
    // Pass3 C01-L7/C22-M2: share-token revocation epochs must
    // survive a redeploy — with a durable SHARE_TOKEN_SECRET env,
    // losing this file revived every revoked share link.
    { name: 'share-token-epochs', file: path.join(DATA, 'share-token-epochs.json') },
    // C20-M3: stores that were file-only. firebase-enc-key is the
    // decryption key for the mirrored firebase-config — without it a
    // redeploy restored an undecryptable config. Sensitive stores are
    // AES-GCM encrypted before mirroring (never plaintext in cloud).
    { name: 'deploy-jobs', file: path.join(DATA, 'deploy-jobs.json') },
    { name: 'firebase-enc-key', file: path.join(DATA, 'firebase-enc-key'), sensitive: true },
    { name: 'google-identity', file: path.join(DATA, 'google-identity.json'), sensitive: true },
    { name: 'sticky-key', file: path.resolve(process.cwd(), '.nexus_sticky_key.json'), sensitive: true },
    { name: 'memory', file: path.join(DATA, 'memory.md') },
    { name: 'session-tombstones', file: path.join(DATA, 'session-tombstones.json') },
  ];
}

/** Per-pairing variants: lessons-<stem>.md, persona-<stem>.json,
 * memory-<stem>.md. Stem is filename-safe by construction in the
 * writers; re-validate here so a stray file never becomes a doc id. */
let dynamicCapWarned = false;
let lastCloudListAt = 0;
function addDynamicSpec(specName: string): void {
  const m = /^(lessons|persona|memory)-([A-Za-z0-9_-]{1,80})$/.exec(specName);
  if (!m) return;
  if (seenDynamicSpecs.has(specName)) return;
  if (seenDynamicSpecs.size >= MAX_DYNAMIC_SPECS) {
    if (!dynamicCapWarned) {
      dynamicCapWarned = true;
      console.error(`[file-mirror] dynamic per-pairing spec cap (${String(MAX_DYNAMIC_SPECS)}) reached — further pairings are NOT mirrored/restored this process.`);
    }
    return;
  }
  const ext = m[1] === 'persona' ? 'json' : 'md';
  seenDynamicSpecs.set(specName, { name: specName, file: path.join(DATA, `${specName}.${ext}`) });
}
async function dynamicSpecs(): Promise<StoreSpec[]> {
  try {
    const names = await fs.readdir(DATA);
    for (const name of names) {
      const m = /^(lessons|persona|memory)-([A-Za-z0-9_-]{1,80})\.(md|json)$/.exec(name);
      if (!m) continue;
      if (m[1] === 'persona' && m[3] !== 'json') continue;
      if (m[1] !== 'persona' && m[3] !== 'md') continue;
      addDynamicSpec(`${m[1]}-${m[2]}`);
    }
  } catch { /* data/ may not exist yet */ }
  // C20-H1: union with the CLOUD listing — after a redeploy the local
  // disk is wiped, so disk-only discovery orphaned every per-pairing
  // cloud doc and restore was impossible. Bounded ids-only listing.
  if (Date.now() - lastCloudListAt < 600_000) return [...seenDynamicSpecs.values()];
  lastCloudListAt = Date.now();
  try {
    const { listServerStateDocIds } = await import('./durableRegistries.ts');
    for (const id of await listServerStateDocIds('file-', MAX_DYNAMIC_SPECS + 32)) {
      addDynamicSpec(id.slice('file-'.length));
    }
  } catch { /* cloud listing is best-effort; disk scan already ran */ }
  return [...seenDynamicSpecs.values()];
}

async function specs(): Promise<StoreSpec[]> {
  return [...fixedSpecs(), ...(await dynamicSpecs())];
}

interface MirrorPayload { text?: string; enc?: string; iv?: string; tag?: string; deleted?: boolean; keyId?: string; sha256?: string; oversize?: boolean }
function validatePayload(v: unknown): MirrorPayload | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const out: MirrorPayload = {};
  for (const k of ['text', 'enc', 'iv', 'tag', 'keyId', 'sha256'] as const) {
    if (o[k] !== undefined) {
      if (typeof o[k] !== 'string' || (o[k] as string).length > 1_200_000) return null;
      out[k] = o[k] as string;
    }
  }
  if (o.deleted === true) out.deleted = true;
  if (o.oversize === true) out.oversize = true;
  return out.deleted || out.oversize || out.text !== undefined || out.enc !== undefined ? out : null;
}
function encKey(): Buffer | null {
  const t = (process.env.SERVER_AUTH_TOKEN || '').trim();
  if (t.length < 32) return null;
  return crypto.createHash('sha256').update(`nexus-file-mirror-v1:${t}`).digest();
}
/** Non-secret fingerprint of the encryption key (B20-M11): lets logs
 * distinguish "token rotated" from corruption. One-way hash of a
 * domain-separated string; reveals nothing usable about the token. */
function keyId(): string | null {
  const t = (process.env.SERVER_AUTH_TOKEN || '').trim();
  if (t.length < 32) return null;
  return crypto.createHash('sha256').update(`nexus-file-mirror-keyid:${t}`).digest('hex').slice(0, 16);
}
function encrypt(text: string): MirrorPayload | null {
  const key = encKey(); if (!key) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(text, 'utf-8'), cipher.final()]);
  const id = keyId();
  return { enc: enc.toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ...(id ? { keyId: id } : {}) };
}
function decrypt(p: MirrorPayload): string | null {
  if (p.text !== undefined) return p.text;
  const key = encKey(); if (!key || !p.enc || !p.iv || !p.tag) return null;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(p.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(p.tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(p.enc, 'base64')), decipher.final()]).toString('utf-8');
  } catch { return null; }
}
let timer: NodeJS.Timeout | null = null;
const oversizeWarned = new Map<string, number>();
const undecryptableWarned = new Set<string>();
/** B20-L6: per-store serial chain. */
const mirrorChains = new Map<string, Promise<void>>();
/** C20-L5: cache mirror instances per store (a fresh mirror per 60 s
 * flush re-loaded/re-created state every cycle) and warn once per
 * stale-cloud state instead of every cycle. */
const mirrorCache = new Map<string, unknown>();
const staleWarned = new Map<string, number>();
const saveFailWarned = new Map<string, string>();
/** C20-H3: last local mtime seen per store — a deletion tombstone is
 * only written when the cloud record is not newer than that. */
const lastSeenLocalMtime = new Map<string, number>();

function mirrorOneQueued(spec: StoreSpec, direction: 'restore' | 'save'): Promise<void> {
  const prev = mirrorChains.get(spec.name) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(() => mirrorOne(spec, direction));
  mirrorChains.set(spec.name, next);
  return next.finally(() => {
    if (mirrorChains.get(spec.name) === next) mirrorChains.delete(spec.name);
  });
}

async function mirrorOne(spec: StoreSpec, direction: 'restore' | 'save'): Promise<void> {
  const { firestoreMirror, saveGatedMirror } = await import('./durableRegistries.ts');
  let mirror = mirrorCache.get(spec.name) as ReturnType<typeof saveGatedMirror<MirrorPayload>> | undefined;
  if (mirror === undefined) {
    mirror = saveGatedMirror(firestoreMirror<MirrorPayload>(`file-${spec.name}`, validatePayload));
    mirrorCache.set(spec.name, mirror);
  }
  if (!mirror) return;
  const loaded = mirror.loadWithOutcome ? await mirror.loadWithOutcome() : { outcome: 'empty' as const, record: await mirror.load() };
  if (loaded.outcome === 'unknown') return; // never overwrite unseen
  const record = loaded.record;
  let fileText: string | null = null; let mtime = 0; let missing = false; let oversize = 0;
  try {
    const st = await fs.stat(spec.file);
    if (!st.isFile()) throw Object.assign(new Error('not a regular file'), { code: 'EISDIR' });
    mtime = st.mtimeMs;
    if (st.size <= MAX_MIRROR_FILE_BYTES) {
      fileText = await fs.readFile(spec.file, 'utf-8');
      // C20-M12: re-stat after read — a file replaced mid-read must
      // not be mirrored with the old mtime (new content stamped old).
      const st2 = await fs.stat(spec.file);
      if (st2.mtimeMs !== st.mtimeMs || st2.size !== st.size) {
        console.warn(`[file-mirror] ${spec.name} changed while reading — skipping this cycle.`);
        return;
      }
    } else oversize = st.size;
  } catch (err) {
    // C20-H3: ONLY ENOENT means deleted. EACCES/EMFILE/EISDIR/read
    // failures are transient/unknown — abort the cycle; treating them
    // as deletion tombstoned a healthy cloud copy and then deleted
    // the real local file on the next flush.
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') missing = true;
    else {
      console.error(`[file-mirror] ${spec.name}: stat/read failed (${(err as NodeJS.ErrnoException)?.code ?? 'unknown'}) — skipping this cycle, NOT treating as deleted.`);
      return;
    }
  }

  if (oversize > 0) {
    // C20-M2: loud once per size AND replace the stale cloud copy with
    // an oversize marker stamped with the file mtime, so a redeploy
    // cannot silently restore the older copy over the missing file.
    if (oversizeWarned.get(spec.name) !== oversize) {
      oversizeWarned.set(spec.name, oversize);
      console.error(`[file-mirror] ${spec.name} is ${String(oversize)} bytes (> ${String(MAX_MIRROR_FILE_BYTES)}) — NOT mirrored; cloud copy replaced with an oversize marker so a stale copy is never restored. Prune this store.`);
      if (!record?.data.oversize || record.updatedAtMs < mtime) {
        const ok = await mirror.save({ oversize: true }, Math.min(mtime, Date.now()));
        if (!ok) console.error(`[file-mirror] ${spec.name}: oversize marker save FAILED — stale cloud copy may still restore.`);
      }
    }
    return;
  }

  if (missing) {
    if (!record || record.data.deleted) {
      // C20-L5: expire ancient tombstones so they do not accumulate
      // forever / delete legitimately recreated files years later.
      if (record?.data.deleted && Date.now() - record.updatedAtMs > TOMBSTONE_TTL_MS) {
        await mirror.delete?.().catch(() => false);
      }
      return;
    }
    if (record.data.oversize) {
      console.error(`[file-mirror] ${spec.name}: local file missing and cloud holds only an oversize marker — nothing to restore (store was too large to mirror).`);
      return;
    }
    if (direction === 'save') {
      // C20-H3: never tombstone a cloud record newer than the last
      // local state we actually saw (another instance wrote it).
      const lastSeen = lastSeenLocalMtime.get(spec.name);
      if (lastSeen !== undefined && record.updatedAtMs > lastSeen && !record.data.deleted) {
        console.warn(`[file-mirror] ${spec.name}: local file missing but cloud record is newer than last seen local state — restoring instead of tombstoning.`);
        const cloudText = decrypt(record.data);
        if (cloudText !== null) await atomicWriteFile(spec.file, cloudText, spec.sensitive ? { mode: 0o600 } : undefined);
        return;
      }
      // B20-H2: deletion propagates as a tombstone stamped now,
      // carrying the last known content hash (C20-L5).
      const tomb: MirrorPayload = { deleted: true, ...(record.data.sha256 ? { sha256: record.data.sha256 } : {}) };
      if (await mirror.save(tomb, Date.now())) {
        console.log(`[file-mirror] ${spec.name} deleted locally — tombstone written to cloud`);
      } else console.error(`[file-mirror] ${spec.name}: tombstone save FAILED — deletion may resurrect on redeploy.`);
      return;
    }
    // Restore direction (boot/redeploy): bring the cloud copy back.
    const cloudText = decrypt(record.data);
    if (cloudText === null) {
      warnUndecryptable(spec, record.data);
      return;
    }
    await atomicWriteFile(spec.file, cloudText, spec.sensitive ? { mode: 0o600 } : undefined);
    console.log(`[file-mirror] restored ${spec.name} from cloud (local file missing)`);
    return;
  }

  if (fileText === null) return;
  lastSeenLocalMtime.set(spec.name, mtime);

  if (record?.data.deleted) {
    const localHash = crypto.createHash('sha256').update(fileText).digest('hex');
    const expired = Date.now() - record.updatedAtMs > TOMBSTONE_TTL_MS;
    if (!expired && record.updatedAtMs >= mtime && (!record.data.sha256 || record.data.sha256 === localHash)) {
      // B20-H2: another instance deleted it after our file was
      // written — propagate the deletion locally. C20-L5: only when
      // the content is the tombstoned content (or unknown); different
      // content is a legitimate recreation (e.g. backup restore).
      await fs.rm(spec.file, { force: true }).catch(() => undefined);
      console.log(`[file-mirror] ${spec.name} tombstoned in cloud — local file removed`);
      return;
    }
    // File recreated after the tombstone (or tombstone expired, or
    // content differs): fall through and save it.
  } else if (record && !record.data.oversize) {
    const cloudText = decrypt(record.data);
    if (cloudText === null) {
      // B20-M11: never overwrite an undecryptable cloud record.
      warnUndecryptable(spec, record.data);
      return;
    }
    if (cloudText === fileText) return; // already in sync
    if (record.updatedAtMs >= mtime) {
      // B20-H1: cloud is newer-or-equal and differs — it wins in
      // BOTH directions; a stale local file must not roll it back.
      // C20-M4: restore the cloud copy locally in BOTH directions —
      // warning forever left the app writing on a stale base whose
      // next mtime then legitimately overwrote the newer cloud copy.
      await atomicWriteFile(spec.file, cloudText, spec.sensitive ? { mode: 0o600 } : undefined);
      if (staleWarned.get(spec.name) !== record.updatedAtMs) {
        staleWarned.set(spec.name, record.updatedAtMs);
        console.warn(`[file-mirror] ${spec.name}: cloud record newer than local file — restored cloud copy locally (${direction} direction).`);
      }
      return;
    }
  }

  const payload = spec.sensitive ? encrypt(fileText) : { text: fileText };
  if (!payload) {
    console.warn(`[file-mirror] ${spec.name} is sensitive and no >=32-char SERVER_AUTH_TOKEN is set — NOT mirrored (will not survive redeploy)`);
    return;
  }
  payload.sha256 = crypto.createHash('sha256').update(fileText).digest('hex');
  // C20-M2: measure the encoded payload against the registry budget.
  const encodedBytes = Buffer.byteLength(JSON.stringify(payload), 'utf-8');
  if (encodedBytes > MAX_ENCODED_PAYLOAD_BYTES) {
    if (oversizeWarned.get(spec.name) !== encodedBytes) {
      oversizeWarned.set(spec.name, encodedBytes);
      console.error(`[file-mirror] ${spec.name} encoded payload is ${String(encodedBytes)} bytes (> ${String(MAX_ENCODED_PAYLOAD_BYTES)}) — NOT mirrored; cloud copy replaced with an oversize marker. Prune this store.`);
      if (!record?.data.oversize || record.updatedAtMs < mtime) {
        await mirror.save({ oversize: true }, Math.min(mtime, Date.now()));
      }
    }
    return;
  }
  const stamp = Math.min(mtime, Date.now());
  const ok = await mirror.save(payload, stamp);
  if (!ok) {
    const key = `${String(encodedBytes)}:${String(stamp)}`;
    if (saveFailWarned.get(spec.name) !== key) {
      saveFailWarned.set(spec.name, key);
      console.error(`[file-mirror] ${spec.name}: cloud save FAILED (size/LWW/gate) — local file kept, will retry next cycle.`);
    }
  }
}

function warnUndecryptable(spec: StoreSpec, payload: MirrorPayload): void {
  if (undecryptableWarned.has(spec.name)) return;
  undecryptableWarned.add(spec.name);
  const stored = payload.keyId ?? 'unknown';
  const current = keyId() ?? 'none (<32 chars)';
  console.error(`[file-mirror] ${spec.name}: cloud record cannot be decrypted (stored keyId ${stored}, current keyId ${current}) — SERVER_AUTH_TOKEN likely rotated/shortened. The cloud copy is left untouched and NOT restored; restore the original token or re-create the store.`);
}

export async function initFileStoreMirrors(): Promise<void> {
  try {
    await Promise.allSettled((await specs()).map((s) => mirrorOneQueued(s, 'restore')));
    if (!timer) {
      timer = setInterval(() => { void flushFileStoreMirrors(); }, 60_000);
      timer.unref?.();
    }
  } catch (err) { console.error('[file-mirror] init failed:', err); }
}
export async function flushFileStoreMirrors(): Promise<string[]> {
  const all = await specs();
  const results = await Promise.allSettled(all.map((s) => mirrorOneQueued(s, 'save')));
  const failed: string[] = [];
  results.forEach((r, i) => { if (r.status === 'rejected') failed.push(all[i].name); });
  if (failed.length) console.error(`[file-mirror] flush failed for: ${failed.join(', ')}`);
  return failed;
}
