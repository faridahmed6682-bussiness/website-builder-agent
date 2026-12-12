import assert from 'node:assert';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFilePromise = promisify(execFile);

const { getProjectTemplate, listProjectTemplates, readProjectTemplateFiles } = await import('../templates/index.ts');
const { scanForPlaceholderMarkers } = await import('../geminiService.ts');
const { getSkillByName, matchSkillsForPrompt } = await import('../skillsRegistry.ts');

const failures: string[] = [];
let total = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  total++;
  try {
    await fn();
    console.log(`  PASS ${name}`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL ${name}: ${msg}`);
  }
}

await check('template registry exposes shadcn-admin with all 5 features and Firebase auth', () => {
  const list = listProjectTemplates();
  assert.ok(list.some((t) => t.id === 'shadcn-admin'));
  const tpl = getProjectTemplate('shadcn-admin');
  assert.ok(tpl);
  assert.deepStrictEqual(tpl.features, ['overview', 'analytics', 'tables', 'settings', 'auth']);
  assert.strictEqual(tpl.authProvider, 'firebase');
});

await check('skill registry registers shadcn-admin-dashboard without displacing frontend-design', () => {
  const skill = getSkillByName('shadcn-admin-dashboard');
  assert.ok(skill);
  const genericDash = matchSkillsForPrompt('build a dashboard UI for my shop').map((s) => s.name);
  assert.ok(genericDash.includes('frontend-design'));
  const adminDash = matchSkillsForPrompt('build an analytics dashboard admin panel').map((s) => s.name);
  assert.ok(adminDash.includes('shadcn-admin-dashboard'));
});

await check('template files contain zero Clerk references and zero placeholder/mock markers', async () => {
  const files = await readProjectTemplateFiles('shadcn-admin');
  const required = [
    'package.json',
    'index.html',
    'vite.config.ts',
    'tsconfig.json',
    'src/main.tsx',
    'src/index.css',
    'src/App.tsx',
    'src/lib/firebase.ts',
    'src/features/overview.tsx',
    'src/features/analytics.tsx',
    'src/features/tables.tsx',
    'src/features/settings.tsx',
    'src/features/auth.tsx',
    // R2-P2-S30-L4: first-use files — without firebase.json the CLI
    // refuses `firebase deploy --only firestore`; without .env.example
    // the six VITE_FIREBASE_* vars are named nowhere in the template.
    'firebase.json',
    '.env.example',
    'firestore.rules',
    'firestore.indexes.json',
  ];
  for (const rel of required) {
    assert.ok(typeof files[rel] === 'string' && files[rel].length > 0, `Missing template file: ${rel}`);
  }
  for (const [rel, content] of Object.entries(files)) {
    assert.ok(!/@clerk\/|clerk-react|ClerkProvider/i.test(content), `Clerk reference found in ${rel}`);
    const markers = scanForPlaceholderMarkers(content, { includeRendered: false });
    assert.deepStrictEqual(markers, [], `Placeholder markers found in ${rel}: ${markers.join(', ')}`);
  }
});

await check('firebase.json points at the shipped rules/indexes and .env.example names all six vars (R2-P2-S30-L4)', async () => {
  const files = await readProjectTemplateFiles('shadcn-admin');
  const firebaseJson = JSON.parse(files['firebase.json']) as {
    firestore?: { rules?: string; indexes?: string };
  };
  assert.strictEqual(firebaseJson.firestore?.rules, 'firestore.rules');
  assert.strictEqual(firebaseJson.firestore?.indexes, 'firestore.indexes.json');
  for (const v of [
    'VITE_FIREBASE_API_KEY',
    'VITE_FIREBASE_AUTH_DOMAIN',
    'VITE_FIREBASE_PROJECT_ID',
    'VITE_FIREBASE_STORAGE_BUCKET',
    'VITE_FIREBASE_MESSAGING_SENDER_ID',
    'VITE_FIREBASE_APP_ID',
  ]) {
    assert.ok(files['.env.example'].includes(`${v}=`), `.env.example must name ${v}`);
    assert.ok(files['src/lib/firebase.ts'].includes(v), `firebase.ts must read ${v} (env example must not drift from code)`);
  }
});

await check('toolchain ranges match worker/repo majors (P13 remote-verify gate)', async () => {
  const files = await readProjectTemplateFiles('shadcn-admin');
  const pkg = JSON.parse(files['package.json']) as { devDependencies: Record<string, string> };
  assert.strictEqual(pkg.devDependencies.typescript, 'npm:@typescript/typescript6@^6.0.2');
  assert.strictEqual(pkg.devDependencies.vite, '^8.3.0');
  assert.strictEqual(pkg.devDependencies['@vitejs/plugin-react'], '^6.1.1');
});

await check('shadcn-admin template compiles cleanly with real tsc --noEmit and vite build', async () => {
  const repoRoot = process.cwd();
  const tplDir = path.resolve(repoRoot, 'server/agent/templates/shadcn-admin');
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'shadcn-admin-build-'));
  const nodeModulesLink = path.join(tplDir, 'node_modules');
  let createdSymlink = false;
  try {
    try {
      await fs.lstat(nodeModulesLink);
    } catch {
      await fs.symlink(path.join(repoRoot, 'node_modules'), nodeModulesLink, 'dir');
      createdSymlink = true;
    }

    const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
    await execFilePromise(tscBin, ['-p', path.join(tplDir, 'tsconfig.json'), '--noEmit'], {
      cwd: tplDir,
      timeout: 60000,
    });

    const viteBin = path.join(repoRoot, 'node_modules', '.bin', 'vite');
    await execFilePromise(viteBin, ['build', '--outDir', outDir], {
      cwd: tplDir,
      timeout: 60000,
    });

    const builtHtml = await fs.readFile(path.join(outDir, 'index.html'), 'utf-8');
    assert.ok(builtHtml.includes('<div id="root"></div>'), 'Built index.html must contain root mount');
  } finally {
    if (createdSymlink) {
      await fs.unlink(nodeModulesLink).catch(() => {});
    }
    await fs.rm(outDir, { recursive: true, force: true }).catch(() => {});
  }
});

console.log(`test-shadcn-admin-template: ${String(total - failures.length)}/${String(total)} checks passed`);
if (failures.length > 0) {
  for (const f of failures) console.error(`  FAIL: ${f}`);
  process.exit(1);
}
