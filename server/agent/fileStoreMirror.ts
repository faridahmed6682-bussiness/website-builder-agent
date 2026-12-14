// A20-H5: mirror user-visible file-only stores to Firestore
// (serverState/file-<name>) so a Render redeploy does not silently
// wipe jobs/nexus/lessons/browse/key-state/router/secrets/usage/
// handoff/repo-work/firebase config. Sensitive files are AES-GCM
// encrypted with a key derived from SERVER_AUTH_TOKEN (>=32 chars)
// before mirroring; without that, sensitive mirroring is skipped
// loudly rather than storing plaintext secrets in Firestore.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWriteFile } from './atomicFile.ts';

interface StoreSpec { name: string; file: string; sensitive?: boolean }
const DATA = path.resolve(process.cwd(), 'data');
function specs(): StoreSpec[] {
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
  ];
}
interface MirrorPayload { text?: string; enc?: string; iv?: string; tag?: string }
function validatePayload(v: unknown): MirrorPayload | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const out: MirrorPayload = {};
  for (const k of ['text', 'enc', 'iv', 'tag'] as const) {
    if (o[k] !== undefined) {
      if (typeof o[k] !== 'string' || (o[k] as string).length > 1_200_000) return null;
      out[k] = o[k] as string;
    }
  }
  return out.text !== undefined || out.enc !== undefined ? out : null;
}
function encKey(): Buffer | null {
  const t = (process.env.SERVER_AUTH_TOKEN || '').trim();
  if (t.length < 32) return null;
  return crypto.createHash('sha256').update(`nexus-file-mirror-v1:${t}`).digest();
}
function encrypt(text: string): MirrorPayload | null {
  const key = encKey(); if (!key) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(text, 'utf-8'), cipher.final()]);
  return { enc: enc.toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64') };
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
const lastMirroredHash = new Map<string, string>();

async function mirrorOne(spec: StoreSpec, direction: 'restore' | 'save'): Promise<void> {
  const { firestoreMirror, saveGatedMirror } = await import('./durableRegistries.ts');
  const mirror = saveGatedMirror(firestoreMirror<MirrorPayload>(`file-${spec.name}`, validatePayload));
  if (!mirror) return;
  const loaded = mirror.loadWithOutcome ? await mirror.loadWithOutcome() : { outcome: 'empty' as const, record: await mirror.load() };
  if (loaded.outcome === 'unknown') return; // never overwrite unseen
  let fileText: string | null = null; let mtime = 0;
  try { const st = await fs.stat(spec.file); mtime = st.mtimeMs; if (st.size <= 800_000) fileText = await fs.readFile(spec.file, 'utf-8'); } catch { /* missing */ }
  if (direction === 'restore' && loaded.record) {
    const cloudText = decrypt(loaded.record.data);
    if (cloudText !== null && loaded.record.updatedAtMs > mtime) {
      await atomicWriteFile(spec.file, cloudText);
      console.log(`[file-mirror] restored ${spec.name} from cloud (newer than local file)`);
      return;
    }
  }
  if (fileText === null) return;
  const hash = crypto.createHash('sha256').update(fileText).digest('hex');
  if (lastMirroredHash.get(spec.name) === hash && direction === 'save') return;
  if (loaded.record && loaded.record.updatedAtMs >= mtime && direction === 'restore') return;
  const payload = spec.sensitive ? encrypt(fileText) : { text: fileText };
  if (!payload) {
    console.warn(`[file-mirror] ${spec.name} is sensitive and no >=32-char SERVER_AUTH_TOKEN is set — NOT mirrored (will not survive redeploy)`);
    return;
  }
  if (await mirror.save(payload, Math.max(mtime, Date.now()))) lastMirroredHash.set(spec.name, hash);
}
export async function initFileStoreMirrors(): Promise<void> {
  try {
    await Promise.allSettled(specs().map((s) => mirrorOne(s, 'restore')));
    if (!timer) {
      timer = setInterval(() => { void flushFileStoreMirrors(); }, 60_000);
      timer.unref?.();
    }
  } catch (err) { console.error('[file-mirror] init failed:', err); }
}
export async function flushFileStoreMirrors(): Promise<void> {
  await Promise.allSettled(specs().map((s) => mirrorOne(s, 'save')));
}
