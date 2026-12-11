// R2 PASS 3 slice S25 (components-a) regression checks — 2 Medium + 3 Low.
// Static source assertions (suite convention for frontend slices):
// every fix's guard must be present and the pre-fix pattern absent.
// Run: npx tsx server/agent/__tests__/test-r2p3-s25-components-a.ts
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const src = (name: string): string => readFileSync(path.join(ROOT, 'src', 'components', name), 'utf8');

let checks = 0;
const failures: string[] = [];
function has(file: string, needle: string, what: string): void {
  checks += 1;
  if (!src(file).includes(needle)) failures.push(`${what}: ${file} missing ${JSON.stringify(needle)}`);
}
function hasNot(file: string, needle: string, what: string): void {
  checks += 1;
  if (src(file).includes(needle)) failures.push(`${what}: ${file} still contains ${JSON.stringify(needle)}`);
}
function count(file: string, needle: string, min: number, what: string): void {
  checks += 1;
  const n = src(file).split(needle).length - 1;
  if (n < min) failures.push(`${what}: ${file} has ${String(n)}x ${JSON.stringify(needle)}, need >= ${String(min)}`);
}

// M1 Dashboard mutations: 2xx wake-up HTML is not success — all four
// mutations require a JSON record before clearing/reloading as success.
count('Dashboard.tsx', 'if (!res.ok || !isRecord(d))', 4, 'M1 record gate x4');
has('Dashboard.tsx', 'the key was not removed', 'M1 removeKey waking');
has('Dashboard.tsx', 'your job was not queued', 'M1 createJob waking');
has('Dashboard.tsx', 'the job was not cancelled', 'M1 cancelJob waking');
has('Dashboard.tsx', 'the project was not cloned', 'M1 clone waking');
hasNot('Dashboard.tsx', 'await res.json().catch(() => ({}))', 'M1 clone bare json');

// M2 DeployButton: job/status/error/branch/lastLiveUrl keyed per session,
// a still-running job for A stays reachable when returning to A.
has('DeployButton.tsx', 'jobsBySessionRef', 'M2 per-session jobs');
has('DeployButton.tsx', 'const own = jobsBySessionRef.current.get(sessionKey) ?? null;', 'M2 restore own job');
has('DeployButton.tsx', 'setJob(own);', 'M2 restore own job set');
has('DeployButton.tsx', "setBranch('main')", 'M2 branch reset');
has('DeployButton.tsx', 'setLastLiveUrl(storageGet(liveUrlKey) || null)', 'M2 live url reseed');
has('DeployButton.tsx', 'forKey !== sessionKeyRef.current', 'M2 completion guard');

// L1 LiveBrowserPanel GETs: same JSON guard as postLive — polls keep
// prior state, copy/reader/download-click show the waking message.
has('LiveBrowserPanel.tsx', 'async function getLiveJson(', 'L1 helper');
count('LiveBrowserPanel.tsx', 'await getLiveJson(', 7, 'L1 all 7 GET sites');
hasNot('LiveBrowserPanel.tsx', 'await res.json().catch(() => ({}))', 'L1 bare json gone');
count('LiveBrowserPanel.tsx', 'if (json === null) return;', 4, 'L1 polls keep state');
has('LiveBrowserPanel.tsx', 'showNotice(LIVE_WAKING_MESSAGE)', 'L1 copy/download waking');
has('LiveBrowserPanel.tsx', 'setReaderError(LIVE_WAKING_MESSAGE)', 'L1 reader waking');

// L2 CoderView auto-select must not switch files under a dirty editor.
has('GoogleAIStudioCoderView.tsx', 'isEditingArtifact && editedArtifactContent !== (artifactContent ?? \'\')', 'L2 dirty guard');

// L3 CoderView restore: JSON success confirmation + session-guarded catch.
has('GoogleAIStudioCoderView.tsx', 'const raw: unknown = await parseJsonSafe(res);', 'L3 files parse');
hasNot('GoogleAIStudioCoderView.tsx', 'const raw: unknown = await res.json();', 'L3 bare json gone');
has('GoogleAIStudioCoderView.tsx', 'restoreData.success === true', 'L3 restore confirmed');
hasNot('GoogleAIStudioCoderView.tsx', 'restored = restoreRes.ok;', 'L3 ok-only gone');
has('GoogleAIStudioCoderView.tsx', 'if (sessionId !== currentSessionIdRef.current) return;\n      if (initialProjectFiles?.exists', 'L3 catch session guard');

assert.strictEqual(failures.length, 0, failures.join('\n'));
console.log(`test-r2p3-s25-components-a: ${String(checks)} checks passed`);
