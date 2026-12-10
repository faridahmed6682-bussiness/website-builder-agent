/**
 * Parallel coders — 20-agent audit Phase 2 (2026-12-02), cluster
 * PARALLEL-CODERS (C1, H12–H15, M26–M34, L31–L38).
 * Covers: bare-HTML / bare-asset session placement (C1/H12), the scaled
 * per-part token cap + truncated retry asking for one file (H13), PARTS
 * list parsing (H14), Aider create + tolerant paths (H15), retry gating
 * + fence-aligned retry prompt (M26), prose-basename mis-assignment
 * (M27), lossy failureReason (M28), PARTS contract variants (M29),
 * cohesion fallback chunking (M30), architecture extraction (M31),
 * shared plan/coder normaliser (M32), exact index target (M33),
 * target-based dedupe (M34), and the lows (L31–L38).
 *
 * Repo style: standalone `npx tsx server/agent/__tests__/test-parallel-coders-audit20.ts`,
 * node:assert. Run from the repo root.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Env is read at call time by some imported modules — set inert test values
// before the imports (same pattern as test-parallel-coder-failure.ts).
process.env.SERVER_AUTH_TOKEN = 'test-token';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.NODE_ENV = 'test';

const {
  parseCoderOutput, diagnoseCoderOutput, runParallelCoders, sessionFileTarget,
  splitPlanIntoParts, parallelCoderMaxTokensForPart, extractArchitecture,
  extractFileContracts, parallelBuildLeaseHolder,
} = await import('../parallelBuild.js');
const { parseAiderEdits } = await import('../aiderEditFormat.js');
const { executeServerTool } = await import('../geminiService.js');

let checks = 0;
function check(name: string, fn: () => void): void {
  fn();
  checks++;
  console.log(`ok - ${name}`);
}

const fakeKey = (id: string, provider: 'gemini' | 'groq' | 'openrouter'): { id: string; provider: 'gemini' | 'groq' | 'openrouter'; name: string; key: string; source: 'env'; cooldownUntil: number; uses: number } => (
  { id, provider, name: id, key: `fake-${id}`, source: 'env', cooldownUntil: 0, uses: 0 }
);

// --- C1: bare-HTML planner paths land in the session dir -------------------
check('C1: splitPlanIntoParts keeps bare products.html bare (no projects/ prefix)', () => {
  const parts = splitPlanIntoParts(
    'ARCHITECTURE: shop.\nPARTS:\n1. Pages — files: index.html, products.html\n2. Cart — files: cart.html, checkout.html\n',
    4, 'sess-c1',
  );
  assert.ok(parts);
  assert.deepStrictEqual(parts[0].files, ['index.html', 'products.html']);
  assert.ok(!parts.flatMap((p) => p.files).some((f) => f === 'projects/products.html'));
});

check('C1: sessionFileTarget re-roots bare projects/<file> into the session', () => {
  assert.strictEqual(sessionFileTarget('projects/products.html', 'sess-c1'), 'projects/sess-c1/products.html');
  assert.strictEqual(sessionFileTarget('products.html', 'sess-c1'), 'projects/sess-c1/products.html');
  // R1 L5 (merged contract, R2 N1): a foreign 3+-segment
  // projects/<other>/… path is left AS-IS — never clamped into the
  // current session. Enforcement is the executor's ownership guard,
  // which refuses a non-owner write to it (guard check at the end of
  // this file); silently re-rooting would redirect the write onto this
  // session's same-named file instead of refusing it. (The R1 fix
  // branch's clamp did the redirect — removed in the merge.)
  assert.strictEqual(sessionFileTarget('projects/other/index.html', 'sess-c1'), 'projects/other/index.html');
  assert.strictEqual(sessionFileTarget('projects/sess-c1/index.html', 'sess-c1'), 'projects/sess-c1/index.html');
  // R2-P1-S02-L2: multi-level `..` escapes — basename('../..') IS '..',
  // so the old code returned `projects/<s>/..` verbatim (resolving
  // outside the session dir). All depths clamp to a literal file inside
  // the session; a single-level `../x` still keeps its basename.
  assert.strictEqual(sessionFileTarget('../..', 'sess-c1'), 'projects/sess-c1/file');
  assert.strictEqual(sessionFileTarget('../../..', 'sess-c1'), 'projects/sess-c1/file');
  assert.strictEqual(sessionFileTarget('a/../..', 'sess-c1'), 'projects/sess-c1/file');
  assert.strictEqual(sessionFileTarget('../x', 'sess-c1'), 'projects/sess-c1/x');
});

// --- H12: bare non-HTML shared files are kept ------------------------------
check('H12: bare shop.js / shop.css / blog.js / posts.json survive the plan', () => {
  const parts = splitPlanIntoParts(
    'PARTS:\n1. Pages — files: index.html, products.html, shop.js, shop.css\n2. Blog — files: blog.html, blog.js, posts.json\n',
    4, 'sess-h12',
  );
  assert.ok(parts);
  const all = parts.flatMap((p) => p.files);
  for (const f of ['shop.js', 'shop.css', 'blog.js', 'posts.json']) assert.ok(all.includes(f), `missing ${f} in ${String(all)}`);
});

check('H12: fallback regex finds bare shared assets (no projects/ prefix)', () => {
  const parts = splitPlanIntoParts(
    'FILE OPERATIONS: create index.html and products.html sharing shop.js and shop.css, plus cart.html\n',
    4, 'sess-h12b',
  );
  assert.ok(parts);
  const all = parts.flatMap((p) => p.files);
  for (const f of ['index.html', 'products.html', 'shop.js', 'shop.css', 'cart.html']) assert.ok(all.includes(f), `missing ${f} in ${String(all)}`);
});

// --- H14: PARTS list parsing -------------------------------------------------
check('H14: trailing period, "and", parenthetical, semicolons, dupes', () => {
  const parts = splitPlanIntoParts(
    'PARTS:\n1. Pages — files: index.html, products.html.\n2. Cart — files: cart.html and checkout.html; cart.html (cart page)\n',
    4, 'sess-h14',
  );
  assert.ok(parts);
  assert.deepStrictEqual(parts[0].files, ['index.html', 'products.html']);
  assert.deepStrictEqual(parts[1].files, ['cart.html', 'checkout.html']);
});

check('H14: token with whitespace after normalisation is rejected', () => {
  const parts = splitPlanIntoParts(
    'PARTS:\n1. Pages — files: index.html, my page.html\n2. Cart — files: cart.html, checkout.html\n',
    4, 'sess-h14b',
  );
  assert.ok(parts);
  assert.deepStrictEqual(parts[0].files, ['index.html']);
});

// --- M29: PARTS contract variants -------------------------------------------
check('M29: colon separator, bullet markers, files on the next line', () => {
  const parts = splitPlanIntoParts(
    'PARTS:\n1. Pages: files: index.html, products.html\n- Cart: files: cart.html\n2. Blog\nfiles: blog.html, posts.json\n',
    4, 'sess-m29',
  );
  assert.ok(parts);
  assert.strictEqual(parts.length, 3);
  assert.deepStrictEqual(parts[1].files, ['cart.html']);
  assert.deepStrictEqual(parts[2].files, ['blog.html', 'posts.json']);
});

// --- M32: shared normaliser --------------------------------------------------
check('M32: backslashes + case on the plan side resolve like the coder side', () => {
  const parts = splitPlanIntoParts(
    'PARTS:\n1. Pages — files: Projects\\Index.HTML, SRC/App.tsx\n2. Cart — files: cart.html, checkout.html\n',
    4, 'sess-m32',
  );
  assert.ok(parts);
  assert.deepStrictEqual(parts[0].files, ['projects/Index.HTML', 'src/App.tsx']);
});

// --- M34: dedupe on the session target ---------------------------------------
check('M34: two spellings of one file dedupe to one (session target)', () => {
  const parts = splitPlanIntoParts(
    'PARTS:\n1. CSS — files: src/index.css\n2. More CSS — files: projects/sess-m34/src/index.css\n3. Pages — files: products.html\n4. Again — files: projects/products.html\n',
    4, 'sess-m34',
  );
  assert.ok(parts);
  const all = parts.flatMap((p) => p.files);
  assert.strictEqual(all.filter((f) => f.toLowerCase().includes('index.css')).length, 1);
  assert.strictEqual(all.filter((f) => f.toLowerCase().includes('products.html')).length, 1);
});

// --- L37: package.json is protected -------------------------------------------
check('L37: package.json / package-lock.json are dropped from the plan', () => {
  const parts = splitPlanIntoParts(
    'PARTS:\n1. Pages — files: index.html, projects/package.json\n2. Cart — files: cart.html, package-lock.json\n',
    4, 'sess-l37',
  );
  assert.ok(parts);
  const all = parts.flatMap((p) => p.files);
  assert.ok(!all.some((f) => f.includes('package.json')));
  assert.ok(!all.some((f) => f.includes('package-lock.json')));
});

// --- BVF §1 step 1: bare scaffold names are session-targeted -----------------
// (The planner prompt spells them bare; with a session they map to
// projects/<session>/…, without one the L37 drop above still applies.)
check('BVF-1: bare package.json / vite.config.ts / tsconfig.json reach a coder part in session-target form', () => {
  const parts = splitPlanIntoParts(
    'PARTS:\n1. Scaffold — files: package.json, vite.config.ts, tsconfig.json, index.html, src/main.tsx, src/index.css\n2. App — files: src/App.tsx\n',
    4, 'sess-bvf1',
  );
  assert.ok(parts);
  assert.strictEqual(parts.length, 2, `no union part expected, got ${JSON.stringify(parts.map((p) => p.title))}`);
  assert.strictEqual(parts[0].files.length, 6, `scaffold part must keep all 6 files, got ${JSON.stringify(parts[0].files)}`);
  for (const name of ['package.json', 'vite.config.ts', 'tsconfig.json']) {
    assert.ok(parts[0].files.includes(`projects/sess-bvf1/${name}`), `missing ${name} in ${JSON.stringify(parts[0].files)}`);
  }
  // Without a session the bare scaffold names are still dropped (L37 stays).
  const noSession = splitPlanIntoParts(
    'PARTS:\n1. Scaffold — files: package.json, vite.config.ts, tsconfig.json, index.html, src/main.tsx, src/index.css\n2. App — files: src/App.tsx\n',
    4,
  );
  assert.ok(noSession);
  assert.deepStrictEqual(noSession[0].files, ['index.html', 'src/main.tsx', 'src/index.css']);
});

// --- BVF §1 step 2: phantom miner --------------------------------------------
check('BVF-2: mining vite.config.ts yields vite.config.ts, never a phantom config.ts', () => {
  const parts = splitPlanIntoParts(
    'ARCHITECTURE: React shop using vite.config.ts.\nFILE OPERATIONS: write vite.config.ts and the app.\nPARTS:\n1. Pages — files: index.html\n2. App — files: src/App.tsx\n',
    4, 'sess-bvf2',
  );
  assert.ok(parts);
  const all = parts.flatMap((p) => p.files);
  assert.ok(all.some((f) => f.endsWith('vite.config.ts')), `vite.config.ts must be mined, got ${JSON.stringify(all)}`);
  assert.ok(!all.some((f) => /(^|\/)config\.ts$/.test(f)), `phantom config.ts must never appear, got ${JSON.stringify(all)}`);
});

// --- H13: token cap scaling ----------------------------------------------------
check('H13: per-part cap scales with file count, capped at 32000', () => {
  assert.strictEqual(parallelCoderMaxTokensForPart(1), 8000);
  assert.strictEqual(parallelCoderMaxTokensForPart(2), 8000);
  assert.strictEqual(parallelCoderMaxTokensForPart(3), 16000);
  assert.strictEqual(parallelCoderMaxTokensForPart(4), 16000);
  assert.strictEqual(parallelCoderMaxTokensForPart(8), 32000);
  assert.strictEqual(parallelCoderMaxTokensForPart(20), 32000);
});

check('H13: over-cap parts are dealt evenly WITHOUT dropping a part (6 files, cap 4)', () => {
  const parts = splitPlanIntoParts(
    'PARTS:\n1. P1 — files: p1.html\n2. P2 — files: p2.html\n3. P3 — files: p3.html\n4. P4 — files: p4.html\n5. P5 — files: p5.html\n6. P6 — files: p6.html\n',
    4, 'sess-h13',
  );
  assert.ok(parts);
  assert.strictEqual(parts.length, 4, `cap must still yield 4 parts, got ${String(parts.length)}`);
  assert.deepStrictEqual(parts.map((p) => p.files.length), [2, 2, 1, 1]);
  assert.strictEqual(parts.flatMap((p) => p.files).length, 6, 'every file must stay covered');
});

// --- M31: architecture extraction ----------------------------------------------
check('M31: extractArchitecture returns the design section, not the intro', () => {
  const plan = [
    'ARCHITECTURE: Design tokens: indigo #4f46e5, warm paper background, mobile-first 360px. Pages: index (hero + grid), products (cards), cart (drawer). Shared shop.js holds the cart state; every page links shop.js and shop.css.',
    'FILE OPERATIONS: index.html — hero + product grid, links shop.js. products.html — product cards.',
    'PARTS:',
    '1. Pages — files: index.html, products.html',
    '2. Cart — files: cart.html',
  ].join('\n');
  const arch = extractArchitecture(plan);
  assert.ok(arch.includes('Design tokens'), `architecture must be the design section, got: ${arch.slice(0, 120)}`);
  assert.ok(!arch.startsWith('ARCHITECTURE:'), 'architecture must not keep its own header');
  assert.ok(!arch.includes('FILE OPERATIONS'), 'architecture must stop before FILE OPERATIONS');
  const contracts = extractFileContracts(plan);
  assert.ok((contracts.get('index.html') ?? '').includes('hero'), `contract for index.html, got: ${String(contracts.get('index.html'))}`);
});

check('M31: extractArchitecture falls back to the plan prefix without a section', () => {
  assert.strictEqual(extractArchitecture('short plan, no sections'), 'short plan, no sections');
});

// --- M27: prose-basename mis-assignment -----------------------------------------
check('M27: "index of all pages" does NOT assign a fence to index.css', () => {
  const out = parseCoderOutput(
    'Here is the index of all pages:\n\n```css\nbody { margin: 0; }\n```',
    ['src/index.css', 'src/app.css'],
  );
  assert.strictEqual(out.size, 0);
});

check('M27: generic basename WITH attribution still assigns', () => {
  const out = parseCoderOutput(
    'Here is the index component:\n\n```css\nbody { margin: 0; }\n```',
    ['src/index.css', 'src/app.css'],
  );
  assert.strictEqual(out.size, 1);
  assert.strictEqual(out.get('src/index.css'), 'body { margin: 0; }');
});

// --- L32: attribution two lines above the fence ----------------------------------
check('L32: File: line two lines above a fence is found', () => {
  const out = parseCoderOutput(
    'File: src/index.css\n\nSome notes about the theme.\n\n```css\nbody { margin: 0; }\n```',
    ['src/index.css', 'src/App.tsx'],
  );
  assert.strictEqual(out.size, 1);
  assert.strictEqual(out.get('src/index.css'), 'body { margin: 0; }');
});

// --- L33: exported-name shapes ------------------------------------------------------
check('L33: plain function + single-param arrow resolve the file', () => {
  const outFn = parseCoderOutput(
    'Here is the code:\n\n```tsx\nfunction Sidebar() { return <aside />; }\n```',
    ['src/components/Sidebar.tsx'],
  );
  assert.strictEqual(outFn.size, 1);
  assert.strictEqual(outFn.has('src/components/Sidebar.tsx'), true);
  const outArrow = parseCoderOutput(
    'Here is the code:\n\n```tsx\nconst Card = e => <div />;\n```',
    ['src/components/Card.tsx'],
  );
  assert.strictEqual(outArrow.size, 1);
  assert.strictEqual(outArrow.has('src/components/Card.tsx'), true);
});

// --- L34: unclosed final fence --------------------------------------------------------
check('L34: unclosed final fence is kept as a truncated candidate', () => {
  const out = parseCoderOutput(
    '```src/components/A.tsx\nexport const A = 1;\n```\n\n```src/components/B.tsx\nexport const B = 2;\n',
    ['src/components/A.tsx', 'src/components/B.tsx'],
  );
  assert.strictEqual(out.size, 2);
  assert.strictEqual(out.get('src/components/B.tsx'), 'export const B = 2;');
  // An unclosed fence that cannot be assigned to any file is truncated.
  assert.strictEqual(diagnoseCoderOutput('```tsx\nconst x = 1;\n', ['src/components/A.tsx', 'src/components/B.tsx']).kind, 'truncated');
  // …while one that parses as the single missing file is parsed.
  assert.strictEqual(diagnoseCoderOutput('```tsx\nconst x = 1;\n', ['src/components/A.tsx']).kind, 'parsed');
});

// --- L35: double fence layers -----------------------------------------------------------
check('L35: double-wrapped strict content loses both fence layers', () => {
  const out = parseCoderOutput(
    '--- FILE: src/components/Navbar.tsx ---\n```tsx\n```tsx\nexport default function Navbar() { return <nav />; }\n```\n```\n--- END FILE ---',
    ['src/components/Navbar.tsx'],
  );
  assert.strictEqual(out.size, 1);
  assert.ok(!String(out.get('src/components/Navbar.tsx')).includes('```'));
});

// --- L38: later longer block wins ---------------------------------------------------------
check('L38: a later longer duplicate block replaces the stub', () => {
  const out = parseCoderOutput(
    '--- FILE: src/components/Navbar.tsx ---\nshort\n--- END FILE ---\n--- FILE: src/components/Navbar.tsx ---\nexport default function Navbar() { return <nav>Full version with much more content here</nav>; }\n--- END FILE ---',
    ['src/components/Navbar.tsx'],
  );
  assert.strictEqual(out.size, 1);
  assert.ok(String(out.get('src/components/Navbar.tsx')).includes('Full version'));
});

// --- H15: Aider path tolerance ---------------------------------------------------------------
check('H15: parseAiderEdits resolves ./, wrong-case and backslash paths', () => {
  const aider = (p: string): string => [
    '```diff',
    p,
    '<<<<<<< SEARCH',
    '',
    '=======',
    '<h1>New</h1>',
    '>>>>>>> REPLACE',
    '```',
  ].join('\n');
  for (const spelling of ['./src/components/X.tsx', 'Src/Components/X.tsx', 'src\\components\\X.tsx']) {
    const edits = parseAiderEdits(aider(spelling), ['src/components/X.tsx']);
    assert.strictEqual(edits.length, 1, `no edit parsed for ${spelling}`);
    assert.strictEqual(edits[0].file, 'src/components/X.tsx');
  }
});

check('H15: Aider edit for a file outside the part is still dropped', () => {
  const edits = parseAiderEdits([
    '```diff',
    'src/components/Other.tsx',
    '<<<<<<< SEARCH',
    '',
    '=======',
    'x',
    '>>>>>>> REPLACE',
    '```',
  ].join('\n'), ['src/components/X.tsx']);
  assert.strictEqual(edits.length, 0);
});

// --- M30: fallback cohesion ----------------------------------------------------------------------
check('M30: fallback groups same-dir files and shared assets ride with index.html', () => {
  const parts = splitPlanIntoParts(
    'FILE OPERATIONS: create index.html and products.html sharing shop.js and shop.css, plus src/components/Card.tsx, src/components/List.tsx, logo.svg and notes.md\n',
    2, 'sess-m30',
  );
  assert.ok(parts);
  assert.strictEqual(parts.length, 2);
  const home = parts.find((p) => p.files.includes('index.html'));
  assert.ok(home, 'a part must hold index.html');
  assert.ok(home.files.includes('shop.js') && home.files.includes('shop.css'), `shared assets must ride with index.html, got: ${String(home.files)}`);
  const comp = parts.find((p) => p.files.includes('src/components/Card.tsx'));
  assert.ok(comp?.files.includes('src/components/List.tsx'), 'same-directory components stay together');
  assert.ok(parts.flatMap((p) => p.files).includes('logo.svg'), 'bare .svg must be found');
  assert.ok(parts.flatMap((p) => p.files).includes('notes.md'), 'bare .md must be found');
});

// --- runParallelCoders scenarios (fresh temp cwd each) -------------------------------------------
const strictFor = (files: string[], bodies: Record<string, string>): string => files.map((f) => {
  const body = bodies[f] ?? `// ${f}`;
  return `--- FILE: ${f} ---\n${body}\n--- END FILE ---`;
}).join('\n');

interface CallRec { chain: string[]; pinKeyId?: string; user: string; maxTokens: number; }
async function runScenario(name: string, script: (partIndex: number, callNo: number, call: CallRec) => string, opts: {
  pairingId?: string; sessionId?: string; parts?: Array<{ title: string; files: string[] }>;
  setup?: () => void; withUsageOnRetry?: boolean;
} = {}): Promise<{ calls: CallRec[]; result: Awaited<ReturnType<typeof runParallelCoders>>; sessionId: string }> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parallel-coders-a20-'));
  process.chdir(tmpDir);
  opts.setup?.();
  const parts = opts.parts ?? [
    { title: 'Pages', files: ['index.html', 'products.html'] },
    { title: 'Cart', files: ['cart.html', 'checkout.html'] },
  ];
  const sessionId = opts.sessionId ?? `a20-${name.replace(/[^a-z0-9]+/gi, '-').slice(0, 24)}`;
  const calls: CallRec[] = [];
  const callCounts = [0, 0, 0, 0];
  const coderFn = (o: { system: string; user: string; chain: string[]; pinKeyId?: string; maxTokens: number; timeoutMs: number }): Promise<{ text: string; model: string; usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number } }> => {
    // Exact part: the prompt's `YOUR PART (N of M)` line (substring
    // matching mis-detects — 'src/index.html' contains 'index.html').
    const partMatch = /YOUR PART \((\d+) of/.exec(o.user);
    const partIndex = partMatch ? Number.parseInt(partMatch[1], 10) - 1 : 0;
    const callNo = ++callCounts[partIndex];
    calls.push({ chain: [...o.chain], pinKeyId: o.pinKeyId, user: o.user, maxTokens: o.maxTokens });
    const text = script(partIndex, callNo, calls[calls.length - 1]);
    const usage = opts.withUsageOnRetry && callNo === 2
      ? { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 }
      : undefined;
    return Promise.resolve({ text, model: 'test-model', ...(usage ? { usage } : {}) });
  };
  const result = await runParallelCoders({
    task: 'Build a small shop',
    architecture: 'Test shop, mobile-first',
    parts,
    keys: [fakeKey('test-key-1', 'gemini'), fakeKey('test-key-2', 'groq'), fakeKey('test-key-3', 'openrouter'), fakeKey('test-key-4', 'gemini')],
    spareKeys: [fakeKey('spare-key-1', 'groq'), fakeKey('spare-key-2', 'openrouter')],
    sessionId,
    execCtx: { sessionId, ...(opts.pairingId ? { pairingId: opts.pairingId } : {}) },
    coderFn,
  });
  checks++;
  console.log(`ok - ${name}`);
  return { calls, result, sessionId };
}

// C1 (run): bare products.html lands under projects/<session>/, never global.
{
  const sessionId = 'a20-c1-run';
  const { result } = await runScenario('run C1: bare HTML lands under projects/<session>/', (partIndex) => {
    const files = [['index.html', 'products.html'], ['cart.html', 'checkout.html']][partIndex];
    return strictFor(files, {
      'index.html': '<h1>Home</h1>', 'products.html': '<h1>Products</h1>',
      'cart.html': '<h1>Cart</h1>', 'checkout.html': '<h1>Checkout</h1>',
    });
  }, { sessionId });
  assert.strictEqual(result.writtenFiles.length, 4);
  assert.strictEqual(fs.readFileSync(`projects/${sessionId}/products.html`, 'utf-8'), '<h1>Products</h1>');
  assert.ok(!fs.existsSync('projects/products.html'), 'no file may land in the global projects/ dir');
  assert.ok(!fs.existsSync('projects/index.html'), 'no file may land in the global projects/ dir');
}

// H13 (run): first-attempt cap scales with part size.
{
  const { calls, result } = await runScenario('run H13: first-attempt cap scales with part size', (partIndex) => {
    const files = [['a.html', 'b.html', 'c.html', 'd.html'], ['e.html', 'f.html']][partIndex];
    return strictFor(files, {});
  }, {
    parts: [
      { title: 'Four', files: ['a.html', 'b.html', 'c.html', 'd.html'] },
      { title: 'Two', files: ['e.html', 'f.html'] },
    ],
  });
  assert.strictEqual(result.writtenFiles.length, 6);
  assert.strictEqual(calls[0].maxTokens, 16000, `4-file part must get 16000 tokens, got ${String(calls[0].maxTokens)}`);
  assert.strictEqual(calls[1].maxTokens, 8000, `2-file part must get 8000 tokens, got ${String(calls[1].maxTokens)}`);
}

// H13 + M26 (run): truncated first attempt retries ONE file only, fences allowed.
{
  const { calls, result, sessionId } = await runScenario('run H13/M26: truncated retry asks for one file only', (partIndex, callNo) => {
    if (partIndex === 1) {
      return strictFor(['cart.html', 'checkout.html'], { 'cart.html': '<h1>Cart</h1>', 'checkout.html': '<h1>Checkout</h1>' });
    }
    if (callNo === 1) return '--- FILE: index.html ---\n<h1>Home, truncated mid-file';
    return strictFor(['index.html'], { 'index.html': '<h1>Home</h1>' });
  });
  assert.strictEqual(calls.length, 3, `only the truncated part retries, got ${String(calls.length)} calls`);
  const retry = calls[2];
  assert.ok(retry.user.includes('previous attempt produced no usable files'));
  assert.ok(retry.user.includes('index.html'), 'retry must ask for the missing file');
  assert.ok(!retry.user.includes('products.html'), 'retry must NOT re-ask for the whole part');
  assert.ok(!retry.user.includes('no markdown fences'), 'retry prompt must not ban fences (system prompt allows them)');
  assert.ok(retry.user.includes('markdown code fence'), 'retry prompt must name the fence fallback');
  assert.strictEqual(retry.maxTokens, 8000, 'one-file retry gets the single-file cap');
  assert.strictEqual(result.parts[0].status, 'done');
  assert.strictEqual(result.parts[0].retried, true);
  assert.deepStrictEqual([...result.failedFiles].sort(), ['products.html']);
  assert.ok(fs.readFileSync(`projects/${sessionId}/index.html`, 'utf-8').includes('<h1>Home</h1>'));
}

// M26 (run): write-denied part is NOT retried.
// R1 L5 note: the old version of this check built its denial from a
// foreign session path (projects/other-a20/…) so the executor's ownership
// guard refused it. Under the merged leave-as-is contract that path is
// no longer re-rooted at the mapping layer — it stays foreign and the
// guard still refuses a non-owner write (see the L5 guard check at the
// end of this file) — but the runScenario harness runs with no pairing,
// so the guard would not deny there. The denial is therefore rebuilt
// from a refusal that survives the mapping regardless of pairing: the
// part's files already exist in the session, and a whole-file write
// without Overwrite is refused (H43) — a deterministic write denial, so
// the part fails and is never retried.
{
  const { calls, result } = await runScenario('run M26: write-denied parts are not retried', (partIndex) => strictFor([['index.html', 'products.html'], ['cart.html', 'checkout.html']][partIndex], {}), {
    sessionId: 'a20-m26-denied',
    setup: () => {
      for (const f of ['index.html', 'products.html', 'cart.html', 'checkout.html']) {
        fs.mkdirSync('projects/a20-m26-denied', { recursive: true });
        fs.writeFileSync(`projects/a20-m26-denied/${f}`, '<h1>pre-existing</h1>\n', 'utf-8');
      }
    },
  });
  assert.strictEqual(calls.length, 2, `denied writes must not be re-run, got ${String(calls.length)} calls`);
  assert.strictEqual(result.parts[0].status, 'failed');
  assert.ok(/already exists/i.test(result.parts[0].failureReason ?? ''), `failure must name the write refusal, got: ${String(result.parts[0].failureReason)}`);
  assert.strictEqual(result.parts[1].status, 'failed');
}

// M28 (run): first-attempt reason preserved, estimated OR, per-file reasons.
{
  const { result } = await runScenario('run M28: first reason kept, estimated is OR, rawPreview from retry', () => 'hello world, no files here, just prose', { withUsageOnRetry: true });
  for (const p of result.parts) {
    assert.strictEqual(p.status, 'failed');
    assert.ok((p.failureReason ?? '').includes('first attempt:'), `first reason must be preserved, got: ${String(p.failureReason)}`);
    assert.ok((p.failureReason ?? '').includes('retry:'), `retry reason must follow, got: ${String(p.failureReason)}`);
    assert.strictEqual(p.estimated, true, 'estimated must be true when EITHER attempt was estimated');
    assert.strictEqual(p.rawPreview, 'hello world, no files here, just prose');
  }
}

// H15 (run): Aider "create this file" works on a NEW file.
{
  const sessionId = 'a20-h15-create';
  const { result } = await runScenario('run H15: Aider empty-SEARCH creates a new file', () => [
    '```diff',
    'products.html',
    '<<<<<<< SEARCH',
    '',
    '=======',
    '<h1>Products</h1>',
    '>>>>>>> REPLACE',
    '```',
    '```diff',
    'cart.html',
    '<<<<<<< SEARCH',
    '',
    '=======',
    '<h1>Cart</h1>',
    '>>>>>>> REPLACE',
    '```',
  ].join('\n'), { sessionId });
  assert.strictEqual(result.writtenFiles.length, 2);
  assert.strictEqual(fs.readFileSync(`projects/${sessionId}/products.html`, 'utf-8'), '<h1>Products</h1>');
}

// H15 + M28 (run): Aider SEARCH miss on an EXISTING file is an apply error, not a read error.
{
  const sessionId = 'a20-h15-apply';
  const { result } = await runScenario('run H15/M28: Aider SEARCH miss is an apply error, not a read error', () => [
    '```diff',
    'index.html',
    '<<<<<<< SEARCH',
    '<h1>does not exist anywhere</h1>',
    '=======',
    '<h1>New</h1>',
    '>>>>>>> REPLACE',
    '```',
  ].join('\n'), {
    sessionId,
    parts: [
      { title: 'Pages', files: ['index.html'] },
      { title: 'Cart', files: ['cart.html'] },
    ],
    setup: () => {
      fs.mkdirSync(`projects/${sessionId}`, { recursive: true });
      fs.writeFileSync(`projects/${sessionId}/index.html`, '<h1>Old</h1>');
      fs.writeFileSync(`projects/${sessionId}/cart.html`, '<h1>Cart</h1>');
    },
  });
  // Both parts fail: index.html (SEARCH miss) and cart.html (no content at all).
  assert.ok(result.failedFiles.includes('index.html'));
  const reason = result.parts[0].perFileReasons?.['index.html'] ?? result.parts[0].failureReason ?? '';
  assert.ok(/Aider edit failed/i.test(reason), `apply failure must say so, got: ${reason}`);
  assert.ok(!/cannot read/i.test(reason), `apply failure must not be misreported as a read failure, got: ${reason}`);
}

// H15 + M28 (run): Aider non-empty SEARCH on a MISSING file is a read error.
{
  const sessionId = 'a20-h15-read';
  const { result } = await runScenario('run H15/M28: Aider SEARCH on a missing file is a read error', () => [
    '```diff',
    'index.html',
    '<<<<<<< SEARCH',
    '<h1>old</h1>',
    '=======',
    '<h1>New</h1>',
    '>>>>>>> REPLACE',
    '```',
  ].join('\n'), {
    sessionId,
    parts: [
      { title: 'Pages', files: ['index.html'] },
      { title: 'Cart', files: ['cart.html'] },
    ],
  });
  const reason = result.parts[0].perFileReasons?.['index.html'] ?? result.parts[0].failureReason ?? '';
  assert.ok(/cannot read/i.test(reason), `read failure must say so, got: ${reason}`);
}

// M33 (run): src/index.html must not become the session preview index.
{
  const sessionId = 'a20-m33';
  const { result } = await runScenario('run M33: src/index.html does not hijack the session preview', (partIndex) => {
    if (partIndex === 0) return strictFor(['index.html'], { 'index.html': '<!DOCTYPE html><html><body><h1>SESSION INDEX PAGE</h1></body></html>' });
    return strictFor(['src/index.html'], { 'src/index.html': '<!DOCTYPE html><html><body><h1>SRC INDEX PAGE</h1></body></html>' });
  }, {
    sessionId,
    parts: [
      { title: 'Pages', files: ['index.html'] },
      { title: 'Docs', files: ['src/index.html'] },
    ],
  });
  assert.strictEqual(result.writtenFiles.length, 2);
  assert.ok((result.deployedHtml ?? '').includes('SESSION INDEX PAGE'), `preview must deploy the session index, got: ${String(result.deployedHtml)}`);
  assert.ok(!(result.deployedHtml ?? '').includes('SRC INDEX PAGE'), `preview must not deploy src/index.html, got: ${String(result.deployedHtml)}`);
}

// L36 (run): failed index part must not redeploy the stale previous index.
{
  const sessionId = 'a20-l36';
  const { result } = await runScenario('run L36: failed index part leaves the preview unset, not stale', () => 'hello world, no files here', {
    sessionId,
    setup: () => {
      fs.mkdirSync(`projects/${sessionId}`, { recursive: true });
      fs.writeFileSync(`projects/${sessionId}/index.html`, '<h1>STALE PREVIOUS</h1>');
    },
  });
  assert.strictEqual(result.writtenFiles.length, 0);
  assert.strictEqual(result.deployedHtml, undefined, `stale index must not be redeployed, got: ${String(result.deployedHtml)}`);
}

// C1 (run): main-agent write_to_file re-roots bare + bare-projects paths.
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parallel-coders-a20-write-'));
  process.chdir(tmpDir);
  const sessionId = 'a20-c1-write';
  const resRaw = await executeServerTool(
    'write_to_file',
    { TargetFile: 'products.html', CodeContent: '<h1>Products</h1>' },
    () => undefined,
    { sessionId },
  );
  const res = resRaw as Record<string, unknown>;
  assert.strictEqual(res['cleanPath'], `projects/${sessionId}/products.html`, `bare write must re-root, got: ${String(res['cleanPath'])}`);
  assert.strictEqual(fs.readFileSync(`projects/${sessionId}/products.html`, 'utf-8'), '<h1>Products</h1>');
  assert.ok(!fs.existsSync('projects/products.html'), 'no file may land in the global projects/ dir');
  const res2Raw = await executeServerTool(
    'write_to_file',
    { TargetFile: 'projects/shop.js', CodeContent: 'console.log(1);' },
    () => undefined,
    { sessionId },
  );
  const res2 = res2Raw as Record<string, unknown>;
  assert.strictEqual(res2['cleanPath'], `projects/${sessionId}/shop.js`, `bare projects/<file> must re-root, got: ${String(res2['cleanPath'])}`);
  checks++;
  console.log('ok - run C1: main-agent write_to_file re-roots bare paths');
}

// C1 guard: a protected basename must NEVER be re-routed under
// projects/<session>/ — that would defeat the isProtected refusal
// (write_to_file('package.json') must stay refused).
// R2 N2: the refusal is on the BASENAME anywhere in the path, so the
// 2-segment `projects/<protected>` form is refused exactly like the
// bare form — and the message names the REQUESTED target, never the
// re-rooted path (a bare `package.json` is not a "system root file
// projects/<session>/package.json"). The 3-segment
// `projects/<session>/<protected>` form is refused only for the
// always-protected basenames (`server.ts`, `package-lock.json`):
// session-scoped config files (`package.json`, `tsconfig.json`,
// `vite.config.ts`) are writable inside an explicit session dir by
// design (planFile.isProtectedWorkspaceFile / BVF §1 — the parallel
// coders write the scaffold there through write_to_file, so refusing
// it would leave fresh React builds without one).
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parallel-coders-a20-protected-'));
  process.chdir(tmpDir);
  const sessionId = 'a20-c1-protected';
  for (const target of ['package.json', 'tsconfig.json', 'package-lock.json']) {
    const resRaw = await executeServerTool(
      'write_to_file',
      { TargetFile: target, CodeContent: '{}' },
      () => undefined,
      { sessionId },
    );
    const res = resRaw as Record<string, unknown>;
    const errText = typeof res['error'] === 'string' ? res['error'] : '';
    assert.ok(errText.includes('Protected'), `${target} must be refused as protected, got: ${JSON.stringify(res)}`);
    assert.ok(!fs.existsSync(`projects/${sessionId}/${target}`), `${target} must not land in the session dir`);
    // The message names the requested target — never the re-rooted path.
    assert.ok(!errText.includes(`projects/${sessionId}/${target}`), `refusal must not name the re-rooted path, got: ${errText}`);
    assert.ok(errText.includes(target), `refusal must name the requested target ${target}, got: ${errText}`);
  }
  for (const target of ['projects/package.json', 'projects/server.ts', 'projects/vite.config.ts', `projects/${sessionId}/server.ts`]) {
    const resRaw = await executeServerTool(
      'write_to_file',
      { TargetFile: target, CodeContent: '{}' },
      () => undefined,
      { sessionId },
    );
    const res = resRaw as Record<string, unknown>;
    const errText = typeof res['error'] === 'string' ? res['error'] : '';
    assert.ok(errText.includes('Protected'), `${target} must be refused as protected, got: ${JSON.stringify(res)}`);
    assert.ok(errText.includes(target), `refusal must name the requested target ${target}, got: ${errText}`);
  }
  // Session-scoped package.json IS writable in the explicit session dir
  // (see the R2 N2 note above) — strict: it must succeed and land there.
  {
    const okRaw = await executeServerTool(
      'write_to_file',
      { TargetFile: `projects/${sessionId}/package.json`, CodeContent: '{}' },
      () => undefined,
      { sessionId },
    );
    const ok = okRaw as Record<string, unknown>;
    assert.strictEqual(ok['success'], true, `session package.json must write, got: ${JSON.stringify(ok)}`);
    assert.strictEqual(fs.readFileSync(`projects/${sessionId}/package.json`, 'utf-8'), '{}');
  }
  // The other two session-scoped config files are writable the same way
  // (same SESSION_WRITABLE_CONFIG_FILES exemption) — strict, same proof.
  for (const cfg of ['tsconfig.json', 'vite.config.ts']) {
    const cfgRaw = await executeServerTool(
      'write_to_file',
      { TargetFile: `projects/${sessionId}/${cfg}`, CodeContent: '{}' },
      () => undefined,
      { sessionId },
    );
    const cfgRes = cfgRaw as Record<string, unknown>;
    assert.strictEqual(cfgRes['success'], true, `session ${cfg} must write, got: ${JSON.stringify(cfgRes)}`);
    assert.strictEqual(fs.readFileSync(`projects/${sessionId}/${cfg}`, 'utf-8'), '{}');
  }
  // replace_file_content refuses the 2-segment form too (same rule).
  const repRaw = await executeServerTool(
    'replace_file_content',
    { TargetFile: 'projects/package.json', TargetContent: 'x', ReplacementContent: 'y' },
    () => undefined,
    { sessionId },
  );
  const rep = repRaw as Record<string, unknown>;
  assert.ok(typeof rep['error'] === 'string' && rep['error'].includes('Protected'), `replace projects/package.json must be refused, got: ${JSON.stringify(rep)}`);
  // A non-protected 2-segment form still writes (no over-refusal).
  const okRaw = await executeServerTool(
    'write_to_file',
    { TargetFile: 'projects/shop.js', CodeContent: 'console.log(1);' },
    () => undefined,
    { sessionId },
  );
  assert.strictEqual((okRaw as Record<string, unknown>)['success'], true, `projects/shop.js must still write, got: ${JSON.stringify(okRaw)}`);
  checks++;
  console.log('ok - run C1: protected basenames are never re-routed under projects/<session>/');
}

// R1 L5 guard half (R2 N1): the leave-as-is mapping relies on the
// executor's ownership guard — a non-owner pairing's write_to_file to a
// foreign session's path must be refused, never land in either session,
// while the owning pairing's write to the same path still lands.
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parallel-coders-a20-foreign-'));
  process.chdir(tmpDir);
  const { claimSession, setSessionOwnersFileForTests } = await import('../sessionOwnership.js');
  setSessionOwnersFileForTests(path.join(tmpDir, 'data', 'session-owners.json'));
  const PAIRING_A = 'aa'.repeat(16);
  const PAIRING_B = 'bb'.repeat(16);
  // Claim FIRST (like production, where the chat route claims on first
  // use before any file exists) — a claim after the files exist is a
  // no-op by design and the session would stay legacy-owned.
  claimSession('other', PAIRING_A);
  const resRaw = await executeServerTool(
    'write_to_file',
    { TargetFile: 'projects/other/index.html', CodeContent: '<h1>Foreign</h1>' },
    () => undefined,
    { sessionId: 'sess-c1', pairingId: PAIRING_B },
  );
  const res = resRaw as Record<string, unknown>;
  assert.ok(typeof res['error'] === 'string' && res['error'].includes('belongs to another browser'), `foreign-session write must be refused by the ownership guard, got: ${JSON.stringify(res)}`);
  assert.ok(!fs.existsSync('projects/other/index.html'), 'refused write must not land in the foreign session');
  assert.ok(!fs.existsSync('projects/sess-c1/index.html'), 'refused write must not be re-rooted into the caller session either');
  const okRaw = await executeServerTool(
    'write_to_file',
    { TargetFile: 'projects/other/index.html', CodeContent: '<h1>Own</h1>' },
    () => undefined,
    { sessionId: 'other', pairingId: PAIRING_A },
  );
  const okRes = okRaw as Record<string, unknown>;
  assert.strictEqual(okRes['success'], true, `owner write must succeed, got: ${JSON.stringify(okRes)}`);
  assert.strictEqual(fs.readFileSync('projects/other/index.html', 'utf-8'), '<h1>Own</h1>');
  checks++;
  console.log('ok - run C1/L5: foreign-session write is refused by the ownership guard, owner write lands');
}

// --- R2-P1-S02-M1: a run that never starts must not hold its keys -------
// The caller leases the coder keys under the run's holder BEFORE calling
// runParallelCoders; the n < 2 and cancelled-before-launch early returns
// happen before the lease loop, so without an explicit release here the
// keys would leak to the 10-min TTL (KEY_LEASE_TTL_MS).
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parallel-coders-a20-m1-'));
  process.chdir(tmpDir);
  const { leaseKey, getKeyLease } = await import('../keyState.js');
  const sessionId = 'a20-r2-s02-m1';
  const holder = parallelBuildLeaseHolder(sessionId);
  const k1 = fakeKey('m1-key-1', 'gemini');
  const k2 = fakeKey('m1-key-2', 'groq');

  // (a) n < 2: one part / one key — the run never starts, the key must
  // be released, not held to TTL.
  assert.strictEqual(await leaseKey(k1.provider, k1.key, holder), true);
  const one = await runParallelCoders({
    task: 'Build a small shop', architecture: 'Test shop',
    parts: [{ title: 'Pages', files: ['index.html'] }],
    keys: [k1], sessionId, execCtx: { sessionId },
    coderFn: () => Promise.resolve({ text: '', model: 'test-model' }),
  });
  assert.strictEqual(one.ran, false);
  assert.strictEqual(await getKeyLease(k1.provider, k1.key), null, 'n<2 early return must release the handed key');
  checks++;
  console.log('ok - run R2-P1-S02-M1: n<2 early return releases the handed key');

  // (b) cancelled before launch: both handed keys must be released and
  // the result must report cancelled (the serial path still sees the
  // keys free for the next turn).
  assert.strictEqual(await leaseKey(k1.provider, k1.key, holder), true);
  assert.strictEqual(await leaseKey(k2.provider, k2.key, holder), true);
  const cancelled = await runParallelCoders({
    task: 'Build a small shop', architecture: 'Test shop',
    parts: [
      { title: 'Pages', files: ['index.html'] },
      { title: 'Cart', files: ['cart.html'] },
    ],
    keys: [k1, k2], sessionId, execCtx: { sessionId },
    isCancelled: () => true,
    coderFn: () => Promise.resolve({ text: '', model: 'test-model' }),
  });
  assert.strictEqual(cancelled.ran, false);
  assert.strictEqual(cancelled.cancelled, true);
  assert.strictEqual(await getKeyLease(k1.provider, k1.key), null, 'cancelled-before-launch must release key 1');
  assert.strictEqual(await getKeyLease(k2.provider, k2.key), null, 'cancelled-before-launch must release key 2');
  checks++;
  console.log('ok - run R2-P1-S02-M1: cancelled-before-launch releases all handed keys');
}

console.log(`\n${String(checks)} checks passed — test-parallel-coders-audit20`);
