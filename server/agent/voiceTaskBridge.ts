// Voice-task bridge — the decision layer between a live call's spoken
// turns and the typed chat's execution path.
//
// A spoken turn reaches here AFTER the Live session transcribed it
// (server/agent/voiceLive.ts flushes the user turn and hands it over).
// The bridge asks the SAME question the typed path asks, with the SAME
// function (decideIntent from intentGate.ts — the typed path calls it
// at apiOrchestrator.ts:6406):
//   - casual (greeting, small talk, a general question) -> NOT handled
//     here: the Live model already answered it by voice, and running the
//     chat loop as well would speak the answer twice.
//   - task (build, fix, browse, search, files, code, deploy, ...) ->
//     run the turn through runChatTurnAsText (the exact typed-message
//     path: POST /api/gemini/chat -> handleOrchestratedChat), so a spoken
//     "build me a website" or "open the browser and do X" executes
//     exactly like the same typed message — same agent loop, same tools,
//     same browser driving, same chat-history save.
//
// The caller (voiceLive.ts) speaks the returned text back to the user by
// injecting it into the Live session, and forwards `live_browser` /
// `preview_ready` / `action` events to the browser as they arrive, so
// the browser tab opens and the preview appears exactly like a typed
// turn's.
//
// Free models only: nothing here picks a model — the orchestrated chat
// owns the chains. Keys stay server-side (the runner never sees one).
//
// The executor types live in voiceLive.ts and are imported type-only,
// so this file adds no import cycle (voiceLive itself imports nothing
// from here at runtime).
import { decideIntent, classifyIntentLocal, type MidTaskState } from './intentGate.ts';
import { recordVoiceUsageRow } from './usage.ts';
import { isKeyPoolReadFailed } from './userKeyPools.ts';
import { isGoogleIdentityReadError } from './googleSignIn.ts';
import {
  runChatTurnAsText,
  type ChatTurnResult,
} from './chatTurnRunner.ts';
import type {
  VoiceTurnExecutor,
  VoiceTurnOutcome,
  VoiceTurnRequest,
} from './voiceLive.ts';

/** Injectable turn runner (production default: runChatTurnAsText).
 * Tests inject a fake that records the request and returns canned text,
 * so no model call or file write is ever needed to prove the wiring. */
export type VoiceTurnRunner = (
  req: Parameters<typeof runChatTurnAsText>[0],
  options: Parameters<typeof runChatTurnAsText>[1],
) => Promise<ChatTurnResult>;

export interface VoiceTurnExecutorOptions {
  runTurn?: VoiceTurnRunner;
}

export function createVoiceTurnExecutor(
  options: VoiceTurnExecutorOptions = {},
): VoiceTurnExecutor {
  const runTurn = options.runTurn ?? runChatTurnAsText;
  return async (req: VoiceTurnRequest): Promise<VoiceTurnOutcome> => {
    const text = (req.text || '').trim();
    if (!text) return { handled: false };
    // The SAME intent routing as a typed message (apiOrchestrator
    // calls decideIntent on the same inputs). A mid-task confirmation
    // ("হ্যাঁ" after the agent asked a question) counts as a task when
    // this call already executed one — the state flag carries what the
    // transcript alone cannot (the transcript never mentions tools).
    const state: MidTaskState | undefined = req.calledAnyTool
      ? { calledAnyTool: true }
      : undefined;
    let intent: Awaited<ReturnType<typeof decideIntent>>;
    try {
      // Pass3 C08-M3: meter the fast-model classification when the
      // local check is unclear (a real provider call, previously
      // invisible in Usage).
      const needsModel = classifyIntentLocal(text, req.history ?? [], state) === 'unclear';
      intent = await decideIntent(text, req.history ?? [], state, req.ownerKey, req.googleSub);
      if (needsModel) {
        recordVoiceUsageRow({
          sessionId: req.conversationId,
          ownerKey: req.ownerKey,
          googleSub: req.googleSub ?? null,
          model: 'intent-classifier',
          provider: 'gemini',
          note: 'voice-intent (estimate)',
          promptTokens: Math.ceil(text.length / 4) + 80,
          completionTokens: 2,
        });
      }
    } catch (err: unknown) {
      // R2-P2-S18-M4: decideIntent deliberately rethrows coded
      // key-pool/identity read failures — nothing ran and nothing
      // was saved. Surface the honest plain message as a not-saved
      // outcome (the session keeps the user line in the record and
      // speaks this), instead of letting it become a generic
      // "handled" failure that drops the spoken turn.
      if (isKeyPoolReadFailed(err)) {
        return { handled: true, saved: false, error: 'Could not read your key pool — please try again.' };
      }
      if (isGoogleIdentityReadError(err)) {
        return { handled: true, saved: false, error: 'Could not verify your sign-in — please try again.' };
      }
      throw err;
    }
    if (intent === 'casual') return { handled: false };
    // Task: the exact typed-message execution path. pairingId is the
    // owner key, or null for the legacy slot (ownerKeyForPairing maps
    // null -> 'legacy', so this round-trips the caller's identity).
    const result = await runTurn(
      {
        messages: [{ role: 'user', parts: [{ text }] }],
        sessionId: req.conversationId,
        pairingId: req.ownerKey === 'legacy' ? null : req.ownerKey,
        googleSub: req.googleSub ?? null,
      },
      { onEvent: req.onEvent },
    );
    return {
      handled: true,
      text: result.text,
      ...(result.previewUrl ? { previewUrl: result.previewUrl } : {}),
      ...(result.error ? { error: result.error } : {}),
      // R2-P2-S18-M7: a timed-out turn that is still running keeps
      // the session's serial queue blocked until it settles.
      ...(result.stillRunning ? { stillRunning: result.stillRunning } : {}),
    };
  };
}
