// Audit Round 2, Pass 1, slice 27 — frontend lib fixes (706ff9a).
//
// Run: npx tsx server/agent/__tests__/test-r2p1-s27-frontend-lib.ts
// Exit 0 on pass, non-zero on failure.
//
// Behavioural where the code allows it without a DOM:
//   L1 — fetchTurnStatusDetailed: a 200 with an unparseable body is a
//     reachable server with no record (counts toward the silent poll's
//     missing-record give-up valve), not "unreachable".
//   L2 — serverAuth adoptPairing / fetchOwnPairingStatus resolve their
//     fallbacks on network failure instead of rejecting (both callers
//     assume they never throw).
//   L3 — buildSeoMeta JSON-LD escapes '<' so a '</script>' in the
//     title/description cannot close the script block early.
// Source-level (need a DOM / React, so asserted on the source):
//   M1 — SecretsModal bulk-add rollback setItem is try/caught, so a
//     quota failure can no longer strand the modal on its spinner.
//   L4 — useModalKeyboard open-focus uses the marked autofocus element
//     only when it is enabled and laid out, else the first focusable.
// M2 (multi-dot repo names) is pinned by
// server/agent/__tests__/test-repo-work-flow.ts +
// test-repo-work-guards.ts, which assert the client/server
// looksLikeRepoWorkFilePath parity.

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchTurnStatusDetailed } from '../../../src/lib/gemini';
import { adoptPairing, fetchOwnPairingStatus } from '../../../src/lib/serverAuth';
import { buildSeoMeta } from '../../../src/lib/designUtils';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '../../../src');

function read(rel: string): string {
  return fs.readFileSync(path.join(SRC, rel), 'utf8');
}

const HOOK = read('lib/useModalKeyboard.ts');
const SECRETS = read('components/SecretsModal.tsx');

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function assertPresent(haystack: string, needle: string, where: string): void {
  assert.ok(haystack.includes(needle), `${where} is missing ${JSON.stringify(needle)}`);
}

// Minimal fetch stub: only the surface the helpers under test touch.
type StubResponse = {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
};
const realFetch = (globalThis as { fetch?: unknown }).fetch;

function stubFetch(impl: (...args: unknown[]) => Promise<StubResponse> | StubResponse): void {
  (globalThis as { fetch: unknown }).fetch = impl as unknown as typeof fetch;
}

function restoreFetch(): void {
  if (realFetch === undefined) {
    delete (globalThis as { fetch?: unknown }).fetch;
  } else {
    (globalThis as { fetch: unknown }).fetch = realFetch;
  }
}

function jsonResponse(ok: boolean, body: unknown, throws = false): StubResponse {
  return {
    ok,
    status: ok ? 200 : 502,
    json: async () => {
      if (throws) throw new SyntaxError('Unexpected end of JSON input');
      return body;
    },
  };
}

// ---------------------------------------------------------------------------
// L1 — fetchTurnStatusDetailed
// ---------------------------------------------------------------------------

await check('L1: 200 with unparseable body is reachable, snapshot null', async () => {
  try {
    stubFetch(async () => jsonResponse(true, null, true));
    const r = await fetchTurnStatusDetailed('sess-1');
    assert.deepStrictEqual(r, { snapshot: null, reachable: true });
  } finally {
    restoreFetch();
  }
});

await check('L1: fetch throwing (offline) is unreachable', async () => {
  try {
    stubFetch(async () => {
      throw new Error('network down');
    });
    const r = await fetchTurnStatusDetailed('sess-1');
    assert.deepStrictEqual(r, { snapshot: null, reachable: false });
  } finally {
    restoreFetch();
  }
});

await check('L1: non-OK status is unreachable', async () => {
  try {
    stubFetch(async () => jsonResponse(false, null));
    const r = await fetchTurnStatusDetailed('sess-1');
    // Pass1 F7: httpStatus rides along for definitive-status handling.
    assert.deepStrictEqual(r, { snapshot: null, reachable: false, httpStatus: 502 });
  } finally {
    restoreFetch();
  }
});

await check('L1: 200 with exists:false is reachable, snapshot null', async () => {
  try {
    stubFetch(async () => jsonResponse(true, { exists: false }));
    const r = await fetchTurnStatusDetailed('sess-1');
    assert.deepStrictEqual(r, { snapshot: null, reachable: true });
  } finally {
    restoreFetch();
  }
});

await check('L1: 200 with a valid snapshot returns it, reachable', async () => {
  const snapshot = {
    exists: true,
    turnId: 't-1',
    sessionId: 'sess-1',
    status: 'running',
    startedAt: 1,
    updatedAt: 2,
  };
  try {
    stubFetch(async () => jsonResponse(true, snapshot));
    const r = await fetchTurnStatusDetailed('sess-1');
    assert.strictEqual(r.reachable, true);
    assert.deepStrictEqual(r.snapshot, snapshot);
  } finally {
    restoreFetch();
  }
});

await check('L1: empty session id is unreachable without fetching', async () => {
  let called = false;
  try {
    stubFetch(async () => {
      called = true;
      return jsonResponse(true, null);
    });
    const r = await fetchTurnStatusDetailed('');
    assert.deepStrictEqual(r, { snapshot: null, reachable: false });
    assert.strictEqual(called, false);
  } finally {
    restoreFetch();
  }
});

// ---------------------------------------------------------------------------
// L2 — serverAuth never rejects on network failure
// ---------------------------------------------------------------------------

await check('L2: adoptPairing resolves false when fetch throws', async () => {
  try {
    stubFetch(async () => {
      throw new Error('network down');
    });
    assert.strictEqual(await adoptPairing('p-1'), false);
  } finally {
    restoreFetch();
  }
});

await check('L2: adoptPairing resolves res.ok otherwise', async () => {
  try {
    stubFetch(async () => jsonResponse(false, null));
    assert.strictEqual(await adoptPairing('p-1'), false);
    stubFetch(async () => jsonResponse(true, null));
    assert.strictEqual(await adoptPairing('p-1'), true);
  } finally {
    restoreFetch();
  }
});

await check('L2: fetchOwnPairingStatus resolves the fallback when fetch throws', async () => {
  try {
    stubFetch(async () => {
      throw new Error('network down');
    });
    assert.deepStrictEqual(await fetchOwnPairingStatus(), { pairingId: null, isOwner: false });
  } finally {
    restoreFetch();
  }
});

await check('L2: fetchOwnPairingStatus resolves the fallback on non-OK', async () => {
  try {
    stubFetch(async () => jsonResponse(false, null));
    assert.deepStrictEqual(await fetchOwnPairingStatus(), { pairingId: null, isOwner: false });
  } finally {
    restoreFetch();
  }
});

await check('L2: fetchOwnPairingStatus returns the server values on OK', async () => {
  try {
    stubFetch(async () => jsonResponse(true, { pairingId: 'p-9', isOwner: true }));
    assert.deepStrictEqual(await fetchOwnPairingStatus(), { pairingId: 'p-9', isOwner: true });
  } finally {
    restoreFetch();
  }
});

// ---------------------------------------------------------------------------
// L3 — buildSeoMeta JSON-LD escaping
// ---------------------------------------------------------------------------

await check('L3: </script> in title/description cannot break out of the JSON-LD block', () => {
  const out = buildSeoMeta({
    title: 'x</script><script>alert(1)</script>',
    description: 'd</script><script>alert(2)</script>',
  });
  assert.ok(!out.jsonLd.includes('</script>'), 'jsonLd must not contain a literal </script>');
  assert.ok(out.jsonLd.includes('\\u003c/script>'), 'jsonLd must carry the escaped form');
  // The head snippet has exactly one literal </script>: the block's own closer.
  const closers = out.headSnippet.match(/<\/script>/g) ?? [];
  assert.strictEqual(closers.length, 1, `headSnippet must close the JSON-LD block once, got ${String(closers.length)}`);
  // The structured data itself is unchanged once parsed.
  const parsed = JSON.parse(out.jsonLd) as { name: string; description: string };
  assert.strictEqual(parsed.name, 'x</script><script>alert(1)</script>');
  assert.strictEqual(parsed.description, 'd</script><script>alert(2)</script>');
});

await check('L3: plain titles produce no escapes', () => {
  const out = buildSeoMeta({ title: 'My Shop', description: 'Best razors in town' });
  assert.ok(!out.jsonLd.includes('\\u003c'), 'no escape needed without <');
  assert.ok(out.headSnippet.includes('<script type="application/ld+json">'), 'JSON-LD block present');
});

// ---------------------------------------------------------------------------
// M1 + L4 — source-level (need a DOM / React to run)
// ---------------------------------------------------------------------------

await check('M1: bulk-add rollback setItem is guarded by try/catch', () => {
  // r2p2-s26 M2/M4: the rollback goes through writeListGuarded, whose
  // setItem is try/caught — a quota throw can never escape it.
  // R2-P3-S26-M4: rollback restores the FRESH base re-read before
  // the POST, not the stale pre-verify snapshot.
  assertPresent(SECRETS, 'writeListGuarded(poolStorageKey(), freshBase);', 'bulk rollback uses the guarded write');
  const helperIdx = SECRETS.indexOf('const writeListGuarded');
  assert.ok(helperIdx > 0, 'writeListGuarded helper not found');
  const helper = SECRETS.slice(helperIdx, helperIdx + 400);
  assert.ok(helper.includes('try {'), 'guarded write must open a try');
  assert.ok(helper.includes('localStorage.setItem(storageKey, JSON.stringify(list));'), 'guarded write performs the setItem');
  assert.ok(helper.includes('catch'), 'guarded write try must have a catch');
});

await check('L4: open-focus uses the marked element only when enabled and laid out', () => {
  assertPresent(HOOK, "marked && !marked.hasAttribute('disabled')", 'disabled guard on autofocus element');
  assertPresent(HOOK, 'marked.getClientRects().length > 0', 'laid-out guard on autofocus element');
  assertPresent(HOOK, 'collectFocusable(dialog)[0]', 'fallback to first focusable control');
});

// ---------------------------------------------------------------------------
if (failures.length > 0) {
  console.error(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`FAIL ${f}`);
  process.exit(1);
}
console.log(`${String(checks)}/${String(checks)} checks passed`);
