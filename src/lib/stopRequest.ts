// Stop intent in a chat message — the user telling the agent to stop the
// running work, in Bengali or English. Used by App.tsx: while work is
// running, a stop message cancels the work instead of starting a new turn.
//
// Audit5 (frontend lows): SHORT IMPERATIVE ONLY. The old matcher fired on
// a stop word ANYWHERE in the message, so a long instruction that merely
// mentioned stopping/cancelling ("add a cancel button to the checkout
// page", "বন্ধ করার বাটন যোগ করো", a spec describing a stop feature)
// cancelled the running build instead of being treated as work. Now the
// whole message must be a short imperative: at most 6 tokens, every token
// a stop-verb / object / filler word from the allowlist below, and a real
// imperative stop verb present (stop / cancel / থামো / বন্ধ করো /
// bondho koro …). Anything with a content word outside the allowlist
// (button, make, add, বাটন, বানাও, …) is an instruction, not a stop —
// the Stop button / bare Send still stops work for anything longer.
//
// Bengali matches the imperative verb forms only (থামো / থামাও / থামুন /
// বন্ধ করো / বন্ধ কর / বন্ধ করুন): nominal forms (থামার, বন্ধ করার)
// name a feature, not a command, and never match. English matches the
// bare imperative (stop / cancel): "stopwatch", "non-stop", "stopped"
// and "stopping" do not count.
const STOP_FILLER_TOKENS = new Set([
  'please', 'pls', 'ok', 'okay', 'hey', 'now', 'just', 'the', 'this',
  'that', 'it', 'all', 'everything', 'other', 'one', 'work', 'build',
  'building', 'running', 'task', 'job', 'agent', 'website', 'site',
  'app', 'chat', 'turn', 'process', 'code', 'coding', 'generation',
  'response', 'reply', 'stop', 'cancel', 'koro', 'kor', 'korben',
  'kaj', 'kajta', 'eta', 'ekhon', 'bondho', 'thamo', 'thamao', 'sob',
  'কাজ', 'কাজটা', 'এটা', 'এখন', 'এখনই', 'প্লিজ', 'না', 'আরে', 'সব',
  'বিল্ড', 'ওয়েবসাইট', 'অ্যাপ', 'চ্যাট', 'টার্ন', 'বন্ধ', 'করো', 'কর',
  'করুন', 'থামো', 'থামাও', 'থামুন', 'থাম',
]);

function hasImperativeStopVerb(tokens: string[]): boolean {
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === 'stop' || tok === 'cancel' || tok === 'bondho'
      || tok === 'thamo' || tok === 'thamao'
      || tok === 'থামো' || tok === 'থামাও' || tok === 'থামুন' || tok === 'থাম') {
      return true;
    }
    // বন্ধ needs its imperative verb: বন্ধ করো / বন্ধ কর / বন্ধ করুন.
    // Bare বন্ধ ("বন্ধ বাটন" = a close button) is a noun phrase.
    if (tok === 'বন্ধ') {
      const next = tokens[i + 1];
      if (next === 'করো' || next === 'কর' || next === 'করুন') return true;
    }
  }
  return false;
}

export function isStopRequest(text: string): boolean {
  const t = (text || '').trim().toLowerCase();
  if (!t) return false;
  // R2-P2-S27-L7: strip NEGATED stop phrases first — "don't stop, keep
  // going" / "বন্ধ করো না, চালিয়ে যাও" ask to CONTINUE, and matching
  // them cancelled the running build. Only the negated phrase is
  // removed, so "stop, don't cancel the other one" still stops, and
  // "না, বন্ধ করো" (no — stop it) still matches: Bengali negation
  // follows the verb, English negation precedes it.
  const cleaned = t
    // R2-P3-S27-L9: allow intervening adverbs/phrases between the
    // English negator and the verb ("never ever stop", "don't you
    // dare stop") — requiring them adjacent cancelled the build.
    .replace(/\b(?:don't|dont|do not|never)(?:\s+(?:ever|even|just|really|please|you\s+dare))*\s+(?:stop|stopped|stopping|cancel|cancelled|canceled|cancelling|canceling)\b/g, ' ')
    // R2-P3-S27-L9: Bengali auxiliary negations ("বন্ধ করা যাবে না" =
    // must not stop, "বন্ধ করা উচিত না", "থামা যাবে না") — the plain
    // pattern required না within one word of বন্ধ.
    .replace(/(?:কাজ\s+)?বন্ধ\s+(?:করা|করলে|করতে|করার)\s+(?:যাবে|উচিত|হবে|চলবে)\s+(?:না|নয়)(?=\s|$|[।.!?,])/g, ' ')
    .replace(/থাম\S*\s+(?:যাবে|উচিত|হবে|চলবে)\s+(?:না|নয়)(?=\s|$|[।.!?,])/g, ' ')
    .replace(/(?:কাজ\s+)?বন্ধ(?:\s+\S+)?\s+না(?=\s|$|[।.!?,])/g, ' ')
    .replace(/থাম\S*\s+না(?=\s|$|[।.!?,])/g, ' ')
    .replace(/\b(?:stop|cancel)\s+(?:(?:koro|kor|korben|kore)\s+)?na\b/g, ' ')
    // Banglish negation: "bondho koro na" / "thamo na" = don't stop.
    .replace(/\b(?:bondho|thamo|thamao)\s+(?:(?:koro|kor|korben)\s+)?na\b/g, ' ');
  const tokens = cleaned
    .split(/\s+/)
    .map((tok) => tok.replace(/^[।.!?,;:"'()[\]{}<>|/\\*_~`#@+=–—-]+|[।.!?,;:"'()[\]{}<>|/\\*_~`#@+=–—-]+$/g, ''))
    .filter((tok) => tok.length > 0 && /[\p{L}\p{N}]/u.test(tok));
  // Short imperative only: a stop command is a handful of words, and
  // every word in it must be a stop-verb/object/filler. One content
  // word outside the allowlist makes it an instruction mentioning
  // stopping, not a stop.
  if (tokens.length === 0 || tokens.length > 6) return false;
  if (!tokens.every((tok) => STOP_FILLER_TOKENS.has(tok))) return false;
  return hasImperativeStopVerb(tokens);
}
