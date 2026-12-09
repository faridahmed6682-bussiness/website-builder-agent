// Unguessable session ids (R3 S01 M-4, audit M-2): the old
// `session_<Date.now()>` shape was enumerable — a second pairing
// could spray near-future ids and first-claim-wins would hand it the
// owner's next chat before the owner opened it. 128-bit random, same
// shape as pairing ids.
//
// The 128-bit claim holds only for the two crypto branches below.
// The last-resort fallback runs only where `crypto` offers neither
// `randomUUID` nor `getRandomValues` (essentially never in a modern
// browser); it mixes every entropy source available there
// (Math.random, wall clock, high-resolution clock, a per-process
// counter) into 32 hex digits, but that is best-effort entropy, NOT
// 128-bit cryptographic randomness — Math.random alone carries only
// ~53 bits of state, so no amount of re-drawing from it can reach
// 128 bits. The fallback keeps the same `session_<32 hex>` shape so
// callers never break, and is labelled honestly here instead of
// claiming the strength it cannot deliver.
let fallbackCounter = 0;
export function newSessionId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `session_${crypto.randomUUID().replace(/-/g, '')}`;
    }
  } catch { /* fall through to getRandomValues */ }
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      return `session_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
    }
  } catch { /* fall through to the best-effort fallback */ }
  // Best-effort fallback only: mix time, a high-resolution clock,
  // a per-process counter and Math.random draws, then fold the
  // mixture through a simple 32-bit hash so a single Math.random
  // draw does not dominate any one hex digit.
  fallbackCounter = (fallbackCounter + 1) >>> 0;
  let seed = (Date.now() ^ fallbackCounter ^ (typeof performance !== 'undefined' ? Math.floor(performance.now() * 1000) : 0)) >>> 0;
  const mix = (v: number): number => {
    let x = (v ^ 0x9e3779b9) >>> 0;
    x = Math.imul(x ^ (x >>> 16), 0x21f0aaad);
    x = Math.imul(x ^ (x >>> 15), 0x735a2d97);
    return (x ^ (x >>> 15)) >>> 0;
  };
  let out = '';
  for (let i = 0; i < 32; i++) {
    seed = mix(seed ^ Math.floor(Math.random() * 0x100000000));
    out += ((seed >>> ((i % 8) * 4)) & 0xf).toString(16);
  }
  return `session_${out}`;
}
