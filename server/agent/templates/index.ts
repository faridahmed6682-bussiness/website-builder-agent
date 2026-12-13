// DEAD / REFERENCE-ONLY (A30-M1): no production call site imports
// this module (only test-shadcn-admin-template.ts does). The live
// shadcn path is the skill in skillsRegistry.ts pointing the model
// at the template directory. Do not wire this in as a live API
// without re-reading this banner.
//
import fs from 'node:fs/promises';
import path from 'node:path';

export interface ProjectTemplateInfo {
  id: string;
  name: string;
  description: string;
  relativeDir: string;
  features: string[];
  stack: string[];
  authProvider: 'firebase';
}

export const PROJECT_TEMPLATES: Record<string, ProjectTemplateInfo> = {
  'shadcn-admin': {
    id: 'shadcn-admin',
    name: 'Shadcn Admin Clean Starter',
    description:
      'Responsive React 19 + TypeScript + Tailwind CSS v4 + Firebase modular dashboard starter with Overview, Analytics, Tables, Settings, and Auth views. Zero mock data and zero Clerk.',
    relativeDir: 'server/agent/templates/shadcn-admin',
    features: ['overview', 'analytics', 'tables', 'settings', 'auth'],
    stack: ['react', 'typescript', 'tailwindcss-v4', 'firebase', 'lucide-react', 'vite'],
    authProvider: 'firebase',
  },
};

export function listProjectTemplates(): ProjectTemplateInfo[] {
  return Object.values(PROJECT_TEMPLATES);
}

export function getProjectTemplate(id: string): ProjectTemplateInfo | undefined {
  return PROJECT_TEMPLATES[id];
}

export async function readProjectTemplateFiles(
  id: string,
  repoRoot: string = process.cwd(),
): Promise<Record<string, string>> {
  const tpl = PROJECT_TEMPLATES[id];
  if (!tpl) throw new Error(`Unknown template: ${id}`);
  const rootDir = path.resolve(repoRoot, tpl.relativeDir);
  const out: Record<string, string> = {};
  async function walk(dir: string, prefix: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(abs, rel);
      } else if (entry.isFile()) {
        out[rel] = await fs.readFile(abs, 'utf-8');
      }
    }
  }
  await walk(rootDir, '');
  return out;
}
