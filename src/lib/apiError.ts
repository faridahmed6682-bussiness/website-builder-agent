// Pass1 A23-M4: one client-side API error parser. Server error shapes
// in the wild: {error:string}, {success:false,error}, OpenAI
// {error:{message}}, {messageBn}, plain text / HTML wake pages.
// Anything unrecognised degrades to the caller's Bengali fallback —
// never "[object Object]" or parser noise.
export function parseApiError(payload: unknown, fallback = 'কিছু একটা সমস্যা হয়েছে — আবার চেষ্টা করুন।'): string {
  if (typeof payload === 'string') {
    const t = payload.trim();
    if (t && !t.startsWith('<')) return t.slice(0, 500);
    return fallback;
  }
  if (typeof payload !== 'object' || payload === null) return fallback;
  const rec = payload as Record<string, unknown>;
  if (typeof rec.messageBn === 'string' && rec.messageBn.trim()) return rec.messageBn;
  if (typeof rec.error === 'string' && rec.error.trim()) return rec.error;
  if (typeof rec.error === 'object' && rec.error !== null) {
    const inner = rec.error as Record<string, unknown>;
    if (typeof inner.message === 'string' && inner.message.trim()) return inner.message;
  }
  if (typeof rec.message === 'string' && rec.message.trim()) return rec.message;
  return fallback;
}
