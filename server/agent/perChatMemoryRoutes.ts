// Per-chat memory routes — docs/PER_CHAT_MEMORY.md (verbatim contract).
//
// Mounted by server.ts under /api — public since the server lock was
// removed 2026-12-05 (this module adds NO auth of its own). Do NOT mount here.
//
//   GET  /api/chat-memory/:conversationId        { memory }
//   POST /api/chat-memory/:conversationId/record { turn } -> { ok, updatedAtMs }
//   GET  /api/chat-memory/status                { mode, configured, uidLinked, counts }
//
// Every handler catches its own errors and answers 500 with a plain error
// message (no secrets, no stack traces). Handlers never throw, and no
// other chat's memory is ever included in a response.
import type { Express, Request, Response } from 'express';
import { scrubKeyMaterial } from './keyScrub.ts';
import { resolvePairingId } from '../auth.ts';
import {
  loadPerChatMemory,
  recordChatTurn,
  getPerChatMemoryStatus,
  type ChatTurn,
} from './perChatMemory.ts';
import { ensureSessionAccess, hasSessionAccessNoClaim, ownerKeyForPairing } from './sessionOwnership.ts';
import { getGoogleIdentity } from './googleSignIn.ts';
import { runWithTurnIdentity } from './turnIdentity.ts';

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

function parseTurn(body: unknown): ChatTurn | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  const turn = b.turn as Record<string, unknown> | undefined;
  if (!turn || typeof turn !== 'object') return null;
  const strArr = (v: unknown): string[] | undefined =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined;
  // L8: caller-supplied decisions / open items are capped per string
  // (500 chars, like the record path's `outcome` cap) — the route is
  // public, and an uncapped multi-MB string would be stored verbatim
  // in the .memory.json and fed whole into the model prompt.
  // R2-P2-S16-L3: count caps too, on every array — a huge
  // toolsUsed/filesChanged list bloats the record past the Firestore
  // doc limit (write then fails silently).
  const cappedStrArr = (v: unknown, maxCount: number): string[] | undefined => {
    const arr = strArr(v);
    return arr ? arr.slice(0, maxCount).map((s) => s.slice(0, 500)) : undefined;
  };
  return {
    userText: typeof turn.userText === 'string' ? turn.userText : '',
    assistantText: typeof turn.assistantText === 'string' ? turn.assistantText : '',
    toolsUsed: cappedStrArr(turn.toolsUsed, 50),
    filesChanged: cappedStrArr(turn.filesChanged, 50),
    decisions: cappedStrArr(turn.decisions, 50),
    openItems: cappedStrArr(turn.openItems, 20),
  };
}

export function registerPerChatMemoryRoutes(app: Express): void {
  app.get('/api/chat-memory/status', (req: Request, res: Response) => {
    void (async () => {
      try {
        // R1 L1: the status is the caller's own — pass their owner key
        // so other pairings' chats are never counted.
        res.json(await getPerChatMemoryStatus(ownerKeyForPairing(resolvePairingId(req))));
      } catch (e) {
        res.status(errorStatus(e)).json({ error: errorMessage(e) });
      }
    })();
  });

  app.get('/api/chat-memory/:conversationId', (req: Request, res: Response) => {
    void (async () => {
      try {
        // S18-H2 + Pass2 B01-L1: a GET never claims — an unclaimed
        // id is a 403, not a first-use claim by whoever read first.
        const owner = ownerKeyForPairing(resolvePairingId(req));
        if (!hasSessionAccessNoClaim(req.params.conversationId || '', resolvePairingId(req))) {
          res.status(403).json({ error: 'This conversation belongs to another browser.' });
          return;
        }
        const memory = await loadPerChatMemory(req.params.conversationId || '', owner);
        res.json({ memory });
      } catch (e) {
        res.status(errorStatus(e)).json({ error: errorMessage(e) });
      }
    })();
  });

  app.post('/api/chat-memory/:conversationId/record', (req: Request, res: Response) => {
    void (async () => {
      try {
        const turn = parseTurn(req.body);
        if (!turn) {
          res.status(400).json({ error: 'Provide { turn }.' });
          return;
        }
        // S18-H2: same ownership rule as the read — recording into
        // another pairing's conversation is a 403.
        const owner = ownerKeyForPairing(resolvePairingId(req));
        if (!ensureSessionAccess(req.params.conversationId || '', owner)) {
          res.status(403).json({ error: 'This conversation belongs to another browser.' });
          return;
        }
        const pairingId = resolvePairingId(req);
        const googleSub = pairingId ? (await getGoogleIdentity(pairingId).catch(() => null))?.uid ?? null : null;
        const memory = await runWithTurnIdentity({ ownerKey: owner, googleSub }, () =>
          recordChatTurn(req.params.conversationId || '', turn, { ownerKey: owner, googleSub }));
        res.json({ ok: true, updatedAtMs: memory ? memory.updatedAtMs : null });
      } catch (e) {
        res.status(errorStatus(e)).json({ error: errorMessage(e) });
      }
    })();
  });
}
