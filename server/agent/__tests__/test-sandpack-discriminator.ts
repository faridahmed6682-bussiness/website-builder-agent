// Gap A (Swapnopur review change #1): the real-npm-project discriminator.
//
// A Sandpack-style session (.tsx files, ONLY react/react-dom imports, no
// package.json) must STILL compile successfully — compile_applet returns
// the in-process checker result, NOT the no-package.json fail-fast —
// ensureScaffold must be a no-op for it, and runProjectScript must keep
// the honest no-op (success:true/noScript). A real-npm session (same
// .tsx files PLUS an import of e.g. lucide-react, no package.json) MUST
// fail compile with the canonical message and MUST get the template
// scaffold from ensureScaffold. Plus unit tests for the discriminator
// itself.
//
// Run: npx tsx server/agent/__tests__/test-sandpack-discriminator.ts (exit 0 = pass)
// No live services except one real npm install (is-odd, tiny) for the
// Sandpack install-path check — same as the other BVF test files.
import assert from 'node:assert';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.NODE_ENV = 'test';
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'wba-sandpack-disc-'));
await fsp.mkdir(path.join(tmp, 'projects'), { recursive: true });
process.chdir(tmp);

// A package.json at the test "repo root": npm must never touch it.
const rootPkgPath = path.join(tmp, 'package.json');
await fsp.writeFile(rootPkgPath, JSON.stringify({ name: 'test-root', private: true, version: '0.0.0', dependencies: {} }, null, 2), 'utf-8');
const rootPkgBefore = await fsp.readFile(rootPkgPath, 'utf-8');

const {
  executeServerTool,
  runProjectScript,
  missingReactScaffold,
} = await import('../geminiService.ts');
const { ensureScaffold, ensureScaffoldForInstall } = await import('../ensureScaffold.ts');
const { npmProjectSignal, npmProjectSignalExcludingPackageJson, isRealNpmProject, barePackageRoot, extractImportSpecifiers } = await import('../npmProjectSignal.ts');

const failures: string[] = [];
let total = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  total++;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (e) {
    failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
    console.log(`  FAIL: ${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
function summary(): void {
  if (failures.length) {
    console.error(`\nFAIL (${String(failures.length)}/${String(total)}):\n${failures.join('\n')}`);
    process.exit(1);
  }
  console.log(`\nPASS: ${String(total)} checks`);
}

type ToolResult = Record<string, unknown>;
async function tool(
  name: string,
  args: Record<string, unknown>,
  execCtx: Record<string, unknown>,
): Promise<ToolResult> {
  const out: unknown = await executeServerTool(name, args, () => {}, execCtx);
  if (!out || typeof out !== 'object') throw new Error(`${name} returned non-object`);
  return out as ToolResult;
}

async function makeSession(sessionId: string, files: Record<string, string>): Promise<string> {
  const dir = path.join(tmp, 'projects', sessionId);
  await fsp.mkdir(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, content, 'utf-8');
  }
  return dir;
}
async function exists(abs: string): Promise<boolean> {
  try {
    await fsp.stat(abs);
    return true;
  } catch {
    return false;
  }
}

const CORE = 'Write package.json first (with a dependencies entry for every npm package the code imports), then install with install_applet_package and ';
const MSG_COMPILE = `Cannot compile — this session project has no package.json. ${CORE}compile again.`;
const MSG_LINT = `Cannot lint — this session project has no package.json. ${CORE}lint again.`;
const REACT_PLAN = 'ARCHITECTURE: React + TypeScript e-commerce app with Vite.\nPARTS:\n1. Scaffold & Core Types — files: package.json, vite.config.ts, tsconfig.json, index.html, src/main.tsx, src/index.css, src/types/index.ts';

// Sandpack shape: exactly what the deployer prompt tells the model to
// write for a React build (websiteDeployer.ts:430-440) — package.json,
// index.html, src/index.css, src/main.tsx, src/App.tsx — minus the
// package.json, with ONLY react/react-dom imports.
const SANDPACK_FILES: Record<string, string> = {
  'src/App.tsx': `import React from 'react';\nexport default function App() { return <h1>Shop</h1>; }\n`,
  'src/main.tsx': `import React from 'react';\nimport { createRoot } from 'react-dom/client';\nimport App from './App';\ncreateRoot(document.getElementById('root')!).render(<App />);\n`,
  'src/index.css': 'h1 { color: navy; }\n',
};
// Real-npm shape: the same files PLUS one beyond-react import.
const NPM_FILES: Record<string, string> = {
  ...SANDPACK_FILES,
  'src/App.tsx': `import React from 'react';\nimport { ShoppingCart } from 'lucide-react';\nexport default function App() { return <h1><ShoppingCart />Shop</h1>; }\n`,
};

// ---------------------------------------------------------------- A. discriminator units
console.log('A — isRealNpmProject / npmProjectSignal units:');
await check('react-only .tsx session -> false, reason none', async () => {
  const dir = await makeSession('disc-react-only', SANDPACK_FILES);
  assert.equal(await isRealNpmProject(dir), false);
  assert.deepEqual(await npmProjectSignal(dir), { isRealNpmProject: false, reason: 'none', beyondReactImports: [] });
});
await check('src/main.tsx presence alone does NOT discriminate', async () => {
  // The deployer prompt tells the model to write src/main.tsx for React
  // builds, so a Sandpack session built by the model has it too.
  const dir = await makeSession('disc-main-only', {
    'src/App.tsx': SANDPACK_FILES['src/App.tsx'],
    'src/main.tsx': SANDPACK_FILES['src/main.tsx'],
  });
  assert.equal(await isRealNpmProject(dir), false);
});
await check('lucide-react import -> true, reason beyond-react-import', async () => {
  const dir = await makeSession('disc-lucide', NPM_FILES);
  assert.equal(await isRealNpmProject(dir), true);
  const sig = await npmProjectSignal(dir);
  assert.equal(sig.reason, 'beyond-react-import');
  assert.deepEqual(sig.beyondReactImports, ['lucide-react']);
});
await check('react-router-dom import -> true', async () => {
  const dir = await makeSession('disc-router', {
    'src/App.tsx': `import { BrowserRouter } from 'react-router-dom';\nexport default function App() { return <BrowserRouter><h1>Shop</h1></BrowserRouter>; }\n`,
  });
  const sig = await npmProjectSignal(dir);
  assert.equal(sig.isRealNpmProject, true);
  assert.deepEqual(sig.beyondReactImports, ['react-router-dom']);
});
await check('scoped package import -> true with the full scoped root', async () => {
  const dir = await makeSession('disc-scoped', {
    'src/App.tsx': `import { useQuery } from '@tanstack/react-query';\nexport default function App() { void useQuery; return <h1>Shop</h1>; }\n`,
  });
  const sig = await npmProjectSignal(dir);
  assert.equal(sig.isRealNpmProject, true);
  assert.deepEqual(sig.beyondReactImports, ['@tanstack/react-query']);
});
await check('dynamic import() and require() of a beyond-react package -> true', async () => {
  const dir = await makeSession('disc-dynamic', {
    'src/util.ts': `export async function load() { const axios = await import('axios'); return axios; }\n`,
    'src/legacy.js': `const axios = require('axios');\nmodule.exports = axios;\n`,
  });
  const sig = await npmProjectSignal(dir);
  assert.equal(sig.isRealNpmProject, true);
  assert.deepEqual(sig.beyondReactImports, ['axios']);
});
await check('react-dom/client import is still implicit (react-dom) -> false', async () => {
  const dir = await makeSession('disc-dom-client', {
    'src/main.tsx': `import { createRoot } from 'react-dom/client';\nexport { createRoot };\n`,
  });
  assert.equal(await isRealNpmProject(dir), false);
});
await check('relative imports and node builtins do NOT discriminate', async () => {
  const dir = await makeSession('disc-relative', {
    'src/App.tsx': `import React from 'react';\nimport { helper } from './helper';\nimport fs from 'fs';\nexport default function App() { void helper; void fs; return <h1>Shop</h1>; }\n`,
    'src/helper.ts': `export const helper = 1;\n`,
  });
  assert.equal(await isRealNpmProject(dir), false);
});
await check('vite.config.ts on disk -> true, reason vite-config (even with react-only code)', async () => {
  const dir = await makeSession('disc-vite', {
    ...SANDPACK_FILES,
    'vite.config.ts': `import { defineConfig } from 'vite';\nexport default defineConfig({});\n`,
  });
  const sig = await npmProjectSignal(dir);
  assert.equal(sig.isRealNpmProject, true);
  assert.equal(sig.reason, 'vite-config');
});
await check('vite.config.js on disk -> true, reason vite-config', async () => {
  const dir = await makeSession('disc-vite-js', {
    ...SANDPACK_FILES,
    'vite.config.js': `import { defineConfig } from 'vite';\nexport default defineConfig({});\n`,
  });
  assert.equal((await npmProjectSignal(dir)).reason, 'vite-config');
});
await check('package.json present -> true, reason package-json (even with no imports at all)', async () => {
  const dir = await makeSession('disc-pkg', {
    'package.json': JSON.stringify({ name: 'disc-pkg', private: true, version: '0.0.0', dependencies: {} }),
    'src/util.ts': `export const x = 1;\n`,
  });
  const sig = await npmProjectSignal(dir);
  assert.equal(sig.isRealNpmProject, true);
  assert.equal(sig.reason, 'package-json');
});
await check('bare .ts with no imports -> false', async () => {
  const dir = await makeSession('disc-plain-ts', {
    'src/util.ts': `export function add(a: number, b: number): number { return a + b; }\n`,
  });
  assert.equal(await isRealNpmProject(dir), false);
});
await check('missing session dir -> false, no throw', async () => {
  assert.equal(await isRealNpmProject(path.join(tmp, 'projects', 'does-not-exist')), false);
  assert.deepEqual(await npmProjectSignal(path.join(tmp, 'projects', 'does-not-exist')), { isRealNpmProject: false, reason: 'none', beyondReactImports: [] });
});
await check('barePackageRoot roots specifiers correctly', () => {
  assert.equal(barePackageRoot('react'), 'react');
  assert.equal(barePackageRoot('react-dom/client'), 'react-dom');
  assert.equal(barePackageRoot('@scope/name/deep'), '@scope/name');
  assert.equal(barePackageRoot('@scope'), null);
  assert.equal(barePackageRoot('./local'), null);
  assert.equal(barePackageRoot('../up'), null);
  assert.equal(barePackageRoot('/abs'), null);
  assert.equal(barePackageRoot('node:fs'), null);
  assert.equal(barePackageRoot(''), null);
});
await check('H3: barePackageRoot returns null for path aliases and non-npm schemes', () => {
  assert.equal(barePackageRoot('@/components/Button'), null, '@/ is a path alias, not a bare @ scope');
  assert.equal(barePackageRoot('@/'), null);
  assert.equal(barePackageRoot('~/utils/format'), null, '~/ is a path alias');
  assert.equal(barePackageRoot('virtual:foo'), null);
  assert.equal(barePackageRoot('data:text/plain,hello'), null);
  assert.equal(barePackageRoot('https://example.com/x.js'), null);
  assert.equal(barePackageRoot('http://example.com/x.js'), null);
  assert.equal(barePackageRoot('@tanstack/react-query'), '@tanstack/react-query', 'a real scoped package still roots');
});
await check('H3: session importing only react + @/components/Button is NOT real-npm', async () => {
  const dir = await makeSession('disc-alias-at', {
    'src/App.tsx': `import React from 'react';\nimport { Button } from '@/components/Button';\nexport default function App() { return <Button />; }\n`,
    'src/components/Button.tsx': `export function Button() { return <button>go</button>; }\n`,
  });
  assert.equal(await isRealNpmProject(dir), false);
});
await check('H3: tsconfig paths alias is skipped; same import without the alias IS beyond-react', async () => {
  const withAlias = await makeSession('disc-alias-tsconfig', {
    'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@lib/*': ['./src/lib/*'] } } }),
    'src/App.tsx': `import { fmt } from '@lib/format';\nexport default function App() { void fmt; return <h1>x</h1>; }\n`,
  });
  assert.equal(await isRealNpmProject(withAlias), false);
  const withoutAlias = await makeSession('disc-alias-no-tsconfig', {
    'src/App.tsx': `import { fmt } from '@lib/format';\nexport default function App() { void fmt; return <h1>x</h1>; }\n`,
  });
  const sig = await npmProjectSignal(withoutAlias);
  assert.equal(sig.isRealNpmProject, true);
  assert.deepEqual(sig.beyondReactImports, ['@lib/format']);
});
await check('H3: npmProjectSignalExcludingPackageJson ignores package.json-exists', async () => {
  const dir = await makeSession('disc-excl-pkg', {
    'package.json': JSON.stringify({ name: 'disc-excl-pkg', private: true, version: '0.0.0', dependencies: {} }),
    'src/App.tsx': SANDPACK_FILES['src/App.tsx'],
  });
  assert.equal((await npmProjectSignal(dir)).reason, 'package-json');
  assert.deepEqual(await npmProjectSignalExcludingPackageJson(dir), { isRealNpmProject: false, reason: 'none', beyondReactImports: [] });
  const withVite = await makeSession('disc-excl-vite', {
    'package.json': JSON.stringify({ name: 'disc-excl-vite', private: true, version: '0.0.0', dependencies: {} }),
    'vite.config.ts': `import { defineConfig } from 'vite';\nexport default defineConfig({});\n`,
    'src/App.tsx': SANDPACK_FILES['src/App.tsx'],
  });
  assert.equal((await npmProjectSignalExcludingPackageJson(withVite)).reason, 'vite-config');
});
await check('M2: beyond-react import in the 51st code file IS seen (cap is 200)', async () => {
  const files: Record<string, string> = {};
  for (let n = 1; n <= 50; n++) {
    files[`src/f${String(n).padStart(2, '0')}.ts`] = `export const f${n} = ${n};\n`;
  }
  files['src/z51.ts'] = `import axios from 'axios';\nexport const client = axios;\n`;
  const dir = await makeSession('disc-51st-file', files);
  const sig = await npmProjectSignal(dir);
  assert.equal(sig.isRealNpmProject, true);
  assert.deepEqual(sig.beyondReactImports, ['axios']);
});
await check('M2: beyond-react import in a .mjs file IS seen', async () => {
  const dir = await makeSession('disc-mjs', {
    'src/App.tsx': SANDPACK_FILES['src/App.tsx'],
    'src/util.mjs': `import axios from 'axios';\nexport const client = axios;\n`,
  });
  const sig = await npmProjectSignal(dir);
  assert.equal(sig.isRealNpmProject, true);
  assert.deepEqual(sig.beyondReactImports, ['axios']);
});
await check('M2: beyond-react import in .cjs/.mts/.cts files IS seen', async () => {
  for (const [name, ext] of [['cjs', '.cjs'], ['mts', '.mts'], ['cts', '.cts']] as const) {
    const dir = await makeSession(`disc-${name}`, {
      'src/App.tsx': SANDPACK_FILES['src/App.tsx'],
      [`src/util${ext}`]: `import axios from 'axios';\nexport const client = axios;\n`,
    });
    assert.equal(await isRealNpmProject(dir), true, `${ext} import must discriminate`);
  }
});
await check('L4: extractImportSpecifiers ignores comments and string literals', () => {
  assert.deepEqual(extractImportSpecifiers(`// import axios from 'axios'\nimport React from 'react';\n`), ['react']);
  assert.deepEqual(
    extractImportSpecifiers(`/* import { x } from 'axios'; */\nconst s = "from 'axios'";\nimport { y } from 'lucide-react';\n`),
    ['lucide-react'],
  );
  assert.deepEqual(
    extractImportSpecifiers("const doc = `import axios from 'axios'`;\nimport axios from 'axios';\n"),
    ['axios'],
  );
  assert.deepEqual(extractImportSpecifiers(`const load = async () => import('axios');\n`), ['axios']);
  assert.deepEqual(extractImportSpecifiers(`const axios = require('axios');\n`), ['axios']);
  assert.deepEqual(extractImportSpecifiers(`obj.import('not-a-spec');\nimport 'side-effect-pkg';\n`), ['side-effect-pkg']);
});
await check('L4: a comment containing from \'axios\' does NOT make a react-only session real-npm', async () => {
  const dir = await makeSession('disc-comment-fp', {
    'src/App.tsx': `import React from 'react';\n// TODO: switch to axios later — from 'axios'\nexport default function App() { return <h1>Shop</h1>; }\n`,
  });
  assert.equal(await isRealNpmProject(dir), false);
});
await check('L4: a string literal containing an import does NOT make a react-only session real-npm', async () => {
  const dir = await makeSession('disc-string-fp', {
    'src/App.tsx': `import React from 'react';\nconst example = "import axios from 'axios'";\nexport default function App() { void example; return <h1>Shop</h1>; }\n`,
  });
  assert.equal(await isRealNpmProject(dir), false);
});
await check('R2 L7: extractImportSpecifiers skips regex literals — a quote inside a regex does not blind the scan', () => {
  assert.deepEqual(
    extractImportSpecifiers(`const quoteRe = /['"]/;\nimport axios from 'axios';\n`),
    ['axios'],
  );
  assert.deepEqual(
    extractImportSpecifiers(`const x = /from 'phantom'/;\nimport React from 'react';\n`),
    ['react'],
  );
  assert.deepEqual(
    extractImportSpecifiers(`if (/^a+$/.test(s)) { void s; }\nimport { y } from 'lucide-react';\n`),
    ['lucide-react'],
  );
  assert.deepEqual(
    extractImportSpecifiers(`function f(s: string) { return /x/.test(s); }\nimport axios from 'axios';\n`),
    ['axios'],
  );
  assert.deepEqual(
    extractImportSpecifiers(`const re = /a\\/b/gi;\nimport axios from 'axios';\n`),
    ['axios'],
  );
});
await check('R2 L7: division is still division — a / after a value does not eat the imports below it', () => {
  assert.deepEqual(
    extractImportSpecifiers(`const half = 10 / 2;\nimport axios from 'axios';\n`),
    ['axios'],
  );
  assert.deepEqual(
    extractImportSpecifiers(`const ratio = total / count;\nimport axios from 'axios';\n`),
    ['axios'],
  );
  assert.deepEqual(
    extractImportSpecifiers(`const x = a++ / 2;\nimport axios from 'axios';\n`),
    ['axios'],
  );
});
await check('R2 L6: a beyond-react import reachable through a symlinked dir IS seen', async () => {
  // R2-P3-S13-L2 superseded the old hiding place: an alias into a
  // node_modules SUBdirectory is no longer traversed (segment rule).
  const dir = await makeSession('disc-symlink-dir', {
    'vendor-src/App.tsx': `import axios from 'axios';\nexport const client = axios;\n`,
  });
  await fsp.symlink(path.join(dir, 'vendor-src'), path.join(dir, 'src'));
  const sig = await npmProjectSignal(dir);
  assert.equal(sig.isRealNpmProject, true);
  assert.deepEqual(sig.beyondReactImports, ['axios']);
});
await check('R2 L6: a beyond-react import in a symlinked code file IS seen', async () => {
  const dir = await makeSession('disc-symlink-file', {
    'src/App.tsx': SANDPACK_FILES['src/App.tsx'],
    'node_modules/.vendor/extra.ts': `import axios from 'axios';\nexport const client = axios;\n`,
  });
  await fsp.symlink(path.join(dir, 'node_modules', '.vendor', 'extra.ts'), path.join(dir, 'src', 'extra.ts'));
  const sig = await npmProjectSignal(dir);
  assert.equal(sig.isRealNpmProject, true);
  assert.deepEqual(sig.beyondReactImports, ['axios']);
});
await check('R2 L6: a symlinked file escaping the session dir is NOT scanned', async () => {
  const outside = path.join(tmp, 'outside-l6');
  await fsp.mkdir(outside, { recursive: true });
  await fsp.writeFile(path.join(outside, 'extra.ts'), `import axios from 'axios';\nexport const client = axios;\n`, 'utf-8');
  const dir = await makeSession('disc-symlink-escape', {
    'src/App.tsx': SANDPACK_FILES['src/App.tsx'],
  });
  await fsp.symlink(path.join(outside, 'extra.ts'), path.join(dir, 'src', 'extra.ts'));
  assert.equal(await isRealNpmProject(dir), false);
});
await check('R2 L6: a symlinked directory loop terminates (no hang)', async () => {
  const dir = await makeSession('disc-symlink-loop', {
    'src/App.tsx': SANDPACK_FILES['src/App.tsx'],
  });
  await fsp.symlink(dir, path.join(dir, 'src', 'loop'));
  const settled = await Promise.race([
    npmProjectSignal(dir).then((s) => `done:${String(s.isRealNpmProject)}`),
    new Promise<string>((resolve) => setTimeout(() => resolve('TIMEOUT-HANG'), 10000)),
  ]);
  assert.equal(settled, 'done:false');
});

// ---------------------------------------------------------------- B. Sandpack regression
console.log('B — Sandpack regression (react imports only, no package.json):');
await check('compile_applet on a Sandpack session succeeds via the in-process checker (no fail-fast)', async () => {
  await makeSession('sandpack-compile', SANDPACK_FILES);
  const r = await tool('compile_applet', {}, { sessionId: 'sandpack-compile' });
  assert.equal(r.success, true, `Sandpack compile must succeed, got: ${JSON.stringify(r)}`);
  assert.notEqual(r.message, MSG_COMPILE, 'must not be the no-package.json fail-fast');
  assert.match(String(r.message), /Build succeeded/, `must be a real build verdict, got: ${String(r.message)}`);
});
await check('lint_applet on a Sandpack session succeeds (no fail-fast)', async () => {
  await makeSession('sandpack-lint', SANDPACK_FILES);
  const r = await tool('lint_applet', {}, { sessionId: 'sandpack-lint' });
  assert.equal(r.success, true, `Sandpack lint must succeed, got: ${JSON.stringify(r)}`);
  assert.notEqual(r.message, MSG_LINT, 'must not be the no-package.json fail-fast');
});
await check('runProjectScript on a Sandpack session keeps the honest no-op', async () => {
  const dir = await makeSession('sandpack-build', SANDPACK_FILES);
  assert.equal(await missingReactScaffold(dir), null, 'gate must not fire for a Sandpack session');
  const r = await runProjectScript('build', { sessionId: 'sandpack-build' });
  assert.ok(!('error' in r), JSON.stringify(r));
  if (!('error' in r)) {
    assert.equal(r.success, true, JSON.stringify(r));
    assert.equal(r.noScript, true, 'must keep the noScript honest no-op');
  }
});
await check('ensureScaffold is a no-op for a Sandpack session (disk signal AND React plan text)', async () => {
  const dir = await makeSession('sandpack-scaffold', SANDPACK_FILES);
  const res = await ensureScaffold({ sessionDir: dir, sessionId: 'sandpack-scaffold', planText: REACT_PLAN });
  assert.equal(res.isReact, true, 'it IS a React session — only the scaffold is skipped');
  assert.deepEqual(res.created, [], 'no template file may be injected into a Sandpack session');
  assert.equal(await exists(path.join(dir, 'package.json')), false, 'no package.json may appear');
  assert.equal(await exists(path.join(dir, 'vite.config.ts')), false, 'no vite.config.ts may appear');
  const resNoPlan = await ensureScaffold({ sessionDir: dir, sessionId: 'sandpack-scaffold' });
  assert.equal(resNoPlan.isReact, true);
  assert.deepEqual(resNoPlan.created, []);
});
await check('ensureScaffoldForInstall on a Sandpack session returns minimal (template only for real npm)', async () => {
  const dir = await makeSession('sandpack-install-scaffold', SANDPACK_FILES);
  assert.equal(await ensureScaffoldForInstall(dir, 'sandpack-install-scaffold'), 'minimal');
  assert.equal(await exists(path.join(dir, 'package.json')), true, 'the install still needs its minimal package.json prefix');
  assert.equal(await exists(path.join(dir, 'vite.config.ts')), false, 'minimal path adds no template file');
});
await check('install_applet_package on a Sandpack session succeeds via minimal, lands in the session dir', async () => {
  makeSession('sandpack-install-live', SANDPACK_FILES);
  const res = await tool('install_applet_package', { PackageNames: ['is-odd'] }, { sessionId: 'sandpack-install-live' });
  assert.equal(res.success, true, `install must succeed, got: ${JSON.stringify(res)}`);
  const dir = path.join(tmp, 'projects', 'sandpack-install-live');
  assert.equal(await exists(path.join(dir, 'package.json')), true);
  assert.equal(await exists(path.join(dir, 'vite.config.ts')), false, 'Sandpack install must not inject the template bundle');
  assert.equal(await exists(path.join(dir, 'node_modules', 'is-odd', 'package.json')), true, 'is-odd must exist under the session node_modules');
  assert.equal(await fsp.readFile(rootPkgPath, 'utf-8'), rootPkgBefore, 'repo-root package.json must be unchanged');
  assert.equal(await exists(path.join(tmp, 'node_modules', 'is-odd')), false, 'repo-root node_modules must not gain is-odd');
});

// ---------------------------------------------------------------- C. real-npm session
console.log('C — real-npm session (same files + lucide-react import, no package.json):');
await check('compile_applet on a real-npm session fails with the canonical message, no TS dump', async () => {
  await makeSession('npm-compile', NPM_FILES);
  const r = await tool('compile_applet', {}, { sessionId: 'npm-compile' });
  assert.equal(r.success, false, JSON.stringify(r));
  assert.equal(r.message, MSG_COMPILE, `must be the canonical compile text, got: ${String(r.message)}`);
  assert.equal(String(r.output ?? ''), '', 'gated compile must not emit a TS issue dump');
});
await check('lint_applet on a real-npm session fails with the canonical message', async () => {
  await makeSession('npm-lint', NPM_FILES);
  const r = await tool('lint_applet', {}, { sessionId: 'npm-lint' });
  assert.equal(r.success, false, JSON.stringify(r));
  assert.equal(r.message, MSG_LINT, `must be the canonical lint text, got: ${String(r.message)}`);
});
await check('missingReactScaffold fires for a real-npm session', async () => {
  const dir = await makeSession('npm-gate', NPM_FILES);
  assert.deepEqual(await missingReactScaffold(dir), ['package.json', 'vite.config.ts', 'tsconfig.json']);
});
await check('ensureScaffold creates the full template bundle for a real-npm session', async () => {
  // App.tsx only on disk (no main.tsx/index.css yet) so the whole bundle
  // is created — a session that already owns main.tsx/index.css would
  // list those under skippedExisting instead. The bundle now includes
  // index.html (slice-13 M1 added it + src/App.tsx to TEMPLATE_FILES).
  const dir = await makeSession('npm-scaffold', { 'src/App.tsx': NPM_FILES['src/App.tsx'] });
  const res = await ensureScaffold({ sessionDir: dir, sessionId: 'npm-scaffold', planText: REACT_PLAN });
  assert.equal(res.isReact, true);
  assert.deepEqual([...res.created].sort(), ['index.html', 'package.json', 'src/index.css', 'src/main.tsx', 'src/vite-env.d.ts', 'tsconfig.json', 'vite.config.ts']);
});
await check('ensureScaffoldForInstall on a real-npm session returns template', async () => {
  const dir = await makeSession('npm-install-scaffold', NPM_FILES);
  assert.equal(await ensureScaffoldForInstall(dir, 'npm-install-scaffold'), 'template');
  assert.equal(await exists(path.join(dir, 'vite.config.ts')), true, 'template path creates the full bundle');
});

// ---------------------------------------------------------------- D. H1: verify_live_preview (4th gate site)
console.log('D — H1: verify_live_preview on a Sandpack session (no package.json):');
await check('verify_live_preview on a react-only Sandpack session does NOT report the no-package.json error', async () => {
  await makeSession('sandpack-preview', SANDPACK_FILES);
  const r = await tool('verify_live_preview', {}, { sessionId: 'sandpack-preview' });
  assert.equal(r.isSandpackReact, true, `must stay on the Sandpack path, got: ${JSON.stringify(r)}`);
  assert.equal(r.ok, true, `Sandpack preview must verify clean, got: ${JSON.stringify(r)}`);
  assert.doesNotMatch(JSON.stringify(r.jsSyntaxErrors ?? []), /no package\.json/, 'must not report the no-package.json error');
});
await check('verify_live_preview on a real-npm session (beyond-react import, no package.json) DOES report it', async () => {
  await makeSession('npm-preview', NPM_FILES);
  const r = await tool('verify_live_preview', {}, { sessionId: 'npm-preview' });
  assert.equal(r.ok, false, `real-npm preview must fail, got: ${JSON.stringify(r)}`);
  assert.match(JSON.stringify(r.jsSyntaxErrors ?? []), /no package\.json/, 'must report the missing package.json');
});

summary();
