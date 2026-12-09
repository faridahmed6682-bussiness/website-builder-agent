// GitHub OAuth "Connect GitHub" tests — authorize flow + server-lock hardening.
//
// Run: npx tsx server/agent/__tests__/test-github-oauth.ts
// Exit 0 on pass, non-zero on failure.
//
// Pins (no live GitHub needed — the token exchange is tested against a
// stubbed fetch, and the token store is never touched):
//   - Server lock REMOVED (2026-12-05, user order "হ্যাঁ, তালা খুলে দাও"):
//     /github/oauth/start is now public like every other /api route —
//     anyone with the public URL can start the flow and complete it with
//     THEIR GitHub account, overwriting the stored token (accepted
//     tradeoff of the removal). /github/oauth/callback stays open as
//     before (GitHub's redirect cannot carry the site token; the
//     one-time state protects it), as does /health. Legitimate
//     preflights carry Origin and are terminated by the CORS middleware
//     in server.ts.
//   - OAuth state: unique values, consume-once, unknown states rejected.
//   - buildAuthorizeUrl: github.com authorize URL, scope=repo, state.
//   - getOAuthCallbackUrl: APP_URL > RENDER_EXTERNAL_URL > Host > Origin.
//   - isOAuthConfigured: needs BOTH client id and secret.
//   - exchangeCodeForToken: success returns the token; a GitHub error
//     body throws its description; a non-JSON body throws the HTTP status.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Response } from 'express';

// H2 (audit slice 29): this test used to run the real OAuth state
// lifecycle against the REAL data/github-oauth-states.json and then
// unconditionally deleted it — destroying any pre-existing real
// in-flight OAuth states. It now runs in a throwaway temp dir: the
// module is imported AFTER chdir, so production's DATA_DIR (resolved
// from process.cwd() at import time) points at the temp dir, and the
// real states file is snapshotted before and proven untouched after.
const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-github-oauth-'));
const ORIG_CWD = process.cwd();
const REAL_STATES_FILE = path.join(ORIG_CWD, 'data', 'github-oauth-states.json');
const realStatesBefore: string | null = await fs.readFile(REAL_STATES_FILE, 'utf-8').catch(() => null);
process.chdir(TMP_DIR);

const {
  buildAuthorizeUrl,
  consumeOAuthState,
  exchangeCodeForToken,
  getOAuthCallbackUrl,
  isOAuthConfigured,
  newOAuthState,
} = await import('../githubAuth.ts');

const failures: string[] = [];
let checks = 0;

function check(name: string, fn: () => void): void {
  checks += 1;
  try {
    fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

// ---------------------------------------------------------------------------
// fetch stub for exchangeCodeForToken
// ---------------------------------------------------------------------------

const origFetch = globalThis.fetch;

interface CapturedCall {
  url: string;
  init: RequestInit;
}

function stubFetch(ok: boolean, status: number, jsonValue: unknown): CapturedCall[] {
  const calls: CapturedCall[] = [];
  globalThis.fetch = ((url: unknown, init?: unknown) => {
    calls.push({ url: String(url), init: init ?? {} });
    return Promise.resolve({
      ok,
      status,
      json: () => {
        if (jsonValue instanceof Error) return Promise.reject(jsonValue);
        return Promise.resolve(jsonValue);
      },
    } as unknown as Response);
  }) as unknown as typeof fetch;
  return calls;
}

function restoreFetch(): void {
  globalThis.fetch = origFetch;
}

// ---------------------------------------------------------------------------
// env helpers
// ---------------------------------------------------------------------------

const ENV_KEYS = [
  'GITHUB_OAUTH_CLIENT_ID',
  'GITHUB_OAUTH_CLIENT_SECRET',
  'APP_URL',
  'RENDER_EXTERNAL_URL',
] as const;

type EnvKey = (typeof ENV_KEYS)[number];

function saveEnv(): Record<EnvKey, string | undefined> {
  const saved = {} as Record<EnvKey, string | undefined>;
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  return saved;
}

function restoreEnv(saved: Record<EnvKey, string | undefined>): void {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) Reflect.deleteProperty(process.env, k);
    else process.env[k] = saved[k];
  }
}

function setEnv(key: EnvKey, value: string | undefined): void {
  if (value === undefined) Reflect.deleteProperty(process.env, key);
  else process.env[key] = value;
}

async function main(): Promise<void> {
  const savedEnv = saveEnv();
  const statesFile = path.join(TMP_DIR, 'data', 'github-oauth-states.json');
  try {
    // --- Server lock REMOVED (2026-12-05, user order): /api/* is
    // public — no token gate on /github/oauth/start anymore. The
    // checks below pin the removal (no requireServerAuth mount in
    // server.ts) and keep the parts that still matter: the OAuth
    // start route still exists, and CORS still terminates
    // Origin-carrying preflights itself.
    check('server.ts mounts no requireServerAuth anywhere (lock removed)', () => {
      const here = path.dirname(fileURLToPath(import.meta.url));
      const serverSrc = fsSync.readFileSync(path.join(here, '../../../server.ts'), 'utf-8');
      assert.strictEqual(serverSrc.includes('requireServerAuth'), false, 'server.ts must not reference requireServerAuth');
      assert.strictEqual(serverSrc.includes('initServerAuth()'), false, 'server.ts must not initialise the server token');
      assert.ok(serverSrc.includes('/github/oauth/start'), 'the OAuth start route must still be registered');
    });
    check('CORS still terminates Origin-carrying OPTIONS itself (server.ts)', () => {
      const here = path.dirname(fileURLToPath(import.meta.url));
      const serverSrc = fsSync.readFileSync(path.join(here, '../../../server.ts'), 'utf-8');
      const optionsAt = serverSrc.indexOf("if (req.method === 'OPTIONS')");
      assert.ok(optionsAt >= 0, 'CORS OPTIONS termination not found in server.ts');
      const corsBlock = serverSrc.slice(optionsAt, optionsAt + 2000);
      assert.ok(
        corsBlock.includes('res.status(allowed ? 204 : 403).end()'),
        'CORS must end Origin-carrying OPTIONS itself (204 allowed / 403 otherwise)',
      );
    });

    // --- OAuth configured flag. ------------------------------------------
    setEnv('GITHUB_OAUTH_CLIENT_ID', undefined);
    setEnv('GITHUB_OAUTH_CLIENT_SECRET', undefined);
    check('unconfigured when both env vars are missing', () => {
      assert.strictEqual(isOAuthConfigured(), false);
    });
    setEnv('GITHUB_OAUTH_CLIENT_ID', 'id-only');
    check('unconfigured when only the client id is set', () => {
      assert.strictEqual(isOAuthConfigured(), false);
    });
    setEnv('GITHUB_OAUTH_CLIENT_SECRET', 'secret-here');
    check('configured when both env vars are set', () => {
      assert.strictEqual(isOAuthConfigured(), true);
    });

    // --- Callback URL precedence. ----------------------------------------
    setEnv('APP_URL', 'https://app.example.com/');
    setEnv('RENDER_EXTERNAL_URL', 'https://render.example.com');
    check('APP_URL wins for the callback URL', () => {
      assert.strictEqual(
        getOAuthCallbackUrl('', 'other.example.com'),
        'https://app.example.com/api/github/oauth/callback',
      );
    });
    setEnv('APP_URL', undefined);
    check('RENDER_EXTERNAL_URL is next for the callback URL', () => {
      assert.strictEqual(
        getOAuthCallbackUrl('', 'other.example.com'),
        'https://render.example.com/api/github/oauth/callback',
      );
    });
    setEnv('RENDER_EXTERNAL_URL', undefined);
    check('localhost host gets http for the callback URL', () => {
      assert.strictEqual(
        getOAuthCallbackUrl('', 'localhost:3000'),
        'http://localhost:3000/api/github/oauth/callback',
      );
    });
    check('IPv6 loopback is local too (L2)', () => {
      // '[::1]:3000' used to split on ':' into '[', which matched
      // neither localhost nor 127.0.0.1 and refused local development
      // over IPv6 loopback.
      assert.strictEqual(
        getOAuthCallbackUrl('', '[::1]:3000'),
        'http://[::1]:3000/api/github/oauth/callback',
      );
    });
    check('remote host without APP_URL / RENDER_EXTERNAL_URL is refused (L-R2-12)', () => {
      // A spoofed Host header used to steer the post-OAuth redirect to
      // an attacker host; the OAuth start is refused instead.
      assert.throws(
        () => getOAuthCallbackUrl('', 'site.onrender.com'),
        /APP_URL/,
      );
    });
    check('no host or origin gives a relative callback URL', () => {
      assert.strictEqual(getOAuthCallbackUrl('', ''), '/api/github/oauth/callback');
    });

    // --- Authorize URL shape. --------------------------------------------
    setEnv('GITHUB_OAUTH_CLIENT_ID', 'test-client-id');
    setEnv('GITHUB_OAUTH_CLIENT_SECRET', 'test-client-secret');
    {
      const url = new URL(
        buildAuthorizeUrl('https://site.example.com/api/github/oauth/callback', 'state-abc'),
      );
      check('authorize URL points at github.com', () => {
        assert.strictEqual(url.hostname, 'github.com');
        assert.strictEqual(url.pathname, '/login/oauth/authorize');
      });
      check('authorize URL carries client_id, redirect_uri, scope=repo, state', () => {
        assert.strictEqual(url.searchParams.get('client_id'), 'test-client-id');
        assert.strictEqual(
          url.searchParams.get('redirect_uri'),
          'https://site.example.com/api/github/oauth/callback',
        );
        assert.strictEqual(url.searchParams.get('scope'), 'repo');
        assert.strictEqual(url.searchParams.get('state'), 'state-abc');
      });
    }

    // --- State lifecycle: unique, consume-once, unknown rejected. --------
    {
      const a = await newOAuthState();
      const b = await newOAuthState();
      check('states are unique', () => {
        assert.notStrictEqual(a, b);
      });
      const firstConsume = await consumeOAuthState(a);
      check('a fresh state consumes once', () => {
        assert.strictEqual(firstConsume, true);
      });
      const secondConsume = await consumeOAuthState(a);
      check('the same state cannot be consumed twice', () => {
        assert.strictEqual(secondConsume, false);
      });
      const unknownConsume = await consumeOAuthState('no-such-state');
      check('an unknown state is rejected', () => {
        assert.strictEqual(unknownConsume, false);
      });
      // b stays valid in THIS test's isolated states file (10 min
      // expiry); it is discarded with the temp dir, never with the
      // real data/github-oauth-states.json.
      check('the second state is a non-empty value', () => {
        assert.ok(b.length > 0);
      });
      check('states were persisted to the isolated states file, not the real one', () => {
        const raw = fsSync.readFileSync(statesFile, 'utf-8');
        const parsed: unknown = JSON.parse(raw);
        assert.ok(parsed !== null && typeof parsed === 'object', 'isolated states file must hold a JSON object');
        assert.ok(b in (parsed as Record<string, unknown>), 'unconsumed state b must be persisted in the isolated file');
        assert.ok(!(a in (parsed as Record<string, unknown>)), 'consumed state a must not remain in the isolated file');
      });
    }

    // --- Token exchange (stubbed fetch). ----------------------------------
    {
      const calls = stubFetch(true, 200, { access_token: 'gho_test_token' });
      try {
        const token = await exchangeCodeForToken(
          'code-123',
          'https://site.example.com/api/github/oauth/callback',
        );
        check('exchange returns the access token', () => {
          assert.strictEqual(token, 'gho_test_token');
        });
        check('exchange posts to github.com with client_id, code, redirect_uri', () => {
          assert.strictEqual(calls.length, 1);
          assert.strictEqual(calls[0].url, 'https://github.com/login/oauth/access_token');
          assert.strictEqual(calls[0].init.method, 'POST');
          const rawBody = calls[0].init.body;
          assert.ok(typeof rawBody === 'string', 'request body must be a string');
          const body: unknown = JSON.parse(rawBody);
          assert.ok(isRecord(body), 'request body must be a JSON object');
          assert.strictEqual(body.client_id, 'test-client-id');
          assert.strictEqual(body.code, 'code-123');
          assert.strictEqual(body.redirect_uri, 'https://site.example.com/api/github/oauth/callback');
          assert.strictEqual(typeof body.client_secret, 'string');
        });
      } finally {
        restoreFetch();
      }
    }
    {
      stubFetch(false, 400, { error: 'bad_verification_code', error_description: 'The code has expired.' });
      try {
        let message = '';
        try {
          await exchangeCodeForToken('code-bad', 'https://site.example.com/api/github/oauth/callback');
        } catch (err) {
          message = err instanceof Error ? err.message : String(err);
        }
        check('a GitHub error body throws its description', () => {
          assert.strictEqual(message, 'The code has expired.');
        });
      } finally {
        restoreFetch();
      }
    }
    {
      stubFetch(false, 502, new SyntaxError('Unexpected token <'));
      try {
        let message = '';
        try {
          await exchangeCodeForToken('code-bad', 'https://site.example.com/api/github/oauth/callback');
        } catch (err) {
          message = err instanceof Error ? err.message : String(err);
        }
        check('a non-JSON error body throws the HTTP status', () => {
          assert.ok(message.includes('502'), `got: ${message}`);
        });
      } finally {
        restoreFetch();
      }
    }
    {
      stubFetch(true, 200, {});
      try {
        let threw = false;
        try {
          await exchangeCodeForToken('code-ok', 'https://site.example.com/api/github/oauth/callback');
        } catch {
          threw = true;
        }
        check('a 200 without an access_token throws', () => {
          assert.strictEqual(threw, true);
        });
      } finally {
        restoreFetch();
      }
    }

    console.log(`\ngithub-oauth: ${String(checks - failures.length)}/${String(checks)} checks passed`);
    if (failures.length > 0) {
      console.log('failures:');
      for (const f of failures) console.log(`  - ${f}`);
      process.exitCode = 1;
    }
  } finally {
    restoreEnv(savedEnv);
    restoreFetch();
    // No deletion of any states file here: the isolated temp dir is
    // removed after main() returns (below), and the REAL
    // data/github-oauth-states.json must never be touched by this test.
  }
}

main()
  .catch((err: unknown) => {
    console.log(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    // Prove the real states file survived this test byte-identical —
    // the old finally deleted it unconditionally.
    const realStatesAfter: string | null = await fs
      .readFile(REAL_STATES_FILE, 'utf-8')
      .catch(() => null);
    if (realStatesAfter !== realStatesBefore) {
      console.error('FAIL: the real data/github-oauth-states.json changed during this test');
      process.exitCode = 1;
    }
    process.chdir(ORIG_CWD);
    await fs.rm(TMP_DIR, { recursive: true, force: true });
  });
