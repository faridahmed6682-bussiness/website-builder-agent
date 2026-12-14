// R2 PASS 2 slice S25 (components-a) regression checks — 9 Medium + 21 Low.
// Static source assertions (suite convention for frontend slices):
// every fix's guard must be present and the pre-fix pattern absent.
// Run: npx tsx server/agent/__tests__/test-r2p2-s25-components-a.ts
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

// M1 FirebaseModal rules-loaded gate + cancelled guards
has('FirebaseModal.tsx', 'rulesLoadedForSessionId', 'M1');
has('FirebaseModal.tsx', 'rulesLoadedForSessionId !== resolvedSessionId', 'M1 deploy gate');
hasNot('FirebaseModal.tsx', '.then((res): Promise<unknown> => res.json())', 'M1 bare json');
// M2 AgentPanel wake-up persona
has('AgentPanel.tsx', "typeof raw.assistantName !== 'string'", 'M2');
hasNot('AgentPanel.tsx', 'res.json().catch(() => ({}))', 'M2 bare json');
// M3 connect/disconnect JSON confirmation
has('GitHubConnectButton.tsx', 'res.ok && !isRecord(data)', 'M3 github');
has('FirebaseConnectButton.tsx', 'if (!isRecord(data))', 'M3 firebase disconnect');
// M4 cookie store wake-up
has('GoogleCookieImport.tsx', 'if (res.ok && !isRecord(json)) throw new Error(SERVER_WAKING_MESSAGE)', 'M4');
// S08-L6 turned the one-liner into a block (mirror-failure message
// inside the same branch); pin the exact block so clearInputs stays
// reachable ONLY on a non-empty import — zero-count keeps the inputs.
has('GoogleCookieImport.tsx', 'if (s.count > 0) {\n        // R2-P2-S08-L6: clear the chosen file/paste only after a\n        // non-empty import lands — a zero-cookie import keeps the\n        // inputs so the user can retry without re-picking the file.\n        clearInputs();', 'M4 keep input');
// M5 postLive wake-up
has('LiveBrowserPanel.tsx', "ct.includes('application/json')", 'M5');
// M6 MCP server-only allow-list
has('McpConfigSection.tsx', 'const current = server.allowedRepos ?? []', 'M6');
hasNot('McpConfigSection.tsx', "const current = (githubReposDraft", 'M6 draft check');
// M7 artifacts export identity
has('ArtifactsExplorer.tsx', 'currentExportContent', 'M7');
hasNot('ArtifactsExplorer.tsx', 'artifactContent ?? currentSessionHtml', 'M7 fallback');
// M8 per-session deploy repo
has('DeployButton.tsx', "const sessionKey = sessionId || 'default';", 'M8 session key');
has('DeployButton.tsx', 'nexus-deploy-repo:${sessionKey}', 'M8');
hasNot('DeployButton.tsx', "localStorage.getItem('nexus-deploy-repo')", 'M8 global repo');
// M9 AddFirebase session guard
has('FirebaseConnectButton.tsx', 'sessionIdRef.current !== forSession', 'M9');
// L1 Dashboard bulk keep failed + addKey guard
has('Dashboard.tsx', 'addingKeyRef', 'L1');
has('Dashboard.tsx', "results[i]?.status === 'failed'", 'L1 keep failed');
// L2 Dashboard dialog/tabs/job button
has('Dashboard.tsx', 'role="dialog"', 'L2');
has('Dashboard.tsx', 'role="tablist"', 'L2 tabs');
hasNot('Dashboard.tsx', 'role="button"\n                        tabIndex={0}', 'L2 nested job row');
// L3 accordion aria + truncate
has('ActionHistoryAccordion.tsx', 'aria-expanded={isOpen}', 'L3');
has('ActionHistoryAccordion.tsx', 'className="truncate"', 'L3 360px');
// L4 ask modal pressed/radio + sticky footer structure
has('AskQuestionModal.tsx', "'aria-pressed': isActive", 'L4');
has('AskQuestionModal.tsx', "role: 'radio'", 'L4 radio');
// L5 AgentPanel modal + chat-memory error
has('AgentPanel.tsx', 'chatMemoryLoadError', 'L5');
has('AgentPanel.tsx', 'role="dialog"', 'L5 dialog');
// L6 DeployButton narrowed parse + clipboard guard
has('DeployButton.tsx', 'asDeployStatus', 'L6');
has('DeployButton.tsx', 'navigator.clipboard?.writeText', 'L6 clipboard');
// L7 DesignTools white bg + signed size
has('DesignTools.tsx', "ctx.fillStyle = '#ffffff'", 'L7');
has('DesignTools.tsx', 'larger than the original', 'L7 signed');
// L8 favicon fit + palette key
has('DesignTools.tsx', 'measureText(letters)', 'L8');
has('DesignTools.tsx', 'key={`${c}-${String(i)}`}', 'L8 key');
// L9 refresh ok-check + clear drafts on close
has('GitHubConnectButton.tsx', 'closeDialog', 'L9');
has('FirebaseConnectButton.tsx', 'void refresh()', 'L9 refresh on open');
// L10 sync modal cancel + token clear + avatar fallback
has('GitHubSyncModal.tsx', 'let cancelled = false', 'L10');
has('GitHubSyncModal.tsx', 'avatarBroken', 'L10 avatar');
// L11 cookie confirm/busy/source
has('GoogleCookieImport.tsx', 'window.confirm', 'L11 confirm');
has('GoogleCookieImport.tsx', 'aria-expanded={open}', 'L11 aria');
// L12 logs confirm/success filter/banner
has('LogsModal.tsx', "'success'] as const", 'L12 filter');
has('LogsModal.tsx', 'busyRef', 'L12 serialize');
// L13 MCP error states + sign-out clear + switch
has('McpConfigSection.tsx', 'role="switch"', 'L13 switch');
has('McpConfigSection.tsx', 'setCredentialDrafts({})', 'L13 sign-out');
// L14 artifacts generation + glob escape + per-dir error
has('ArtifactsExplorer.tsx', 'fetchGenRef', 'L14 gen');
has('ArtifactsExplorer.tsx', 'dirErrors', 'L14 dir error');
// L15 tabs keyboard + line cap
has('ArtifactsExplorer.tsx', 'ArrowRight', 'L15 tabs');
has('ArtifactsExplorer.tsx', 'Showing first {showAllLines', 'L15 cap');
// L16 live panel tab reset + url dirty
has('LiveBrowserPanel.tsx', 'urlDirtyRef', 'L16 url');
has('LiveBrowserPanel.tsx', 'setReaderOpen(false)', 'L16 reset');
// L17 history strip + clear + PDF type
has('LiveBrowserPanel.tsx', 'Clear history', 'L17 clear');
has('LiveBrowserPanel.tsx', "ct.includes('application/pdf')", 'L17 pdf');
// L18 coder versions/prefs
has('GoogleAIStudioCoderView.tsx', 'modelPrefChainRef', 'L18 serialize');
has('GoogleAIStudioCoderView.tsx', 'rollbackTask', 'L18 rollback');
// L19 dirty edits + cache not loaded
has('GoogleAIStudioCoderView.tsx', 'foundMemContent === null', 'L19 empty file');
has('GoogleAIStudioCoderView.tsx', 'otherwise display-only until the disk read confirms', 'L19 cache');
// L20 checkpoint busy/confirm/delete catch
has('GoogleAIStudioCoderView.tsx', 'checkpointBusyRef', 'L20 busy');
// L21 code collapsible, share abort, voice single, boundary, sign-in
hasNot('GoogleAIStudioCoderView.tsx', 'strippedCodeDump', 'L21 no strip');
has('GoogleAIStudioCoderView.tsx', "err.name === 'AbortError'", 'L21 share');
has('GoogleAIStudioCoderView.tsx', 'recognitionRef', 'L21 voice');
has('ErrorBoundary.tsx', 'আবার চেষ্টা করুন', 'L21 boundary retry');
has('GoogleSignInButton.tsx', 'avatarBroken', 'L21 avatar');

assert.strictEqual(failures.length, 0, failures.join('\n'));
console.log(`test-r2p2-s25-components-a: ${String(checks)} checks passed`);
