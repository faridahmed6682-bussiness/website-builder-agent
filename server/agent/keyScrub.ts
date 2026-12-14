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

/** Key-shaped values + header/context arms.
 * Pass3 C23-H2: prefixed/compound credential names
 * (WORKER_SHARED_SECRET, MY_CUSTOM_API_KEY, sessionToken,
 * secretAccessKey, X-CSRF-Token, passphrase), Set-Cookie, and ANY
 * Authorization scheme (ApiKey/Negotiate/Digest/Hawk incl. their
 * response=/mac= params) are covered, not just Bearer/Basic/Token.
 * C23-M2: signed-URL params (sig/X-Amz-*), #fragment tokens, empty-
 * user DSNs (redis://:pass@), token-as-username URLs, curl -u,
 * netrc password, URL-encoded Authorization.
 * C23-M5/L5 over-scrub guards: placeholder values (your-…, example,
 * <…>, ${…}) survive; Bearer/Basic and query values must look opaque
 * (digit/symbol or long) so prose ("Bearer authentication is used",
 * ?key=keyboard-shortcuts, Cookie: consent=yes) survives, while a
 * short password/Bearer value WITH a digit still scrubs. */
const PLACEHOLDER = String.raw`(?!(?:your[-_]|example|placeholder|changeme|xxx+|test[-_]?key|dummy|<|\$\{))`;
const VALUE_SHAPE = String.raw`(?:"` + PLACEHOLDER + String.raw`[^"\s]{8,}"|'` + PLACEHOLDER + String.raw`[^'\s]{8,}'|` + PLACEHOLDER + String.raw`(?!(?:process\.env|import\.meta|true|false|null|undefined)\b)(?![A-Za-z_$][\w$]*\()(?=[^\s"',;]{8,})(?=[^\s"',;]*[0-9\-_./+=]|[^\s"',;]{16,})[^\s"',;]+)`;
// Opaque header value: 4+ chars with a digit/symbol, or 16+ chars.
const OPAQUE = String.raw`(?=[^\s"',;]*[0-9\-_./+=]|[^\s"',;]{16,})[^\s"',;]{4,}`;
const CRED_NAME = String.raw`(?:api[_-]?key|api[_-]?token|access[_-]?token|auth[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|csrf[_-]?token|client[_-]?secret|secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|access[_-]?key|auth[_-]?key|encryption[_-]?key|signing[_-]?key|signing[_-]?secret|webhook[_-]?secret|passphrase|password|passwd|secret|token|session)`;
export const KEY_MATERIAL_RE = new RegExp([
  String.raw`-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)`,
  // URL-encoded Authorization header (C23-M2).
  String.raw`authorization(?:%3a|%3d)(?:%20|\+)*(?:[A-Za-z][\w-]*(?:%20|\+)+)?[^\s"',;&%]+(?:%[0-9A-Fa-f]{2}[^\s"',;&%]*)*`,
  // Authorization Digest/Hawk: scheme + comma params (response=/mac=).
  String.raw`(?<![A-Za-z0-9_-])authorization\\?["']?\s*[:=]\s*\\?["']?\s*(?:Digest|Hawk)\s+(?:[A-Za-z_][\w-]*\s*=\s*(?:\\?["'][^"']*\\?["']|[^\s,;]+))(?:\s*,\s*[A-Za-z_][\w-]*\s*=\s*(?:\\?["'][^"']*\\?["']|[^\s,;]+))*`,
  // Authorization: any scheme + opaque value + trailing params.
  String.raw`(?<![A-Za-z0-9_-])authorization\\?["']?\s*[:=]\s*\\?["']?\s*` + PLACEHOLDER + String.raw`(?:[A-Za-z][\w-]*\s+)?` + OPAQUE + String.raw`(?:\s*,\s*[A-Za-z_][\w-]*\s*=\s*\\?["']?[^\s"',;]+\\?["']?)*`,
  // Set-Cookie / Cookie: every pair on the line, but only when some
  // pair value looks opaque (consent=yes; theme=dark survives, and
  // document.cookie is code, not a header — dot lookbehind).
  String.raw`(?<![A-Za-z0-9_.-])(?:set-cookie|cookie)\\?["']?\s*[:=]\s*\\?["']?(?=[^\r\n"']*=[^\s;"']*(?:[0-9\-_./+=]|[^\s;"']{15,}))[^\r\n"']*=[^\r\n"']*`,
  String.raw`(?<![A-Za-z0-9_-])(?:x-goog-api-key|x-api-key|x-auth-token|x-auth|x-session-id|x-csrf-token|x-access-token)\\?["']?(?:\s*[:=]\s*|\s+)\\?["']?` + PLACEHOLDER + OPAQUE,
  String.raw`(?<![A-Za-z0-9_-])Bearer\s+` + PLACEHOLDER + String.raw`(?=[^\s\\"',;]*[0-9\-_./+=]|[^\s\\"',;]{16,})[^\s\\"',;]{4,}`,
  String.raw`(?<![A-Za-z0-9_-])Basic\s+(?=[A-Za-z0-9+/=]*[0-9+/=])[A-Za-z0-9+/=]{8,}`,
  // Sentry-style DSN (hex public key as username): the WHOLE url
  // goes, host included — this arm must precede the userinfo arms
  // below, which would otherwise consume only scheme+key and leave
  // the ingest host/project id behind.
  String.raw`https?:\/\/[A-Fa-f0-9]{16,}@[^\s/'"<>]+`,
  // URL userinfo (empty user allowed: redis://:pass@host) and
  // token-as-username (https://<long-opaque>@github.com/…).
  String.raw`(?<![A-Za-z0-9+.-])[a-z][a-z0-9+.-]*://[^\s/'"<>@:]*:[^\s/'"<>@]+@`,
  String.raw`(?<![A-Za-z0-9+.-])[a-z][a-z0-9+.-]*://(?=[^\s/'"<>@]{16,}@)(?=[^\s/'"<>@]*[0-9\-_])[^\s/'"<>@]+@`,
  // Sensitive query/fragment params; value must carry a digit or be
  // 24+ chars (?key=keyboard-shortcuts survives).
  String.raw`[?&#](?:key|api[_-]?key|access[_-]?token|auth[_-]?token|id[_-]?token|token|secret|password|client[_-]?secret|sig|signature|x-amz-signature|x-amz-credential|session)=` + PLACEHOLDER + String.raw`(?=[^\s&"'<>]*[0-9]|[^\s&"'<>]{24,})[^\s&"'<>]+`,
  // curl -u user:pass / --user user:pass; netrc password <value>.
  String.raw`(?:^|\s)(?:-u|--user)\s+` + PLACEHOLDER + String.raw`[^\s:'"]+:[^\s'"]+`,
  String.raw`(?<![A-Za-z0-9_-])password\s+(?!is\b)` + PLACEHOLDER + String.raw`(?=[^\s"',;]*[0-9\-_./+=]|[^\s"',;]{12,})[^\s"',;]{4,}`,
  // Provider shapes (anchored prefixes).
  String.raw`(?<![A-Za-z0-9_-])(?:AIza[0-9A-Za-z_-]{10,}|sk-[A-Za-z0-9_-]{8,}|[sr]k_(?:live|test)_[A-Za-z0-9]{8,}|whsec_[A-Za-z0-9]{8,}|sbp_[A-Za-z0-9_-]{10,}|sntrys_[A-Za-z0-9_-]{8,}|sntryu_[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{20,}|(?:gho_|ghu_|ghs_|ghr_)[A-Za-z0-9]{20,}|gsk_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{8,}|AQ\.[A-Za-z0-9_-]{10,}|freellmapi-[A-Za-z0-9_-]{8,}|ci_live_[A-Za-z0-9_-]{8,}|sk_[A-Za-z0-9_-]{8,}|sk-bl-[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9_-]{8,}|csk-[A-Za-z0-9_-]{8,}|GOCSPX-[A-Za-z0-9_-]{8,}|rnd_[A-Za-z0-9_-]{8,}|sb_secret_[A-Za-z0-9_-]{8,}|hf_[A-Za-z0-9_-]{8,}|ya29\.[A-Za-z0-9_-]{10,}|AKIA[0-9A-Z]{16}|pplx-[A-Za-z0-9_-]{8,}|r8_[A-Za-z0-9_-]{8,}|npm_[A-Za-z0-9_-]{8,}|pypi-[A-Za-z0-9_-]{8,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,})`,
  String.raw`(?<![A-Za-z0-9_-])1\/\/0[A-Za-z0-9_-]{10,}`,
  String.raw`\b\d{8,10}:[A-Za-z0-9_-]{35}\b`,
  String.raw`(?<![A-Za-z0-9_-])[MN][A-Za-z0-9_-]{23,}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}`,
  String.raw`eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}`,
  String.raw`railway[^\s]{0,30}?token\\?["']?\s*[:=]\s*\\?["']?[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}`,
  // Short password/passphrase values (C23-L5): quoted 4+ chars.
  String.raw`(?<![A-Za-z0-9_-])(?:[A-Za-z0-9]+[_-])*(?:password|passwd|passphrase)\\?["']?\s*[:=]\s*(?:"` + PLACEHOLDER + String.raw`[^"\s]{4,}"|'` + PLACEHOLDER + String.raw`[^'\s]{4,}'|` + PLACEHOLDER + String.raw`(?=[^\s"',;]*[0-9\-_./+=])[^\s"',;]{4,})`,
  // Generic name=value, optional prefix segments (C23-H2) and an
  // optional _id/_value suffix (private_key_id, access_key_id).
  String.raw`(?<![A-Za-z0-9_-])(?:[A-Za-z0-9]+[_-])*` + CRED_NAME + String.raw`(?:[_-](?:id|value))?\\?["']?\s*[:=]\s*\\?["']?` + VALUE_SHAPE,
  // camelCase compounds: sessionToken, webhookSecret, secretAccessKey…
  String.raw`(?<![A-Za-z0-9_-])[A-Za-z][A-Za-z0-9]*(?:Secret|Token|Password|Passphrase|ApiKey|AccessKey|PrivateKey|SecretKey|KeyId)(?:Id)?\\?["']?\s*[:=]\s*\\?["']?` + VALUE_SHAPE,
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
  // Every secret env var the code reads, exact-value scrubbed (bare
  // echoes included). Pass3 C23-M1 adds the GSC trio, DATABASE_URL
  // and the MCP child-env GitHub token name.
  'SERVER_AUTH_TOKEN','BROWSER_WORKER_KEY','WORKER_SHARED_SECRET','KEY_POOL_ENCRYPTION_KEY','BROWSER_PROFILE_ENCRYPTION_KEY',
  'RENDER_API_KEY','FREE_LLM_API_KEY','ROUTER_API_KEY','GEMINI_API_KEYS','GROQ_API_KEYS',
  'OPENROUTER_API_KEYS','SUPABASE_ACCESS_TOKEN','STRIPE_SECRET_KEY','SENTRY_AUTH_TOKEN',
  'RAILWAY_API_TOKEN','GOOGLE_OAUTH_CLIENT_SECRET','FIREBASE_PRIVATE_KEY',
  'GITHUB_TOKEN','GITHUB_OAUTH_CLIENT_SECRET','GITHUB_TOKEN_ENCRYPTION_KEY',
  'FIREBASE_CONFIG_ENCRYPTION_KEY','FIREBASE_CONFIG_ENCRYPTION_KEY_PREVIOUS',
  'FIREBASE_SERVICE_ACCOUNT_JSON','GOOGLE_OAUTH_REFRESH_TOKEN','GEMINI_API_KEY',
  'GROQ_API_KEY','OPENROUTER_API_KEY','RENDER_DEPLOY_HOOK_URL','SHARE_TOKEN_SECRET',
  'FREE_TIER_IDENTITY_SALT','FIREBASE_TOKEN','CEREBRAS_API_KEY','MISTRAL_API_KEY',
  'XAI_API_KEY','SUPABASE_SERVICE_ROLE_KEY','SUPABASE_ANON_KEY',
  'GSC_CLIENT_SECRET','GSC_REFRESH_TOKEN','GSC_ACCESS_TOKEN','DATABASE_URL',
  'GITHUB_PERSONAL_ACCESS_TOKEN','WHATSAPP_ACCESS_TOKEN','FACEBOOK_PAGE_ACCESS_TOKEN',
] as const;
// Only the plural key pools are comma-split (C23-M1): splitting e.g.
// FIREBASE_SERVICE_ACCOUNT_JSON turned JSON fragments into exact-
// scrub strings and bloated the set.
const PLURAL_POOL_ENV_NAMES = new Set(['GEMINI_API_KEYS', 'GROQ_API_KEYS', 'OPENROUTER_API_KEYS']);

const escapeRe = (v: string): string => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

interface ExactSet { fingerprint: string; longRe: RegExp | null; shortRe: RegExp | null }
let exactCache: ExactSet | null = null;

/** Exact configured secret values as two cached regexes (C23-M3:
 * the set used to be rebuilt + includes()-scanned per call). The
 * cache key is a fingerprint of the listed env vars, so a rotated
 * key is picked up on the next call. Values are read from env,
 * never logged. */
function exactSet(): ExactSet {
  const fingerprint = LANE_TOKEN_ENV_NAMES.map((n) => process.env[n] ?? '').join('\0');
  if (exactCache && exactCache.fingerprint === fingerprint) return exactCache;
  const exact = new Set<string>();
  for (const name of LANE_TOKEN_ENV_NAMES) {
    const raw = process.env[name];
    if (!raw) continue;
    const cleaned = raw.trim().replace(/^(['"])(.*)\1$/, '$2').trim();
    exact.add(raw); exact.add(cleaned);
    if (PLURAL_POOL_ENV_NAMES.has(name)) {
      for (const part of cleaned.split(/[,;\n]+/)) {
        const v = part.trim().replace(/^(['"])(.*)\1$/, '$2').trim();
        if (v) exact.add(v);
      }
    }
    if (name === 'FIREBASE_SERVICE_ACCOUNT_JSON') {
      // Extract just the private_key value; never comma fragments.
      try {
        const parsed = JSON.parse(cleaned) as Record<string, unknown>;
        if (typeof parsed.private_key === 'string' && parsed.private_key) exact.add(parsed.private_key);
      } catch { /* not JSON — raw/cleaned above still cover echoes */ }
    }
  }
  const values = [...exact].filter((v) => v.length >= 4).sort((a, b) => b.length - a.length);
  const long = values.filter((v) => v.length >= 8);
  const short = values.filter((v) => v.length < 8);
  exactCache = {
    fingerprint,
    longRe: long.length ? new RegExp(long.map(escapeRe).join('|'), 'g') : null,
    shortRe: short.length
      ? new RegExp(`(?<![A-Za-z0-9_-])(?:${short.map(escapeRe).join('|')})(?![A-Za-z0-9_-])`, 'g')
      : null,
  };
  return exactCache;
}

/** Replace key-shaped values in free text with a placeholder.
 * Also scrubs the EXACT configured secret env values (plural pools
 * split per key) and any literalSecrets the caller passes (the
 * in-use key at provider-error boundaries — C23-L4). */
export function scrubKeyMaterial(text: string, literalSecrets?: readonly (string | null | undefined)[]): string {
  let out = text || '';
  for (const value of literalSecrets ?? []) {
    if (!value || !out.includes(value)) continue;
    if (value.length >= 8) out = out.split(value).join('[key-redacted]');
    else if (value.length >= 4) {
      out = out.replace(new RegExp(`(?<![A-Za-z0-9_-])${escapeRe(value)}(?![A-Za-z0-9_-])`, 'g'), '[key-redacted]');
    }
  }
  const { longRe, shortRe } = exactSet();
  if (longRe) { longRe.lastIndex = 0; out = out.replace(longRe, '[key-redacted]'); }
  if (shortRe) { shortRe.lastIndex = 0; out = out.replace(shortRe, '[key-redacted]'); }
  return out.replace(KEY_MATERIAL_RE, '[key-redacted]');
}

/** Deep-scrub every string (and object key) in a JSON-ish value —
 * the SSE/MCP/console boundary shape. Pass3 C23-H1: FAIL CLOSED —
 * beyond the depth/node budget a subtree becomes '[truncated]',
 * never the raw value (mirrors the worker's internalRoutes bound);
 * non-plain objects are scrubbed via their own enumerable entries
 * (class instances, Map/Set/Date/BigInt included) instead of
 * passing through. Circular refs become '[circular]'; scrubbed-key
 * collisions keep both values with a numeric suffix (C23-L3). */
export function scrubDeep<T>(value: T, depth = 0, budget: { nodes: number } = { nodes: 4096 }): T {
  return scrubDeepInner(value, depth, budget, new Set()) as T;
}
function scrubDeepInner(value: unknown, depth: number, budget: { nodes: number }, ancestors: Set<object>): unknown {
  if (budget.nodes-- <= 0) return '[truncated]';
  if (typeof value === 'string') return scrubKeyMaterial(value);
  if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value !== 'object') return '[truncated]'; // function/symbol
  if (depth > 32) return '[truncated]';
  if (ancestors.has(value)) return '[circular]';
  if (value instanceof Date) return scrubKeyMaterial(value.toISOString());
  if (value instanceof Error) return scrubbedErrorText(value, 4000);
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.map((v) => scrubDeepInner(v, depth + 1, budget, ancestors));
    if (value instanceof Map) {
      return [...value.entries()].map(([k, v]) => [
        scrubDeepInner(k, depth + 1, budget, ancestors),
        scrubDeepInner(v, depth + 1, budget, ancestors),
      ]);
    }
    if (value instanceof Set) return [...value.values()].map((v) => scrubDeepInner(v, depth + 1, budget, ancestors));
    if (ArrayBuffer.isView(value)) return '[truncated]';
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      let key = scrubKeyMaterial(k);
      if (key in out) {
        let n = 2;
        while (`${key} (${String(n)})` in out) n += 1;
        key = `${key} (${String(n)})`;
      }
      out[key] = scrubDeepInner(v, depth + 1, budget, ancestors);
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

/** Scrubbed error text — stack, cause chain and whitelisted scalar
 * props (status/code), capped. C23-L3: continuation lines are
 * prefixed so a crafted message cannot forge a fresh log line. */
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
  const scrubbed = scrubKeyMaterial(parts.join('\n')).slice(0, cap);
  const lines = scrubbed.split('\n');
  return lines.map((line, i) => (i === 0 ? line : `| ${line}`)).join('\n');
}
export function logError(tag: string, err: unknown): void {
  const safeTag = String(tag || 'error').replace(/[\r\n]+/g, ' ').slice(0, 120);
  console.error(`[${safeTag}] ${scrubbedErrorText(err)}`);
}
export function scrubLogField(value: string | undefined, cap = 120): string | undefined {
  if (value === undefined) return undefined;
  return scrubKeyMaterial(String(value).replace(/[\r\n]+/g, ' ')).slice(0, cap);
}

/** C23-L2: one shared route-error shape/status helper (was copied
 * into 5 route modules). A declared numeric status on the error
 * always wins over message wording, so a provider 500 whose message
 * contains "invalid" no longer surfaces as 400; message regex is
 * only the fallback for plain validation/not-found throws. */
export function routeErrorMessage(e: unknown): string {
  return scrubKeyMaterial(e instanceof Error && e.message ? e.message : 'Request failed.');
}
export function routeErrorStatus(e: unknown): number {
  const rec = (typeof e === 'object' && e !== null ? e : {}) as Record<string, unknown>;
  const declared = typeof rec.status === 'number' ? rec.status
    : typeof rec.statusCode === 'number' ? rec.statusCode : undefined;
  if (declared && declared >= 400 && declared < 600) return declared;
  const msg = e instanceof Error ? e.message : '';
  if (/not found|no such|does not exist/i.test(msg)) return 404;
  if (/invalid|must be|required|too (large|long|many)|exceeds|malformed/i.test(msg)) return 400;
  return 500;
}

let consoleScrubInstalled = false;
/** One shared console patch for BOTH entry points (api + worker) —
 * all levels, string/Error/object args deep-scrubbed, CR/LF in
 * plain string args flattened so an interpolated user-chosen name
 * cannot forge log lines. scrubDeep now converts circular/BigInt/
 * Date/Map values instead of dropping the payload (C23-L1).
 * Idempotent. */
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
