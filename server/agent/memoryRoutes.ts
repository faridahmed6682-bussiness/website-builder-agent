// Memory routes — durable memory status + manual sync.
//
// Mounted by the coordinator under /api in server.ts — public since
// the server lock was removed 2026-12-05 (this module adds NO auth of
// its own). Do NOT mount here; do NOT touch server.ts.
//
//   GET  /api/memory/status    { mode, configured, uidLinked, uid, counts, lastSyncAtMs }
//   POST /api/memory/sync      runs syncDown + syncUp, returns their counts
//
// Every handler catches its own errors and answers 500 with a plain error
// message (no secrets, no stack traces). Handlers never throw.
import type { Express, Request, Response } from 'express';
import { scrubKeyMaterial } from './keyScrub.ts';
import { resolvePairingId, isOwnerRequest } from '../auth.ts';
import { getStatus, syncDown, syncUp } from './durableMemory.ts';
import { ownerKeyForPairing } from './sessionOwnership.ts';

function errorMessage(e: unknown): string {
  return scrubKeyMaterial(e instanceof Error && e.message ? e.message : 'Request failed.');
}

export function registerMemoryRoutes(app: Express): void {
  app.get('/api/memory/status', (req: Request, res: Response) => {
    void (async () => {
      try {
        // S18-H3: status counts are the caller's own cloud facts — a
        // second pairing never sees the owner's fact counts.
        res.json(await getStatus(ownerKeyForPairing(resolvePairingId(req))));
      } catch (e) {
        res.status(500).json({ error: errorMessage(e) });
      }
    })();
  });

  app.post('/api/memory/sync', (req: Request, res: Response) => {
    void (async () => {
      try {
        // S18-H3: sync merges the local memory file (data/memory.md —
        // the owner's file) with the cloud. A second pairing syncing
        // would push its facts into the owner's cloud pool and pull the
        // owner's facts down — owner only (R3 S01 C-1: a recorded owner
        // pairing, not "no pairing cookie").
        if (!isOwnerRequest(req)) {
          res.status(403).json({ error: 'Cloud memory sync belongs to the owner.' });
          return;
        }
        // H36 (defence in depth): the route passes its already-computed
        // owner key into the sync functions themselves, so the sync
        // filters to the caller's own chats/facts instead of relying on
        // this route gate alone.
        const ownerKey = ownerKeyForPairing(resolvePairingId(req));
        const down = await syncDown(ownerKey);
        const up = await syncUp(ownerKey);
        const status = await getStatus(ownerKey);
        res.json({ down, up, lastSyncAtMs: status.lastSyncAtMs, mode: status.mode });
      } catch (e) {
        res.status(500).json({ error: errorMessage(e) });
      }
    })();
  });
}
