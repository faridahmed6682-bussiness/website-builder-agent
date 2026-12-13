// ⚠️ STUB — sibling slice S3 owns the real implementation of this
// module (per-pairing/IP/uid daily caps, burst, concurrency, global
// budgets, awake-hours, circuit breaker — R04). This minimal stub
// exists ONLY so slice S1 compiles and its tests run before S3 lands.
//
// It is FAIL-CLOSED by design: freeTierEnabled() is false and every
// admission is refused, so merging S1 without S3 leaves the free tier
// inert (keyless visitors keep today's NO_PROVIDER_KEYS behaviour)
// rather than uncapped on the shared server token. Integration must
// replace this file wholesale with S3's version; do not build on it.
//
// Contract (agreed interface, S1 codes against exactly this):
//   admitFreeTurn({ pairingId, ip, uid, isBuild })
//     -> { ok: boolean, reason?: string, messageBn?: string }
//   recordFreeTurnUsage({ pairingId, ip, uid, tokens })
//   freeTierEnabled(): boolean

export interface FreeTurnAdmissionInput {
  pairingId: string | null;
  ip: string | null;
  uid: string | null;
  isBuild: boolean;
}

export interface FreeTurnAdmission {
  ok: boolean;
  reason?: string;
  messageBn?: string;
}

export interface FreeTurnUsageInput {
  pairingId: string | null;
  ip: string | null;
  uid: string | null;
  tokens: number;
}

export function freeTierEnabled(): boolean {
  return false;
}

export async function admitFreeTurn(
  _input: FreeTurnAdmissionInput,
): Promise<FreeTurnAdmission> {
  return {
    ok: false,
    reason: 'caps-not-integrated',
    messageBn:
      '⚠️ ফ্রি সার্ভিস এখন সাময়িকভাবে বন্ধ আছে। কিছুক্ষণ পর আবার চেষ্টা করুন, অথবা Keys ট্যাবে নিজের ফ্রি API key যোগ করে এখনই চালিয়ে যান — তাহলে কোনো সীমা থাকবে না।',
  };
}

export async function recordFreeTurnUsage(_input: FreeTurnUsageInput): Promise<void> {
  // No-op in the stub: nothing was admitted, so nothing to record.
}
