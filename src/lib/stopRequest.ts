// Stop intent in a chat message — the user telling the agent to stop the
// running work, in Bengali or English (case-insensitive, surrounding
// words allowed). Used by App.tsx: while work is running, a stop message
// cancels the work instead of starting a new turn.
//
// Bengali matches on the word root, so থামো / থামাও / থামুন and
// বন্ধ করো / বন্ধ কর / কাজ বন্ধ করো all match. English matches on whole
// words (stop, stopped, stopping, cancel, cancelled, canceling) so
// "stopwatch" and "nonstop" do not count, but "stop", "stop the work",
// "stop running" and "cancel" do. Hyphenated "non-stop" does not count
// either: a hyphen is a non-word character, so \b alone would match
// the "stop" inside it — the lookarounds below exclude hyphen-adjacent
// matches as well.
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
    .replace(/\b(?:stop|cancel)\s+(?:(?:koro|kor|korben|kore)\s+)?na\b/g, ' ');
  if (cleaned.includes('থাম') || cleaned.includes('বন্ধ কর') || cleaned.includes('কাজ বন্ধ')) return true;
  return /(?<![A-Za-z0-9-])(stop|stopped|stopping|cancel|cancelled|canceled|cancelling|canceling)(?![A-Za-z0-9-])/i.test(cleaned);
}
