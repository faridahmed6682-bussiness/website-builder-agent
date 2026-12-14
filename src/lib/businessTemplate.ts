// Multi-page BD business template content (business phase 4, 2026-12-02).
// Shared business.js + business.css and the five business pages. The
// business entry in templates.ts references these; tests import
// BUSINESS_FILES / BUSINESS_JS to run the logic in node:vm with a
// localStorage stub, and to verify the sitemap lists the pages.
//
// Rules baked into this template (see skill bd-business-frontend):
// - Front-end only: enquiries + bookings live in localStorage, sending
//   goes out via WhatsApp / mailto. No backend, no Firebase in this
//   phase. No online payment gateway.
// - BIZ_CONFIG numbers/URLs are EMPTY by default where the owner must
//   fill them in. Never a hardcoded or invented phone/payment number.
// - No placeholder text, no lorem text, no fake content: the six
//   services below are the starter salon's own service list. Owner
//   content is always HTML-escaped on render.

export interface BizService {
  id: string;
  name: string;
  price: number;
  durationMin: number;
  cat: string;
  emoji: string;
}

export const BIZ_SERVICES: BizService[] = [
  { id: 'haircut', name: 'চুল কাটা', price: 300, durationMin: 45, cat: 'hair', emoji: '✂️' },
  { id: 'hair-color', name: 'চুলের রং', price: 1200, durationMin: 90, cat: 'hair', emoji: '🎨' },
  { id: 'facial', name: 'ফেসিয়াল', price: 800, durationMin: 60, cat: 'skin', emoji: '✨' },
  { id: 'mehndi', name: 'মেহেদি (দুই হাত)', price: 500, durationMin: 60, cat: 'bridal', emoji: '🌿' },
  { id: 'bridal', name: 'ব্রাইডাল প্যাকেজ', price: 5000, durationMin: 180, cat: 'bridal', emoji: '👰' },
  { id: 'threading', name: 'থ্রেডিং', price: 150, durationMin: 20, cat: 'skin', emoji: '🪡' },
];

export const BIZ_SERVICES_JSON = JSON.stringify(BIZ_SERVICES, null, 2) + '\n';

export const BUSINESS_JS = `/* রূপসী বিউটি পার্লার — শেয়ার্ড বিজনেস স্ক্রিপ্ট (business.js)
   ব্যবসা সেটআপ: নিচের BIZ_CONFIG-এ আপনার নিজের তথ্য বসান।
   - whatsappNumber: জিজ্ঞাসা যাবে এই WhatsApp নম্বরে (দেশের কোডসহ, যেমন 8801XXXXXXXXX)
   - email: জিজ্ঞাসা যাবে এই ইমেইলে (mailto)
   - mapEmbedUrl: মানচিত্রের embed লিংক — OpenStreetMap-এর "Share > Embed" লিংক
     অথবা Google Maps-এর "Share > Embed a map" লিংক বসান। খালি রাখলে
     মানচিত্রের জায়গায় "এখনো বসানো হয়নি" দেখাবে — কোনো ভুয়া মানচিত্র নয়।
   - openHour/closeHour/closedWeekday: কাজের সময় (শুক্রবার = 5 বন্ধ)।
   বুকিং ও জিজ্ঞাসা এই ডিভাইসের ব্রাউজারে সংরক্ষিত থাকে (localStorage) —
   কোনো অ্যাকাউন্ট বা সার্ভার লাগে না। */
var BIZ_CONFIG = {
  slug: 'ruposhi-salon',
  businessName: 'রূপসী বিউটি পার্লার',
  whatsappNumber: '',
  email: '',
  address: 'রংপুর, বাংলাদেশ',
  mapEmbedUrl: '',
  openHour: 10,
  closeHour: 20,
  closedWeekday: 5
};

var SERVICES = ${JSON.stringify(BIZ_SERVICES)};

var Biz = (function () {
  var memStore = {};
  function ls() {
    try {
      if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
    } catch (e) {}
    return null;
  }
  function enquiriesKey() { return 'biz-enquiries-' + BIZ_CONFIG.slug + '-v1'; }
  function bookingsKey() { return 'biz-bookings-' + BIZ_CONFIG.slug + '-v1'; }
  function lastBookingKey() { return 'biz-last-booking-' + BIZ_CONFIG.slug + '-v1'; }
  function adminPassKey() { return 'biz-admin-pass-' + BIZ_CONFIG.slug + '-v1'; }
  function readStore(key) {
    var s = ls();
    if (s) { try { var v = s.getItem(key); return v ? JSON.parse(v) : null; } catch (e) { return null; } }
    return memStore[key] !== undefined ? memStore[key] : null;
  }
  function writeStore(key, value) {
    var s = ls();
    if (s) { try { s.setItem(key, JSON.stringify(value)); } catch (e) {} return; }
    memStore[key] = value;
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function todayIso() {
    var d = new Date();
    return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
  }
  function makeId(prefix, now) {
    var d = now || new Date();
    var ymd = String(d.getFullYear()) + ('0' + (d.getMonth() + 1)).slice(-2) + ('0' + d.getDate()).slice(-2);
    var existing = prefix === 'BK' ? getBookings() : getEnquiries();
    var taken = {};
    existing.forEach(function (r) { taken[r.id] = true; });
    var id = '';
    for (var i = 0; i < 100; i++) {
      var rnd = String(Math.floor(1000 + Math.random() * 9000));
      id = prefix + '-' + ymd + '-' + rnd;
      if (!taken[id]) return id;
    }
    return prefix + '-' + ymd + '-' + String(Math.floor(1000 + Math.random() * 9000)) + '-' + String(Date.now() % 10000);
  }
  function validatePhone(phone) {
    return /^01[3-9]\\d{8}$/.test(String(phone || '').trim());
  }
  // R5 M2: wa.me accepts only international format without '+',
  // spaces or a leading 0 — but an owner naturally types '017…',
  // '+880…' or '8801 7123 4567'. Normalize once, here, and use the
  // result everywhere a wa.me URL is built; an unusable value
  // returns '' so the page degrades to the honest "not set" note
  // instead of a dead link. Same rules as SHOP_JS and the
  // salon/tuition/event starters (templates.ts).
  function normalizeWhatsAppNumber(raw) {
    var digits = String(raw || '').replace(/\\D/g, '');
    if (digits.charAt(0) === '0') digits = digits.slice(1);
    if (digits.length === 10 && digits.charAt(0) === '1') digits = '880' + digits;
    return /^8801[3-9]\\d{8}$/.test(digits) ? digits : '';
  }
  function serviceById(id) {
    var found = SERVICES.filter(function (x) { return x.id === id; });
    return found.length ? found[0] : null;
  }
  function getServices(cat) {
    if (!cat || cat === 'all') return SERVICES.slice();
    return SERVICES.filter(function (s) { return s.cat === cat; });
  }
  // ---- Enquiries / contact forms (D1) ----
  function validateEnquiry(f) {
    var errors = [];
    if (!f.name || !String(f.name).trim()) errors.push('আপনার নাম দিন');
    if (f.phone && String(f.phone).trim() && !validatePhone(f.phone)) errors.push('সঠিক মোবাইল নম্বর দিন (01 দিয়ে শুরু, মোট ১১ সংখ্যা)');
    if (!f.message || !String(f.message).trim()) errors.push('আপনার বার্তা লিখুন');
    if (f.message && String(f.message).length > 1000) errors.push('বার্তা ১০০০ অক্ষরের মধ্যে রাখুন');
    return errors;
  }
  function getEnquiries() {
    var l = readStore(enquiriesKey());
    return Array.isArray(l) ? l : [];
  }
  function saveEnquiry(f, now) {
    var errors = validateEnquiry(f || {});
    if (errors.length) return { ok: false, errors: errors };
    var enq = {
      id: makeId('ENQ', now),
      name: String(f.name).trim(),
      phone: f.phone ? String(f.phone).trim() : '',
      subject: f.subject ? String(f.subject).trim() : 'সাধারণ জিজ্ঞাসা',
      message: String(f.message).trim(),
      status: 'new',
      createdAt: (now || new Date()).toISOString()
    };
    var list = getEnquiries();
    list.push(enq);
    writeStore(enquiriesKey(), list);
    return { ok: true, enquiry: enq };
  }
  function markEnquiryDone(id) {
    var list = getEnquiries();
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === id) list[i].status = 'done';
    }
    writeStore(enquiriesKey(), list);
    return list;
  }
  function deleteEnquiry(id) {
    var list = getEnquiries().filter(function (e) { return e.id !== id; });
    writeStore(enquiriesKey(), list);
    return list;
  }
  function buildEnquiryWhatsAppMessage(enq) {
    var lines = [];
    lines.push('আসসালামু আলাইকুম, আমার একটি জিজ্ঞাসা আছে।');
    lines.push('বিষয়: ' + enq.subject);
    lines.push('নাম: ' + enq.name);
    if (enq.phone) lines.push('ফোন: ' + enq.phone);
    lines.push('বার্তা: ' + enq.message);
    return lines.join('\\n');
  }
  function enquiryWhatsAppUrl(enq) {
    var num = normalizeWhatsAppNumber(BIZ_CONFIG.whatsappNumber);
    if (!num) return '';
    return 'https://wa.me/' + num + '?text=' + encodeURIComponent(buildEnquiryWhatsAppMessage(enq));
  }
  function enquiryMailto(enq) {
    if (!BIZ_CONFIG.email || !/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(String(BIZ_CONFIG.email))) return '';
    var subject = 'জিজ্ঞাসা: ' + enq.subject + ' — ' + BIZ_CONFIG.businessName;
    var body = 'নাম: ' + enq.name + '\\n' + (enq.phone ? 'ফোন: ' + enq.phone + '\\n' : '') + 'বার্তা: ' + enq.message;
    return 'mailto:' + BIZ_CONFIG.email + '?subject=' + encodeURIComponent(subject) + '&body=' + encodeURIComponent(body);
  }
  function csvCell(v) {
    var s = String(v == null ? '' : v);
    // Formula-injection guard: visitor-submitted name/subject/message
    // cells starting with =, +, -, @ (or tab/CR before them) would run
    // as a spreadsheet formula when the owner opens the export — a
    // leading single quote forces text.
    if (/^\\s*[=+\\-@\\t\\r]/.test(s)) s = "'" + s;
    if (/[",\\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  }
  function enquiriesToCsv() {
    var rows = [['আইডি', 'তারিখ', 'নাম', 'ফোন', 'বিষয়', 'বার্তা', 'অবস্থা']];
    getEnquiries().forEach(function (e) {
      rows.push([e.id, e.createdAt ? String(e.createdAt).slice(0, 10) : '', e.name, e.phone, e.subject, e.message, e.status]);
    });
    return rows.map(function (r) { return r.map(csvCell).join(','); }).join('\\n');
  }
  // ---- Bookings / appointments (D2) ----
  function isClosedDay(dateStr) {
    var d = new Date(dateStr + 'T00:00:00');
    if (isNaN(d.getTime())) return true;
    return d.getDay() === BIZ_CONFIG.closedWeekday;
  }
  function slotToMin(slot) {
    var parts = String(slot || '').split(':');
    return (parseInt(parts[0], 10) || 0) * 60 + (parseInt(parts[1], 10) || 0);
  }
  function slotEndTime(slot, durationMin) {
    var parts = String(slot || '').split(':');
    var start = (parseInt(parts[0], 10) || 0) * 60 + (parseInt(parts[1], 10) || 0);
    var end = start + (parseInt(durationMin, 10) || 0);
    return ('0' + Math.floor(end / 60)).slice(-2) + ':' + ('0' + (end % 60)).slice(-2);
  }
  // R3 M2: a slot must start at least 30 minutes from now — a customer
  // cannot book a slot that already started (or starts in 5 minutes)
  // today. Past dates are handled by the date check; this is the
  // time-of-day half. Other days are unaffected.
  var SLOT_LEAD_MIN = 30;
  function nowMinutes() {
    var n = new Date();
    return n.getHours() * 60 + n.getMinutes();
  }
  function isTooSoonSlot(dateStr, slot) {
    if (String(dateStr) !== todayIso()) return false;
    return slotToMin(slot) <= nowMinutes() + SLOT_LEAD_MIN;
  }
  // R1 H1: a booking occupies the interval [slot, slot + duration) —
  // a 90-min service at 10:00 runs through 11:30, so 11:00 is NOT a
  // free start for any service. A stored booking's duration comes
  // from its service; an unknown service falls back to 60 min (the
  // old one-slot behaviour).
  function bookingInterval(b) {
    var svc = b.serviceId ? serviceById(b.serviceId) : null;
    var start = slotToMin(b.slot);
    return { start: start, end: start + (svc ? svc.durationMin : 60) };
  }
  function slotsFor(dateStr, serviceId) {
    if (!dateStr || !/^\\d{4}-\\d{2}-\\d{2}$/.test(String(dateStr))) return [];
    if (isClosedDay(dateStr)) return [];
    var svc = serviceId ? serviceById(serviceId) : null;
    // Without a service the candidate has no duration: a slot is
    // blocked only when it starts inside another booking's interval
    // (isSlotTaken with no duration does exactly that point check).
    var dur = svc ? svc.durationMin : undefined;
    var slots = [];
    for (var h = BIZ_CONFIG.openHour; h < BIZ_CONFIG.closeHour; h++) {
      // H28: a slot is only offered when the service ENDS by closing
      // time (bridal 180 min: last start 17:00, not 19:00). Without a
      // service the full hours are listed, as before.
      if (svc && h + Math.ceil(svc.durationMin / 60) > BIZ_CONFIG.closeHour) continue;
      var slot = ('0' + h).slice(-2) + ':00';
      // R3 M2: today, a slot that already started (or starts within
      // 30 minutes) is not offered.
      if (isTooSoonSlot(dateStr, slot)) continue;
      if (!isSlotTaken(dateStr, slot, undefined, dur)) slots.push(slot);
    }
    return slots;
  }
  function isSlotTaken(dateStr, slot, exceptId, durationMin) {
    var start = slotToMin(slot);
    var dur = parseInt(durationMin, 10) || 0;
    return getBookings().some(function (b) {
      if (b.date !== dateStr || b.status === 'cancelled' || b.id === exceptId) return false;
      var iv = bookingInterval(b);
      // No duration: the candidate is a point — taken when it starts
      // inside another booking. With one: the intervals must not
      // intersect ([start, start+dur) vs [b.start, b.end)).
      if (!dur) return start >= iv.start && start < iv.end;
      return start < iv.end && iv.start < start + dur;
    });
  }
  function validateBooking(f) {
    var errors = [];
    if (!serviceById(f.serviceId)) errors.push('সেবা বাছুন');
    if (!f.date || !/^\\d{4}-\\d{2}-\\d{2}$/.test(String(f.date))) errors.push('সঠিক তারিখ দিন');
    else if (String(f.date) < todayIso()) errors.push('আগের তারিখে বুকিং করা যায় না');
    else if (isClosedDay(f.date)) errors.push('ওই দিন বন্ধ থাকে — অন্য দিন বাছুন');
    else if (f.slot && isTooSoonSlot(f.date, f.slot)) errors.push('ওই সময় পেরিয়ে গেছে — পরের সময় বাছুন');
    else if (!f.slot || slotsFor(f.date, f.serviceId).indexOf(f.slot) === -1) errors.push('ওই সময়ে স্লট খালি নেই — অন্য সময় বাছুন');
    if (!f.name || !String(f.name).trim()) errors.push('আপনার নাম দিন');
    if (!validatePhone(f.phone)) errors.push('সঠিক মোবাইল নম্বর দিন (01 দিয়ে শুরু, মোট ১১ সংখ্যা)');
    return errors;
  }
  function getBookings() {
    var l = readStore(bookingsKey());
    return Array.isArray(l) ? l : [];
  }
  function getBooking(id) {
    var found = getBookings().filter(function (b) { return b.id === id; });
    return found.length ? found[0] : null;
  }
  function addBooking(f, now) {
    var errors = validateBooking(f || {});
    if (errors.length) return { ok: false, errors: errors };
    var svc = serviceById(f.serviceId);
    var booking = {
      id: makeId('BK', now),
      serviceId: svc.id,
      serviceName: svc.name,
      price: svc.price,
      date: String(f.date),
      slot: String(f.slot),
      name: String(f.name).trim(),
      phone: String(f.phone).trim(),
      note: f.note ? String(f.note).trim() : '',
      status: 'new',
      createdAt: (now || new Date()).toISOString()
    };
    var list = getBookings();
    list.push(booking);
    writeStore(bookingsKey(), list);
    writeStore(lastBookingKey(), booking);
    return { ok: true, booking: booking };
  }
  function cancelBooking(id) {
    var list = getBookings();
    for (var i = 0; i < list.length; i++) {
      // R2 L3: a finished (done) booking cannot be cancelled — its
      // service already happened. The customer-side cancel button
      // goes through this same function, so it is covered too.
      if (list[i].id === id && list[i].status !== 'done') list[i].status = 'cancelled';
    }
    writeStore(bookingsKey(), list);
    return list;
  }
  function markBookingDone(id) {
    var list = getBookings();
    for (var i = 0; i < list.length; i++) {
      // R2 L3: a cancelled booking cannot be marked done — re-doing
      // it would re-block its slot with a contradictory history.
      if (list[i].id === id && list[i].status !== 'cancelled') list[i].status = 'done';
    }
    writeStore(bookingsKey(), list);
    return list;
  }
  function rescheduleBooking(id, date, slot) {
    var booking = getBooking(id);
    if (!booking) return { ok: false, errors: ['বুকিংটি পাওয়া যায়নি'] };
    if (booking.status === 'cancelled') return { ok: false, errors: ['বাতিল করা বুকিং বদলানো যায় না'] };
    // R3 M1: a finished (done) booking cannot be rescheduled either —
    // its service already happened, so moving it would put a finished
    // service in the future and re-block the new slot.
    if (booking.status === 'done') return { ok: false, errors: ['সম্পন্ন বুকিং বদলানো যায় না'] };
    // Validate the new date/slot directly (validateBooking would reject
    // the booking's OWN slot, because slotsFor excludes taken slots).
    var errors = [];
    if (!date || !/^\\d{4}-\\d{2}-\\d{2}$/.test(String(date))) errors.push('সঠিক তারিখ দিন');
    else if (String(date) < todayIso()) errors.push('আগের তারিখে বুকিং করা যায় না');
    else if (isClosedDay(date)) errors.push('ওই দিন বন্ধ থাকে — অন্য দিন বাছুন');
    else if (!slot) errors.push('সময় বাছুন');
    // R3 M2: a reschedule into a slot that already started (or starts
    // within 30 minutes) today is refused, like a fresh booking.
    else if (isTooSoonSlot(date, slot)) errors.push('ওই সময় পেরিয়ে গেছে — পরের সময় বাছুন');
    // R1 H1: the reschedule must not overlap any OTHER booking's
    // interval — the booking's own service duration decides how far
    // past the new slot it runs (isSlotTaken's duration check).
    else if (!(String(date) === booking.date && String(slot) === booking.slot) && isSlotTaken(date, slot, id, serviceById(booking.serviceId) ? serviceById(booking.serviceId).durationMin : undefined)) errors.push('ওই সময়ে স্লট খালি নেই — অন্য সময় বাছুন');
    else if (serviceById(booking.serviceId) && (parseInt(String(slot).split(':')[0], 10) || 0) + Math.ceil(serviceById(booking.serviceId).durationMin / 60) > BIZ_CONFIG.closeHour) errors.push('ওই সেবা ওই সময়ে শুরু করলে বন্ধের পর শেষ হবে — আরও আগের সময় বাছুন');
    if (errors.length) return { ok: false, errors: errors };
    var list = getBookings();
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === id) { list[i].date = String(date); list[i].slot = String(slot); }
    }
    writeStore(bookingsKey(), list);
    return { ok: true, booking: getBooking(id) };
  }
  function getLastBooking() { return readStore(lastBookingKey()); }
  // R4 M2: bookings finally have a send path — before this, a booking
  // lived only in the customer's localStorage while the success page
  // promised a confirmation call the shop could never make. Mirror
  // the enquiry flow: WhatsApp + mailto when the owner configured
  // them, and the success page shows the honest on-device note when
  // neither is set. The localStorage record is kept as well.
  function buildBookingWhatsAppMessage(b) {
    var lines = [];
    lines.push('আসসালামু আলাইকুম, আমি বুকিং করতে চাই।');
    lines.push('সেবা: ' + b.serviceName);
    lines.push('তারিখ: ' + b.date);
    lines.push('সময়: ' + b.slot);
    lines.push('টাকা: ৳' + b.price);
    lines.push('নাম: ' + b.name);
    if (b.phone) lines.push('ফোন: ' + b.phone);
    if (b.note) lines.push('নোট: ' + b.note);
    lines.push('বুকিং আইডি: ' + b.id);
    return lines.join('\\n');
  }
  function bookingWhatsAppUrl(b) {
    if (!b) return '';
    var num = normalizeWhatsAppNumber(BIZ_CONFIG.whatsappNumber);
    if (!num) return '';
    return 'https://wa.me/' + num + '?text=' + encodeURIComponent(buildBookingWhatsAppMessage(b));
  }
  function bookingMailto(b) {
    if (!b || !BIZ_CONFIG.email || !/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(String(BIZ_CONFIG.email))) return '';
    var subject = 'বুকিং: ' + b.serviceName + ' — ' + b.date + ' ' + b.slot + ' — ' + BIZ_CONFIG.businessName;
    var body = 'সেবা: ' + b.serviceName + '\\nতারিখ: ' + b.date + '\\nসময়: ' + b.slot + '\\nটাকা: ৳' + b.price + '\\nনাম: ' + b.name + '\\n' + (b.phone ? 'ফোন: ' + b.phone + '\\n' : '') + (b.note ? 'নোট: ' + b.note + '\\n' : '') + 'বুকিং আইডি: ' + b.id;
    return 'mailto:' + BIZ_CONFIG.email + '?subject=' + encodeURIComponent(subject) + '&body=' + encodeURIComponent(body);
  }
  function bookingsToCsv() {
    var rows = [['বুকিং আইডি', 'তারিখ', 'সময়', 'সেবা', 'টাকা', 'নাম', 'ফোন', 'অবস্থা']];
    getBookings().forEach(function (b) {
      rows.push([b.id, b.date, b.slot, b.serviceName, b.price, b.name, b.phone, b.status]);
    });
    return rows.map(function (r) { return r.map(csvCell).join(','); }).join('\\n');
  }
  // ---- Admin starter (D3) — on-device passcode, set by the owner ----
  function sha256Hex(msg) {
    function rr(v, a) { return (v >>> a) | (v << (32 - a)); }
    var maxWord = Math.pow(2, 32);
    var result = '';
    var words = [];
    var bytes = unescape(encodeURIComponent(String(msg || '')));
    var bitLen = bytes.length * 8;
    var hash = sha256Hex.h = sha256Hex.h || [];
    var k = sha256Hex.k = sha256Hex.k || [];
    var primeCounter = k.length;
    var isComposite = {};
    for (var candidate = 2; primeCounter < 64; candidate++) {
      if (!isComposite[candidate]) {
        for (var i = 0; i < 313; i += candidate) isComposite[i] = candidate;
        hash[primeCounter] = (Math.pow(candidate, 0.5) * maxWord) | 0;
        k[primeCounter++] = (Math.pow(candidate, 1 / 3) * maxWord) | 0;
      }
    }
    bytes += '\\x80';
    while (bytes.length % 64 - 56) bytes += '\\x00';
    for (var i = 0; i < bytes.length; i++) {
      var j = bytes.charCodeAt(i);
      if (j >> 8) return '';
      words[i >> 2] |= j << ((3 - i) % 4) * 8;
    }
    words[words.length] = (bitLen / maxWord) | 0;
    words[words.length] = bitLen;
    for (var j = 0; j < words.length;) {
      var w = words.slice(j, j += 16);
      var oldHash = hash;
      hash = hash.slice(0, 8);
      for (var i = 0; i < 64; i++) {
        var w15 = w[i - 15], w2 = w[i - 2];
        var a = hash[0], e = hash[4];
        var temp1 = hash[7]
          + (rr(e, 6) ^ rr(e, 11) ^ rr(e, 25))
          + ((e & hash[5]) ^ ((~e) & hash[6]))
          + k[i]
          + (w[i] = (i < 16) ? w[i] : (w[i - 16] + (rr(w15, 7) ^ rr(w15, 18) ^ (w15 >>> 3)) + w[i - 7] + (rr(w2, 17) ^ rr(w2, 19) ^ (w2 >>> 10))) | 0);
        var temp2 = (rr(a, 2) ^ rr(a, 13) ^ rr(a, 22)) + ((a & hash[1]) ^ (a & hash[2]) ^ (hash[1] & hash[2]));
        hash = [(temp1 + temp2) | 0].concat(hash);
        hash[4] = (hash[4] + temp1) | 0;
      }
      for (var i = 0; i < 8; i++) hash[i] = (hash[i] + oldHash[i]) | 0;
    }
    for (var i = 0; i < 8; i++) {
      for (var j = 3; j + 1; j--) {
        var b = (hash[i] >> (j * 8)) & 255;
        result += ((b < 16) ? 0 : '') + b.toString(16);
      }
    }
    return result;
  }
  function adminFailKey() { return 'biz-admin-fail-' + BIZ_CONFIG.slug + '-v1'; }
  function readAdminFails() {
    var f = readStore(adminFailKey());
    return (f && typeof f === 'object') ? f : { count: 0, lockedUntil: 0 };
  }
  function isAdminLocked() {
    return readAdminFails().lockedUntil > Date.now();
  }
  function isAdminSetup() {
    var v = readStore(adminPassKey());
    return typeof v === 'string' && v.length >= 4;
  }
  // R1 L5: the stored passcode hash is salted (sha256:<salt>:<hash>) —
  // two owners choosing the same passcode no longer store the same
  // value. Legacy unsalted 'sha256:<hash>' values still verify, and
  // are upgraded to the salted form on the next successful login.
  function newAdminSalt() {
    var chars = 'abcdef0123456789';
    var salt = '';
    for (var i = 0; i < 16; i++) salt += chars[Math.floor(Math.random() * 16)];
    return salt;
  }
  function setAdminPasscode(code) {
    var c = String(code || '');
    if (c.length < 4) return { ok: false, errors: ['পাসকোড কমপক্ষে ৪ অক্ষরের হতে হবে'] };
    var salt = newAdminSalt();
    writeStore(adminPassKey(), 'sha256:' + salt + ':' + sha256Hex(salt + ':' + c));
    writeStore(adminFailKey(), { count: 0, lockedUntil: 0 });
    return { ok: true };
  }
  function checkAdminPasscode(code) {
    if (!isAdminSetup() || isAdminLocked()) return false;
    var stored = readStore(adminPassKey());
    var c = String(code || '');
    var ok = false;
    if (typeof stored === 'string' && stored.indexOf('sha256:') === 0) {
      var parts = stored.split(':');
      if (parts.length === 3 && parts[1]) {
        // Salted form: sha256:<salt>:<hash>.
        ok = stored === 'sha256:' + parts[1] + ':' + sha256Hex(parts[1] + ':' + c);
      } else {
        // Legacy unsalted form: sha256:<hash> — verify, then upgrade.
        ok = stored === 'sha256:' + sha256Hex(c);
        if (ok) {
          var upSalt = newAdminSalt();
          writeStore(adminPassKey(), 'sha256:' + upSalt + ':' + sha256Hex(upSalt + ':' + c));
        }
      }
    } else {
      // Legacy plaintext value (pre-hash builds): accept once, re-hash.
      ok = stored === c;
      if (ok) {
        var ptSalt = newAdminSalt();
        writeStore(adminPassKey(), 'sha256:' + ptSalt + ':' + sha256Hex(ptSalt + ':' + c));
      }
    }
    if (ok) { writeStore(adminFailKey(), { count: 0, lockedUntil: 0 }); return true; }
    var f = readAdminFails();
    f.count = (f.count || 0) + 1;
    if (f.count >= 5) { f.lockedUntil = Date.now() + 5 * 60 * 1000; f.count = 0; }
    writeStore(adminFailKey(), f);
    return false;
  }
  // ---- Map embed (D4) — keyless embeds only, never a fake map ----
  function isAllowedMapUrl(url) {
    var u;
    try { u = new URL(String(url || '')); } catch (e) { return false; }
    if (u.protocol !== 'https:') return false;
    if (u.hostname === 'www.openstreetmap.org' && u.pathname.indexOf('/export/embed.html') === 0) return true;
    if (u.hostname === 'www.google.com' && u.pathname.indexOf('/maps/embed') === 0) return true;
    if (u.hostname === 'www.google.com' && u.pathname === '/maps' && u.search.indexOf('output=embed') !== -1) return true;
    if (u.hostname === 'maps.google.com' && u.pathname.indexOf('/maps/embed') === 0) return true;
    if (u.hostname === 'maps.google.com' && u.pathname === '/maps' && u.search.indexOf('output=embed') !== -1) return true;
    return false;
  }
  function normalizeMapUrl(url) {
    return isAllowedMapUrl(url) ? String(url).trim() : '';
  }
  // ---- Share buttons (D5) — no fake share counts ----
  function shareLinks(pageUrl, title) {
    var url = String(pageUrl || '');
    var t = String(title || BIZ_CONFIG.businessName);
    return {
      facebook: 'https://www.facebook.com/sharer/sharer.php?u=' + encodeURIComponent(url),
      whatsapp: 'https://wa.me/?text=' + encodeURIComponent(t + ' — ' + url),
      messenger: 'fb-messenger://share/?link=' + encodeURIComponent(url),
      x: 'https://twitter.com/intent/tweet?url=' + encodeURIComponent(url) + '&text=' + encodeURIComponent(t),
      copy: url
    };
  }
  function sharePage(title, text, url) {
    var links = shareLinks(url, title);
    if (typeof navigator !== 'undefined' && navigator && navigator.share) {
      try {
        // R1 L6: navigator.share() returns a promise — a dismissed
        // share sheet rejects it, which the try/catch cannot see (it
        // only catches a synchronous throw). Swallow the rejection;
        // the share already happened or the user cancelled it.
        var sharePromise = navigator.share({ title: title, text: text, url: url });
        if (sharePromise && typeof sharePromise.catch === 'function') sharePromise.catch(function () {});
        return { method: 'webshare', links: links };
      } catch (e) { /* fall through to clipboard */ }
    }
    if (typeof navigator !== 'undefined' && navigator && navigator.clipboard && navigator.clipboard.writeText) {
      try {
        // R5 L3: writeText is async — a rejection is invisible to
        // this try/catch, so fall back to the copy prompt on it
        // instead of reporting a copy that never happened.
        var clipPromise = navigator.clipboard.writeText(String(url || ''));
        if (clipPromise && typeof clipPromise.catch === 'function') {
          clipPromise.catch(function () {
            if (typeof window !== 'undefined' && window.prompt) window.prompt('লিংকটি কপি করুন:', String(url || ''));
          });
        }
        return { method: 'clipboard', links: links };
      } catch (e) { /* fall through to plain links */ }
    }
    return { method: 'links', links: links };
  }
  // ---- Rendering (DOM-guarded; every render escapes owner content) ----
  function el(id) {
    if (typeof document === 'undefined') return null;
    return document.getElementById(id);
  }
  function bnDigits(n) {
    return String(n).replace(/\\d/g, function (d) { return '০১২৩৪৫৬৭৮৯'[Number(d)]; });
  }
  function hourLabel(h) {
    var hh = parseInt(h, 10) || 0;
    if (hh === 0) return 'রাত ১২টা';
    if (hh < 12) return 'সকাল ' + bnDigits(hh) + 'টা';
    if (hh === 12) return 'দুপুর ১২টা';
    if (hh <= 15) return 'দুপুর ' + bnDigits(hh - 12) + 'টা';
    if (hh <= 18) return 'বিকেল ' + bnDigits(hh - 12) + 'টা';
    return 'রাত ' + bnDigits(hh - 12) + 'টা';
  }
  var WEEKDAYS_BN = ['রবিবার', 'সোমবার', 'মঙ্গলবার', 'বুধবার', 'বৃহস্পতিবার', 'শুক্রবার', 'শনিবার'];
  var WEEKDAYS_BN_SHORT = ['রবি', 'সোম', 'মঙ্গল', 'বুধ', 'বৃহস্পতি', 'শুক্র', 'শনি'];
  function renderHours() {
    if (typeof document === 'undefined') return;
    var closed = BIZ_CONFIG.closedWeekday;
    var openDays = [];
    for (var i = 1; i <= 6; i++) openDays.push(WEEKDAYS_BN[(closed + i) % 7]);
    var openLabel = openDays[0] + ' — ' + openDays[openDays.length - 1];
    var openShort = WEEKDAYS_BN_SHORT[(closed + 1) % 7] + '–' + WEEKDAYS_BN_SHORT[(closed + 6) % 7];
    var timeLabel = hourLabel(BIZ_CONFIG.openHour) + ' — ' + hourLabel(BIZ_CONFIG.closeHour);
    var setText = function (id, text) { var n = el(id); if (n) n.textContent = text; };
    setText('hoursOpenDays', openLabel);
    setText('hoursOpenTime', timeLabel);
    setText('hoursClosedDay', WEEKDAYS_BN[closed]);
    setText('hoursClosedTime', 'বন্ধ');
    setText('contactHours', 'সময়: ' + openShort + ' ' + timeLabel + ' (' + WEEKDAYS_BN[closed] + ' বন্ধ)');
  }
  function renderServices(gridId, cat) {
    var g = el(gridId);
    if (!g) return;
    var list = getServices(cat);
    if (!list.length) { g.innerHTML = '<p class="note">এই ক্যাটাগরিতে কোনো সেবা নেই।</p>'; return; }
    var html = '';
    list.forEach(function (s) {
      html += '<div class="card"><div class="pic">' + esc(s.emoji) + '</div><h3>' + esc(s.name) + '</h3><div class="pr">৳' + s.price + '<span class="old">' + s.durationMin + ' মিনিট</span></div><a class="btn" href="./booking.html?service=' + encodeURIComponent(s.id) + '">বুক করুন</a></div>';
    });
    g.innerHTML = html;
  }
  function renderSlots(boxId, dateStr, serviceId) {
    var box = el(boxId);
    if (!box) return;
    var svc = serviceId ? serviceById(serviceId) : null;
    var slots = slotsFor(dateStr, serviceId);
    if (!slots.length) {
      // R4 L8: the empty branch used to always say the slots were
      // BOOKED — but since R3 M2 slotsFor also returns [] when the
      // day's remaining slots have all passed their 30-minute lead,
      // so a late-day customer was told a day was fully booked when
      // nothing was booked at all.
      var emptyMsg = !dateStr ? 'প্রথমে তারিখ বাছুন।' : (isClosedDay(dateStr) ? 'ওই দিন বন্ধ থাকে — অন্য দিন বাছুন।' : 'ওই দিনের সব স্লট বুক হয়ে গেছে — অন্য দিন বাছুন।');
      if (dateStr && !isClosedDay(dateStr) && String(dateStr) === todayIso()) {
        // R5 L2: the last slot depends on the SERVICE's duration —
        // bridal (180 min) last starts 17:00, not 19:00 — so a
        // bridal customer at 17:45 was told the day was fully booked
        // when its slots had merely passed. Without a service keep
        // the generic last hour, as before.
        var lastStartHour = svc ? BIZ_CONFIG.closeHour - Math.ceil(svc.durationMin / 60) : BIZ_CONFIG.closeHour - 1;
        var lastSlot = ('0' + lastStartHour).slice(-2) + ':00';
        if (isTooSoonSlot(dateStr, lastSlot)) emptyMsg = 'আজকের বুকিংয়ের সময় পেরিয়ে গেছে — অন্য দিন বাছুন।';
      }
      box.innerHTML = '<p class="note">' + esc(emptyMsg) + '</p>';
      return;
    }
    var html = '';
    slots.forEach(function (s) {
      var label = svc ? esc(s) + ' – ' + esc(slotEndTime(s, svc.durationMin)) : esc(s);
      html += '<button type="button" class="slot" data-slot="' + esc(s) + '" onclick="pickSlot(&#39;' + s + '&#39;, this)">' + label + '</button>';
    });
    box.innerHTML = html;
  }
  function renderEnquiryList(boxId) {
    var box = el(boxId);
    if (!box) return;
    var list = getEnquiries();
    if (!list.length) { box.innerHTML = '<p class="note">এখনো কোনো জিজ্ঞাসা আসেনি।</p>'; return; }
    var html = '';
    list.forEach(function (e) {
      html += '<div class="row"><span><b>' + esc(e.subject) + '</b> — ' + esc(e.name) + (e.phone ? ' (' + esc(e.phone) + ')' : '') + '<br><small>' + esc(e.message) + '</small><br><small>' + esc(e.id) + ' • ' + esc(e.status === 'done' ? 'সম্পন্ন' : 'নতুন') + '</small></span><span><button onclick="Biz.markEnquiryDone(&#39;' + e.id + '&#39;);Biz.renderEnquiryList(&#39;' + boxId + '&#39;);">সম্পন্ন</button> <button onclick="Biz.deleteEnquiry(&#39;' + e.id + '&#39;);Biz.renderEnquiryList(&#39;' + boxId + '&#39;);">মুছুন</button></span></div>';
    });
    box.innerHTML = html;
  }
  function renderBookingList(boxId) {
    var box = el(boxId);
    if (!box) return;
    var list = getBookings().slice().sort(function (a, b) { return String(a.date).localeCompare(String(b.date)) || String(a.slot).localeCompare(String(b.slot)); });
    if (!list.length) { box.innerHTML = '<p class="note">এখনো কোনো বুকিং নেই।</p>'; return; }
    var html = '';
    list.forEach(function (b) {
      var status = b.status === 'cancelled' ? 'বাতিল' : (b.status === 'done' ? 'সম্পন্ন' : 'নতুন');
      // R2 L3: only a 'new' booking offers either transition — a done
      // booking cannot be cancelled and a cancelled one cannot be
      // marked done, so their buttons are not shown at all.
      var actions = b.status === 'new'
        ? '<span><button onclick="Biz.markBookingDone(&#39;' + b.id + '&#39;);Biz.renderBookingList(&#39;' + boxId + '&#39;);">সম্পন্ন</button> <button onclick="Biz.cancelBooking(&#39;' + b.id + '&#39;);Biz.renderBookingList(&#39;' + boxId + '&#39;);">বাতিল</button></span>'
        : '';
      html += '<div class="row"><span><b>' + esc(b.serviceName) + '</b> — ' + esc(b.date) + ' ' + esc(b.slot) + '<br><small>' + esc(b.name) + (b.phone ? ' (' + esc(b.phone) + ')' : '') + ' • ৳' + b.price + ' • ' + esc(b.id) + ' • ' + esc(status) + '</small></span>' + actions + '</div>';
    });
    box.innerHTML = html;
  }
  function renderBookingDetail(boxId) {
    var box = el(boxId);
    if (!box) return;
    var b = getLastBooking();
    if (!b) { box.innerHTML = '<p>কোনো বুকিং পাওয়া যায়নি।</p>'; return; }
    // R2 L3: the last-booking snapshot is written at booking time, so
    // a later status change (done/cancelled) is not in it — re-read
    // the live booking, or the detail page would show a stale status
    // and offer a cancel button for a finished booking.
    var fresh = getBooking(b.id);
    if (fresh) b = fresh;
    var status = b.status === 'cancelled' ? 'বাতিল করা হয়েছে' : (b.status === 'done' ? 'সম্পন্ন' : 'নিশ্চিত');
    var html = '<div class="row"><span>বুকিং আইডি</span><b>' + esc(b.id) + '</b></div>';
    html += '<div class="row"><span>সেবা</span><span>' + esc(b.serviceName) + '</span></div>';
    var bSvc = b.serviceId ? serviceById(b.serviceId) : null;
    html += '<div class="row"><span>তারিখ ও সময়</span><span>' + esc(b.date) + ' • ' + esc(b.slot) + (bSvc ? ' – ' + esc(slotEndTime(b.slot, bSvc.durationMin)) : '') + '</span></div>';
    html += '<div class="row"><span>টাকা</span><span>৳' + b.price + '</span></div>';
    html += '<div class="row"><span>নাম</span><span>' + esc(b.name) + '</span></div>';
    html += '<div class="row"><span>ফোন</span><span>' + esc(b.phone) + '</span></div>';
    html += '<div class="row"><span>অবস্থা</span><span>' + esc(status) + '</span></div>';
    if (b.note) html += '<div class="row"><span>নোট</span><span>' + esc(b.note) + '</span></div>';
    // R2 L3: a done or cancelled booking offers no cancel button —
    // cancelBooking would refuse it anyway, so hide the button.
    var cancelBtn = el('cancelBtn');
    if (cancelBtn) cancelBtn.style.display = (b.status === 'done' || b.status === 'cancelled') ? 'none' : '';
    if (b.status === 'new') {
      html += '<p class="note">বুকিং বাতিল করতে চাইলে নিচের বোতাম চাপুন।</p>';
      // R4 M2: the send path — without it the shop never learns of
      // the booking. WhatsApp / mailto when configured, else the
      // honest on-device note (same pattern as the enquiry form).
      var wa = bookingWhatsAppUrl(b);
      var mail = bookingMailto(b);
      if (wa || mail) html += '<p class="note">বুকিংটি পাঠালে দোকান থেকে ফোনে নিশ্চিত করা হবে।</p>';
      if (wa) html += '<p style="text-align:center;margin-top:14px"><a class="btn" href="' + esc(wa) + '" target="_blank" rel="noopener">হোয়াটসঅ্যাপে বুকিং পাঠান</a></p>';
      if (mail) html += '<p style="text-align:center;margin-top:10px"><a class="btn secondary" href="' + esc(mail) + '">ইমেইলে বুকিং পাঠান</a></p>';
      // R5 M2: a number that is set but unusable (e.g. '017…' typed
      // raw) normalizes to '' — say so plainly instead of the
      // "not set yet" note, so the owner knows what to fix.
      if (!wa && !mail && BIZ_CONFIG.whatsappNumber && !normalizeWhatsAppNumber(BIZ_CONFIG.whatsappNumber)) html += '<p class="setup">হোয়াটসঅ্যাপ নম্বরটি সঠিক ফরম্যাটে বসানো হয়নি (8801XXXXXXXXX) — বুকিংটি এই ডিভাইসে সংরক্ষিত হয়েছে। দোকানকে জানাতে নিজে ফোন করুন।</p>';
      else if (!wa && !mail) html += '<p class="setup">হোয়াটসঅ্যাপ নম্বর বা ইমেইল এখনো বসানো হয়নি — বুকিংটি এই ডিভাইসে সংরক্ষিত হয়েছে। দোকানকে জানাতে নিজে ফোন করুন।</p>';
    }
    box.innerHTML = html;
  }
  function renderContact() {
    if (typeof document === 'undefined') return;
    var wa = el('contactWhatsApp');
    if (wa) {
      var waNum = normalizeWhatsAppNumber(BIZ_CONFIG.whatsappNumber);
      if (waNum) {
        wa.innerHTML = '<a class="btn" href="https://wa.me/' + waNum + '" target="_blank" rel="noopener">হোয়াটসঅ্যাপে মেসেজ করুন</a>';
      } else {
        wa.innerHTML = '<p class="setup">ব্যবসার মালিকের জন্য: BIZ_CONFIG-এ আপনার WhatsApp নম্বর বসান।</p>';
      }
    }
    var foot = el('footerContact');
    if (foot) {
      var parts = ['© ২০২৬ ' + BIZ_CONFIG.businessName + ' • রংপুর'];
      var footWaNum = normalizeWhatsAppNumber(BIZ_CONFIG.whatsappNumber);
      if (footWaNum) parts.push('হোয়াটসঅ্যাপ: ' + footWaNum);
      if (BIZ_CONFIG.email) parts.push('ইমেইল: ' + BIZ_CONFIG.email);
      foot.textContent = parts.join(' • ');
    }
  }
  function renderMap(boxId) {
    var box = el(boxId);
    if (!box) return;
    var url = normalizeMapUrl(BIZ_CONFIG.mapEmbedUrl);
    if (!url) {
      box.innerHTML = '<p class="setup">মানচিত্র এখনো বসানো হয়নি — ব্যবসার মালিক BIZ_CONFIG-এ OpenStreetMap বা Google Maps-এর embed লিংক বসালে এখানে মানচিত্র দেখাবে।</p>';
      return;
    }
    box.innerHTML = '<iframe src="' + esc(url) + '" width="100%" height="300" style="border:0;border-radius:12px" loading="lazy" title="মানচিত্র"></iframe>';
  }
  function renderShareButtons(boxId, pageUrl, title) {
    var box = el(boxId);
    if (!box) return;
    var links = shareLinks(pageUrl || (typeof location !== 'undefined' ? location.href : ''), title);
    var html = '<div class="share-row">';
    html += '<a class="share-btn" href="' + esc(links.facebook) + '" target="_blank" rel="noopener">ফেসবুক</a>';
    html += '<a class="share-btn" href="' + esc(links.whatsapp) + '" target="_blank" rel="noopener">হোয়াটসঅ্যাপ</a>';
    html += '<a class="share-btn" href="' + esc(links.messenger) + '">মেসেঞ্জার</a>';
    html += '<a class="share-btn" href="' + esc(links.x) + '" target="_blank" rel="noopener">এক্স (X)</a>';
    html += '<button class="share-btn" type="button" onclick="copyPageLink()">লিংক কপি করুন</button>';
    html += '</div><p class="note">মেসেঞ্জার বোতাম ফোনে মেসেঞ্জার অ্যাপে খুলবে।</p>';
    box.innerHTML = html;
  }
  function initPage() {
    renderHours();
    renderContact();
  }
  return {
    config: BIZ_CONFIG,
    services: SERVICES,
    getServices: getServices,
    serviceById: serviceById,
    validatePhone: validatePhone,
    normalizeWhatsAppNumber: normalizeWhatsAppNumber,
    validateEnquiry: validateEnquiry,
    getEnquiries: getEnquiries,
    saveEnquiry: saveEnquiry,
    markEnquiryDone: markEnquiryDone,
    deleteEnquiry: deleteEnquiry,
    buildEnquiryWhatsAppMessage: buildEnquiryWhatsAppMessage,
    enquiryWhatsAppUrl: enquiryWhatsAppUrl,
    enquiryMailto: enquiryMailto,
    buildBookingWhatsAppMessage: buildBookingWhatsAppMessage,
    bookingWhatsAppUrl: bookingWhatsAppUrl,
    bookingMailto: bookingMailto,
    enquiriesToCsv: enquiriesToCsv,
    slotsFor: slotsFor,
    slotEndTime: slotEndTime,
    renderHours: renderHours,
    isAdminLocked: isAdminLocked,
    isSlotTaken: isSlotTaken,
    validateBooking: validateBooking,
    getBookings: getBookings,
    getBooking: getBooking,
    addBooking: addBooking,
    cancelBooking: cancelBooking,
    markBookingDone: markBookingDone,
    rescheduleBooking: rescheduleBooking,
    getLastBooking: getLastBooking,
    bookingsToCsv: bookingsToCsv,
    isAdminSetup: isAdminSetup,
    setAdminPasscode: setAdminPasscode,
    checkAdminPasscode: checkAdminPasscode,
    isAllowedMapUrl: isAllowedMapUrl,
    normalizeMapUrl: normalizeMapUrl,
    shareLinks: shareLinks,
    sharePage: sharePage,
    renderServices: renderServices,
    renderSlots: renderSlots,
    renderEnquiryList: renderEnquiryList,
    renderBookingList: renderBookingList,
    renderBookingDetail: renderBookingDetail,
    renderContact: renderContact,
    renderMap: renderMap,
    renderShareButtons: renderShareButtons,
    initPage: initPage
  };
})();

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { Biz.initPage(); });
  } else {
    Biz.initPage();
  }
}
`;

export const BUSINESS_CSS = `*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'Hind Siliguri','Noto Sans Bengali',system-ui,sans-serif;background:#f0fdfa;color:#0f172a;line-height:1.7}
a{text-decoration:none;color:inherit}
header{background:#fff;border-bottom:1px solid #ccfbf1;position:sticky;top:0;z-index:10}
.nav{max-width:1020px;margin:0 auto;padding:12px 20px;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}
.logo{font-size:20px;font-weight:800;color:#0f766e}
.nav-links{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.nav-links a{color:#0f766e;padding:8px 12px;border-radius:999px;font-size:14px;font-weight:700}
.nav-links a.on{background:#0d9488;color:#fff}
.hero{background:linear-gradient(135deg,#14b8a6,#0f766e);color:#fff;text-align:center;padding:48px 20px}
.hero h1{font-size:32px;margin-bottom:8px}
.hero p{opacity:.92}
.wrap{max-width:1020px;margin:0 auto;padding:28px 20px}
.wrap h1{font-size:26px;color:#115e59;margin-bottom:6px}
.wrap h2{font-size:20px;color:#115e59;margin:26px 0 12px}
.sub{color:#475569;margin-bottom:20px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:16px}
.card{background:#fff;border:1px solid #ccfbf1;border-radius:16px;padding:18px;text-align:center}
.card .pic{font-size:52px;margin-bottom:8px}
.card h3{font-size:16px}
.card .pr{color:#0d9488;font-weight:800;font-size:19px;margin:6px 0}
.card .old{color:#94a3b8;font-size:13px;margin-left:6px;font-weight:400}
.card .btn{margin-top:10px}
.box{background:#fff;border:1px solid #ccfbf1;border-radius:16px;padding:20px;margin-top:8px}
.box h2{font-size:19px;color:#115e59;margin-bottom:10px}
.row{display:flex;justify-content:space-between;gap:12px;padding:10px 0;border-bottom:1px dashed #ccfbf1;align-items:center;flex-wrap:wrap}
.row:last-child{border-bottom:0}
.row button{border:1px solid #99f6e4;background:#fff;color:#0f766e;padding:6px 14px;border-radius:999px;font-weight:700;cursor:pointer;font-size:13px;font-family:inherit}
.total{font-weight:800;font-size:18px;margin-top:12px;text-align:right}
.btn{display:block;background:#0d9488;color:#fff;border:0;padding:12px 26px;border-radius:999px;font-weight:800;cursor:pointer;width:100%;font-size:16px;font-family:inherit;margin-top:12px;text-align:center}
.btn.secondary{background:#fff;color:#0f766e;border:2px solid #0d9488}
label{display:block;font-weight:700;margin:14px 0 4px;font-size:14px;color:#115e59}
input[type=text],input[type=tel],input[type=date],input[type=email],input[type=password],select,textarea{width:100%;padding:11px 14px;border:1px solid #99f6e4;border-radius:12px;font-size:15px;font-family:inherit;background:#fff}
.slots{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px}
.slot{border:1px solid #99f6e4;background:#fff;color:#0f766e;padding:9px 16px;border-radius:999px;font-weight:700;cursor:pointer;font-size:14px;font-family:inherit}
.slot.on{background:#0d9488;color:#fff}
.share-row{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px}
.share-btn{border:1px solid #99f6e4;background:#fff;color:#0f766e;padding:9px 16px;border-radius:999px;font-weight:700;cursor:pointer;font-size:14px;font-family:inherit;text-decoration:none}
.note{text-align:center;color:#64748b;font-size:13px;margin-top:22px}
.setup{background:#fef9c3;border:1px solid #facc15;border-radius:12px;padding:12px 16px;font-size:14px;color:#713f12;margin:16px 0}
.err{color:#b91c1c;font-size:13px;margin-top:4px}
.hours{width:100%;border-collapse:collapse;margin-top:8px}
.hours td{padding:8px 4px;border-bottom:1px dashed #ccfbf1;font-size:14px}
.hours td:last-child{text-align:right;font-weight:700}
footer{background:#134e4a;color:#99f6e4;text-align:center;padding:22px;font-size:13px}
@media (max-width:640px){.hero h1{font-size:26px}.grid{grid-template-columns:repeat(auto-fill,minmax(160px,1fr))}.nav{padding:10px 14px}}
`;

const BIZ_HEAD = (title: string, desc: string, noindex = false): string => `<!DOCTYPE html>
<html lang="bn">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="theme-color" content="#0f766e">
<title>${title}</title>
<meta name="description" content="${desc}">
${noindex ? '<meta name="robots" content="noindex">' : ''}
<meta property="og:title" content="${title}">
<meta property="og:description" content="${desc}">
<meta property="og:type" content="website">
<link rel="stylesheet" href="./business.css">
</head>
`;

const BIZ_HEADER = (on: string): string => `<body>
<header><div class="nav"><div class="logo">💇 রূপসী বিউটি পার্লার</div><nav class="nav-links"><a href="./index.html"${on === 'home' ? ' class="on"' : ''}>হোম</a><a href="./booking.html"${on === 'booking' ? ' class="on"' : ''}>বুকিং</a><a href="./contact.html"${on === 'contact' ? ' class="on"' : ''}>যোগাযোগ</a><a href="./admin.html"${on === 'admin' ? ' class="on"' : ''}>অ্যাডমিন</a></nav></div></header>
`;

const BIZ_FOOTER = `<footer><div id="footerContact">© ২০২৬ রূপসী বিউটি পার্লার • রংপুর</div></footer>
<script src="./business.js"></script>
</body>
</html>`;

const BIZ_SHARE_BLOCK = `<div class="box"><h2>শেয়ার করুন</h2><div id="shareBox"></div></div>
<script>document.addEventListener('DOMContentLoaded', function () { Biz.renderShareButtons('shareBox'); });</script>`;

export const BIZ_INDEX_HTML = BIZ_HEAD('রূপসী বিউটি পার্লার — রংপুর', 'রূপসী বিউটি পার্লার: চুল কাটা, ফেসিয়াল, মেহেদি, ব্রাইডাল প্যাকেজ — অনলাইনে বুকিং করুন, রংপুরে।') + BIZ_HEADER('home') + `<div class="hero"><h1>রূপসী বিউটি পার্লার</h1><p>চুল, ত্বক আর ব্রাইডাল — যত্নে সাজান নিজেকে। অনলাইনে বুকিং করুন।</p></div>
<div class="wrap">
<h2>আমাদের সেবা</h2>
<div class="grid" id="servicesGrid"></div>
<div class="box"><h2>কাজের সময়</h2>
<table class="hours">
<tr><td id="hoursOpenDays">শনিবার — বৃহস্পতিবার</td><td id="hoursOpenTime">সকাল ১০টা — রাত ৮টা</td></tr>
<tr><td id="hoursClosedDay">শুক্রবার</td><td id="hoursClosedTime">বন্ধ</td></tr><!-- BIZ_CONFIG.openHour / closeHour / closedWeekday — renderHours() overwrites this table from the config at runtime. -->
</table>
<p class="note">বুকিং করতে <a href="./booking.html" style="color:#0d9488;font-weight:700">বুকিং পাতায়</a> যান।</p>
</div>
<div class="box"><h2>আমাদের খুঁজুন</h2><div id="mapBox"></div></div>
${BIZ_SHARE_BLOCK}
</div>
<script>
document.addEventListener('DOMContentLoaded', function () { Biz.renderServices('servicesGrid', 'all');
Biz.renderHours();
Biz.renderMap('mapBox'); });
</script>
` + BIZ_FOOTER;

export const BIZ_BOOKING_HTML = BIZ_HEAD('বুকিং করুন — রূপসী বিউটি পার্লার', 'রূপসী বিউটি পার্লারে সেবা বুক করুন: সেবা, তারিখ ও সময় বাছুন — বুকিং এই ডিভাইসেই সংরক্ষিত হয়।', true) + BIZ_HEADER('booking') + `<div class="wrap">
<h1>বুকিং করুন</h1>
<p class="sub">সেবা, তারিখ ও সময় বাছুন — বুকিং এই ডিভাইসেই সংরক্ষিত হয়। WhatsApp বা ইমেইলে পাঠালে দোকান থেকে নিশ্চিত করা হবে।</p>
<form id="bookingForm" onsubmit="return submitBooking(event)">
<label for="serviceSel">সেবা</label>
<select id="serviceSel" onchange="onServiceChange()"></select>
<label for="bookDate">তারিখ</label>
<input type="date" id="bookDate" onchange="onDateChange()">
<label>সময় (স্লট)</label>
<div class="slots" id="slotBox"><p class="note">প্রথমে তারিখ বাছুন।</p></div>
<input type="hidden" id="bookSlot" value="">
<label for="bookName">আপনার নাম</label>
<input type="text" id="bookName">
<label for="bookPhone">মোবাইল নম্বর</label>
<input type="tel" id="bookPhone">
<small style="color:#64748b">01 দিয়ে শুরু, মোট ১১ সংখ্যা।</small>
<label for="bookNote">নোট (ঐচ্ছিক)</label>
<textarea id="bookNote" rows="2"></textarea>
<p class="err" id="bookError"></p>
<button class="btn" type="submit">বুকিং নিশ্চিত করুন</button>
</form>
${BIZ_SHARE_BLOCK}
</div>
<script>
var selectedSlot = '';
function fillServices() {
  var sel = document.getElementById('serviceSel');
  var html = '';
  Biz.getServices('all').forEach(function (s) {
    html += '<option value="' + s.id + '">' + s.name + ' — ৳' + s.price + ' (' + s.durationMin + ' মিনিট)</option>';
  });
  sel.innerHTML = html;
  var pre = new URLSearchParams(window.location.search).get('service');
  if (pre && Biz.serviceById(pre)) sel.value = pre;
}
function onServiceChange() { onDateChange(); }
function onDateChange() {
  selectedSlot = '';
  document.getElementById('bookSlot').value = '';
  var date = document.getElementById('bookDate').value;
  Biz.renderSlots('slotBox', date, document.getElementById('serviceSel').value);
}
function pickSlot(slot, btn) {
  selectedSlot = slot;
  document.getElementById('bookSlot').value = slot;
  var buttons = document.querySelectorAll('#slotBox .slot');
  for (var i = 0; i < buttons.length; i++) buttons[i].classList.remove('on');
  btn.classList.add('on');
}
function copyPageLink() {
  var url = window.location.href;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    // R5 L3: alert only AFTER the write settles — the old code
    // alerted synchronously and left a rejection unhandled, so a
    // denied copy still claimed success. On rejection, fall back
    // to the copy prompt, as the no-clipboard branch already does.
    var copyPromise = navigator.clipboard.writeText(url);
    if (copyPromise && typeof copyPromise.then === 'function') {
      copyPromise.then(function () { alert('লিংক কপি হয়েছে।'); }).catch(function () { window.prompt('লিংকটি কপি করুন:', url); });
    } else {
      alert('লিংক কপি হয়েছে।');
    }
  } else {
    window.prompt('লিংকটি কপি করুন:', url);
  }
}
document.addEventListener('DOMContentLoaded', function () {
  fillServices();
  // R3 L3: past dates are not offered in the picker (validateBooking
  // still rejects them on submit) — same pattern as the salon starter.
  var _bookDateEl = document.getElementById('bookDate');
  if (_bookDateEl) {
    var _t = new Date();
    _bookDateEl.min = _t.getFullYear() + '-' + ('0' + (_t.getMonth() + 1)).slice(-2) + '-' + ('0' + _t.getDate()).slice(-2);
  }
});
function submitBooking(ev) {
  ev.preventDefault();
  var form = {
    serviceId: document.getElementById('serviceSel').value,
    date: document.getElementById('bookDate').value,
    slot: document.getElementById('bookSlot').value,
    name: document.getElementById('bookName').value,
    phone: document.getElementById('bookPhone').value,
    note: document.getElementById('bookNote').value
  };
  var res = Biz.addBooking(form);
  var errBox = document.getElementById('bookError');
  if (!res.ok) { errBox.textContent = res.errors.join(' • '); return false; }
  errBox.textContent = '';
  window.location.href = './booking-success.html';
  return false;
}
</script>
` + BIZ_FOOTER;

export const BIZ_BOOKING_SUCCESS_HTML = BIZ_HEAD('বুকিং সম্পন্ন হয়েছে — রূপসী বিউটি পার্লার', 'আপনার বুকিংটি সম্পন্ন হয়েছে। বুকিং আইডি ও বিবরণ এখানে দেখুন।', true) + BIZ_HEADER('booking') + `<div class="wrap">
<h1>বুকিং সম্পন্ন হয়েছে</h1>
<p class="sub">ধন্যবাদ! আপনার বুকিংটি সংরক্ষিত হয়েছে।</p>
<div class="box"><h2>বুকিংয়ের বিবরণ</h2><div id="bookingDetail"></div></div>
<p style="text-align:center;margin-top:16px"><button class="btn secondary" type="button" onclick="cancelMyBooking()" id="cancelBtn">বুকিং বাতিল করুন</button></p>
<p style="text-align:center;margin-top:12px"><a href="./booking.html">আরেকটি বুকিং করুন</a></p>
${BIZ_SHARE_BLOCK}
</div>
<script>
document.addEventListener('DOMContentLoaded', function () { Biz.renderBookingDetail('bookingDetail'); });
function copyPageLink() {
  var url = window.location.href;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    // R5 L3: alert only AFTER the write settles — the old code
    // alerted synchronously and left a rejection unhandled, so a
    // denied copy still claimed success. On rejection, fall back
    // to the copy prompt, as the no-clipboard branch already does.
    var copyPromise = navigator.clipboard.writeText(url);
    if (copyPromise && typeof copyPromise.then === 'function') {
      copyPromise.then(function () { alert('লিংক কপি হয়েছে।'); }).catch(function () { window.prompt('লিংকটি কপি করুন:', url); });
    } else {
      alert('লিংক কপি হয়েছে।');
    }
  } else {
    window.prompt('লিংকটি কপি করুন:', url);
  }
}
function cancelMyBooking() {
  var b = Biz.getLastBooking();
  if (!b) return;
  if (!confirm('এই বুকিংটি বাতিল করতে চান?')) return;
  Biz.cancelBooking(b.id);
  Biz.renderBookingDetail('bookingDetail');
  document.getElementById('cancelBtn').style.display = 'none';
}
</script>
` + BIZ_FOOTER;

export const BIZ_CONTACT_HTML = BIZ_HEAD('যোগাযোগ — রূপসী বিউটি পার্লার', 'রূপসী বিউটি পার্লারের সাথে যোগাযোগ করুন: জিজ্ঞাসা পাঠান, হোয়াটসঅ্যাপে মেসেজ করুন বা মানচিত্র দেখুন।') + BIZ_HEADER('contact') + `<div class="wrap">
<h1>যোগাযোগ</h1>
<p class="sub">যেকোনো জিজ্ঞাসা পাঠান — উত্তর দেওয়া হবে ফোনে বা হোয়াটসঅ্যাপে।</p>
<div class="box"><h2>জিজ্ঞাসা পাঠান</h2>
<form id="enquiryForm" onsubmit="return submitEnquiry(event)">
<label for="enqName">আপনার নাম</label>
<input type="text" id="enqName">
<label for="enqPhone">মোবাইল নম্বর (ঐচ্ছিক)</label>
<input type="tel" id="enqPhone">
<label for="enqSubject">বিষয়</label>
<select id="enqSubject">
<option value="সাধারণ জিজ্ঞাসা">সাধারণ জিজ্ঞাসা</option>
<option value="সেবার দাম">সেবার দাম</option>
<option value="বুকিং সংক্রান্ত">বুকিং সংক্রান্ত</option>
<option value="অভিযোগ">অভিযোগ</option>
</select>
<label for="enqMessage">আপনার বার্তা</label>
<textarea id="enqMessage" rows="4"></textarea>
<p class="err" id="enqError"></p>
<button class="btn" type="submit">জিজ্ঞাসা পাঠান</button>
</form>
<p class="note" id="enqNote" style="display:none">জিজ্ঞাসাটি এই ডিভাইসে সংরক্ষিত হয়েছে — অ্যাডমিন পাতায় দেখা যাবে।</p>
<div id="sendLinks" style="display:none;margin-top:14px"></div>
</div>
<div class="box"><h2>সরাসরি যোগাযোগ</h2>
<p>ঠিকানা: রংপুর, বাংলাদেশ</p>
<p id="contactHours">সময়: শনি–বৃহ সকাল ১০টা — রাত ৮টা (শুক্রবার বন্ধ)</p><!-- BIZ_CONFIG.openHour / closeHour / closedWeekday — renderHours() overwrites this line from the config at runtime. -->
<div id="contactWhatsApp" style="margin-top:16px"></div>
</div>
<div class="box"><h2>আমাদের খুঁজুন</h2><div id="mapBox"></div></div>
${BIZ_SHARE_BLOCK}
</div>
<script>
document.addEventListener('DOMContentLoaded', function () { Biz.renderHours(); Biz.renderMap('mapBox'); });
function copyPageLink() {
  var url = window.location.href;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    // R5 L3: alert only AFTER the write settles — the old code
    // alerted synchronously and left a rejection unhandled, so a
    // denied copy still claimed success. On rejection, fall back
    // to the copy prompt, as the no-clipboard branch already does.
    var copyPromise = navigator.clipboard.writeText(url);
    if (copyPromise && typeof copyPromise.then === 'function') {
      copyPromise.then(function () { alert('লিংক কপি হয়েছে।'); }).catch(function () { window.prompt('লিংকটি কপি করুন:', url); });
    } else {
      alert('লিংক কপি হয়েছে।');
    }
  } else {
    window.prompt('লিংকটি কপি করুন:', url);
  }
}
function submitEnquiry(ev) {
  ev.preventDefault();
  var form = {
    name: document.getElementById('enqName').value,
    phone: document.getElementById('enqPhone').value,
    subject: document.getElementById('enqSubject').value,
    message: document.getElementById('enqMessage').value
  };
  var res = Biz.saveEnquiry(form);
  var errBox = document.getElementById('enqError');
  if (!res.ok) { errBox.textContent = res.errors.join(' • '); return false; }
  errBox.textContent = '';
  document.getElementById('enqNote').style.display = '';
  var links = document.getElementById('sendLinks');
  var html = '';
  var wa = Biz.enquiryWhatsAppUrl(res.enquiry);
  if (wa) html += '<a class="btn" href="' + wa + '" target="_blank" rel="noopener">হোয়াটসঅ্যাপে পাঠান</a>';
  var mail = Biz.enquiryMailto(res.enquiry);
  if (mail) html += '<a class="btn secondary" href="' + mail + '">ইমেইলে পাঠান</a>';
  if (!wa && !mail && Biz.config.whatsappNumber && Biz.normalizeWhatsAppNumber && !Biz.normalizeWhatsAppNumber(Biz.config.whatsappNumber)) html += '<p class="setup">হোয়াটসঅ্যাপ নম্বরটি সঠিক ফরম্যাটে বসানো হয়নি (8801XXXXXXXXX) — জিজ্ঞাসাটি এই ডিভাইসে সংরক্ষিত হয়েছে।</p>';
  else if (!wa && !mail) html += '<p class="setup">হোয়াটসঅ্যাপ নম্বর বা ইমেইল এখনো বসানো হয়নি — জিজ্ঞাসাটি এই ডিভাইসে সংরক্ষিত হয়েছে।</p>';
  links.innerHTML = html;
  links.style.display = '';
  document.getElementById('enquiryForm').reset();
  return false;
}
</script>
` + BIZ_FOOTER;

export const BIZ_ADMIN_HTML = BIZ_HEAD('অ্যাডমিন — রূপসী বিউটি পার্লার', 'রূপসী বিউটি পার্লারের অ্যাডমিন পাতা: বুকিং ও জিজ্ঞাসা দেখুন, সম্পন্ন করুন, CSV ডাউনলোড করুন।', true) + BIZ_HEADER('admin') + `<div class="wrap">
<h1>অ্যাডমিন</h1>
<p class="sub">বুকিং ও জিজ্ঞাসা এই ডিভাইসেই সংরক্ষিত থাকে — এই পাতা শুধু এই ডিভাইসে খোলা যায়।</p>
<div class="box" id="passSetupBox" style="display:none"><h2>পাসকোড সেট করুন</h2>
<p>প্রথমবার ব্যবহারের জন্য একটি পাসকোড সেট করুন — এই পাসকোড শুধু এই ডিভাইসে হ্যাশ আকারে থাকবে, কোথাও পাঠানো হয় না। এটি ডিভাইস লক, সার্ভারের নিরাপত্তা নয়।</p>
<label for="newPass">নতুন পাসকোড (কমপক্ষে ৪ অক্ষর)</label>
<input type="password" id="newPass">
<p class="err" id="passSetupError"></p>
<button class="btn" type="button" onclick="setupPass()">পাসকোড সেট করুন</button>
</div>
<div class="box" id="passLoginBox" style="display:none"><h2>পাসকোড দিন</h2>
<label for="adminPass">পাসকোড</label>
<input type="password" id="adminPass">
<p class="err" id="passLoginError"></p>
<button class="btn" type="button" onclick="unlockAdmin()">অ্যাডমিন খুলুন</button>
</div>
<div id="adminContent" style="display:none">
<div class="box"><h2>বুকিংগুলো</h2><div id="adminBookings"></div>
<p style="text-align:center;margin-top:12px"><button class="btn secondary" type="button" onclick="downloadCsv('bookings')">বুকিং CSV ডাউনলোড</button></p>
</div>
<div class="box"><h2>জিজ্ঞাসাগুলো</h2><div id="adminEnquiries"></div>
<p style="text-align:center;margin-top:12px"><button class="btn secondary" type="button" onclick="downloadCsv('enquiries')">জিজ্ঞাসা CSV ডাউনলোড</button></p>
</div>
</div>
</div>
<script>
function showAdmin() {
  document.getElementById('passSetupBox').style.display = 'none';
  document.getElementById('passLoginBox').style.display = 'none';
  document.getElementById('adminContent').style.display = '';
  Biz.renderBookingList('adminBookings');
  Biz.renderEnquiryList('adminEnquiries');
}
document.addEventListener('DOMContentLoaded', function () { 
if (Biz.isAdminSetup()) {
  document.getElementById('passLoginBox').style.display = '';
} else {
  document.getElementById('passSetupBox').style.display = '';
}
 });
function setupPass() {
  var res = Biz.setAdminPasscode(document.getElementById('newPass').value);
  var errBox = document.getElementById('passSetupError');
  if (!res.ok) { errBox.textContent = res.errors.join(' • '); return; }
  errBox.textContent = '';
  showAdmin();
}
function unlockAdmin() {
  var errBox = document.getElementById('passLoginError');
  if (Biz.isAdminLocked && Biz.isAdminLocked()) { errBox.textContent = 'অনেকবার ভুল পাসকোড দেওয়া হয়েছে — ৫ মিনিট পর আবার চেষ্টা করুন।'; return; }
  var ok = Biz.checkAdminPasscode(document.getElementById('adminPass').value);
  if (!ok) { errBox.textContent = Biz.isAdminLocked && Biz.isAdminLocked() ? 'অনেকবার ভুল পাসকোড দেওয়া হয়েছে — ৫ মিনিট পর আবার চেষ্টা করুন।' : 'পাসকোড সঠিক নয়'; return; }
  errBox.textContent = '';
  showAdmin();
}
function downloadCsv(kind) {
  var csv = kind === 'bookings' ? Biz.bookingsToCsv() : Biz.enquiriesToCsv();
  var blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' });
  var a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = kind === 'bookings' ? 'bookings.csv' : 'enquiries.csv';
  a.click();
  setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
}
function copyPageLink() {
  var url = window.location.href;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    // R5 L3: alert only AFTER the write settles — the old code
    // alerted synchronously and left a rejection unhandled, so a
    // denied copy still claimed success. On rejection, fall back
    // to the copy prompt, as the no-clipboard branch already does.
    var copyPromise = navigator.clipboard.writeText(url);
    if (copyPromise && typeof copyPromise.then === 'function') {
      copyPromise.then(function () { alert('লিংক কপি হয়েছে।'); }).catch(function () { window.prompt('লিংকটি কপি করুন:', url); });
    } else {
      alert('লিংক কপি হয়েছে।');
    }
  } else {
    window.prompt('লিংকটি কপি করুন:', url);
  }
}
</script>
` + BIZ_FOOTER;

export const BUSINESS_FILES: Array<{ path: string; html: string }> = [
  { path: 'business.js', html: BUSINESS_JS },
  { path: 'business.css', html: BUSINESS_CSS },
  { path: 'booking.html', html: BIZ_BOOKING_HTML },
  { path: 'booking-success.html', html: BIZ_BOOKING_SUCCESS_HTML },
  { path: 'contact.html', html: BIZ_CONTACT_HTML },
  { path: 'admin.html', html: BIZ_ADMIN_HTML },
  { path: 'index.html', html: BIZ_INDEX_HTML },
];
