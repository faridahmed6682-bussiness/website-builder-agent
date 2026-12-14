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

/** Key-shaped values + header/context arms (Pass2 B23 H1/M3/M5).
 * H1: the authorization arm comes FIRST and consumes an optional
 * Bearer/Basic scheme word plus the value — previously the generic
 * name=value arm matched earlier ("Authorization: Bearer") and left
 * the opaque credential standing. Cookie consumes every pair on the
 * line. M3 shapes: ya29. OAuth, 1//0 refresh, ?key= query, URL
 * userinfo passwords, AKIA, secretKey camelCase, x-goog-api-key
 * space form, plus common third-party shapes reachable via tool
 * output (pplx-/r8_/npm_/pypi-/SG./Telegram/Discord).
 * M5 over-scrub guards: prefix shapes are anchored so task-/risk-
 * do not fire; generic name=value and "X is Y" arms require a
 * value with a digit/symbol (or 16+ chars) and never match plain
 * identifiers, function calls, booleans or process.env refs, so
 * ordinary code (`const token = getToken();`, `session: true`)
 * and prose ("api key is missing") survive intact. */
const VALUE_SHAPE = String.raw`(?:"[^"\s]{8,}"|'[^'\s]{8,}'|(?!(?:process\.env|import\.meta|true|false|null|undefined)\b)(?![A-Za-z_$][\w$]*\()(?=[^\s"',;]{8,})(?=[^\s"',;]*[0-9\-_./+=]|[^\s"',;]{16,})[^\s"',;]+)`;
export const KEY_MATERIAL_RE = new RegExp([
  String.raw`-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)`,
  // H1: authorization header, scheme + value, plain and JSON forms.
  String.raw`(?<![A-Za-z0-9_-])authorization\\?["']?\s*[:=]\s*\\?["']?\s*(?:Bearer|Basic|Token)?\s*[^\s"',;]+`,
  // Cookie: every pair on the line (value must contain a pair '=').
  String.raw`(?<![A-Za-z0-9_-])cookie\\?["']?\s*[:=]\s*\\?["']?[^\r\n"']*=[^\r\n"']*`,
  String.raw`(?<![A-Za-z0-9_-])(?:x-goog-api-key|x-api-key)\\?["']?(?:\s*[:=]\s*|\s+)\\?["']?[^\s"',;]+`,
  String.raw`(?<![A-Za-z0-9_-])Bearer\s+(?=[^\s"',;]*[0-9\-_./+=]|[^\s"',;]{16,})[^\s"',;]+`,
  String.raw`(?<![A-Za-z0-9_-])Basic\s+(?=[A-Za-z0-9+/=]*[0-9+/=])[A-Za-z0-9+/=]{8,}`,
  // URL userinfo password + sensitive query params.
  String.raw`[a-z][a-z0-9+.-]*://[^\s/'"<>@:]+:[^\s/'"<>@]+@`,
  String.raw`[?&](?:key|api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password|client[_-]?secret)=[^\s&"'<>]+`,
  // Provider shapes (anchored prefixes — M5).
  String.raw`(?<![A-Za-z0-9_-])(?:AIza[0-9A-Za-z_-]{10,}|sk-[A-Za-z0-9_-]{8,}|[sr]k_(?:live|test)_[A-Za-z0-9]{8,}|whsec_[A-Za-z0-9]{8,}|sbp_[A-Za-z0-9_-]{10,}|sntrys_[A-Za-z0-9_-]{8,}|sntryu_[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{20,}|(?:gho_|ghu_|ghs_|ghr_)[A-Za-z0-9]{20,}|gsk_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{8,}|AQ\.[A-Za-z0-9_-]{10,}|freellmapi-[A-Za-z0-9_-]{8,}|ci_live_[A-Za-z0-9_-]{8,}|sk_[A-Za-z0-9_-]{8,}|sk-bl-[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9_-]{8,}|csk-[A-Za-z0-9_-]{8,}|GOCSPX-[A-Za-z0-9_-]{8,}|rnd_[A-Za-z0-9_-]{8,}|sb_secret_[A-Za-z0-9_-]{8,}|hf_[A-Za-z0-9_-]{8,}|ya29\.[A-Za-z0-9_-]{10,}|AKIA[0-9A-Z]{16}|pplx-[A-Za-z0-9_-]{8,}|r8_[A-Za-z0-9_-]{8,}|npm_[A-Za-z0-9_-]{8,}|pypi-[A-Za-z0-9_-]{8,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,})`,
  String.raw`(?<![A-Za-z0-9_-])1\/\/0[A-Za-z0-9_-]{10,}`,
  String.raw`\b\d{8,10}:[A-Za-z0-9_-]{35}\b`,
  String.raw`(?<![A-Za-z0-9_-])[MN][A-Za-z0-9_-]{23,}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}`,
  String.raw`https?:\/\/[A-Fa-f0-9]{16,}@[^\s/'"<>]+`,
  String.raw`eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}`,
  String.raw`railway[^\s]{0,30}?token\\?["']?\s*[:=]\s*\\?["']?[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}`,
  // Generic name=value (incl. camelCase secretKey/privateKey — M3).
  String.raw`(?<![A-Za-z0-9_-])(?:api[_-]?key|api[_-]?token|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|access[_-]?key|auth[_-]?key|encryption[_-]?key|signing[_-]?key|password|passwd|secret|token|session)\\?["']?\s*[:=]\s*\\?["']?` + VALUE_SHAPE,
  String.raw`(?<![A-Za-z0-9_-])(?:api[ _-]?key|access[_-]?token|auth[_-]?token|token|secret|password)\s+is\s+` + VALUE_SHAPE,
  String.raw`\b[A-Fa-f0-9]{64}\b(?=[^\n]{0,40}sentry)|sentry[^\n]{0,40}?\b[A-Fa-f0-9]{64}\b`,
].join('|'), 'gi');

const LANE_TOKEN_ENV_NAMES = [
  'FREEAI_API_TOKEN', 'ZAI_API_KEY', 'AGNES_API_KEY', 'REQUESTY_API_KEY',
  'CLOUDFLARE_WORKERS_AI_TOKEN', 'XKIRO_API_KEY', 'SAMBANOVA_API_KEY',
  'ROUTEWAY_API_KEY', 'BAZAARLINK_API_KEY', 'NARA_API_KEY',
  'TOKENHARBOR_API_KEY', 'NSCALE_API_KEY', 'NOVITA_API_KEY',
  'SEALION_API_KEY', 'BYTEZ_API_KEY', 'MORPH_API_KEY',
  'SENSENOVA_API_KEY', 'PUBLICAI_API_KEY', 'INFERENCE_NET_API_KEY',
  'LONGCAT_API_KEY',
  // Pass1 A23-M1 + Pass2 B23-M2: every secret env var the code reads,
  // exact-value scrubbed (bare echoes included).
  'SERVER_AUTH_TOKEN','BROWSER_WORKER_KEY','WORKER_SHARED_SECRET','KEY_POOL_ENCRYPTION_KEY',
  'RENDER_API_KEY','FREE_LLM_API_KEY','ROUTER_API_KEY','GEMINI_API_KEYS','GROQ_API_KEYS',
  'OPENROUTER_API_KEYS','SUPABASE_ACCESS_TOKEN','STRIPE_SECRET_KEY','SENTRY_AUTH_TOKEN',
  'RAILWAY_API_TOKEN','GOOGLE_OAUTH_CLIENT_SECRET','FIREBASE_PRIVATE_KEY',
  'GITHUB_TOKEN','GITHUB_OAUTH_CLIENT_SECRET','GITHUB_TOKEN_ENCRYPTION_KEY',
  'FIREBASE_CONFIG_ENCRYPTION_KEY','FIREBASE_CONFIG_ENCRYPTION_KEY_PREVIOUS',
  'FIREBASE_SERVICE_ACCOUNT_JSON','GOOGLE_OAUTH_REFRESH_TOKEN','GEMINI_API_KEY',
  'GROQ_API_KEY','OPENROUTER_API_KEY','RENDER_DEPLOY_HOOK_URL','SHARE_TOKEN_SECRET',
  'FREE_TIER_IDENTITY_SALT','FIREBASE_TOKEN','CEREBRAS_API_KEY','MISTRAL_API_KEY',
  'XAI_API_KEY','SUPABASE_SERVICE_ROLE_KEY','SUPABASE_ANON_KEY',
] as const;

/** Replace key-shaped values in free text with a placeholder.
 * Also scrubs the EXACT configured secret env values (plural pools
 * split per key — B23-M2) and any literalSecrets the caller passes
 * (the in-use key at provider-error boundaries). Values are read
 * from env, never logged. */
export function scrubKeyMaterial(text: string, literalSecrets?: readonly (string | null | undefined)[]): string {
  let out = text || '';
  const exact = new Set<string>();
  for (const value of literalSecrets ?? []) if (value) exact.add(value);
  for (const name of LANE_TOKEN_ENV_NAMES) {
    const raw = process.env[name];
    if (!raw) continue;
    const cleaned = raw.trim().replace(/^(['"])(.*)\1$/, '$2').trim();
    exact.add(raw); exact.add(cleaned);
    // Plural pools: each comma/semicolon/newline-separated key alone.
    for (const part of cleaned.split(/[,;\n]+/)) {
      const v = part.trim().replace(/^(['"])(.*)\1$/, '$2').trim();
      if (v) exact.add(v);
    }
  }
  for (const value of exact) {
    if (!value || !out.includes(value)) continue;
    if (value.length >= 8) out = out.split(value).join('[key-redacted]');
    else if (value.length >= 4) {
      const esc = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(`(?<![A-Za-z0-9_-])${esc}(?![A-Za-z0-9_-])`, 'g'), '[key-redacted]');
    }
  }
  return out.replace(KEY_MATERIAL_RE, '[key-redacted]');
}

/** Deep-scrub every string (and object key) in a JSON-ish value —
 * the SSE/worker boundary shape (B23-H2/L4). Bounded depth/nodes;
 * non-plain values pass through unchanged. */
export function scrubDeep<T>(value: T, depth = 0, budget: { nodes: number } = { nodes: 4096 }): T {
  if (typeof value === 'string') return scrubKeyMaterial(value) as T;
  if (depth > 8 || budget.nodes-- <= 0 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => scrubDeep(v, depth + 1, budget)) as T;
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[scrubKeyMaterial(k)] = scrubDeep(v, depth + 1, budget);
  }
  return out as T;
}

/** Pass1 A23-M2/L2 + Pass2 B23-L2: scrubbed error text — stack,
 * cause chain and whitelisted scalar props (status/code), capped. */
export function scrubbedErrorText(err: unknown, cap = 2000): string {
  const parts: string[] = [];
  let cur: unknown = err;
  for (let depth = 0; depth < 4 && cur !== undefined && cur !== null; depth++) {
    if (cur instanceof Error) {
      parts.push(depth === 0 ? (cur.stack || cur.message) : `cause: ${cur.message}`);
      const rec = cur as unknown as Record<string, unknown>;
      const props = ['status', 'statusCode', 'code']
        .filter((k) => typeof rec[k] === 'string' || typeof rec[k] === 'number')
        .map((k) => `${k}=${String(rec[k])}`);
      if (props.length) parts.push(props.join(' '));
      cur = rec.cause;
    } else {
      parts.push(String(cur));
      break;
    }
  }
  return scrubKeyMaterial(parts.join('\n')).slice(0, cap);
}
export function logError(tag: string, err: unknown): void {
  const safeTag = String(tag || 'error').replace(/[\r\n]+/g, ' ').slice(0, 120);
  console.error(`[${safeTag}] ${scrubbedErrorText(err)}`);
}
export function scrubLogField(value: string | undefined, cap = 120): string | undefined {
  if (value === undefined) return undefined;
  return scrubKeyMaterial(String(value).replace(/[\r\n]+/g, ' ')).slice(0, cap);
}

let consoleScrubInstalled = false;
/** Pass2 B23-M1/L6: one shared console patch for BOTH entry points
 * (api + worker) — all levels, string/Error/object args deep-
 * scrubbed, CR/LF in plain string args flattened so an interpolated
 * user-chosen name cannot forge log lines. Idempotent. */
export function installConsoleScrub(): void {
  if (consoleScrubInstalled) return;
  consoleScrubInstalled = true;
  const formatArg = (a: unknown): unknown => {
    if (a instanceof Error) return scrubbedErrorText(a, 4000);
    if (typeof a === 'string') return scrubKeyMaterial(a.replace(/\r\n?/g, ' ').replace(/\n/g, ' | '));
    if (a === null || typeof a === 'number' || typeof a === 'boolean' || typeof a === 'bigint') return a;
    try {
      return scrubKeyMaterial(JSON.stringify(scrubDeep(a)) ?? String(a)).slice(0, 4000);
    } catch {
      return scrubKeyMaterial(String(a)).slice(0, 1000);
    }
  };
  for (const level of ['log', 'info', 'debug', 'warn', 'error'] as const) {
    const orig = console[level].bind(console);
    console[level] = (...args: unknown[]) => { orig(...args.map(formatArg)); };
  }
}
