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
const MAX_DYNAMIC_SPECS = 50;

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
  ];
}

/** Per-pairing variants: lessons-<stem>.md, persona-<stem>.json,
 * memory-<stem>.md. Stem is filename-safe by construction in the
 * writers; re-validate here so a stray file never becomes a doc id. */
async function dynamicSpecs(): Promise<StoreSpec[]> {
  try {
    const names = await fs.readdir(DATA);
    for (const name of names) {
      const m = /^(lessons|persona|memory)-([A-Za-z0-9_-]{1,80})\.(md|json)$/.exec(name);
      if (!m) continue;
      if (m[1] === 'persona' && m[3] !== 'json') continue;
      if (m[1] !== 'persona' && m[3] !== 'md') continue;
      const specName = `${m[1]}-${m[2]}`;
      if (!seenDynamicSpecs.has(specName) && seenDynamicSpecs.size < MAX_DYNAMIC_SPECS) {
        seenDynamicSpecs.set(specName, { name: specName, file: path.join(DATA, name) });
      }
    }
  } catch { /* data/ may not exist yet */ }
  return [...seenDynamicSpecs.values()];
}

async function specs(): Promise<StoreSpec[]> {
  return [...fixedSpecs(), ...(await dynamicSpecs())];
}

interface MirrorPayload { text?: string; enc?: string; iv?: string; tag?: string; deleted?: boolean; keyId?: string }
function validatePayload(v: unknown): MirrorPayload | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const out: MirrorPayload = {};
  for (const k of ['text', 'enc', 'iv', 'tag', 'keyId'] as const) {
    if (o[k] !== undefined) {
      if (typeof o[k] !== 'string' || (o[k] as string).length > 1_200_000) return null;
      out[k] = o[k] as string;
    }
  }
  if (o.deleted === true) out.deleted = true;
  return out.deleted || out.text !== undefined || out.enc !== undefined ? out : null;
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
  const mirror = saveGatedMirror(firestoreMirror<MirrorPayload>(`file-${spec.name}`, validatePayload));
  if (!mirror) return;
  const loaded = mirror.loadWithOutcome ? await mirror.loadWithOutcome() : { outcome: 'empty' as const, record: await mirror.load() };
  if (loaded.outcome === 'unknown') return; // never overwrite unseen
  const record = loaded.record;
  let fileText: string | null = null; let mtime = 0; let missing = false; let oversize = 0;
  try {
    const st = await fs.stat(spec.file);
    mtime = st.mtimeMs;
    if (st.size <= MAX_MIRROR_FILE_BYTES) fileText = await fs.readFile(spec.file, 'utf-8');
    else oversize = st.size;
  } catch { missing = true; }

  if (oversize > 0) {
    // B20-M2: loud, once per distinct size; cloud copy left as-is.
    if (oversizeWarned.get(spec.name) !== oversize) {
      oversizeWarned.set(spec.name, oversize);
      console.error(`[file-mirror] ${spec.name} is ${String(oversize)} bytes (> ${String(MAX_MIRROR_FILE_BYTES)}) — NOT mirrored; the cloud copy will go stale and a redeploy would restore the older copy. Prune this store.`);
    }
    return;
  }

  if (missing) {
    if (!record || record.data.deleted) return; // never existed / already tombstoned
    if (direction === 'save') {
      // B20-H2: deletion propagates as a tombstone stamped now.
      if (await mirror.save({ deleted: true }, Date.now())) {
        console.log(`[file-mirror] ${spec.name} deleted locally — tombstone written to cloud`);
      }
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

  if (record?.data.deleted) {
    if (record.updatedAtMs >= mtime) {
      // B20-H2: another instance deleted it after our file was
      // written — propagate the deletion locally.
      await fs.rm(spec.file, { force: true }).catch(() => undefined);
      console.log(`[file-mirror] ${spec.name} tombstoned in cloud — local file removed`);
      return;
    }
    // File recreated after the tombstone: fall through and save it.
  } else if (record) {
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
      if (direction === 'restore') {
        await atomicWriteFile(spec.file, cloudText, spec.sensitive ? { mode: 0o600 } : undefined);
        console.log(`[file-mirror] restored ${spec.name} from cloud (newer than local file)`);
      } else {
        console.warn(`[file-mirror] ${spec.name}: cloud record is newer than the local file — not overwriting it with the stale local copy`);
      }
      return;
    }
  }

  const payload = spec.sensitive ? encrypt(fileText) : { text: fileText };
  if (!payload) {
    console.warn(`[file-mirror] ${spec.name} is sensitive and no >=32-char SERVER_AUTH_TOKEN is set — NOT mirrored (will not survive redeploy)`);
    return;
  }
  // B20-H1: stamp with the file's own mtime (clamped against a
  // far-future clock), never "now" — an old file saved late must not
  // look like the newest write.
  const stamp = Math.min(mtime, Date.now());
  await mirror.save(payload, stamp);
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
export async function flushFileStoreMirrors(): Promise<void> {
  await Promise.allSettled((await specs()).map((s) => mirrorOneQueued(s, 'save')));
}
