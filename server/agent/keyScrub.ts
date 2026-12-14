// Shared key-material scrubber (R4 M1).
//
// R2 N5 / R3 M2 put this regex in apiOrchestrator.ts, where it scrubbed
// the system-log store — but the key-state store is the other place raw
// provider error text lands, and keyState.ts cannot import
// apiOrchestrator.ts (apiOrchestrator imports keyState, so the import
// would be circular). The regex therefore lives here, in a module with
// no imports of its own, so every store that persists provider error
// text can scrub at its boundary: keyState.ts (persisted lastError),
// server/router/keys.ts (in-memory lastError) and apiOrchestrator.ts
// (system logs + in-memory key stats).
//
// A provider error body sometimes echoes the key that was sent with
// the request. Stored verbatim, the key persists to disk
// (data/key-state.json) and is surfaced by routerKeyStatus /
// getKeyPoolStatus — env keys are visible to every pairing, so one
// echoing 5xx would display a shared env key to every paired browser.
// Scrubbing keeps the diagnostic words (the network-error classifier
// reads lastError) and removes only key-shaped material.

/** Key-shaped values: Gemini `AIza…`, `sk-…` (OpenRouter/Anthropic),
 * classic `ghp_…` and fine-grained `github_pat_…` PATs, GitHub OAuth
 * (`gho_…`), user-to-server (`ghu_…`), server-to-server (`ghs_…`) and
 * refresh (`ghr_…`) tokens, Groq `gsk_…`,
 * Slack `xox[baprs]-…`, and `Bearer …` tokens.
 * SEC-M2 (full-code audit, Phase 2): Vertex Express `AQ.…` keys and
 * FreeLLMAPI `freellmapi-…` keys are real, supported key shapes in this
 * R2-P2-S05-L4: Grok `xai-…` / Cerebras `csk-…` shapes and a bare
 * `api_key=<value>` / `x-goog-api-key: <value>` echo (generic/custom
 * providers) are covered too.
 * R2-P3-S05-L2: the JSON-quoted echo form (`{"api_key":"<value>"}`,
 * `{"x-api-key":"<value>"}`, escaped or single-quoted variants) is
 * covered — optional quotes/backslashes around the name and value.
 * system (see testApiKey's `AQ.` handling) — without them here, a
 * provider error echoing one would survive the scrubber and land in
 * data/key-state.json `lastError` and the Keys tab.
 * RAM P02 M3: MCP credential shapes — Supabase `sbp_…` PATs, Stripe
 * `sk_live_…`/`rk_test_…` (underscore, not `sk-`) and `whsec_…`,
 * Sentry `sntrys_…` auth tokens and DSN URLs
 * (`https://<hex>@…ingest…sentry.io/…`, an ingest key in URL
 * userinfo), JWTs (`eyJ….….…`, Supabase service-role keys), and
 * Railway API tokens in context (`RAILWAY_API_TOKEN=<uuid>` — a
 * bare UUID is NOT scrubbed, it is usually a harmless project id).
 * The generic name=value arm also covers api/access/auth token. */
export const KEY_MATERIAL_RE =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)|AIza[0-9A-Za-z_-]{10,}|sk-[A-Za-z0-9_-]{8,}|[sr]k_(?:live|test)_[A-Za-z0-9]{8,}|whsec_[A-Za-z0-9]{8,}|sbp_[A-Za-z0-9_-]{10,}|sntrys_[A-Za-z0-9_-]{8,}|https?:\/\/[A-Fa-f0-9]{16,}@[^\s/'"<>]+|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|ghp_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{20,}|gho_[A-Za-z0-9]{20,}|ghu_[A-Za-z0-9]{20,}|ghs_[A-Za-z0-9]{20,}|ghr_[A-Za-z0-9]{20,}|gsk_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{8,}|AQ\.[A-Za-z0-9_-]{10,}|freellmapi-[A-Za-z0-9_-]{8,}|ci_live_[A-Za-z0-9_-]{8,}|sk_[A-Za-z0-9_-]{8,}|sk-bl-[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9_-]{8,}|csk-[A-Za-z0-9_-]{8,}|railway[^\s]{0,30}?token\\?["']?\s*[:=]\s*\\?["']?[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}|(?:api[_-]?key|api[_-]?token|access[_-]?token|auth[_-]?token)\\?["']?\s*[:=]\s*\\?["']?\S+|Bearer\s+\S+|Basic\s+[A-Za-z0-9+/=]{8,}|sntryu_[A-Za-z0-9_-]{8,}|GOCSPX-[A-Za-z0-9_-]{8,}|rnd_[A-Za-z0-9_-]{8,}|sb_secret_[A-Za-z0-9_-]{8,}|hf_[A-Za-z0-9_-]{8,}|(?:refresh[_-]?token|client[_-]?secret|password|passwd|secret|token|cookie|session|authorization|x-goog-api-key|x-api-key)\\?["']?\s*[:=]\s*\\?["']?[^\s"',;]+|(?:api[ _-]?key|access[_-]?token|auth[_-]?token|token|secret|password)\s+is\s+\S+|\b[A-Fa-f0-9]{64}\b(?=[^\n]{0,40}sentry)|sentry[^\n]{0,40}?\b[A-Fa-f0-9]{64}\b/gi;

const LANE_TOKEN_ENV_NAMES = [
  'FREEAI_API_TOKEN', 'ZAI_API_KEY', 'AGNES_API_KEY', 'REQUESTY_API_KEY',
  'CLOUDFLARE_WORKERS_AI_TOKEN', 'XKIRO_API_KEY', 'SAMBANOVA_API_KEY',
  'ROUTEWAY_API_KEY', 'BAZAARLINK_API_KEY', 'NARA_API_KEY',
  'TOKENHARBOR_API_KEY', 'NSCALE_API_KEY', 'NOVITA_API_KEY',
  'SEALION_API_KEY', 'BYTEZ_API_KEY', 'MORPH_API_KEY',
  'SENSENOVA_API_KEY', 'PUBLICAI_API_KEY', 'INFERENCE_NET_API_KEY',
  'LONGCAT_API_KEY',
  // Pass1 A23-M1: server/worker/router/MCP env secrets, exact-value scrubbed.
  'SERVER_AUTH_TOKEN','BROWSER_WORKER_KEY','WORKER_SHARED_SECRET','KEY_POOL_ENCRYPTION_KEY',
  'RENDER_API_KEY','FREE_LLM_API_KEY','ROUTER_API_KEY','GEMINI_API_KEYS','GROQ_API_KEYS',
  'OPENROUTER_API_KEYS','SUPABASE_ACCESS_TOKEN','STRIPE_SECRET_KEY','SENTRY_AUTH_TOKEN',
  'RAILWAY_API_TOKEN','GOOGLE_OAUTH_CLIENT_SECRET','FIREBASE_PRIVATE_KEY',
] as const;

/** Replace key-shaped values in free text with a placeholder.
 * Also scrubs the EXACT configured free-lane token values (audit 9:
 * a lane token with an unrecognised shape echoed in an error body
 * must never persist). Values are read from env, never logged. */
export function scrubKeyMaterial(text: string, literalSecrets?: readonly (string | null | undefined)[]): string {
  let out = text || '';
  for (const value of literalSecrets ?? []) {
    if (value && value.length >= 4 && out.includes(value)) out = out.split(value).join('[key-redacted]');
  }
  for (const name of LANE_TOKEN_ENV_NAMES) {
    const raw = process.env[name];
    if (!raw) continue;
    const cleaned = raw.trim().replace(/^(['"])(.*)\1$/, '$2').trim();
    for (const value of new Set([raw, cleaned])) {
      if (!value) continue;
      if (value.length >= 8) { if (out.includes(value)) out = out.split(value).join('[key-redacted]'); }
      else {
        const esc = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        out = out.replace(new RegExp(`(?<![A-Za-z0-9_-])${esc}(?![A-Za-z0-9_-])`, 'g'), '[key-redacted]');
      }
    }
  }
  return out.replace(KEY_MATERIAL_RE, '[key-redacted]');
}

/** Pass1 A23-M2/L2: one scrubbed log line for an error — message+stack
 * scrubbed and capped, custom props/cause objects dropped, CR/LF in
 * the tag stripped so a name cannot forge log lines. */
export function scrubbedErrorText(err: unknown, cap = 2000): string {
  const raw = err instanceof Error ? (err.stack || err.message) : String(err ?? '');
  return scrubKeyMaterial(raw).slice(0, cap);
}
export function logError(tag: string, err: unknown): void {
  const safeTag = String(tag || 'error').replace(/[\r\n]+/g, ' ').slice(0, 120);
  console.error(`[${safeTag}] ${scrubbedErrorText(err)}`);
}
export function scrubLogField(value: string | undefined, cap = 120): string | undefined {
  if (value === undefined) return undefined;
  return scrubKeyMaterial(String(value).replace(/[\r\n]+/g, ' ')).slice(0, cap);
}
