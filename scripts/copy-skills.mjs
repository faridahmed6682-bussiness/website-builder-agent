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

function countSkillFiles(dir) {
  let n = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) n += countSkillFiles(abs);
    else if (entry.isFile() && entry.name === 'SKILL.md') n += 1;
  }
  return n;
}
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
const sourceCount = countSkillFiles(src);
walk(src);
// C24-M4: a partial copy (1 of 633) used to ship green — the dest
// count must equal the source count, verified on disk.
const destCount = fs.existsSync(dst) ? countSkillFiles(dst) : 0;
console.log(`copy-skills: ${copied} SKILL.md files -> dist-server/skills (source ${sourceCount}, dest ${destCount})`);
if (copied === 0 || copied !== sourceCount || destCount !== sourceCount) {
  console.error(`copy-skills: count mismatch (source ${sourceCount}, copied ${copied}, dest ${destCount}) — refusing to ship a bundle with incomplete skill text`);
  process.exit(1);
}
