// "Connect repo" preview (Part A) — client-side mirror of the
// server's repo-work derivation (server/agent/repoWork.ts
// deriveRepoWorkBranch + the PR title in apiOrchestrator.ts
// buildRepoWorkStepDeps). The server re-derives both and is the
// authority; this is only the BEFORE-you-click preview, so the button
// shows the repo, the branch, and what will be pushed. Parity is
// pinned by server/agent/__tests__/test-repo-work-flow.ts — keep the
// two in sync when either changes.

/** Max total branch length — mirrors MAX_REPO_WORK_BRANCH_LEN. */
export const REPO_WORK_BRANCH_MAX_LEN = 70;

// Synchronous SHA-256 (hex) — mirrors Node's
// crypto.createHash('sha256').update(str, 'utf8').digest('hex').
// The client bundle cannot use node:crypto, and crypto.subtle is async,
// so the preview carries this small self-contained implementation
// (same algorithm as the sha256Hex helper in businessTemplate.ts).
// Verified against node:crypto on empty, ASCII, and non-ASCII inputs.
const SHA256_K: readonly number[] = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];
const SHA256_H0: readonly number[] = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];

function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 1 + 8) / 64) * 64;
  const data = new Uint8Array(paddedLen);
  data.set(bytes);
  data[bytes.length] = 0x80;
  const dv = new DataView(data.buffer);
  dv.setUint32(paddedLen - 8, 0, false);
  dv.setUint32(paddedLen - 4, bitLen >>> 0, false);
  const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));
  let h = [...SHA256_H0];
  const w = new Array<number>(64);
  for (let block = 0; block < paddedLen; block += 64) {
    for (let t = 0; t < 16; t++) w[t] = dv.getUint32(block + t * 4, false);
    for (let t = 16; t < 64; t++) {
      const s0 = rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3);
      const s1 = rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10);
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let t = 0; t < 64; t++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + s1 + ch + SHA256_K[t] + w[t]) | 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) | 0;
      hh = g; g = f; f = e; e = (d + temp1) | 0; d = c; c = b; b = a; a = (temp1 + temp2) | 0;
    }
    const next = [a, b, c, d, e, f, g, hh];
    h = h.map((v, i) => (v + next[i]) | 0);
  }
  return h.map((v) => (v >>> 0).toString(16).padStart(8, '0')).join('');
}

function slugifyTask(task?: string): string {
  const folded = (task ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  return folded.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** True when slugifying loses task text: any character other than an
 * ASCII letter/digit, whitespace or hyphen is dropped or folded by
 * the slug — Bengali/CJK/Cyrillic (R2-P2-S27-M4) and, per
 * R2-P3-S27-L3, emoji/symbols, punctuation and accents too
 * (`fix 🚀` vs `fix 🐛`, `café` vs `cafe` used to collide).
 * Mirrors the server. */
function slugLosesTaskText(task?: string): boolean {
  return /[^A-Za-z0-9\s-]/.test((task ?? '').trim());
}

/**
 * Derive the push branch for a repo-work run. Format:
 *   repo-work/issue-<n>-<task-slug>   (with an issue)
 *   repo-work/<task-slug>             (task only)
 *   repo-work/issue-<n>               (issue, empty task)
 *   repo-work/task                    (empty task, no issue)
 * A task whose text the ASCII slug drops (e.g. Bengali-only, or mixed
 * "fix <Bengali>") gets a short hash of the FULL task text appended
 * (R2-P2-S27-M4), so distinct such tasks never share one branch/PR.
 * Deterministic, ASCII-only, at most 70 chars, no trailing dash,
 * never main/master (the 'repo-work/' prefix makes that structural).
 */
export function deriveRepoWorkBranchPreview(
  repo: string,
  issueNumber?: number,
  task?: string,
): string {
  void repo;
  const slug = slugifyTask(task);
  const hasIssue = typeof issueNumber === 'number' && Number.isFinite(issueNumber) && issueNumber > 0;
  let branch = 'repo-work/';
  if (hasIssue) branch += `issue-${Math.trunc(issueNumber as number)}`;
  if (slug) branch += `${hasIssue ? '-' : ''}${slug}`;
  else if ((task ?? '').trim()) branch += `${hasIssue ? '-' : ''}task`;
  else if (!hasIssue) branch += 'task';
  if ((task ?? '').trim() && (!slug || slugLosesTaskText(task))) {
    branch += `-${sha256Hex(task as string).slice(0, 8)}`;
  }
  if (branch.length > REPO_WORK_BRANCH_MAX_LEN) {
    // L-s09 mirror (server/agent/repoWork.ts): a bare truncation can
    // collide — two different long tasks sharing a ~60-char prefix
    // derive the identical branch. Suffix the truncated slug with a
    // short hash of the FULL branch, so distinct inputs stay distinct
    // (same inputs still derive the same branch — the hash is
    // deterministic). Keep in sync with the server.
    const hash = sha256Hex(branch).slice(0, 8);
    const keep = REPO_WORK_BRANCH_MAX_LEN - hash.length - 1;
    branch = `${branch.slice(0, keep).replace(/-+$/, '')}-${hash}`;
  }
  return branch;
}

/** PR title for a repo-work run: "Fix #N: <task>" with an issue,
 * otherwise the task — at most 120 chars. Mirrors the server. */
export function buildRepoWorkPrTitlePreview(issueNumber?: number, task?: string): string {
  const title = (issueNumber !== undefined ? `Fix #${issueNumber}: ${task ?? ''}` : (task ?? '')).slice(0, 120);
  return title;
}

/** The shape the "Connect repo" button dispatches to the chat turn. */
export interface RepoWorkButtonRequest {
  repo: string;
  issueNumber?: number;
  task: string;
}

/** Client-side mirror of the server's REPO_WORK_FILE_EXTENSIONS
 * (server/agent/repoWork.ts) — keep the two sets in sync. The client
 * bundle cannot import server code, so this is a deliberate duplicate:
 * it only gates the button preview, the server re-checks at push time
 * and is the authority. */
export const REPO_WORK_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'json', 'json5',
  'md', 'mdx', 'html', 'htm', 'css', 'scss', 'sass', 'less',
  'py', 'rb', 'go', 'rs', 'java', 'kt', 'kts', 'swift', 'php',
  'c', 'h', 'cpp', 'hpp', 'cs', 'dart', 'lua', 'pl', 'r', 'ex', 'exs',
  'erl', 'hs', 'ml', 'clj', 'scala', 'groovy', 'sh', 'bash', 'zsh',
  'ps1', 'bat', 'cmd', 'yaml', 'yml', 'toml', 'xml', 'txt', 'csv', 'sql',
  'lock', 'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'ico', 'pdf',
  'zip', 'tar', 'gz', 'mp3', 'mp4', 'mov', 'wav', 'wasm',
  'vue', 'svelte', 'astro', 'prisma', 'graphql', 'gql', 'env', 'ini',
  'cfg', 'conf', 'gradle', 'properties', 'tf', 'hcl', 'git',
]);

/** Client-side mirror of the server's looksLikeRepoWorkFilePath
 * (server/agent/repoWork.ts): true when an owner/repo-name pair reads
 * as a file path rather than a repo — the repo segment ends in a known
 * file extension. A real dotted repo (owner/my.repo, owner/my.app.v2)
 * may legally carry several dots, so dot-counting must never reject
 * (R2-P1-S27-M2); only the extension rule guards file paths.
 * Parity is pinned by server/agent/__tests__/test-repo-work-flow.ts. */
export function looksLikeRepoWorkFilePath(owner: string, repoName: string): boolean {
  void owner;
  const name = (repoName ?? '').trim();
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return false;
  const ext = name.slice(dot + 1).toLowerCase();
  if (REPO_WORK_FILE_EXTENSIONS.has(ext)) return true;
  return false;
}

/** Why a "Connect repo" start must not dispatch right now, or null
 * when it may start. Mirrors the two silent no-op guards in App.tsx
 * handleSend (a turn already running, cooldown > 0): the button path
 * used to close the Keys modal and then vanish into handleSend's
 * silent return, so the user saw nothing. The caller surfaces the
 * returned message as a visible error instead. Pinned by
 * server/agent/__tests__/test-repo-work-flow.ts. */
export function repoWorkStartBlockedMessage(
  turnRunning: boolean,
  cooldownSeconds: number,
): string | null {
  if (turnRunning) return 'A turn is already running — wait for it to finish before starting repo work.';
  if (cooldownSeconds > 0) return `Please wait ${Math.ceil(cooldownSeconds)}s before starting repo work.`;
  return null;
}

/** Client-side shape check for a "Connect repo" request: repo must be
 * owner/name, task non-empty, issue a positive integer when given.
 * The server re-validates everything and throws loudly on anything
 * malformed — this only gates the button so an obviously bad request
 * never leaves the Keys tab. */
export function isValidRepoWorkButtonRequest(
  repo: string,
  issueNumber: number | undefined,
  task: string,
): boolean {
  const parts = (repo || '').trim().split('/');
  if (parts.length !== 2) return false;
  // L6 (pass3 S09): ONE repo-name rule — mirror the server's
  // parseOwnerRepo / validateExplicitRepoWorkRequest exactly: owner
  // 1-39 chars, alphanumerics/single hyphens, never
  // leading/trailing/consecutive; repo 1-100 chars of [A-Za-z0-9._-],
  // not '.'/'..', and no '..' anywhere inside ('owner/..foo' used to
  // pass here, get allow-listed, then die at import), and never a
  // leading '.'/'-' ('.github' excepted) — all validators agree.
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/.test(parts[0])) return false;
  if (parts[1].length > 100) return false;
  if (!/^[A-Za-z0-9_.-]+$/.test(parts[1])) return false;
  if (parts[1] === '.' || parts[1] === '..') return false;
  if (parts[1].includes('..')) return false;
  if ((parts[1].startsWith('.') || parts[1].startsWith('-')) && parts[1] !== '.github') return false;
  // File-path guard (audit fix, FreeAI): "types/ecommerce.ts" is a
  // file reference, not a repo — without this the button showed a
  // branch preview and only failed loudly server-side.
  if (looksLikeRepoWorkFilePath(parts[0], parts[1])) return false;
  if (!(task || '').trim() || (task || '').trim().length > 2000) return false;
  if (issueNumber !== undefined
    && (!Number.isInteger(issueNumber) || issueNumber <= 0 || issueNumber > 9_999_999_999)) return false;
  return true;
}
