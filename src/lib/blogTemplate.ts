// Multi-page BD blog template content (content phase 3, 2026-12-02).
// Shared blog.js + blog.css, posts.json (RSS source) and the six blog
// pages. The blog entry in templates.ts references these; tests import
// BLOG_FILES / BLOG_JS to run the blog logic in node:vm with a
// localStorage stub, and to verify the RSS feed generation.
//
// Rules baked into this template (see skill bd-blog-frontend):
// - Front-end only: posts + comments live in localStorage, RSS is a
//   static file generated from posts.json at deploy time. No backend,
//   no Firebase in this phase.
// - SEED_POSTS is the single source of truth: it is embedded in blog.js
//   (so the blog works offline and from file://) AND written to
//   posts.json (so the server can build rss.xml). The two copies must
//   always match — the test asserts it.
// - No placeholder text, no lorem text, no fake content: the six seed
//   posts below are real posts (the same texts as the old single-file
//   blog starter). Owner content is always HTML-escaped on render.
// - BLOG_CONFIG numbers/URLs are EMPTY by default where the owner must
//   fill them in. Never a hardcoded or invented phone/payment number.

export interface BlogSeedPost {
  id: string;
  slug: string;
  title: string;
  cat: string;
  date: string;
  emoji: string;
  excerpt: string;
  body: string;
}

export const SEED_POSTS: BlogSeedPost[] = [
  {
    id: 'p1',
    slug: 'choto-dokan-online-shop',
    title: 'ছোট দোকান থেকে অনলাইন শপ — আমার যাত্রা',
    cat: 'business',
    date: '2026-11-25',
    emoji: '🛒',
    excerpt: 'দোকানের পাশাপাশি অনলাইনে বিক্রি শুরু করাটা ছিল আমার জীবনের সেরা সিদ্ধান্তগুলোর একটি।',
    body: 'দোকানের পাশাপাশি অনলাইনে বিক্রি শুরু করাটা ছিল আমার জীবনের সেরা সিদ্ধান্তগুলোর একটি। প্রথমে ভয় লাগছিল — কে কিনবে? ডেলিভারি কীভাবে হবে? কিন্তু ফেসবুক পেজ আর হোয়াটসঅ্যাপে অর্ডার নেওয়া শুরু করতেই বুঝলাম, গ্রাহকরা আসলে অনলাইনেই কিনতে চায়। অনলাইন থেকে এখন নিয়মিত অর্ডার আসে।',
  },
  {
    id: 'p2',
    slug: 'coding-na-jene-website',
    title: 'কোডিং না জেনেও নিজের ওয়েবসাইট বানালাম',
    cat: 'tech',
    date: '2026-11-20',
    emoji: '💻',
    excerpt: 'আগে ভাবতাম ওয়েবসাইট বানাতে হলে প্রোগ্রামার হতে হয়। এখন AI টুল দিয়ে নিজের দোকানের ওয়েবসাইট নিজেই বানাই।',
    body: 'আগে ভাবতাম ওয়েবসাইট বানাতে হলে প্রোগ্রামার হতে হয়। এখন AI টুল দিয়ে নিজের দোকানের ওয়েবসাইট নিজেই বানাই — পণ্যের ছবি, দাম, অর্ডার ফর্ম সব। প্রযুক্তি এখন আর শুধু বড়দের নয়, আমাদের মতো ছোট ব্যবসায়ীদেরও।',
  },
  {
    id: 'p3',
    slug: 'bhor-5ta-othar-obhyash',
    title: 'ভোরে ওঠার অভ্যাস: দিনের শুরুটা গুছিয়ে নিন',
    cat: 'life',
    date: '2026-11-15',
    emoji: '🌅',
    excerpt: 'ভোরে উঠলে দোকান খোলার আগেই নিজের কাজের জন্য সময় পাওয়া যায় — পড়াশোনা, পরিকল্পনা, হিসাব।',
    body: 'ভোরে উঠলে দোকান খোলার আগেই নিজের কাজের জন্য সময় পাওয়া যায় — পড়াশোনা, পরিকল্পনা, হিসাব। প্রথম দিকে কষ্ট হয়, তাই একবারে অনেক সকালে না উঠে প্রতিদিন ১৫ মিনিট করে এগিয়ে আসা ভালো। রাতে তাড়াতাড়ি ঘুমানো ছাড়া ভোরে ওঠা টেকে না। এই সকালের সময়টুকুই দিনের সবচেয়ে নিরিবিলি সময়।',
  },
  {
    id: 'p4',
    slug: 'paikari-kinte-giye',
    title: 'পাইকারি কেনার সময় দাম যাচাই করুন',
    cat: 'business',
    date: '2026-11-10',
    emoji: '💰',
    excerpt: 'পাইকারি বাজারে কেনার আগে কয়েকজন পাইকারের কাছে দাম যাচাই করুন, আর নগদে কিনলে ছাড়ের কথা জিজ্ঞেস করুন।',
    body: 'পাইকারি বাজারে কেনার আগে কয়েকজন পাইকারের কাছে দাম যাচাই করা ভালো — একই পণ্যের দাম দোকানভেদে আলাদা হয়। নগদে কিনলে অনেক সময় ছাড় পাওয়া যায়। ছোট ব্যবসায় লাভের বড় অংশটাই আসে সঠিক দামে কেনা থেকে, তাই কেনার সময় তাড়াহুড়ো না করে দাম মিলিয়ে নেওয়াই বুদ্ধিমানের কাজ।',
  },
  {
    id: 'p5',
    slug: 'facebook-page-bikri',
    title: 'ফেসবুক পেজ দিয়ে বিক্রি বাড়ানোর ৫টি উপায়',
    cat: 'tech',
    date: '2026-11-05',
    emoji: '📱',
    excerpt: 'নিয়মিত ছবি পোস্ট, গ্রাহকের রিভিউ শেয়ার, লাইভে পণ্য দেখানো, দ্রুত মেসেজের উত্তর আর সৎ দাম।',
    body: 'নিয়মিত ছবি পোস্ট, গ্রাহকের রিভিউ শেয়ার, লাইভে পণ্য দেখানো, দ্রুত মেসেজের উত্তর আর সৎ দাম — এই পাঁচটি কাজেই আমার পেজের বিক্রি বেড়েছে। বিজ্ঞাপনে টাকা খরচের আগে এগুলো চেষ্টা করে দেখুন।',
  },
  {
    id: 'p6',
    slug: 'boi-porar-obhyash',
    title: 'বই পড়ার অভ্যাস: মাসে একটি বই',
    cat: 'life',
    date: '2026-11-01',
    emoji: '📖',
    excerpt: 'ব্যবসা নিয়ে বই পড়লে হিসাব রাখা, গ্রাহক ধরে রাখা আর ধৈর্যের মতো বিষয়গুলো শেখা যায়।',
    body: 'ব্যবসা নিয়ে বই পড়লে হিসাব রাখা, গ্রাহক ধরে রাখা আর ধৈর্যের মতো বিষয়গুলো শেখা যায়। মাসে একটি বইয়ের লক্ষ্য রাখলে চাপ ছাড়াই পড়ার অভ্যাস গড়ে ওঠে। বই সবচেয়ে সস্তা শিক্ষক — অল্প খরচে অন্যের অভিজ্ঞতা থেকে শেখা যায়।',
  },
];

export const BLOG_POSTS_JSON = JSON.stringify(SEED_POSTS, null, 2) + '\n';
// R1 S06 F-02: every blog page links ./rss.xml in <head>, but no
// rss.xml was ever shipped — every blog page 404'd on it in
// checkAllPages. This generated copy ships with the template (the
// deploy step overwrites it with absolute links when a public base
// URL exists); with no base URL these relative links are what ships,
// so the link never 404s.
// R2 S06-F03: RSS 2.0 requires absolute URLs for <link>/<guid>, and
// no absolute URL exists at template time — so the shipped feed
// carries NO per-item <link> at all (optional for an item; title +
// description + pubDate remain) instead of invalid relative ones.
// R3 S06-F03: items still need a stable dedup key, so each one now
// carries <guid isPermaLink="false">slug</guid> — valid per spec (a
// guid need not be a URL when isPermaLink is false) and stable across
// title edits. The channel <link> is required, so it stays relative
// but resolves against the feed's own URL via xml:base="./" on the
// <rss> element. When a base URL exists, generateBlogRssFeed
// overwrites this file with absolute links.
const escapeBlogXml = (t: string): string =>
  t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export const BLOG_RSS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xml:base="./">
  <channel>
    <title>আমার ডায়েরি — গল্প, ব্যবসা ও জীবন</title>
    <link>./index.html</link>
    <description>আমার ডায়েরি: গল্প, ব্যবসা আর জীবনের কথা — বাংলায় ও ইংরেজিতে।</description>
${SEED_POSTS.map((p) => `    <item>
      <title>${escapeBlogXml(p.title)}</title>
      <description>${escapeBlogXml(p.excerpt)}</description>
      <pubDate>${new Date(`${p.date}T00:00:00Z`).toUTCString()}</pubDate>
      <guid isPermaLink="false">${escapeBlogXml(p.slug)}</guid>
    </item>`).join('\n')}
  </channel>
</rss>
`;


export const BLOG_JS = `/* আমার ডায়েরি — শেয়ার্ড ব্লগ স্ক্রিপ্ট (blog.js)
   ব্লগ সেটআপ: নিচের BLOG_CONFIG-এ আপনার ব্লগের নাম ও বিবরণ বসান।
   - baseUrl: আপনার সাইটের ঠিকানা (যেমন https://example.com) — RSS
     ফিডের লিংকের জন্য দরকার; খালি রাখলে RSS-এ আপেক্ষিক লিংক যাবে।
   লেখা ও মন্তব্য এই ডিভাইসের ব্রাউজারে সংরক্ষিত থাকে (localStorage) —
   কোনো অ্যাকাউন্ট বা সার্ভার লাগে না। */
var BLOG_CONFIG = {
  slug: 'mehedir-diary',
  blogName: 'আমার ডায়েরি',
  description: 'গল্প, ব্যবসা আর জীবনের কথা।',
  baseUrl: '',
  defaultLang: 'bn'
};

var SEED_POSTS = ${JSON.stringify(SEED_POSTS)};

var Blog = (function () {
  var memStore = {};
  function ls() {
    try {
      if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
    } catch (e) {}
    return null;
  }
  function postsKey() { return 'blog-posts-' + BLOG_CONFIG.slug + '-v1'; }
  function commentsKey() { return 'blog-comments-' + BLOG_CONFIG.slug + '-v1'; }
  function langKey() { return 'blog-lang-' + BLOG_CONFIG.slug + '-v1'; }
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
  function slugify(title) {
    var s = String(title || '').trim().toLowerCase()
      .replace(/[\\s_]+/g, '-')
      .replace(/[^\\u0980-\\u09FFa-z0-9-]/g, '')
      .replace(/-+/g, '-').replace(/^-|-$/g, '');
    return s || 'post';
  }
  function uniqueSlug(base, posts) {
    var taken = {};
    posts.forEach(function (p) { taken[p.slug] = true; });
    var slug = base, n = 2;
    while (taken[slug]) { slug = base + '-' + n; n++; }
    return slug;
  }
  function seedPosts() { return JSON.parse(JSON.stringify(SEED_POSTS)); }
  function sortByDateDesc(posts) {
    return posts.slice().sort(function (a, b) { return String(b.date || '').localeCompare(String(a.date || '')); });
  }
  function getPosts() {
    var stored = readStore(postsKey());
    if (Array.isArray(stored)) return stored;
    return seedPosts();
  }
  function savePosts(posts) { writeStore(postsKey(), posts); return posts; }
  function resetPosts() { writeStore(postsKey(), null); return seedPosts(); }
  function getPost(slug) {
    var found = getPosts().filter(function (p) { return p.slug === slug; });
    return found.length ? found[0] : null;
  }
  function listPosts(cat) {
    var posts = sortByDateDesc(getPosts());
    if (!cat || cat === 'all') return posts;
    return posts.filter(function (p) { return p.cat === cat; });
  }
  function validatePost(p) {
    var errors = [];
    if (!p.title || !String(p.title).trim()) errors.push('শিরোনাম দিন');
    if (!p.body || !String(p.body).trim()) errors.push('লেখার মূল অংশ দিন');
    if (!p.cat || !String(p.cat).trim()) errors.push('ক্যাটাগরি বাছুন');
    if (p.date && !/^\\d{4}-\\d{2}-\\d{2}$/.test(String(p.date))) errors.push('তারিখ সঠিক নয়');
    else if (p.date) {
      var ds = String(p.date);
      var dd = new Date(ds + 'T00:00:00Z');
      if (isNaN(dd.getTime()) || dd.toISOString().slice(0, 10) !== ds) errors.push('তারিখ সঠিক নয় — এমন কোনো দিন নেই');
    }
    return errors;
  }
  function addPost(p) {
    var errors = validatePost(p || {});
    if (errors.length) return { ok: false, errors: errors };
    var posts = getPosts();
    var post = {
      id: 'p' + String(Date.now()),
      slug: uniqueSlug(slugify(p.title), posts),
      title: String(p.title).trim(),
      cat: String(p.cat).trim(),
      date: p.date ? String(p.date) : todayIso(),
      emoji: p.emoji ? String(p.emoji).trim() : '✍️',
      excerpt: p.excerpt ? String(p.excerpt).trim() : String(p.body).trim().slice(0, 120),
      body: String(p.body).trim()
    };
    posts.unshift(post);
    savePosts(posts);
    return { ok: true, post: post };
  }
  function updatePost(slug, patch) {
    var posts = getPosts();
    var idx = -1;
    for (var i = 0; i < posts.length; i++) { if (posts[i].slug === slug) { idx = i; break; } }
    if (idx === -1) return { ok: false, errors: ['লেখাটি পাওয়া যায়নি'] };
    var merged = {
      id: posts[idx].id,
      slug: posts[idx].slug,
      title: patch.title !== undefined ? patch.title : posts[idx].title,
      cat: patch.cat !== undefined ? patch.cat : posts[idx].cat,
      date: patch.date !== undefined ? patch.date : posts[idx].date,
      emoji: patch.emoji !== undefined ? patch.emoji : posts[idx].emoji,
      excerpt: patch.excerpt !== undefined ? patch.excerpt : posts[idx].excerpt,
      body: patch.body !== undefined ? patch.body : posts[idx].body
    };
    var errors = validatePost(merged);
    if (errors.length) return { ok: false, errors: errors };
    merged.title = String(merged.title).trim();
    merged.cat = String(merged.cat).trim();
    merged.body = String(merged.body).trim();
    merged.excerpt = merged.excerpt ? String(merged.excerpt).trim() : merged.body.slice(0, 120);
    posts[idx] = merged;
    savePosts(posts);
    return { ok: true, post: merged };
  }
  function deletePost(slug) {
    var posts = getPosts().filter(function (p) { return p.slug !== slug; });
    savePosts(posts);
    var all = readStore(commentsKey());
    if (all && typeof all === 'object' && all[slug] !== undefined) {
      delete all[slug];
      writeStore(commentsKey(), all);
    }
    return posts;
  }
  function searchPosts(q, cat) {
    var query = String(q || '').trim().toLowerCase();
    if (!query) return [];
    var posts = sortByDateDesc(getPosts());
    return posts.filter(function (p) {
      if (cat && cat !== 'all' && p.cat !== cat) return false;
      var hay = (p.title + ' ' + p.excerpt + ' ' + p.body + ' ' + p.cat).toLowerCase();
      return hay.indexOf(query) !== -1;
    });
  }
  function queryParam(name) {
    if (typeof location === 'undefined' || !location.search) return '';
    var m = location.search.match(new RegExp('[?&]' + name + '=([^&]*)'));
    if (!m) return '';
    try { return decodeURIComponent(m[1].replace(/\\+/g, ' ')); } catch (e) { return m[1]; }
  }
  // ---- Comments (on-device only) ----
  function getComments(slug) {
    var all = readStore(commentsKey());
    if (!all || typeof all !== 'object') return [];
    var list = all[slug];
    return Array.isArray(list) ? list : [];
  }
  function addComment(slug, name, text) {
    var errors = [];
    if (!getPost(slug)) errors.push('লেখাটি পাওয়া যায়নি');
    if (!name || !String(name).trim()) errors.push('আপনার নাম দিন');
    if (name && String(name).trim().length > 50) errors.push('নাম ৫০ অক্ষরের মধ্যে রাখুন');
    if (!text || !String(text).trim()) errors.push('মন্তব্য লিখুন');
    if (text && String(text).length > 500) errors.push('মন্তব্য ৫০০ অক্ষরের মধ্যে রাখুন');
    if (errors.length) return { ok: false, errors: errors };
    var all = readStore(commentsKey());
    if (!all || typeof all !== 'object') all = {};
    var list = Array.isArray(all[slug]) ? all[slug] : [];
    var comment = { name: String(name).trim(), text: String(text).trim(), at: new Date().toISOString() };
    list.push(comment);
    all[slug] = list;
    writeStore(commentsKey(), all);
    return { ok: true, comment: comment };
  }
  function deleteComment(slug, index) {
    var all = readStore(commentsKey());
    if (!all || typeof all !== 'object') return [];
    var list = Array.isArray(all[slug]) ? all[slug] : [];
    if (index >= 0 && index < list.length) list.splice(index, 1);
    all[slug] = list;
    writeStore(commentsKey(), all);
    return list;
  }
  // ---- Language (BN/EN toggle, persisted) ----
  var STRINGS = {
    bn: {
      home: 'হোম', allPosts: 'সব লেখা', search: 'খুঁজুন', editor: 'সম্পাদনা',
      searchPlaceholder: 'লেখা খুঁজুন…', searchButton: 'খুঁজুন',
      searchPrompt: 'খোঁজার শব্দ লিখুন — শিরোনাম, লেখা বা ক্যাটাগরি দিয়ে খোঁজা যায়।',
      searchResultsFor: 'খোঁজের ফলাফল', noResults: 'এই খোঁজে কোনো লেখা পাওয়া যায়নি। অন্য শব্দ দিয়ে চেষ্টা করুন।', noPosts: 'এখনো কোনো লেখা নেই।',
      readMore: 'পুরো লেখা পড়ুন →', categories: 'ক্যাটাগরি', allCats: 'সব লেখা',
      business: 'ব্যবসা', life: 'জীবন', tech: 'প্রযুক্তি',
      latestPosts: 'সাম্প্রতিক লেখা', aboutTeaser: 'লেখক সম্পর্কে',
      addPost: 'নতুন লেখা যোগ করুন', editPost: 'লেখা সম্পাদনা করুন',
      postTitle: 'শিরোনাম', postCategory: 'ক্যাটাগরি', postEmoji: 'ইমোজি (ঐচ্ছিক)', postExcerpt: 'সংক্ষিপ্ত বিবরণ', postBody: 'লেখার মূল অংশ',
      save: 'সংরক্ষণ করুন', cancel: 'বাতিল', delete: 'মুছুন', confirmDelete: 'এই লেখাটি মুছে ফেলতে চান?',
      resetPosts: 'শুরুর লেখাগুলো ফিরিয়ে আনুন', resetConfirm: 'আপনার সব পরিবর্তন মুছে শুরুর লেখাগুলো ফিরিয়ে আনা হবে — ঠিক আছে?',
      comments: 'মন্তব্য', commentName: 'আপনার নাম', commentText: 'মন্তব্য লিখুন', commentSubmit: 'মন্তব্য পাঠান',
      commentNote: 'মন্তব্য শুধু এই ডিভাইসে সংরক্ষিত থাকে — অন্য কেউ দেখতে পাবে না।',
      noCommentsYet: 'এখনো কোনো মন্তব্য নেই — প্রথম মন্তব্যটি আপনিই করুন।',
      backToBlog: '← সব লেখায় ফিরুন', postNotFound: 'এই লেখাটি পাওয়া যায়নি।',
      savedOk: 'সংরক্ষিত হয়েছে।', deletedOk: 'মুছে ফেলা হয়েছে।',
      rssNote: 'নতুন লেখা RSS ফিডে দেখাতে বিল্ডারে posts.json সহ লেখাগুলো আবার প্রকাশ করুন।',
      rssFeed: 'RSS ফিড', langToggle: 'English', aboutTitle: 'লেখক সম্পর্কে'
    },
    en: {
      home: 'Home', allPosts: 'All posts', search: 'Search', editor: 'Editor',
      searchPlaceholder: 'Search posts…', searchButton: 'Search',
      searchPrompt: 'Type a word to search — by title, text or category.',
      searchResultsFor: 'Results for', noResults: 'No posts found for this search. Try another word.', noPosts: 'No posts yet.',
      readMore: 'Read the full post →', categories: 'Categories', allCats: 'All posts',
      business: 'Business', life: 'Life', tech: 'Technology',
      latestPosts: 'Latest posts', aboutTeaser: 'About the author',
      addPost: 'Add a new post', editPost: 'Edit post',
      postTitle: 'Title', postCategory: 'Category', postEmoji: 'Emoji (optional)', postExcerpt: 'Short summary', postBody: 'Post body',
      save: 'Save', cancel: 'Cancel', delete: 'Delete', confirmDelete: 'Delete this post?',
      resetPosts: 'Restore the starter posts', resetConfirm: 'All your changes will be removed and the starter posts restored — continue?',
      comments: 'Comments', commentName: 'Your name', commentText: 'Write a comment', commentSubmit: 'Send comment',
      commentNote: 'Comments are stored on this device only — nobody else can see them.',
      noCommentsYet: 'No comments yet — be the first to comment.',
      backToBlog: '← Back to all posts', postNotFound: 'This post was not found.',
      savedOk: 'Saved.', deletedOk: 'Deleted.',
      rssNote: 'To show new posts in the RSS feed, publish the posts again from the builder (with posts.json).',
      rssFeed: 'RSS feed', langToggle: 'বাংলা', aboutTitle: 'About the author'
    }
  };
  function getLang() {
    var l = readStore(langKey());
    return (l === 'en' || l === 'bn') ? l : BLOG_CONFIG.defaultLang;
  }
  function setLang(l) {
    if (l !== 'en' && l !== 'bn') l = BLOG_CONFIG.defaultLang;
    writeStore(langKey(), l);
    applyLang();
    return l;
  }
  function t(key) {
    var lang = getLang();
    var dict = STRINGS[lang] || STRINGS.bn;
    return dict[key] !== undefined ? dict[key] : (STRINGS.bn[key] !== undefined ? STRINGS.bn[key] : key);
  }
  function catLabel(cat) {
    if (cat === 'business') return t('business');
    if (cat === 'life') return t('life');
    if (cat === 'tech') return t('tech');
    return String(cat || '');
  }
  function applyLang() {
    if (typeof document === 'undefined' || !document.documentElement) return;
    var lang = getLang();
    try { document.documentElement.lang = lang; } catch (e) {}
    var nodes = document.querySelectorAll ? document.querySelectorAll('[data-i18n]') : [];
    for (var i = 0; i < nodes.length; i++) {
      var k = nodes[i].getAttribute ? nodes[i].getAttribute('data-i18n') : null;
      if (k) nodes[i].textContent = t(k);
    }
    var ph = document.querySelectorAll ? document.querySelectorAll('[data-i18n-ph]') : [];
    for (var j = 0; j < ph.length; j++) {
      var pk = ph[j].getAttribute ? ph[j].getAttribute('data-i18n-ph') : null;
      if (pk) ph[j].setAttribute('placeholder', t(pk));
    }
  }
  // ---- Rendering (DOM-guarded; every render escapes owner content) ----
  function el(id) {
    if (typeof document === 'undefined') return null;
    return document.getElementById(id);
  }
  function postCardHtml(p) {
    return '<div class="post"><div class="cover">' + esc(p.emoji || '✍️') + '</div><div class="body"><div class="meta">' + esc(catLabel(p.cat)) + ' • ' + esc(p.date) + '</div><h3>' + esc(p.title) + '</h3><p>' + esc(p.excerpt) + '</p><a class="read" href="./post.html?slug=' + encodeURIComponent(p.slug) + '">' + esc(t('readMore')) + '</a></div></div>';
  }
  function renderPostList(listId, opts) {
    var g = el(listId);
    if (!g) return;
    var cat = (opts && opts.cat) || 'all';
    var q = (opts && opts.q !== undefined) ? opts.q : '';
    var posts = q ? searchPosts(q, cat) : listPosts(cat);
    if (!posts.length) {
      g.innerHTML = '<p class="note">' + esc(q ? t('noResults') : t('noPosts')) + '</p>';
      return;
    }
    var html = '';
    posts.forEach(function (p) { html += postCardHtml(p); });
    g.innerHTML = html;
  }
  function renderFeatured(listId) {
    var g = el(listId);
    if (!g) return;
    var posts = listPosts('all').slice(0, 3);
    var html = '';
    posts.forEach(function (p) { html += postCardHtml(p); });
    g.innerHTML = html;
  }
  function setMeta(attr, value, content) {
    if (typeof document === 'undefined' || !document.querySelector) return;
    var m = document.querySelector('meta[' + attr + '="' + value + '"]');
    if (m && m.setAttribute) m.setAttribute('content', content);
  }
  function renderPostDetail(slug) {
    var titleEl = el('postTitle');
    var metaEl = el('postMeta');
    var bodyEl = el('postBody');
    var box = el('commentsBox');
    if (!titleEl) return;
    var post = slug ? getPost(slug) : null;
    if (!post) {
      titleEl.textContent = t('postNotFound');
      if (metaEl) metaEl.textContent = '';
      if (bodyEl) bodyEl.innerHTML = '';
      if (box) box.style.display = 'none';
      return;
    }
    titleEl.textContent = post.title;
    if (typeof document !== 'undefined' && document.title !== undefined) document.title = post.title + ' — ' + BLOG_CONFIG.blogName;
    setMeta('name', 'description', post.excerpt || post.body.slice(0, 160));
    setMeta('property', 'og:title', post.title + ' — ' + BLOG_CONFIG.blogName);
    setMeta('property', 'og:description', post.excerpt || post.body.slice(0, 160));
    if (metaEl) metaEl.textContent = catLabel(post.cat) + ' • ' + post.date;
    // R5 L4: split the body on blank lines into real <p> blocks —
    // one <p> around the whole body collapsed a multi-paragraph
    // post into a single wall of text (HTML ignores the newlines).
    // A lone newline inside a paragraph becomes a <br>.
    if (bodyEl) bodyEl.innerHTML = String(post.body == null ? '' : post.body).replace(/\\r\\n/g, '\\n').split(/\\n\\s*\\n/).map(function (para) { return '<p>' + esc(para.trim()).replace(/\\n/g, '<br>') + '</p>'; }).filter(function (h) { return h !== '<p></p>'; }).join('');
    if (box) box.style.display = '';
    renderComments(slug);
  }
  function renderSearchResults(q) {
    var box = el('searchResults');
    if (!box) return;
    var query = String(q || '').trim();
    if (!query) { box.innerHTML = '<p class="note">' + esc(t('searchPrompt')) + '</p>'; return; }
    var head = el('searchHead');
    if (head) head.textContent = t('searchResultsFor') + ': "' + query + '"';
    var posts = searchPosts(query);
    if (!posts.length) { box.innerHTML = '<p class="note">' + esc(t('noResults')) + '</p>'; return; }
    var html = '';
    posts.forEach(function (p) { html += postCardHtml(p); });
    box.innerHTML = '<div class="posts">' + html + '</div>';
  }
  function renderComments(slug) {
    var list = el('commentsList');
    if (!list) return;
    var comments = getComments(slug);
    if (!comments.length) { list.innerHTML = '<p class="note">' + esc(t('noCommentsYet')) + '</p>'; return; }
    var html = '';
    comments.forEach(function (c, i) {
      html += '<div class="comment"><b>' + esc(c.name) + '</b><p>' + esc(c.text) + '</p><button onclick="Blog.deleteComment(&#39;' + slug + '&#39;, ' + i + ');Blog.renderComments(&#39;' + slug + '&#39;);">✕</button></div>';
    });
    list.innerHTML = html;
  }
  function renderEditorList() {
    var box = el('editorList');
    if (!box) return;
    var posts = listPosts('all');
    // R4 L7: no posts at all is NOT a failed search — show the
    // empty-list state (noPosts), not the no-results string.
    if (!posts.length) { box.innerHTML = '<p class="note">' + esc(t('noPosts')) + '</p>'; return; }
    var html = '';
    posts.forEach(function (p) {
      html += '<div class="row"><span>' + esc(p.emoji || '✍️') + ' ' + esc(p.title) + ' <small>(' + esc(catLabel(p.cat)) + ' • ' + esc(p.date) + ')</small></span><span><button onclick="editPost(&#39;' + p.slug + '&#39;)">' + esc(t('editPost')) + '</button> <button onclick="deletePost(&#39;' + p.slug + '&#39;)">' + esc(t('delete')) + '</button></span></div>';
    });
    box.innerHTML = html;
  }
  function initPage() {
    applyLang();
  }
  return {
    config: BLOG_CONFIG,
    seedPosts: SEED_POSTS,
    getPosts: getPosts,
    getPost: getPost,
    listPosts: listPosts,
    addPost: addPost,
    updatePost: updatePost,
    deletePost: deletePost,
    resetPosts: resetPosts,
    validatePost: validatePost,
    slugify: slugify,
    searchPosts: searchPosts,
    queryParam: queryParam,
    getComments: getComments,
    addComment: addComment,
    deleteComment: deleteComment,
    getLang: getLang,
    setLang: setLang,
    t: t,
    catLabel: catLabel,
    applyLang: applyLang,
    renderPostList: renderPostList,
    renderFeatured: renderFeatured,
    renderPostDetail: renderPostDetail,
    renderSearchResults: renderSearchResults,
    renderComments: renderComments,
    renderEditorList: renderEditorList,
    initPage: initPage
  };
})();

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { Blog.initPage(); });
  } else {
    Blog.initPage();
  }
}
`;

export const BLOG_CSS = `*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'Hind Siliguri','Noto Sans Bengali',system-ui,sans-serif;background:#faf5ff;color:#1e1b4b;line-height:1.75}
a{text-decoration:none;color:inherit}
header{background:#fff;border-bottom:1px solid #e9d5ff;position:sticky;top:0;z-index:10}
.nav{max-width:960px;margin:0 auto;padding:12px 20px;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}
.logo{font-size:20px;font-weight:800;color:#6d28d9}
.nav-links{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.nav-links a{color:#6d28d9;padding:8px 12px;border-radius:999px;font-size:14px;font-weight:700}
.nav-links a.on{background:#7c3aed;color:#fff}
.lang-btn{border:1px solid #d8b4fe;background:#fff;color:#6d28d9;padding:8px 14px;border-radius:999px;font-weight:700;font-size:13px;cursor:pointer;font-family:inherit}
.hero{text-align:center;padding:48px 20px 36px}
.hero h1{font-size:32px;color:#4c1d95}
.hero p{color:#6b7280;max-width:520px;margin:10px auto 0}
.wrap{max-width:960px;margin:0 auto;padding:20px}
.wrap h1{font-size:26px;color:#4c1d95;margin-bottom:6px}
.sub{color:#6b7280;margin-bottom:20px}
.search-row{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:20px}
.search-row input{flex:1;min-width:180px;padding:11px 16px;border:1px solid #d8b4fe;border-radius:12px;font-size:15px;font-family:inherit;background:#fff}
.search-row button{background:#7c3aed;color:#fff;border:0;padding:11px 22px;border-radius:12px;font-weight:700;cursor:pointer;font-family:inherit}
.filters{display:flex;gap:8px;flex-wrap:wrap;justify-content:center;margin-bottom:26px}
.filters button{border:1px solid #d8b4fe;background:#fff;color:#6d28d9;padding:8px 16px;border-radius:999px;cursor:pointer;font-weight:700;font-size:13px;font-family:inherit}
.filters button.on{background:#7c3aed;color:#fff}
.posts{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:18px}
.post{background:#fff;border:1px solid #e9d5ff;border-radius:16px;overflow:hidden}
.post .cover{height:130px;display:flex;align-items:center;justify-content:center;font-size:48px;background:linear-gradient(135deg,#ddd6fe,#f5d0fe)}
.post .body{padding:20px}
.post .meta{font-size:12px;color:#9333ea;font-weight:700}
.post h3{font-size:17px;margin:6px 0}
.post p{color:#6b7280;font-size:14px}
.post .read{color:#7c3aed;font-weight:700;font-size:13px;margin-top:10px;display:block}
.article{background:#fff;border:1px solid #e9d5ff;border-radius:16px;padding:30px;margin-bottom:20px}
.article h1{color:#4c1d95;margin-bottom:10px}
.article .meta{font-size:13px;color:#9333ea;font-weight:700;margin-bottom:16px}
.article p{color:#475569;font-size:15px;margin-bottom:12px}
.about{background:#4c1d95;color:#fff;border-radius:20px;padding:30px;text-align:center;margin-top:34px}
.about h2{color:#fff}
.box{background:#fff;border:1px solid #e9d5ff;border-radius:16px;padding:20px;margin-top:8px}
.box h2{font-size:19px;color:#4c1d95;margin-bottom:10px}
.row{display:flex;justify-content:space-between;gap:12px;padding:10px 0;border-bottom:1px dashed #e9d5ff;align-items:center;flex-wrap:wrap}
.row:last-child{border-bottom:0}
.row button{border:1px solid #d8b4fe;background:#fff;color:#6d28d9;padding:6px 14px;border-radius:999px;font-weight:700;cursor:pointer;font-size:13px;font-family:inherit}
.comment{border:1px solid #e9d5ff;border-radius:12px;padding:12px 16px;margin-bottom:10px;position:relative}
.comment b{color:#4c1d95}
.comment p{color:#475569;font-size:14px;margin-top:4px}
.comment button{position:absolute;top:8px;right:10px;border:0;background:none;color:#b91c1c;cursor:pointer;font-size:15px}
label{display:block;font-weight:700;margin:14px 0 4px;font-size:14px;color:#4c1d95}
input[type=text],select,textarea{width:100%;padding:11px 14px;border:1px solid #d8b4fe;border-radius:12px;font-size:15px;font-family:inherit;background:#fff}
.btn{display:block;background:#7c3aed;color:#fff;border:0;padding:12px 26px;border-radius:999px;font-weight:800;cursor:pointer;width:100%;font-size:16px;font-family:inherit;margin-top:12px;text-align:center}
.btn.secondary{background:#fff;color:#6d28d9;border:2px solid #7c3aed}
.note{text-align:center;color:#64748b;font-size:13px;margin-top:22px}
.setup{background:#fef9c3;border:1px solid #facc15;border-radius:12px;padding:12px 16px;font-size:14px;color:#713f12;margin:16px 0}
.err{color:#b91c1c;font-size:13px;margin-top:4px}
footer{text-align:center;color:#a78bfa;padding:26px;font-size:13px}
footer a{color:#7c3aed;font-weight:700}
@media (max-width:640px){.hero h1{font-size:26px}.posts{grid-template-columns:repeat(auto-fit,minmax(160px,1fr))}.nav{padding:10px 14px}.article{padding:20px}}
`;

const BLOG_HEAD = (title: string, desc: string, noindex = false): string => `<!DOCTYPE html>
<html lang="bn">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="theme-color" content="#6d28d9">
<title>${title}</title>
<meta name="description" content="${desc}">
${noindex ? '<meta name="robots" content="noindex">' : ''}
<meta property="og:title" content="${title}">
<meta property="og:description" content="${desc}">
<meta property="og:type" content="website">
<link rel="alternate" type="application/rss+xml" title="আমার ডায়েরি — RSS" href="./rss.xml">
<link rel="stylesheet" href="./blog.css">
</head>
`;

const BLOG_HEADER = (on: string): string => `<body>
<header><div class="nav"><div class="logo">✍️ আমার ডায়েরি</div><nav class="nav-links"><a href="./index.html"${on === 'home' ? ' class="on"' : ''} data-i18n="home">হোম</a><a href="./blog.html"${on === 'blog' ? ' class="on"' : ''} data-i18n="allPosts">সব লেখা</a><a href="./search.html"${on === 'search' ? ' class="on"' : ''} data-i18n="search">খুঁজুন</a><a href="./editor.html"${on === 'editor' ? ' class="on"' : ''} data-i18n="editor">সম্পাদনা</a><button class="lang-btn" id="langToggle" onclick="Blog.setLang(Blog.getLang()==='bn'?'en':'bn')" data-i18n="langToggle">🌐 English</button></nav></div></header>
`;

const BLOG_FOOTER = `<footer><div>© ২০২৬ আমার ডায়েরি</div><div style="margin-top:6px"><a href="./rss.xml">RSS ফিড</a> • <a href="./about.html" data-i18n="aboutTitle">লেখক সম্পর্কে</a></div></footer>
<script src="./blog.js"></script>
</body>
</html>`;

export const BLOG_INDEX_HTML = BLOG_HEAD('আমার ডায়েরি — গল্প, ব্যবসা ও জীবন', 'আমার ডায়েরি: গল্প, ব্যবসা আর জীবনের কথা — বাংলায় ও ইংরেজিতে।') + BLOG_HEADER('home') + `<div class="hero"><h1>গল্প, ব্যবসা আর জীবনের কথা</h1><p>দৈনন্দিন অভিজ্ঞতা — সফলতা, ব্যর্থতা আর শেখার গল্প।</p></div>
<div class="wrap">
<div class="search-row"><input type="text" id="homeSearch" data-i18n-ph="searchPlaceholder" aria-label="লেখা খুঁজুন"><button onclick="goSearch()" data-i18n="searchButton">খুঁজুন</button></div>
<h2 style="font-size:20px;margin-bottom:14px" data-i18n="latestPosts">সাম্প্রতিক লেখা</h2>
<div class="posts" id="featuredGrid"></div>
<div class="about"><h2 data-i18n="aboutTeaser">লেখক সম্পর্কে</h2><p>ব্যবসা, প্রযুক্তি আর জীবন নিয়ে লিখতে ভালোবাসি। নিজের নাম ও পরিচয় এখানে বসান।</p><p style="margin-top:10px"><a href="./about.html" style="color:#fff;text-decoration:underline">আরও জানুন →</a></p></div>
</div>
<script>
function goSearch() {
  var q = document.getElementById('homeSearch').value;
  window.location.href = './search.html?q=' + encodeURIComponent(q);
}
document.getElementById('homeSearch').addEventListener('keydown', function (e) { if (e.key === 'Enter') goSearch(); });
document.addEventListener('DOMContentLoaded', function () { Blog.renderFeatured('featuredGrid'); });
</script>
` + BLOG_FOOTER;

export const BLOG_LIST_HTML = BLOG_HEAD('সব লেখা — আমার ডায়েরি', 'আমার ডায়েরির সব লেখা: ব্যবসা, জীবন ও প্রযুক্তি — ক্যাটাগরি দিয়ে সাজান বা খুঁজুন।') + BLOG_HEADER('blog') + `<div class="wrap">
<h1 data-i18n="allPosts">সব লেখা</h1>
<p class="sub">ক্যাটাগরি বাছুন বা খুঁজুন — নতুন লেখা সম্পাদনা পাতা থেকে যোগ করা যায়।</p>
<div class="search-row"><input type="text" id="listSearch" data-i18n-ph="searchPlaceholder" aria-label="লেখা খুঁজুন"><button onclick="applyListFilters()" data-i18n="searchButton">খুঁজুন</button></div>
<div class="filters">
<button class="on" onclick="setListCat('all',this)" data-i18n="allCats">সব লেখা</button>
<button onclick="setListCat('business',this)" data-i18n="business">ব্যবসা</button>
<button onclick="setListCat('life',this)" data-i18n="life">জীবন</button>
<button onclick="setListCat('tech',this)" data-i18n="tech">প্রযুক্তি</button>
</div>
<div class="posts" id="postsGrid"></div>
</div>
<script>
var currentListCat = 'all';
function setListCat(c, btn) {
  currentListCat = c;
  var buttons = document.querySelectorAll('.filters button');
  for (var i = 0; i < buttons.length; i++) buttons[i].classList.remove('on');
  btn.classList.add('on');
  applyListFilters();
}
function applyListFilters() {
  var q = document.getElementById('listSearch').value;
  Blog.renderPostList('postsGrid', { q: q, cat: currentListCat });
}
document.addEventListener('DOMContentLoaded', function () { Blog.renderPostList('postsGrid', { q: '', cat: 'all' }); });
</script>
` + BLOG_FOOTER;

export const BLOG_POST_HTML = BLOG_HEAD('লেখা — আমার ডায়েরি', 'আমার ডায়েরির একটি লেখা পড়ুন ও মন্তব্য করুন।') + BLOG_HEADER('blog') + `<div class="wrap">
<div class="article"><h1 id="postTitle">লেখা লোড হচ্ছে…</h1><div class="meta" id="postMeta"></div><div id="postBody"></div></div>
<div class="box" id="commentsBox"><h2 data-i18n="comments">মন্তব্য</h2><div id="commentsList"></div>
<form id="commentForm" onsubmit="return submitComment(event)">
<label for="commentName" data-i18n="commentName">আপনার নাম</label>
<input type="text" id="commentName">
<label for="commentText" data-i18n="commentText">মন্তব্য লিখুন</label>
<textarea id="commentText" rows="3"></textarea>
<p class="err" id="commentError"></p>
<button class="btn" type="submit" data-i18n="commentSubmit">মন্তব্য পাঠান</button>
</form>
<p class="note" data-i18n="commentNote">মন্তব্য শুধু এই ডিভাইসে সংরক্ষিত থাকে — অন্য কেউ দেখতে পাবে না।</p>
</div>
<p style="text-align:center;margin-top:16px"><a href="./blog.html" data-i18n="backToBlog">← সব লেখায় ফিরুন</a></p>
</div>
<script>
var currentSlug = '';
document.addEventListener('DOMContentLoaded', function () { 
  currentSlug = Blog.queryParam('slug');
  Blog.renderPostDetail(currentSlug);
 });
function submitComment(ev) {
  ev.preventDefault();
  var name = document.getElementById('commentName').value;
  var text = document.getElementById('commentText').value;
  var res = Blog.addComment(currentSlug, name, text);
  var errBox = document.getElementById('commentError');
  if (!res.ok) { errBox.textContent = res.errors.join(' • '); return false; }
  errBox.textContent = '';
  document.getElementById('commentForm').reset();
  Blog.renderComments(currentSlug);
  return false;
}
</script>
` + BLOG_FOOTER;

export const BLOG_SEARCH_HTML = BLOG_HEAD('খুঁজুন — আমার ডায়েরি', 'আমার ডায়েরিতে লেখা খুঁজুন — শিরোনাম, লেখা বা ক্যাটাগরি দিয়ে।', true) + BLOG_HEADER('search') + `<div class="wrap">
<h1 data-i18n="search">খুঁজুন</h1>
<p class="sub">শিরোনাম, লেখা বা ক্যাটাগরি দিয়ে খুঁজুন।</p>
<div class="search-row"><input type="text" id="searchInput" data-i18n-ph="searchPlaceholder" aria-label="লেখা খুঁজুন"><button onclick="goSearchPage()" data-i18n="searchButton">খুঁজুন</button></div>
<h2 id="searchHead" style="font-size:18px;margin-bottom:14px"></h2>
<div id="searchResults"></div>
</div>
<script>
function goSearchPage() {
  var q = document.getElementById('searchInput').value;
  window.location.href = './search.html?q=' + encodeURIComponent(q);
}
document.getElementById('searchInput').addEventListener('keydown', function (e) { if (e.key === 'Enter') goSearchPage(); });
document.addEventListener('DOMContentLoaded', function () { 
  var q = Blog.queryParam('q');
  var input = document.getElementById('searchInput');
  if (input) input.value = q || '';
  Blog.renderSearchResults(q);
 });
</script>
` + BLOG_FOOTER;

export const BLOG_EDITOR_HTML = BLOG_HEAD('লেখা সম্পাদনা — আমার ডায়েরি', 'আমার ডায়েরিতে নতুন লেখা যোগ করুন, পুরনো লেখা বদলান বা মুছুন — সব এই ডিভাইসেই সংরক্ষিত হয়।', true) + BLOG_HEADER('editor') + `<div class="wrap">
<h1 data-i18n="editPost">লেখা সম্পাদনা করুন</h1>
<p class="sub">নতুন লেখা যোগ করুন বা পুরনো লেখা বদলান — সব এই ডিভাইসেই সংরক্ষিত হয়।</p>
<div class="setup" data-i18n="rssNote">নতুন লেখা RSS ফিডে দেখাতে বিল্ডারে posts.json সহ লেখাগুলো আবার প্রকাশ করুন।</div>
<div class="box"><h2 id="editorFormTitle" data-i18n="addPost">নতুন লেখা যোগ করুন</h2>
<form id="postForm" onsubmit="return savePostForm(event)">
<input type="hidden" id="editSlug" value="">
<label for="postTitleInput" data-i18n="postTitle">শিরোনাম</label>
<input type="text" id="postTitleInput">
<label for="postCat" data-i18n="postCategory">ক্যাটাগরি</label>
<select id="postCat">
<option value="business" data-i18n="business">ব্যবসা</option>
<option value="life" data-i18n="life">জীবন</option>
<option value="tech" data-i18n="tech">প্রযুক্তি</option>
</select>
<label for="postEmoji" data-i18n="postEmoji">ইমোজি (ঐচ্ছিক)</label>
<input type="text" id="postEmoji">
<label for="postExcerpt" data-i18n="postExcerpt">সংক্ষিপ্ত বিবরণ</label>
<input type="text" id="postExcerpt">
<label for="postBody" data-i18n="postBody">লেখার মূল অংশ</label>
<textarea id="postBody" rows="8"></textarea>
<p class="err" id="postFormError"></p>
<button class="btn" type="submit" data-i18n="save">সংরক্ষণ করুন</button>
<button class="btn secondary" type="button" onclick="cancelEdit()" data-i18n="cancel">বাতিল</button>
</form>
</div>
<div class="box"><h2 data-i18n="allPosts">সব লেখা</h2><div id="editorList"></div></div>
<p style="text-align:center;margin-top:16px"><button class="lang-btn" onclick="resetAll()" data-i18n="resetPosts">শুরুর লেখাগুলো ফিরিয়ে আনুন</button></p>
<p class="note" id="editorNote"></p>
</div>
<script>
document.addEventListener('DOMContentLoaded', function () { Blog.renderEditorList(); });
function editPost(slug) {
  var p = Blog.getPost(slug);
  if (!p) return;
  document.getElementById('editSlug').value = p.slug;
  document.getElementById('postTitleInput').value = p.title;
  document.getElementById('postCat').value = p.cat;
  document.getElementById('postEmoji').value = p.emoji || '';
  document.getElementById('postExcerpt').value = p.excerpt || '';
  document.getElementById('postBody').value = p.body;
  document.getElementById('editorFormTitle').textContent = Blog.t('editPost');
  window.scrollTo(0, 0);
}
function cancelEdit() {
  document.getElementById('postForm').reset();
  document.getElementById('editSlug').value = '';
  document.getElementById('postFormError').textContent = '';
  document.getElementById('editorFormTitle').textContent = Blog.t('addPost');
}
function deletePost(slug) {
  if (!confirm(Blog.t('confirmDelete'))) return;
  Blog.deletePost(slug);
  Blog.renderEditorList();
  document.getElementById('editorNote').textContent = Blog.t('deletedOk');
}
function resetAll() {
  if (!confirm(Blog.t('resetConfirm'))) return;
  Blog.resetPosts();
  Blog.renderEditorList();
  cancelEdit();
}
function savePostForm(ev) {
  ev.preventDefault();
  var slug = document.getElementById('editSlug').value;
  var data = {
    title: document.getElementById('postTitleInput').value,
    cat: document.getElementById('postCat').value,
    emoji: document.getElementById('postEmoji').value,
    excerpt: document.getElementById('postExcerpt').value,
    body: document.getElementById('postBody').value
  };
  var res = slug ? Blog.updatePost(slug, data) : Blog.addPost(data);
  var errBox = document.getElementById('postFormError');
  if (!res.ok) { errBox.textContent = res.errors.join(' • '); return false; }
  errBox.textContent = '';
  document.getElementById('editorNote').textContent = Blog.t('savedOk');
  cancelEdit();
  Blog.renderEditorList();
  return false;
}
</script>
` + BLOG_FOOTER;

export const BLOG_ABOUT_HTML = BLOG_HEAD('লেখক সম্পর্কে — আমার ডায়েরি', 'ব্যবসা, প্রযুক্তি আর জীবন নিয়ে লিখতে ভালোবাসি। নিজের নাম ও পরিচয় এখানে বসান।') + BLOG_HEADER('home') + `<div class="wrap">
<h1 data-i18n="aboutTitle">লেখক সম্পর্কে</h1>
<p class="sub">ব্যবসা, প্রযুক্তি আর জীবন নিয়ে লিখতে ভালোবাসি। নিজের নাম ও পরিচয় এখানে বসান।</p>
<div class="box"><h2>আমার গল্প</h2>
<p>রংপুরে ছোট একটি দোকান দিয়ে ব্যবসা শুরু। দোকানের পাশাপাশি অনলাইনে বিক্রি, নিজের ওয়েবসাইট বানানো, আর প্রতিদিনের শেখা — এই ব্লগে সেসব গল্পই লিখি।</p>
<p style="margin-top:12px">ব্যবসা নিয়ে লেখা পড়তে <a href="./blog.html" style="color:#7c3aed;font-weight:700">সব লেখা</a> পাতাটি দেখুন।</p>
</div>
</div>
` + BLOG_FOOTER;

export const BLOG_FILES: Array<{ path: string; html: string }> = [
  { path: 'blog.js', html: BLOG_JS },
  { path: 'blog.css', html: BLOG_CSS },
  { path: 'posts.json', html: BLOG_POSTS_JSON },
  { path: 'rss.xml', html: BLOG_RSS_XML },
  { path: 'blog.html', html: BLOG_LIST_HTML },
  { path: 'post.html', html: BLOG_POST_HTML },
  { path: 'search.html', html: BLOG_SEARCH_HTML },
  { path: 'editor.html', html: BLOG_EDITOR_HTML },
  { path: 'about.html', html: BLOG_ABOUT_HTML },
  { path: 'index.html', html: BLOG_INDEX_HTML },
];
