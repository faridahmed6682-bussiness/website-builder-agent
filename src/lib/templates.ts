/**
 * Static site templates — Step 11 (P1).
 *
 * Real, complete, single-file HTML templates that the user can apply with
 * ZERO model calls: "Use template" copies the template HTML through the
 * existing POST /api/tools/file-write path (which runs the deployHtmlFile
 * PWA path for projects/*.html) and shows the local preview. No provider
 * (Gemini / Groq / OpenRouter) is contacted at any step, and no API key is
 * needed. Templates are bundled here (not fetched) so they also work
 * offline. No template loads an external script, stylesheet or CDN, and
 * the system font stack is Bengali-friendly. One exception: the gallery
 * template's photos load from images.unsplash.com (credited in the
 * template), so its photos need internet; every other template is fully
 * self-contained (single-file ones inline; multi-file ones ship their
 * own sibling CSS/JS/pages).
 *
 * Copy glossary (C29-L5), per surface: published template sites use
 * Bengali হোয়াটসঅ্যাপ + Bengali digits (customer-facing); the app UI
 * uses the WhatsApp brand name + Latin digits. Keep each surface
 * consistent within itself.
 */
import {
  Globe,
  Briefcase,
  ShoppingBag,
  UtensilsCrossed,
  Scissors,
  GraduationCap,
  MoonStar,
  FileText,
  PartyPopper,
  Newspaper,
  Link2,
  Timer,
  Calendar,
  Image,
  Dumbbell,
  type LucideIcon,
} from 'lucide-react';
import { SHOP_FILES, SHOP_INDEX_HTML } from './shopTemplate';
import { BLOG_FILES, BLOG_INDEX_HTML } from './blogTemplate';
import { BUSINESS_FILES, BIZ_INDEX_HTML } from './businessTemplate';
import { GALLERY_FILES, GALLERY_INDEX_HTML } from './mediaTemplate';

export interface StaticTemplate {
  id: string;
  title: string;
  kind: string;
  badge: string;
  description: string;
  icon: LucideIcon;
  color: string;
  /** Complete HTML document. Single-file templates inline everything;
   * multi-file ones reference their shipped sibling files (see `files`),
   * and the gallery's photos load from Unsplash (see header). */
  html: string;
  /** Multi-page templates: extra files (pages + shared JS/CSS). Written in
   * order with index.html last; single-html templates leave this unset. */
  files?: Array<{ path: string; html: string }>;
}

// R5 M2: ONE shared WhatsApp normalizer for the three single-file
// starters (salon/tuition/event) — each page is standalone, so the
// function source is interpolated into each inline script below.
// Same rules as BUSINESS_JS/SHOP_JS: strip non-digits, drop a
// leading 0, prepend 880 to a 10-digit 1… number, and return ''
// unless the result is a plausible 8801… number.
const WHATSAPP_NORMALIZER_JS = `function normalizeWhatsAppNumber(n){var d=String(n||'').replace(/\\D/g,'');if(d.charAt(0)==='0')d=d.slice(1);if(d.length===10&&d.charAt(0)==='1')d='880'+d;return /^8801[3-9]\\d{8}$/.test(d)?d:'';}`;

export const STATIC_TEMPLATES: StaticTemplate[] = [
  {
    id: 'landing',
    title: 'ব্যবসার ল্যান্ডিং পেজ',
    kind: 'Landing',
    badge: 'টেমপ্লেট • ফ্রি',
    description: 'হিরো, সুবিধা, মূল্য ও যোগাযোগ — যেকোনো ছোট ব্যবসার জন্য। ভেতরের লেখা উদাহরণ — নিজের তথ্য বসিয়ে নিন।',
    icon: Globe,
    color: 'from-indigo-500/20 to-purple-500/20 border-indigo-500/30 text-indigo-300',
    html: `<!DOCTYPE html>
<html lang="bn">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="theme-color" content="#4f46e5">
<title>সহজ বাজার — মানসম্মত পণ্য, সেরা দামে</title>
<meta name="description" content="হিরো, সুবিধা, মূল্য ও যোগাযোগ — যেকোনো ছোট ব্যবসার জন্য।">
<meta property="og:title" content="সহজ বাজার — মানসম্মত পণ্য, সেরা দামে">
<meta property="og:description" content="হিরো, সুবিধা, মূল্য ও যোগাযোগ — যেকোনো ছোট ব্যবসার জন্য।">
<meta property="og:type" content="website">
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'Hind Siliguri','Noto Sans Bengali',system-ui,sans-serif;color:#0f172a;background:#f8fafc;line-height:1.7}
a{text-decoration:none;color:inherit}
.wrap{max-width:1080px;margin:0 auto;padding:0 20px}
header{background:#fff;border-bottom:1px solid #e2e8f0;position:sticky;top:0;z-index:10}
.nav{display:flex;align-items:center;justify-content:space-between;padding:16px 20px;max-width:1080px;margin:0 auto}
.logo{font-size:22px;font-weight:800;color:#4f46e5}
.nav a.btn{background:#4f46e5;color:#fff;padding:10px 20px;border-radius:999px;font-weight:700;font-size:14px}
.hero{background:linear-gradient(135deg,#4f46e5,#7c3aed);color:#fff;padding:72px 0 80px;text-align:center}
.hero h1{font-size:40px;line-height:1.25;margin-bottom:12px}
.hero p{opacity:.9;max-width:560px;margin:0 auto 24px}
.hero .cta{display:inline-block;background:#fff;color:#4f46e5;padding:13px 30px;border-radius:999px;font-weight:800}
.hero .cta2{display:inline-block;border:2px solid #fff;color:#fff;padding:11px 28px;border-radius:999px;font-weight:700;margin-left:10px}
section{padding:64px 0}
h2{text-align:center;font-size:28px;margin-bottom:8px}
.sub{text-align:center;color:#64748b;margin-bottom:36px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:18px}
.card{background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:26px}
.card .ic{font-size:30px;margin-bottom:10px}
.card h3{font-size:18px;margin-bottom:6px}
.card p{color:#64748b;font-size:14px}
.price{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:18px}
.plan{background:#fff;border:2px solid #e2e8f0;border-radius:16px;padding:28px;text-align:center}
.plan.hot{border-color:#4f46e5;box-shadow:0 12px 30px rgba(79,70,229,.15)}
.plan .amt{font-size:36px;font-weight:800;color:#4f46e5}
.plan ul{list-style:none;margin:16px 0;color:#475569;font-size:14px}
.plan li{padding:5px 0}
.plan a{display:inline-block;background:#4f46e5;color:#fff;padding:11px 26px;border-radius:999px;font-weight:700}
.cta-band{background:#0f172a;color:#fff;text-align:center;border-radius:20px;padding:48px 24px}
.cta-band a{display:inline-block;background:#4f46e5;color:#fff;padding:13px 30px;border-radius:999px;font-weight:800;margin-top:18px}
footer{background:#0f172a;color:#94a3b8;text-align:center;padding:28px;font-size:14px}
@media(max-width:640px){.hero h1{font-size:29px}}
</style>
</head>
<body>
<header><div class="nav"><div class="logo">সহজ বাজার</div><a class="btn" href="#contact">যোগাযোগ করুন</a></div></header>
<div class="hero"><div class="wrap">
<h1>মানসম্মত পণ্য —<br>আপনার দরজায় পৌঁছে যাবে</h1>
<p>রংপুরসহ সারা দেশে হোম ডেলিভারি। ক্যাশ অন ডেলিভারি সুবিধা আর বন্ধুত্বপূর্ণ সেবা।</p>
<a class="cta" href="#plans">অর্ডার করুন</a><a class="cta2" href="#features">আরও জানুন</a>
</div></div>
<section id="features"><div class="wrap">
<h2>কেন আমাদের বেছে নেবেন?</h2><p class="sub">গ্রাহকের আস্থাই আমাদের সবচেয়ে বড় সম্পদ</p>
<div class="cards">
<div class="card"><div class="ic">🚚</div><h3>দ্রুত ডেলিভারি</h3><p>রংপুরসহ সারা দেশে হোম ডেলিভারি।</p></div>
<div class="card"><div class="ic">💰</div><h3>ক্যাশ অন ডেলিভারি</h3><p>পণ্য হাতে পেয়ে তারপর পেমেন্ট — কোনো আগাম ঝুঁকি নেই।</p></div>
<div class="card"><div class="ic">📞</div><h3>সাপোর্ট</h3><p>ফোন, মেসেঞ্জার ও হোয়াটসঅ্যাপে যোগাযোগ করুন।</p></div>
</div></div></section>
<section id="plans" style="background:#fff"><div class="wrap">
<h2>জনপ্রিয় প্যাকেজ</h2><p class="sub">আপনার প্রয়োজন অনুযায়ী বেছে নিন</p>
<div class="price">
<div class="plan"><h3>স্টার্টার</h3><div class="amt">৳৪৯৯</div><ul><li>৫টি পণ্য</li><li>ঢাকায় ফ্রি ডেলিভারি</li><li>ইমেইল সাপোর্ট</li></ul><a href="#contact">বেছে নিন</a></div>
<div class="plan hot"><h3>জনপ্রিয় ⭐</h3><div class="amt">৳৯৯৯</div><ul><li>১৫টি পণ্য</li><li>সারা দেশে ফ্রি ডেলিভারি</li><li>অগ্রাধিকার সাপোর্ট</li></ul><a href="#contact">বেছে নিন</a></div>
<div class="plan"><h3>বিজনেস</h3><div class="amt">৳১,৯৯৯</div><ul><li>আনলিমিটেড পণ্য</li><li>পাইকারি দাম</li><li>ডেডিকেটেড ম্যানেজার</li></ul><a href="#contact">বেছে নিন</a></div>
</div></div></section>
<section id="contact"><div class="wrap"><div class="cta-band">
<h2 style="color:#fff">আজই অর্ডার করুন</h2>
<p style="opacity:.85">ক্যাশ অন ডেলিভারি সুবিধা — পছন্দের প্যাকেজ বেছে নিন</p>
<a href="#plans">প্যাকেজ দেখুন</a>
</div></div></section>
<footer>© ২০২৬ সহজ বাজার • রংপুর, বাংলাদেশ</footer>
</body>
</html>`,
  },
  {
    id: 'portfolio',
    title: 'ক্রিয়েটিভ পোর্টফোলিও',
    kind: 'Portfolio',
    badge: 'টেমপ্লেট • ফ্রি',
    description: 'কাজের নমুনা, দক্ষতা ও যোগাযোগ — ফ্রিল্যান্সার ও ডিজাইনারদের জন্য। ভেতরের লেখা উদাহরণ — নিজের তথ্য বসিয়ে নিন।',
    icon: Briefcase,
    color: 'from-fuchsia-500/20 to-pink-500/20 border-fuchsia-500/30 text-fuchsia-300',
    html: `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="theme-color" content="#0f172a">
<title>আমার পোর্টফোলিও — Creative Designer &amp; Developer</title>
<meta name="description" content="কাজের নমুনা, দক্ষতা ও যোগাযোগ — ফ্রিল্যান্সার ও ডিজাইনারদের জন্য।">
<meta property="og:title" content="আমার পোর্টফোলিও — Creative Designer &amp; Developer">
<meta property="og:description" content="কাজের নমুনা, দক্ষতা ও যোগাযোগ — ফ্রিল্যান্সার ও ডিজাইনারদের জন্য।">
<meta property="og:type" content="website">
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:system-ui,-apple-system,'Segoe UI',sans-serif;background:#0f172a;color:#e2e8f0;line-height:1.7}
.wrap{max-width:1000px;margin:0 auto;padding:0 20px}
header{padding:28px 0;display:flex;justify-content:space-between;align-items:center}
.logo{font-weight:800;font-size:20px;color:#fff}
.logo span{color:#a78bfa}
nav a{color:#94a3b8;margin-left:22px;font-size:14px;text-decoration:none}
nav a:hover{color:#fff}
.hero{padding:70px 0 60px;text-align:center}
.hero .avatar{width:110px;height:110px;border-radius:50%;background:linear-gradient(135deg,#7c3aed,#ec4899);display:flex;align-items:center;justify-content:center;font-size:44px;font-weight:800;color:#fff;margin:0 auto 20px}
.hero h1{font-size:38px;color:#fff}
.hero h1 span{color:#a78bfa}
.hero p{color:#94a3b8;max-width:540px;margin:12px auto 24px}
.btn{display:inline-block;background:#7c3aed;color:#fff;padding:12px 28px;border-radius:999px;font-weight:700;text-decoration:none}
.btn.ghost{background:transparent;border:1px solid #475569;color:#e2e8f0;margin-left:10px}
section{padding:48px 0}
h2{color:#fff;font-size:26px;margin-bottom:20px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:18px}
.card{background:#1e293b;border:1px solid #334155;border-radius:16px;overflow:hidden}
.card .thumb{height:150px;display:flex;align-items:center;justify-content:center;font-size:48px;background:linear-gradient(135deg,#312e81,#4c1d95)}
.card .body{padding:20px}
.card h3{color:#fff;font-size:17px;margin-bottom:6px}
.card p{color:#94a3b8;font-size:14px}
.tag{display:inline-block;background:#7c3aed33;color:#c4b5fd;font-size:11px;font-weight:700;padding:3px 10px;border-radius:999px;margin-top:12px}
.skill{margin-bottom:16px}
.skill .row{display:flex;justify-content:space-between;font-size:14px;margin-bottom:6px}
.bar{height:8px;background:#334155;border-radius:99px;overflow:hidden}
.bar i{display:block;height:100%;background:linear-gradient(90deg,#7c3aed,#ec4899);border-radius:99px}
.testi{background:#1e293b;border:1px solid #334155;border-radius:16px;padding:24px;color:#cbd5e1;font-style:italic}
.contact{text-align:center;background:linear-gradient(135deg,#7c3aed,#db2777);border-radius:20px;padding:44px 24px}
.contact h2{color:#fff}
.contact a{display:inline-block;background:#fff;color:#7c3aed;padding:12px 28px;border-radius:999px;font-weight:800;text-decoration:none;margin-top:14px}
footer{text-align:center;color:#64748b;padding:28px;font-size:13px}
@media(max-width:640px){.hero h1{font-size:28px}nav a{margin-left:12px}}
</style>
</head>
<body>
<div class="wrap">
<header><div class="logo">আমার<span> পোর্টফোলিও</span></div><nav><a href="#work">Work</a><a href="#skills">Skills</a><a href="#contact">Contact</a></nav></header>
<div class="hero">
<div class="avatar">🔗</div>
<!-- নিজের নাম এখানে বসান। -->
<h1>Hi, I'm a<br><span>Designer &amp; Developer</span></h1>
<p>I build clean, fast websites and brands for small businesses — from landing pages to full online shops.</p>
<a class="btn" href="#work">See my work</a><a class="btn ghost" href="#contact">Hire me</a>
</div>
<section id="work"><h2>Selected Work</h2><div class="grid">
<div class="card"><div class="thumb">🛍️</div><div class="body"><h3>Online Shop Website</h3><p>Example project: e-commerce site with cart, mobile payment and WhatsApp orders.</p><span class="tag">E-Commerce</span></div></div>
<div class="card"><div class="thumb">🎨</div><div class="body"><h3>Brand Identity Design</h3><p>Example project: logo, packaging and social media kit for a small brand.</p><span class="tag">Branding</span></div></div>
<!-- Third project goes here when you have a real one — never invent a project. -->
</div></section>
<section id="skills"><h2>Skills</h2>
<p style="color:#94a3b8;font-size:13px">নিচের মাত্রাগুলো নিজের মূল্যায়ন — নিজের মতো করে বদলে নিন।</p>
<div class="skill"><div class="row"><span>HTML / CSS / JavaScript</span><span>নিজের মূল্যায়ন</span></div><div class="bar"><i style="width:95%"></i></div></div>
<div class="skill"><div class="row"><span>React &amp; PWA</span><span>নিজের মূল্যায়ন</span></div><div class="bar"><i style="width:85%"></i></div></div>
<div class="skill"><div class="row"><span>UI / UX Design</span><span>নিজের মূল্যায়ন</span></div><div class="bar"><i style="width:88%"></i></div></div>
<div class="skill"><div class="row"><span>Digital Marketing</span><span>নিজের মূল্যায়ন</span></div><div class="bar"><i style="width:80%"></i></div></div>
</section>
<section><h2>What clients say</h2><!-- Real client words go here — never write an invented quote. --><!-- Real client words go here when you have them, e.g.:
<div class="testi">"...client's real words, quoted exactly..." — Real client name, place</div>
--></section>
<section id="contact"><div class="contact"><h2>Let's build something great</h2><p>Available for freelance projects — reply as soon as possible.</p><!-- Replace with your real email address as a mailto: link only once it is real — example.com is not a real mailbox. --></div></section>
</div>
<footer>© 2026 আমার পোর্টফোলিও • বাংলাদেশ</footer>
</body>
</html>`,
  },
  {
    id: 'shop',
    title: 'দোকান / ই-কমার্স শপ',
    kind: 'Shop',
    badge: 'টেমপ্লেট • ফ্রি',
    description: 'মাল্টি-পেজ শপ: পণ্য, সার্চ, কার্ট, COD অর্ডার, হোয়াটসঅ্যাপ — কার্ট রিফ্রেশেও থাকে।',
    icon: ShoppingBag,
    color: 'from-emerald-500/20 to-teal-500/20 border-emerald-500/30 text-emerald-300',
    html: SHOP_INDEX_HTML,
    files: SHOP_FILES,
  },
  {
    id: 'restaurant',
    title: 'রেস্তোরাঁ / খাবারের মেনু',
    kind: 'Restaurant',
    badge: 'টেমপ্লেট • ফ্রি',
    description: 'বাংলা মেনু, ক্যাটাগরি ফিল্টার ও অর্ডার — রেস্তোরাঁর জন্য। ভেতরের লেখা উদাহরণ — নিজের তথ্য বসিয়ে নিন।',
    icon: UtensilsCrossed,
    color: 'from-amber-500/20 to-orange-500/20 border-amber-500/30 text-amber-300',
    html: `<!DOCTYPE html>
<html lang="bn">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="theme-color" content="#b45309">
<title>স্বাদ ঘর — রেস্তোরাঁ ও মেনু</title>
<meta name="description" content="বাংলা মেনু, ক্যাটাগরি ফিল্টার ও অর্ডার — রেস্তোরাঁর জন্য।">
<meta property="og:title" content="স্বাদ ঘর — রেস্তোরাঁ ও মেনু">
<meta property="og:description" content="বাংলা মেনু, ক্যাটাগরি ফিল্টার ও অর্ডার — রেস্তোরাঁর জন্য।">
<meta property="og:type" content="website">
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'Hind Siliguri','Noto Sans Bengali',system-ui,sans-serif;background:#fffbeb;color:#292524;line-height:1.6}
header{background:#7c2d12;color:#fff}
.nav{max-width:1000px;margin:0 auto;padding:16px 20px;display:flex;justify-content:space-between;align-items:center}
.logo{font-size:24px;font-weight:800}
.nav span{font-size:14px;opacity:.9}
.hero{background:linear-gradient(135deg,#b45309,#7c2d12);color:#fff;text-align:center;padding:56px 20px}
.hero h1{font-size:36px;margin-bottom:8px}
.hero p{opacity:.92;max-width:520px;margin:0 auto}
.wrap{max-width:1000px;margin:0 auto;padding:30px 20px}
.filters{display:flex;gap:8px;flex-wrap:wrap;justify-content:center;margin-bottom:26px}
.filters button{border:1px solid #fcd34d;background:#fff;color:#92400e;padding:8px 18px;border-radius:999px;cursor:pointer;font-weight:700;font-size:13px}
.filters button.on{background:#b45309;color:#fff;border-color:#b45309}
.menu{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:16px}
.item{background:#fff;border:1px solid #fde68a;border-radius:16px;padding:20px;display:flex;gap:14px}
.item .pic{font-size:40px}
.item h3{font-size:16px}
.item p{color:#78716c;font-size:13px;margin:3px 0 8px}
.item .pr{color:#b45309;font-weight:800}
.item .pr span{color:#a8a29e;font-weight:400;font-size:12px;margin-left:6px}
.order-box{background:#7c2d12;color:#fff;border-radius:20px;padding:32px 24px;text-align:center;margin-top:36px}
.order-box h2{margin-bottom:8px}
.order-box a{display:inline-block;background:#fbbf24;color:#451a03;padding:12px 30px;border-radius:999px;font-weight:800;text-decoration:none;margin-top:14px}
.info{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:16px;margin-top:28px}
.info div{background:#fff;border:1px solid #fde68a;border-radius:14px;padding:18px;text-align:center;font-size:14px}
footer{background:#292524;color:#d6d3d1;text-align:center;padding:22px;font-size:13px}
</style>
</head>
<body>
<header><div class="nav"><div class="logo">🍛 স্বাদ ঘর</div><span>সকাল ১০টা — রাত ১১টা • রংপুর</span></div></header>
<div class="hero"><h1>ঘরোয়া স্বাদ, রেস্তোরাঁর আয়োজন</h1><p>তাজা উপকরণ, নিজস্ব রেসিপি আর যত্নে রান্না — প্রতিদিনের খাবারে উৎসবের স্বাদ।</p></div>
<div class="wrap">
<div class="filters">
<button class="on" onclick="filterMenu('all',this)">সব</button>
<button onclick="filterMenu('rice',this)">ভাত ও বিরিয়ানি</button>
<button onclick="filterMenu('snack',this)">নাস্তা</button>
<button onclick="filterMenu('drink',this)">পানীয় ও মিষ্টি</button>
</div>
<div class="menu" id="menu"></div>
<div class="order-box"><h2>হোম ডেলিভারি</h2><p>রংপুর শহরে ৳৩০ • ৳৫০০+ অর্ডারে ফ্রি</p></div>
<div class="info">
<div>📍 <b>ঠিকানা</b><br>জাহাজ কোম্পানি মোড়, রংপুর</div>
<div>🕙 <b>খোলা থাকে</b><br>প্রতিদিন সকাল ১০টা — রাত ১১টা</div>
<div>💳 <b>পেমেন্ট</b><br>ক্যাশ • বিকাশ • নগদ</div>
</div>
</div>
<footer>© ২০২৬ স্বাদ ঘর রেস্তোরাঁ • রংপুর</footer>
<script>
var dishes=[
{name:'চিকেন বিরিয়ানি',desc:'বাসমতি চাল, মুরগি, আলু ও বেরেস্তা — সাথে সালাদ',price:180,tag:'জনপ্রিয়',cat:'rice',pic:'🍗'},
{name:'গরুর মাংসের তেহারি',desc:'সরিষার তেলে রান্না, সাথে বোরহানি',price:220,tag:'',cat:'rice',pic:'🍲'},
{name:'সাদা ভাত + মুরগির ঝোল',desc:'ঘরোয়া স্বাদের প্রতিদিনের সেট মেনু',price:120,tag:'',cat:'rice',pic:'🍚'},
{name:'পরোটা + ডিম ভাজি',desc:'সকালের নাস্তার ক্লাসিক কম্বো',price:60,tag:'',cat:'snack',pic:'🍳'},
{name:'চিকেন সমুচা (২ পিস)',desc:'মুচমুচে সমুচা, সাথে তেঁতুলের চাটনি',price:50,tag:'',cat:'snack',pic:'🥟'},
{name:'ফুচকা (১ প্লেট)',desc:'টক-ঝাল-মিষ্টি পানি, আলু-ছোলার পুর',price:70,tag:'জনপ্রিয়',cat:'snack',pic:'😋'},
{name:'বোরহানি (১ গ্লাস)',desc:'দই, পুদিনা ও মসলার ঠান্ডা পানীয়',price:40,tag:'',cat:'drink',pic:'🥛'},
{name:'মিষ্টি দই',desc:'ঐতিহ্যবাহী বগুড়ার স্টাইলে',price:60,tag:'',cat:'drink',pic:'🍮'},
{name:'লাচ্ছি',desc:'মিষ্টি দইয়ের ঘন লাচ্ছি',price:50,tag:'',cat:'drink',pic:'🥤'}
];
function render(list){
var m=document.getElementById('menu');m.innerHTML='';
list.forEach(function(d){
var el=document.createElement('div');el.className='item';
el.innerHTML='<div class="pic">'+d.pic+'</div><div><h3>'+d.name+'</h3><p>'+d.desc+'</p><div class="pr">৳'+d.price+(d.tag?'<span>⭐ '+d.tag+'</span>':'')+'</div></div>';
m.appendChild(el);
});
}
function filterMenu(c,btn){
document.querySelectorAll('.filters button').forEach(function(b){b.classList.remove('on')});
btn.classList.add('on');
render(c==='all'?dishes:dishes.filter(function(d){return d.cat===c}));
}
render(dishes);
</script>
</body>
</html>`,
  },
  {
    id: 'salon',
    title: 'সেলুন / বিউটি পার্লার',
    kind: 'Salon',
    badge: 'টেমপ্লেট • ফ্রি',
    description: 'সার্ভিসের তালিকা, মূল্য ও বুকিং ফর্ম — পার্লারের জন্য।',
    icon: Scissors,
    color: 'from-rose-500/20 to-pink-500/20 border-rose-500/30 text-rose-300',
    html: `<!DOCTYPE html>
<html lang="bn">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="theme-color" content="#be185d">
<title>রূপসী বিউটি পার্লার — সেলুন ও বিউটি সার্ভিস</title>
<meta name="description" content="সার্ভিসের তালিকা, মূল্য ও বুকিং ফর্ম — পার্লারের জন্য।">
<meta property="og:title" content="রূপসী বিউটি পার্লার — সেলুন ও বিউটি সার্ভিস">
<meta property="og:description" content="সার্ভিসের তালিকা, মূল্য ও বুকিং ফর্ম — পার্লারের জন্য।">
<meta property="og:type" content="website">
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'Hind Siliguri','Noto Sans Bengali',system-ui,sans-serif;background:#fff1f2;color:#1f2937;line-height:1.7}
header{background:#fff;border-bottom:1px solid #fecdd3;position:sticky;top:0;z-index:10}
.nav{max-width:1000px;margin:0 auto;padding:15px 20px;display:flex;justify-content:space-between;align-items:center}
.logo{font-size:22px;font-weight:800;color:#be185d}
.nav a{background:#be185d;color:#fff;padding:9px 20px;border-radius:999px;font-weight:700;text-decoration:none;font-size:14px}
.hero{background:linear-gradient(135deg,#f472b6,#be185d);color:#fff;text-align:center;padding:60px 20px}
.hero h1{font-size:34px;margin-bottom:8px}
.hero p{opacity:.92;max-width:520px;margin:0 auto}
.wrap{max-width:1000px;margin:0 auto;padding:32px 20px}
h2{text-align:center;font-size:26px;margin-bottom:6px;color:#881337}
.sub{text-align:center;color:#9f1239;opacity:.75;margin-bottom:28px}
.services{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px}
.svc{background:#fff;border:1px solid #fecdd3;border-radius:16px;padding:22px}
.svc .ic{font-size:32px}
.svc h3{margin:8px 0 4px}
.svc p{color:#6b7280;font-size:14px}
.svc .pr{color:#be185d;font-weight:800;font-size:18px;margin-top:10px}
.svc .pr span{color:#9ca3af;font-weight:400;font-size:12px}
.gallery{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-top:8px}
.gallery div{background:linear-gradient(135deg,#fbcfe8,#fda4af);border-radius:14px;height:130px;display:flex;align-items:center;justify-content:center;font-size:44px}
.book{background:#fff;border:2px solid #be185d;border-radius:20px;padding:30px;max-width:560px;margin:40px auto 0}
.book h2{margin-bottom:18px}
.book label{display:block;font-size:14px;font-weight:700;margin:12px 0 4px}
.book input,.book select{width:100%;padding:11px 14px;border:1px solid #fda4af;border-radius:10px;font-size:15px;font-family:inherit}
.book button{width:100%;background:#be185d;color:#fff;border:0;padding:13px;border-radius:999px;font-weight:800;font-size:16px;cursor:pointer;margin-top:20px}
#done{display:none;background:#fdf2f8;border:1px solid #f9a8d4;color:#9d174d;border-radius:12px;padding:14px;margin-top:16px;text-align:center;font-weight:700}
.hours{text-align:center;color:#6b7280;font-size:14px;margin-top:30px}
footer{background:#881337;color:#fbcfe8;text-align:center;padding:22px;font-size:13px}
</style>
</head>
<body>
<header><div class="nav"><div class="logo">💇‍♀️ রূপসী পার্লার</div><a href="#book">বুকিং করুন</a></div></header>
<div class="hero"><h1>আপনার সৌন্দর্য, আমাদের যত্নে</h1><p>অভিজ্ঞ বিউটিশিয়ান, মানসম্মত প্রোডাক্ট আর আরামদায়ক পরিবেশ — প্রতিটি সার্ভিসে নিখুঁত যত্ন।</p></div>
<div class="wrap">
<h2>আমাদের সার্ভিস</h2><p class="sub">সব সার্ভিসে হাইজিন ও কোয়ালিটি নিশ্চিত</p>
<div class="services">
<div class="svc"><div class="ic">💇‍♀️</div><h3>হেয়ার কাট ও স্টাইলিং</h3><p>মহিলাদের সব ধরনের কাট, লেয়ার ও স্টাইল।</p><div class="pr">৳৩০০ <span>থেকে</span></div></div>
<div class="svc"><div class="ic">💅</div><h3>মেনিকিউর ও পেডিকিউর</h3><p>নখের যত্ন, নেইল পলিশ ও আর্ট।</p><div class="pr">৳৪০০ <span>থেকে</span></div></div>
<div class="svc"><div class="ic">✨</div><h3>ফেসিয়াল</h3><p>গোল্ড, হারবাল ও হাইড্রা ফেসিয়াল।</p><div class="pr">৳৮০০ <span>থেকে</span></div></div>
<div class="svc"><div class="ic">👰</div><h3>ব্রাইডাল মেকআপ</h3><p>বিয়ের দিনের সম্পূর্ণ প্যাকেজ — মেকআপ, হেয়ার ও শাড়ি।</p><div class="pr">৳৫,০০০ <span>থেকে</span></div></div>
<div class="svc"><div class="ic">🎨</div><h3>হেয়ার কালার</h3><p>গ্লোবাল কালার, হাইলাইট ও কেরাটিন।</p><div class="pr">৳১,২০০ <span>থেকে</span></div></div>
<div class="svc"><div class="ic">🧖‍♀️</div><h3>হেয়ার স্পা</h3><p>ডিপ কন্ডিশনিং ও স্ক্যাল্প ট্রিটমেন্ট।</p><div class="pr">৳৭০০ <span>থেকে</span></div></div>
</div>
<h2 style="margin-top:44px">আমাদের কাজের ঝলক</h2>
<div class="gallery"><div>💇‍♀️</div><div>💅</div><div>👰</div><div>✨</div></div>
<div class="book" id="book"><h2>অ্যাপয়েন্টমেন্ট বুক করুন</h2>
<form onsubmit="return bookNow(event)">
<label for="salonName">আপনার নাম</label><input id="salonName" required placeholder="যেমন: ফাতেমা খাতুন">
<label for="salonPhone">ফোন নম্বর</label><input id="salonPhone" required placeholder="01XXXXXXXXX">
<label for="salonService">সার্ভিস বেছে নিন</label><select id="salonService"><option>হেয়ার কাট ও স্টাইলিং — ৳৩০০</option><option>মেনিকিউর ও পেডিকিউর — ৳৪০০</option><option>ফেসিয়াল — ৳৮০০</option><option>ব্রাইডাল মেকআপ — ৳৫,০০০</option><option>হেয়ার কালার — ৳১,২০০</option><option>হেয়ার স্পা — ৳৭০০</option></select>
<label for="salonDate">পছন্দের তারিখ</label><input id="salonDate" type="date" required>
<p id="bookError" style="color:#b91c1c;font-size:13px;margin-top:4px"></p>
<button type="submit">বুকিং নিশ্চিত করুন</button>
</form><div id="done">✅ ধন্যবাদ! বুকিংটি এই ডিভাইসে সংরক্ষিত হয়েছে — WhatsApp-এ পাঠালে সেলুন থেকে নিশ্চিত করা হবে।</div><div id="bookSend" style="display:none;margin-top:14px"></div></div>
<p class="hours">🕙 খোলা থাকে: প্রতিদিন সকাল ১০টা — রাত ৮টা (শুক্রবার বন্ধ)<br>📍 জাহাজ কোম্পানি মোড়, রংপুর</p>
</div>
<footer>© ২০২৬ রূপসী বিউটি পার্লার • রংপুর</footer>
<script>
var SALON_WHATSAPP=''; /* মালিকের জন্য: বুকিং WhatsApp-এ পেতে নিজের নম্বর বসান, যেমন '8801712345678' — খালি রাখলে বুকিং শুধু এই ডিভাইসে সংরক্ষিত হবে। */
${WHATSAPP_NORMALIZER_JS}
var _salonToday=function(){var t=new Date();return t.getFullYear()+'-'+('0'+(t.getMonth()+1)).slice(-2)+'-'+('0'+t.getDate()).slice(-2);}();var _salonDateEl=document.getElementById('salonDate');if(_salonDateEl){_salonDateEl.min=_salonToday;}
function bookNow(e){e.preventDefault();var phone=document.getElementById('salonPhone').value.trim();var err=document.getElementById('bookError');if(!/^01[3-9]\\d{8}$/.test(phone)){if(err)err.textContent='সঠিক মোবাইল নম্বর দিন (01 দিয়ে শুরু, মোট ১১ সংখ্যা)';return false;}if(err)err.textContent='';var _d=document.getElementById('salonDate').value;if(_d&&_d<_salonToday){if(err)err.textContent='আগের তারিখে বুকিং করা যায় না';return false;}if(_d){var _dd=new Date(_d+'T00:00:00');if(_dd.getDay()===5){if(err)err.textContent='শুক্রবার বন্ধ থাকে — অন্য দিন বাছুন';return false;}}var b={name:document.getElementById('salonName').value.trim(),phone:phone,service:document.getElementById('salonService').value,date:document.getElementById('salonDate').value,createdAt:new Date().toISOString()};try{var k='salon-bookings-v1';var l=JSON.parse(localStorage.getItem(k)||'[]');if(!Array.isArray(l))l=[];l.push(b);localStorage.setItem(k,JSON.stringify(l));}catch(ex){}var send=document.getElementById('bookSend');if(send){var _wa=normalizeWhatsAppNumber(SALON_WHATSAPP);if(_wa){var msg='আসসালামু আলাইকুম, আমি বুকিং করতে চাই।\\nনাম: '+b.name+'\\nফোন: '+b.phone+'\\nসার্ভিস: '+b.service+'\\nতারিখ: '+b.date;send.innerHTML='<a href="https://wa.me/'+_wa+'?text='+encodeURIComponent(msg)+'" target="_blank" rel="noopener" style="display:block;background:#be185d;color:#fff;text-align:center;padding:12px;border-radius:999px;font-weight:800;text-decoration:none">হোয়াটসঅ্যাপে বুকিং পাঠান</a>';}else{send.innerHTML='<p style="color:#6b7280;font-size:13px;text-align:center">বুকিংটি এই ডিভাইসে সংরক্ষিত হয়েছে — মালিকের WhatsApp নম্বর বসানো হলে এখান থেকে সরাসরি পাঠানো যাবে।</p>';}send.style.display='block';}document.getElementById('done').style.display='block';e.target.reset();return false;}
</script>
</body>
</html>`,
  },
  {
    id: 'tuition',
    title: 'টিউশন / কোচিং সেন্টার',
    kind: 'Tuition',
    badge: 'টেমপ্লেট • ফ্রি',
    description: 'বিষয়, ফি ও ভর্তি ফর্ম — কোচিং সেন্টারের জন্য। ভেতরের লেখা উদাহরণ — নিজের তথ্য বসিয়ে নিন।',
    icon: GraduationCap,
    color: 'from-blue-500/20 to-cyan-500/20 border-blue-500/30 text-blue-300',
    html: `<!DOCTYPE html>
<html lang="bn">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="theme-color" content="#1d4ed8">
<title>আলো কোচিং সেন্টার — ভর্তি চলছে</title>
<meta name="description" content="বিষয়, ফি ও ভর্তি ফর্ম — কোচিং সেন্টারের জন্য।">
<meta property="og:title" content="আলো কোচিং সেন্টার — ভর্তি চলছে">
<meta property="og:description" content="বিষয়, ফি ও ভর্তি ফর্ম — কোচিং সেন্টারের জন্য।">
<meta property="og:type" content="website">
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'Hind Siliguri','Noto Sans Bengali',system-ui,sans-serif;background:#eff6ff;color:#0f172a;line-height:1.7}
header{background:#1e3a8a;color:#fff}
.nav{max-width:1000px;margin:0 auto;padding:15px 20px;display:flex;justify-content:space-between;align-items:center}
.logo{font-size:22px;font-weight:800}
.nav a{background:#fbbf24;color:#1e3a8a;padding:9px 20px;border-radius:999px;font-weight:800;text-decoration:none;font-size:14px}
.hero{background:linear-gradient(135deg,#2563eb,#1e3a8a);color:#fff;text-align:center;padding:56px 20px}
.hero h1{font-size:34px;margin-bottom:8px}
.hero p{opacity:.92;max-width:560px;margin:0 auto}
.hero .badge{display:inline-block;background:#fbbf24;color:#1e3a8a;font-weight:800;padding:6px 16px;border-radius:999px;font-size:13px;margin-bottom:14px}
.wrap{max-width:1000px;margin:0 auto;padding:32px 20px}
h2{text-align:center;font-size:26px;margin-bottom:6px}
.sub{text-align:center;color:#475569;margin-bottom:28px}
.courses{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px}
.course{background:#fff;border:1px solid #bfdbfe;border-radius:16px;padding:22px}
.course .cls{display:inline-block;background:#dbeafe;color:#1d4ed8;font-size:12px;font-weight:800;padding:3px 12px;border-radius:999px}
.course h3{margin:10px 0 4px}
.course p{color:#64748b;font-size:14px}
.course .fee{color:#1d4ed8;font-weight:800;font-size:18px;margin-top:10px}
table{width:100%;background:#fff;border-collapse:collapse;border-radius:14px;overflow:hidden;font-size:14px}
th{background:#1e3a8a;color:#fff;padding:12px;text-align:left}
td{padding:12px;border-bottom:1px solid #dbeafe}
tr:last-child td{border-bottom:0}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:14px;margin:30px 0}
.stats div{background:#fff;border:1px solid #bfdbfe;border-radius:14px;padding:20px;text-align:center}
.stats b{font-size:28px;color:#1d4ed8;display:block}
.teachers{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:16px}
.t{background:#fff;border:1px solid #bfdbfe;border-radius:16px;padding:20px;text-align:center}
.t .av{width:64px;height:64px;border-radius:50%;background:#2563eb;color:#fff;display:flex;align-items:center;justify-content:center;font-size:24px;font-weight:800;margin:0 auto 10px}
.form{background:#fff;border:2px solid #2563eb;border-radius:20px;padding:30px;max-width:560px;margin:40px auto 0}
.form label{display:block;font-size:14px;font-weight:700;margin:12px 0 4px}
.form input,.form select{width:100%;padding:11px 14px;border:1px solid #93c5fd;border-radius:10px;font-size:15px;font-family:inherit}
.form button{width:100%;background:#2563eb;color:#fff;border:0;padding:13px;border-radius:999px;font-weight:800;font-size:16px;cursor:pointer;margin-top:20px}
#done{display:none;background:#eff6ff;border:1px solid #93c5fd;color:#1e40af;border-radius:12px;padding:14px;margin-top:16px;text-align:center;font-weight:700}
footer{background:#1e3a8a;color:#bfdbfe;text-align:center;padding:22px;font-size:13px}
</style>
</head>
<body>
<header><div class="nav"><div class="logo">📚 আলো কোচিং</div><a href="#admit">ভর্তি হোন</a></div></header>
<div class="hero"><span class="badge">🎓 ২০২৬ শিক্ষাবর্ষে ভর্তি চলছে</span><h1>ভালো ফলাফলের ঠিকানা</h1><p>অভিজ্ঞ শিক্ষক, ছোট ব্যাচ, নিয়মিত পরীক্ষা ও অভিভাবক মিটিং — আপনার সন্তানের সাফল্য আমাদের অঙ্গীকার।</p></div>
<div class="wrap">
<div class="stats">
<div><b>—</b>অভিজ্ঞ শিক্ষক</div>
<div><b>—</b>শিক্ষার্থী</div>
<div><b>—</b>পাসের হার</div>
<div><b>—</b>বছরের অভিজ্ঞতা</div>
</div>
<h2>আমাদের কোর্সসমূহ</h2><p class="sub">৬ষ্ঠ থেকে দ্বাদশ শ্রেণি — বিজ্ঞান, ব্যবসায় শিক্ষা ও মানবিক</p>
<div class="courses">
<div class="course"><span class="cls">৬ষ্ঠ – ৮ম শ্রেণি</span><h3>সাধারণ কোর্স</h3><p>গণিত, ইংরেজি, বিজ্ঞান ও বাংলা — সব বিষয় একসাথে।</p><div class="fee">মাসিক ফি: ৳৮০০</div></div>
<div class="course"><span class="cls">৯ম – ১০ম শ্রেণি</span><h3>এসএসসি প্রস্তুতি</h3><p>বিজ্ঞান বিভাগের পূর্ণ প্রস্তুতি, মডেল টেস্টসহ।</p><div class="fee">মাসিক ফি: ৳১,২০০</div></div>
<div class="course"><span class="cls">একাদশ – দ্বাদশ</span><h3>এইচএসসি প্রস্তুতি</h3><p>পদার্থ, রসায়ন, গণিত ও জীববিজ্ঞান — গভীর প্রস্তুতি।</p><div class="fee">মাসিক ফি: ৳১,৫০০</div></div>
<div class="course"><span class="cls">বিশেষ ব্যাচ</span><h3>ইংরেজি স্পোকেন</h3><p>সপ্তাহে ৩ দিন — কথা বলা ও লেখার দক্ষতা।</p><div class="fee">মাসিক ফি: ৳৬০০</div></div>
</div>
<h2 style="margin-top:40px">ক্লাসের সময়সূচি</h2><p class="sub">সপ্তাহে ৬ দিন ক্লাস • শুক্রবার বন্ধ</p>
<table><tr><th>ব্যাচ</th><th>সময়</th><th>দিন</th></tr>
<tr><td>সকাল ব্যাচ</td><td>সকাল ৭টা — ১০টা</td><td>শনি – বৃহস্পতি</td></tr>
<tr><td>বিকেল ব্যাচ</td><td>বিকেল ৩টা — ৬টা</td><td>শনি – বৃহস্পতি</td></tr>
<tr><td>সন্ধ্যা ব্যাচ</td><td>সন্ধ্যা ৬টা — ৯টা</td><td>শনি – বৃহস্পতি</td></tr></table>
<h2 style="margin-top:40px">আমাদের শিক্ষকবৃন্দ</h2><!-- আসল শিক্ষকদের নাম ও বিষয় এখানে বসান। -->
<div class="teachers">
<div class="t"><div class="av">শি</div><b>গণিত</b><br><span style="color:#64748b;font-size:13px">গণিত বিভাগ</span></div>
<div class="t"><div class="av">শি</div><b>ইংরেজি</b><br><span style="color:#64748b;font-size:13px">ইংরেজি বিভাগ</span></div>
<div class="t"><div class="av">শি</div><b>বিজ্ঞান</b><br><span style="color:#64748b;font-size:13px">বিজ্ঞান বিভাগ</span></div>
</div>
<div class="form" id="admit"><h2>ভর্তির ফর্ম</h2>
<form onsubmit="return admitNow(event)">
<label for="tuitionName">শিক্ষার্থীর নাম</label><input id="tuitionName" required placeholder="শিক্ষার্থীর পুরো নাম">
<label for="tuitionClass">শ্রেণি</label><select id="tuitionClass"><option>৬ষ্ঠ শ্রেণি</option><option>৭ম শ্রেণি</option><option>৮ম শ্রেণি</option><option>৯ম শ্রেণি</option><option>১০ম শ্রেণি</option><option>একাদশ শ্রেণি</option><option>দ্বাদশ শ্রেণি</option></select>
<label for="tuitionPhone">অভিভাবকের ফোন</label><input id="tuitionPhone" required placeholder="01XXXXXXXXX">
<p id="admitError" style="color:#b91c1c;font-size:13px;margin-top:4px"></p>
<button type="submit">ভর্তির আবেদন জমা দিন</button>
</form><div id="done">✅ ধন্যবাদ! আবেদনটি এই ডিভাইসে সংরক্ষিত হয়েছে।</div><div id="admitSend" style="display:none;margin-top:14px"></div></div>
</div>
<footer>© ২০২৬ আলো কোচিং সেন্টার • রংপুর</footer>
<script>
var TUITION_WHATSAPP=''; /* মালিকের জন্য: ভর্তির আবেদন WhatsApp-এ পেতে নিজের নম্বর বসান, যেমন '8801712345678' — খালি রাখলে আবেদন শুধু এই ডিভাইসে সংরক্ষিত হবে। */
${WHATSAPP_NORMALIZER_JS}
function admitNow(e){e.preventDefault();var phone=document.getElementById('tuitionPhone').value.trim();var err=document.getElementById('admitError');if(!/^01[3-9]\\d{8}$/.test(phone)){if(err)err.textContent='সঠিক মোবাইল নম্বর দিন (01 দিয়ে শুরু, মোট ১১ সংখ্যা)';return false;}if(err)err.textContent='';var b={name:document.getElementById('tuitionName').value.trim(),cls:document.getElementById('tuitionClass').value,phone:phone,createdAt:new Date().toISOString()};try{var k='tuition-admissions-v1';var l=JSON.parse(localStorage.getItem(k)||'[]');if(!Array.isArray(l))l=[];l.push(b);localStorage.setItem(k,JSON.stringify(l));}catch(ex){}var send=document.getElementById('admitSend');if(send){var _wa=normalizeWhatsAppNumber(TUITION_WHATSAPP);if(_wa){var msg='আসসালামু আলাইকুম, ভর্তির আবেদন করতে চাই।\\nনাম: '+b.name+'\\nশ্রেণি: '+b.cls+'\\nফোন: '+b.phone;send.innerHTML='<a href="https://wa.me/'+_wa+'?text='+encodeURIComponent(msg)+'" target="_blank" rel="noopener" style="display:block;background:#2563eb;color:#fff;text-align:center;padding:12px;border-radius:999px;font-weight:800;text-decoration:none">হোয়াটসঅ্যাপে আবেদন পাঠান</a>';}else{send.innerHTML='<p style="color:#64748b;font-size:13px;text-align:center">আবেদনটি এই ডিভাইসে সংরক্ষিত হয়েছে — মালিকের WhatsApp নম্বর বসানো হলে এখান থেকে সরাসরি পাঠানো যাবে।</p>';}send.style.display='block';}var doneEl=document.getElementById('done');if(normalizeWhatsAppNumber(TUITION_WHATSAPP)){doneEl.textContent='✅ ধন্যবাদ! নিচের বোতামে হোয়াটসঅ্যাপে আবেদনটি পাঠালে ভর্তির বিষয়ে যোগাযোগ করা হবে।';}doneEl.style.display='block';e.target.reset();return false;}
</script>
</body>
</html>`,
  },
  {
    id: 'mosque',
    title: 'মসজিদ নোটিশ বোর্ড',
    kind: 'Mosque',
    badge: 'টেমপ্লেট • ফ্রি',
    description: 'নামাজের সময়, নোটিশ ও দান — মসজিদের ওয়েবসাইট।',
    icon: MoonStar,
    color: 'from-teal-500/20 to-emerald-500/20 border-teal-500/30 text-teal-300',
    html: `<!DOCTYPE html>
<html lang="bn">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="theme-color" content="#0f766e">
<title>জামে মসজিদ — নামাজের সময় ও নোটিশ</title>
<meta name="description" content="নামাজের সময়, নোটিশ ও দান — মসজিদের ওয়েবসাইট।">
<meta property="og:title" content="জামে মসজিদ — নামাজের সময় ও নোটিশ">
<meta property="og:description" content="নামাজের সময়, নোটিশ ও দান — মসজিদের ওয়েবসাইট।">
<meta property="og:type" content="website">
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'Hind Siliguri','Noto Sans Bengali',system-ui,sans-serif;background:#f0fdfa;color:#134e4a;line-height:1.7}
header{background:#0f766e;color:#fff;text-align:center;padding:34px 20px}
header .moon{font-size:40px}
header h1{font-size:30px;margin:6px 0}
header p{opacity:.9}
.wrap{max-width:960px;margin:0 auto;padding:28px 20px}
.notice{background:#fef3c7;border:1px solid #f59e0b;border-radius:14px;padding:16px 20px;margin-bottom:26px}
.notice b{color:#92400e}
h2{font-size:22px;margin-bottom:14px;color:#0f766e}
table{width:100%;background:#fff;border-collapse:collapse;border-radius:14px;overflow:hidden;font-size:15px;box-shadow:0 2px 10px rgba(0,0,0,.05)}
th{background:#0f766e;color:#fff;padding:12px;text-align:left}
td{padding:12px;border-bottom:1px solid #ccfbf1}
tr:last-child td{border-bottom:0}
td.now{background:#fef9c3;font-weight:800}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px;margin-top:28px}
.card{background:#fff;border:1px solid #99f6e4;border-radius:16px;padding:22px}
.card h3{margin-bottom:8px}
.card p{color:#475569;font-size:14px}
.card .big{font-size:24px;font-weight:800;color:#0f766e}
.donate{background:#0f766e;color:#fff;border-radius:20px;padding:32px 24px;text-align:center;margin-top:30px}
.donate a{display:inline-block;background:#fbbf24;color:#134e4a;padding:12px 30px;border-radius:999px;font-weight:800;text-decoration:none;margin-top:14px}
footer{background:#134e4a;color:#99f6e4;text-align:center;padding:22px;font-size:13px}
</style>
</head>
<body>
<header><div class="moon">☪️</div><h1>জামে মসজিদ, রংপুর</h1><p>বিসমিল্লাহির রাহমানির রাহিম — নামাজ কায়েম করুন, যাকাত দিন</p></header>
<div class="wrap">
<div class="notice">📢 <b>জরুরি নোটিশ (উদাহরণ):</b> আগামী শুক্রবার জুমার খুতবা শুরু দুপুর ১২:৩০ মিনিটে। মসজিদের নতুন ভবনের ছাদ ঢালাইয়ের কাজ চলছে — দানের জন্য কমিটির সঙ্গে যোগাযোগ করুন।</div>
<h2>🕌 নামাজের সময়সূচি</h2>
<!-- উদাহরণ সময়সূচি — নিজের মসজিদের আসল সময় বসান; নিচের সময়গুলো আসল নয়। --><p style="color:#475569;font-size:14px;margin-bottom:12px">সময়সূচি প্রতি মাসে হালনাগাদ করা হয়।</p>
<table>
<tr><th>নামাজ</th><th>আজান</th><th>জামাত</th></tr>
<tr><td>ফজর</td><td>ভোর ৫:০০</td><td class="now">ভোর ৫:৩০</td></tr>
<tr><td>যোহর</td><td>দুপুর ১২:০০</td><td>দুপুর ১:১৫</td></tr>
<tr><td>আসর</td><td>বিকেল ৪:১৫</td><td>বিকেল ৪:৩০</td></tr>
<tr><td>মাগরিব</td><td>সন্ধ্যা ৫:৪৫</td><td>সন্ধ্যা ৫:৫০</td></tr>
<tr><td>এশা</td><td>রাত ৭:৩০</td><td>রাত ৮:০০</td></tr>
<tr><td>জুমা</td><td>দুপুর ১২:০০</td><td>দুপুর ১:০০</td></tr>
</table>
<div class="grid">
<div class="card"><h3>📖 কুরআন শিক্ষা</h3><p>শিশুদের জন্য প্রতিদিন বাদ ফজর ও বাদ আসর কুরআন শিক্ষার ক্লাস। ভর্তি সম্পূর্ণ ফ্রি।</p></div>
<div class="card"><h3>🕌 ইমাম ও খতিব</h3><p>পাঁচ ওয়াক্ত নামাজ ও জুমার খুতবা পরিচালনা করেন।</p></div>
<div class="card"><h3>💰 এ মাসের দান</h3><p class="big">—</p><!-- আসল দানের হিসাব ও লক্ষ্য এখানে বসান। --></div>
<div class="card"><h3>📅 আসন্ন অনুষ্ঠান</h3><p>ইসলামিক আলোচনা সভা — আগামী শুক্রবার বাদ মাগরিব। সবার আমন্ত্রণ রইল।</p></div>
</div>
<div class="donate"><h2 style="color:#fff">মসজিদের উন্নয়নে দান করুন</h2><p>সদকায়ে জারিয়া — আপনার দানেই গড়ে উঠবে আল্লাহর ঘর। দান করতে মসজিদ কমিটির সঙ্গে যোগাযোগ করুন।</p></div>
</div>
<footer>© ২০২৬ জামে মসজিদ কমিটি</footer>
</body>
</html>`,
  },
  {
    id: 'cv',
    title: 'সিভি / রিজিউমে',
    kind: 'CV',
    badge: 'টেমপ্লেট • ফ্রি',
    description: 'পরিষ্কার, প্রিন্ট-বান্ধব সিভি — চাকরির আবেদনের জন্য। ভেতরের লেখা উদাহরণ — নিজের তথ্য বসিয়ে নিন।',
    icon: FileText,
    color: 'from-slate-500/20 to-gray-500/20 border-slate-500/30 text-slate-300',
    html: `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="theme-color" content="#1e293b">
<title>আমার সিভি — CV / Resume</title>
<meta name="description" content="পরিষ্কার, প্রিন্ট-বান্ধব সিভি — চাকরির আবেদনের জন্য।">
<meta property="og:title" content="আমার সিভি — CV / Resume">
<meta property="og:description" content="পরিষ্কার, প্রিন্ট-বান্ধব সিভি — চাকরির আবেদনের জন্য।">
<meta property="og:type" content="website">
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:Georgia,'Times New Roman',serif;color:#1e293b;background:#f1f5f9;line-height:1.6}
.page{max-width:820px;margin:24px auto;background:#fff;padding:48px 56px;box-shadow:0 4px 24px rgba(0,0,0,.08)}
h1{font-size:32px;letter-spacing:.5px}
.role{color:#475569;font-size:17px;margin:4px 0 12px}
.contact{font-size:13px;color:#64748b;border-bottom:2px solid #1e293b;padding-bottom:14px;margin-bottom:22px}
.contact span{margin-right:14px}
h2{font-size:15px;text-transform:uppercase;letter-spacing:2px;color:#1e293b;border-bottom:1px solid #cbd5e1;padding-bottom:6px;margin:26px 0 12px}
p{font-size:14px}
.job{margin-bottom:16px}
.job .row{display:flex;justify-content:space-between;font-size:14px}
.job .row b{font-size:15px}
.job .row i{color:#64748b}
.job ul{margin:6px 0 0 18px;font-size:14px;color:#334155}
.skills{display:flex;flex-wrap:wrap;gap:8px}
.skills span{background:#f1f5f9;border:1px solid #cbd5e1;border-radius:999px;padding:4px 14px;font-size:13px}
.edu{margin-bottom:10px;font-size:14px}
.print-btn{text-align:center;margin:16px 0}
.print-btn button{background:#1e293b;color:#fff;border:0;padding:11px 28px;border-radius:999px;font-weight:700;cursor:pointer;font-size:14px}
@media print{body{background:#fff}.page{box-shadow:none;margin:0;max-width:none}.print-btn{display:none}}
@media(max-width:640px){.page{padding:28px 22px}}
</style>
</head>
<body>
<div class="print-btn"><button onclick="window.print()">🖨️ Print / Save as PDF</button></div>
<div class="page">
<!-- নিজের নাম এখানে বসান। -->
<h1>আমার নাম</h1>
<div class="role">Small Business Owner &amp; Web Developer</div>
<!-- নিজের শহর, ইমেইল ও প্রোফাইল লিংক এখানে বসান। -->
<div class="contact"><span>📍 বাংলাদেশ</span></div>
<h2>Profile</h2>
<p>Example profile: entrepreneur and self-taught web developer building websites for local businesses — landing pages, online shops and PWA apps that work on any phone. Replace with your own summary.</p>
<h2>Experience</h2>
<div class="job"><div class="row"><b>Owner — Example Retail Shop</b><i>2023 — Present</i></div><ul><li>Run a retail shop; manage sourcing, pricing and daily sales.</li><li>Built the shop's online store with cart, bKash payment and WhatsApp orders.</li><li>Run Facebook marketing and WhatsApp orders for the shop.</li></ul></div>
<div class="job"><div class="row"><b>Freelance Web Developer</b><i>2024 — Present</i></div><ul><li>Built websites for local shops, coaching centres and restaurants.</li><li>Specialise in fast, mobile-first sites that work offline as PWA apps.</li></ul></div>
<div class="job"><div class="row"><b>Online Seller</b><i>2025 — Present</i></div><ul><li>Sell products online; manage listings, pricing and delivery.</li><li>Handle product photography and customer messages.</li></ul></div>
<h2>Skills</h2>
<div class="skills"><span>HTML / CSS / JavaScript</span><span>React</span><span>PWA</span><span>Firebase</span><span>GitHub</span><span>Digital Marketing</span><span>Facebook Ads</span><span>Wholesale Sourcing</span></div>
<h2>Education</h2>
<!-- Example education — replace with your own schools and years before sending this CV. -->
<div class="edu"><b>HSC</b></div>
<div class="edu"><b>SSC</b></div>
<h2>Languages</h2>
<p>Bengali (native) • English (working proficiency)</p>
<h2>References</h2>
<p>Available on request.</p>
</div>
<div class="print-btn"><button onclick="window.print()">🖨️ Print / Save as PDF</button></div>
</body>
</html>`,
  },
  {
    id: 'event',
    title: 'বিয়ে / ইভেন্ট আমন্ত্রণ',
    kind: 'Event',
    badge: 'টেমপ্লেট • ফ্রি',
    description: 'কাউন্টডাউন, অনুষ্ঠানসূচি ও RSVP — বিয়ের আমন্ত্রণপত্র।',
    icon: PartyPopper,
    color: 'from-pink-500/20 to-rose-500/20 border-pink-500/30 text-pink-300',
    html: `<!DOCTYPE html>
<html lang="bn">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="theme-color" content="#be185d">
<title>বিয়ের আমন্ত্রণ</title>
<meta name="description" content="কাউন্টডাউন, অনুষ্ঠানসূচি ও RSVP — বিয়ের আমন্ত্রণপত্র।">
<meta property="og:title" content="বিয়ের আমন্ত্রণ">
<meta property="og:description" content="কাউন্টডাউন, অনুষ্ঠানসূচি ও RSVP — বিয়ের আমন্ত্রণপত্র।">
<meta property="og:type" content="website">
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'Hind Siliguri','Noto Sans Bengali',system-ui,sans-serif;background:#fff1f2;color:#4c0519;line-height:1.7;text-align:center}
.hero{background:linear-gradient(160deg,#fbcfe8,#fda4af 55%,#f9a8d4);padding:70px 20px 60px}
.hero .ring{font-size:52px}
.hero h1{font-size:40px;margin:10px 0 4px}
.hero p{font-size:18px}
.hero .date{display:inline-block;background:#fff;color:#be185d;font-weight:800;padding:8px 22px;border-radius:999px;margin-top:18px}
.count{display:flex;gap:12px;justify-content:center;margin:28px 0 8px;flex-wrap:wrap}
.count div{background:#fff;border-radius:16px;padding:16px 10px;min-width:84px;box-shadow:0 4px 16px rgba(190,24,93,.15)}
.count b{font-size:30px;color:#be185d;display:block;line-height:1.1}
.count span{font-size:12px;color:#9f1239}
.wrap{max-width:860px;margin:0 auto;padding:36px 20px}
.card{background:#fff;border:1px solid #fbcfe8;border-radius:20px;padding:28px;margin-bottom:20px}
.card h2{color:#be185d;margin-bottom:10px}
.program{text-align:left;max-width:480px;margin:0 auto}
.program div{display:flex;justify-content:space-between;padding:10px 0;border-bottom:1px dashed #fbcfe8;font-size:15px}
.program div:last-child{border-bottom:0}
.venue{font-size:15px;color:#6b7280}
.venue b{color:#4c0519}
form{max-width:440px;margin:0 auto;text-align:left}
form label{display:block;font-size:14px;font-weight:700;margin:12px 0 4px}
form input,form select{width:100%;padding:11px 14px;border:1px solid #f9a8d4;border-radius:10px;font-size:15px;font-family:inherit}
form button{width:100%;background:#be185d;color:#fff;border:0;padding:13px;border-radius:999px;font-weight:800;font-size:16px;cursor:pointer;margin-top:20px}
#done{display:none;background:#fdf2f8;border:1px solid #f9a8d4;color:#9d174d;border-radius:12px;padding:14px;margin-top:16px;text-align:center;font-weight:700}
footer{padding:26px;color:#9f1239;font-size:14px}
@media(max-width:640px){.hero h1{font-size:30px}}
</style>
</head>
<body>
<div class="hero">
<div class="ring">💍</div>
<!-- নিজের নাম, তারিখ ও ভেন্যু বসান — নিচের নাম/তারিখ খালি জায়গা, উদাহরণ নয়। -->
<h1>বর ❤️ কনে</h1>
<p>আমাদের বিয়েতে আপনাদের সাদর আমন্ত্রণ</p>
<span class="date">📅 তারিখ শীঘ্রই জানানো হবে</span>
<div class="count">
<div><b id="d">--</b><span>দিন</span></div>
<div><b id="h">--</b><span>ঘণ্টা</span></div>
<div><b id="m">--</b><span>মিনিট</span></div>
<div><b id="s">--</b><span>সেকেন্ড</span></div>
</div>
</div>
<div class="wrap">
<div class="card"><h2>💌 আমন্ত্রণ</h2><p>আলহামদুলিল্লাহ, আল্লাহর অশেষ রহমতে আমাদের বিয়ের দিন ঠিক হয়েছে। এই আনন্দের দিনে আপনার উপস্থিতি আমাদের জন্য সবচেয়ে বড় উপহার। আপনি ও আপনার পরিবার সাদরে আমন্ত্রিত।</p></div>
<div class="card"><h2>🎉 অনুষ্ঠানসূচি</h2><div class="program">
<div><span>🎊 হলুদ</span><b>সময় শীঘ্রই জানানো হবে</b></div>
<div><span>💍 বিয়ে (আকদ)</span><b>সময় শীঘ্রই জানানো হবে</b></div>
<div><span>🍽️ ওয়ালিমা / ভোজ</span><b>সময় শীঘ্রই জানানো হবে</b></div>
<div><span>🎁 বৌভাত</span><b>সময় শীঘ্রই জানানো হবে</b></div>
</div></div>
<div class="card"><h2>📍 ভেন্যু</h2><p class="venue">ভেন্যুর ঠিকানা আমন্ত্রণপত্রে জানানো হবে।</p></div>
<div class="card"><h2>✅ উপস্থিতি জানান (RSVP)</h2>
<form onsubmit="return rsvpNow(event)">
<label for="rsvpName">আপনার নাম</label><input id="rsvpName" required placeholder="আপনার নাম">
<label for="rsvpGuests">কতজন আসবেন?</label><select id="rsvpGuests"><option>১ জন</option><option>২ জন</option><option>৩ জন</option><option>৪+ জন</option></select>
<button type="submit">উপস্থিতি নিশ্চিত করুন</button>
</form><div id="done">❤️ ধন্যবাদ! উপস্থিতিটি এই ডিভাইসে সংরক্ষিত হয়েছে।</div><div id="rsvpSend" style="display:none;margin-top:14px"></div></div>
</div>
<footer>আমাদের বিয়ে • বাংলাদেশ</footer>
<script>
var target=null; /* নিজের বিয়ের তারিখ ও সময় বসান, যেমন: new Date('2026-12-12T11:00:00+06:00').getTime() — তারিখ না বসালে কাউন্টডাউন '—' দেখাবে। */
function tick(){
if(target===null){document.getElementById('d').textContent='—';document.getElementById('h').textContent='—';document.getElementById('m').textContent='—';document.getElementById('s').textContent='—';return;}
var diff=target-Date.now();
if(diff<0){diff=0;}
document.getElementById('d').textContent=Math.floor(diff/86400000);
document.getElementById('h').textContent=Math.floor(diff/3600000)%24;
document.getElementById('m').textContent=Math.floor(diff/60000)%60;
document.getElementById('s').textContent=Math.floor(diff/1000)%60;
}
tick();setInterval(tick,1000);
var EVENT_WHATSAPP=''; /* আয়োজকের জন্য: RSVP WhatsApp-এ পেতে নিজের নম্বর বসান, যেমন '8801712345678' — খালি রাখলে উপস্থিতি শুধু এই ডিভাইসে সংরক্ষিত হবে। */
${WHATSAPP_NORMALIZER_JS}
function rsvpNow(e){e.preventDefault();var b={name:document.getElementById('rsvpName').value.trim(),guests:document.getElementById('rsvpGuests').value,createdAt:new Date().toISOString()};try{var k='event-rsvps-v1';var l=JSON.parse(localStorage.getItem(k)||'[]');if(!Array.isArray(l))l=[];l.push(b);localStorage.setItem(k,JSON.stringify(l));}catch(ex){}var send=document.getElementById('rsvpSend');if(send){var _wa=normalizeWhatsAppNumber(EVENT_WHATSAPP);if(_wa){var msg='আসসালামু আলাইকুম, বিয়েতে আসছি।\\nনাম: '+b.name+'\\nআসবেন: '+b.guests;send.innerHTML='<a href="https://wa.me/'+_wa+'?text='+encodeURIComponent(msg)+'" target="_blank" rel="noopener" style="display:block;background:#be185d;color:#fff;text-align:center;padding:12px;border-radius:999px;font-weight:800;text-decoration:none">হোয়াটসঅ্যাপে জানান</a>';}else{send.innerHTML='<p style="color:#6b7280;font-size:13px;text-align:center">উপস্থিতিটি এই ডিভাইসে সংরক্ষিত হয়েছে — আয়োজকের WhatsApp নম্বর বসানো হলে এখান থেকে সরাসরি পাঠানো যাবে।</p>';}send.style.display='block';}var doneEl=document.getElementById('done');if(normalizeWhatsAppNumber(EVENT_WHATSAPP)){doneEl.textContent='❤️ ধন্যবাদ! নিচের বোতামে হোয়াটসঅ্যাপে জানালে আয়োজক আপনার উপস্থিতি পাবেন।';}doneEl.style.display='block';e.target.reset();return false;}
</script>
</body>
</html>`,
  },
  {
    id: 'blog',
    title: 'ব্যক্তিগত ব্লগ',
    kind: 'Blog',
    badge: 'টেমপ্লেট • ফ্রি',
    description: 'মাল্টি-পেজ ব্লগ: লেখা লিখুন, খুঁজুন, মন্তব্য করুন, বাংলা/ইংরেজি — লেখা ও মন্তব্য এই ডিভাইসেই থাকে।',
    icon: Newspaper,
    color: 'from-violet-500/20 to-purple-500/20 border-violet-500/30 text-violet-300',
    html: BLOG_INDEX_HTML,
    files: BLOG_FILES,
  },
  {
    id: 'business',
    title: 'সার্ভিস ব্যবসা (সেলুন/টিউশন)',
    kind: 'Business',
    badge: 'টেমপ্লেট • ফ্রি',
    description: 'মাল্টি-পেজ ব্যবসা: বুকিং, যোগাযোগ ফর্ম, অ্যাডমিন, মানচিত্র ও শেয়ার — সব এই ডিভাইসেই চলে।',
    icon: Calendar,
    color: 'from-teal-500/20 to-emerald-500/20 border-teal-500/30 text-teal-300',
    html: BIZ_INDEX_HTML,
    files: BUSINESS_FILES,
  },
  {
    id: 'gallery',
    title: 'ছবির গ্যালারি',
    kind: 'Gallery',
    badge: 'টেমপ্লেট • ফ্রি',
    description: 'মাল্টি-পেজ গ্যালারি: ক্যাটাগরি ফিল্টার, কীবোর্ড-চালিত লাইটবক্স, আলো/অন্ধকার থিম — ছবি lazy-load হয়। ছবিগুলো Unsplash থেকে আসে, তাই ছবি দেখতে ইন্টারনেট লাগবে।',
    icon: Image,
    color: 'from-sky-500/20 to-indigo-500/20 border-sky-500/30 text-sky-300',
    html: GALLERY_INDEX_HTML,
    files: GALLERY_FILES,
  },
  {
    id: 'news',
    title: 'সংবাদ / ম্যাগাজিন সাইট',
    kind: 'News',
    badge: 'টেমপ্লেট • ফ্রি',
    description: 'ক্যাটাগরি, ফিচার্ড লেখা ও আর্টিকেল গ্রিড — স্থানীয় সংবাদ বা ম্যাগাজিনের জন্য।',
    icon: Newspaper,
    color: 'from-rose-500/20 to-red-500/20 border-rose-500/30 text-rose-300',
    html: `<!DOCTYPE html>
<html lang="bn">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="theme-color" content="#be123c">
<meta name="description" content="রংপুর বার্তা — স্বাস্থ্য, ব্যবসা, খাবার, প্রযুক্তি ও শিক্ষা নিয়ে সহজ বাংলায় লেখা।">
<meta property="og:title" content="রংপুর বার্তা — সহজ বাংলায় খবর ও লেখা">
<meta property="og:description" content="স্বাস্থ্য, ব্যবসা, খাবার, প্রযুক্তি ও শিক্ষা নিয়ে সহজ বাংলায় লেখা।">
<title>রংপুর বার্তা — সহজ বাংলায় খবর ও লেখা</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'Hind Siliguri','Noto Sans Bengali',system-ui,sans-serif;color:#1e293b;background:#fff7ed;line-height:1.7}
a{text-decoration:none;color:inherit}
.wrap{max-width:1020px;margin:0 auto;padding:0 20px}
.masthead{background:#be123c;color:#fff;text-align:center;padding:26px 16px 20px}
.masthead .date{font-size:13px;opacity:.85}
.masthead h1{font-size:34px;line-height:1.2;margin:6px 0 4px}
.masthead p{opacity:.9;font-size:14px}
nav{background:#881337;color:#fff}
nav .wrap{display:flex;gap:4px;overflow-x:auto;padding:0 12px}
nav a{padding:11px 14px;font-size:14px;font-weight:700;white-space:nowrap}
nav a:hover{background:#9f1239}
.featured{display:grid;grid-template-columns:1.4fr 1fr;gap:20px;padding:28px 0 8px}
.featured .lead{background:#fff;border:1px solid #fed7aa;border-radius:16px;padding:26px}
.featured .lead .tag,.tag{display:inline-block;background:#be123c;color:#fff;font-size:11px;font-weight:700;padding:3px 10px;border-radius:999px}
.featured .lead h2{font-size:26px;line-height:1.35;margin:12px 0 8px;color:#0f172a}
.featured .lead p{color:#475569;font-size:15px}
.featured .side{display:flex;flex-direction:column;gap:14px}
.featured .side article{background:#fff;border:1px solid #fed7aa;border-radius:14px;padding:18px}
.featured .side h3{font-size:16px;line-height:1.4;margin-top:8px;color:#0f172a}
.featured .side p{color:#64748b;font-size:13px;margin-top:4px}
section{padding:28px 0}
section h2{font-size:22px;color:#0f172a;margin-bottom:16px;border-bottom:3px solid #be123c;padding-bottom:8px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px}
.card{background:#fff;border:1px solid #fed7aa;border-radius:14px;padding:20px}
.card h3{font-size:17px;line-height:1.45;margin:10px 0 6px;color:#0f172a}
.card p{color:#475569;font-size:14px}
footer{background:#0f172a;color:#94a3b8;text-align:center;padding:26px;font-size:13px}
@media(max-width:640px){.featured{grid-template-columns:1fr}.masthead h1{font-size:26px}.featured .lead h2{font-size:21px}}
</style>
</head>
<body>
<div class="masthead"><div class="wrap"><div class="date">রংপুর • বাংলাদেশ</div><h1>রংপুর বার্তা</h1><p>সহজ বাংলায় খবর ও লেখা — স্বাস্থ্য, ব্যবসা, খাবার, প্রযুক্তি ও শিক্ষা</p></div></div>
<nav><div class="wrap"><a href="#featured">প্রধান</a><a href="#health">স্বাস্থ্য</a><a href="#business">ব্যবসা</a><a href="#food">খাবার</a><a href="#tech">প্রযুক্তি</a><a href="#edu">শিক্ষা</a></div></nav>
<div class="wrap">
<div class="featured" id="featured">
<article class="lead"><span class="tag">স্বাস্থ্য</span><h2>শীতে সুস্থ থাকার ৫টি সহজ উপায়</h2><p>শীত এলেই সর্দি-কাশি বাড়ে। গরম পানি পান, হালকা গরম কাপড়, নিয়মিত হাঁটা, ভিটামিন সি-সমৃদ্ধ খাবার আর পর্যাপ্ত ঘুম — এই পাঁচটি অভ্যাসেই শীতটা অনেক সহজ হয়ে যায়।</p></article>
<div class="side">
<article><span class="tag">ব্যবসা</span><h3>ছোট ব্যবসায় ডিজিটাল পেমেন্ট: শুরুটা যেভাবে করবেন</h3><p>বিকাশ-নগদে পেমেন্ট নেওয়া এখন দোকানের জন্য প্রায় জরুরি।</p></article>
<article><span class="tag">খাবার</span><h3>রংপুরের ঐতিহ্যবাহী খাবার: শোলকা আর ডিমের ঝোল</h3><p>শীতের সকালে গরম ভাতের সাথে শোলকার ঝোল — রংপুরের ঘরে ঘরে চেনা স্বাদ।</p></article>
</div>
</div>
<section id="health"><h2>স্বাস্থ্য</h2><div class="grid">
<div class="card"><span class="tag">স্বাস্থ্য</span><h3>শীতে সুস্থ থাকার ৫টি সহজ উপায়</h3><p>গরম পানি, হালকা গরম কাপড়, নিয়মিত হাঁটা, ভিটামিন সি আর পর্যাপ্ত ঘুম।</p></div>
<div class="card"><span class="tag">স্বাস্থ্য</span><h3>প্রতিদিন ৩০ মিনিট হাঁটলে শরীরে যা বদলায়</h3><p>হাঁটা সবচেয়ে সহজ ব্যায়াম — হার্ট ভালো থাকে, ঘুম ভালো হয়, মনও হালকা থাকে।</p></div>
</div></section>
<section id="business"><h2>ব্যবসা</h2><div class="grid">
<div class="card"><span class="tag">ব্যবসা</span><h3>ছোট ব্যবসায় ডিজিটাল পেমেন্ট: শুরুটা যেভাবে করবেন</h3><p>বিকাশ-নগদে পেমেন্ট নেওয়া এখন দোকানের জন্য প্রায় জরুরি — শুরু করুন একটিই নম্বর দিয়ে।</p></div>
<div class="card"><span class="tag">ব্যবসা</span><h3>দোকানের হিসাব খাতা থেকে ফোনে — সহজ পদ্ধতি</h3><p>প্রতিদিনের বিক্রি আর খরচ ফোনে লিখে রাখলে মাস শেষে হিসাব মেলানো অনেক সহজ হয়।</p></div>
</div></section>
<section id="food"><h2>খাবার</h2><div class="grid">
<div class="card"><span class="tag">খাবার</span><h3>রংপুরের ঐতিহ্যবাহী খাবার: শোলকা আর ডিমের ঝোল</h3><p>শীতের সকালে গরম ভাতের সাথে শোলকার ঝোল — রংপুরের ঘরে ঘরে চেনা স্বাদ।</p></div>
</div></section>
<section id="tech"><h2>প্রযুক্তি</h2><div class="grid">
<div class="card"><span class="tag">প্রযুক্তি</span><h3>স্মার্টফোনের ব্যাটারি বেশিক্ষণ ধরে রাখার উপায়</h3><p>স্ক্রিনের উজ্জ্বলতা কমান, অপ্রয়োজনীয় অ্যাপ বন্ধ রাখুন, ব্যাটারি সেভার চালু করুন।</p></div>
</div></section>
<section id="edu"><h2>শিক্ষা</h2><div class="grid">
<div class="card"><span class="tag">শিক্ষা</span><h3>বই পড়ার অভ্যাস গড়ার ৭টি উপায়</h3><p>প্রতিদিন মাত্র ১০ পাতা দিয়ে শুরু করুন — ছোট শুরুই টেকসই অভ্যাস গড়ে।</p></div>
</div></section>
</div>
<footer>© ২০২৬ রংপুর বার্তা • রংপুর, বাংলাদেশ</footer>
</body>
</html>`,
  },
  {
    id: 'gym',
    title: 'জিম / ফিটনেস ক্লাব',
    kind: 'Gym',
    badge: 'টেমপ্লেট • ফ্রি',
    description: 'ক্লাসের সময়সূচি, মেম্বারশিপ প্ল্যান ও সুবিধা — জিম বা ফিটনেস ক্লাবের জন্য। ভেতরের লেখা উদাহরণ — নিজের তথ্য বসিয়ে নিন।',
    icon: Dumbbell,
    color: 'from-lime-500/20 to-green-500/20 border-lime-500/30 text-lime-300',
    html: `<!DOCTYPE html>
<html lang="bn">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="theme-color" content="#3f6212">
<meta name="description" content="পাওয়ার ফিটনেস ক্লাব, রংপুর — ক্লাসের সময়সূচি, মেম্বারশিপ প্ল্যান ও সুবিধা। ভর্তির জন্য সরাসরি ক্লাবে আসুন।">
<meta property="og:title" content="পাওয়ার ফিটনেস ক্লাব — রংপুর">
<meta property="og:description" content="ক্লাসের সময়সূচি, মেম্বারশিপ প্ল্যান ও সুবিধা। ভর্তির জন্য সরাসরি ক্লাবে আসুন।">
<title>পাওয়ার ফিটনেস ক্লাব — রংপুর</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'Hind Siliguri','Noto Sans Bengali',system-ui,sans-serif;color:#1a2e05;background:#f7fee7;line-height:1.7}
a{text-decoration:none;color:inherit}
.wrap{max-width:1020px;margin:0 auto;padding:0 20px}
header{background:#365314;color:#fff}
.nav{display:flex;align-items:center;justify-content:space-between;padding:16px 20px;max-width:1020px;margin:0 auto}
.logo{font-size:21px;font-weight:800}
.nav a.btn{background:#84cc16;color:#1a2e05;padding:9px 18px;border-radius:999px;font-weight:800;font-size:14px}
.hero{background:linear-gradient(135deg,#365314,#65a30d);color:#fff;padding:64px 0;text-align:center}
.hero h1{font-size:36px;line-height:1.25;margin-bottom:10px}
.hero p{opacity:.92;max-width:540px;margin:0 auto 22px}
.hero a{display:inline-block;background:#fff;color:#365314;padding:12px 28px;border-radius:999px;font-weight:800}
section{padding:52px 0}
h2{text-align:center;font-size:26px;margin-bottom:8px;color:#1a2e05}
.sub{text-align:center;color:#4d7c0f;margin-bottom:30px}
table{width:100%;border-collapse:collapse;background:#fff;border-radius:14px;overflow:hidden}
th,td{padding:12px 14px;text-align:left;font-size:14px;border-bottom:1px solid #d9f99d}
th{background:#365314;color:#fff}
tr:last-child td{border-bottom:none}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:16px}
.card{background:#fff;border:1px solid #d9f99d;border-radius:16px;padding:24px}
.card h3{font-size:18px;margin-bottom:6px;color:#1a2e05}
.card p{color:#4d7c0f;font-size:14px}
.plans{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:16px}
.plan{background:#fff;border:2px solid #d9f99d;border-radius:16px;padding:26px;text-align:center}
.plan.hot{border-color:#65a30d;box-shadow:0 10px 26px rgba(101,163,13,.18)}
.plan .amt{font-size:32px;font-weight:800;color:#3f6212}
.plan ul{list-style:none;margin:14px 0;color:#365314;font-size:14px}
.plan li{padding:4px 0}
.hours{background:#365314;color:#fff;border-radius:20px;padding:36px 24px;text-align:center}
.hours h2{color:#fff}
.hours p{opacity:.9}
footer{background:#1a2e05;color:#a3e635;text-align:center;padding:26px;font-size:13px}
@media(max-width:640px){.hero h1{font-size:27px}th,td{padding:9px 8px;font-size:13px}}
</style>
</head>
<body>
<header><div class="nav"><div class="logo">💪 পাওয়ার ফিটনেস ক্লাব</div><a class="btn" href="#plans">ভর্তি হোন</a></div></header>
<div class="hero"><div class="wrap">
<h1>সুস্থ শরীর, ফুরফুরে মন —<br>আজ থেকেই শুরু করুন</h1>
<p>রংপুরের নিজের জিমে প্রশিক্ষকের তত্ত্বাবধানে ব্যায়াম করুন — ওজন কমানো, পেশি গড়া বা শুধু ফিট থাকা, যেকোনো লক্ষ্যেই আমরা পাশে আছি।</p>
<a href="#plans">মেম্বারশিপ দেখুন</a>
</div></div>
<section><div class="wrap">
<h2>সাপ্তাহিক ক্লাসের সময়সূচি</h2><p class="sub">শনি থেকে বৃহস্পতিবার — শুক্রবার ক্লাব বন্ধ থাকে</p>
<table>
<tr><th>দিন</th><th>সকাল</th><th>বিকেল</th><th>সন্ধ্যা</th></tr>
<tr><td>শনি – বুধ</td><td>কার্ডিও • ৭টা – ৮টা</td><td>ওজন প্রশিক্ষণ • ৪টা – ৫টা</td><td>যোগা • ৭টা – ৮টা</td></tr>
<tr><td>বৃহস্পতিবার</td><td>কার্ডিও • ৭টা – ৮টা</td><td>ওজন প্রশিক্ষণ • ৪টা – ৫টা</td><td>জুম্বা • ৭টা – ৮টা</td></tr>
</table>
</div></section>
<section style="background:#fff"><div class="wrap">
<h2>আমাদের সুবিধা</h2><p class="sub">শুধু মেশিন নয় — পুরো একটা ফিটনেস পরিবেশ</p>
<div class="cards">
<div class="card"><h3>🏋️ আধুনিক যন্ত্রপাতি</h3><p>ট্রেডমিল, ডাম্বেল, ওজন মেশিন — সব নিয়মিত রক্ষণাবেক্ষণ করা হয়।</p></div>
<div class="card"><h3>🧑‍🏫 সার্টিফায়েড প্রশিক্ষক</h3><p>প্রতিটি সদস্যের জন্য আলাদা ব্যায়াম পরিকল্পনা ও তত্ত্বাবধান।</p></div>
<div class="card"><h3>🥗 খাদ্য পরামর্শ</h3><p>লক্ষ্য অনুযায়ী সহজ খাদ্য তালিকা — বাড়তি খরচ ছাড়াই।</p></div>
<div class="card"><h3>🚿 লকার ও শাওয়ার</h3><p>ব্যক্তিগত লকার, শাওয়ার ও পানির ব্যবস্থা সব সদস্যের জন্য।</p></div>
</div></div></section>
<section id="plans"><div class="wrap">
<h2>মেম্বারশিপ প্ল্যান</h2><p class="sub">আপনার লক্ষ্য অনুযায়ী বেছে নিন</p>
<div class="plans">
<div class="plan"><h3>বেসিক</h3><div class="amt">৳৮০০<span style="font-size:15px">/মাস</span></div><ul><li>জিমের সব যন্ত্রপাতি</li><li>সকালের ব্যাচ</li><li>লকার সুবিধা</li></ul></div>
<div class="plan hot"><h3>স্ট্যান্ডার্ড ⭐</h3><div class="amt">৳১,৫০০<span style="font-size:15px">/মাস</span></div><ul><li>সব ব্যাচ + সব ক্লাস</li><li>প্রশিক্ষকের পরিকল্পনা</li><li>খাদ্য পরামর্শ</li></ul></div>
<div class="plan"><h3>প্রিমিয়াম</h3><div class="amt">৳২,৫০০<span style="font-size:15px">/মাস</span></div><ul><li>সব সুবিধা + ব্যক্তিগত প্রশিক্ষক</li><li>শাওয়ার ও প্রিমিয়াম লকার</li><li>মাসিক ফিটনেস রিপোর্ট</li></ul></div>
</div></div></section>
<section><div class="wrap"><div class="hours">
<h2>ক্লাবের সময়</h2>
<p>শনি – বৃহস্পতিবার: সকাল ৬টা – রাত ১০টা<br>শুক্রবার: বন্ধ<br>ঠিকানা: রংপুর শহর, বাংলাদেশ • ভর্তির জন্য সরাসরি ক্লাবে আসুন</p>
</div></div></section>
<footer>© ২০২৬ পাওয়ার ফিটনেস ক্লাব • রংপুর, বাংলাদেশ</footer>
</body>
</html>`,
  },
  {
    id: 'link-in-bio',
    title: 'লিংক-ইন-বায়ো পেজ',
    kind: 'Link in Bio',
    badge: 'টেমপ্লেট • ফ্রি',
    description: 'সব সোশ্যাল লিংক এক পেজে — বায়ো লিংকের জন্য।',
    icon: Link2,
    color: 'from-cyan-500/20 to-sky-500/20 border-cyan-500/30 text-cyan-300',
    html: `<!DOCTYPE html>
<html lang="bn">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="theme-color" content="#0e7490">
<title>আমার সব লিংক এক জায়গায়</title>
<meta name="description" content="সব সোশ্যাল লিংক এক পেজে — বায়ো লিংকের জন্য।">
<meta property="og:title" content="আমার সব লিংক এক জায়গায়">
<meta property="og:description" content="সব সোশ্যাল লিংক এক পেজে — বায়ো লিংকের জন্য।">
<meta property="og:type" content="website">
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'Hind Siliguri','Noto Sans Bengali',system-ui,sans-serif;background:linear-gradient(180deg,#164e63,#0e7490 45%,#155e75);min-height:100vh;color:#fff;text-align:center;padding:40px 18px}
.card{max-width:440px;margin:0 auto}
.avatar{width:104px;height:104px;border-radius:50%;background:#fff;color:#0e7490;display:flex;align-items:center;justify-content:center;font-size:42px;font-weight:800;margin:0 auto 14px;border:4px solid rgba(255,255,255,.5)}
h1{font-size:24px}
.sub{opacity:.85;font-size:14px;margin:6px 0 4px}
.bio{font-size:14px;opacity:.9;max-width:340px;margin:10px auto 26px}
.links a,.links .link{display:flex;align-items:center;gap:12px;background:rgba(255,255,255,.14);border:1px solid rgba(255,255,255,.35);color:#fff;text-decoration:none;padding:15px 20px;border-radius:16px;margin-bottom:12px;font-weight:700;font-size:15px;transition:background .2s}
.links a:hover{background:rgba(255,255,255,.28)}
.links .ic{font-size:22px;width:30px;text-align:center}
.links .go{margin-left:auto;opacity:.7}
.shop{background:#fff;color:#0e7490}
.shop:hover{background:#f0f9ff}
footer{opacity:.7;font-size:12px;margin-top:28px}
</style>
</head>
<body>
<div class="card">
<div class="avatar">🔗</div>
<h1>আমার সব লিংক</h1>
<p class="sub">বাংলাদেশ</p>
<p class="bio">আমার সব সোশ্যাল লিংক এক জায়গায় 👇</p>
<div class="links">
<div class="link"><span class="ic">📘</span>ফেসবুক পেজ<span class="go">→</span></div>
<div class="link"><span class="ic">▶️</span>ইউটিউব চ্যানেল<span class="go">→</span></div>
<div class="link"><span class="ic">📸</span>ইনস্টাগ্রাম<span class="go">→</span></div>
<div class="link"><span class="ic">🎵</span>টিকটক<span class="go">→</span></div>
<div class="link"><span class="ic">✉️</span>ইমেইল করুন<span class="go">→</span></div>
</div>
<!-- মালিকের জন্য: আসল লিংক পেলে প্রতিটি .link সারি <a href="আসল-লিংক"> দিয়ে বদলান — যাচাই না করা লিংক বসাবেন না। -->
<footer>© ২০২৬ • সব লিংক এক জায়গায়</footer>
</div>
</body>
</html>`,
  },
  {
    id: 'coming-soon',
    title: 'শীঘ্রই আসছে পেজ',
    kind: 'Coming Soon',
    badge: 'টেমপ্লেট • ফ্রি',
    description: 'কাউন্টডাউন ও নোটিফাই ফর্ম — লঞ্চের আগের পেজ।',
    icon: Timer,
    color: 'from-orange-500/20 to-amber-500/20 border-orange-500/30 text-orange-300',
    html: `<!DOCTYPE html>
<html lang="bn">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="theme-color" content="#0f172a">
<title>শীঘ্রই আসছে — সহজ বাজার</title>
<meta name="description" content="কাউন্টডাউন ও নোটিফাই ফর্ম — লঞ্চের আগের পেজ।">
<meta property="og:title" content="শীঘ্রই আসছে — সহজ বাজার">
<meta property="og:description" content="কাউন্টডাউন ও নোটিফাই ফর্ম — লঞ্চের আগের পেজ।">
<meta property="og:type" content="website">
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'Hind Siliguri','Noto Sans Bengali',system-ui,sans-serif;background:#0f172a;color:#e2e8f0;min-height:100vh;display:flex;align-items:center;justify-content:center;text-align:center;padding:32px 18px}
.box{max-width:620px}
.badge{display:inline-block;background:#4f46e5;color:#fff;font-weight:800;font-size:13px;padding:6px 18px;border-radius:999px;margin-bottom:22px}
h1{font-size:44px;color:#fff;line-height:1.2}
h1 span{color:#818cf8}
p{color:#94a3b8;margin:14px auto 30px;max-width:480px}
.count{display:flex;gap:12px;justify-content:center;flex-wrap:wrap;margin-bottom:34px}
.count div{background:#1e293b;border:1px solid #334155;border-radius:16px;padding:18px 10px;min-width:88px}
.count b{font-size:32px;color:#fff;display:block;line-height:1.1}
.count span{font-size:12px;color:#94a3b8}
form{display:flex;gap:10px;max-width:460px;margin:0 auto;flex-wrap:wrap;justify-content:center}
form input{flex:1;min-width:220px;padding:13px 18px;border-radius:999px;border:1px solid #334155;background:#1e293b;color:#fff;font-size:15px;font-family:inherit}
form button{background:#4f46e5;color:#fff;border:0;padding:13px 28px;border-radius:999px;font-weight:800;cursor:pointer;font-size:15px}
#done{display:none;background:#064e3b;border:1px solid #059669;color:#a7f3d0;border-radius:12px;padding:13px;margin:18px auto 0;max-width:460px;font-weight:700}
.social{margin-top:34px;font-size:14px}
.social a,.social span{color:#818cf8;text-decoration:none;margin:0 10px}
footer{margin-top:28px;color:#64748b;font-size:13px}
@media(max-width:640px){h1{font-size:32px}}
</style>
</head>
<body>
<div class="box">
<span class="badge">🚀 নতুন কিছু আসছে</span>
<h1>সহজ বাজার<br><span>শীঘ্রই আসছে</span></h1>
<p>আমরা নতুন অনলাইন শপ তৈরি করছি — আরও পণ্য, আরও ভালো দাম, আরও দ্রুত ডেলিভারি। লঞ্চের দিন প্রথম জানতে ইমেইল দিন।</p>
<div class="count">
<div><b id="d">--</b><span>দিন</span></div>
<div><b id="h">--</b><span>ঘণ্টা</span></div>
<div><b id="m">--</b><span>মিনিট</span></div>
<div><b id="s">--</b><span>সেকেন্ড</span></div>
</div>
<form onsubmit="return notifyMe(event)">
<input type="email" id="notifyEmail" required placeholder="আপনার ইমেইল ঠিকানা" aria-label="আপনার ইমেইল ঠিকানা">
<button type="submit">জানিয়ে দিন 🔔</button>
</form>
<div id="done">✅ ধন্যবাদ! ঠিকানাটি এই ডিভাইসে সংরক্ষিত হয়েছে।</div>
<div id="notifySend" style="display:none;margin:18px auto 0;max-width:460px"></div>
<div class="social"><span>ফেসবুক</span> · <span>ইমেইল</span></div><!-- নিজের আসল ফেসবুক লিংক ও ইমেইল বসালে এখানে লিংক হবে — এখনো কোনো লিংক বসানো হয়নি। -->
<footer>© ২০২৬ সহজ বাজার • রংপুর, বাংলাদেশ</footer>
</div>
<script>
var target=null; /* মালিকের জন্য: লঞ্চের তারিখ ও সময় বসান, যেমন: new Date('2026-12-15T10:00:00+06:00').getTime() — তারিখ না বসালে কাউন্টডাউন '—' দেখাবে। */
var OWNER_EMAIL=''; /* মালিকের জন্য: নোটিফাই-মি ইমেইলগুলো পেতে নিজের ইমেইল বসান — খালি রাখলে ঠিকানা শুধু এই ডিভাইসে সংরক্ষিত হবে। */
function tick(){
if(target===null){document.getElementById('d').textContent='—';document.getElementById('h').textContent='—';document.getElementById('m').textContent='—';document.getElementById('s').textContent='—';return;}
var diff=target-Date.now();
if(diff<0){diff=0;}
document.getElementById('d').textContent=Math.floor(diff/86400000);
document.getElementById('h').textContent=Math.floor(diff/3600000)%24;
document.getElementById('m').textContent=Math.floor(diff/60000)%60;
document.getElementById('s').textContent=Math.floor(diff/1000)%60;
}
tick();setInterval(tick,1000);
function notifyMe(e){e.preventDefault();var email=document.getElementById('notifyEmail').value.trim();try{var k='coming-soon-notify-v1';var l=JSON.parse(localStorage.getItem(k)||'[]');if(!Array.isArray(l))l=[];l.push({email:email,createdAt:new Date().toISOString()});localStorage.setItem(k,JSON.stringify(l));}catch(ex){}var send=document.getElementById('notifySend');if(send){if(OWNER_EMAIL){send.innerHTML='<a href="mailto:'+OWNER_EMAIL+'?subject='+encodeURIComponent('লঞ্চের খবর জানতে চাই')+'&body='+encodeURIComponent('আমাকে লঞ্চের দিন জানাবেন: '+email)+'" style="display:block;background:#4f46e5;color:#fff;text-align:center;padding:12px;border-radius:999px;font-weight:800;text-decoration:none">ইমেইলে জানান</a>';}else{send.innerHTML='<p style="color:#94a3b8;font-size:13px;text-align:center">ঠিকানাটি এই ডিভাইসে সংরক্ষিত হয়েছে — মালিকের ইমেইল বসানো হলে এখান থেকে সরাসরি পাঠানো যাবে।</p>';}send.style.display='block';}var doneEl=document.getElementById('done');if(OWNER_EMAIL){doneEl.textContent='✅ ধন্যবাদ! নিচের বোতামে ইমেইল পাঠালে লঞ্চের দিন জানানো হবে।';}doneEl.style.display='block';e.target.reset();return false;}
</script>
</body>
</html>`,
  },
];

export function getTemplateById(id: string): StaticTemplate | undefined {
  return STATIC_TEMPLATES.find((t) => t.id === id);
}

/**
 * Structural check used by the zero-key verification script: a template
 * page is a complete HTML document (doctype, html/head/body/title,
 * closing tag). `minLength` is the substantial-content floor for
 * standalone pages; multi-file template pages pass 0 because their
 * content lives in sibling files (the checker measures those instead).
 * External-asset rules live in scripts/verify-templates-step11.ts.
 */
export function isCompleteHtml(html: string, minLength = 2000): boolean {
  const lower = html.toLowerCase();
  return (
    lower.trimStart().startsWith('<!doctype html>') &&
    lower.includes('<html') &&
    lower.includes('</html>') &&
    lower.includes('<head>') &&
    lower.includes('</head>') &&
    lower.includes('<body>') &&
    lower.includes('</body>') &&
    lower.includes('<title>') &&
    lower.includes('</title>') &&
    html.length > minLength
  );
}
