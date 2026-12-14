// C06-M7: per-turn explicit-ask gate for money-movement / destructive
// MCP tools (Stripe money, Supabase destructive), same matcher shape
// as the Railway destructive gate: the USER's own message this turn
// must contain an imperative clause naming the action. Fail-closed:
// no message, a question/report/negation, or ambiguous wording refuse.
// Prompt-injected content (repo file, issue body, web result) is never
// ctx.userMessage, so it cannot arm this gate.
const SPECS: Record<string, { verbs: string; noun: RegExp; bn: RegExp }> = {
  send_money: { verbs: 'send|pay|transfer', noun: /(?:\b(?:money|payment|funds?|dollars?|usd|tk|taka)\b|৳|\$)/i, bn: /(টাকা|পেমেন্ট|অর্থ)[^।.]{0,30}(পাঠাও|পাঠিয়ে\s*দাও|দিয়ে\s*দাও|পাঠান)/ },
  transfer_money: { verbs: 'transfer|send|move', noun: /\b(money|funds?|balance|payment|dollars?|usd)/i, bn: /(টাকা|ফান্ড|ব্যালেন্স)[^।.]{0,30}(ট্রান্সফার|পাঠাও|পাঠিয়ে\s*দাও)/ },
  setup_recipient: { verbs: 'set\\s*up|setup|add|create|register', noun: /\b(recipient|payee|beneficiary)/i, bn: /(রিসিপিয়েন্ট|প্রাপক)[^।.]{0,30}(সেটআপ|যোগ|তৈরি)\s*(করো|করুন|করে\s*দাও)/ },
  convert_currency: { verbs: 'convert|exchange', noun: /\b(currency|usd|eur|bdt|taka|dollars?|money)/i, bn: /(কারেন্সি|মুদ্রা|টাকা|ডলার)[^।.]{0,30}(কনভার্ট|রূপান্তর|বদলে)\s*(করো|করুন|দাও)?/ },
  atlas_company_formation: { verbs: 'form|incorporate|register|create', noun: /\b(company|atlas|incorporation|llc)/i, bn: /(কোম্পানি)[^।.]{0,30}(তৈরি|গঠন|রেজিস্টার)\s*(করো|করুন|করে\s*দাও)/ },
  delete_branch: { verbs: 'delete|remove|drop', noun: /\bbranch(es)?\b/i, bn: /(ব্রাঞ্চ)[^।.]{0,30}(ডিলিট|মুছে|সরিয়ে)\s*(করো|করুন|ফেলো|দাও)/ },
  pause_project: { verbs: 'pause|stop|suspend', noun: /\bproject\b/i, bn: /(প্রজেক্ট|প্রকল্প)[^।.]{0,30}(পজ|বন্ধ|স্থগিত)\s*(করো|করুন|করে\s*দাও)/ },
  reset_branch: { verbs: 'reset|wipe|restore', noun: /\bbranch(es)?\b/i, bn: /(ব্রাঞ্চ)[^।.]{0,30}(রিসেট|মুছে)\s*(করো|করুন|ফেলো|দাও)/ },
  merge_branch: { verbs: 'merge', noun: /\bbranch(es)?\b/i, bn: /(ব্রাঞ্চ)[^।.]{0,30}(মার্জ)\s*(করো|করুন|করে\s*দাও)/ },
  execute_sql: { verbs: 'run|execute|apply', noun: /\b(sql|query|migration|drop|delete|truncate)\b/i, bn: /(এসকিউএল|sql|কোয়েরি|মাইগ্রেশন)[^।.]{0,30}(চালাও|রান|এক্সিকিউট)\s*(করো|করুন)?/i },
  apply_migration: { verbs: 'apply|run|execute', noun: /\bmigration\b/i, bn: /(মাইগ্রেশন)[^।.]{0,30}(চালাও|অ্যাপ্লাই|রান)\s*(করো|করুন)?/ },
};
const PREFIX = /^(please|now|then|just|ok|okay|so|and|kindly|go\s+ahead\s+and|go\s+and|let'?s|i\s+want\s+you\s+to|i\s+need\s+you\s+to|i\s+want\s+to|i\s+need\s+to|you\s+should|you\s+must|can\s+you|could\s+you|would\s+you|will\s+you)\b[\s,]*/i;
const BN_NEGATIVE = /(করো\s*না|করবেন\s*না|কোরো\s*না|পাঠাও\s*না|পাঠিও\s*না|দিও\s*না|ফেলো\s*না)/;
const BN_QUESTION = /উচিত|করলে|কী\s*হবে|কি\s*হবে|হবে\s*কি|কীভাবে|কিভাবে|করা\s*যায়|করবো\s*কি|করব\s*কি|কেন\s/;

function clauseArms(clause: string, tool: string): boolean {
  const spec = SPECS[tool];
  if (!spec) return false;
  if (BN_NEGATIVE.test(clause) || BN_QUESTION.test(clause)) return false;
  if (spec.bn.test(clause)) return true;
  let c = clause.trim();
  const lower = c.toLowerCase();
  if (/^(how|what|why|when|where|who|which|should|shall|is|are|was|were|do|does|did|can\s+i|could\s+i|may\s+i)\b/.test(lower)) return false;
  if (/\bhow\s+(to|does|do|can|could)\b|\bwhat\s+happens\b|\bshould\s+(i|we)\b/.test(lower)) return false;
  const beforeVerb = c.split(new RegExp(`\\b(${spec.verbs})\\b`, 'i'))[0] ?? '';
  if (/\b(don't|do\s+not|dont|never|not|stop)\b[^.]{0,30}$/i.test(beforeVerb)) return false;
  for (let i = 0; i < 3; i += 1) {
    const stripped = c.replace(PREFIX, '');
    if (stripped === c) break;
    c = stripped.trim();
  }
  const verbMatch = new RegExp(`^(${spec.verbs})\\b`, 'i').exec(c);
  if (!verbMatch) return false;
  return spec.noun.test(c.slice(verbMatch[0].length).slice(0, 80));
}

export function isDestructiveMcpExplicitlyRequested(
  userMessage: string | null | undefined,
  toolName: string,
): boolean {
  const msg = (userMessage || '').trim()
    .replace(/\bnever\s*mind\b/gi, '')
    .replace(/\bdon't\s+worry\b/gi, '');
  const tool = (toolName || '').trim();
  if (!msg || !SPECS[tool]) return false;
  return msg.split(/[.!?।\n;,]+|\s+(?:and|then|but)\s+/i)
    .map((c) => c.trim()).filter(Boolean)
    .some((clause) => clauseArms(clause, tool));
}

/** Destructive SQL detection for execute_sql / apply_migration args. */
export function sqlLooksDestructive(sql: unknown): boolean {
  if (typeof sql !== 'string') return false;
  const stripped = sql
    .replace(/--.*$/gm, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''")
    .toLowerCase();
  if (/\b(drop\s+(table|database|schema|index|view|function|policy|role|extension)|truncate|delete\s+from|revoke)\b/.test(stripped)) return true;
  if (/\balter\s+table\b[^;]*\bdrop\b/.test(stripped)) return true;
  // UPDATE without WHERE rewrites every row.
  for (const stmt of stripped.split(';')) {
    if (/\bupdate\b/.test(stmt) && /\bset\b/.test(stmt) && !/\bwhere\b/.test(stmt)) return true;
  }
  return false;
}
