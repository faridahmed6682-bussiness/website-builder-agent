// Shared operator env provider-key parsing (Pass1 A02-M14).
// One parser for router, modelChain and orchestrator: trim,
// strip one pair of surrounding quotes, singular + plural names,
// dedupe by value. Values are never logged here.
export type EnvKeyProvider = 'gemini' | 'groq' | 'openrouter';

export function cleanEnvKeyValue(raw: string | undefined | null): string {
  let v = (raw || '').trim();
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
    v = v.slice(1, -1).trim();
  }
  return v;
}

export function parseEnvKeyList(value: string | undefined | null): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of (value || '').split(',')) {
    const clean = cleanEnvKeyValue(part);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

const ENV_NAMES: Record<EnvKeyProvider, [string, string]> = {
  gemini: ['GEMINI_API_KEYS', 'GEMINI_API_KEY'],
  groq: ['GROQ_API_KEYS', 'GROQ_API_KEY'],
  openrouter: ['OPENROUTER_API_KEYS', 'OPENROUTER_API_KEY'],
};

export function envProviderKeys(
  provider: EnvKeyProvider,
  env: Record<string, string | undefined> = process.env,
): string[] {
  const [plural, singular] = ENV_NAMES[provider];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const k of [...parseEnvKeyList(env[plural]), ...parseEnvKeyList(env[singular])]) {
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(k);
  }
  return out;
}

export function hasEnvProviderKey(
  provider: EnvKeyProvider,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return envProviderKeys(provider, env).length > 0;
}
