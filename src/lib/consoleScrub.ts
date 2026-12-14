// Pass3 C23-L1: frontend console scrub. Keys live in this browser's
// storage, so a stray console.error of a provider response could
// print key material into devtools/logs the user shares. Scrub
// key-shaped strings from every console arg (own-browser defence;
// the server boundary has the full scrubber in keyScrub.ts).
const KEY_SHAPE_RE = new RegExp([
  String.raw`(?<![A-Za-z0-9_-])authorization\\?["']?\s*[:=]\s*\\?["']?\s*(?:[A-Za-z][\w-]*\s+)?[^\s"',;]{4,}`,
  String.raw`(?<![A-Za-z0-9_-])(?:AIza[0-9A-Za-z_-]{10,}|sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{20,}|gsk_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{8,}|AQ\.[A-Za-z0-9_-]{10,}|ya29\.[A-Za-z0-9_-]{10,}|AKIA[0-9A-Z]{16})`,
  String.raw`(?<![A-Za-z0-9_-])(?:[A-Za-z0-9]+[_-])*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret|token|password|passphrase)\\?["']?\s*[:=]\s*\\?["']?(?=[^\s"',;]{8,})(?=[^\s"',;]*[0-9\-_./+=]|[^\s"',;]{16,})[^\s"',;]+`,
  String.raw`eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}`,
].join('|'), 'gi');

export function scrubConsoleText(text: string): string {
  return (text || '').replace(KEY_SHAPE_RE, '[key-redacted]');
}

let installed = false;
export function installConsoleScrub(): void {
  if (installed || typeof console === 'undefined') return;
  installed = true;
  const formatArg = (a: unknown): unknown => {
    if (typeof a === 'string') return scrubConsoleText(a);
    if (a instanceof Error) return scrubConsoleText(a.stack || a.message);
    if (a === null || typeof a !== 'object') return a;
    try {
      return scrubConsoleText(JSON.stringify(a) ?? String(a)).slice(0, 4000);
    } catch {
      return scrubConsoleText(String(a)).slice(0, 1000);
    }
  };
  for (const level of ['log', 'info', 'debug', 'warn', 'error'] as const) {
    const orig = console[level].bind(console);
    console[level] = (...args: unknown[]) => { orig(...args.map(formatArg)); };
  }
}
