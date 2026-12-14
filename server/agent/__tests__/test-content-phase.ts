/**
 * Content phase 3 tests (front-end only, multi-page blog):
 *  (a) template wiring — blog entry has 10 files (incl. the shipped rss.xml), no fake phone, no
 *      placeholder markers, posts.json matches the seeds embedded in
 *      blog.js, skill bd-blog-frontend resolves.
 *  (b) RSS feed — deployHtmlFile with a baseUrl writes rss.xml from
 *      posts.json (titles escaped); sitemap lists the blog pages.
 *      Negative controls: no posts.json -> no rss.xml; no baseUrl ->
 *      neither rss.xml nor sitemap.xml; malicious title -> escaped.
 *  (c) verify_live_preview checkAllPages catches a broken blog.js and a
 *      page missing SEO, and passes the good blog pages.
 *  (d) blog.js in node:vm with a real window.localStorage stub — seed
 *      posts, Bengali search (empty query -> no results), add/edit/
 *      delete round-trip across a script reload, comments (validation,
 *      XSS escaping, delete), BN/EN toggle persistence.
 *
 * Repo style: standalone `npx tsx server/agent/__tests__/test-content-phase.ts`,
 * node:assert, temp cwd, stubbed global fetch. Run from the repo root.
 */
import assert from 'node:assert';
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
// RSS/sitemap must be skipped when no base URL is known.
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;

// Temp cwd with a real projects/ dir. chdir BEFORE importing: deployHtmlFile
// resolves paths from process.cwd() at call time.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'content-phase-'));
fs.mkdirSync(path.join(tmpDir, 'projects'), { recursive: true });
process.chdir(tmpDir);

const { deployHtmlFile, generateBlogRssFeed, escapeXmlText } = await import('../websiteDeployer.js');
const { executeServerTool, scanForPlaceholderMarkers } = await import('../geminiService.js');
const { STATIC_TEMPLATES } = await import('../../../src/lib/templates.ts');
const { BLOG_JS, BLOG_FILES, BLOG_POSTS_JSON, SEED_POSTS } = await import('../../../src/lib/blogTemplate.ts');
const { getSkillByName, matchSkillsForPrompt } = await import('../skillsRegistry.js');

// ---------------------------------------------------------------- (a)
const blog = STATIC_TEMPLATES.find((t: { id: string }) => t.id === 'blog');
assert.ok(blog, 'blog template exists');
assert.ok(Array.isArray(blog.files) && blog.files.length === 10, `blog has 10 files, got ${String(blog.files?.length)}`);
assert.ok(blog.files.some((f: { path: string }) => f.path === 'rss.xml'), 'blog ships rss.xml (the <head> RSS link must never 404)');
for (const f of blog.files as Array<{ path: string; html: string }>) {
  assert.ok(!f.html.includes('8801700000000'), `${f.path} has no hardcoded WhatsApp number`);
  assert.ok(!f.html.includes('০১৭০০-০০০০০০'), `${f.path} has no fake phone`);
  assert.deepEqual(scanForPlaceholderMarkers(f.html), [], `${f.path} has no placeholder markers`);
}
const postsJson = JSON.parse(BLOG_POSTS_JSON) as Array<{ slug: string }>;
assert.equal(postsJson.length, 6, 'posts.json carries the 6 seed posts');
assert.deepEqual(
  postsJson.map((p) => p.slug),
  SEED_POSTS.map((p) => p.slug),
  'posts.json slugs match the TS seed list',
);
// R1 M3: seed posts carry no invented sales figures — no % and no "doubled".
const seedText = (SEED_POSTS as Array<{ title: string; excerpt: string; body: string }>)
  .map((p) => `${p.title}\n${p.excerpt}\n${p.body}`)
  .join('\n');
assert.ok(!seedText.includes('%'), 'M3 (R1): seed posts contain no % figures');
assert.ok(!seedText.includes('দ্বিগুণ') && !seedText.includes('দ্বিগুন'), 'M3 (R1): seed posts claim no doubled sales');
// R3 L1: seed posts carry no invented first-person diary anecdotes —
// no six-month 5am habit, no wholesale-market cheating story, no
// new-year reading resolution (rewritten as general advice).
assert.ok(!seedText.includes('ছয় মাস ধরে ভোর'), 'L1 (R3): p3 claims no invented 5am habit');
assert.ok(!seedText.includes('ঠকেছিলাম'), 'L1 (R3): p4 claims no invented wholesale anecdote');
assert.ok(!seedText.includes('ঠিক করেছিলাম'), 'L1 (R3): p6 claims no invented reading resolution');
const skill = getSkillByName('bd-blog-frontend');
assert.ok(skill && skill.name === 'bd-blog-frontend', 'bd-blog-frontend skill resolves');
const matched = matchSkillsForPrompt('আমার ব্লগ বানাও');
assert.ok(matched.some((s: { name: string }) => s.name === 'bd-blog-frontend'), 'blog prompt matches the blog skill');
console.log('(a) blog template wiring + skill: OK');

// ---------------------------------------------------------------- (b)
const sessionId = 'sess-blog-test';
const sessionDir = path.join(tmpDir, 'projects', sessionId);
fs.mkdirSync(sessionDir, { recursive: true });
const blogFiles = BLOG_FILES as Array<{ path: string; html: string }>;
const indexFile = blogFiles.find((f) => f.path === 'index.html');
assert.ok(indexFile, 'index.html in BLOG_FILES');
const postsJsonFile = blogFiles.find((f) => f.path === 'posts.json');
assert.ok(postsJsonFile, 'posts.json is in BLOG_FILES');
// posts.json first (skill rule), then the pages.
fs.writeFileSync(path.join(sessionDir, 'posts.json'), postsJsonFile.html, 'utf-8');
const baseUrl = 'https://example.com';
for (const f of blogFiles.filter((x) => x.path.endsWith('.html'))) {
  const res = await deployHtmlFile(f.html, sessionId, f.path, { baseUrl });
  assert.ok(res.success, `deploy ${f.path}`);
}
const rssPath = path.join(sessionDir, 'rss.xml');
assert.ok(fs.existsSync(rssPath), 'rss.xml generated');
const rss = fs.readFileSync(rssPath, 'utf-8');
assert.equal((rss.match(/<item>/g) || []).length, 6, 'RSS has 6 items');
assert.ok(rss.includes('<title>আমার ডায়েরি — গল্প, ব্যবসা ও জীবন</title>'), 'RSS channel title from index.html');
assert.ok(rss.includes('post.html?slug=choto-dokan-online-shop'), 'RSS item links to the post page');
assert.ok(rss.includes('<link>https://example.com/projects/sess-blog-test/</link>'), 'RSS channel link is session-scoped');
assert.ok(rss.includes('https://example.com/projects/sess-blog-test/post.html?slug=choto-dokan-online-shop'), 'RSS item link is session-scoped');
assert.ok(rss.includes('<pubDate>Wed, 25 Nov 2026'), 'RSS pubDate is RFC-822');
const sitemap = fs.readFileSync(path.join(sessionDir, 'sitemap.xml'), 'utf-8');
// R1 S04 F-05: index.html is listed as the SESSION-scoped root URL, not the site root.
assert.ok(sitemap.includes('<loc>https://example.com/projects/sess-blog-test/</loc>'), 'sitemap lists index as session root');
for (const page of ['blog.html', 'post.html', 'about.html']) {
  assert.ok(sitemap.includes(`<loc>https://example.com/projects/sess-blog-test/${page}</loc>`), `sitemap lists ${page} under the session`);
}
// H27 (A20): editor + search are private/transactional — not in the sitemap.
for (const page of ['search.html', 'editor.html']) {
  assert.ok(!sitemap.includes(`<loc>https://example.com/projects/sess-blog-test/${page}</loc>`), `sitemap must NOT list ${page}`);
}
const robots = fs.readFileSync(path.join(sessionDir, 'robots.txt'), 'utf-8');
for (const page of ['search.html', 'editor.html']) {
  // R4 L4: the session robots.txt Disallow lines are session-scoped.
  assert.ok(robots.includes(`Disallow: /projects/sess-blog-test/${page}`), `robots.txt disallows ${page}`);
}
assert.ok(fs.existsSync(path.join(sessionDir, 'robots.txt')), 'robots.txt written');
// Negative: malicious title is escaped, never raw markup in the feed.
const evilPosts = JSON.parse(BLOG_POSTS_JSON) as Array<Record<string, unknown>>;
evilPosts[0].title = '<script>alert(1)</script> & "quoted"';
evilPosts[0].excerpt = 'a < b & c > d';
fs.writeFileSync(path.join(sessionDir, 'posts.json'), JSON.stringify(evilPosts), 'utf-8');
const evilRes = await generateBlogRssFeed(sessionDir, baseUrl);
assert.deepEqual(evilRes, { written: true, items: 6 }, 'RSS regenerates from edited posts.json');
const evilRss = fs.readFileSync(rssPath, 'utf-8');
assert.ok(!evilRss.includes('<script>alert(1)</script>'), 'malicious title is not raw in RSS');
assert.ok(evilRss.includes('&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;quoted&quot;'), 'malicious title is XML-escaped');
assert.ok(evilRss.includes('a &lt; b &amp; c &gt; d'), 'excerpt is XML-escaped');
assert.equal(escapeXmlText(`a & b < c > d "e" 'f'`), 'a &amp; b &lt; c &gt; d &quot;e&quot; &apos;f&apos;', 'escapeXmlText covers all five entities');
// R4 S06 F-11: a duplicated slug emits one guid, first wins.
const dupPosts = JSON.parse(BLOG_POSTS_JSON) as Array<Record<string, unknown>>;
dupPosts.push({ ...dupPosts[0], title: 'Duplicate of first' });
fs.writeFileSync(path.join(sessionDir, 'posts.json'), JSON.stringify(dupPosts), 'utf-8');
const dupRes = await generateBlogRssFeed(sessionDir, baseUrl);
assert.deepEqual(dupRes, { written: true, items: 6 }, 'RSS dedupes a duplicated slug (first wins)');
const dupRss = fs.readFileSync(rssPath, 'utf-8');
const firstSlug = String(dupPosts[0].slug);
// Each item carries the slug in BOTH <link> and <guid>, so count the
// closing </guid> form to prove the slug owns exactly one guid.
assert.strictEqual(dupRss.split('<guid>').length - 1, 6, 'deduped feed has exactly 6 guids');
assert.strictEqual(dupRss.split(`slug=${firstSlug}</guid>`).length - 1, 1, 'duplicated slug appears in exactly one guid');
// Negative: no posts.json -> no rss.xml (fresh session).
const emptySession = 'sess-blog-empty';
const emptyDir = path.join(tmpDir, 'projects', emptySession);
fs.mkdirSync(emptyDir, { recursive: true });
const emptyRes = await deployHtmlFile(indexFile.html, emptySession, 'index.html', { baseUrl });
assert.ok(emptyRes.success, 'empty-session index deploys');
assert.ok(!fs.existsSync(path.join(emptyDir, 'rss.xml')), 'no rss.xml without posts.json');
assert.ok(fs.existsSync(path.join(emptyDir, 'sitemap.xml')), 'sitemap still written without posts.json');
// Negative: no baseUrl -> neither file.
const noUrlSession = 'sess-blog-nourl';
const noUrlDir = path.join(tmpDir, 'projects', noUrlSession);
fs.mkdirSync(noUrlDir, { recursive: true });
fs.writeFileSync(path.join(noUrlDir, 'posts.json'), BLOG_POSTS_JSON, 'utf-8');
const noUrlRes = await deployHtmlFile(indexFile.html, noUrlSession, 'index.html');
assert.ok(noUrlRes.success, 'no-baseUrl index deploys');
assert.ok(!fs.existsSync(path.join(noUrlDir, 'rss.xml')), 'no rss.xml without a base URL');
assert.ok(!fs.existsSync(path.join(noUrlDir, 'sitemap.xml')), 'no sitemap without a base URL');
console.log('(b) RSS feed + sitemap: OK');

// ---------------------------------------------------------------- (c)
// checkPreviewPage uses the GLOBAL fetch, so stub it: serve the temp
// session dir for any /projects/sess-blog-test/* URL, 404 otherwise.
const originalFetch = globalThis.fetch;
const fetchStub = (url: string | URL): Promise<Response> => {
  const u = new URL(String(url));
  const rel = u.pathname.replace(/^\/projects\/sess-blog-test\//, '');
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
  // Restore the good posts.json first (section b left the evil one in place).
  fs.writeFileSync(path.join(sessionDir, 'posts.json'), BLOG_POSTS_JSON, 'utf-8');
  const badJs = 'var x = ;\n';
  fs.writeFileSync(path.join(sessionDir, 'blog.js'), badJs);
  const noSeoHtml = '<!DOCTYPE html><html><head></head><body><h1>One</h1><h1>Two</h1></body></html>';
  fs.writeFileSync(path.join(sessionDir, 'about.html'), noSeoHtml);
  // Pass3 C17-M2: loopback verify targets must be on THIS server's
  // port — declare 8787 as the server port for the stub base.
  process.env.PORT = '8787';
  const verifyBase = 'http://localhost:8787';
  const allRes = await executeServerTool(
    'verify_live_preview',
    { targetUrl: `${verifyBase}/projects/${sessionId}/index.html`, checkAllPages: true },
  ) as { ok: boolean; url: string; seoIssues: string[]; jsSyntaxErrors: Array<{ url: string; error: string }>; pages: Array<{ url: string; ok: boolean; seoIssues: string[]; jsSyntaxErrors: Array<{ url: string; error: string }> }> };
  assert.equal(allRes.ok, false, 'checkAllPages must fail on the broken blog.js');
  assert.ok(Array.isArray(allRes.pages) && allRes.pages.length >= 5, `per-page results returned, got ${String(allRes.pages.length)}`);
  const byUrl = new Map<string, { ok: boolean; seoIssues: string[]; jsSyntaxErrors: Array<{ url: string; error: string }> }>(allRes.pages.map((p) => [p.url, p]));
  const postPage = byUrl.get(`/projects/${sessionId}/post.html`);
  assert.ok(postPage && !postPage.ok, 'post.html fails (bad blog.js)');
  assert.ok(postPage.jsSyntaxErrors.some((e) => e.url.includes('blog.js')), 'failure names the bad local JS asset');
  const aboutPage = byUrl.get(`/projects/${sessionId}/about.html`);
  assert.ok(aboutPage && !aboutPage.ok, 'about.html fails SEO');
  assert.ok(aboutPage.seoIssues.some((i) => i.includes('description') || i.includes('og:title') || i.includes('<h1>')), `SEO issues listed: ${aboutPage.seoIssues.join('; ')}`);
  assert.deepEqual(allRes.seoIssues, [], 'index.html has no SEO issues');
  // index.html references the SAME blog.js that section (c) deliberately
  // broke, so its own jsSyntaxErrors must name blog.js too — the failure
  // is the shared broken asset, not an index.html problem.
  assert.ok(allRes.jsSyntaxErrors.some((e) => e.url.includes('blog.js')), 'index.html fails only on the deliberately-broken blog.js');
  console.log('(c) verify_live_preview checkAllPages on blog pages: OK');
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
  location: { search: '' },
  console,
};
vm.createContext(sandbox);
vm.runInContext(BLOG_JS, sandbox);
type BlogApi = {
  getPosts: () => Array<{ slug: string; title: string; cat: string; date: string }>;
  getPost: (slug: string) => { slug: string; title: string } | null;
  listPosts: (cat: string) => Array<{ slug: string }>;
  addPost: (p: Record<string, unknown>) => { ok: boolean; errors?: string[]; post?: { slug: string; title: string } };
  updatePost: (slug: string, patch: Record<string, unknown>) => { ok: boolean; errors?: string[]; post?: { slug: string; title: string } };
  deletePost: (slug: string) => Array<{ slug: string }>;
  resetPosts: () => Array<{ slug: string }>;
  validatePost: (p: Record<string, unknown>) => string[];
  slugify: (t: string) => string;
  searchPosts: (q: string, cat?: string) => Array<{ slug: string }>;
  getComments: (slug: string) => Array<{ name: string; text: string }>;
  addComment: (slug: string, name: string, text: string) => { ok: boolean; errors?: string[] };
  deleteComment: (slug: string, index: number) => Array<{ name: string }>;
  getLang: () => string;
  setLang: (l: string) => string;
  t: (k: string) => string;
  renderComments: (slug: string) => void;
  renderPostDetail: (slug: string) => void;
  seedPosts: Array<{ slug: string; title: string }>;
};
let Blog = (sandbox as { Blog?: BlogApi }).Blog;
assert.ok(Blog, 'Blog global exposed');
// Seed posts load (6) and posts.json matches the embedded seeds.
assert.equal(Blog.getPosts().length, 6, '6 seed posts load');
assert.deepEqual(Blog.seedPosts.map((p) => p.slug), postsJson.map((p) => p.slug), 'embedded seeds match posts.json');
assert.ok(Blog.getPost('choto-dokan-online-shop'), 'seed post lookup by slug');
// Search: Bengali match, category filter, empty query -> no results.
assert.ok(Blog.searchPosts('অনলাইন').some((p) => p.slug === 'choto-dokan-online-shop'), 'Bengali search finds the shop post');
assert.ok(Blog.searchPosts('অনলাইন', 'life').length === 0, 'category filter narrows search');
assert.deepEqual(Blog.searchPosts(''), [], 'empty query returns no results');
assert.deepEqual(Blog.searchPosts('zzzqqq'), [], 'no-match query returns no results');
// Slugs: Bengali letters kept, spaces become dashes.
assert.equal(Blog.slugify('Hello World!'), 'hello-world', 'latin slug');
assert.equal(Blog.slugify('নতুন লেখা ২০২৬'), 'নতুন-লেখা-২০২৬', 'Bengali slug kept');
assert.deepEqual(Blog.validatePost({ title: '', body: 'x', cat: 'life' }), ['শিরোনাম দিন'], 'empty title rejected');
assert.ok(Blog.validatePost({ title: 't', body: 'b', cat: 'life', date: '২৫ নভেম্বর' }).length > 0, 'bad date rejected');
// Add: validation, slug, duplicate title -> unique slug.
const badAdd = Blog.addPost({ title: '', body: 'x', cat: 'life' });
assert.equal(badAdd.ok, false, 'add with empty title rejected');
const add1 = Blog.addPost({ title: 'নতুন লেখা', body: 'এটি একটি পরীক্ষামূলক লেখা।', cat: 'life', emoji: '✍️' });
assert.equal(add1.ok, true, 'valid post added');
assert.equal(add1.post?.slug, 'নতুন-লেখা', 'slug from Bengali title');
const add2 = Blog.addPost({ title: 'নতুন লেখা', body: 'আরেকটি লেখা।', cat: 'tech' });
assert.equal(add2.post?.slug, 'নতুন-লেখা-2', 'duplicate title gets a unique slug');
assert.equal(Blog.getPosts().length, 8, '8 posts after two adds');
// TRUE reload: re-run the script — the new closure must re-read localStorage.
vm.runInContext(BLOG_JS, sandbox);
const reloadedBlog = (sandbox as { Blog?: BlogApi }).Blog;
assert.ok(reloadedBlog, 'Blog API exposed after reload');
Blog = reloadedBlog;
assert.equal(Blog.getPosts().length, 8, 'posts survive a script reload (localStorage round-trip)');
assert.ok(Blog.getPost('নতুন-লেখা-2'), 'added post survives reload');
// Update keeps the slug stable; delete removes; reset restores seeds.
const upd = Blog.updatePost('নতুন-লেখা', { title: 'বদলে যাওয়া শিরোনাম' });
assert.equal(upd.ok, true, 'update succeeds');
assert.equal(upd.post?.slug, 'নতুন-লেখা', 'slug stays stable on edit');
assert.equal(Blog.getPost('নতুন-লেখা')?.title, 'বদলে যাওয়া শিরোনাম', 'title updated');
Blog.deletePost('নতুন-লেখা-2');
assert.equal(Blog.getPosts().length, 7, 'delete removes one post');
assert.equal(Blog.resetPosts().length, 6, 'reset restores the 6 seed posts');
// Comments: validation, persistence, XSS escaping on render, delete.
const slug = 'choto-dokan-online-shop';
assert.equal(Blog.addComment('no-such-post', 'কেউ', 'hi').ok, false, 'comment on unknown post rejected');
assert.equal(Blog.addComment(slug, '', 'hi').ok, false, 'comment without a name rejected');
assert.equal(Blog.addComment(slug, 'ফরিদ', '').ok, false, 'empty comment rejected');
assert.equal(Blog.addComment(slug, 'ফরিদ', 'x'.repeat(501)).ok, false, 'over-long comment rejected');
assert.equal(Blog.addComment(slug, 'ফরিদ', 'খুব ভালো লেখা!').ok, true, 'valid comment added');
assert.equal(Blog.getComments(slug).length, 1, 'one comment stored');
assert.equal(Blog.addComment(slug, '<script>alert(1)</script>', '<b>bold</b>').ok, true, 'markup-looking comment is accepted as text');
Blog.renderComments(slug);
const commentsHtml = mustEl('commentsList').innerHTML;
assert.ok(commentsHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'comment author is HTML-escaped on render');
assert.ok(!commentsHtml.includes('<script>alert(1)</script>'), 'no raw script tag in rendered comments');
assert.ok(commentsHtml.includes('&lt;b&gt;bold&lt;/b&gt;'), 'comment text is HTML-escaped on render');
Blog.deleteComment(slug, 0);
assert.equal(Blog.getComments(slug).length, 1, 'delete removes one comment');
// Language: default Bengali, English switch persists across reload.
assert.equal(Blog.getLang(), 'bn', 'default language is Bengali');
assert.equal(Blog.t('search'), 'খুঁজুন', 'Bengali string');
assert.equal(Blog.setLang('en'), 'en', 'switch to English');
assert.equal(Blog.t('search'), 'Search', 'English string after switch');
vm.runInContext(BLOG_JS, sandbox);
const reloadedBlog2 = (sandbox as { Blog?: BlogApi }).Blog;
assert.ok(reloadedBlog2, 'Blog API exposed after reload');
Blog = reloadedBlog2;
assert.equal(Blog.getLang(), 'en', 'language choice survives reload');
assert.equal(Blog.setLang('xx'), 'bn', 'invalid language falls back to Bengali');
assert.equal(Blog.getLang(), 'bn', 'fallback persisted as Bengali');
// Post detail render fills the page (and hides comments on a missing post).
Blog.renderPostDetail('choto-dokan-online-shop');
// Seed posts are labelled উদাহরণ লেখা (example) — no invented
// first-person journey (annotated pin).
assert.equal(mustEl('postTitle').textContent, 'ছোট দোকান থেকে অনলাইন শপ (উদাহরণ লেখা)', 'post detail fills the title');
assert.ok(mustEl('postBody').innerHTML.includes('অনলাইনে বিক্রি'), 'post detail fills the body');
Blog.renderPostDetail('no-such-post');
assert.equal(mustEl('postTitle').textContent, 'এই লেখাটি পাওয়া যায়নি।', 'missing post shows the not-found message');
console.log('(d) blog.js posts + search + comments + i18n: OK');

console.log('test-content-phase: ALL PASS');
