// C20-H2: durable chat-delete tombstones. Deleting a chat used to be
// three independent calls with no tombstone any writer checked, so a
// second tab/device autosave, a cloud-sync race, restore-files, or an
// in-flight turn finalize resurrected the deleted chat (IDB, cloud,
// project dir, chat file). This registry is the server-side tombstone:
// persisted to data/session-tombstones.json (mirrored to cloud by
// fileStoreMirror) and checked by cloud PUT, restore-files and turn
// checkpoint saves. The cloud copy carries its own tombstone doc (see
// cloudSessions.ts) and the client keeps an IDB tombstone (db.ts).
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './atomicFile.ts';

const FILE = path.resolve(process.cwd(), 'data', 'session-tombstones.json');
const MAX_TOMBSTONES = 5000;
const TTL_MS = 90 * 24 * 3600_000;
let cache: Map<string, number> | null = null;
let writeChain: Promise<void> = Promise.resolve();

function load(): Map<string, number> {
  if (cache) return cache;
  cache = new Map();
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf-8')) as Record<string, unknown>;
    const cutoff = Date.now() - TTL_MS;
    for (const [id, at] of Object.entries(raw)) {
      if (typeof at === 'number' && at > cutoff && id.length <= 256) cache.set(id, at);
    }
  } catch { /* missing/corrupt: start empty; cloud tombstone still guards */ }
  return cache;
}
function persist(): Promise<void> {
  const snapshot = Object.fromEntries(load());
  writeChain = writeChain.catch(() => undefined).then(() => atomicWriteFile(FILE, JSON.stringify(snapshot)));
  return writeChain;
}
export function isSessionTombstoned(sessionId: string): boolean {
  if (!sessionId) return false;
  const at = load().get(sessionId);
  return at !== undefined && Date.now() - at <= TTL_MS;
}
export async function markSessionTombstoned(sessionId: string): Promise<boolean> {
  if (!sessionId || sessionId.length > 256) return false;
  const map = load();
  map.set(sessionId, Date.now());
  if (map.size > MAX_TOMBSTONES) {
    for (const [id] of [...map.entries()].sort((a, b) => a[1] - b[1]).slice(0, map.size - MAX_TOMBSTONES)) map.delete(id);
  }
  try { await persist(); return true; } catch { return false; }
}
export function resetSessionTombstonesForTests(): void { cache = new Map(); }
