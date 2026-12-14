/**
 * Business phase 4 tests (front-end only, multi-page business site):
 *  (a) template wiring — business entry has 7 files, no fake phone, no
 *      placeholder markers, services.json matches the seeds embedded in
 *      business.js, skill bd-business-frontend resolves.
 *  (b) deploy + sitemap lists the business pages (index as root).
 *  (c) verify_live_preview checkAllPages catches a broken business.js
 *      and a page missing SEO, and passes the good business pages.
 *  (d) business.js in node:vm with a real window.localStorage stub —
 *      enquiries (validation, WhatsApp/mailto empty-config, CSV),
 *      bookings (slots, past date, closed Friday, double-booking,
 *      cancel frees the slot, reschedule incl. own slot, reload
 *      round-trip), admin passcode (setup, check, short rejected),
 *      map-URL allowlist, share links + no-navigator fallback.
 *
 * Repo style: standalone `npx tsx server/agent/__tests__/test-business-phase.ts`,
 * node:assert, temp cwd, stubbed global fetch. Run from the repo root.
 */
import assert from 'node:assert';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

// Env is read at call time by some imported modules — set inert test values
// before the imports (same pattern as test-fresh-session-isolation.ts).
process.env.SERVER_AUTH_TOKEN = 'test-token';
process.env.GITHUB_TOKEN = 'test-token';
process.env.RENDER_API_KEY = 'test-token';
process.env.NODE_ENV = 'test';
// Pass3 C17-M2 fixture update: verify_live_preview only accepts
// loopback targets on THIS server's port (any-port loopback was a
// blind GET oracle). The stubbed preview below is served as
// localhost:8787, so declare that as the server port — the check
// itself (per-page results) is unchanged.
process.env.PORT = '8787';
// Sitemap must be skipped when no base URL is known.
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;

// Temp cwd with a real projects/ dir. chdir BEFORE importing: deployHtmlFile
// resolves paths from process.cwd() at call time.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'business-phase-'));
fs.mkdirSync(path.join(tmpDir, 'projects'), { recursive: true });
process.chdir(tmpDir);

const { deployHtmlFile } = await import('../websiteDeployer.js');
const { executeServerTool, scanForPlaceholderMarkers } = await import('../geminiService.js');
const { STATIC_TEMPLATES } = await import('../../../src/lib/templates.ts');
const { BUSINESS_JS, BUSINESS_FILES, BIZ_SERVICES, BIZ_SERVICES_JSON } = await import('../../../src/lib/businessTemplate.ts');
const { getSkillByName, matchSkillsForPrompt } = await import('../skillsRegistry.js');

// ---------------------------------------------------------------- (a)
const business = STATIC_TEMPLATES.find((t: { id: string }) => t.id === 'business');
assert.ok(business, 'business template exists');
assert.ok(Array.isArray(business.files) && business.files.length === 7, `business has 7 files, got ${String(business.files?.length)}`);
for (const f of business.files as Array<{ path: string; html: string }>) {
  assert.ok(!f.html.includes('8801700000000'), `${f.path} has no hardcoded WhatsApp number`);
  assert.ok(!f.html.includes('০১৭০০-০০০০০০'), `${f.path} has no fake phone`);
  assert.deepEqual(scanForPlaceholderMarkers(f.html), [], `${f.path} has no placeholder markers`);
}
const servicesJson = JSON.parse(BIZ_SERVICES_JSON) as Array<{ id: string }>;
assert.equal(servicesJson.length, 6, 'services.json carries the 6 seed services');
assert.deepEqual(
  servicesJson.map((s) => s.id),
  (BIZ_SERVICES as Array<{ id: string }>).map((s) => s.id),
  'services.json ids match the TS seed list',
);
const skill = getSkillByName('bd-business-frontend');
assert.ok(skill && skill.name === 'bd-business-frontend', 'bd-business-frontend skill resolves');
const matched = matchSkillsForPrompt('সেলুনের বুকিং সাইট বানাও');
assert.ok(matched.some((s: { name: string }) => s.name === 'bd-business-frontend'), 'booking prompt matches the business skill');
// R1 L4: the skill text must name the hosts the code allowlist accepts.
assert.ok(skill.instructions.includes('www.google.com/maps/embed'), 'L4 (R1): business skill names the www.google.com embed host');
assert.ok(!skill.instructions.includes('(google.com/maps/embed'), 'L4 (R1): skill no longer shows a bare-google.com embed URL the code rejects');
console.log('(a) business template wiring + skill: OK');

// ---------------------------------------------------------------- (b)
const sessionId = 'sess-biz-test';
const sessionDir = path.join(tmpDir, 'projects', sessionId);
fs.mkdirSync(sessionDir, { recursive: true });
const bizFiles = BUSINESS_FILES as Array<{ path: string; html: string }>;
const baseUrl = 'https://example.com';
for (const f of bizFiles.filter((x) => x.path.endsWith('.html'))) {
  const res = await deployHtmlFile(f.html, sessionId, f.path, { baseUrl });
  assert.ok(res.success, `deploy ${f.path}`);
}
const sitemap = fs.readFileSync(path.join(sessionDir, 'sitemap.xml'), 'utf-8');
// R1 S04 F-05: index.html is listed as the SESSION-scoped root URL, not the site root.
assert.ok(sitemap.includes('<loc>https://example.com/projects/sess-biz-test/</loc>'), 'sitemap lists index as session root');
for (const page of ['contact.html']) {
  assert.ok(sitemap.includes(`<loc>https://example.com/projects/sess-biz-test/${page}</loc>`), `sitemap lists ${page} under the session`);
}
// H27 (A20): private/transactional pages stay out of the sitemap…
for (const page of ['booking.html', 'booking-success.html', 'admin.html']) {
  assert.ok(!sitemap.includes(`<loc>https://example.com/projects/sess-biz-test/${page}</loc>`), `sitemap must NOT list ${page}`);
}
const robots = fs.readFileSync(path.join(sessionDir, 'robots.txt'), 'utf-8');
for (const page of ['booking.html', 'booking-success.html', 'admin.html']) {
  // R4 L4: the session robots.txt Disallow lines are session-scoped.
  assert.ok(robots.includes(`Disallow: /projects/sess-biz-test/${page}`), `robots.txt disallows ${page}`);
}
assert.ok(fs.existsSync(path.join(sessionDir, 'robots.txt')), 'robots.txt written');
// R3 L3: the booking date input gets min=today on load, like the salon
// starter — past dates are not offered in the picker.
const bookingFile = bizFiles.find((f) => f.path === 'booking.html');
assert.ok(bookingFile, 'booking.html in BUSINESS_FILES');
assert.ok(bookingFile.html.includes("getElementById('bookDate')"), 'R3 L3: booking page wires the date input');
assert.ok(bookingFile.html.includes('_bookDateEl.min'), 'R3 L3: booking date input gets min=today');
// Negative: no baseUrl -> no sitemap.
const noUrlSession = 'sess-biz-nourl';
const noUrlDir = path.join(tmpDir, 'projects', noUrlSession);
fs.mkdirSync(noUrlDir, { recursive: true });
const indexFile = bizFiles.find((f) => f.path === 'index.html');
assert.ok(indexFile, 'index.html in BUSINESS_FILES');
const noUrlRes = await deployHtmlFile(indexFile.html, noUrlSession, 'index.html');
assert.ok(noUrlRes.success, 'no-baseUrl index deploys');
assert.ok(!fs.existsSync(path.join(noUrlDir, 'sitemap.xml')), 'no sitemap without a base URL');
console.log('(b) deploy + sitemap: OK');

// ---------------------------------------------------------------- (c)
// checkPreviewPage uses the GLOBAL fetch, so stub it: serve the temp
// session dir for any /projects/sess-biz-test/* URL, 404 otherwise.
const originalFetch = globalThis.fetch;
const fetchStub = (url: string | URL): Promise<Response> => {
  const u = new URL(String(url));
  const rel = u.pathname.replace(/^\/projects\/sess-biz-test\//, '');
  const file = path.join(sessionDir, rel);
  if (rel !== u.pathname && fs.existsSync(file) && fs.statSync(file).isFile()) {
    // H18: realistic content-types (real static serving sends these).
    const ct = rel.endsWith('.html') ? 'text/html' : rel.endsWith('.js') ? 'text/javascript' : rel.endsWith('.css') ? 'text/css' : /\.(png|jpe?g)$/i.test(rel) ? 'image/png' : 'text/plain';
    return Promise.resolve(new Response(fs.readFileSync(file), { status: 200, headers: { 'content-type': ct } }));
  }
  return Promise.resolve(new Response('Not found', { status: 404 }));
};
(globalThis as { fetch: typeof fetch }).fetch = fetchStub as typeof fetch;
try {
  const badJs = 'var x = ;\n';
  fs.writeFileSync(path.join(sessionDir, 'business.js'), badJs);
  const noSeoHtml = '<!DOCTYPE html><html><head></head><body><h1>One</h1><h1>Two</h1></body></html>';
  fs.writeFileSync(path.join(sessionDir, 'admin.html'), noSeoHtml);
  const verifyBase = 'http://localhost:8787';
  const allRes = await executeServerTool(
    'verify_live_preview',
    { targetUrl: `${verifyBase}/projects/${sessionId}/index.html`, checkAllPages: true },
  ) as { ok: boolean; url: string; seoIssues: string[]; jsSyntaxErrors: Array<{ url: string; error: string }>; pages: Array<{ url: string; ok: boolean; seoIssues: string[]; jsSyntaxErrors: Array<{ url: string; error: string }> }> };
  assert.equal(allRes.ok, false, 'checkAllPages must fail on the broken business.js');
  assert.ok(Array.isArray(allRes.pages) && allRes.pages.length >= 4, `per-page results returned, got ${String(allRes.pages.length)}`);
  const byUrl = new Map<string, { ok: boolean; seoIssues: string[]; jsSyntaxErrors: Array<{ url: string; error: string }> }>(allRes.pages.map((p) => [p.url, p]));
  const bookingPage = byUrl.get(`/projects/${sessionId}/booking.html`);
  assert.ok(bookingPage && !bookingPage.ok, 'booking.html fails (bad business.js)');
  assert.ok(bookingPage.jsSyntaxErrors.some((e) => e.url.includes('business.js')), 'failure names the bad local JS asset');
  const adminPage = byUrl.get(`/projects/${sessionId}/admin.html`);
  assert.ok(adminPage && !adminPage.ok, 'admin.html fails SEO');
  assert.ok(adminPage.seoIssues.some((i) => i.includes('description') || i.includes('og:title') || i.includes('<h1>')), `SEO issues listed: ${adminPage.seoIssues.join('; ')}`);
  assert.deepEqual(allRes.seoIssues, [], 'index.html has no SEO issues');
  // index.html references the SAME business.js that section (c) deliberately
  // broke, so its own jsSyntaxErrors must name business.js too.
  assert.ok(allRes.jsSyntaxErrors.some((e) => e.url.includes('business.js')), 'index.html fails only on the deliberately-broken business.js');
  console.log('(c) verify_live_preview checkAllPages on business pages: OK');
} finally {
  globalThis.fetch = originalFetch;
}

// ---------------------------------------------------------------- (d)
const store = new Map<string, string>();
const localStorageStub = {
  getItem: (k: string) => { const v = store.get(k); return v === undefined ? null : v; },
  setItem: (k: string, v: string) => { store.set(k, v); },
  removeItem: (k: string) => { store.delete(k); },
};
const elements = new Map<string, { innerHTML: string; textContent: string; style: Record<string, string>; value: string; disabled: boolean }>();
// Narrowing helper: assert.ok narrows Map.get's undefined away, so no
// non-null assertions are needed below (ESLint forbids them).
function mustEl(id: string): { innerHTML: string; textContent: string; style: Record<string, string>; value: string; disabled: boolean } {
  const el = elements.get(id);
  assert.ok(el, `element ${id} exists`);
  return el;
}
const documentStub = {
  querySelectorAll: () => [],
  querySelector: () => null,
  getElementById: (id: string) => {
    let el = elements.get(id);
    if (!el) {
      el = { innerHTML: '', textContent: '', style: {}, value: '', disabled: false };
      elements.set(id, el);
    }
    return el;
  },
  addEventListener: () => { /* DOMContentLoaded not fired here */ },
  documentElement: { lang: 'bn' },
  readyState: 'complete',
};
const sandbox: Record<string, unknown> = {
  localStorage: localStorageStub,
  document: documentStub,
  window: { localStorage: localStorageStub },
  location: { search: '', href: 'https://example.com/index.html' },
  URL,
  console,
};
vm.createContext(sandbox);
vm.runInContext(BUSINESS_JS, sandbox);
type BizApi = {
  getServices: (cat?: string) => Array<{ id: string; name: string; price: number }>;
  serviceById: (id: string) => { id: string; name: string } | null;
  validatePhone: (p: string) => boolean;
  validateEnquiry: (f: Record<string, unknown>) => string[];
  getEnquiries: () => Array<{ id: string; name: string; status: string }>;
  saveEnquiry: (f: Record<string, unknown>) => { ok: boolean; errors?: string[]; enquiry?: { id: string; name: string; subject: string; message: string; phone: string } };
  markEnquiryDone: (id: string) => Array<{ id: string; status: string }>;
  deleteEnquiry: (id: string) => Array<{ id: string }>;
  enquiryWhatsAppUrl: (e: { subject: string; name: string; phone: string; message: string }) => string;
  enquiryMailto: (e: { subject: string; name: string; phone: string; message: string }) => string;
  enquiriesToCsv: () => string;
  slotsFor: (date: string, serviceId?: string) => string[];
  isSlotTaken: (date: string, slot: string, exceptId?: string) => boolean;
  validateBooking: (f: Record<string, unknown>) => string[];
  getBookings: () => Array<{ id: string; date: string; slot: string; status: string }>;
  getBooking: (id: string) => { id: string; date: string; slot: string; status: string } | null;
  addBooking: (f: Record<string, unknown>) => { ok: boolean; errors?: string[]; booking?: { id: string; date: string; slot: string } };
  cancelBooking: (id: string) => Array<{ id: string; status: string }>;
  markBookingDone: (id: string) => Array<{ id: string; status: string }>;
  rescheduleBooking: (id: string, date: string, slot: string) => { ok: boolean; errors?: string[]; booking?: { id: string; date: string; slot: string } };
  getLastBooking: () => { id: string } | null;
  bookingsToCsv: () => string;
  isAdminSetup: () => boolean;
  setAdminPasscode: (c: string) => { ok: boolean; errors?: string[] };
  checkAdminPasscode: (c: string) => boolean;
  isAllowedMapUrl: (u: string) => boolean;
  normalizeMapUrl: (u: string) => string;
  shareLinks: (url: string, title: string) => { facebook: string; whatsapp: string; messenger: string; x: string; copy: string };
  sharePage: (title: string, text: string, url: string) => { method: string };
  renderEnquiryList: (boxId: string) => void;
  renderBookingList: (boxId: string) => void;
  renderBookingDetail: (boxId: string) => void;
  services: Array<{ id: string }>;
};
let Biz = (sandbox as { Biz?: BizApi }).Biz;
assert.ok(Biz, 'Biz global exposed');
// Services load (6) and the embedded list matches services.json.
assert.equal(Biz.getServices('all').length, 6, '6 seed services load');
assert.deepEqual(Biz.services.map((s) => s.id), servicesJson.map((s) => s.id), 'embedded services match services.json');
assert.ok(Biz.serviceById('facial'), 'service lookup by id');
assert.equal(Biz.serviceById('no-such-service'), null, 'unknown service is null');
// Phone validation: BD 11-digit 01XXXXXXXXX only.
assert.equal(Biz.validatePhone('01712345678'), true, 'valid BD phone');
assert.equal(Biz.validatePhone('0170000000'), false, '10-digit number rejected');
assert.equal(Biz.validatePhone('02712345678'), false, 'number not starting with 01 rejected');
assert.equal(Biz.validatePhone(''), false, 'empty phone rejected');
// Dates: the next OPEN day is bookable (tomorrow, skipping Friday —
// the closed day), 2020 is past, next Friday is closed.
function isoOf(d: Date): string {
  return String(d.getFullYear()) + '-' + ('0' + String(d.getMonth() + 1)).slice(-2) + '-' + ('0' + String(d.getDate())).slice(-2);
}
const tomorrow = new Date();
tomorrow.setDate(tomorrow.getDate() + 1);
// R3 H1: tomorrow can itself be the closed Friday (every Thursday) —
// the bookings fixture needs an open day, not literally tomorrow, so
// skip Friday the same way dayAfter/h1Day already do.
while (tomorrow.getDay() === 5) tomorrow.setDate(tomorrow.getDate() + 1);
const tomorrowIso = isoOf(tomorrow);
assert.notEqual(tomorrow.getDay(), 5, 'R3 H1: booking fixture day is never the closed Friday');
const friday = new Date();
while (friday.getDay() !== 5) friday.setDate(friday.getDate() + 1);
const fridayIso = isoOf(friday);
const dayAfter = new Date();
dayAfter.setDate(dayAfter.getDate() + 2);
// The day after tomorrow can itself be the closed Friday (e.g. when
// today is Wednesday) — a reschedule target must be an open day, so
// skip Friday instead of asserting a closed day is bookable.
if (dayAfter.getDay() === 5) dayAfter.setDate(dayAfter.getDate() + 1);
const dayAfterIso = isoOf(dayAfter);

// ---- Enquiries (D1) ----
assert.deepEqual(Biz.validateEnquiry({ name: '', message: 'hi' }), ['আপনার নাম দিন'], 'enquiry without a name rejected');
assert.deepEqual(Biz.validateEnquiry({ name: 'ফরিদ', message: '' }), ['আপনার বার্তা লিখুন'], 'enquiry without a message rejected');
assert.ok(Biz.validateEnquiry({ name: 'ফরিদ', phone: '12345', message: 'hi' }).length > 0, 'enquiry with a bad phone rejected');
assert.deepEqual(Biz.validateEnquiry({ name: 'ফরিদ', message: 'দাম জানতে চাই' }), [], 'valid enquiry passes (phone optional)');
const badEnq = Biz.saveEnquiry({ name: '', message: 'hi' });
assert.equal(badEnq.ok, false, 'save with empty name rejected');
const enq1 = Biz.saveEnquiry({ name: 'ফরিদ', phone: '01712345678', subject: 'সেবার দাম', message: 'ফেসিয়ালের দাম কত?' });
assert.equal(enq1.ok, true, 'valid enquiry saved');
assert.ok(enq1.enquiry && /^ENQ-\d{8}-\d{4}$/.test(enq1.enquiry.id), 'enquiry id is ENQ-YYYYMMDD-XXXX');
assert.equal(Biz.getEnquiries().length, 1, 'one enquiry stored');
// WhatsApp/mailto are empty-config here (no owner number/email set).
assert.equal(Biz.enquiryWhatsAppUrl(enq1.enquiry), '', 'no WhatsApp link without an owner number');
assert.equal(Biz.enquiryMailto(enq1.enquiry), '', 'no mailto without an owner email');
Biz.markEnquiryDone(enq1.enquiry.id);
assert.equal(Biz.getEnquiries()[0].status, 'done', 'enquiry marked done');
Biz.deleteEnquiry(enq1.enquiry.id);
assert.equal(Biz.getEnquiries().length, 0, 'enquiry deleted');
// CSV: header + quoted field with a comma.
Biz.saveEnquiry({ name: 'আয়েশা, বেগম', message: 'হ্যালো' });
const csv = Biz.enquiriesToCsv();
assert.ok(csv.startsWith('আইডি,তারিখ,নাম,ফোন,বিষয়,বার্তা,অবস্থা'), 'CSV header row');
assert.ok(csv.includes('"আয়েশা, বেগম"'), 'CSV quotes a field containing a comma');
// TRUE reload: re-run the script — the new closure must re-read localStorage.
vm.runInContext(BUSINESS_JS, sandbox);
const reloadedBiz = (sandbox as { Biz?: BizApi }).Biz;
assert.ok(reloadedBiz, 'Biz API exposed after reload');
Biz = reloadedBiz;
assert.equal(Biz.getEnquiries().length, 1, 'enquiry survives a script reload (localStorage round-trip)');

// ---- Bookings (D2) ----
assert.equal(Biz.slotsFor(fridayIso).length, 0, 'Friday (closed day) has no slots');
assert.equal(Biz.slotsFor('2020-01-01').length, 10, 'a past weekday still lists slots (validation, not slotsFor, blocks past dates)');
const slots = Biz.slotsFor(tomorrowIso);
assert.equal(slots.length, 10, 'open day has 10 hourly slots');
assert.equal(slots[0], '10:00', 'first slot is 10:00');
assert.equal(slots[9], '19:00', 'last slot is 19:00');
assert.ok(Biz.validateBooking({ serviceId: 'nope', date: tomorrowIso, slot: '10:00', name: 'x', phone: '01712345678' }).length > 0, 'unknown service rejected');
assert.ok(Biz.validateBooking({ serviceId: 'facial', date: '2020-01-01', slot: '10:00', name: 'x', phone: '01712345678' }).length > 0, 'past date rejected');
assert.ok(Biz.validateBooking({ serviceId: 'facial', date: fridayIso, slot: '10:00', name: 'x', phone: '01712345678' }).length > 0, 'closed Friday rejected');
assert.ok(Biz.validateBooking({ serviceId: 'facial', date: tomorrowIso, slot: '10:00', name: 'x', phone: '123' }).length > 0, 'bad phone rejected');
const bk1 = Biz.addBooking({ serviceId: 'facial', date: tomorrowIso, slot: '10:00', name: 'ফরিদ', phone: '01712345678' });
assert.equal(bk1.ok, true, 'valid booking saved');
assert.ok(bk1.booking && /^BK-\d{8}-\d{4}$/.test(bk1.booking.id), 'booking id is BK-YYYYMMDD-XXXX');
assert.equal(Biz.slotsFor(tomorrowIso).length, 9, 'taken slot is no longer offered');
assert.equal(Biz.isSlotTaken(tomorrowIso, '10:00'), true, 'slot is taken');
const bkDup = Biz.addBooking({ serviceId: 'haircut', date: tomorrowIso, slot: '10:00', name: 'অন্য কেউ', phone: '01812345678' });
assert.equal(bkDup.ok, false, 'double-booking the same slot rejected');
assert.equal(Biz.getBookings().length, 1, 'only one booking stored');
const bk2 = Biz.addBooking({ serviceId: 'haircut', date: tomorrowIso, slot: '11:00', name: 'অন্য কেউ', phone: '01812345678' });
assert.equal(bk2.ok, true, 'a different slot books fine');
// Reschedule: same slot is fine (own slot does not count as taken),
// a taken slot fails, a free slot works.
const reSame = Biz.rescheduleBooking(bk1.booking.id, tomorrowIso, '10:00');
assert.equal(reSame.ok, true, 'reschedule to the same slot works');
const reTaken = Biz.rescheduleBooking(bk1.booking.id, tomorrowIso, '11:00');
assert.equal(reTaken.ok, false, 'reschedule onto another booking fails');
const reFree = Biz.rescheduleBooking(bk1.booking.id, dayAfterIso, '12:00');
assert.equal(reFree.ok, true, 'reschedule to a free slot works');
assert.equal(reFree.booking?.date, dayAfterIso, 'rescheduled date stored');
assert.equal(Biz.isSlotTaken(tomorrowIso, '10:00'), false, 'old slot freed after reschedule');
// Cancel frees the slot; a cancelled booking cannot be rescheduled.
Biz.cancelBooking(bk2.booking?.id as string);
assert.equal(Biz.getBooking(bk2.booking?.id as string)?.status, 'cancelled', 'booking cancelled');
assert.equal(Biz.isSlotTaken(tomorrowIso, '11:00'), false, 'cancelled slot is free again');
assert.equal(Biz.rescheduleBooking(bk2.booking?.id as string, tomorrowIso, '12:00').ok, false, 'cancelled booking cannot be rescheduled');
Biz.markBookingDone(bk1.booking.id);
assert.equal(Biz.getBooking(bk1.booking.id)?.status, 'done', 'booking marked done');
// ---- R2 L3: status transitions are guarded ----
// bk1 is done (dayAfterIso 12:00); bk2 is cancelled (tomorrowIso 11:00).
Biz.cancelBooking(bk1.booking.id);
assert.equal(Biz.getBooking(bk1.booking.id)?.status, 'done', 'R2 L3: a done booking cannot be cancelled');
assert.equal(Biz.isSlotTaken(dayAfterIso, '12:00'), true, 'R2 L3: the done booking still holds its slot');
Biz.markBookingDone(bk2.booking?.id as string);
assert.equal(Biz.getBooking(bk2.booking?.id as string)?.status, 'cancelled', 'R2 L3: a cancelled booking cannot be marked done');
assert.equal(Biz.isSlotTaken(tomorrowIso, '11:00'), false, 'R2 L3: the re-done booking does not re-block its slot');
// ---- R3 M1: a done booking cannot be rescheduled ----
// bk1 is done (dayAfterIso 12:00); it must keep its date and must not
// re-block the target slot. (14:00 is free on the fixture day — 12:00
// is bk1's own slot on Thursdays, when tomorrow and day-after coincide.)
assert.equal(Biz.rescheduleBooking(bk1.booking.id, tomorrowIso, '14:00').ok, false, 'R3 M1: a done booking cannot be rescheduled');
assert.equal(Biz.getBooking(bk1.booking.id)?.date, dayAfterIso, 'R3 M1: the done booking keeps its original date');
assert.equal(Biz.isSlotTaken(tomorrowIso, '14:00'), false, 'R3 M1: the refused reschedule does not block the new slot');
// The admin list offers no transition buttons for done/cancelled rows.
Biz.renderBookingList('bookingList');
const listHtml = elements.get('bookingList')?.innerHTML || '';
assert.ok(!listHtml.includes('markBookingDone'), 'R2 L3: done/cancelled bookings show no done button');
assert.ok(!listHtml.includes('cancelBooking'), 'R2 L3: done/cancelled bookings show no cancel button');
// The detail page hides the customer cancel button for a terminal booking.
Biz.renderBookingDetail('bookingDetail');
assert.equal(elements.get('cancelBtn')?.style.display, 'none', 'R2 L3: detail hides the cancel button for a cancelled booking');
assert.ok(Biz.getLastBooking(), 'last booking stored for the confirmation page');
assert.ok(Biz.bookingsToCsv().includes('BK-'), 'bookings CSV contains the booking id');
// ---- R1 H1: a multi-hour service blocks the slots it runs through ----
const h1Day = new Date();
h1Day.setDate(h1Day.getDate() + 4);
if (h1Day.getDay() === 5) h1Day.setDate(h1Day.getDate() + 1);
const h1Iso = isoOf(h1Day);
const bkLong = Biz.addBooking({ serviceId: 'hair-color', date: h1Iso, slot: '10:00', name: 'লম্বা সেবা', phone: '01712345678' });
assert.equal(bkLong.ok, true, 'H1: 90-min hair-color books at 10:00');
assert.equal(Biz.slotsFor(h1Iso, 'facial').includes('11:00'), false, 'H1: 11:00 not offered for facial while 10:00-11:30 is busy');
assert.equal(Biz.slotsFor(h1Iso, 'haircut').includes('11:00'), false, 'H1: 11:00 not offered for haircut either');
assert.equal(Biz.slotsFor(h1Iso, 'threading').includes('11:00'), false, 'H1: 11:00 not offered even for a 20-min service');
assert.equal(Biz.slotsFor(h1Iso).includes('11:00'), false, 'H1: no-service slot list also hides 11:00');
assert.equal(Biz.slotsFor(h1Iso, 'facial').includes('12:00'), true, 'H1: 12:00 is free again after the 90-min service ends');
assert.equal(Biz.isSlotTaken(h1Iso, '11:00'), true, 'H1: 11:00 reads as taken');
assert.equal(Biz.addBooking({ serviceId: 'facial', date: h1Iso, slot: '11:00', name: 'অন্য কেউ', phone: '01812345678' }).ok, false, 'H1: overlapping 11:00 booking rejected');
const bkNoon = Biz.addBooking({ serviceId: 'facial', date: h1Iso, slot: '12:00', name: 'দুপুর', phone: '01712345678' });
assert.equal(bkNoon.ok, true, 'H1: facial books at 12:00');
assert.equal(Biz.rescheduleBooking(bkNoon.booking?.id as string, h1Iso, '11:00').ok, false, 'H1: reschedule into the 90-min service fails');
assert.equal(Biz.rescheduleBooking(bkNoon.booking?.id as string, h1Iso, '12:00').ok, true, 'H1: reschedule to its own slot still works');
// A service starting before the next booking must END before it starts.
const h1Day2 = new Date();
h1Day2.setDate(h1Day2.getDate() + 6);
if (h1Day2.getDay() === 5) h1Day2.setDate(h1Day2.getDate() + 1);
const h1Iso2 = isoOf(h1Day2);
const bkNoon2 = Biz.addBooking({ serviceId: 'facial', date: h1Iso2, slot: '12:00', name: 'দুপুর', phone: '01712345678' });
assert.equal(bkNoon2.ok, true, 'H1: facial books at 12:00 on the second day');
assert.equal(Biz.addBooking({ serviceId: 'hair-color', date: h1Iso2, slot: '11:00', name: 'অন্য কেউ', phone: '01812345678' }).ok, false, 'H1: 90-min at 11:00 would run into the 12:00 booking');
assert.equal(Biz.addBooking({ serviceId: 'haircut', date: h1Iso2, slot: '11:00', name: 'অন্য কেউ', phone: '01812345678' }).ok, true, 'H1: 45-min at 11:00 ends before 12:00, so it books');
assert.equal(Biz.rescheduleBooking(bkNoon2.booking?.id as string, h1Iso2, '11:00').ok, false, 'H1: reschedule into the 45-min booking fails');
assert.equal(Biz.rescheduleBooking(bkNoon2.booking?.id as string, h1Iso2, '10:00').ok, true, 'H1: reschedule to 10:00 works — it ends exactly when the 11:00 booking starts');
// Reload round-trip for bookings too.
vm.runInContext(BUSINESS_JS, sandbox);
const reloadedBiz2 = (sandbox as { Biz?: BizApi }).Biz;
assert.ok(reloadedBiz2, 'Biz API exposed after reload');
Biz = reloadedBiz2;
assert.equal(Biz.getBookings().length, 6, 'bookings survive a script reload (2 original + 4 R1 H1 bookings)');
assert.equal(Biz.getEnquiries().length, 1, 'enquiries survive the second reload');

// ---- R3 M2: same-day bookings for already-passed hours are refused ----
// A second vm context with a clock fixed at 15:00 on the next open day
// (never Friday): the morning slots must be gone from slotsFor, and
// addBooking/validateBooking/rescheduleBooking must refuse them.
{
  const m2Day = new Date();
  while (m2Day.getDay() === 5) m2Day.setDate(m2Day.getDate() + 1);
  m2Day.setHours(15, 0, 0, 0);
  const m2DayIso = isoOf(m2Day);
  const fakeNowMs = m2Day.getTime();
  class FakeDate extends Date {
    constructor(value?: number | string) {
      super(value === undefined ? fakeNowMs : value);
    }
    static now(): number {
      return fakeNowMs;
    }
  }
  const fakeStore = new Map<string, string>();
  const fakeLs = {
    getItem: (k: string) => { const v = fakeStore.get(k); return v === undefined ? null : v; },
    setItem: (k: string, v: string) => { fakeStore.set(k, v); },
    removeItem: (k: string) => { fakeStore.delete(k); },
  };
  const fakeSandbox: Record<string, unknown> = {
    localStorage: fakeLs,
    document: documentStub,
    window: { localStorage: fakeLs },
    location: { search: '', href: 'https://example.com/index.html' },
    URL,
    console,
    Date: FakeDate,
  };
  vm.createContext(fakeSandbox);
  vm.runInContext(BUSINESS_JS, fakeSandbox);
  const FakeBiz = (fakeSandbox as { Biz?: BizApi }).Biz;
  assert.ok(FakeBiz, 'R3 M2: Biz API exposed in the fake-clock sandbox');
  assert.deepEqual(FakeBiz.slotsFor(m2DayIso), ['16:00', '17:00', '18:00', '19:00'], 'R3 M2: today at 15:00 offers only slots starting 30+ min ahead');
  assert.ok(FakeBiz.validateBooking({ serviceId: 'facial', date: m2DayIso, slot: '10:00', name: 'x', phone: '01712345678' }).length > 0, 'R3 M2: 10:00 today is rejected');
  assert.ok(FakeBiz.validateBooking({ serviceId: 'facial', date: m2DayIso, slot: '15:00', name: 'x', phone: '01712345678' }).length > 0, 'R3 M2: the 15:00 slot starting now is rejected');
  assert.equal(FakeBiz.addBooking({ serviceId: 'facial', date: m2DayIso, slot: '14:00', name: 'ফরিদ', phone: '01712345678' }).ok, false, 'R3 M2: a passed hour cannot be booked');
  const m2Ok = FakeBiz.addBooking({ serviceId: 'facial', date: m2DayIso, slot: '16:00', name: 'ফরিদ', phone: '01712345678' });
  assert.equal(m2Ok.ok, true, 'R3 M2: the next open slot today still books');
  // A reschedule into a passed hour today is refused too.
  const m2Other = FakeBiz.addBooking({ serviceId: 'haircut', date: dayAfterIso, slot: '10:00', name: 'অন্য কেউ', phone: '01812345678' });
  assert.equal(m2Other.ok, true, 'R3 M2: setup booking on another day');
  assert.equal(FakeBiz.rescheduleBooking(m2Other.booking?.id as string, m2DayIso, '10:00').ok, false, 'R3 M2: reschedule into a passed hour today is refused');
  assert.equal(FakeBiz.rescheduleBooking(m2Other.booking?.id as string, m2DayIso, '17:00').ok, true, 'R3 M2: reschedule into a future slot today works');
}

// ---- Admin (D3) ----
assert.equal(Biz.isAdminSetup(), false, 'admin not set up at first');
assert.equal(Biz.checkAdminPasscode('1234'), false, 'passcode check fails before setup');
assert.equal(Biz.setAdminPasscode('123').ok, false, 'passcode shorter than 4 chars rejected');
assert.equal(Biz.setAdminPasscode('1234').ok, true, '4-char passcode accepted');
assert.equal(Biz.isAdminSetup(), true, 'admin is set up after choosing a passcode');
assert.equal(Biz.checkAdminPasscode('1234'), true, 'correct passcode accepted');
assert.equal(Biz.checkAdminPasscode('9999'), false, 'wrong passcode rejected');
// R1 L5: the stored hash is salted — the same passcode stores a
// different value each time it is set, and still verifies.
// (The stub stores JSON-stringified values, like localStorage does.)
const passKey = 'biz-admin-pass-ruposhi-salon-v1';
const storedOnce = JSON.parse(store.get(passKey) || 'null') as string;
assert.ok(storedOnce && storedOnce.startsWith('sha256:'), 'passcode stored as a hash');
assert.equal(storedOnce.split(':').length, 3, 'stored hash carries a salt');
assert.equal(Biz.setAdminPasscode('1234').ok, true, 'passcode can be set again');
const storedTwice = JSON.parse(store.get(passKey) || 'null') as string;
assert.ok(storedTwice && storedTwice !== storedOnce, 'same passcode salts differently on re-set');
assert.equal(Biz.checkAdminPasscode('1234'), true, 'salted passcode still verifies');
assert.equal(Biz.checkAdminPasscode('9999'), false, 'wrong passcode still rejected after salting');
// A legacy unsalted hash still verifies once, then upgrades to salted.
store.set(passKey, JSON.stringify(`sha256:${createHash('sha256').update('1234').digest('hex')}`));
assert.equal(Biz.checkAdminPasscode('1234'), true, 'legacy unsalted hash still verifies');
assert.equal((JSON.parse(store.get(passKey) || 'null') as string).split(':').length, 3, 'legacy hash upgrades to salted on login');

// ---- Map (D4) ----
assert.equal(Biz.isAllowedMapUrl('https://www.openstreetmap.org/export/embed.html?bbox=1,2,3,4&layer=mapnik'), true, 'OSM embed allowed');
assert.equal(Biz.isAllowedMapUrl('https://www.google.com/maps/embed?pb=!1m18'), true, 'Google embed allowed');
assert.equal(Biz.isAllowedMapUrl('https://www.google.com/maps?q=rangpur&output=embed'), true, 'Google maps output=embed allowed');
assert.equal(Biz.isAllowedMapUrl('https://www.google.com/maps/place/Rangpur'), false, 'plain Google Maps link rejected');
assert.equal(Biz.isAllowedMapUrl('https://example.com/map.png'), false, 'static image rejected as a map');
assert.equal(Biz.isAllowedMapUrl('http://www.openstreetmap.org/export/embed.html?bbox=1,2,3,4'), false, 'non-https rejected');
assert.equal(Biz.isAllowedMapUrl('not a url'), false, 'garbage rejected');
assert.equal(Biz.normalizeMapUrl('https://www.google.com/maps/place/Rangpur'), '', 'normalize returns empty for a rejected URL');

// ---- Share (D5) ----
const links = Biz.shareLinks('https://example.com/index.html', 'রূপসী বিউটি পার্লার');
assert.ok(links.facebook.startsWith('https://www.facebook.com/sharer/sharer.php?u='), 'Facebook share link');
assert.ok(links.facebook.includes('https%3A%2F%2Fexample.com'), 'Facebook link carries the encoded URL');
assert.ok(links.whatsapp.startsWith('https://wa.me/?text='), 'WhatsApp share link');
assert.ok(links.messenger.startsWith('fb-messenger://share/?link='), 'Messenger deep link');
assert.ok(links.x.startsWith('https://twitter.com/intent/tweet?url='), 'X share link');
assert.equal(links.copy, 'https://example.com/index.html', 'copy link is the plain URL');
// No navigator in this sandbox -> plain-links fallback (never a fake count).
assert.equal(Biz.sharePage('t', 'x', 'https://example.com/').method, 'links', 'share falls back to links without navigator.share');
// Rendered lists escape owner content.
Biz.renderEnquiryList('adminEnquiries');
const enqHtml = mustEl('adminEnquiries').innerHTML;
assert.ok(enqHtml.includes('আয়েশা, বেগম'), 'enquiry list renders the stored enquiry');
Biz.renderBookingList('adminBookings');
const bkHtml = mustEl('adminBookings').innerHTML;
assert.ok(bkHtml.includes('ফেসিয়াল'), 'booking list renders the stored booking');
Biz.renderBookingDetail('bookingDetail');
assert.ok(mustEl('bookingDetail').innerHTML.includes('BK-'), 'booking detail shows the booking id');
console.log('(d) business.js enquiries + bookings + admin + map + share: OK');

console.log('test-business-phase: ALL PASS');
