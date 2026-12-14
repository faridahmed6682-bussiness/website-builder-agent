// Google APIs via OAuth 2.0 refresh-token flow (Gmail / Calendar / Drive / Docs).
// Port of Nexus-ai6 GoogleAuthManager.kt — Android Credential Manager is
// replaced by env vars: GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET,
// GOOGLE_OAUTH_REFRESH_TOKEN (obtained once via Google's OAuth playground or
// a one-time consent flow; never in code). Scopes: gmail.modify, calendar.events,
// drive.file (app-created files only), documents, email, profile.
// Every function returns a clean "not configured" error when the env vars
// are missing — the tools are never registered dead.
import { readCappedBodyText } from './cappedBody.ts';
import { scrubKeyMaterial } from './keyScrub.ts';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
/** R2-P2-S20-L7: cap Google response bodies while streaming. */
const GOOGLE_MAX_BODY_BYTES = 5_000_000;
/** R2-P2-S20-L7: model-supplied counts are clamped to this range. */
function clampCount(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(25, Math.max(1, Math.floor(value)));
}
/** Bounded-parallel map (R2-P2-S20-L7): Gmail metadata was fetched
 * strictly sequentially — 25 messages meant 25 serial round trips. */
async function mapBounded<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}
/** Escape a value for a Drive `q` string literal (R2-P2-S20-L8:
 * backslashes must be escaped before quotes, or a name containing
 * `\` breaks the query). */
function driveQueryEscape(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/** Minimal shapes of the Google API responses this file reads. */
interface TokenResponse {
  access_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

interface GmailMessageRef {
  id: string;
}

interface GmailMessageList {
  messages?: GmailMessageRef[];
}

interface GmailHeader {
  name?: string;
  value?: string;
}

interface GmailMessage {
  payload?: { headers?: GmailHeader[] };
  snippet?: string;
}

interface GmailSendResponse {
  id?: string;
}

interface CalendarEvent {
  summary?: string;
  start?: { dateTime?: string; date?: string };
  htmlLink?: string;
  id?: string;
}

interface CalendarEventList {
  items?: CalendarEvent[];
}

interface DriveFile {
  id: string;
  name: string;
}

interface DriveFileList {
  files?: DriveFile[];
}

interface DocsDocument {
  documentId?: string;
}

interface DocsParagraphElement {
  textRun?: { content?: string };
}

interface DocsStructuralElement {
  paragraph?: { elements?: DocsParagraphElement[] };
}

interface DocsDocumentFull {
  body?: { content?: DocsStructuralElement[] };
}

let cachedAccessToken: { token: string; expiresAt: number } | null = null;

function isGoogleConfigured(): boolean {
  return Boolean(
    process.env.GOOGLE_OAUTH_CLIENT_ID &&
      process.env.GOOGLE_OAUTH_CLIENT_SECRET &&
      process.env.GOOGLE_OAUTH_REFRESH_TOKEN,
  );
}

export function googleConfigError(): string {
  return 'Google is not connected. Set GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET and GOOGLE_OAUTH_REFRESH_TOKEN (see README — one-time OAuth setup), then retry.';
}

async function getAccessToken(): Promise<string> {
  if (!isGoogleConfigured()) throw new Error(googleConfigError());
  if (cachedAccessToken && cachedAccessToken.expiresAt > Date.now() + 60000) {
    return cachedAccessToken.token;
  }
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    redirect: 'error', // Pass3 C17-L4
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_OAUTH_CLIENT_ID || '',
      client_secret: process.env.GOOGLE_OAUTH_CLIENT_SECRET || '',
      refresh_token: process.env.GOOGLE_OAUTH_REFRESH_TOKEN || '',
      grant_type: 'refresh_token',
    }),
    // R-MED-4: a hung token refresh used to block the call forever.
    signal: AbortSignal.timeout(30000),
  });
  // L4 (audit slice 20): a non-JSON error body (HTML error page, empty
  // body) used to make res.json() throw a raw SyntaxError before the
  // check below could produce the actionable "token refresh failed"
  // error. Parse defensively and throw the intended error instead.
  let body: TokenResponse;
  try {
    const { text: tokenText, truncated: tokenTruncated } = await readCappedBodyText(res, 65536);
    if (tokenTruncated) throw new Error('token response too large');
    body = JSON.parse(tokenText) as TokenResponse;
  } catch {
    cachedAccessToken = null;
    throw new Error(`Google token refresh failed: token endpoint returned a non-JSON response (HTTP ${String(res.status)})`);
  }
  if (!res.ok || !body.access_token) {
    cachedAccessToken = null;
    throw new Error(`Google token refresh failed: ${body.error_description || body.error || `HTTP ${String(res.status)}`}`);
  }
  cachedAccessToken = {
    token: body.access_token,
    expiresAt: Date.now() + (body.expires_in || 3600) * 1000,
  };
  return body.access_token;
}

async function googleFetch<T = unknown>(url: string, opts: RequestInit = {}, _retried = false): Promise<T> {
  const token = await getAccessToken();
  // Merge caller headers over the defaults. (Spreading opts.headers directly
  // is a type error: HeadersInit may be an array of pairs.)
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
  if (opts.headers) {
    new Headers(opts.headers).forEach((value, key) => {
      headers[key] = value;
    });
  }
  const res = await fetch(url, {
    ...opts,
    redirect: 'error', // Pass3 C17-L4: Bearer leg, fixed Google hosts
    headers,
    // R-MED-4: a hung Google API call used to block the tool forever.
    signal: AbortSignal.timeout(30000),
  });
  // R2-P2-S20-L7: stream with a running cap — `res.text()` buffered
  // the whole Drive/Docs/Gmail payload before any slice ran.
  const { text, truncated } = await readCappedBodyText(res, GOOGLE_MAX_BODY_BYTES);
  if (truncated) {
    throw new Error(`Google API response too large (over ${String(GOOGLE_MAX_BODY_BYTES)} bytes): ${url.split('?')[0]}`);
  }
  let body: unknown = text;
  try { body = JSON.parse(text); } catch { /* plain text */ }
  // R-MED-4: a 401 means the cached token is stale (revoked/expired) —
  // clear it and retry once with a fresh token instead of failing.
  if (res.status === 401 && !_retried) {
    cachedAccessToken = null;
    return googleFetch(url, opts, true);
  }
  if (!res.ok) {
    throw new Error(`Google API error (HTTP ${String(res.status)}): ${scrubKeyMaterial(text).slice(0, 200)}`);
  }
  return body as T;
}

export { isGoogleConfigured };

function base64url(input: string): string {
  return Buffer.from(input, 'utf-8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Shared recipient validator (R2-P2-S20-L6): gmailDraft never
 * applied gmailSend's address regex, so a multi-recipient or garbage
 * `to` reached the API. CR/LF keeps its own loud message. */
function validateRecipient(to: string): void {
  if (/[\r\n]/.test(to)) throw new Error('Invalid recipient email: header line break in address.');
  if (!/^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/.test(to)) throw new Error(`Invalid recipient email: ${to}`);
}

/** RFC 2047 encoded-word subject (R2-P2-S20-L6): a raw UTF-8 Bengali
 * subject is not a valid RFC 5322 header value and arrives mojibake.
 * Non-ASCII subjects are B-encoded in <=45-byte chunks (each encoded
 * word <=75 chars), folded with CRLF+space; long ASCII subjects fold
 * at spaces. */
function encodeSubjectHeader(subject: string): string {
  if (/^[ -~]*$/.test(subject)) {
    if (subject.length <= 69) return subject;
    const words = subject.split(' ');
    const lines: string[] = [];
    let line = '';
    for (const w of words) {
      if (line && line.length + 1 + w.length > 69) { lines.push(line); line = w; }
      else line = line ? `${line} ${w}` : w;
    }
    if (line) lines.push(line);
    return lines.join('\r\n ');
  }
  const bytes = Buffer.from(subject, 'utf-8');
  const words: string[] = [];
  let start = 0;
  while (start < bytes.length) {
    let end = Math.min(start + 45, bytes.length);
    // Never split a multi-byte UTF-8 sequence across encoded words.
    while (end > start && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end -= 1;
    words.push(`=?UTF-8?B?${bytes.subarray(start, end).toString('base64')}?=`);
    start = end;
  }
  return words.join('\r\n ');
}

function rfc822(to: string, subject: string, body: string): string {
  // R2-P1-S20-M2: the subject is interpolated raw into the header
  // block — a CR/LF in it injects arbitrary headers (Bcc:/Cc:). The
  // subject comes from the model (user request or content pulled in
  // from browsed pages), so this is reachable by indirect prompt
  // injection, not only by the user typing a newline. Reject it
  // loudly instead of silently rewriting, so the attempt is visible.
  // `to` gets the same guard — gmailDraft never validated it (gmailSend
  // does, via its regex). The body is safe: it sits after the blank line.
  if (/[\r\n]/.test(to)) throw new Error('Invalid recipient email: header line break in address.');
  if (/[\r\n]/.test(subject)) throw new Error('Invalid subject: header line break in subject.');
  return `To: ${to}\r\nSubject: ${encodeSubjectHeader(subject)}\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n${body}`;
}

// --- Gmail -----------------------------------------------------------------
/** R2-P3-S20-L7: per-message metadata failures degrade to a
 * placeholder line — one bad message id used to fail the entire
 * list/search with no partial results. */
async function gmailLines(messages: GmailMessageRef[], includeSnippet: boolean): Promise<string[]> {
  return mapBounded(messages, 5, async (m) => {
    try {
      const full = await googleFetch<GmailMessage>(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(m.id)}?format=metadata&metadataHeaders=Subject&metadataHeaders=From`,
      );
      const headers = full.payload?.headers ?? [];
      const get = (n: string) => headers.find((h) => h.name?.toLowerCase() === n.toLowerCase())?.value || '';
      const snippet = includeSnippet && full.snippet ? `\n  ${full.snippet.slice(0, 120)}` : '';
      return `• ${get('Subject') || '(no subject)'} — ${get('From') || ''}${snippet}`;
    } catch (err) {
      return `• (could not load message ${m.id}: ${err instanceof Error ? err.message : String(err)})`;
    }
  });
}

export async function gmailList(maxResults = 5): Promise<string> {
  const count = clampCount(maxResults, 5);
  const list = await googleFetch<GmailMessageList>(
    `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=${String(count)}`,
  );
  const messages = list.messages ?? [];
  if (!messages.length) return 'Inbox is empty.';
  const lines = await gmailLines(messages.slice(0, count), true);
  return lines.join('\n');
}

export async function gmailSearch(query: string, maxResults = 5): Promise<string> {
  const count = clampCount(maxResults, 5);
  const list = await googleFetch<GmailMessageList>(
    `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${encodeURIComponent(query)}&maxResults=${String(count)}`,
  );
  const messages = list.messages ?? [];
  if (!messages.length) return `No messages found for "${query}".`;
  const lines = await gmailLines(messages.slice(0, count), false);
  return lines.join('\n');
}

export async function gmailSend(to: string, subject: string, body: string): Promise<string> {
  validateRecipient(to);
  const raw = base64url(rfc822(to, subject, body));
  const sent = await googleFetch<GmailSendResponse>('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    body: JSON.stringify({ raw }),
  });
  // L5 (audit slice 20): GmailSendResponse.id is optional — the old
  // `String(sent.id)` printed "message id: undefined" when the
  // provider omitted it. Omit the id clause instead.
  return sent.id ? `Email sent to ${to} (message id: ${sent.id}).` : `Email sent to ${to}.`;
}

export async function gmailDraft(to: string, subject: string, body: string): Promise<string> {
  validateRecipient(to);
  const raw = base64url(rfc822(to, subject, body));
  const draft = await googleFetch<GmailSendResponse>('https://gmail.googleapis.com/gmail/v1/users/me/drafts', {
    method: 'POST',
    body: JSON.stringify({ message: { raw } }),
  });
  return draft.id ? `Draft saved (id: ${draft.id}).` : 'Draft saved.';
}

// --- Calendar ---------------------------------------------------------------
export async function calendarList(maxResults = 5): Promise<string> {
  const now = new Date().toISOString();
  const data = await googleFetch<CalendarEventList>(
    `https://www.googleapis.com/calendar/v3/calendars/primary/events?timeMin=${encodeURIComponent(now)}&maxResults=${String(clampCount(maxResults, 5))}&singleEvents=true&orderBy=startTime`,
  );
  const items = data.items ?? [];
  if (!items.length) return 'No upcoming events.';
  return items
    .map((e) => `• ${e.summary || '(no title)'} — ${e.start?.dateTime || e.start?.date || ''}`)
    .join('\n');
}

/** The user's timezone for naive calendar datetimes (R2-P3-S20-L7).
 * A model-supplied naive local datetime (`2026-12-12T10:00:00`, the
 * natural form for this Asia/Dhaka user) was parsed in the server's
 * timezone (UTC on Render), landing the event 6 hours late. */
const CALENDAR_TIME_ZONE = 'Asia/Dhaka';

/** UTC offset (ms) of `timeZone` at the given instant, via Intl. */
function timeZoneOffsetMs(timeZone: string, at: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(at);
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value || '0');
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

interface ParsedEventTime {
  /** Google Calendar start/end object. */
  google: { dateTime: string; timeZone?: string };
  /** Absolute instant, for order validation. */
  instantMs: number;
}

/** Strict event-time parse (R2-P3-S20-L7): components are validated
 * by round-trip (overflow dates like 2026-02-30 are rejected, not
 * silently normalised by Date); a naive datetime is sent with an
 * explicit timeZone instead of being read as server time. */
function parseEventTime(value: string, label: string): ParsedEventTime {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/
    .exec((value || '').trim());
  if (!m) throw new Error(`Invalid event ${label} date: ${value}`);
  const [, y, mo, d, hh = '0', mm = '0', ss = '0', offset] = m;
  const [year, month, day, hour, minute, second] = [y, mo, d, hh, mm, ss].map(Number);
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second);
  const roundTrip = new Date(utcMs);
  if (
    roundTrip.getUTCFullYear() !== year || roundTrip.getUTCMonth() !== month - 1
    || roundTrip.getUTCDate() !== day || roundTrip.getUTCHours() !== hour
    || roundTrip.getUTCMinutes() !== minute || roundTrip.getUTCSeconds() !== second
  ) {
    throw new Error(`Invalid event ${label} date: ${value}`);
  }
  if (offset) {
    const parsed = new Date(value.trim().replace(' ', 'T'));
    if (Number.isNaN(parsed.getTime())) throw new Error(`Invalid event ${label} date: ${value}`);
    return { google: { dateTime: parsed.toISOString() }, instantMs: parsed.getTime() };
  }
  const naive = `${y}-${mo}-${d}T${hh.padStart(2, '0')}:${mm.padStart(2, '0')}:${ss.padStart(2, '0')}`;
  const instantMs = utcMs - timeZoneOffsetMs(CALENDAR_TIME_ZONE, new Date(utcMs));
  return { google: { dateTime: naive, timeZone: CALENDAR_TIME_ZONE }, instantMs };
}

export async function calendarCreate(title: string, start: string, end: string): Promise<string> {
  // R2-P2-S20-L8: validate dates/order up front (an unparseable date
  // used to throw a raw RangeError) and never print `undefined`.
  const startTime = parseEventTime(start, 'start');
  const endTime = parseEventTime(end, 'end');
  if (endTime.instantMs <= startTime.instantMs) throw new Error('Event end must be after its start.');
  const event = await googleFetch<CalendarEvent>('https://www.googleapis.com/calendar/v3/calendars/primary/events', {
    method: 'POST',
    body: JSON.stringify({
      summary: title,
      start: startTime.google,
      end: endTime.google,
    }),
  });
  const link = event.htmlLink || event.id;
  return `Event created: "${event.summary || title}"${link ? ` — ${link}` : ''}`;
}

// --- Drive / Docs ------------------------------------------------------------
export async function driveList(query = '', pageSize = 10): Promise<string> {
  // R2-P3-S20-L7: trashed files are not results.
  const q = query ? `name contains '${driveQueryEscape(query)}' and trashed=false` : 'trashed=false';
  const data = await googleFetch<DriveFileList>(
    `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=${String(clampCount(pageSize, 10))}`,
  );
  const files = data.files ?? [];
  if (!files.length) return 'No files found (Drive scope sees only files this app created).';
  return files.map((f) => `• ${f.name} (${f.id})`).join('\n');
}

export async function docsCreate(title: string, text: string): Promise<string> {
  const doc = await googleFetch<DocsDocument>('https://docs.googleapis.com/v1/documents', {
    method: 'POST',
    body: JSON.stringify({ title }),
  });
  // R2-P2-S20-L8: never build URLs from an unchecked id
  // (`documents/undefined:batchUpdate`).
  if (!doc.documentId || typeof doc.documentId !== 'string') {
    throw new Error('Google Docs create returned no document id.');
  }
  if (text) {
    try {
      await googleFetch(`https://docs.googleapis.com/v1/documents/${encodeURIComponent(doc.documentId)}:batchUpdate`, {
        method: 'POST',
        body: JSON.stringify({
          requests: [{ insertText: { location: { index: 1 }, text } }],
        }),
      });
    } catch (err) {
      // R2-P1-S20-L6: the create and the insert are two separate calls —
      // a failed insert used to orphan an empty Doc in the user's Drive
      // (and a retry created a second one). Best-effort delete the
      // just-created doc via Drive files.delete, then rethrow the
      // original error. The delete is best-effort: its failure must not
      // mask the insert failure.
      await googleFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(doc.documentId)}`, {
        method: 'DELETE',
      }).catch(() => undefined);
      throw err;
    }
  }
  return `Created document "${title}": https://docs.google.com/document/d/${encodeURIComponent(doc.documentId)}/edit`;
}

export async function docsRead(name: string): Promise<string> {
  // R2-P2-S20-L8: filter to Google Docs (a same-named Sheet id sent
  // to the Docs API just errors), escape backslashes, and report
  // ambiguity instead of picking an arbitrary duplicate.
  // R2-P3-S20-L7: a trashed same-named Doc must not block (or be)
  // the read; pageSize is the clamp maximum and a full page is
  // reported as "at least", never as an exact count.
  const found = await googleFetch<DriveFileList>(
    `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(`name='${driveQueryEscape(name)}' and mimeType='application/vnd.google-apps.document' and trashed=false`)}&fields=files(id,name)&pageSize=25`,
  );
  const matches = found.files ?? [];
  if (!matches.length) return `No document named "${name}" found.`;
  if (matches.length > 1) {
    const countLabel = matches.length >= 25 ? `at least ${String(matches.length)}` : String(matches.length);
    return `Found ${countLabel} documents named "${name}" (${matches.map((f) => f.id).join(', ')}) — rename one so the right document can be read.`;
  }
  const file = matches[0];
  const doc = await googleFetch<DocsDocumentFull>(`https://docs.googleapis.com/v1/documents/${encodeURIComponent(file.id)}`);
  const parts: string[] = [];
  for (const el of doc.body?.content || []) {
    for (const pe of el.paragraph?.elements || []) {
      if (pe.textRun?.content) parts.push(pe.textRun.content);
    }
  }
  return parts.join('').slice(0, 3000) || '(Document is empty.)';
}
