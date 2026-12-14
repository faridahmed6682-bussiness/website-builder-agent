// AUDIT PASS1 FIX F7 — regression pins for A12/A26/A13/A27.
// Run: npx tsx src/lib/__tests__/test-audit-pass1-f7.ts
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectMessageForSend, trimMessagesToWindow } from '../gemini.ts';
import { parseFreeTierStatus, setUseFreeLanes } from '../freeTier.ts';
import { projectUsesTailwind, prepareSandpackConfig } from '../../components/SandpackPreview.tsx';
import { projectFilesSignature } from '../../components/GoogleAIStudioCoderView.tsx';
import { detectKeyProvider, ownPoolKeys } from '../../components/Dashboard.tsx';
import { isBinaryFileName } from '../../components/ArtifactsExplorer.tsx';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let passed = 0;
function check(name: string, fn: () => void): void {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

// A12-M8: wire projection drops rich fields, strips data-URL images.
check('projectMessageForSend projects wire shape only', () => {
  const out = projectMessageForSend({
    role: 'model',
    parts: [{ text: 'hi' }],
    imageUrl: 'data:image/png;base64,AAAA',
    // @ts-expect-error rich fields must be dropped
    actionSteps: [{ id: '1', output: 'secret-ish bulk' }],
    modifiedFiles: ['a.ts'],
  });
  assert.deepStrictEqual(Object.keys(out).sort(), ['imageUrl', 'parts', 'role']);
  assert.ok(!String(out.imageUrl).startsWith('data:'));
});

check('trimMessagesToWindow caps model-only lists', () => {
  const msgs = Array.from({ length: 100 }, (_, i) => ({ role: 'model', parts: [{ text: String(i) }] }));
  assert.ok(trimMessagesToWindow(msgs, 4).length <= 8);
});

// A13-L6/M7
check('free tier status parses limit fields', () => {
  assert.deepStrictEqual(
    parseFreeTierStatus({ freeTierAvailable: true, dailyLimit: 5 }),
    { available: true, dailyLimit: 5 },
  );
});
check('setUseFreeLanes reports persistence failure', () => {
  assert.strictEqual(setUseFreeLanes(null, true), false);
});

// A26-M7
check('plain CSS project does not use Tailwind', () => {
  assert.strictEqual(projectUsesTailwind({
    '/src/App.tsx': 'export default function App(){return <div className="card">x</div>}',
    '/src/index.css': '.card{color:red}',
  }), false);
  const cfg = prepareSandpackConfig({
    '/src/App.tsx': 'export default function App(){return <div className="card">x</div>}',
    '/src/index.css': '.card{color:red}',
  });
  assert.deepStrictEqual(cfg.externalResources, []);
});
check('utility classes count as Tailwind', () => {
  assert.strictEqual(projectUsesTailwind({
    '/src/App.tsx': '<div className="flex items-center justify-between p-4 bg-slate-900 text-white rounded-xl" />',
  }), true);
});

// A26-C2 signature
check('projectFilesSignature stable + content-sensitive', () => {
  const base = { exists: true, isReactProject: false, dependencies: {}, files: { '/index.html': '<h1>a</h1>' }, filePaths: ['index.html'] };
  assert.strictEqual(projectFilesSignature(base), projectFilesSignature({ ...base, files: { ...base.files } }));
  assert.notStrictEqual(projectFilesSignature(base), projectFilesSignature({ ...base, files: { '/index.html': '<h1>b</h1>' } }));
});

// A13-M1/M6
check('ownPoolKeys counts dashboard/pool/secrets, excludes env (B13-H1)', () => {
  const keys = [
    { id: '1', name: 'a', provider: 'gemini', source: 'dashboard', status: 'live', uses: 0 },
    { id: '2', name: 'b', provider: 'gemini', source: 'env', status: 'live', uses: 0 },
    { id: '3', name: 'c', provider: 'gemini', source: 'pool', status: 'live', uses: 0 },
    { id: '4', name: 'd', provider: 'gemini', source: 'secrets', status: 'live', uses: 0 },
  ];
  assert.strictEqual(ownPoolKeys(keys).length, 3);
});
check('detectKeyProvider prefixes', () => {
  assert.strictEqual(detectKeyProvider('AIzaX'), 'gemini');
  assert.strictEqual(detectKeyProvider('AQ.x'), 'gemini');
  assert.strictEqual(detectKeyProvider('gsk_x'), 'groq');
  assert.strictEqual(detectKeyProvider('sk-or-v1-x'), 'openrouter');
  assert.strictEqual(detectKeyProvider('nope'), null);
});

// A26-H4
check('isBinaryFileName', () => {
  assert.strictEqual(isBinaryFileName('logo.png'), true);
  assert.strictEqual(isBinaryFileName('font.woff2'), true);
  assert.strictEqual(isBinaryFileName('index.html'), false);
});

// Source pins: sandbox Criticals + auth intent + stream gap.
check('no preview iframe grants allow-same-origin', () => {
  for (const rel of ['src/App.tsx', 'src/components/GoogleAIStudioCoderView.tsx']) {
    assert.ok(!read(rel).includes('sandbox="allow-scripts allow-same-origin'), rel);
  }
  assert.ok(read('server.ts').includes('PROJECT_HTML_CSP_SANDBOX'));
  assert.ok(read('server/agent/websiteDeployer.ts').includes('__nexusStorageShim'));
});
check('auth intent gates token + exchange rollback', () => {
  const auth = read('src/lib/useGoogleAuth.ts');
  assert.ok(auth.includes('if (hasSignedOutIntent()) return undefined;'));
  assert.ok(auth.includes('popupSucceeded'));
  assert.ok(auth.includes('onIdTokenChanged'));
});
check('stream_gap + done.fullText handled', () => {
  const gem = read('src/lib/gemini.ts');
  assert.ok(gem.includes("case 'stream_gap'"));
  assert.ok(gem.includes('event.fullText'));
  assert.ok(gem.includes('onCancelled'));
});
check('loadProjectFiles loop guards present', () => {
  const coder = read('src/components/GoogleAIStudioCoderView.tsx');
  assert.ok(coder.includes('projectFilesSigRef'));
  assert.ok(coder.includes('applyProjectFiles'));
  assert.ok(!coder.includes('}, [currentSessionId, initialProjectFiles, loadProjectFiles]);'));
});

console.log(`\n${String(passed)} checks passed`);
