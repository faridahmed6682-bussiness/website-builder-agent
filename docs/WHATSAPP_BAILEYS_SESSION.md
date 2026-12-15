# WhatsApp real session (Baileys) — feasibility + durable store design

Assessed 2026-12-16 against site main (pairing scaffold in
`server/agent/whatsappPairing.ts`, routes in `server.ts`).
Verdict: **not safely shippable on the current Render free tier.**
The pairing endpoints stay honest (`available:false`, `start` →
501, `blocker:"WHATSAPP_NO_ALWAYS_ON_HOST"`) until one unblock
option below is chosen by the owner. No pairing code or connected
state is ever fabricated.

## What is solvable: durable credentials on an ephemeral disk

Baileys' default `useMultiFileAuthState` writes session files to
disk; on Render free those vanish on restart/redeploy and the
linked device is silently logged out. That part has a proven
in-repo solution — the same pattern as saved browser logins
(`server/agent/browserProfileStore.ts`):

- Store under Firestore `nexus_users/{uid}/whatsappSession/…`
  (one doc per Baileys key category: `creds`, `pre-key-*`,
  `session-*`, `sender-key-*`, `app-state-sync-*`), accessed with
  the server service account (`FIREBASE_SERVICE_ACCOUNT_JSON`
  env only, REST like `fcmPush.ts`; never on the worker).
- Every value AES-256-GCM encrypted before it leaves the process:
  HKDF-SHA256 from `KEY_POOL_ENCRYPTION_KEY` (domain-separated
  info string, e.g. `nexus-whatsapp-session-v1`, per-uid salt),
  AAD bound to `uid + doc id`. Refuse to store under an ephemeral
  or malformed key (browserProfileStore precedent); rotating the
  encryption key orphans the session and forces a re-pair — say
  so in the UI, never silently.
- Baileys `keys.get/set` map onto batched Firestore reads/writes;
  `creds.update` debounced (creds change on every reconnect).
  Signal-key writes must be durable before the socket uses them,
  or ratchet state desyncs and messages become undecryptable.
- Single-instance lease: a Firestore doc with owner instance id +
  heartbeat; a second instance must not open the same session
  (WhatsApp answers `connectionReplaced`/440 and the two sockets
  log each other out in a loop). Redeploy overlap is exactly when
  this bites.
- Disconnect = Baileys `logout()` + delete the whole
  `whatsappSession` collection. Credentials are never logged,
  never returned by any endpoint, never sent to the worker or to
  generated code (worker env deliberately holds no Firebase or
  secret vars — `render.yaml`; it executes generated code).

## What blocks shipping it today (exact)

1. **No always-on host.** Render Free sleeps after 15 min idle
   (`docs/CHAT_AGENT_SITE.md`). A linked-device session is a
   persistent WebSocket: sleep kills it, inbound messages are not
   received while asleep, and "connected" would be false most of
   the day. Reconnect-on-wake from stored creds is possible, but
   that is a sometimes-connected session, not the real session
   the app contract implies — shipping it as "connected" would
   break the honesty rule.
2. **RAM.** Both services are 512 MB with a 256 MB heap cap
   (`render.yaml`); the api service has a proven OOM history
   (heap OOM restarts recorded in render.yaml comments). A Baileys
   socket + signal store + message sync in the api process risks
   OOM-killing the whole site, not just WhatsApp. The worker is
   the wrong home for credentials (point above) and is also
   512 MB free + sleeps.
3. **Unofficial automation / ban risk.** Baileys is not an
   official WhatsApp API. Linked-device automation can get the
   owner's personal number restricted or banned. That risk needs
   the owner's explicit, informed acceptance — it cannot be
   assumed.
4. **Unprovable without the owner.** Pairing requires entering
   the code on his phone; no code-side test can prove a real
   session. Shipping an unproven transport violates the
   audit-before-push / zero-known-bugs rule.

## Unblock options (owner decision, in order)

- **A. Always-on host** (paid Render instance or another
  always-on machine): implement the store above + Baileys
  transport behind `setWhatsAppTransport`, lease, reconnect with
  backoff, `loggedOut` → clear store + honest not_connected.
  Owner accepts ban risk; pairing proven live with his phone.
- **B. Accept sleepy semantics explicitly**: reconnect-on-wake
  only, status reports `connected` only while the socket is
  actually open, messages received only while awake. Still needs
  ban-risk acceptance + live pairing proof + RAM measurement
  under a real build load before push.
- **C. Official WhatsApp Business Platform API**: different
  product (business number, templates, Meta approval, per-message
  pricing) — not a personal linked device.

Until then: status `not_connected`/`available:false` +
`blocker`, `start`/chats/messages/send 501, wa.me hand-off in the
app. That is the best honest version, and it is what ships.
