// Persona routes — read / edit the assistant's identity (name,
// personality, memory / character / identity texts).
//
// Mounted by the coordinator under /api in server.ts — public since the
// server lock was removed 2026-12-05 (this module adds NO auth of its
// own). Do NOT mount here; do NOT touch server.ts.
//
//   GET  /api/persona          current snapshot + source (local | cloud)
//   POST /api/persona          { assistantName?, personality?,
//                               memoryText?, characterText?, identityText? }
//                             validates, saves locally + to Firestore when
//                             cloud is enabled, returns the saved snapshot
//
// Every handler catches its own errors and answers 500 with a plain error
// message (no secrets, no stack traces). Handlers never throw.
import type { Express, Request, Response } from 'express';
import { scrubKeyMaterial } from './keyScrub.ts';
import { resolvePairingId } from '../auth.ts';
import { ownerKeyForPairing } from './sessionOwnership.ts';
import {
  MAX_NAME_CHARS,
  MAX_TEXT_CHARS,
  isPersonality,
  loadPersonaWithSource,
  savePersona,
  type PersonaPatch,
} from './persona.ts';

function errorMessage(e: unknown): string {
  return scrubKeyMaterial(e instanceof Error && e.message ? e.message : 'Request failed.');
}

/** B23-L3: validation/not-found throws are client errors, not 500. */
function errorStatus(e: unknown): number {
  const rec = (typeof e === 'object' && e !== null ? e : {}) as Record<string, unknown>;
  const declared = typeof rec.status === 'number' ? rec.status
    : typeof rec.statusCode === 'number' ? rec.statusCode : undefined;
  if (declared && declared >= 400 && declared < 600) return declared;
  const msg = e instanceof Error ? e.message : '';
  if (/not found|no such|does not exist/i.test(msg)) return 404;
  if (/invalid|must be|required|too (large|long|many)|exceeds|malformed/i.test(msg)) return 400;
  return 500;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function registerPersonaRoutes(app: Express): void {
  app.get('/api/persona', (req: Request, res: Response) => {
    void (async () => {
      try {
        // S18-M1 (R1): persona is per pairing — a second pairing reads
        // its own persona file, never the owner's.
        const { snapshot, source } = await loadPersonaWithSource(ownerKeyForPairing(resolvePairingId(req)));
        res.json({ snapshot, source });
      } catch (e) {
        res.status(errorStatus(e)).json({ error: errorMessage(e) });
      }
    })();
  });

  app.post('/api/persona', (req: Request, res: Response) => {
    void (async () => {
      try {
        const body: unknown = req.body ?? {};
        if (!isPlainObject(body)) {
          res.status(400).json({ error: 'Request body must be a JSON object.' });
          return;
        }
        const patch: PersonaPatch = {};

        if (body.assistantName !== undefined) {
          if (typeof body.assistantName !== 'string') {
            res.status(400).json({ error: 'assistantName must be a string.' });
            return;
          }
          if (body.assistantName.trim().length > MAX_NAME_CHARS) {
            res.status(400).json({ error: `assistantName must be at most ${String(MAX_NAME_CHARS)} characters.` });
            return;
          }
          patch.assistantName = body.assistantName;
        }

        if (body.personality !== undefined) {
          if (!isPersonality(body.personality)) {
            res.status(400).json({ error: 'personality must be one of: warm, playful, concise.' });
            return;
          }
          patch.personality = body.personality;
        }

        for (const field of ['memoryText', 'characterText', 'identityText'] as const) {
          const val = body[field];
          if (val !== undefined) {
            if (typeof val !== 'string') {
              res.status(400).json({ error: `${field} must be a string.` });
              return;
            }
            if (val.length > MAX_TEXT_CHARS) {
              res.status(400).json({ error: `${field} must be at most ${String(MAX_TEXT_CHARS)} characters.` });
              return;
            }
            patch[field] = val;
          }
        }

        const snapshot = await savePersona(patch, ownerKeyForPairing(resolvePairingId(req)));
        // Re-read to report the effective source after the save: 'cloud'
        // when the Firestore mirror holds the newer copy, else 'local'.
        const { source } = await loadPersonaWithSource(ownerKeyForPairing(resolvePairingId(req)));
        res.json({ snapshot, source });
      } catch (e) {
        res.status(errorStatus(e)).json({ error: errorMessage(e) });
      }
    })();
  });
}
