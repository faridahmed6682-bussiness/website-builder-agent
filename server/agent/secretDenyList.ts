// Shared secret deny-list (A20 SECURITY cluster, 2026-12-02).
//
// Before this module, three hand-maintained lists had already drifted
// apart: server.ts PROJECT_SECRET_FILE_NAMES / isForbiddenToolFile,
// geminiService.ts SECRET_FILE_NAMES / isSecretRelativePath, and
// versions.ts SNAPSHOT_SECRET_BASENAMES — each missing entries the
// others had (.env.* variants, router-keys.json copies outside data/,
// secrets.json, .npmrc/.netrc, bare id_rsa/id_ed25519, corrupt/tmp
// secret variants). Every deny check in the codebase must consult
// THIS module instead of keeping its own set (M85).
//
// Matching is BASENAME-wide, not path-specific (M3/L102): a secret
// store is denied wherever it sits (projects/<session>/router-keys.json
// is the same material as data/router-keys.json), and prefix rules
// cover the variants the exact-match sets missed:
// - any basename starting with `.secrets.json` — covers
//   `.secrets.json.corrupt-<ts>` and `.secrets.json.tmp-<pid>` (H38)
// - any basename starting with `router-keys.json` or `.env`
//   (covers `.env.staging`, `.env.development`, `.env.bak`, …)
// - any basename starting with `github-token`
// - any basename ending `.pem` / `.key`
//
// NOTE: this list is about KEY MATERIAL, not about files that merely
// reference a key. `firebase.js` / `src/lib/firebase.ts` carry a
// plaintext Firebase apiKey, so archives/snapshots/downloads exclude
// them (H40/M85) — but they are ordinary project files for the
// read/write tools, so they are NOT in the read deny-list. Use
// isArchiveExcludedBasename() for zip/snapshot/clone exclusion.

/** Exact secret basenames (no key material by these names, anywhere). */
export const SECRET_BASENAMES: ReadonlySet<string> = new Set([
  '.secrets.json',
  '.env',
  '.nexus_sticky_key.json',
  '.server-auth-token',
  '.nexus_local.db',
  'google-services.json',
  'router-keys.json',
  'secrets.json',
  '.npmrc',
  '.netrc',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  'id_ecdsa_sk',
  'id_ed25519_sk',
  'credentials.json',
  // R2-P3-S20-M3: the generic auth store name (Docker/registry and
  // assorted CLI tools keep tokens in auth.json).
  'auth.json',
  '.git-credentials',
  '.oauth-config.json',
  'firebase-enc-key',
  'github-enc-key',
  // Slice-05 H1: the pool-encryption key file (data/key-pool-enc-key,
  // userKeyPools.ts) holds the raw 32-byte AES key that decrypts every
  // pool key — it must be denied wherever it sits, like its firebase- /
  // github-enc-key siblings. Its .corrupt-<ts> backups are covered by
  // the 'key-pool-enc-key' prefix rule below.
  'key-pool-enc-key',
  // Pass1 A05-H1: secret-store basenames the list missed. Bare
  // `credentials` is the AWS CLI file (~/.aws/credentials — also
  // covered by the .aws segment rule, but a copy anywhere is the
  // same material); `.pypirc` holds PyPI passwords, `.dockercfg`
  // registry auth, `kubeconfig`/`.kubeconfig` cluster credentials,
  // `.vault-token` a Vault token, `hosts.yml` the gh CLI token
  // store, `.secrets` a common dotenv-style store, and the
  // token.txt / api-key.txt spellings people actually use.
  'credentials',
  '.pypirc',
  '.dockercfg',
  'kubeconfig',
  '.kubeconfig',
  '.vault-token',
  'hosts.yml',
  '.secrets',
  'token.txt',
  'api-key.txt',
  'apikey.txt',
  'api_key.txt',
  'application_default_credentials.json',
  'google-credentials.json',
  // Pass1 A05-H1: the server's own data-store basenames denied
  // ANYWHERE, not only under data/ — a copy in a project dir is the
  // same material (session ownership, persona, jobs, usage, deploy
  // records, the encrypted Firebase config). Prefix rules below
  // cover their .corrupt-<ts>/.tmp-<pid> variants.
  'session-owners.json',
  'cookie-store-owners.json',
  'nexus-store.json',
  'firebase-config.enc.json',
  'jobs.json',
  'persona.json',
  'agent-usage.json',
  'github-oauth-states.json',
  'deploy-services.json',
  // Pass2 B22-H1: the share-token HMAC secret (data/.share-token-secret)
  // was in NO deny list — a project-root download/clone/snapshot that
  // reached it would hand out the signing key for every share link.
  '.share-token-secret',
  'share-token-epochs.json',
  // Pass3 C22-L4/C22-M5: credential-file names + the generated-image
  // ownership index (identity tags must never be served/archived).
  'keys.json',
  'api-keys.json',
  'private.json',
  'tokens.json',
  'passwords.txt',
  'wallet.dat',
  'generated-index.json',
  // Audit5: pairing registry (pairing ids + owner flags), the browser
  // profile encryption key, and the Google identity store
  // (google-identity.json / google-identity-<pairing>.json — the
  // per-pairing spelling is covered by the regex in isSecretBasename).
  'pairings.json',
  'browser-profile-enc-key',
  'google-identity.json',
]);

/** Basename prefixes that are secret whatever follows them. */
const SECRET_BASENAME_PREFIXES = [
  '.secrets.json', // + .corrupt-<ts> / .tmp-<pid> (H38)
  'router-keys.json',
  '.env', // + .local / .production / .staging / .bak / … (L102)
  'github-token', // + github-token-<pairing>.enc.json
  // R1 L2: the auth token's corrupt/tmp siblings
  // (data/.server-auth-token.corrupt-<ts>, created by server/auth.ts)
  // and the SQLite store's journal siblings (.nexus_local.db-journal)
  // were allowed through the deny-list — the two stores whose
  // variants exist on disk. The token backup sits under data/ and
  // node:sqlite uses rollback-journal mode (no -wal/-shm files), so
  // this is defence-in-depth, not a live leak.
  '.server-auth-token',
  '.nexus_local.db',
  // Slice-05 H1: covers data/key-pool-enc-key.corrupt-<ts> backups
  // (created by getOrCreateFileKey in userKeyPools.ts when the key
  // file is corrupt) — the same variant pattern as .server-auth-token.
  'key-pool-enc-key',
  // R2-P1-S05-L2: the fingerprint store's backups — data/key-state.json
  // holds the full SHA-256 fingerprint of every key value plus per-key
  // diagnostics. The live file is already denied via DATA_STORE_REL_PATHS
  // (server.ts) and SECRET_REL_PATHS (geminiService.ts), but its
  // .corrupt-<ts> backups (keyState.ts, corrupt-JSON load) and
  // .tmp-<pid> files (writeKeyStateAtomic) escaped every deny check.
  // The prefix covers them basename-wide, like the other stores.
  'key-state.json',
  // Pass1 A05-H1: Google OAuth client-secret downloads
  // (client_secret_<id>.apps.googleusercontent.com.json) and the
  // data-store variant spellings (.corrupt-<ts> / .tmp-<pid>).
  'client_secret',
  'session-owners.json',
  'cookie-store-owners.json',
  'nexus-store.json',
  'firebase-config.enc.json',
  'jobs.json',
  'persona.json',
  'agent-usage.json',
  'github-oauth-states.json',
  'deploy-services.json',
  '.share-token-secret',
  'share-token-epochs.json',
  // Audit5: .corrupt-<ts>/.tmp-<pid> variants of the stores above.
  'pairings.json',
  'browser-profile-enc-key',
];

/** True when `name` (a basename, or a path whose basename is used) is a secret store. */
export function isSecretBasename(name: string): boolean {
  // R2-P2-S05-L8: match case-insensitively — `.ENV`, `CERT.PEM` and
  // `Router-Keys.json` are the same secret stores on a case-insensitive
  // filesystem (and a renamed copy anywhere else).
  const base = ((name || '').replace(/\\/g, '/').split('/').pop() || '').toLowerCase();
  if (!base) return false;
  if (SECRET_BASENAMES.has(base)) return true;
  for (const prefix of SECRET_BASENAME_PREFIXES) {
    if (base.startsWith(prefix)) return true;
  }
  if (base.startsWith('service-account') && base.endsWith('.json')) return true;
  if (base.includes('-firebase-adminsdk-') && base.endsWith('.json')) return true;
  if (base.endsWith('.pem') || base.endsWith('.key') || base.endsWith('.p12')
    || base.endsWith('.pfx') || base.endsWith('.keystore') || base.endsWith('.jks')) return true;
  // R2-P3-S20-M3: the leading-`.env` prefix rule missed the equally
  // common suffix form (`prod.env`, `staging.env`, `app.env`), and
  // only exact `secrets.json` was listed (`secrets.yaml`,
  // `secret.json`, `credentials.yml` were collected/writable). The
  // extension list is deliberate: `secret.ts` is ordinary code, not a
  // secret store.
  if (base.endsWith('.env')) return true;
  if (/^secrets?\.(json|ya?ml|toml|ini|env|properties|txt)$/.test(base)) return true;
  if (/^credentials?\.(json|ya?ml|toml|ini|env|properties|txt)$/.test(base)) return true;
  if (/^id_(rsa|ed25519|ecdsa|dsa)/.test(base)) return true;
  // Pass1 A05-H1: Terraform state holds plaintext secrets
  // (*.tfstate / *.tfstate.backup), PuTTY private keys are .ppk,
  // KeePass databases .kdbx. `*-credentials.json` / `*_credentials.json`
  // (google-credentials.json and friends) is a credential store
  // whatever the prefix. Bare `config` / `config.json` are NOT
  // listed: they are ordinary project files — the secret ones live
  // under .docker/.kube and are caught by the segment rule below.
  if (base.endsWith('.tfstate') || base.endsWith('.tfstate.backup')) return true;
  if (base.endsWith('.ppk') || base.endsWith('.kdbx')) return true;
  if (/(^|[-_])credentials?\.json$/.test(base)) return true;
  // Pass3 C22-L4: keys.json/api-keys.json/private*.json/tokens.json/
  // passwords.txt spellings, Apple .p8 keys, OpenVPN profiles.
  if (/(^|[-_])keys?\.json$/.test(base)) return true;
  if (/^private[-_]?.*\.json$/.test(base)) return true;
  if (/^tokens?\.(json|txt|ya?ml)$/.test(base)) return true;
  if (/^passwords?\.(txt|json|ya?ml)$/.test(base)) return true;
  if (base.endsWith('.p8') || base.endsWith('.ovpn')) return true;
  // Audit5: google-identity*.json — legacy + per-pairing identity
  // stores (data/google-identity-<pairingId>.json, googleSignIn.ts).
  if (/^google-identity.*\.json$/.test(base)) return true;
  return false;
}

/** Directory names that are secret stores wherever they sit
 * (R2-P3-S20-M3): `.docker/config.json` holds registry auth,
 * `.kube/config` cluster credentials, `.aws/*` cloud keys,
 * `.gnupg/*` private keys, `.ssh/*` private keys. Basename checks
 * alone never catch these — the files inside have innocent names
 * (`config`, `config.json`). Walkers/writers must refuse the whole
 * directory. */
export const SECRET_DIR_NAMES: ReadonlySet<string> = new Set([
  '.ssh', '.aws', '.gnupg', '.docker', '.kube', '.azure',
]);

/** True when a path segment names a secret-store directory. */
export function isSecretDirName(name: string): boolean {
  return SECRET_DIR_NAMES.has((name || '').toLowerCase());
}

/** True when ANY segment of a relative path names a secret-store
 * directory (Pass1 A05-H1 / A10-H2/M2). The files inside have
 * innocent basenames (.docker/config.json, .kube/config,
 * .aws/credentials, .ssh/config), so every path guard — file
 * tools, walkers, push/collect, repo-work publish, MCP write
 * gate, release assets — must run this segment check, not only
 * the basename check. A trailing segment counts too: the
 * directory itself is denied, not just its contents. */
export function hasSecretDirSegment(relPath: string): boolean {
  const segments = (relPath || '').replace(/\\/g, '/').split('/');
  return segments.some((seg) => isSecretDirName(seg));
}

/** True when a relative path is secret by directory segment OR by
 * basename — the one check path guards should call. */
export function isSecretPath(relPath: string): boolean {
  return hasSecretDirSegment(relPath) || isSecretBasename(relPath);
}

/** Basenames excluded from archives/snapshots/clones/downloads IN
 * ADDITION to the secret list: files that embed a plaintext Firebase
 * apiKey (H40). `firebase.ts` is the Vite path (src/lib/firebase.ts);
 * matching by basename keeps both spellings out. */
export const ARCHIVE_EXCLUDED_BASENAMES: ReadonlySet<string> = new Set([
  'firebase.js',
  'firebase.ts',
]);

/** True when a file must never be zipped, snapshotted, cloned or downloaded. */
export function isArchiveExcludedBasename(name: string): boolean {
  const base = ((name || '').replace(/\\/g, '/').split('/').pop() || '').toLowerCase();
  if (!base) return false;
  if (ARCHIVE_EXCLUDED_BASENAMES.has(base)) return true;
  // Pass3 C22-L4: Firebase config under other conventional names
  // (firebaseConfig.ts, firebase-config.js, …) embeds the same
  // plaintext apiKey as firebase.js.
  if (/^firebase[-_]?config\.(js|ts|mjs|cjs|json)$/.test(base)) return true;
  return isSecretBasename(base);
}

/** Pass1 A10-H2: a repo-relative path safe to publish to GitHub —
 * no escape, no .github/workflows, no secret file/dir. Lives in this
 * leaf module so repoWork.ts and repoWorkPublish.ts share it without
 * an import cycle. */
export function isSafePublishPath(filePath: string): boolean {
  if (typeof filePath !== 'string') return false;
  if (filePath !== filePath.trim()) return false;
  const clean = filePath.replace(/\\/g, '/');
  if (!clean || clean.startsWith('/') || /^[A-Za-z]:\//.test(clean)) return false;
  const segments = clean.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return false;
  // Pass3 C10-L5: CI-executable configs (workflows + composite
  // actions, CircleCI, GitLab CI, Azure Pipelines), secret
  // basename as a directory segment, .gitmodules.
  const lowerSegs = segments.map((seg) => seg.toLowerCase());
  if (lowerSegs[0] === '.github' && (lowerSegs[1] === 'workflows' || lowerSegs[1] === 'actions')) return false;
  if (lowerSegs[0] === '.circleci') return false;
  if (['.gitlab-ci.yml', 'azure-pipelines.yml', 'azure-pipelines.yaml', '.azure-pipelines.yml', '.gitmodules'].includes(lowerSegs[lowerSegs.length - 1] as string)) return false;
  if (segments.some((s) => s === '.git' || isSecretDirName(s) || isSecretBasename(s) || /secret|credential/i.test(s))) return false;
  if (isArchiveExcludedBasename(segments[segments.length - 1])) return false;
  if (isSecretPath(clean)) return false;
  return true;
}

/** Pass2 B22-H1: path-aware archive/snapshot/clone/download
 * exclusion. Basename-only checks let `.aws/config`,
 * `.docker/config.json`, `.kube/config`, `.ssh/*`, `.gnupg/*` and
 * arbitrary dotfiles ride out in zips, clones and snapshots. A path
 * is excluded when ANY segment is a dotfile/dot-dir (build metadata
 * like `.nexus-version.json` is handled by callers that explicitly
 * allow it), a secret-store directory, or the basename is
 * archive-excluded. */
export function isArchiveExcludedPath(relPath: string): boolean {
  const clean = (relPath || '').replace(/\\/g, '/');
  const segments = clean.split('/').filter((seg) => seg !== '' && seg !== '.');
  if (segments.length === 0) return false;
  // Known-harmless dotfiles stay archivable; every other dot
  // segment (file or directory) is excluded.
  const HARMLESS_DOTFILES = new Set(['.gitignore', '.gitattributes', '.editorconfig', '.nvmrc', '.node-version']);
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i] ?? '';
    if (isSecretDirName(seg)) return true;
    if (seg.startsWith('.') && !(i === segments.length - 1 && HARMLESS_DOTFILES.has(seg.toLowerCase()))) return true;
  }
  // Pass3 C22-L4: src/firebase/index.ts style config entry.
  const lowerSegs = segments.map((seg) => seg.toLowerCase());
  for (let i = 0; i + 1 < lowerSegs.length; i += 1) {
    if (lowerSegs[i] === 'firebase' && /^index\.(js|ts|mjs|cjs)$/.test(lowerSegs[i + 1] ?? '')) return true;
  }
  return isArchiveExcludedBasename(segments[segments.length - 1] ?? '');
}
