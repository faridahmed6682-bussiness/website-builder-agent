// ESLint flat config — typescript-eslint recommended-type-checked + strictTypeChecked.
// Type-aware linting via projectService (uses tsconfig.json, strict: true).
// NOTE: the repo's `tsc` is TypeScript 7 (native port, no compiler API yet), so
// typescript-eslint runs against the side-by-side TypeScript 6 API package:
// `typescript` resolves to @typescript/typescript6 (6.0.x) while TS 7 ships as
// `@typescript/native` (see package.json + https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/#running-side-by-side-with-typescript-6-0).
// If typescript-eslint ever supports TS >= 7.1, the alias can be dropped.
import { defineConfig } from 'eslint/config';
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import globals from 'globals';

export default defineConfig(
  {
    // server/agent/skills is vendored/adapted upstream skill content (a
    // tree of hundreds of files) and server/agent/scaffold holds versioned
    // project templates — both are excluded from tsconfig.json too, so the
    // project service has no project for them and typed linting fatals on
    // them. Ignore them here as well instead of forcing them into a
    // project they do not belong to. dist-server/** is the esbuild bundle
    // output of `npm run build` (gitignored) — never lint the bundle.
    ignores: [
      'dist/**',
      'dist-server/**',
      'node_modules/**',
      'dev-dist/**',
      'public/**',
      'server/agent/skills/**',
      'server/agent/scaffold/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  ...tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
      globals: {
        ...globals.browser,
        ...globals.node,
      },
    },
  },
  // Test/demo files and build scripts: allow `any` where the codebase
  // intentionally works with untyped data (kept narrow on purpose).
  {
    files: ['scripts/**/*.{ts,js,mjs,mts}'], // B24-M1: proof files are .mts — the relaxation never applied to them
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
    },
  },
);
