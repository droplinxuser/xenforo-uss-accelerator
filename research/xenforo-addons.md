## XenForo-ecosystem SPA / PJAX / prefetch survey (2026-12-02)

**Access note:** xenforo.com/community sits behind a Cloudflare "Performing security verification" challenge. WebFetch and curl got HTTP 403, and the browser pane got stuck on "Just a moment...". I did not try to solve the challenge, and a third-party reader-proxy attempt was refused by the permission classifier. The Wayback Machine has only some resource pages (Shinka has one; the SPA and Speculation Rules threads have none). So the XenForo-forum findings below come from search-engine snippets of those threads plus primary sources off xenforo.com: GitHub source, vendor stores and Packagist. Where a claim rests on a snippet I say so. dragonbyte-tech and teslacloud loaded directly. devsell.io did not resolve.

### Bottom line
Apart from XenHired's commercial "XenForo SPA" (already known: niketalk.com, vsbattles.com), I found **no public, maintained add-on, theme or live forum that does whole-site SPA/PJAX navigation on XF 2.x**. I also found no XF add-on for Turbo, Swup, Barba, htmx, instant.page, quicklink or Speculation Rules. What exists falls into five narrower groups:
1. AJAX pagination (Shinka, TeslaCloud).
2. Infinite scroll (MC Infinite Scroll, [021] Unlimited Scroll).
3. Real-time push and live threads (021 WebSockets family, DCom Live Content, MMO Live Threads, sonnb Live Thread).
4. Pure-CSS cross-document View Transitions in a style (nixfifty.com style).
5. Asset preload/preconnect (OzzModz XFOptimize, now deleted).

XenForo staff have never shipped or announced SPA navigation. The core's 2.3 direction is to make full page loads cheaper.

---

### 1. [Shinka] AJAX Paging (XF 2.0, unmaintained, MIT)
- Resource: https://xenforo.com/community/resources/shinka-ajax-paging.5797/ (archived copy: http://web.archive.org/web/20250907182803/https://xenforo.com/community/resources/shinka-ajax-paging.5797/). Marked "Unmaintained", 1.0.0 Beta 5, last update Dec 19 2017, 182 downloads, one 5-star review.
- Source: https://github.com/ShinkaDev/xf2-ajax-paging. Main file `upload/js/shinka/ajaxpaging/paging.js`, permalink at commit cf6d7ff: https://github.com/ShinkaDev/xf2-ajax-paging/blob/cf6d7ff55b727caa78114b04510b50c2b9d5b8ad/upload/js/shinka/ajaxpaging/paging.js
- **Mechanism:**
  - About 45 template modifications (for example `thread_view`) add `data-xf-init="ajax-page"`, `data-page` and `data-replace=".block-outer, .block-container.lbContainer"` to the list block.
  - The handler (`XF.Element.newHandler`) binds clicks on `.pageNavWrapper a`, the next/prev jump links and the page-jump overlay.
  - **Request:** `XF.ajax('GET', href)`, i.e. XF's normal JSON XHR with `_xfResponseType=json`, `X-Requested-With` and the token.
  - **Response:** XF's normal `html.content`, inserted via `XF.setupHtmlInsert`. It swaps only the matched selectors (old selector "with" new selector), with a slide animation on `.block-body`.
  - **History:** `history.pushState({page, href})` before the request; `popstate` refetches.
  - **Head:** it rewrites `<title>` by hand. It also rewrites `link rel=canonical/prev/next` from the new pager.
  - Buttons are disabled while a request is in flight, and there is a `submitPending` guard.
  - **Errors:** `errorHtml` opens an overlay. If the replace selector misses, the whole reply is shown in an overlay.
- **Bugs visible in the source:**
  - The title suffix is hard-coded to `" | Xenforo"` instead of the board title.
  - The "next" link is created with `rel="prev"`.
  - Page numbers fall back to scraping link text.
  - A `setTimeout(100)` is used to override XF's PageJump handler.
  - The author writes that the JS should not be copied.
  - It does no scroll management, does not reinitialise third-party JS and does not handle ads.
- **Transfer:** small. Useful lessons are to keep `rel=prev/next` and canonical in sync, to wire the page-jump overlay into the navigator, and to read the page number from data attributes rather than link text.

### 2. [TC] AJAX Paging (TeslaCloud)
- https://teslacloud.net/store/71/ — paid (€5 for 6 months), labelled alpha.
  - Supports XF 2.1/2.2 (no 2.3 listed); released 26–27 Mar 2023.
  - Covers forum nodes, threads, profile posts and ACP template/phrase/log lists.
  - Tested with AMS, XFRM, [TH] Campaigns and [User Profile] Change Log.
  - The mechanism is not documented and there are no reviews.
- **Transfer:** confirms demand for in-thread paging without reloads. A general navigator that catches pager links (ours does) covers this.

### 3. [MC] Infinite Scroll (Matt C., XF 2.3)
- https://xenforo.com/community/resources/mc-infinite-scroll.10073/ and discussion thread https://xenforo.com/community/threads/mc-infinite-scroll.233311/ (snippets only).
- **Scope:** thread lists, threads and `/whats-new/posts`. It removes the bottom pagination and keeps the top one.
- **Behaviour (per update notes):**
  - The load trigger defaults to 85% scroll; there is a separate mobile distance option to deal with long sidebars stacked below the content.
  - Optional page divider; clicking "Page X" in the divider jumps to that page.
  - Option to stop a member's new reply landing in the middle of a thread when more pages remain.
  - Usergroup permission (1.0.3); "pause" does not work with [XB] Forum Content List Tabs.
- **Ads:** between-post ads work only as static banners wrapped in `.infinite-scroll-ad-container`. AdSense between posts does not work (known issue in 1.0.1 notes).
- **History behaviour:** pushState vs replaceState is not documented.

### 4. [021] Unlimited Scroll (deleted)
- Thread: https://xenforo.com/community/threads/021-unlimited-scroll-deleted.174852/ (snippets).
- It had a "Log browser history when next page is loaded" option.
- **Reported problems:** members called the page-counter/history behaviour very annoying and asked admins to disable the add-on. Another admin turned history pushState off because it confused users.
- **Lesson:** do not create history entries for appended content. Use `replaceState`, or nothing.

### 5. Real-time push add-ons (relevant to Feature C)
- **[021] XenForo WebSockets** (thread: https://xenforo.com/community/threads/021-xenforo-websockets-deleted.214140/; vendor docs at devsell.io/xenforo-websockets, which did not resolve).
  - A base add-on that runs the socket infrastructure once, so other add-ons reuse it. Needs XF 2.2+ and PHP 7.4+.
  - Companion add-ons: Real-time Alerts and Real-time Threads. FF Realtime Conversations (https://xenforo.com/community/resources/ff-realtime-conversations.9466/) needs all three.
  - Status: reported deleted from xenforo.com, still sold on the vendor site.
- **Others:** [DCom] Live Content (paid; one user reports live posting not working) and [MMO] Live Threads.
- **Community thread** "Should XenForo switch to Node.js…" (https://xenforo.com/community/threads/should-xenforo-switch-to-node-js-or-similar-for-a-modern-live-responding-interface.234831/, snippet):
  - A reply argues Node is unnecessary.
  - It names Soketi and Centrifugo as the lightest, most stable WebSocket back ends tested.
  - Another reply reports a 25–33% performance loss from live-refresh (polling) pages.
  - This supports our choice of Centrifugo push over polling.

### 6. CSS cross-document View Transitions in an XF 2.3 style
- "XF 2.3 nixfifty.com style" (https://xenforo.com/community/threads/nixfifty-com-style.232408, snippet):
  - Adds `@view-transition { navigation: auto; }` to `extra.less`, inside a media query that skips users who prefer reduced motion.
  - Same idea as Invision's suggestion thread (https://invisioncommunity.com/forums/topic/478883-suggestion-implement-css-view-transitions).
- Earlier member request "View transitions for modern feel" (https://xenforo.com/community/threads/view-transitions-for-modern-feel.217056) asked for this in 2.3. No staff answer was visible.
- **Mechanism:**
  - Both pages must opt in, same-origin only.
  - Chrome/Safari animate full document navigations; Firefox just navigates as usual.
  - Address-bar and bookmark navigations are excluded.
  - See https://developer.chrome.com/docs/web-platform/view-transitions/cross-document and https://developer.mozilla.org/en-US/docs/Web/CSS/@view-transition.
- **Transfer:** high, near zero cost, and works with an nginx full-page cache. It also smooths our full-load fallbacks.
- **Flarum comparison:** the extension `dalez/flarum-view-transition` (https://github.com/zDaleZ/flarum-view-transition, `js/src/forum/hookMithril.js` and `transitionController.js` at 89cac59) does the SPA equivalent:
  - It wraps Mithril's `m.route.set` so only link-initiated route changes run inside `document.startViewTransition()`.
  - Back/forward skips the transition, because the author found popstate broke the transition logic.
  - Redraws are queued until `updateCallbackDone`.

### 7. Speculation Rules / prefetch in the XF world
- **Suggestion "Integrate Speculation Rules API"** (briansol, 24 Mar 2026, https://xenforo.com/community/threads/integrate-speculation-rules-api.236607/; snippets only).
  - Asks core to emit rules that pre-load the likely next page.
  - The visible top reply argues against **prerender** on a state-heavy forum:
    - server-side read marking and view counting fire on load;
    - background renders multiply DB/PHP load;
    - CSRF-token pages are involved;
    - it would be a breaking change for add-ons.
  - That reply partly relies on chatbot output, so treat it as opinion.
  - I could not see any staff reply.
- I found no XF add-on for instant.page, quicklink or Speculation Rules (only WordPress/Drupal ports).
- **[OzzModz] XFOptimize – Minify, Preconnect & Preload** (https://xenforo.com/community/threads/ozzmodz-xfoptimize-minify-preconnect-preload-deleted.200444/) did asset hints only, not navigation, and is now deleted.
- **Transfer:**
  - *Prefetch* (not prerender) of guest pages that nginx already caches is cheap and safe.
  - The risks the thread names (views, read marks, PHP load) are exactly why our design limits member prefetch to mousedown and skips `logThreadView` on `Sec-Purpose: prefetch`.
  - Chrome sends `Sec-Purpose: prefetch` for Speculation Rules prefetches too, so the same server rule covers both.

### 8. What XenForo's own developers have said or done
- **XF 1.5 era** (thread https://xenforo.com/community/threads/ajax-works-but-isnt-putting-out-header-or-breadcrumbs.120262/, snippet): a staff member says XF never returns any "container" data with Ajax/JSON requests.
  - This is why every XF SPA needs its own frame template for breadcrumbs, nav and sidebar. Our B design already does this.
  - A moderator elsewhere, quoting Mike, describes PAGE_CONTAINER as "all the chrome, everything from the breadcrumbs out".
- **"What parts of XenForo are AJAX?"** (https://xenforo.com/community/threads/what-parts-of-xenforo-are-ajax.41499): replies say page-to-page navigation is a full load; speed comes from low query counts and caching.
- **"XenForo & Single-Page Applications (SPAs)"** (AliS, 2017, 48 replies, https://xenforo.com/community/threads/xenforo-single-page-applications-spas.131390/): the visible reply (Sim) calls it a major change that may not fit the product's intent. No staff commitment was visible.
- **XF 2.3 "Boosting performance" announcement** (https://xenforo.com/community/threads/boosting-performance-in-xenforo-2-3.216767/):
  - jQuery dropped (jQuery Slim bundled only to ease migration).
  - Lazy-loaded JS handlers instead of one big core file.
  - Font Awesome subsetting (about 400 KB down to under 40 KB of icons on the forum home page).
  - Refined CSS requests for HTTP/2.
  - Official direction: make the MPA lighter, not move to an SPA.
- **Implication of lazy handlers for an SPA:** swapped fragments may contain `data-xf-init` handlers whose code is not loaded yet. `XF.activate` on inserted HTML must trigger the lazy loader, and the swap should wait for it before firing "navigated".
- I found no statement from Kier, Mike, Chris D or Jeremy P promising SPA/PJAX for core.
- Related ideas were closed as "not planned" for other features: push providers, sidebar/sideNav consistency.

### 9. Other ecosystem items checked (not SPA)
- [XB]/[OzzModz] Forum Content List Tabs: added "ajax page navigation" inside its tab widget. https://xenforo.com/community/resources/xb-forum-content-list-tabs.8885/updates
- AddonsLab Thread Filter: "Auto Reload" AJAX list refresh, with the vendor warning of much higher server load on big forums.
- [TH] Thread Navigation: next/prev thread with hover preview; deleted.
- DragonByte "AJAX Threads": the listing found is vBulletin-only legacy (https://www.dragonbyte-tech.com/store/ajax-threads.213).
- XenSocial: feed layout with in-place "read more"; explicitly does not change XF architecture.
- **Vendors with nothing found:** ThemeHouse, Pixel Exit, Audentio, XenGenTr/XenTR, BRivium, AddonFlare, Siropu, DragonByte (XF2).
- **Searches with no XF hits:** XenForo plus Turbo / InstantClick / Swup / Barba / htmx / pjax; GitHub repository search for xenforo + pjax/spa/turbo/prefetch/instant.
- **Reddit:** no XenForo-SPA threads surfaced.

### Recurring problems reported across these add-ons (design checklist)
1. **History pollution from appended content.** Two infinite-scroll add-ons got complaints.
2. **Ads.** AdSense does not refresh or count in swapped or appended content; the only fallback is static banners in a known wrapper class. Discourse threads report the same about AdSense on virtual pageviews.
3. **Analytics.** GA4 enhanced measurement auto-counts pushState/replaceState, and GTM history triggers can double-count page views.
4. **Head drift.** Titles, canonical and prev/next go stale when only part of the page is swapped (Shinka needed manual fixes and still got them wrong).
5. **Handler/overlay conflicts.** Seen with the page-jump overlay and with XF core handlers.
6. **Server load** from auto-refresh, prerender or hover prefetch for logged-in users.

## IDEAS
- **Wrap every SPA swap in document.startViewTransition() for link clicks only, and add CSS @view-transition {navigation:auto} so full-load fallbacks animate too** [nixfifty.com XF 2.3 style thread https://xenforo.com/community/threads/nixfifty-com-style.232408 ; Flarum dalez/flarum-view-transition hookMithril.js + transitionController.js @89cac59 https://github.com/zDaleZ/flarum-view-transition] In spa.js, if document.startViewTransition exists and reduced motion is not preferred, run the DOM swap inside startViewTransition(() => swap()). Skip the transition on popstate, as Flarum does, because back/forward broke it there. Give .p-header and .p-nav a view-transition-name so only .p-body-inner cross-fades. In extra.less add @media not (prefers-reduced-motion){@view-transition{navigation:auto}} so cross-document navigations (fallbacks, excluded routes, reloadAfter) also animate. Queue a second navigation until updateCallbackDone, or skip the transition if one is already running. (fit: High. Pure client/CSS, no server cost, works with the nginx guest cache. Firefox simply does not animate.)
- **Guest-only Speculation Rules prefetch (never prerender) for full-load paths, sharing the Sec-Purpose view-count skip** [XF suggestion 'Integrate Speculation Rules API' (Mar 2026) https://xenforo.com/community/threads/integrate-speculation-rules-api.236607/ and its objections (read marks, view counts, DB load); Chrome docs https://developer.chrome.com/docs/web-platform/implementing-speculation-rules] For guests when ussAccSpa is off, or for routes on the SPA exclude list, emit <script type=speculationrules> with prefetch, eagerness 'moderate' (hover) and where:href_matches '/threads/*' and '/forums/*'. Exclude logout, misc, login, account, /posts/*/react and any ussAccSpaExclude entry. Never emit it for members. Chrome sends Sec-Purpose: prefetch, so the existing B2 rule (skip logThreadView) applies, and nginx serves cached HTML so PHP rarely runs. (fit: High for guests on the nginx cache. Avoid prerender: it runs page JS, ads and analytics and would double-count.)
- **Never push history entries for appended or partial content; replaceState only, or nothing** [[021] Unlimited Scroll thread complaints https://xenforo.com/community/threads/021-unlimited-scroll-deleted.174852/ ; [MC] Infinite Scroll] If USS adds 'load more posts' or in-thread infinite scroll, update the URL with history.replaceState to the page that is currently in view, so a reload or share lands on the right page. Push only on real navigations. Keep XF.History.push for navigations and add an explicit replace path in the navigator API. (fit: High. Avoids the exact UX bug that got Unlimited Scroll disabled on live boards.)
- **Pager and page-jump integration plus head sync for rel=prev/next and canonical** [Shinka paging.js updateRel()/jump() @cf6d7ff https://github.com/ShinkaDev/xf2-ajax-paging/blob/cf6d7ff55b727caa78114b04510b50c2b9d5b8ad/upload/js/shinka/ajaxpaging/paging.js] The server's uss block also returns prev/next URLs (XF already computes them for PAGE_CONTAINER head links); the client replaces link[rel=prev/next/canonical] after each swap. The page-jump overlay's Go button builds the URL from data-page-url with the %page% sentinel and routes it through the SPA navigator instead of location. Use the board title from the server's title field, not a hard-coded suffix (Shinka's bug). (fit: High. Small addition to the uss block; guest output stays identical.)
- **Ad-slot contract: a known wrapper class plus a navigated hook; document that AdSense auto-ads will not refresh** [[MC] Infinite Scroll update notes (infinite-scroll-ad-container, AdSense unsupported) https://xenforo.com/community/resources/mc-infinite-scroll.10073/updates ; Discourse AdSense pageview threads] Keep every <xf:ad> in the frame (B already does). Mark ad positions with data-uss-ad=position. After a swap, fire uss-acc:navigated with the list of new slots so ussAccSpaPageChangeJs can call googletag.pubads().refresh() or push adsbygoogle for the new nodes. Offer an option to force a full load every N navigations on ad-heavy styles; reloadAfter already exists. (fit: High. Makes the reported ad problem explicit and configurable.)
- **Analytics de-duplication guard** [GA4/GTM history-change double-count reports surfaced alongside the infinite-scroll threads; Discourse GA4 inflation thread https://meta.discourse.org/t/ga4-page-views-are-inflated-compared-to-discourse-page-views/285373] Before calling gtag('event','page_view'), detect GA4 enhanced measurement 'page changes based on browser history events' (it auto-fires on pushState). Add an admin option ussAccSpaAnalytics = auto/manual/off. In auto mode USS sends nothing because GA counts history changes itself; manual sends page_view with page_location and page_title after the title update. Never send for prefetches. (fit: High. Avoids inflated pageviews, the most common SPA analytics complaint.)
- **Wait for XF 2.3 lazy-loaded handlers before declaring navigation complete** [XF 2.3 'Boosting performance' announcement (lazy loading of handlers) https://xenforo.com/community/threads/boosting-performance-in-xenforo-2-3.216767/] After XF.setupHtmlInsert, XF.activate(container) may queue lazy handler JS. Fire xf:page-load-complete, uss-acc:navigated and focus/scroll only after the loader's promise resolves, or after XF.Loader finishes the new js list. Treat a load failure as forceFull. (fit: High. Specific to 2.3. Prevents half-initialised widgets (tabs, lightbox, editor toggles) after a swap.)
- **Frame template as the one place container data comes from; never parse full-page HTML** [XF staff (1.5 era): JSON/Ajax replies never include container data https://xenforo.com/community/threads/ajax-works-but-isnt-putting-out-header-or-breadcrumbs.120262/ ; PAGE_CONTAINER = 'everything from the breadcrumbs out'] Confirms the B design: render uss_acc_spa_frame server-side, copied from PAGE_CONTAINER's .p-body-inner, rather than returning a whole page and scraping it as PJAX libraries (Turbo, Swup, Barba) do. Add a CI diff check: on each XF upgrade, compare the PAGE_CONTAINER .p-body-inner section with the frame template and fail if it drifted. (fit: High. Guards against silent markup drift across XF 2.3.x point releases.)
- **Live-thread append via Centrifugo instead of polling, reusing the SPA fragment renderer** [[021] XenForo WebSockets family https://xenforo.com/community/threads/021-xenforo-websockets-deleted.214140/ ; 'Should XenForo switch to Node.js' thread (Centrifugo/Soketi recommended, 25-33% loss from live-refresh polling) https://xenforo.com/community/threads/should-xenforo-switch-to-node-js-or-similar-for-a-modern-live-responding-interface.234831/] On a new post, Centrifugo pushes {thread_id, post_id, position} to the channel thread:ID. A client viewing the last page fetches /threads/x/page-N?_ussSpa=1&after=post_id, or XF's own new-posts endpoint, and appends the posts with XF.setupHtmlInsert. Use replaceState only; no history entry. Guests receive nothing, so guest pages stay cacheable. (fit: Medium-high. Extends Feature C. Needs care with ignored users and permissions, so render per member.)
- **Leave room for a server-side opt-out per add-on or route, like Shinka's per-template opt-in** [Shinka's per-template data-xf-init opt-in; TeslaCloud's list of tested third-party add-ons https://teslacloud.net/store/71/] Besides ussAccSpaExclude path prefixes, add a template-modification-free opt-out: a <xf:set var="$ussAccForceFull" value="1" /> that any template can set, which the renderer turns into forceFull with reason 'template'. Ship a compatibility list, the way TeslaCloud publishes one, for XFRM, XFMG, AMS and popular ThemeHouse/Audentio styles. (fit: High. Third-party add-on compatibility was the main risk in every add-on surveyed.)
