import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  SandpackProvider,
  SandpackLayout,
  SandpackPreview as SandpackFrame,
  SandpackCodeEditor,
  SandpackFileExplorer,
  SandpackConsole,
  useSandpack,
  useErrorMessage,
} from '@codesandbox/sandpack-react';
import { AlertTriangle, Bug, Terminal, X } from 'lucide-react';
import { cn } from '../lib/utils';

export interface SandpackPreviewProps {
  files: Record<string, string>;
  dependencies?: Record<string, string>;
  entry?: string;
  sessionKey: string;
  refreshNonce?: number;
  showCode?: boolean;
  onSendFixPrompt?: (errorSummary: string) => void;
  onRuntimeErrorChange?: (hasError: boolean) => void;
  fullscreen?: boolean;
  /** A turn is already running: the 1-tap Fix is disabled instead of
   * firing a send the busy gate would only reject. */
  fixDisabled?: boolean;
}

const ENTRY_CANDIDATES = [
  '/src/main.tsx',
  '/src/main.jsx',
  '/src/index.tsx',
  '/src/index.jsx',
  '/index.tsx',
  '/index.jsx',
  '/main.tsx',
  '/main.jsx',
];

const APP_CANDIDATES = [
  '/src/App.tsx',
  '/src/App.jsx',
  '/App.tsx',
  '/App.jsx',
];

const BUILD_ONLY_DEPS = new Set([
  'vite',
  '@vitejs/plugin-react',
  '@vitejs/plugin-react-swc',
  '@tailwindcss/vite',
  '@tailwindcss/postcss',
  'tailwindcss',
  'autoprefixer',
  'postcss',
  'typescript',
  'eslint',
  'tsx',
  'vite-plugin-pwa',
  '@eslint/js',
  'globals',
  'typescript-eslint',
]);

/** A26-M7: does this project actually use Tailwind? The Play CDN
 * (with its preflight reset) used to be injected into EVERY project
 * without a CDN link, restyling plain-CSS projects. */
export function projectUsesTailwind(files: Record<string, string>): boolean {
  let utilityHits = 0;
  for (const [filePath, code] of Object.entries(files)) {
    if (typeof code !== 'string') continue;
    if (/tailwind\.config\./.test(filePath)) return true;
    if (/\.css$/i.test(filePath) && /@tailwind\s|@import\s+["']tailwindcss["']/.test(code)) return true;
    if (filePath.endsWith('package.json') && /"tailwindcss"|"@tailwindcss\//.test(code)) return true;
    if (/cdn\.tailwindcss\.com|@tailwindcss\/browser/.test(code)) return true;
    if (/\.(tsx|jsx|html?)$/i.test(filePath)) {
      const classAttrs = code.match(/class(?:Name)?\s*=\s*["'`][^"'`]*["'`]/g) ?? [];
      for (const attr of classAttrs) {
        const tokens = attr.split(/\s+/);
        for (const token of tokens) {
          if (/^(flex|grid|hidden|block|p[xytblr]?-\d|m[xytblr]?-\d|text-(xs|sm|base|lg|xl|\d)|bg-|w-|h-|rounded|shadow|items-|justify-|gap-\d|font-(bold|semibold|medium)|border)/.test(token.replace(/^["'`]|["'`]$/g, ''))) utilityHits += 1;
        }
      }
      if (utilityHits >= 3) return true;
    }
  }
  return false;
}

function stripCssTailwindDirectives(css: string): string {
  return css
    .replace(/^\s*@import\s+["']tailwindcss["'];?\s*$/gm, '/* tailwindcss provided by Play CDN */')
    .replace(/^\s*@tailwind\s+(?:base|components|utilities);?\s*$/gm, '');
}

function hashString(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

function sanitizeTsForSandpack(code: string, isTypeScript: boolean): string {
  // Replace Vite-specific import.meta.env reads and strip relative .ts/.tsx/.js/.jsx extensions
  // (Vite's allowImportingTsExtensions style fails in Sandpack's CRA-TS bundler).
  // M8 (r2p2-s26): the `as` cast is TypeScript-only — injecting it into
  // .js/.jsx files was a syntax error that blanked JS previews. Plain
  // JS gets the JS-valid form.
  // R2-P3-S26-L10(c): replacements apply only to CODE segments —
  // string literals, template-literal text and comments are copied
  // verbatim (a displayed code sample or a "./foo.js" constant used
  // to be silently rewritten). Template ${...} expressions ARE code
  // and are transformed. Known limitation: a regex literal
  // containing a quote/backtick can confuse the scanner; generated
  // app code with such a regex plus import.meta.env may mis-split.
  const envReplacement = isTypeScript
    ? '((globalThis as { __NEXUS_ENV__?: Record<string, string | undefined> }).__NEXUS_ENV__ ?? {})'
    : '(globalThis.__NEXUS_ENV__ ?? {})';
  const transformCode = (segment: string): string => segment
    .replace(/\bimport\.meta\.env\b/g, envReplacement)
    .replace(
      /(\bfrom\s+|import\s*\(\s*|import\s+)(['"])(\.\.?\/[^'"]+?)\.(?:tsx|ts|jsx|js)\2/g,
      '$1$2$3$2'
    );
  let out = '';
  let codeStart = 0;
  let i = 0;
  // Stack of template-expression brace depths; empty = plain code.
  const templateDepths: number[] = [];
  const flushCode = (end: number) => { out += transformCode(code.slice(codeStart, end)); };
  while (i < code.length) {
    const ch = code[i];
    const next = code[i + 1] ?? '';
    if (ch === '/' && next === '/') {
      flushCode(i);
      const nl = code.indexOf('\n', i);
      const stop = nl === -1 ? code.length : nl;
      out += code.slice(i, stop);
      i = stop; codeStart = i;
    } else if (ch === '/' && next === '*') {
      flushCode(i);
      const close = code.indexOf('*/', i + 2);
      const stop = close === -1 ? code.length : close + 2;
      out += code.slice(i, stop);
      i = stop; codeStart = i;
    } else if (ch === "'" || ch === '"') {
      // A quote right after from/import is a module specifier — the
      // extension strip must see it, so leave it in the code segment.
      const before = code.slice(Math.max(codeStart, i - 16), i);
      if (/(?:\bfrom\s*|\bimport\s*\(?\s*)$/.test(before)) {
        // Consume through the closing quote inside the code segment
        // so the extension strip sees the whole specifier.
        let j = i + 1;
        while (j < code.length && code[j] !== ch && code[j] !== '\n') j += 1;
        i = Math.min(j + 1, code.length);
        continue;
      }
      flushCode(i);
      let j = i + 1;
      while (j < code.length && code[j] !== ch && code[j] !== '\n') {
        if (code[j] === '\\') j += 1;
        j += 1;
      }
      const stop = Math.min(j + 1, code.length);
      out += code.slice(i, stop);
      i = stop; codeStart = i;
    } else if (ch === '`') {
      flushCode(i);
      // Copy template text verbatim; ${...} switches back to code.
      let j = i + 1;
      out += '`';
      while (j < code.length) {
        if (code[j] === '\\') { out += code.slice(j, j + 2); j += 2; continue; }
        if (code[j] === '`') { out += '`'; j += 1; break; }
        if (code[j] === '$' && code[j + 1] === '{') {
          out += '${';
          templateDepths.push(1);
          j += 2;
          break;
        }
        out += code[j];
        j += 1;
      }
      i = j; codeStart = i;
    } else if (templateDepths.length > 0 && (ch === '{' || ch === '}')) {
      const top = templateDepths.length - 1;
      if (ch === '{') templateDepths[top] += 1;
      else {
        templateDepths[top] -= 1;
        if (templateDepths[top] === 0) {
          // Expression ends: flush code, then resume template text.
          flushCode(i);
          out += '}';
          templateDepths.pop();
          i += 1;
          let j = i;
          while (j < code.length) {
            if (code[j] === '\\') { out += code.slice(j, j + 2); j += 2; continue; }
            if (code[j] === '`') { out += '`'; j += 1; break; }
            if (code[j] === '$' && code[j + 1] === '{') {
              out += '${';
              templateDepths.push(1);
              j += 2;
              break;
            }
            out += code[j];
            j += 1;
          }
          i = j; codeStart = i;
          continue;
        }
      }
      i += 1;
    } else {
      i += 1;
    }
  }
  flushCode(code.length);
  return out;
}

function preparePublicHtml(rawHtml?: string, resolvedEntry?: string): { html: string; hasTailwindCdn: boolean } {
  const fallback = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Nexus React App</title>
  </head>
  <body>
    <div id="root"></div>
  </body>
</html>`;

  if (!rawHtml || !rawHtml.trim()) {
    return { html: fallback, hasTailwindCdn: false };
  }

  // R2-P3-S26-L10(a/b): strip ONLY module scripts whose src resolves
  // to the resolved entry or a known entry candidate (query/hash
  // suffix allowed) — a legitimate /scripts/main.js or an external
  // CDN index.js the app depends on is left alone, and a
  // cache-busted /src/main.tsx?v=1 entry no longer double-mounts.
  const entryPaths = new Set<string>(ENTRY_CANDIDATES);
  if (resolvedEntry) entryPaths.add(resolvedEntry);
  const stripEntryScripts = (htmlIn: string): string => htmlIn.replace(
    /<script\b([^>]*)>\s*<\/script>/gi,
    (whole, attrs: string) => {
      const type = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
      const typeValue = (type?.[1] ?? type?.[2] ?? type?.[3] ?? '').toLowerCase();
      if (typeValue !== 'module') return whole;
      const src = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
      const srcValue = src?.[1] ?? src?.[2] ?? src?.[3] ?? '';
      if (!srcValue || /^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(srcValue)) return whole;
      const pathOnly = srcValue.split(/[?#]/)[0];
      const normalized = pathOnly.startsWith('/') ? pathOnly : `/${pathOnly.replace(/^\.\//, '')}`;
      return entryPaths.has(normalized) ? '' : whole;
    },
  );

  let html = stripEntryScripts(rawHtml)
    // Remove injected service worker registration if present inside Sandpack preview
    .replace(/<script[^>]*>[\s\S]*?Nexus PWA Service Worker[\s\S]*?<\/script>/gi, '');

  if (!/<div\s+[^>]*id\s*=\s*["']root["']/i.test(html)) {
    if (html.includes('</body>')) {
      html = html.replace('</body>', '  <div id="root"></div>\n</body>');
    } else {
      html += '\n<div id="root"></div>';
    }
  }

  const hasTailwindCdn = /cdn\.tailwindcss\.com|@tailwindcss\/browser/i.test(html);
  return { html, hasTailwindCdn };
}

interface PreparedSandpackConfig {
  sandpackFiles: Record<string, { code: string; hidden?: boolean; active?: boolean }>;
  entry: string;
  dependencies: Record<string, string>;
  visibleFiles: string[];
  activeFile: string;
  externalResources: string[];
  signature: string;
}

/** Exported for tests (test-audit-client-browser.ts). */
export function prepareSandpackConfig(
  rawFiles: Record<string, string>,
  rawDeps?: Record<string, string>,
  rawEntry?: string,
): PreparedSandpackConfig {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawFiles)) {
    if (typeof value !== 'string') continue;
    const withSlash = key.startsWith('/') ? key : `/${key}`;
    normalized[withSlash] = value;
  }

  const sandpackFiles: Record<string, { code: string; hidden?: boolean; active?: boolean }> = {};
  const userVisibleFiles: string[] = [];

  const usesTailwind = projectUsesTailwind(normalized);
  for (const [filePath, code] of Object.entries(normalized)) {
    // /index.html, /package.json and Vite /tsconfig.json are adapted for Sandpack's CRA-TS bundler
    if (filePath === '/index.html' || filePath === '/package.json' || filePath === '/tsconfig.json') continue;

    let transformed = code;
    if (/\.css$/i.test(filePath) && usesTailwind) {
      transformed = stripCssTailwindDirectives(code);
    } else if (/\.(tsx|jsx|ts|js)$/i.test(filePath)) {
      transformed = sanitizeTsForSandpack(code, /\.(tsx|ts)$/i.test(filePath));
    }

    sandpackFiles[filePath] = { code: transformed };
    if (!filePath.endsWith('.webmanifest') && filePath !== '/sw.js') {
      userVisibleFiles.push(filePath);
    }
  }

  // Resolve entry file
  const rawEntryNorm = rawEntry ? (rawEntry.startsWith('/') ? rawEntry : `/${rawEntry}`) : undefined;
  let entry = rawEntryNorm && normalized[rawEntryNorm]
    ? rawEntryNorm
    : ENTRY_CANDIDATES.find((c) => c in normalized);

  // CLI-M3: App.tsx/App.jsx is a component, not an entry — it only
  // exports App and has no createRoot mount. The server returns it as
  // the entry for App-only projects, which previewed blank. Fall
  // through to the synthetic mount entry below when the resolved entry
  // is an App file.
  if (entry && APP_CANDIDATES.includes(entry)) {
    entry = undefined;
  }

  if (!entry) {
    const appPath = APP_CANDIDATES.find((c) => c in normalized);
    if (appPath) {
      // S25 L3: the synthetic mount used to overwrite the user's own
      // /index.tsx unconditionally — a project whose server-reported
      // entry was an App file but which also had a real /index.tsx
      // (providers, error boundary, custom mount) silently lost it.
      // Only synthesize when no /index.tsx exists yet, like the
      // sibling fallback branch below; otherwise the user's file is
      // the entry.
      const synthEntry = '/index.tsx';
      if (!(synthEntry in sandpackFiles)) {
        const importRel = `.${appPath.replace(/\.(tsx|jsx)$/i, '')}`;
        sandpackFiles[synthEntry] = {
          code: `import React from "react";
import { createRoot } from "react-dom/client";
import App from "${importRel}";

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );
}
`,
          hidden: true,
        };
      }
      entry = synthEntry;
    } else {
      entry = '/index.tsx';
      if (!('/index.tsx' in sandpackFiles)) {
        sandpackFiles['/index.tsx'] = {
          code: `import React from "react";
import { createRoot } from "react-dom/client";

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<div className="p-6 text-slate-800">Ready</div>);
}
`,
          hidden: true,
        };
      }
    }
  }

  // Public HTML
  const rawHtml = normalized['/public/index.html'] ?? normalized['/index.html'];
  const { html, hasTailwindCdn } = preparePublicHtml(rawHtml, entry);
  sandpackFiles['/public/index.html'] = { code: html, hidden: !normalized['/public/index.html'] };

  // Always provide a clean Sandpack-compatible tsconfig.json (Vite's
  // moduleResolution: "bundler" / allowImportingTsExtensions breaks CRA-TS)
  sandpackFiles['/tsconfig.json'] = {
    code: JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2020',
          jsx: 'react-jsx',
          esModuleInterop: true,
          allowJs: true,
          moduleResolution: 'node',
          strict: false,
          skipLibCheck: true,
        },
      },
      null,
      2,
    ),
    hidden: true,
  };

  // Merge runtime dependencies (keep React at 18.x for Sandpack + Recharts compatibility)
  const dependencies: Record<string, string> = {
    react: '^18.3.1',
    'react-dom': '^18.3.1',
  };
  let effectiveRawDeps = rawDeps;
  if (!effectiveRawDeps && normalized['/package.json']) {
    try {
      const parsedPkg = JSON.parse(normalized['/package.json']) as { dependencies?: unknown };
      if (parsedPkg.dependencies && typeof parsedPkg.dependencies === 'object') {
        effectiveRawDeps = parsedPkg.dependencies as Record<string, string>;
      }
    } catch { /* ignore malformed package.json */ }
  }
  if (effectiveRawDeps) {
    for (const [pkg, ver] of Object.entries(effectiveRawDeps)) {
      if (typeof ver !== 'string' || !ver.trim()) continue;
      if (BUILD_ONLY_DEPS.has(pkg) || pkg.startsWith('@types/')) continue;
      if ((pkg === 'react' || pkg === 'react-dom') && /^(?:[\^~>=<\s]*19(?:\.|$)|latest$|\*$)/i.test(ver.trim())) {
        dependencies[pkg] = '^18.3.1';
        continue;
      }
      dependencies[pkg] = ver;
    }
  }

  // Include sanitized /package.json
  sandpackFiles['/package.json'] = {
    code: JSON.stringify(
      {
        name: 'nexus-react-app',
        version: '1.0.0',
        main: entry,
        dependencies,
      },
      null,
      2,
    ),
    hidden: !normalized['/package.json'],
  };

  if (normalized['/package.json'] && !userVisibleFiles.includes('/package.json')) {
    userVisibleFiles.push('/package.json');
  }

  const preferredActive =
    APP_CANDIDATES.find((c) => c in sandpackFiles) ??
    (userVisibleFiles.length > 0 ? userVisibleFiles[0] : entry);

  const visibleFiles = userVisibleFiles.length > 0 ? userVisibleFiles : [entry];
  const externalResources = hasTailwindCdn || !usesTailwind ? [] : ['https://cdn.tailwindcss.com'];

  const signature = Object.keys(normalized)
    .sort()
    .map((k) => `${k}:${String(normalized[k].length)}:${hashString(normalized[k])}`)
    .join('|');

  return {
    sandpackFiles,
    entry,
    dependencies,
    visibleFiles,
    activeFile: preferredActive,
    externalResources,
    signature,
  };
}

interface SandpackInnerProps {
  sandpackFiles: Record<string, { code: string; hidden?: boolean; active?: boolean }>;
  filesSignature: string;
  refreshNonce: number;
  showCode: boolean;
  onSendFixPrompt?: (errorSummary: string) => void;
  onRuntimeErrorChange?: (hasError: boolean) => void;
  fullscreen?: boolean;
  fixDisabled?: boolean;
}

const SandpackInner: React.FC<SandpackInnerProps> = ({
  sandpackFiles,
  filesSignature,
  refreshNonce,
  showCode,
  onSendFixPrompt,
  onRuntimeErrorChange,
  fullscreen = false,
  fixDisabled = false,
}) => {
  const { sandpack, dispatch, listen } = useSandpack();
  const bundlerError = useErrorMessage();
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  // F6: the console defaults COLLAPSED and only the footer toggle
  // below changes this — no error path ever calls setShowConsole,
  // so an error can never auto-open the panel to a large height.
  const [showConsole, setShowConsole] = useState(false);
  const [errorExpanded, setErrorExpanded] = useState(false);
  const lastRefreshRef = useRef(refreshNonce);
  const mountedSigRef = useRef(filesSignature);
  const mountedPathsRef = useRef<Set<string>>(new Set(Object.keys(sandpackFiles)));

  useEffect(() => {
    if (mountedSigRef.current === filesSignature) return;
    mountedSigRef.current = filesSignature;
    const nextFiles: Record<string, string> = {};
    for (const [filePath, fileObj] of Object.entries(sandpackFiles)) {
      nextFiles[filePath] = fileObj.code;
    }
    // Audit5: removed/renamed files are deleted in place — the provider
    // no longer remounts on file-set changes (remount only on explicit
    // refresh / session / entry / dependency change), so preview state
    // survives a rebuild that renames a file.
    for (const oldPath of mountedPathsRef.current) {
      if (!(oldPath in nextFiles)) sandpack.deleteFile(oldPath, false);
    }
    mountedPathsRef.current = new Set(Object.keys(nextFiles));
    sandpack.updateFile(nextFiles, undefined, true);
  }, [filesSignature, sandpackFiles, sandpack]);

  useEffect(() => {
    if (lastRefreshRef.current !== refreshNonce) {
      lastRefreshRef.current = refreshNonce;
      setRuntimeError(null);
      setDismissedError(null);
      dispatch({ type: 'refresh' });
    }
  }, [refreshNonce, dispatch]);

  useEffect(() => {
    const unsubscribe = listen((msg) => {
      if (msg.type === 'start') {
        setRuntimeError(null);
        setDismissedError(null);
        return;
      }
      if (msg.type === 'action' && msg.action === 'show-error') {
        const messageText =
          typeof msg.message === 'string' && msg.message.trim()
            ? msg.message.trim()
            : typeof msg.title === 'string' && msg.title.trim()
              ? msg.title.trim()
              : null;
        if (messageText) {
          setRuntimeError(messageText);
        }
      }
    });
    return unsubscribe;
  }, [listen]);

  const rawError = bundlerError || runtimeError || (sandpack.error ? sandpack.error.message : null);
  const activeError = rawError && rawError !== dismissedError ? rawError : null;

  useEffect(() => {
    onRuntimeErrorChange?.(Boolean(activeError));
  }, [activeError, onRuntimeErrorChange]);

  useEffect(() => { setErrorExpanded(false); }, [rawError]);

  return (
    <div className="flex flex-col flex-1 h-full w-full min-h-0 bg-[#131314]">
      {activeError && (
        <div className="bg-rose-950/90 border-b border-rose-500/40 px-3.5 py-2 flex items-start justify-between gap-3 flex-shrink-0">
          <div className="flex items-start gap-2 min-w-0">
            <AlertTriangle className="w-4 h-4 text-rose-400 flex-shrink-0 mt-0.5" />
            {/* L11 (r2p2-s26): the banner also shows in fullscreen (a
                broken fullscreen preview was just blank), and tapping
                the message expands it past one truncated line. */}
            <button
              type="button"
              onClick={() => { setErrorExpanded((v) => !v); }}
              aria-expanded={errorExpanded}
              title={errorExpanded ? 'Collapse error' : 'Tap to see the full error'}
              className={`text-xs text-rose-200 text-left min-w-0 cursor-pointer ${errorExpanded ? 'whitespace-pre-wrap break-all max-h-32 overflow-y-auto' : 'truncate'}`}
            >
              <span className="font-semibold text-rose-300">Sandpack Error · </span>
              <span className="font-mono">{activeError}</span>
            </button>
          </div>
          <div className="flex items-center gap-1.5 flex-shrink-0">
            {onSendFixPrompt && (
              <button
                type="button"
                disabled={fixDisabled}
                aria-label="Fix this preview error with Nexus"
                title={fixDisabled ? 'কাজ চলছে — শেষ হলে Fix চাপুন' : 'এক ট্যাপে এই এরর ফিক্স করতে বলুন'}
                onClick={() => { onSendFixPrompt(activeError); }}
                className="px-2.5 py-1 rounded-lg bg-rose-500 hover:bg-rose-400 disabled:opacity-50 disabled:cursor-not-allowed text-white text-[11px] font-semibold flex items-center gap-1 transition-colors cursor-pointer whitespace-nowrap"
              >
                <Bug className="w-3 h-3" />
                <span>Fix with Nexus</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => { setDismissedError(rawError); }}
              className="p-1.5 text-rose-300 hover:text-white rounded-md cursor-pointer"
              title="Dismiss error"
              aria-label="Dismiss error"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      <div
        className={cn(
          'flex-1 min-h-0 flex flex-col overflow-hidden',
          '[&_.sp-wrapper]:h-full [&_.sp-wrapper]:flex [&_.sp-wrapper]:flex-col',
          '[&_.sp-layout]:h-full [&_.sp-layout]:flex-1 [&_.sp-layout]:!border-0 [&_.sp-layout]:!rounded-none',
          '[&_.sp-stack]:h-full [&_.sp-preview-container]:h-full [&_.sp-preview-iframe]:h-full'
        )}
      >
        <SandpackLayout className="flex-1 min-h-0 h-full w-full !border-0 !rounded-none">
          {!fullscreen && showCode && (
            <>
              <SandpackFileExplorer className="hidden md:block max-w-[210px] border-r border-slate-800" />
              {/* A26-H1: read-only — edits here never synced back to
                  projectFiles/disk and were silently lost. Editing
                  happens in the Artifacts explorer. */}
              <div className="flex-1 min-w-0 h-full flex flex-col">
                <div className="px-3 py-1.5 text-[11px] text-slate-400 bg-slate-900 border-b border-slate-800">
                  শুধু দেখার জন্য — কোড বদলাতে Artifacts (ফাইল) থেকে এডিট করুন।
                </div>
                <SandpackCodeEditor
                  showTabs
                  showLineNumbers
                  showInlineErrors
                  wrapContent
                  readOnly
                  className="flex-1 min-w-0 h-full"
                />
              </div>
            </>
          )}
          <SandpackFrame
            showOpenInCodeSandbox={false}
            showRefreshButton={false}
            // F6: the Sandpack error overlay is OFF on purpose — its
            // default (true) renders a full-area overlay over the
            // preview iframe on any bundler/runtime error, which on
            // mobile covered most of the preview. Errors surface
            // instead in the in-flow banner above and as a badge on
            // the collapsed console bar below; nothing auto-covers
            // the preview. (sandpack-react defaults this prop to
            // true, so removing it would NOT disable the overlay.)
            showSandpackErrorOverlay={false}
            className="flex-1 min-w-0 h-full bg-white"
          />
        </SandpackLayout>
      </div>

      {fullscreen && sandpack.status === 'timeout' && (
        // R2-P3-S26-L9: a bundler timeout in fullscreen was a blank
        // preview with no message and no recovery — same status +
        // Reload as the dock, minimal bar.
        <div className="h-8 border-t border-slate-800/80 bg-[#18191d] px-3 flex items-center justify-between text-[11px] text-slate-400 flex-shrink-0" role="status">
          <span className="truncate font-mono">Bundler timed out — click Reload</span>
          <button
            type="button"
            onClick={() => { setRuntimeError(null); setDismissedError(null); dispatch({ type: 'refresh' }); }}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-amber-300 hover:text-amber-200 transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            Reload
          </button>
        </div>
      )}

      {!fullscreen && (
        <>
          {showConsole && (
            // F6: the console is IN-FLOW (flex-shrink-0, never fixed /
            // absolute), so opening it SHRINKS the preview area above
            // instead of overlaying it. h-44 (176px) is capped at 40%
            // of the panel height so on short/mobile viewports the
            // preview always keeps at least 60%.
            <div className="h-44 max-h-[40%] border-t border-slate-800 bg-[#131314] flex-shrink-0 overflow-hidden [&_.sp-console]:h-full">
              <SandpackConsole showHeader={false} showSyntaxError resetOnPreviewRestart />
            </div>
          )}

          {/* F6: the console dock — a thin collapsed bar (h-8, 32px) pinned
              at the VERY BOTTOM by the flex-column layout: the preview
              above is flex-1 and this bar is the last in-flow child, so
              it can never cover the preview in any state. It shows only
              the status line + the Console toggle; on error it gains a
              badge (never an auto-expanded panel) and expanding happens
              ONLY by tapping the toggle. */}
          <div className="h-8 border-t border-slate-800/80 bg-[#18191d] px-3 flex items-center justify-between text-[11px] text-slate-400 flex-shrink-0">
            <span className="truncate font-mono">
              {sandpack.status === 'running'
                ? 'In-Browser React Bundler · Ready'
                : sandpack.status === 'timeout'
                  ? 'Bundler timed out — click Reload'
                  : 'Compiling TypeScript & React in browser…'}
            </span>
            {/* R5 N2: py-1 (24.5px) — py-0.5 over the footer bar's inherited
                text-[11px] was 4 + 16.5 = 20.5px, 3.5px under the 24px floor.
                The className-only sweep missed it because the button carries
                no text-size class of its own. */}
            {sandpack.status === 'timeout' && (
              <button
                type="button"
                onClick={() => { setRuntimeError(null); setDismissedError(null); dispatch({ type: 'refresh' }); }}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-amber-300 hover:text-amber-200 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                Reload
              </button>
            )}
            <button
              type="button"
              onClick={() => { setShowConsole((v) => !v); }}
              className={cn(
                'inline-flex items-center gap-1 px-2 py-1 rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0',
                showConsole ? 'bg-slate-700 text-white' : 'text-slate-400 hover:text-slate-200'
              )}
              aria-expanded={showConsole}
              aria-label={showConsole ? 'Collapse console' : activeError ? 'Expand console (1 error)' : 'Expand console'}
              title={activeError ? '1 error — tap to expand the console' : 'Tap to expand the console'}
            >
              <Terminal className="w-3 h-3" />
              <span>Console</span>
              {/* F6: on error the COLLAPSED bar shows a badge — the panel
                  itself never auto-opens. activeError is a single merged
                  error string (bundler / runtime / Sandpack), so the
                  count is 1 whenever it is set. */}
              {activeError && (
                <span className="ml-0.5 min-w-4 h-4 px-1 rounded-full bg-rose-500 text-white text-[10px] font-bold leading-4 text-center flex-shrink-0">
                  1
                </span>
              )}
            </button>
          </div>
        </>
      )}
    </div>
  );
};

export const SandpackPreview: React.FC<SandpackPreviewProps> = ({
  files,
  dependencies,
  entry,
  sessionKey,
  refreshNonce = 0,
  showCode = false,
  onSendFixPrompt,
  onRuntimeErrorChange,
  fullscreen = false,
  fixDisabled = false,
}) => {
  const prepared = useMemo(
    () => prepareSandpackConfig(files, dependencies, entry),
    [files, dependencies, entry]
  );

  const depsHash = useMemo(() => {
    const serialized = Object.entries(prepared.dependencies)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}@${v}`)
      .join(',');
    return hashString(serialized);
  }, [prepared.dependencies]);

  // Audit5: remount the provider ONLY on session / entry / dependency
  // change (explicit refresh goes through refreshNonce dispatch, never
  // a remount). File-set changes used to remount too (L7 r2p1-s26,
  // because updateFile only merges and removed files lingered) — the
  // inner component now deleteFile()s removed paths in place, so a
  // rename no longer nukes preview state.
  const providerKey = `${sessionKey}:${prepared.entry}:${depsHash}`;

  return (
    <div className="flex-1 flex flex-col h-full w-full min-h-0 bg-[#131314] overflow-hidden">
      <SandpackProvider
        key={providerKey}
        template="react-ts"
        theme="dark"
        files={prepared.sandpackFiles}
        customSetup={{
          entry: prepared.entry,
          dependencies: prepared.dependencies,
        }}
        options={{
          visibleFiles: prepared.visibleFiles,
          activeFile: prepared.activeFile,
          externalResources: prepared.externalResources,
          autorun: true,
          autoReload: true,
          recompileMode: 'delayed',
          recompileDelay: 350,
        }}
        className="flex-1 flex flex-col h-full w-full min-h-0"
      >
        <SandpackInner
          sandpackFiles={prepared.sandpackFiles}
          filesSignature={prepared.signature}
          refreshNonce={refreshNonce}
          showCode={showCode}
          onSendFixPrompt={onSendFixPrompt}
          onRuntimeErrorChange={onRuntimeErrorChange}
          fullscreen={fullscreen}
          fixDisabled={fixDisabled}
        />
      </SandpackProvider>
    </div>
  );
};
