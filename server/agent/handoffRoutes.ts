// Handoff routes — app <-> site conversation handoff via Firestore.
//
// Mounted by the coordinator under /api in server.ts — public since
// the server lock was removed 2026-12-05 (this module adds NO auth of
// its own). Do NOT mount here; do NOT touch server.ts.
//
//   GET  /api/handoff/conversations     merged cloud + local list
//   POST /api/handoff/:id/continue     continue a cloud conversation in a
//                                       local site session (body optional
//                                       { sessionId?: string }); returns
//                                       the session to open
//   GET  /api/handoff/status           cloud enabled?, uid linked?, counts
//
// Every handler catches its own errors and answers 500 with a plain error
// message (no secrets, no stack traces). Handlers never throw.
import type { Express, Request, Response } from 'express';
import { scrubKeyMaterial } from './keyScrub.ts';
import { resolvePairingId } from '../auth.ts';
import { ownerKeyForPairing } from './sessionOwnership.ts';
import {
  continueInSite,
  getHandoffStatus,
  HandoffError,
  listCloudConversations,
} from './handoff.ts';

function errorMessage(e: unknown): string {
  return scrubKeyMaterial(e instanceof Error && e.message ? e.message : 'Request failed.');
}

export function registerHandoffRoutes(app: Express): void {
  app.get('/api/handoff/conversations', (req: Request, res: Response) => {
    void (async () => {
      try {
        res.json({ conversations: await listCloudConversations(ownerKeyForPairing(resolvePairingId(req))) });
      } catch (e) {
        res.status(500).json({ error: errorMessage(e) });
      }
    })();
  });

  app.post('/api/handoff/:id/continue', (req: Request, res: Response) => {
    void (async () => {
      try {
        const body = (req.body ?? {}) as { sessionId?: unknown };
        const sessionId =
          typeof body.sessionId === 'string' && body.sessionId.trim()
            ? body.sessionId.trim()
            : undefined;
        res.json(await continueInSite(req.params.id, sessionId, ownerKeyForPairing(resolvePairingId(req))));
      } catch (e) {
        if (e instanceof HandoffError) {
          res.status(e.status).json({ error: e.message });
          return;
        }
        res.status(500).json({ error: errorMessage(e) });
      }
    })();
  });

  app.get('/api/handoff/status', (req: Request, res: Response) => {
    void (async () => {
      try {
        res.json(await getHandoffStatus(ownerKeyForPairing(resolvePairingId(req))));
      } catch (e) {
        res.status(500).json({ error: errorMessage(e) });
      }
    })();
  });
}
