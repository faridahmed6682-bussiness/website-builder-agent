// C25-H1 guard: every engines.node range in the lockfile must admit
// the pinned Node (.nvmrc). The tree intersection is
// [24.22.1,25) U [26.12.1,inf) (@firebase/* >=24.12,
// sequential-thinking >=24, search-console
// ^22.23.4||^24.22.1||>=26.12.1); with engine-strict=true an
// incompatible pin makes `npm ci` hard-fail EBADENGINE on Render/CI.
// A Dependabot bump that raises an engines floor past the pin must
// fail HERE with the package named, not as a deploy-time EBADENGINE.
// Run: node scripts/check-node-engines.mjs (no dependencies).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pin = fs.readFileSync(path.join(root, '.nvmrc'), 'utf-8').trim();
const parse = (s) => {
  const parts = s.replace(/^v/, '').split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : null));
  while (parts.length < 3) parts.push(null);
  return parts;
};
const cmp = (a, b) => {
  for (let i = 0; i < 3; i += 1) {
    const x = a[i] ?? 0; const y = b[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
};
const pinned = parse(pin);
if (pinned.some((p) => p === null)) {
  console.error(`check-node-engines: .nvmrc must pin an exact x.y.z, got "${pin}"`);
  process.exit(1);
}

function satisfiesToken(token) {
  if (token === '*' || token === 'x' || token === 'X') return true;
  const m = /^(>=|<=|>|<|=|\^|~)?\s*v?(\d+(?:\.(?:\d+|x|X|\*))*)$/.exec(token);
  if (!m) return false; // unparseable range: fail loud, never assume ok
  const op = m[1] ?? '';
  const rawParts = m[2].split('.');
  const wildcardAt = rawParts.findIndex((p) => !/^\d+$/.test(p));
  const specified = wildcardAt === -1 ? rawParts.length : wildcardAt;
  const base = parse(m[2].replace(/[xX*]/g, '0'));
  if (op === '^') {
    // ^a.b.c := >=a.b.c <(a+1).0.0 (a>0); ^0.b.c := <0.(b+1).0
    const upper = base[0] > 0 ? [base[0] + 1, 0, 0] : [0, (base[1] ?? 0) + 1, 0];
    return cmp(pinned, base) >= 0 && cmp(pinned, upper) < 0;
  }
  if (op === '~') {
    const upper = specified >= 2 ? [base[0], (base[1] ?? 0) + 1, 0] : [(base[0] ?? 0) + 1, 0, 0];
    return cmp(pinned, base) >= 0 && cmp(pinned, upper) < 0;
  }
  if (op === '' || op === '=') {
    // Bare "22" / "22.x" := that major (and minor if given) only.
    for (let i = 0; i < specified; i += 1) if (pinned[i] !== base[i]) return false;
    return true;
  }
  const c = cmp(pinned, base);
  if (op === '>=') return c >= 0;
  if (op === '<=') return c <= 0;
  if (op === '>') return c > 0;
  return c < 0;
}

function satisfies(range) {
  return range.split('||').some((alt) => {
    const tokens = alt.trim().split(/\s+/).filter(Boolean);
    // Re-join an operator separated from its version (">= 14.13").
    const merged = [];
    for (const t of tokens) {
      if (/^(>=|<=|>|<|=|\^|~)$/.test(t) && merged.length >= 0) merged.push(t);
      else if (merged.length && /^(>=|<=|>|<|=|\^|~)$/.test(merged[merged.length - 1])) merged[merged.length - 1] += t;
      else merged.push(t);
    }
    return merged.length > 0 && merged.every(satisfiesToken);
  });
}

const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf-8'));
const bad = [];
let checked = 0;
for (const [name, entry] of Object.entries(lock.packages ?? {})) {
  const range = entry?.engines?.node;
  if (!range) continue;
  checked += 1;
  if (!satisfies(range)) bad.push(`${name || '(root)'}@${entry.version ?? '?'} engines.node="${range}"`);
}
if (bad.length > 0) {
  console.error(`check-node-engines: Node ${pin} is rejected by ${String(bad.length)} lockfile entr${bad.length === 1 ? 'y' : 'ies'} (npm ci would EBADENGINE):`);
  for (const b of bad) console.error(`  - ${b}`);
  process.exit(1);
}
console.log(`check-node-engines: Node ${pin} satisfies all ${String(checked)} lockfile engines.node ranges`);
