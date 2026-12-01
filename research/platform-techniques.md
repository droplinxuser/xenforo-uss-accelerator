## Platform techniques for SPA-like navigation on a server-rendered XenForo 2.3: survey, December 2026

Scope: how modern browser features and the main "HTML-over-the-wire" libraries compare with the USS Accelerator Feature B design. That design is a `_ussSpa=1` fetch rendered by a custom `ussspa` response type, which swaps `.p-body-inner`. Guest replies are cached by nginx under their own key. Member replies are not cached. Centrifugo keeps a WebSocket open for members.

### 0. Two things found in XenForo's own source that change the plan

1. **XF 2.3 already handles speculative requests.** `src/XF/Http/Request.php::isPrefetch()` (around line 2111 in the local 2.3 tree) returns true when `Sec-Purpose` contains `prefetch` or `prerender`, and also for the legacy headers `X-Moz`, `X-Purpose` and `Purpose: prefetch`. Its callers are:
   * `Mvc/Controller.php::isContentViewCounted()`: no view count.
   * `Pub/Controller/AbstractController.php` (around line 130): no session activity update.
   * `Pub/Controller/ThreadController.php` (around line 178): no `markThreadReadByVisitor`.
   * `Repository/UserAlertRepository.php` (lines 590, 662, 783): no alert read-marking.

   So a Speculation Rules prefetch or prerender has no side effects in core XF. **The pitfall:** the browser then *uses* that response for the real navigation, and nothing is recorded. Threads stay unread for members, alerts are not marked read, view counts are lost, and "who's online" is stale. The same problem applies to B2.1 (hover prefetch with the server skipping `logThreadView`): a prefetched fragment that the user then opens must still mark the thread read. Every design below needs a **"consumed" beacon**, a small POST that replays mark-read, view count and activity when a speculated or warm-cached page is actually shown.
2. **`fetch()` cannot send `Sec-Purpose`.** All `Sec-*` names are forbidden request headers, which the browser silently drops ([MDN](https://developer.mozilla.org/en-US/docs/Glossary/Forbidden_request_header)). B2.1 says "Send `Sec-Purpose: prefetch`". That cannot work from JS. Options:
   * send a custom header (`X-USS-Purpose: prefetch`) and map it onto `HTTP_SEC_PURPOSE` in the early listener; or
   * add a query flag. Do not do this for guests: a different URI would split the nginx cache key.

   A header does not affect nginx keying, so a guest cache hit is unaffected.
3. XF's default `Cache-control: private, no-cache, max-age=0` (`App.php::complete`, around line 2522) is **not** `no-store`, so XF pages can enter bfcache. Keep it that way. Never emit `no-store` on member pages "for safety".

### 1. Speculation Rules API (prefetch / prerender)

**What it is.** A `<script type="speculationrules">` block, or a `Speculation-Rules: "<url>"` response header pointing to `application/speculationrules+json`, tells the browser to prefetch the document or fully prerender it in a hidden page.

**Mechanics** ([Chrome: prerender pages](https://developer.chrome.com/docs/web-platform/prerender-pages), [improvements](https://developer.chrome.com/blog/speculation-rules-improvements)):
* **List rules** name specific URLs. **Document rules** use `where` with `href_matches` (URL Pattern), `selector_matches` (CSS), and `and` / `not` / `or`. `source` has been optional since Chrome 121/122.
* **Eagerness:**
  * `conservative`: pointer/touch down. This is the default for document rules.
  * `moderate`: desktop hover of 200 ms or pointerdown; on mobile, a viewport heuristic about 500 ms after scrolling stops (since August 2025).
  * `eager`: 10 ms hover on desktop; 50 ms in-viewport on mobile. Before Chrome 143 it behaved like `immediate`.
  * `immediate`: as soon as the rules are parsed. This is the default for list rules.
* **Chrome limits:**
  * immediate: 50 prefetch / 10 prerender.
  * eager/moderate on desktop: 2 / 2 (FIFO).
  * eager/moderate on mobile: 6 prefetch (Chrome 150) / 2 prerender.
  * conservative: 2 / 2.
* **Request headers:** `Sec-Purpose: prefetch` or `prefetch;prerender`. `tag` values arrive in `Sec-Speculation-Tags` (Chrome 136).
* **When speculation is skipped:** Save-Data, energy saver, memory pressure, "Preload pages" turned off, background tabs.
* **Results that are not used:** a non-2xx final response cancels a prerender and discards a prefetch. 204/205 are valid for prefetch only.
* **Cancelling:** `Clear-Site-Data: "prefetchCache", "prerenderCache"` cancels outstanding speculations. Use it on login, logout and other state changes.
* **`No-Vary-Search` / `expects_no_vary_search`:** lets the browser reuse a prefetch across query parameters that do not matter (for example `utm_*`).
* **Subresources:** cacheable subresources fetched during speculation go into the HTTP cache, so speculation that is never used still warms CSS and JS.
* **Inside a prerendered page:** use `document.prerendering`, the `prerenderingchange` event and `activationStart > 0` to tell a prerender from a normal load. GA and GPT already wait for activation. Custom analytics and ad code must do the same.
* **Support:** Chromium 109+ (prerender), 121+ (eagerness, header). The Chrome page lists Safari 27.3 with prerender, eagerness and the header, and Firefox in Technology Preview only. Treat anything outside Chromium as "verify before relying on it".
* **Experimental:** `prerender_until_script` (origin trial since January 2026) prerenders until the first script runs. That is a middle ground for script-heavy pages like XF.

**Cookies and session.** Same-origin speculations carry cookies, so a member prefetch is a full authenticated PHP render. That is CPU spent on pages that may never be viewed, which is exactly the cost Feature A is trying to remove. Cross-site prefetches only happen when no cookies exist for that site. Prerender is same-origin unless the target sends `Supports-Loading-Mode: credentialed-prerender`.

**Server CPU and nginx guest cache.**
* Guests: a speculation is a normal GET to the same URL, so it is served from nginx's guest cache at near-zero PHP cost. `moderate`, or even `eager` on desktop, is cheap.
* Members: every abandoned speculation is one wasted render.
  * `conservative` wastes almost nothing (pointerdown is followed by a click about 95%+ of the time) and gains roughly the 80-150 ms between mousedown and mouseup.
  * instant.page's own figure for a 65 ms hover is about one click in two. At 200 ms (`moderate`) the waste is lower but still substantial. That could mean +30-60% PHP renders for members.
* Load shedding: nginx can turn member speculations into `503` (`$http_sec_purpose` matches `prefetch` and the session cookie is present) under load or by schedule. Chrome silently discards the failure and the real click fetches normally. Cloudflare's own Speed Brain uses the same trick.

**Cloudflare `Speculation-Rules` header seen on a XenForo site.** This is Speed Brain ([docs](https://developers.cloudflare.com/speed/optimization/content/speed-brain/), [blog](https://blog.cloudflare.com/introducing-speed-brain/)):
* Rules are `prefetch`, `href_matches: "/*"`, `eagerness: conservative`.
* Prefetches are served **only from Cloudflare's edge cache**. On a miss Cloudflare returns 503 and the request "never reaches origin".
* XF HTML is normally not edge-cached (`private, no-cache`), so on XF Speed Brain is almost always a 503 no-op. It costs nothing and gains nothing.
* Cloudflare does not override an origin-sent `Speculation-Rules` header. If the add-on emits its own header or inline rules, ours take effect.
* Requirements and limits: Chromium 121+, conflicts with `strict-dynamic`/nonce CSPs, enabled by default on Free plans. The fleet's zones probably have it on. This is worth checking, not alarming.

**XenForo community.** The suggestion thread "Integrate Speculation Rules API" (xenforo.com/community/threads/236607) returned 403 to the fetcher. According to search snippets, replies worry about read marking, view counts and stale data. Point 0.1 shows XF core already suppresses those side effects. What is missing is the replay on activation.

**WordPress precedent.** WordPress 6.8 core ([make.wordpress.org](https://make.wordpress.org/core/2025/03/06/speculative-loading-in-6-8/)) ships `prefetch` + `conservative` by default:
* **disabled for logged-in users**;
* URLs with query strings excluded;
* `no-prefetch` / `no-prerender` CSS classes;
* `immediate` disallowed.

This matches our CPU stance: speculate freely where a cache absorbs it, sparingly where PHP renders.

**Fit with the fragment SPA.** The two conflict on the same link. A speculation fetches the *full HTML URL*, while the SPA click fetches `?_ussSpa=1`, so the speculation is wasted. A browser prefetch can also only be consumed by a real navigation, never by `fetch()`. Either exclude SPA-handled links from document rules (`not: {selector_matches: "[data-uss-spa]"}`, or an attribute set on `<html>` when the SPA is active), or use Speculation Rules only where the SPA is off (Firefox fallback, excluded routes, SPA set to "members only").

### 2. View Transitions

* **Same-document:** `document.startViewTransition(() => swap())` snapshots the old frame, runs the DOM swap while rendering is suppressed, then cross-fades or morphs elements with a shared `view-transition-name`. Chrome 111 and Safari 18. Firefox shipped same-document transitions in late 2025 (v144, from memory; verify). For the SPA, wrap the `.p-body-inner` swap in this when available and `prefers-reduced-motion` is not set. Give persistent chrome stable names (`.p-header`, `.p-nav`, `.p-navSticky`) so they do not flash. Cost: nothing on the server, a little GPU on the client.
* **Cross-document (MPA)** ([Chrome docs](https://developer.chrome.com/docs/web-platform/view-transitions/cross-document)):
  * **Opt-in:** both pages declare `@view-transition { navigation: auto; }`. Same origin only, no cross-origin redirects in between.
  * **What triggers it:** link and script navigations and back/forward. Address-bar navigations, bookmarks and reloads do not.
  * **Timeout:** skipped if the navigation takes more than 4 s.
  * **Events:** `pageswap` (old page) and `pagereveal` (new page; register it in a parser-blocking head script). `navigation.activation` exposes from/to entries and the navigation type, so back navigations can animate differently. Set types with `:active-view-transition-type()`. `<link rel="expect" blocking="render" href="#id">` holds the first paint until an element is parsed (use sparingly; it hurts LCP).
  * **Support:** Chrome 126, Safari 18.2, Firefox 162.
  * **For XF:** a pure-CSS change in `extra.less` gives every full navigation a cross-fade, and with prerender the result looks like an app. No server cost, works unchanged with nginx caching. Pitfall: CLS-heavy pages (late ads) animate badly. Keep the default to a short root cross-fade and name only the header and nav.

### 3. Navigation API

`navigation.addEventListener('navigate', e => e.intercept({handler, scroll, focusReset}))` converts any same-document-eligible navigation into an SPA navigation. That covers links, **GET form submissions**, `location.assign` and back/forward between entries this document created. It reached **Baseline Newly Available in January 2026**: Chrome/Edge 102+, Firefox 147, Safari 26.2 ([web.dev](https://web.dev/blog/baseline-navigation-api), [MDN](https://developer.mozilla.org/en-US/docs/Web/API/Navigation_API)).

What it gives over the hand-rolled click delegate plus `XF.History`:
* one event for clicks, forms and traversals;
* `e.canIntercept`, which is false for cross-origin and some traversals;
* `e.signal`, which aborts when superseded (gives "newest navigation wins" for free);
* `e.downloadRequest` and `e.hashChange` to skip;
* the browser's own loading UI (stop button and spinner stay live) and `navigation.transition.finished`;
* scroll restoration via `scroll: 'after-transition'` or a manual `e.scroll()`;
* focus reset for accessibility;
* per-entry state in `navigation.currentEntry.getState()`, which replaces the scroll Map.

Caveats:
* `navigate` does not fire for the initial load.
* Traversal to entries from other documents cannot be intercepted.
* XF's own `XF.History` wraps `history.pushState`. Choose one owner: Navigation API when `'navigation' in window`, otherwise the current path.
* Respect `e.userInitiated` and `e.sourceElement` to keep the exclusion rules (`data-xf-click`, `target`, `download`).

### 4. bfcache

Back/forward restoring the frozen page is the fastest "navigation" there is ([web.dev/bfcache](https://web.dev/articles/bfcache)). It works in all engines.

Blockers:
* `unload` listeners. Chrome no longer fires them except on iOS. Firefox desktop treats them as disqualifying. Use `pagehide`, or `Permissions-Policy: unload=()` in Chromium.
* `Cache-Control: no-store` on the main resource. Chrome has a staged change ([bfcache-ccns](https://developer.chrome.com/docs/web-platform/bfcache-ccns)) that allows it unless cookies changed, with a 3-minute TTL. General availability is unconfirmed.
* In-flight fetch/XHR.
* Open IndexedDB transactions.
* Open WebSocket/WebRTC connections. Chrome 149+ and Safari no longer block on WebSockets. Firefox still does.

For us:
* (a) Centrifugo should close on `pagehide` (when `persisted`) or on `freeze`, and reconnect on `pageshow` when `persisted`, then resync counts.
* (b) The SPA must abort in-flight warm fetches on `pagehide`.
* (c) XF already uses `beforeunload` only when the PWA service worker is running (`core.js` around line 8923). `beforeunload` does not disqualify a page in modern browsers, but XF's draft and unsaved-form `beforeunload` should be attached only while dirty.
* (d) On `pageshow.persisted` for members, refresh the badge counts. Feature C push does this naturally after reconnect.

Test with DevTools → Application → Back-forward cache, and with `PerformanceNavigationTiming.notRestoredReasons` in the field.

For the fragment SPA, bfcache matters only on exit and re-entry (leaving the site and coming back). Within the SPA, back/forward is served by its own LRU.

### 5. Libraries

**instant.page.** About 1 KB. It prefetches the HTML on a 65 ms hover (the site estimates about a 50% click probability) or on `touchstart`. Options are mousedown-only (0 waste, about 80 ms gain) or viewport mode. It respects Save-Data. ([instant.page](https://instant.page/)) Takeaways: the delay and intensity matrix, and a per-link opt-out attribute.

**quicklink** (GoogleChromeLabs). Viewport prefetch via IntersectionObserver + `requestIdleCallback`, with throttling and an `ignores` list. Newer versions can emit Speculation Rules prerender (from memory; verify in the repo). Viewport prefetch on a forum index of 50-100 thread links is a CPU bomb for members. Acceptable for guests only if every target is nginx-cached, and still a bandwidth cost.

**Hotwire Turbo Drive** ([drive](https://turbo.hotwired.dev/handbook/drive), [building](https://turbo.hotwired.dev/handbook/building)):
* **Request and render:** fetches the full HTML, replaces `<body>`, merges `<head>` (new assets appended; `data-turbo-track="reload"` forces a full load when a fingerprinted asset changes; `"dynamic"` removes stale styles).
* **Visit types:** advance (push), replace, restore.
* **Snapshot cache:** `cloneNode(true)` of the page before leaving. Restore visits render from it without the network. Application visits show it as a *preview* while fetching fresh content (`data-turbo-preview` on `<html>`).
* **Cache controls:** `turbo-cache-control` meta (`no-preview` / `no-cache`), `data-turbo-temporary` (strip flashes before caching), `turbo:before-cache` cleanup.
* **`data-turbo-permanent`:** elements matched by id keep their DOM and listeners across visits.
* **Scripts:** head scripts are loaded once. Body scripts are re-evaluated on every render. `data-turbo-eval="false"` opts out. Transforms run on `turbo:load` must be idempotent.
* **Progress bar:** shown only after 500 ms; `aria-busy` is set on `<html>`.
* **Prefetch:** on a 100 ms hover, on by default since Turbo 8 (InstantClick lineage). Can be disabled per link or by meta tag.
* **Forms:** must answer with 303 (success) or 422 (validation).
* **View transitions:** opt in via a meta tag. `data-turbo-visit-direction` (forward/back) is exposed for CSS.

Transferable: the preview-then-refresh model, temporary and permanent markers, the progress delay, asset-change detection, and direction attributes. Not transferable: whole-body replacement (it would re-run XF's notices, nav and offcanvas setup) and the 303/422 convention (XF returns JSON redirects).

**htmx `hx-boost`** ([attr](https://htmx.org/attributes/hx-boost/), [docs](https://htmx.org/docs/)):
* Boosts links and forms to AJAX, swaps `body` innerHTML and pushes the URL.
* Request headers: `HX-Request` and `HX-Boosted`.
* History snapshots go in **localStorage** (`historyCacheSize` 10). `hx-history="false"` keeps sensitive pages out of it. On a miss it sends `HX-History-Restore-Request` or does a full refresh (`refreshOnHistoryMiss`). "Every pushed URL must return a full page."
* Explicit cache guidance: if a header changes the response, send `Vary: HX-Request`, or use a cache-buster parameter.

The design's query-parameter key already avoids the shared-cache poisoning htmx warns about. Never key the fragment on a header that nginx ignores. Snapshots of member pages (conversations) must never go to localStorage. Keep the LRU in memory only.

**Swup** ([how it works](https://swup.js.org/getting-started/how-it-works/), [options](https://swup.js.org/options/)):
* Replaces configurable `containers` (default `#swup`). Waits for CSS/JS animations or native View Transitions (`native: true`).
* Sends `X-Requested-With: swup` plus `Accept: text/html`. Keeps an in-memory `cache`.
* `resolveUrl` treats several URLs as one resource.
* `animateHistoryBrowsing` is false by default because animating back/forward breaks native scroll restoration.
* Head, Scripts, Preload and Scroll plugins.

Transferable: `resolveUrl` (canonical URL normalisation, B2.3), "do not animate traversals", and container lists for the sub-nav.

### 6. Strategy comparison for XenForo

| | Fragment SPA (current B/B2) | MPA + Speculation Rules + cross-doc VT + bfcache |
|---|---|---|
| Per-click bytes and CPU on client | Small JSON; no CSS/JS re-parse; persistent JS heap | Full HTML; CSS and JS come from the HTTP cache but every page re-parses and re-executes XF core JS |
| Perceived speed | Fast in every engine; with warm prefetch about the same as prerender | Instant on Chromium (and Safari, if confirmed) with prerender; plain MPA elsewhere |
| Server CPU, guests | Separate nginx key (`?_ussSpa=1`), so a second cache entry per URL (lower hit rate, double warm-up) | Same URL as the full page, so a single cache entry and best hit rate |
| Server CPU, members | One render per click; hover prefetch (B2.1) adds waste unless mousedown-only | Same; `moderate`/prerender adds waste; `conservative` is about free |
| JS lifecycle risk | High: XF widgets, ads, editors, third-party add-ons expect `DOMContentLoaded`; needs the late-listener patch, CSS order fixes, menu cleanup, `reloadAfter` | None: every page is a real page |
| Centrifugo | One socket per tab across navigations (big win: no reconnect storm, no token re-issue) | Reconnect on every navigation unless deferred; bfcache needs close/reopen in Firefox |
| a11y / history / scroll | Must be built (focus h1, scroll Map), or use the Navigation API | Native |
| Prefetch side effects | Needs a custom purpose header and a consumed beacon | XF core already suppresses them; needs an activation beacon |
| Add-on compatibility | Every third-party add-on's JS is a risk; needs deny-lists and `forceFull` | Full |

**Assessment.** The MPA route is the lower-risk, cache-friendlier baseline. It is mostly configuration:
* a Speculation Rules block (guests `moderate` prefetch or prerender; members `conservative` prefetch);
* `@view-transition`;
* bfcache hygiene;
* an activation beacon.

It also improves the site even where the SPA falls back.

The fragment SPA's distinctive gains are (1) the persistent Centrifugo socket and JS heap, (2) the smaller payload on slow mobile networks, which matters for the East African audience on metered data where re-downloading ~60-150 KB of HTML per click adds up, and (3) consistent behaviour in Firefox and Safari.

Recommended layering:
* Ship the MPA enhancements first, as independent options. They are useful now and serve as the SPA's fallback path.
* Keep the SPA for the members-on-mobile case where the socket and bytes matter.
* Use the Navigation API and same-document view transitions inside it.
* Never let both mechanisms speculate on the same link.
* Gate every new feature through the existing A/B benchmark rule on Intel and AMD before it is on by default, measuring member PHP renders per real navigation as the CPU metric.

### Sources
* Chrome, [Prerender pages](https://developer.chrome.com/docs/web-platform/prerender-pages)
* Chrome, [Implementing speculation rules on complex sites](https://developer.chrome.com/docs/web-platform/implementing-speculation-rules)
* Chrome, [Speculation rules improvements](https://developer.chrome.com/blog/speculation-rules-improvements)
* Chrome, [Cross-document view transitions](https://developer.chrome.com/docs/web-platform/view-transitions/cross-document)
* Chrome, [bfcache and Cache-Control: no-store](https://developer.chrome.com/docs/web-platform/bfcache-ccns)
* web.dev, [bfcache](https://web.dev/articles/bfcache)
* web.dev, [Navigation API Baseline](https://web.dev/blog/baseline-navigation-api)
* MDN, [Navigation API](https://developer.mozilla.org/en-US/docs/Web/API/Navigation_API)
* MDN, [Forbidden request header](https://developer.mozilla.org/en-US/docs/Glossary/Forbidden_request_header)
* Cloudflare, [Speed Brain docs](https://developers.cloudflare.com/speed/optimization/content/speed-brain/)
* Cloudflare, [Introducing Speed Brain](https://blog.cloudflare.com/introducing-speed-brain/)
* WordPress, [Speculative loading in 6.8](https://make.wordpress.org/core/2025/03/06/speculative-loading-in-6-8/)
* [instant.page](https://instant.page/)
* Turbo, [Drive](https://turbo.hotwired.dev/handbook/drive) and [Building](https://turbo.hotwired.dev/handbook/building)
* htmx, [hx-boost](https://htmx.org/attributes/hx-boost/) and [docs](https://htmx.org/docs/)
* Swup, [How it works](https://swup.js.org/getting-started/how-it-works/) and [Options](https://swup.js.org/options/)
* XenForo, [Integrate Speculation Rules API](https://xenforo.com/community/threads/integrate-speculation-rules-api.236607/) (403 to the fetcher; summarised from search snippets)
* XF 2.3 source in the local scratch copy (`src/XF/Http/Request.php` isPrefetch, `Mvc/Controller.php`, `Pub/Controller/AbstractController.php`, `Pub/Controller/ThreadController.php`, `Repository/UserAlertRepository.php`, `App.php::complete`, `js/xf/core.js`)

## IDEAS
- **Replace the impossible 'Sec-Purpose' fetch header in B2.1 with X-USS-Purpose: prefetch, mapped server-side to HTTP_SEC_PURPOSE** [MDN forbidden request headers (all Sec-* names are dropped by fetch); XF 2.3 src/XF/Http/Request.php::isPrefetch()] spa.js warm fetches send X-USS-Purpose: prefetch. The early listener copies it into $_SERVER['HTTP_SEC_PURPOSE'] before routing, so core XF skips view counts, session activity, thread read marking and alert read marking through its existing isPrefetch() checks. nginx does not key on the header, so guest cache hits are unchanged. (fit: Direct fix to the B2 design. Without it the server never sees the prefetch flag.)
- **'Consumed' beacon to replay side effects when a speculated or warm-cached page is actually shown** [XF ThreadController.php ~178 and UserAlertRepository.php 590/662/783 skip markThreadRead and alert marking when isPrefetch(); Chrome docs on document.prerendering, prerenderingchange and activationStart] When the SPA displays a fragment fetched as a prefetch, or a full page activates from prerender or speculation prefetch (activationStart>0 or deliveryType navigational-prefetch), send a sendBeacon POST (thread id, last shown post date, content ids) to a tiny XF action. That action runs markThreadReadByVisitor, markUserAlertsReadForContent, view counting (through A2 deferral) and the A3-throttled activity update. (fit: Required for both strategies. Otherwise members see threads stay unread after a prefetched open. It is cheap: one small authenticated write, no render.)
- **Speculation Rules split by visitor class: guests moderate (or prerender), members conservative prefetch only** [Chrome prerender-pages eagerness and limits table; WordPress 6.8 core defaults (conservative, disabled for logged-in users)] Emit an inline <script type=speculationrules> document rule: href_matches '/*', with not-clauses for /logout, /login, /account, /conversations, /misc/, POST-ish and token URLs, editor pages and [data-xf-click] links. Use eagerness 'moderate' when the visitor is a guest (served by the nginx cache, near-zero PHP) and 'conservative' for members (pointerdown to click, little waste). Tag rules with 'tag' so Sec-Speculation-Tags identifies them in logs. Guest-neutral template output keeps the guest page cacheable. (fit: Works on any XF page with zero JS-lifecycle risk. Must exclude links the fragment SPA intercepts, otherwise the full-HTML speculation is wasted.)
- **nginx load-shedding of member speculations via Sec-Purpose** [Chrome docs (non-2xx speculations are silently discarded); Cloudflare Speed Brain returns 503 for prefetch cache misses] In the generated nginx config: when $http_sec_purpose matches 'prefetch' (or X-USS-Purpose) and the XF session cookie is present and a load flag or map is set, return 503 without reaching PHP-FPM. The browser discards the failed speculation and the real click fetches normally. (fit: A safety valve that fits the nginx-generating setup script. It caps speculative member CPU during traffic peaks.)
- **Clear-Site-Data prefetchCache/prerenderCache on login, logout and post submit** [Chrome prerender-pages and implementing-speculation-rules docs] Add Clear-Site-Data: "prefetchCache", "prerenderCache" to XF's login, logout, style or language change and post-reply responses. Outstanding speculations made under the old state are cancelled. The SPA should also clear its own fragment LRU on the same events. (fit: Prevents stale or wrong-user pages after auth changes. Tiny server change.)
- **Cross-document View Transitions via CSS only** [Chrome cross-document view transitions docs (Chrome 126, Safari 18.2, Firefox 162)] Add @view-transition { navigation: auto; } to extra.less behind an option. Give .p-header, .p-nav and .p-navSticky stable view-transition-name values so chrome does not flash. Use a short root cross-fade, disabled under prefers-reduced-motion. Optionally use navigation.activation.navigationType in pagereveal to slide differently on back. (fit: No server cost, unaffected by nginx caching, and also the fallback look when the SPA does a full load. Avoid blocking=render (hurts LCP).)
- **Same-document view transition around the SPA swap** [View Transitions API (document.startViewTransition); Swup native option; Turbo view-transition meta] if (document.startViewTransition && !reducedMotion) document.startViewTransition(() => swapFrame()). Persistent header and nav carry view-transition-name so only the body animates. Skip on back/forward (Swup's animateHistoryBrowsing=false rationale: it breaks scroll restoration). (fit: Client-only polish; pairs with the existing swap code.)
- **Use the Navigation API as the SPA's router when available, XF.History otherwise** [web.dev Baseline Navigation API (Jan 2026: Chrome 102, Firefox 147, Safari 26.2); MDN NavigateEvent] navigation.addEventListener('navigate', e => { if (!e.canIntercept || e.hashChange || e.downloadRequest || excluded(e)) return; e.intercept({ scroll: 'manual', focusReset: 'after-transition', handler: () => loadFrame(e.destination.url, e.signal) }) }). This gives one path for clicks, GET forms and traversals, abort on supersede via e.signal, native loading UI, and per-entry state for scroll. (fit: Replaces much of the custom click delegate, scroll Map and AbortController plumbing. Must take sole ownership of history (do not mix with XF.History pushState).)
- **Make XF pages bfcache-clean and keep Centrifugo bfcache-friendly** [web.dev bfcache (Chrome 149+ and Safari no longer block on WebSockets; Firefox does; unload disqualifies); XF App.php::complete sends private, no-cache (not no-store)] Never emit no-store on pages. Close the Centrifugo socket on pagehide when persisted (or on freeze) and reconnect and resync counts on pageshow when persisted. Abort in-flight SPA warm fetches on pagehide. Attach draft beforeunload only while dirty. Add a CI check against 'unload' listeners. Monitor with notRestoredReasons. (fit: Free speed for leaving and returning to the site. Required for Firefox users once realtime.js is on.)
- **Defer realtime connect and ad or analytics code until a prerendered page activates** [Chrome implementing-speculation-rules (delay analytics, ads and non-essential JS until activation)] In realtime.js and ussAccSpaPageChangeJs hooks: if (document.prerendering) wait for the prerenderingchange event before opening the Centrifugo connection, firing page_view or refreshing ads. (fit: Avoids Centrifugo connection churn and inflated ad or analytics counts from prerenders that are never activated.)
- **Progress indicator only after a delay, aria-busy on <html>** [Turbo Drive progress bar (500 ms default delay, aria-busy)] Start a timer at navigation start and show XF.ActionIndicator only if the fetch is still pending after about 300-500 ms. Set aria-busy=true on <html> for the duration. (fit: Removes flicker on fast cached guest fragments and improves accessibility. Client-only.)
- **Turbo-style temporary and permanent markers for the swap** [Turbo data-turbo-temporary, data-turbo-permanent, turbo:before-cache] Elements with data-uss-temporary (flash messages, open menus, inline-mod bars) are removed before a frame is stored in the LRU. Elements with id plus data-uss-permanent (e.g. a media player or chat box inside .p-body-inner) are carried over by id instead of being re-rendered. (fit: Generalises the B2.11 cleanup and gives other add-ons a declarative hook.)
- **Asset-version guard: full reload when CSS/JS build changed** [Turbo data-turbo-track="reload"] Include XF's js and css cache-buster (the _v / style last_modified) in the uss block. When it differs from the current page's value, do location.assign instead of swapping. (fit: Prevents broken pages right after an add-on upgrade or style edit. Trivial to add to the uss JSON.)
- **Never persist member fragments outside memory; full HTML for any URL hit directly** [htmx history docs (localStorage snapshots, hx-history=false for sensitive pages, every pushed URL must return a full page)] Keep the fragment LRU in memory only (no sessionStorage or localStorage). Exclude /conversations and /account from even the in-memory cache for members. Rely on the _ussSpa param being stripped so pushed URLs are real pages. (fit: Privacy guard consistent with the add-on's data-safety rules. No server cost.)
- **Check Cloudflare Speed Brain on fleet zones** [Cloudflare Speed Brain docs (on by default for Free; prefetch served only from edge cache, 503 otherwise; origin Speculation-Rules header not overridden)] XF HTML is not edge-cached, so Speed Brain prefetches are 503 no-ops. Either leave it on (harmless) or turn it off to cut noise. Once the add-on emits its own rules, Cloudflare's header is suppressed automatically. (fit: Explains the Speculation-Rules header seen on another XenForo site. No origin CPU impact either way.)
- **No-Vary-Search for tracking params** [Chrome docs on No-Vary-Search and expects_no_vary_search] Send No-Vary-Search: params=("utm_source" "utm_medium" "utm_campaign" "fbclid") on public pages, and mirror the same normalisation in the nginx cache key, so speculations and cache entries are shared across tracking variants. (fit: Small gain in guest cache hit rate and speculation reuse. Cache-key change must be benchmarked.)
