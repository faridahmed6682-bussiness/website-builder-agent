// Test-only stub for src/lib/useGoogleAuth's getFreshGoogleIdToken,
// used by test-token-turn-identity.ts via token-turn-identity-loader.mjs.
//
// Returns a fixed fake token so the test can assert the exact
// `Authorization: Bearer <token>` header chatWithAI sends; returns
// undefined when TOKEN_TEST_SIGNED_OUT=1 so the same test can assert
// the signed-out POST carries no Authorization header. The token is a
// test fixture, never a real credential. Not a test file itself (no
// `test-` prefix) so the suite runner never executes it standalone.

export async function getFreshGoogleIdToken(): Promise<string | undefined> {
  if (process.env.TOKEN_TEST_SIGNED_OUT === '1') return undefined;
  return 'fake-id-token-abc-123';
}

export async function getFreshGoogleIdTokenWithUid(): Promise<{ uid: string; token: string } | undefined> {
  const token = await getFreshGoogleIdToken();
  return token ? { uid: 'token-test-uid', token } : undefined;
}
