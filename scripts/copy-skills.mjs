// Pass2 B21-C1: copy vendored SKILL.md files into dist-server/skills
// so the production bundle (dist-server/server.js) can resolve
// <module>/skills at runtime. Without this, every pointer skill
// returned the STOP stub live. Only SKILL.md files are copied.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'server', 'agent', 'skills');
const dst = path.join(root, 'dist-server', 'skills');

// C21-L1: clean first — deleted/renamed SKILL.md must not linger
// in incremental builds (dist copy is resolution candidate #1).
fs.rmSync(dst, { recursive: true, force: true });
let copied = 0;
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(abs);
    else if (entry.isFile() && entry.name === 'SKILL.md') {
      const rel = path.relative(src, abs);
      const target = path.join(dst, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(abs, target);
      copied += 1;
    }
  }
}
walk(src);
console.log(`copy-skills: ${copied} SKILL.md files -> dist-server/skills`);
if (copied === 0) {
  console.error('copy-skills: no SKILL.md files found — refusing to ship a bundle with no skill text');
  process.exit(1);
}
