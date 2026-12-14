> **HISTORICAL (2026-12-02 audit)** — most findings here are long fixed; do not read as current truth. Current audit state lives in the pass reports.

# Slice 12 — Templates + shop/blog/business/media (READ-ONLY audit)

Summary (3 lines):
- Files read (6): `src/lib/templates.ts` (16 starters), `src/lib/shopTemplate.ts`, `src/lib/blogTemplate.ts`, `src/lib/businessTemplate.ts`, `src/lib/mediaTemplate.ts`, `server/agent/websiteDeployer.ts` (deployHtmlFile, generateSiteSeoFiles, generateBlogRssFeed, extractPrecacheUrls, autoDeployWebsiteFromText).
- Findings: 0 Critical, 3 High, 10 Medium, 12 Low. No proven regression of the 4x final audit (313 findings, fixed at c082c98) — the R1 S06 F-02 shipped rss.xml, R2 S06-F03 guid, R4 S06 F-11 slug-dedupe and R1 S04 F-05 session-scoped sitemap/RSS fixes are all present and correct in this checkout.
- Fake-contact check: NO hardcoded real phone/payment number found — `SHOP_CONFIG`/`BIZ_CONFIG`/`BLOG_CONFIG` numbers, emails and map URLs are all empty by default, and the only digit strings are `01XXXXXXXXX` placeholders and the `01[3-9]` validation regexes. What remains is invented *content* (prices, quotes, stats, names) inside the single-file starters — see H1, M8, L9–L10.

Note on line numbers: this slice forbids exec/grep, so line numbers below are approximate, located from `muse.read` offsets/anchors — verify by searching the quoted string in the file before fixing. Nothing below was verified by running code; anything I could not verify without execution is marked "could not verify".

## High

### H1 — Invented testimonial + invented sales claim in the Portfolio starter
- File: `src/lib/templates.ts` (portfolio template, `STATIC_TEMPLATES` entry `id: 'portfolio'`)
- What breaks: the template ships a fabricated customer quote — *"Mehedi delivered our shop website in two days — sales doubled in the first month. Highly recommended." — Rahim Uddin, Rangpur* — plus CV claims in the same file ("Grew monthly revenue by 40%", "Delivered 10+ websites"). A user who applies the template publishes a fake review and false business claims as if they were real. This is exactly the invented-quote class the 5dbe0d5 cleanup was meant to remove; the media section library correctly refuses invented quotes (`mediaTemplate.ts`, testimonials section), but this starter still ships one.
- Fix: delete the testimonial block (or replace it with the same honest-empty pattern used in `SECTION_LIBRARY` testimonials: a note saying real customer words go here, plus the quote kept only inside an HTML comment). Remove/simplify the CV's unverifiable numbers the same way.

### H2 — Sitemap + robots.txt index private/transactional pages (admin, editor, checkout, success)
- File: `server/agent/websiteDeployer.ts` (`generateSiteSeoFiles`)
- What breaks: the function lists *every* `.html` file in the session dir with no exclusion list, so a shop/blog/business deploy publishes `admin.html` (passcode gate over customer bookings/enquiries), `editor.html`, `cart.html`, `checkout.html`, `order-success.html`, `booking.html`, `booking-success.html` in `sitemap.xml`, and `robots.txt` is just `Allow: /` with no `Disallow`. Search engines are invited to index and surface the admin page and dead-end transactional pages; the admin page's existence (and its URL) is advertised to crawlers.
- Fix: exclude a denylist from the sitemap — `admin.html`, `editor.html`, `cart.html`, `checkout.html`, `order-success.html`, `booking.html`, `booking-success.html`, `search.html` (empty-query page) — and add matching `Disallow:` lines to `robots.txt`. Keep only public content pages (index, products, blog, post, gallery, about, contact).

### H3 — Business bookings ignore service duration: a 19:00 bridal booking runs past closing
- File: `src/lib/businessTemplate.ts` (`BUSINESS_JS`, `slotsFor`)
- What breaks: `slotsFor` offers every hourly slot from `openHour` (10) to `closeHour - 1` (19:00) for every service, regardless of `durationMin`. Bridal is 180 min, hair-colour 90 min — a 19:00 bridal booking ends at 22:00, two hours after the 20:00 close the site itself advertises. The owner either works late or has to phone-cancel a booking the site accepted as valid.
- Fix: in `slotsFor`, only offer a slot when `slotHour + ceil(durationMin / 60) <= closeHour` for the selected service (pass the service in, or compute the latest start per service). Surface the end time on the booking page.

## Medium

### M1 — Shop cart rendering injects the cart-item id into `onclick` unescaped (stored-XSS shape)
- File: `src/lib/shopTemplate.ts` (`SHOP_JS`, `renderCartPage`, also `cardHtml`)
- What breaks: `renderCartPage` builds `onclick="Shop.setQty('" + it.id + "', …)"` and `Shop.removeFromCart('" + it.id + "')` with `it.id` taken verbatim from `loadCart()` (parsed localStorage JSON), with no escaping. `esc()` in this file also escapes only `& < > "` — not `'`, unlike the blog/business `esc()` which also escapes `'`. A tampered/corrupt cart entry whose id contains `'` / `"` breaks out of the handler attribute in `innerHTML` and executes script in the shop origin. Exploitation needs localStorage tampering (self-XSS / a prior injection), so this is Medium, not Critical — but the blog and business renderers already use the safe `&#39;…&#39;` pattern and the shop does not.
- Fix: add `'` (`&#39;`) to shop `esc()`, and in `renderCartPage`/`cardHtml` interpolate `esc(it.id)` / `esc(p.id)` in the `onclick` strings (or better, drop inline handlers and bind via `data-id` + `addEventListener`).

### M2 — Blog list with zero posts shows the wrong message ("No comments yet")
- File: `src/lib/blogTemplate.ts` (`BLOG_JS`, `renderPostList`)
- What breaks: `g.innerHTML = … esc(q ? t('noResults') : t('noCommentsYet'))` — when the post list is empty and there is no search query, the visitor sees "No comments yet — be the first to comment" on a page that has no posts and no comments section. Confusing, plainly wrong copy.
- Fix: add a `noPosts` string to `STRINGS` (bn/en) and use `esc(q ? t('noResults') : t('noPosts'))`.

### M3 — Blog dates are format-checked only; impossible dates silently roll over into the RSS feed
- File: `src/lib/blogTemplate.ts` (`BLOG_JS` `validatePost`; `generateBlogRssFeed` in `websiteDeployer.ts`)
- What breaks: `validatePost` accepts any `YYYY-MM-DD` string, so `2026-02-30` or `2026-13-40` passes. `generateBlogRssFeed` then does `new Date('2026-02-30T00:00:00Z').toUTCString()`, which silently becomes 2 Mar 2026 — the feed publishes a wrong `pubDate` with no error. `sortByDateDesc` (lexicographic) also mis-orders such dates.
- Fix: validate with a real-date check (`const d = new Date(s+'T00:00:00Z'); d.toISOString().slice(0,10) === s`) in `validatePost` (and in the deployer's RSS builder, fall back to `new Date().toUTCString()` when the parsed date does not round-trip).

### M4 — Displayed prices/hours are hardcoded HTML duplicating the config, so they drift when the owner edits the config
- File: `src/lib/shopTemplate.ts` (`SHOP_INDEX_HTML`, `SHOP_CHECKOUT_HTML` — "ঢাকায় ৳৬০, ঢাকার বাইরে ৳১২০ • ৳১,০০০+ অর্ডারে ফ্রি"); `src/lib/businessTemplate.ts` (`BIZ_INDEX_HTML` hours table, `BIZ_CONTACT_HTML` hours text)
- What breaks: `SHOP_CONFIG.deliveryDhaka/deliveryOutside/freeDeliveryOver` and `BIZ_CONFIG.openHour/closeHour/closedWeekday` drive the *logic*, but the *displayed* fees/hours are static HTML. An owner who follows the setup notes and changes the config gets a shop that charges one fee and advertises another, and a salon whose slots follow the new hours while the homepage still says 10:00–20:00 / Friday closed.
- Fix: render those lines from the config at runtime (a `renderShopInfo`/`renderHours` that writes the delivery line and hours table from `SHOP_CONFIG`/`BIZ_CONFIG`), or at minimum put an HTML comment next to each hardcoded line naming the config field it must match.

### M5 — PWA manifest is injected only on `index.html`; sub-pages get SW registration but no manifest
- File: `server/agent/websiteDeployer.ts` (`deployHtmlFile`)
- What breaks: the manifest `<link>`, `apple-touch-icon` and icon links are added only when `isIndexPage`. Every sub-page (products, cart, blog, post, booking, gallery…) gets the SW registration script but no manifest link. A visitor who lands directly on / shares a sub-page (the normal case for a blog post or product page) opens a page the browser does not recognise as part of the PWA; installability / theme / icon behaviour is entry-page-only. The task asked for PWA meta on every page.
- Fix: inject the manifest link (and theme-color/icon links) on every page, using a relative `./manifest.webmanifest` href so it resolves from any flat page in the session dir.

### M6 — Shipped blog RSS feed is still relative-URL, and the absolute feed depends on deploy order
- File: `src/lib/blogTemplate.ts` (`BLOG_RSS_XML` — channel `<link>./index.html</link>` with `xml:base="./"`, items carry no `<link>` at all); `server/agent/websiteDeployer.ts` (`deployHtmlFile` → `generateBlogRssFeed`)
- What breaks: the shipped feed relies on `xml:base` to make a relative channel link valid, which many feed readers ignore; RSS 2.0 expects absolute URLs. The absolute-link rewrite only runs inside `deployHtmlFile` *when a base URL is known and after `posts.json` exists in the session dir* — if the last HTML deploy happens before `posts.json` is written (page-by-page template apply), the relative feed stays live indefinitely. The no-`<link>`-per-item + slug-only `<guid>` choice is spec-legal (noted as R2/R3) and is not the issue; the channel link and the ordering dependency are.
- Fix: regenerate the RSS feed whenever `posts.json` itself is written (not only on HTML deploys), and/or document that a blog deploy is incomplete until a page is re-deployed after `posts.json` lands.

### M7 — Section-library buttons promise destinations they do not go to (all point at `./index.html`)
- File: `src/lib/mediaTemplate.ts` (`SECTION_LIBRARY`: `hero`, `pricing`, `cta`)
- What breaks: the hero's second button is labelled "আমাদের সম্পর্কে" (About us) but links to `./index.html`; every pricing "বুক করুন" button links to `./index.html`; the CTA button "ছবি দেখে পছন্দ করুন" links to `./index.html`. The footer description acknowledges only Home is a certain page, but the buttons themselves present as navigation to other destinations. A visitor tapping "Book now" lands back on the homepage with no booking flow.
- Fix: where the destination page does not exist, render the button as plain text / omit it (as the testimonials section already does for missing content) instead of linking it to the homepage; where a booking page exists, link to it.

### M8 — Mosque prayer times and tuition staff/stats are invented facts labelled as current/real
- File: `src/lib/templates.ts` (mosque template: "আজকের নামাজের সময়সূচি" with fixed Fajr 5:00 / Zohr 12:00 / Asr 4:15 / Maghrib 5:45 / Esha 7:30 and a donation total of ৳৮৫,৪০০ against a ৳২,০০,০০০ target; tuition template: "৪৫০+ শিক্ষার্থী", "৯৮% পাসের হার", named teachers with named universities — রফিকুল ইসলাম / ঢাকা বিশ্ববিদ্যালয়, সালমা আক্তার / রাজশাহী, তানভীর হাসান / বুয়েট)
- What breaks: fixed prayer times presented as *today's* timetable are wrong on almost every day of the year, and the donation figure, enrolment/pass-rate stats and named teachers are fabricated credentials for a real business. Same class as H1, lower severity because they read as starter examples rather than a quoted person — but a user applying the template publishes them as fact.
- Fix: label the timetable as an example ("উদাহরণ সময়সূচি — নিজের মসজিদের সময় বসান") or render it from an editable config; replace the invented stats/names with editable placeholders or remove them.

### M9 — Business admin passcode is stored in plaintext in localStorage with no lockout
- File: `src/lib/businessTemplate.ts` (`BUSINESS_JS`, `setAdminPasscode` / `checkAdminPasscode` / `adminPassKey`)
- What breaks: the passcode is written verbatim to `biz-admin-pass-<slug>-v1` in localStorage, so anyone with device access (or any script in the origin) reads it with one `localStorage.getItem` call and opens the admin lists; `checkAdminPasscode` is a plain string comparison with unlimited guesses and a 4-character minimum (`1234` passes). The system prompt discloses this as "a device lock, not real security", and the admin page does say the lists live on this device only — so this is a known design limit, but the on-page copy ("পাসকোড সেট করুন") still presents it as protection.
- Fix: at minimum, store a hash (e.g. SHA-256 via `crypto.subtle`) instead of the plaintext code, add a short lockout after repeated failures, and keep the on-page wording that this is a device lock, not server security. (Do not present hashing as making it real security — localStorage data is still readable by origin scripts.)

### M10 — Shop `buildOrder` will create a delivery-only order from an empty cart
- File: `src/lib/shopTemplate.ts` (`SHOP_JS`, `validateOrder` / `buildOrder`)
- What breaks: `validateOrder` never checks that the cart is non-empty, and `buildOrder` happily returns an order with `items: []`, `subtotal: 0`, `delivery: 60/120`, `total: 60/120`. The checkout page guards this (`placeOrder` unshifts a "cart empty" error), but any other caller of the `Shop` API — or a future checkout path — saves a nonsense order and sends a WhatsApp message for nothing.
- Fix: add a cart-empty check to `validateOrder` (or make `buildOrder` return `{ ok:false }` / throw when `cartItems().length === 0`) and keep the page-level check as defence in depth.

## Low

### L1 — Order/booking/enquiry IDs are random, not unique-checked (collision possible)
- File: `src/lib/shopTemplate.ts` (`makeOrderId` — `ORD-YYYYMMDD-` + 1000–9999); `src/lib/businessTemplate.ts` (`makeId` — `BK-`/`ENQ-` + same scheme)
- What breaks: two orders on the same day have a ~1-in-9000 chance of sharing an ID, and nothing checks existing orders. Duplicate IDs confuse WhatsApp follow-ups and the admin lists (which key by id for done/cancel).
- Fix: loop until the generated id is not already in `getOrders()`/`getBookings()`/`getEnquiries()`.

### L2 — Shop cart: negative/fractional quantities and stale price snapshots
- File: `src/lib/shopTemplate.ts` (`SHOP_JS`, `addToCart` / `setQty` / `cartSubtotal`)
- What breaks: `addToCart(id, qty)` does `cart[id].qty += (qty || 1)` with no validation — a negative or fractional qty corrupts the cart (and `setQty` only guards `<= 0` after the fact). Stored cart items also keep the price from when they were added, so an owner price change leaves old carts charging the old price.
- Fix: clamp `qty` to a positive integer in `addToCart`/`setQty`; re-price cart lines from `PRODUCTS` at checkout (or note the snapshot behaviour in the code comment).

### L3 — Shop search is case-sensitive
- File: `src/lib/shopTemplate.ts` (`SHOP_JS`, `renderProducts` — `p.name.indexOf(q)`)
- What breaks: searching in a different case (any Latin text) finds nothing, while the blog's `searchPosts` lowercases both sides. Minor, inconsistent with the blog.
- Fix: compare `p.name.toLowerCase().indexOf(q.toLowerCase())`.

### L4 — Shop "WhatsApp not set" note is hidden by the immediate redirect to order-success
- File: `src/lib/shopTemplate.ts` (`SHOP_CHECKOUT_HTML`, `placeOrder`)
- What breaks: when `SHOP_CONFIG.whatsappNumber` is empty, `placeOrder` shows `#waNote` and then immediately runs `window.location.href = './order-success.html'` — the note is never readable. The owner-config-missing state is invisible to the buyer.
- Fix: only redirect after the buyer acknowledges, or carry the note onto the success page (e.g. via the saved order / a query flag).

### L5 — All blog post pages share one static title/description (no per-post SEO)
- File: `src/lib/blogTemplate.ts` (`BLOG_POST_HTML` via `BLOG_HEAD('লেখা — মেহেদীর ডায়েরি', …)`)
- What breaks: every `post.html?slug=…` page has the same `<title>` and meta description regardless of the post, so shared links and search results all look identical and the per-post `og:title` is meaningless. (The deployer's RSS builder does read the post titles; the HTML does not.)
- Fix: set `document.title` and the meta/OG description from the loaded post in `renderPostDetail` (JS-set meta is not ideal for crawlers — note it as a limitation — or generate per-post static pages at build time).

### L6 — Blog comments are orphaned when their post is deleted; commenter name has no length cap
- File: `src/lib/blogTemplate.ts` (`BLOG_JS`, `deletePost` / `addComment`)
- What breaks: `deletePost` removes the post but leaves its comments in `blog-comments-<slug>-v1` forever (dead localStorage, and they reappear if a post with the same slug is ever re-created). `addComment` caps text at 500 chars but not the name.
- Fix: delete `all[slug]` in `deletePost`; cap name length (e.g. 50 chars) in `addComment`.

### L7 — Deployer PWA/SEO extraction edge cases
- File: `server/agent/websiteDeployer.ts` (`deployHtmlFile`, `generateSiteSeoFiles`, `generateBlogRssFeed`)
- What breaks (each minor on its own): (a) the theme-color regex only matches `<meta name="theme-color" content="…">` in that attribute order — a page with `content` first silently gets the default `#4f46e5`; (b) `appTitle` is cut at the first ASCII hyphen (`replace(/[|•-].*$/, '')`), so a title like "My Shop - Home" becomes "My Shop" in the manifest; (c) the SW precache list is capped at 20 pages (`slice(0, 20)`) — page 21+ works online but not offline, silently; (d) `CACHE_NAME` embeds `Date.now()`, so every deploy busts the whole cache even when nothing changed; (e) `generateSiteSeoFiles` stamps every page with today's date as `lastmod` regardless of actual modification time.
- Fix: parse meta attributes order-independently; only strip a trailing `| …` / `• …` separator, not `-`; raise/document the 20-page cap (or precache all pages); use a content hash for the cache name; use each file's `mtime` for `lastmod`.

### L8 — Business map allowlist lets through a non-embed Google Maps URL; enquiry mailto is unvalidated
- File: `src/lib/businessTemplate.ts` (`BUSINESS_JS`, `isAllowedMapUrl` / `enquiryMailto`)
- What breaks: the `maps.google.com` branch accepts any `/maps` URL with no `output=embed` check (unlike the `www.google.com/maps` branch), so a plain Maps link can be saved as the embed URL and render a broken/refused iframe instead of a map. Separately, `enquiryMailto` builds `mailto:` from `BIZ_CONFIG.email` with no validation — a typo'd owner email produces a dead mail link.
- Fix: require `output=embed` (or `/maps/embed`) on the `maps.google.com` branch too; validate the configured email with a simple format check and show the "not set yet" note when it is invalid.

### L9 — Starter prices disagree between templates for the same service
- File: `src/lib/templates.ts` (single-file salon: hair colour ৳১,৫০০) vs `src/lib/businessTemplate.ts` (`BIZ_SERVICES`: hair-colour ৳১,২০০)
- What breaks: the same "রূপসী" salon charges ৳1,500 for hair colour in the single-page starter and ৳1,200 in the multi-page business starter. A user who mixes starters, or compares them, publishes contradictory prices. (Other starter prices — landing ৳৪৯৯/৯৯৯/১,৯৯৯, restaurant dishes ৳৪০–২২০, tuition ৳৬০০–১,৫০০, gym ৳৮০০–২,৫০০ — are invented example prices, not a real business's prices; they are only a problem if presented as real, so no separate finding per price.)
- Fix: pick one price list as canonical (the business template's) and make the single-file salon match it, or add a comment in both naming the other file.

### L10 — Event starter invents a partner/date; link-in-bio / CV ship unverified handles and a dead email
- File: `src/lib/templates.ts` (event template: "মেহেদী ❤️ ফাতেমা", wedding 12 Dec 2026 with a live countdown; link-in-bio + coming-soon: `facebook.com/mehedihasan`, `youtube.com/@mehedihasan`, `instagram.com/mehedihasan`, `tiktok.com/@mehedihasan`; portfolio/CV/link-in-bio: `hello@example.com`)
- What breaks: the wedding template hardcodes a specific partner name and date for the user — if wrong, it publishes a false personal announcement — and the countdown freezes at zero after 12 Dec 2026. The social handles are asserted, not verified (could be someone else's accounts or 404s), and `hello@example.com` is a reserved example domain, so every "Email me" link is dead by construction.
- Fix: make the event names/date editable placeholders with a comment telling the owner to replace them; verify the social handles or leave them as clearly-marked placeholders; keep `example.com` only if labelled as a placeholder, otherwise leave the email empty.

### L11 — Gallery Unsplash photo availability could not be verified in this slice
- File: `src/lib/mediaTemplate.ts` (`GALLERY_PHOTOS` — six `images.unsplash.com/photo-…` URLs)
- What breaks / could not verify: the file header states the URLs were "HTTP 200 verified 2026-12-02", but this read-only slice ran no network check, so I cannot confirm the six photo IDs still resolve (or that the 400/800/1200 crops match the declared 3:2 dimensions). The `srcset`/`sizes`/`width`/`height`/`loading`/`decoding`/`alt` markup itself is correct and complete in the code as read.
- Fix (for the parent): re-verify the six Unsplash URLs with a live HEAD/GET check before the next release; no code change needed if they still return 200.

### L12 — `autoDeployWebsiteFromText` is single-page only
- File: `server/agent/websiteDeployer.ts` (`autoDeployWebsiteFromText`)
- What breaks: the fallback extracts one HTML block and calls `deployHtmlFile(html, sessionId)` with the default `index.html`, so a multi-page site pasted as text loses every page except the first. Low — it is a fallback path, and the normal path writes pages individually.
- Fix: if the extracted text contains multiple documents, route it through the multi-page write path (or log that only the first page was deployed).

## Verified clean (no finding)

- **Owner numbers empty by default:** `SHOP_CONFIG.whatsappNumber/bkashNumber/nagadNumber = ''`, `BIZ_CONFIG.whatsappNumber/email/mapEmbedUrl = ''`, `BLOG_CONFIG.baseUrl = ''` — and every UI path renders an honest "not set yet" note instead of a dead link when they are empty (`renderPaymentOptions`, `renderContact`, `renderMap`, checkout `waNote`, enquiry `sendLinks`).
- **BD phone validation:** shop `validateOrder` and business `validatePhone` both use `/^01[3-9]\d{8}$/` — correct 11-digit BD mobile rule (rejects 010/011/012). Business enquiry phone is correctly optional-but-validated-when-present.
- **Delivery fees:** `deliveryCharge` returns 0 at `subtotal >= 1000`, else 60 (Dhaka) / 120 (outside) — matches the spec including the exactly-1000 boundary; `cartTotal`/`renderOrderSummary` reuse it.
- **Order IDs:** `ORD-YYYYMMDD-XXXX` / `BK-` / `ENQ-` formats are as specified (uniqueness gap is L1).
- **Blog XSS escaping:** `esc()` escapes `& < > " '` everywhere owner content is rendered (`postCardHtml`, `renderPostDetail`, `renderComments`, `renderEditorList`); titles use `textContent`. The shipped RSS escapes via `escapeBlogXml`/`escapeXmlText` in both the template and the deployer.
- **Blog slug stability:** `updatePost` keeps the original slug (good — links/bookmarks survive edits); `uniqueSlug` suffixes duplicates (`slug-2`, …).
- **RSS/sitemap session scoping (R1 S04 F-05 fix present):** `sessionPublicPathForDir` derives `/projects/<session>` and both `generateSiteSeoFiles` and `generateBlogRssFeed` use it — no site-root URLs.
- **RSS dedupe (R4 S06 F-11 fix present):** `generateBlogRssFeed` dedupes posts by slug, first wins.
- **Template file order:** `SHOP_FILES`, `BLOG_FILES`, `BUSINESS_FILES`, `GALLERY_FILES` all list `index.html` last, as `templates.ts` requires; every multi-page head carries title + description + OG tags and links its shared `.js`/`.css` with `./` paths.
- **Business slot rules (except H3):** closed weekday has no slots, taken slots are excluded, past dates are rejected, cancel frees the slot, and `rescheduleBooking` correctly exempts the booking's own slot (a fix the code comments call out).
- **Media library:** no invented testimonial quotes (explicit honest-empty pattern), video facade does nothing on empty `data-video-id`, every gallery `<img>` carries srcset + width/height + loading + decoding + Bengali alt, lightbox has focus trap / Esc / arrow keys / focus return, and the `<noscript>` fallback lists the same photos.
- **No regression found in the recent merges:** nothing in 043f127 / 5061437 / 723aa3d / 6d305fb as visible in these six files reintroduces a 4x-audit finding — I could not diff the merges themselves in this read-only slice (no git), so this is "no regression visible in the current code", not a merge-by-merge proof.

## Could not verify (needs a run / a live check, not a read)

- Whether the `POST /api/tools/file-write` path actually runs `deployHtmlFile` (with a base URL) when a template is applied — these six files show the deployer side only; if file-write writes raw files, templates get no PWA injection, no sitemap and no RSS rewrite at all.
- Whether `generateSiteSeoFiles`/`generateBlogRssFeed` ever run with a real base URL in production (`RENDER_EXTERNAL_URL` / `SITE_URL` / `PUBLIC_URL` / `options.baseUrl`) — without one, no sitemap/robots/RSS-absolute-feed is ever generated for a deployed site.
- Gallery Unsplash URLs returning HTTP 200 today (L11), and the 360px / no-horizontal-overflow behaviour of any template (code is mobile-first by inspection, but layout needs a render check).
- Runtime behaviour of the shop/blog/business JS (cart persistence across refresh, slot picker wiring, comment submit) — the code reads correctly, but I ran nothing in this slice.
