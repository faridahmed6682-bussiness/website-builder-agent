> **HISTORICAL (2026-12-02 audit)** — most findings here are long fixed; do not read as current truth. Current audit state lives in the pass reports.

# Slice 15 — Voice + calling audit (READ-ONLY)

## Summary (3 lines)
- Files read: `server/agent/voiceLive.ts` (1015 lines), `server/agent/voiceTts.ts`, `server/agent/keyState.ts` (lease/failure rules), `server/agent/perChatMemory.ts` (`recordChatTurn` only), `src/lib/liveCall.ts`, `src/lib/voiceAudio.ts`, `src/lib/serverAuth.ts` (token storage), `src/components/VoiceCall.tsx`, `src/components/VoiceInput.tsx`, `src/components/voiceTtsPlayer.ts`, plus both voice test files and a partial `server.ts` read (capped at 50 KB). No exec/git/npm/build/test command was run; no file other than this one was written.
- Findings: **2 Critical, 3 High, 5 Medium, 5 Low.** No finding below is a re-report of a 4x-final-audit fix: the R2/R3 voice fixes I could check in-slice are still present (transcript caps R2-F9/R3-M3, 401→disableKey R2-F05, error classification R3-F10, revoke-closes-sessions R2-L4). Nothing below is attributed to merges 043f127 / 5061437 / 723aa3d / 6d305fb — git was out of scope for this slice, and the two Criticals are baked into both sides' own test files, i.e. they predate any recent-merge regression shape.
- Model currency verified by web search (2026-12-02): live models `gemini-3.8-live` / `gemini-3.8-live-extended-thinking` are current GA (15 Sep 2026). TTS models are NOT current — see C2.

## Critical

### C1. Server and client speak different WS dialects — live transcripts, speaking state, barge-in and end-of-call never reach the UI
- **Where:** server sends `transcript`/`interrupted`/`turn-complete`/`status`/`ended` — `server/agent/voiceLive.ts:710` (`interrupted`), `:714` (`turn-complete`), `:731` (`transcript`, role `user`), `:739` (`transcript`, role `model`), `:879` (`ended`); client only accepts `ready`/`user_transcript`/`assistant_transcript`/`audio`/`speaking`/`error` — `src/lib/liveCall.ts:139` (`parseLiveServerMessage`), `:152` (`user_transcript`), `:167` (`speaking`), `:180` (anything else → `null`, dropped); `src/lib/liveCall.ts:378` (`onLiveMessage`).
- **What breaks (user-visible):** (a) No live transcript ever appears in the call bar or the chat — `onUserTurn`/`onAssistantTurn` never fire, so the user talks to a call that shows nothing they or the model said; the turn only persists server-side at close (`voiceLive.ts:867` `saveTurn`). (b) The client never enters `speaking` state — the server never sends `speaking`, so `VoiceCall` is stuck on "Listening…" and the speaking waveform/status branch (`src/components/VoiceCall.tsx:43`) is dead. (c) Local barge-in is dead twice over: `onMicLevel` only stops playback when `state === 'speaking'` (`src/lib/liveCall.ts:440`), which is unreachable, AND the server's `interrupted` message (`voiceLive.ts:710`) is dropped by the parser, so queued model audio keeps playing over the user after an interruption. (d) `ended` is dropped, so a server-side end is only learned via socket close.
- **Proof it is structural, not a typo:** the two test files encode opposite dialects — `server/agent/__tests__/test-voice-live.ts` asserts the server dialect (`transcript`, `interrupted`), `src/lib/__tests__/test-live-call.ts` asserts the client dialect (`user_transcript`, `speaking`). No test ever connects a real `LiveCallClient` to the real proxy, so the split was never caught. The server header comment (`voiceLive.ts:13-27`) claims "the Slice-3 client implements it" — it does not.
- **Fix:** pick ONE contract and align both sides (e.g. server emits `user_transcript`/`assistant_transcript` + `speaking`, or the client parses `transcript`/`interrupted`/`turn-complete`/`status`/`ended`), then add one end-to-end test that drives a real `LiveCallClient` against `attachVoiceLive` with a fake Live backend and asserts a transcript round-trips into `onUserTranscript` and an `interrupted` stops playback.
- **Regression?** No — not a 4x-audit regression and not attributable to 043f127 / 5061437 / 723aa3d / 6d305fb from code alone; both dialects are baked into their own long-standing test files.

### C2. TTS migration NOT done — both TTS models shut down 18 Dec 2026, 16 days from this audit
- **Where:** `server/agent/voiceTts.ts:27-29` — `TTS_PRIMARY_MODEL = 'gemini-2.5-flash-preview-tts'`, `TTS_FALLBACK_MODEL = 'gemini-2.5-pro-preview-tts'`.
- **What breaks:** verified against Google's deprecation page via web search: both models list 18 Dec 2026 as earliest shutdown, replacements `gemini-3.8-flash-tts` / `gemini-3.8-flash-lite-tts` (GA 22 Sep 2026). After shutdown every key 404s on both models. `speakText` treats 404 as "other 4xx — bad request, not a bad key, move on unrecorded" (`voiceTts.ts:238`), so it burns all keys × both dead models and then throws 502 "Gemini TTS failed on every configured key" (`voiceTts.ts:242-246`). Spoken replies die entirely, with a misleading key-failure message; there is no model-retired signal anywhere.
- **Fix:** switch `TTS_MODELS` to `['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts']` now (before 18 Dec), and treat HTTP 404 as a model-level failure: skip remaining keys on that model and surface a distinct "voice model retired" error instead of a key error.
- **Regression?** No — the 2.5 models were the original Slice-1 choice; the shutdown date moved (17 Nov → 18 Dec) and the code was never updated.

## High

### H1. The global 4-session cap is not enforced — only per-pairing counts are checked
- **Where:** `server/agent/voiceLive.ts:99` (`VOICE_LIVE_MAX_SESSIONS = 4`); `:990` — `if (ownSessions >= Math.min(deps.maxSessions, voiceLiveCapFor(ownerKey)))`. `liveSessions.size` is never compared to the global cap anywhere in `attachVoiceLive` (`voiceLive.ts:948-994`).
- **What breaks:** the owner can hold 4 sessions AND a second pairing 2 more (`voiceLive.ts:142`, `:146-148`) = 6 concurrent Live sessions, each with a Google socket + audio buffering, on Render Free (512 MB). The comment at `voiceLive.ts:988` claims "The configured global cap still binds" — it does not.
- **Fix:** add a `liveSessions.size >= deps.maxSessions` check (before the per-pairing check) returning the same 503. Add a two-pairing cap test — the existing cap test (`test-voice-live.ts` §6) only exercises one pairing, so it cannot catch this.
- **Regression?** Not a 4x-audit regression as far as the code shows; the S18-M3/R1 per-pairing cap replaced rather than augmented the global check.

### H2. Live calls never record into the open chat — `conversationId` is unreachable from the shipped client
- **Where:** server accepts `?conversationId=` (`server/agent/voiceLive.ts:960-962`) and `config` messages (`voiceLive.ts:758` area, `bindVoiceConversationId` at `:167-177`); but `buildLiveWsUrl(origin, token)` takes no conversation id (`src/lib/liveCall.ts:187-191`), `LiveCallClient` has no conversation-id option, `VoiceCallProps` has no `conversationId` field (`src/components/VoiceCall.tsx:24-35`), and the client never sends `config`.
- **What breaks:** every live call records into the fallback conversation — `default` for legacy, `voice-<owner>` otherwise (`voiceLive.ts:154-157`, `:475-476`). Speak in Chat B and the transcript lands in Chat A / the default chat's history and per-chat memory.
- **Fix:** thread the active session id App → `VoiceCall` → `LiveCallClient` → `?conversationId=` on the WS URL (and/or as the first `config` message), reusing the server's existing ownership binding.
- **Regression?** No — the server-side plumbing was built for a client that never arrived; not a recent-merge regression.

### H3. TTS records into any caller-supplied conversation with no ownership check (cross-pairing write)
- **Where:** `server/agent/voiceTts.ts:283-287` — `recordChatTurn(conversationId, …)` with `conversationId` taken verbatim from the request body (no `bindVoiceConversationId` / `ensureSessionAccess`), unlike the live path (`voiceLive.ts:167-177`, `:475-476`). `recordChatTurn` itself (`server/agent/perChatMemory.ts`) performs no ownership check — it reads/writes `data/chats/<safe-id>.memory.json` and the Firestore doc for any id.
- **What breaks:** any paired non-owner browser can inject turns into another pairing's per-chat memory and poison its rolling summary (`refreshSummary` falls back to the caller-supplied turn text). No chat-history read is exposed this way — severity is capped because it is write-only memory poisoning, not a leak — but it is a real cross-pairing write the S18 isolation wave was meant to close.
- **Fix:** bind the id exactly like the live path (reuse `bindVoiceConversationId` with the caller's owner key; drop/ignore a foreign id) before calling `recordChatTurn`.

## Medium

### M1. Key lease (10 min) is never refreshed during a live call — long calls lose key exclusivity
- **Where:** lease acquired with `KEY_LEASE_TTL_MS` (`server/agent/voiceLive.ts:283`); nothing re-leases while the session is live; released only in `releaseLease` on teardown (`voiceLive.ts:862`). `liveLease` in `server/agent/keyState.ts` treats an expired lease as no lease.
- **What breaks:** after 10 minutes another session/coder can lease the same key mid-call — two Live sessions sharing one key's quota, and a 429 on the shared key can kill the call. (The session itself keeps working — Google knows nothing of leases — so this is quota contention, not a hard break.)
- **Fix:** heartbeat re-lease every ~5 min while live (`leaseKey` refreshes for the same holder), or take a longer TTL for live sessions. Note `isKeyUsable` does not consider leases at all — the lease only blocks at acquisition time.

### M2. TTS does not participate in key leasing at all
- **Where:** `speakText` iterates `listProviderKeys` and calls `generateTtsAudio` with no `leaseKey`/`releaseKey` (`server/agent/voiceTts.ts:209-214`), while live calls lease (`voiceLive.ts:283`).
- **What breaks:** concurrent TTS + live (or parallel TTS) calls can share one key; a TTS burst can 429 the key a live call is holding, and the live call's lease does nothing to stop it.
- **Fix:** lease the key for the duration of each `generateTtsAudio` attempt (short TTL) and release afterwards, reusing the live `keyStore` lease.

### M3. No overall timeout on TTS failover — worst case is minutes of sequential 60 s attempts
- **Where:** `server/agent/voiceTts.ts:209-214` loops models × keys; each `generateTtsAudio` carries its own 60 s `AbortSignal` timeout, with no deadline across the loop. The client fetch in `speakReply` (`src/components/voiceTtsPlayer.ts`) has no timeout — only `stopSpeaking` aborts it.
- **What breaks:** with several keys × 2 models of stalled connections, the user waits up to ~10 min for a 502 with no error shown. Realistically failures are fast HTTP errors, so this bites only on hung upstreams — but then the UI hangs with no feedback.
- **Fix:** enforce an overall deadline (e.g. 30 s) across the loop, and add an `AbortSignal.timeout` to the client fetch.

### M4. Double-recording hazard once C1 is fixed (latent today)
- **Where:** server saves the turn at close — `saveTurn` + `recordTurn` (`server/agent/voiceLive.ts:867`, `:872`) — AND the client appends final transcripts via `onUserTurn`/`onAssistantTurn` (`src/components/VoiceCall.tsx`, refs forwarded to App, which appends them as `ChatMessage`s and persists them).
- **What breaks:** today the client path is dead (C1), so no duplication occurs. The moment the protocol is aligned, the same turn lands twice in chat history (server `saveChatTurn` + App append).
- **Fix:** pick one owner of recording before fixing C1 — e.g. client appends for display only, or the server skips `saveTurn` when the client confirms receipt; at minimum add a dedupe key (session id + turn hash).

### M5. A full pool (503) is indistinguishable from a sleeping server, so the client burns wake-retries on it
- **Where:** server rejects over-cap upgrades with 503 (`server/agent/voiceLive.ts:990-991`); client treats any close/error as "not ready" (`src/lib/liveCall.ts:352`, `:373-374`) and retries 3× with 5 s / 15 s / 30 s "waking up" delays (`src/lib/liveCall.ts:284-292`).
- **What breaks:** a user hitting a full pool waits ~50 s being told the service is waking up, when it can never succeed until someone hangs up.
- **Fix:** send a distinct close code/reason or a pre-close `{type:'error', code:'pool-full'}` the client recognises, and fail fast with "too many live calls — close one and retry" instead of waking.

## Low

### L1. `PcmPlayer` can wedge permanently on a bad sample rate
- **Where:** `src/lib/voiceAudio.ts:188-189` sets `pumping = true` then calls `createBuffer(1, len, sampleRate)` with no try/catch; `stop()` (`:175-182`) does not reset `pumping`, so every later `play()` returns early at `:185` — playback dead for the page lifetime, no error surfaced, queue growing unboundedly. The client accepts any finite sample rate (`src/lib/liveCall.ts:162`, `:394` passes it through).
- **What breaks:** only reachable if the proxy ever sends a bad rate (it sends 24000 today), so this is defence-in-depth, not a live bug.
- **Fix:** validate sample rate (8000–48000) in `parseLiveServerMessage` and wrap `createBuffer` so a throw resets `pumping`.

### L2. TTS voice allowlist is missing 3 of Google's 30 prebuilt voices
- **Where:** `server/agent/voiceTts.ts:33-38` lists 27 voices; web check confirms 30, including `Zephyr`, `Orus`, `Achernar`.
- **What breaks:** requesting `Zephyr` (a standard voice) gets 400 "Unknown voice".
- **Fix:** add `Zephyr`, `Orus`, `Achernar` (and re-check the list against Google's docs when doing the C2 migration).

### L3. Sub-16 kHz mic input is mislabelled as 16 kHz
- **Where:** `downsampleTo16k` passes input below 16 kHz through unchanged (`src/lib/voiceAudio.ts:111-112`, doc comment admits it), but the caller still sends it as 16 kHz PCM16 (`src/lib/voiceAudio.ts:285`).
- **What breaks:** an 8 kHz source would arrive at half speed. Rare (typical `AudioContext` is 44.1/48 kHz).
- **Fix:** upsample (or drop the frame with a warning) when `ctx.sampleRate < 16000`.

### L4. Misleading "no keys" error when keys exist but are all leased/parked
- **Where:** `server/agent/voiceLive.ts:582-586` returns code `no-keys` / "No usable Gemini key is configured for live calls" whenever `triedAny` is false — including when keys exist but all fail `isUsable` / `isOverBudget` / `lease`.
- **What breaks:** the user is told to configure a key when the real state is "all keys busy / cooling down".
- **Fix:** distinguish no-keys-configured from all-keys-unavailable in the returned code/message.

### L5. Mic stays hot through wake-retries while no call exists
- **Where:** mic starts before any WS attempt (`src/lib/liveCall.ts:242-256`) and stays open through the 5 s / 15 s / 30 s retry sleeps (`:284-292`); frames are dropped by the state gate (`:420`) but the tracks keep running.
- **What breaks:** the mic indicator stays on for up to ~50 s with no live call (battery/privacy nit, not a leak — `cleanupAudio` runs on every exit path).
- **Fix:** start the mic after the first successful `ready`, or stop it between retry attempts and restart on success.

## Verified good (checked, no finding)
- **WS auth:** paired `nexus_auth` cookie or one-time `?token=` checked at upgrade (`voiceLive.ts:972`, 401 at `:973`); revoked pairings get 403 (`:978-979`). `req.url` is parsed, never logged; `checkVoiceLiveAuth` contains no logging; client appends the token once (`liveCall.ts:187-191`, "Callers must never log the returned URL"); token lives in `localStorage` (`src/lib/serverAuth.ts`, `getServerToken`) and is never sent to another origin.
- **Key failover accounting:** 401 → 24 h park + permanent `disableKey` (`voiceLive.ts:292`, `keyState.ts` `recordKeyFailure`); 429 → RPM max(65 s, Retry-After), RPD → midnight Pacific; message-sniffing only accepts HTTP-error phrasing (R3-F10, `voiceLive.ts:247-265`) so transcript fragments cannot disable a key. Failover order (models, then keys) matches the design; test pins 429 → next key.
- **Watchdogs:** 20 s setup watchdog both sides (`voiceLive.ts:97`, client `liveCall.ts:352`); failure falls back to push-to-talk with a visible message.
- **No orphaned sessions on disconnect:** `ws` close/error handlers delete from the set and call `close()` (`voiceLive.ts:994-1004`); `close()` (`:843`) is idempotent, clears the watchdog, unblocks the setup waiter, closes the Live handle, releases the lease, flushes the pending turn (`:854`), and closes the browser socket. `closeAllVoiceLiveSessions` exists for shutdown; revoke closes only that pairing's sessions (R2-L4, `:916-920`).
- **Transcript caps:** 200 turns/side, 16 KB pending turn, 8 KB per line (`voiceLive.ts:105`, `:117-118`) — the R2-F9/R3-M3 fixes are intact.
- **Transcript ownership (live path):** `bindVoiceConversationId` (`voiceLive.ts:167-177`) + constructor fallback to the caller's own default (`:475-476`) + mid-call switch refusal — no cross-chat leak on the live path. (The TTS path lacks this — see H3.)
- **Mic errors are honest:** `MIC_DENIED` vs `MIC_UNAVAILABLE` are distinct, fail fast before any WS attempt (`liveCall.ts:258-263`; `voiceAudio.ts:261`, `:270-272`), and surface in a visible error bubble with a push-to-talk switch (`VoiceCall.tsx` error bubble). Mic tracks are stopped on every exit path (`stopMic`, `cleanupAudio`).
- **Live model IDs current:** `gemini-3.8-live` / `gemini-3.8-live-extended-thinking` (`voiceLive.ts:91-94`) are GA since 15 Sep 2026 (verified by web search).
- **TTS char cap:** 5000 server-side (`voiceTts.ts:40` area, `MAX_TTS_CHARS`), client sanitises to 4000 (`voiceTtsPlayer.ts:77`); TTS returns audio bytes + metadata only, never key material; TTS 401 also disables the key (`voiceTts.ts:234-236`).
- **No key/token in client payloads:** both sides' tests assert it; server messages carry no model names or keys.

## Could not verify (no execution allowed in this slice)
- Whether `POST /api/voice/speak`'s registration in `server.ts` actually sits after the global `app.use('/api', requireServerAuth)` mount — the `server.ts` read was capped at 50 KB before reaching the registration; the global mount was seen, and `voiceTts.ts`'s module comment asserts the mount covers it.
- Whether `saveChatTurn` (`server/agent/memory.ts`, out of slice) does any ownership check — irrelevant to H3, since the TTS path does not call it.
- Whether the Google SDK accepts `gemini-3.8-live-extended-thinking` without `thinkingConfig` — the model ID is confirmed GA by web sources; no live call was made (forbidden in this slice).
- Any runtime behaviour (real call, real TTS audio) — no execution was permitted.
