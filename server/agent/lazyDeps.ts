// Lazy loaders for heavy dependencies that only GitHub / ZIP-import
// paths need (RAM Wave 2, R08 Tier 2): octokit (~11 MB RSS) and
// adm-zip (~1 MB RSS) used to load at boot via static imports in
// server.ts, githubAuth.ts, githubPush.ts and nexusTools.ts, even on
// instances that never touch GitHub. They now load on first use.
//
// The dynamic imports MUST stay bare specifiers in this module:
// build:server bundles with esbuild --packages=external (no
// --splitting), so a dynamic import('octokit') is preserved verbatim
// and resolved from node_modules at runtime, while dynamic-importing
// a local wrapper module would be inlined and save nothing. Statically
// importing THIS module is free — it has no value imports of its own,
// only types (erased at compile time).
//
// Each loader caches its promise so the import cost is paid once per
// process. A FAILED import is not cached (same discipline as
// preciseEdit's loadTsMorph): the promise slot is cleared and the
// error rethrown, so a later call retries instead of replaying a
// stale rejection for the life of the process. Callers already run
// inside try/catch (routes, tool executors, token resolution), so a
// load failure surfaces exactly like the GitHub/ZIP call failing.

type OctokitCtor = typeof import('octokit').Octokit;
type AdmZipCtor = typeof import('adm-zip');

let octokitPromise: Promise<OctokitCtor> | null = null;
/** The Octokit constructor, loaded on first GitHub use. */
export function loadOctokit(): Promise<OctokitCtor> {
  if (!octokitPromise) {
    octokitPromise = import('octokit').then(
      (mod) => mod.Octokit,
      (err: unknown) => {
        octokitPromise = null;
        throw err;
      },
    );
  }
  return octokitPromise;
}

let admZipPromise: Promise<AdmZipCtor> | null = null;
/** The AdmZip constructor, loaded on first ZIP-import use. adm-zip is
 * CommonJS (`export = AdmZip`), so the constructor is the dynamic
 * import's `default`. */
export function loadAdmZip(): Promise<AdmZipCtor> {
  if (!admZipPromise) {
    admZipPromise = import('adm-zip').then(
      (mod) => mod.default,
      (err: unknown) => {
        admZipPromise = null;
        throw err;
      },
    );
  }
  return admZipPromise;
}
