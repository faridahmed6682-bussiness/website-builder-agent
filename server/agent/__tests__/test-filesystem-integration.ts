import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

console.log('Running automated filesystem & tool-call integration test...');

// Hermetic (audit slice 29, H1): the old test wrote into the real repo
// tree (projects/test_build_verify/, never cleaned up) and its "router"
// check only stat'ed that geminiService.ts exists — existence is not
// routing. This run works in a throwaway temp dir and executes the REAL
// `view_file` tool through executeServerTool, asserting the routed tool
// returns the file's contents.
const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-fs-integration-'));
const ORIG_CWD = process.cwd();
process.chdir(TMP_DIR);

const { executeServerTool } = await import('../geminiService.ts');

try {
  // 1. Test directory writing and file creation
  const testDir = path.join(TMP_DIR, 'projects', 'test_build_verify');
  await fs.mkdir(testDir, { recursive: true });

  const testFilePath = path.join(testDir, 'App.tsx');
  const testContent = `import React from 'react';\nexport default function App() { return <div>Test App</div>; }`;
  await fs.writeFile(testFilePath, testContent, 'utf-8');

  const readBack = await fs.readFile(testFilePath, 'utf-8');
  assert.strictEqual(readBack, testContent, 'File system write and read must match exactly');
  console.log('SUCCESS: File system write/read test passed.');

  // 2. Test tool execution routing — the REAL view_file tool, routed
  // through executeServerTool into the session's project dir, must
  // return the file this test just wrote (not merely "the router file
  // exists"). The negative control proves the router actually ran: a
  // missing file must come back as a routed error, not a silent pass.
  const routed: unknown = await executeServerTool(
    'view_file',
    { AbsolutePath: 'projects/test_build_verify/App.tsx' },
    () => {},
    { sessionId: 'test_build_verify' },
  );
  assert.ok(typeof routed === 'string', `view_file must return the file contents, got: ${JSON.stringify(routed)}`);
  assert.ok(
    routed.includes('export default function App()'),
    'routed view_file must return the App.tsx contents written in step 1',
  );
  assert.ok(routed.includes('/projects/test_build_verify/App.tsx'), 'routed view_file must name the resolved path');
  console.log('SUCCESS: Tool execution router check passed (real view_file round-trip).');

  const missing = await executeServerTool(
    'view_file',
    { AbsolutePath: 'projects/test_build_verify/NoSuchFile.tsx' },
    () => {},
    { sessionId: 'test_build_verify' },
  );
  assert.ok(
    missing !== null && typeof missing === 'object' && typeof (missing as { error?: unknown }).error === 'string',
    `view_file on a missing file must return a routed error, got: ${JSON.stringify(missing)}`,
  );
  console.log('SUCCESS: Tool execution router negative control passed (missing file errors).');

  console.log('ALL INTEGRATION TESTS PASSED SUCCESSFULLY.');
} finally {
  process.chdir(ORIG_CWD);
  await fs.rm(TMP_DIR, { recursive: true, force: true });
}
