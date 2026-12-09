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
  if (t.includes('থাম') || t.includes('বন্ধ কর') || t.includes('কাজ বন্ধ')) return true;
  return /(?<![A-Za-z0-9-])(stop|stopped|stopping|cancel|cancelled|canceled|cancelling|canceling)(?![A-Za-z0-9-])/i.test(t);
}
