// Child-process environment allowlist (leaf module).
//
// Extracted from geminiService.ts (Pass1 A05-M1) so every exec site —
// preciseEdit's ast-grep, nexusTools' git clone, server.ts git sync,
// claw_doctor probes — can scrub the child env without an import
// cycle (geminiService imports preciseEdit/nexusTools, not the other
// way). geminiService re-exports these names for its existing
// callers/tests.
//
// H45/H46 (round-2) + RAM S04/P19-H2: ALLOWLIST based. The old
// name-blocklist leaked real secret names that match no
// KEY/TOKEN/SECRET pattern — FIREBASE_SERVICE_ACCOUNT_JSON (the whole
// service-account JSON), RENDER_DEPLOY_HOOK_URL (a capability URL),
// DATABASE_URL, *_CLIENT_ID, AGENT_FIRESTORE_UID — into project
// build/test scripts (arbitrary project code) and install children.
// Now only known dev-tooling variables pass: PATH/HOME/locale/tmp,
// node/npm/git config, toolchain homes, PORT/HOST for dev servers,
// proxy vars (npm install behind a proxy), Termux runtime vars
// (PREFIX/LD_LIBRARY_PATH/TERMUX_* — Termux binaries do not start
// without them), and public-by-design client prefixes (VITE_/
// NEXT_PUBLIC_/PUBLIC_/REACT_APP_ — vite inlines those into the
// bundle anyway). Everything else, secret-shaped or not, stays
// server-side.
//
// AUDIT3 M5: a prefix no longer waves a secret-shaped sub-name
// through — VITE_API_KEY, PUBLIC_SECRET, PNPM_TOKEN and friends are
// refused exactly like secret-shaped npm_config_* sub-names
// (registry auth/token/password). The prefix proves the namespace
// is client/tooling-facing, not that every name under it is safe
// to hand to arbitrary project code.
//
// Pass1 A05-L3 tightening: NODE_OPTIONS / NODE_PATH / PYTHONPATH no
// longer pass (the server's own flags/module paths are not project
// config — projectScriptChildEnv sets its own NODE_OPTIONS bound),
// and npm_config_userconfig / npm_config_globalconfig no longer
// pass (they point npm at an attacker-chosen config file; the
// install env pins userconfig to /dev/null instead). The secret
// shape now catches DSN / URL anywhere in the name, not only as a
// suffix (VITE_DSN, PUBLIC_DATABASE_URL slipped the old anchors).
const CHILD_ENV_ALLOW_EXACT = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'COLORTERM',
  'LANG', 'LANGUAGE', 'TZ', 'TMPDIR', 'TEMP', 'TMP', 'HOSTNAME',
  'PORT', 'HOST', 'CI', 'NO_COLOR', 'FORCE_COLOR', 'EDITOR', 'VISUAL',
  'NODE_ENV', 'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
  'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL',
  'GIT_TERMINAL_PROMPT', 'DISPLAY', 'WAYLAND_DISPLAY',
  'COREPACK_HOME', 'PNPM_HOME', 'BUN_INSTALL', 'DENO_DIR', 'DENO_INSTALL',
  'GOPATH', 'GOROOT', 'GOCACHE', 'CARGO_HOME', 'RUSTUP_HOME',
  'JAVA_HOME', 'ANDROID_HOME', 'ANDROID_SDK_ROOT',
  'VIRTUAL_ENV', 'CONDA_PREFIX', 'UV_CACHE_DIR',
  'PLAYWRIGHT_BROWSERS_PATH', 'PUPPETEER_CACHE_DIR',
  'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME',
  'npm_config_registry', 'npm_config_cache', 'npm_config_prefix',
  // M5 breakage side: proxies (both cases — tools disagree) and the
  // Termux runtime pair. Proxy values can embed credentials, but a
  // child that cannot reach the registry cannot install at all, and
  // the operator configured them for exactly these children.
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'PREFIX', 'LD_LIBRARY_PATH',
]);
const CHILD_ENV_ALLOW_PREFIXES = [
  'LC_', 'VITE_', 'NEXT_PUBLIC_', 'PUBLIC_', 'REACT_APP_',
  'COREPACK_', 'PNPM_', 'PLAYWRIGHT_', 'PUPPETEER_', 'TERMUX_',
];
const CHILD_ENV_SECRET_SHAPE = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|PRIVATE|BEARER|SESSION|COOKIE|APIKEY|SERVICE_ACCOUNT|DEPLOY_HOOK|URL|DSN|CLIENT_ID/i;

export function scrubbedChildEnv(): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (CHILD_ENV_ALLOW_EXACT.has(k)) { out[k] = v; continue; }
    if (/^npm_config_/i.test(k)) {
      // Pass1 A05-L3: userconfig/globalconfig point npm at a chosen
      // config file — never inherited (install env pins /dev/null).
      if (/^npm_config_(userconfig|globalconfig)$/i.test(k)) continue;
      if (!CHILD_ENV_SECRET_SHAPE.test(k)) out[k] = v;
      continue;
    }
    // M5: prefix namespaces pass only with a non-secret-shaped
    // sub-name (the part after the prefix): VITE_PUBLIC_THING and
    // TERMUX_VERSION pass, VITE_API_KEY / PUBLIC_SECRET /
    // PNPM_TOKEN / TERMUX_API_KEY do not.
    const prefix = CHILD_ENV_ALLOW_PREFIXES.find((p) => k.startsWith(p));
    if (prefix && !CHILD_ENV_SECRET_SHAPE.test(k.slice(prefix.length))) out[k] = v;
  }
  // A14-M2: daemon/run_command Node children get an explicit small
  // heap cap instead of the default multi-GB bound. The operator's
  // NODE_OPTIONS never passes (A05-L3); this fixed bound replaces it.
  // projectScriptChildEnv/installChildEnv raise it to 192 MB.
  out.NODE_OPTIONS = '--max-old-space-size=128';
  return out;
}

/** Git hardening for children that may run git (clone/install):
 * never prompt, never read the operator's global/system git config
 * (credential helpers, insteadOf rewrites), and never offer the
 * operator's SSH keys. Pass1 A05-H4/M1, A10-M4. */
export function gitHardenedEnv(
  base: Record<string, string | undefined> = scrubbedChildEnv(),
): Record<string, string | undefined> {
  return {
    ...base,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o IdentitiesOnly=yes -i /dev/null -o StrictHostKeyChecking=yes',
  };
}

/** Child env for npm install paths: scrubbed + git hardening, and
 * npm's user/global config pinned to /dev/null so neither a planted
 * project .npmrc chain nor the operator's ~/.npmrc can redirect the
 * registry or inject credentials (Pass1 A05-H4; the install tools
 * also refuse a project .npmrc and pin --registry explicitly).
 * HOME still passes (toolchain caches live there). No heap cap:
 * npm's arborist legitimately needs more than the script bound on
 * large installs, and the semaphore already serialises it. */
export function installChildEnv(): Record<string, string | undefined> {
  return {
    ...gitHardenedEnv(),
    // A14-M2: npm arborist gets the 192 MB heavy-child bound.
    NODE_OPTIONS: '--max-old-space-size=192',
    npm_config_userconfig: '/dev/null',
    // Distinct path: npm refuses the same file for user+global
    // ("double-loading config"); a nonexistent globalconfig is empty.
    npm_config_globalconfig: '/dev/null.npmrc',
  };
}
