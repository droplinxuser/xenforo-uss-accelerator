# USS Accelerator: what the SPA research changes in the design

I read DESIGN.md and checked the research claims against three sources:
- the shipped client (`upload/js/uss/accelerator/spa.js`, `realtime.js`);
- the XF 2.3 source in the scratchpad: `Http/Request.php:2111 isPrefetch`, `Pub/Controller/ThreadController.php:178`, `Pub/Controller/AbstractController.php:130`, `Repository/UserAlertRepository.php:590/662/783`, `App.php:2522` and `js/xf/core.js` (`XF.KeepAlive` at 6797, the lazy handler loader at about 5760);
- the nginx guest cache (`server-configs-nginx/h5bp/php_xf.conf`, `http.d/fastcgi_cache.conf`, `nginx.conf` `$cache_control` map).

## Answers to the questions you asked

| Question | Verdict |
|---|---|
| Speculation Rules prefetch for guests | **Default on, `conservative` only.** Send it as a `Speculation-Rules` header pointing at a static JSON file, and only when the SPA does not handle guests. `moderate` is opt-in. |
| Speculation Rules for members | **Rejected.** XF's `isPrefetch()` skips `markThreadReadByVisitor`, alert read-marking, view counts and session activity. When Chrome then shows the prefetched page, the thread and its alerts stay unread. Fixing that needs a "consumed" beacon, which is one extra PHP request per click. |
| Prerender, any visitor | **Rejected.** It runs XF JS, KeepAlive, ads and analytics. It wastes renders for members and inflates counts for everyone. |
| Cross-document View Transitions | **Opt-in** (`ussAccViewTransitions` = off/spa/all, default off). No server cost, but on low-end Android it costs GPU time and hold-back. Late ads also animate badly. |
| Same-document View Transition around the SPA swap | **Opt-in**, in the same option. Link clicks only: never on popstate, never with reduced motion. |
| bfcache | XF sends `private, no-cache, max-age=0` (`App.php:2522`), **not** `no-store`. The nginx `$cache_control` map adds nothing for `text/html` or JSON. Pages are therefore bfcache-eligible: **keep it that way and never add `no-store` to member pages.** Two things still need fixing (see items 4 and 9 below): the realtime leader tab, and session-change checks when a page is restored. |
| Discourse chunked post streams, Flarum `near` windows | **Rejected.** They need a new endpoint and duplicate ThreadController paging. They also grow the DOM, break ads, and add requests. |
| NodeBB client-side templates | **Rejected.** They would duplicate XF's PHP-compiled templates, need `unsafe-eval`, and imply per-user JSON. |
| Flarum store / identity map | **Rejected.** Adopt only the cheap part: reuse the in-memory fragment on back/forward (item 3). Stale-while-revalidate for members is rejected because it adds a render on every back. |
| MessageBus / leader tab | **Keep** our `navigator.locks` leader, which is better than MessageBus's localStorage throttle. **Adopt** a presence cutoff, reconnect on `visibilitychange`/`pageshow`, and a user-id check on connect (item 4). Long-poll is rejected. |
| View-tracking headers / beacons (Discourse `/srv/pv`) | **Rejected by default.** Each one is one more PHP request per navigation, or per cached guest view. The beacon is unnecessary once item 2 removes the prefetch flag. |

## Part 1: things the research shows are wrong or risky in the current design (fix first)

**1. Guest SPA by default adds server work (goal 1).**
- The current default is `ussAccSpa = all`. That gives every guest URL a second nginx key (`…?_ussSpa=1`).
- The guest cache uses `fastcgi_cache_min_uses 2` and a 5-minute validity with `background_update`. So each key costs 2 renders before it is stored, plus one refresh render per hot key every 5 minutes. Two keys per URL roughly double guest PHP renders on the long tail and double the refresh renders on the hot set.
- **Change the default to `members`.** Guests then get the plain multi-page site with Speculation Rules (item 6), which uses the same cache key and gets the best hit rate.
- Keep `all` as an opt-in. It is useful for metered-data mobile users because fragments are smaller. Promote it only if the `guest-spa` bench tier and live `X-Cache-Status` ratios show no req/s loss (no-regression gate).

**2. B2.1's `Sec-Purpose: prefetch` cannot work, and honouring any prefetch flag would be a correctness bug.**
- `Sec-*` request headers are forbidden to `fetch()`; the browser drops them silently.
- Worse: if the server treated a warm fetch as a prefetch, XF core would skip `markThreadReadByVisitor`, `markUserAlertsReadForContent`, activity and view counts (see the source lines above). The fragment is then *displayed*, so the thread and its alerts stay unread.
- **Fix:** drop the purpose header and drop the "skip `logThreadView`" special case.
  - A member warm fetch fires only on `mousedown`/`touchstart`, and a click follows in about 95% of cases, so treat that request as the navigation itself.
  - Guest hover warms are nearly always nginx cache hits. On a miss, a guest view is counted, which is what happens today on any miss.
- No beacon is needed, and server work goes down because there is no extra path.

**3. Unconditional `gtag('event','page_view')` double-counts.**
- GA4 enhanced measurement ("page changes based on browser history events", on by default) already counts `XF.History.push`.
- spa.js sets the title in `applyPageState` *before* `updateHistory`, so GA4's own history event already has the correct title.
- Replace it with `ussAccSpaAnalytics` = `history` (default: send nothing) | `gtag` | `datalayer` (GTM `virtualPageView`) | `off`.
- Skip replace-only and same-URL navigations, and wait for `prerenderingchange` if `document.prerendering` is true.

**4. The realtime leader tab never enters bfcache, and idle tabs keep refreshing tokens.**
- The leader holds a Web Lock and an open WebSocket for the page's whole life. Chromium lists Web Locks as a bfcache blocker, and Firefox blocks on WebSockets. Verify both with `notRestoredReasons`.
- Hidden tabs stay connected indefinitely, so every connected member tab calls the POST token-refresh route once per `ussAccRealtimeTokenTtl`. That is PHP work for nobody.
- **Fix:**
  - On `pagehide` with `persisted`: close the socket and release the lock so another tab can take leadership.
  - On `pageshow` with `persisted`: request the lock again, reconnect, and catch up counts.
  - Disconnect after 30 minutes hidden, and reconnect immediately on `visibilitychange`.
  - On connect, compare the token `sub` with `XF.config.userId`. On a mismatch, stop and show XF's "active user changed" message.

**5. Head sync is documented too narrowly.**
- DESIGN.md says "canonical + meta description". spa.js already syncs canonical, alternate, prev/next, description, robots, referrer, og:* and twitter:*.
- Update the design to match. Make sure the server-side `uss` block supplies these from the same `head` page params PAGE_CONTAINER uses. A stale `robots noindex` is the main SEO and share risk.

**6. The XF 2.3 lazy-handler concern is mostly handled by core.**
- `checkLazyRegistration` already calls `XF.activate(document)` 50 ms after a lazy handler registers. No promise plumbing is needed.
- Only change: re-run the `#hash` scroll once after `XF.layoutChange` or the first lazy activation, so late widgets do not shift the target.

**7. The Discourse/Flarum CSRF ideas are already covered.** Do not add them.
- Guests: nginx hides `Set-Cookie` on cached responses. `XF.KeepAlive` refreshes the token when the `xf_csrf` cookie is missing. spa.js already rewrites form tokens in guest frames (`refreshTokens`).
- Members: `XF.KeepAlive` refreshes the token about every 50 minutes and shares it across tabs, and it keeps running in a long-lived SPA tab.
- Adding a token to the `uss` block or adding a lazy CSRF endpoint would only add surface.

**8. The Discourse cache threshold idea is already in place.** `fastcgi_cache_min_uses 2` already applies to every guest key, so nothing needs adding.

## Part 2: ranked recommendations

Ranking follows the goals in order: CPU, then correctness and safety, then UX.

| # | Change | Server CPU | Fit |
|---|---|---|---|
| 1 | Guest SPA default → `members` (Part 1 item 1) | **−** (halves guest keys) | default |
| 2 | Drop the prefetch flag; mousedown warm = navigation (Part 1 item 2) | 0 / − | default |
| 3 | Back/forward reuses the in-memory fragment for up to 10 min (now 60 s). Link clicks stay fresh, apart from the 10 s warm entry. Memory only; skip `conversations/` and `account/` entries | **−** (back = 0 PHP) | default |
| 4 | Realtime: bfcache handover, 30-minute hidden cutoff, user-id check (Part 1 item 4) | **−** (fewer token POSTs) | default when C is on |
| 5 | Guest Speculation Rules, `conservative`, sent as a `Speculation-Rules` header (only when guests are not SPA'd) | ≈0 (cache hits) | default; `moderate` opt-in |
| 6 | Analytics mode option (Part 1 item 3) | 0 | default `history` |
| 7 | Asset-revision guard: `uss.av` = JS last-update + style `last_modified`; on mismatch the next click is a full load | 0 (preloaded) | default |
| 8 | Redirect target check: same origin and http(s) scheme only, otherwise `location.assign` | 0 | default |
| 9 | On bfcache or HTTP-cache restore of a member page, call `XF.KeepAlive.refresh()`, which already shows "active user changed" | − (replaces a reload) | default, members |
| 10 | `Clear-Site-Data: "prefetchCache"` on login and logout responses; clear the SPA LRU on the same events | 0 | default with #5 |
| 11 | Same-URL clicks within 500 ms are ignored; a same-URL click uses replace | **−** | default |
| 12 | Error frames rendered in place; one jittered retry on 502/504; when offline, show a flash message instead of `location.assign` | 0 / − | default |
| 13 | Event contract: `uss-acc:start` (cancellable veto), `loaded`, `navigated {cold,popstate,fromCache,template}` fired on cold load too; `XF.UssAcc.spa.onPage()`; `data-uss-spa="false"`; `<xf:page option="ussAccForceFull">` | 0 | default |
| 14 | CI drift check of PAGE_CONTAINER `.p-body-inner` against `uss_acc_spa_frame` | 0 (build time) | default (tooling) |
| 15 | Progress indicator only after 300 ms, plus `aria-busy` on `<html>` | 0 | default |
| 16 | Thread scroll anchor (`{postId, dy}`) in `history.state`; returning to a list scrolls the last-opened row into view | 0 | default |
| 17 | Realtime: `user_id` in post events (skip your own); `(N)` title count when the tab is unfocused; at most one thread subscription per navigation | 0 | default when C is on |
| 18 | Ad-slot contract (`data-uss-ad`, new slots listed in `navigated`); document that AdSense auto ads do not refresh | 0 | default (docs + hook) |
| 19 | View Transitions, same-document and cross-document | 0 | opt-in |
| 20 | Idle warm-up of thread_view JS handlers (skipped on `saveData`) | 0 (static files) | opt-in (metered data) |
| 21 | nginx: return 503 for speculative requests carrying a session cookie | − | opt-in (setup.sh) |
| 22 | `No-Vary-Search` for tracking parameters | 0 | opt-in (nginx already strips them from the key) |

### Implementation notes for the top items

**#3 Back/forward reuse**
- spa.js currently has `CACHE_TTL = 60000`.
- Split it into `WARM_TTL` (10 s, for link clicks from intent warms) and `RESTORE_TTL` (600 s, for `mode==='pop'` only).
- Cap the store at 20 entries or about 4 MB. Never use Web Storage.

**#5 Speculation Rules for guests**
- Ship `js/uss/accelerator/speculation-guest.json` (`application/speculationrules+json`), served by nginx with no PHP.
- Rule: a `prefetch` document rule with `eagerness: conservative` and an allowlist:
  - `href_matches`: `/`, `/threads/*`, `/forums/*`, `/categories/*`, `/whats-new/*`, `/tags/*`;
  - minus: `*\?*(_xfToken|t)=*`, `/posts/*/react*`, `/threads/*/reply*`, `[data-xf-click]`, `[rel~=nofollow]`, `.js-noSpeculate`.
- Add the header in the `app_pub_complete` listener only when the visitor is a guest. The response is the same for every guest, so it caches safely.
- Prefer the header over inline `<script type="speculationrules">`: no template change and no CSP issue.
- It also overrides Cloudflare Speed Brain on fleet zones.
- Chrome's own `Sec-Purpose` on a cache miss makes XF skip guest view and activity writes, so no add-on code is needed.

**#13 Template-level force-full opt-out**
- `<xf:page option="ussAccForceFull" value="1" />` sets a templater page param, which `Spa\Renderer` reads to set `forceFull: 'template'`.
- Template-local `<xf:set>` cannot reach the renderer.

**#14 CI drift check**
- In `tools/build-xf-addon.sh` or a unit test: extract the region from `container_breadcrumb_top_above` to the bottom breadcrumb ad in XF's master PAGE_CONTAINER.
- Normalise whitespace, hash it, and compare it with a hash pinned next to `uss_acc_spa_frame`. Fail on drift after an XF point release.

## Part 3: rejected, with reasons

- **Prerender (all visitors); member speculation at any eagerness; member hover prefetch.** Wasted renders, or unread threads and alerts without a beacon.
- **Consumed / view beacon (Discourse `/srv/pv`).** One PHP request per navigation. It would also turn cached guest views into PHP hits.
- **Chunked post streams (Discourse), `near` windows (Flarum), infinite scroll.** A new endpoint, DOM growth and ad breakage. If ever added, use `replaceState` only and never push history for appended content.
- **NodeBB client templates, per-user JSON, cache-busters, guest sockets.**
- **Flarum identity-map store, and stale-while-revalidate on back for members** (an extra render on every back).
- **Rewriting the visible URL to the post being read while scrolling.** It churns the canonical URL and cache keys; item 16 keeps the anchor in `history.state` instead.
- **MessageBus long-poll and localStorage poll throttle.** Our `navigator.locks` leader plus Centrifugo is lighter.
- **Discourse "force anonymous under overload".** It serves guest HTML to members, the private-node mapping is risky, and the nginx key mapping is complex. Revisit as an opt-in later.
- **Background header with 429 shedding.** Realtime never auto-fetches, so there is nothing to shed. Rate-limit the token route with the existing nginx `limit_req` instead.
- **Lazy guest CSRF endpoint; member CSRF in the `uss` block.** Already covered by nginx and `XF.KeepAlive`.
- **Navigation API rewrite.** Defer it past 1.0. It must fully own history (conflicts with `XF.History`), carries rewrite risk, and gains no CPU.
- **Service worker offline page.** It interacts badly with the nginx cache; the simple offline flash message (#12) is enough.

## Verification and bench gate

- Add bench tiers:
  - `guest-mixed`: page and fragment keys for the same URL set, comparing PHP renders per 1,000 views with SPA set to `all` and to `members`;
  - `member-back`: back/forward with the 10-minute reuse.
- Check bfcache eligibility of leader and follower tabs with DevTools and `notRestoredReasons`.
- Check that GA4 receives one `page_view` per navigation in `history` mode.
- Apply the A/B no-regression gate on Intel and AMD before any opt-in becomes a default.

## IDEAS
- **Change the ussAccSpa default from 'all' to 'members'; guests use plain page loads plus Speculation Rules** [Platform-techniques strategy table (a separate fragment key lowers the hit rate); server-configs-nginx php_xf.conf (fastcgi_cache_min_uses 2, 5 m valid, background_update)] Change the option default in options.xml and the phrase. Spa listener: unchanged (the visitor-class gate already exists). Keep 'all' as an opt-in until the guest-mixed bench tier and live X-Cache-Status ratios show no req/s loss. (fit: default: halves guest cache keys per URL (each key needs 2 renders under min_uses 2, plus refresh renders), so it removes server work)
- **Remove the B2.1 Sec-Purpose / skip-logThreadView prefetch flag; treat a member mousedown/touchstart warm fetch as the navigation** [MDN forbidden request headers; XF Request.php:2111 isPrefetch, ThreadController.php:178, UserAlertRepository.php:590/662/783, AbstractController.php:130] spa.js sends no purpose header. No server special case. If any prefetch flag were honoured, core would skip markThreadReadByVisitor, alert read-marking and activity for a fragment that is then displayed, leaving it unread. Members warm only on press (about 95% followed by a click); guest hover warms are nginx hits. (fit: default: fixes an impossible mechanism and a latent unread-thread bug; zero server work)
- **Back/forward reuses the in-memory fragment for up to 10 min; link clicks stay fresh** [Discourse build-topic-route.js back reuse; browser bfcache semantics; spa.js CACHE_TTL=60000] Split CACHE_TTL into WARM_TTL 10 s (intent warms used by clicks) and RESTORE_TTL 600 s (mode==='pop' only). Cap at 20 entries or about 4 MB. Memory only, never Web Storage. Skip caching conversations/ and account/ frames. Clear on user, style or language change. (fit: default: back/forward costs 0 PHP renders for members instead of a re-render after 60 s)
- **Realtime leader is bfcache-friendly, disconnects when idle, and checks user id on connect** [web.dev bfcache (WebSocket and Web Locks blockers); Discourse message-bus 20-minute presence cutoff; flarum/realtime Application.ts reconnect on pageshow/visibility; NodeBB checkSession] realtime.js: on pagehide with persisted, close the socket and release the navigator.locks hold. On pageshow with persisted, request the lock again, reconnect and resync counts. After 30 min hidden, disconnect and stop token refresh; reconnect on visibilitychange. Compare the JWT sub with XF.config.userId on connect; on mismatch stop and show XF's active-user-changed message. (fit: default (when C is on): fewer hourly token-refresh POSTs from idle tabs (less PHP) and tabs become bfcache-eligible)
- **Guest-only Speculation Rules prefetch, conservative, sent as a header pointing at a static JSON file** [Chrome speculation rules docs; WordPress 6.8 defaults (conservative, off for logged-in users); XF suggestion thread 236607 objections; Cloudflare Speed Brain] Ship js/uss/accelerator/speculation-guest.json: a prefetch document rule with an href_matches allowlist (/, /threads/*, /forums/*, /categories/*, /whats-new/*, /tags/*), not token URLs, react/reply, [data-xf-click], nofollow, .js-noSpeculate. The app_pub_complete listener adds 'Speculation-Rules: "/js/uss/accelerator/speculation-guest.json"' only for guests, and only when ussAccSpa does not cover guests. Option ussAccSpeculation off/conservative/moderate, default conservative. (fit: default (conservative); moderate is opt-in. Same cache key as the page, so served by nginx with about 0 PHP. No template or CSP change.)
- **Member Speculation Rules (any eagerness) and prerender for anyone** [Chrome prerender docs; XF isPrefetch side-effect suppression; XF thread 236607] Not emitted. A member prefetch is a full authenticated render, and an activated prefetch or prerender leaves the thread and alerts unread unless a consumed beacon replays them (one more PHP request). Prerender also runs KeepAlive, ads and analytics. (fit: rejected: adds member CPU or needs a beacon; a correctness risk)
- **Analytics mode option instead of an unconditional gtag page_view** [Discourse page-tracking.js adapters; GA4 history-change double-count reports; Chrome guidance on deferring analytics in prerendered pages] ussAccSpaAnalytics = history (default: send nothing, since GA4 enhanced measurement and GTM History Change count XF.History.push, and spa.js already sets the title before the push) | gtag (page_view with page_location and page_title) | datalayer (GTM virtualPageView) | off. Skip replace-only and same-URL navigations; wait for prerenderingchange if document.prerendering. (fit: default: fixes the double-counting in the current spa.js)
- **Asset-revision guard: on a JS or style build change, the next click does a full load** [Discourse requiresRefresh and asset-version channel; Flarum AssetsRevision header; Turbo data-turbo-track=reload] Add uss.av = JS last-update option + style last_modified (both preloaded; verify the exact XF names) to the uss block, and the same value to XF.config.ussAcc. On a mismatch the client calls location.assign. Optionally publish it on the Centrifugo personal channel after a rebuild. (fit: default: zero server work; avoids broken widgets after add-on upgrades or style edits)
- **Safe redirect following: same origin and http(s) only** [NodeBB utils.isSafeHref and X-Redirect handling] In navigate(): for json.redirect and fetch finalUrl, require URL.origin === location.origin and protocol http(s) before an SPA hop. Anything else goes to location.assign only for http(s); drop javascript: and data: targets. (fit: default: security hardening, client-only)
- **Session check when a member page is restored from bfcache or the HTTP cache, using XF.KeepAlive** [Discourse verify-session-after-restore and the back_forward transferSize===0 check; XF core.js KeepAlive applyChanges (active_user_changed message)] On pageshow with persisted, or a navigation entry of type back_forward with transferSize 0, when XF.config.userId is set and the page was hidden for more than 60 s: call XF.KeepAlive.refresh(). Core then updates the CSRF token and shows 'active user changed' on a mismatch. No new endpoint. (fit: default (members): one small existing POST replaces a full reload; prevents wrong-user pages after logout in another tab)
- **Clear-Site-Data prefetchCache on login and logout; clear the SPA LRU too** [Chrome speculation rules docs] Login, logout and connected-account completion responses send Clear-Site-Data: "prefetchCache" (via controller_post_dispatch with hints on the Login and Logout controllers, or app_pub_complete when the visitor changed). spa.js clears its fragment cache on the same user-id change. (fit: default (ships with the speculation feature): no CPU, prevents pre-login prefetches being shown after login)
- **Ignore a repeat navigation to the same URL within 500 ms; a same-URL click uses replace** [NodeBB ajaxify.js L95-100; Flarum Link.js replace and setRouteWithForcedRefresh] go(): if url equals the in-flight or last URL and less than 500 ms has passed, return. If the target equals the current URL, use mode 'replace' and bypass the LRU. (fit: default: stops double-tap duplicate member renders)
- **Render error frames in place, one bounded retry on 502/504, offline notice** [NodeBB onAjaxError; Flarum service-worker offline idea (simplified)] ussspa returns XF Error and NoPermission replies with their status; the client swaps them in and keeps the history entry. 502/504 get one retry after 300-800 ms of jitter, then a full load. On a network error with navigator.onLine === false, show XF.flashMessage and keep the page instead of location.assign. (fit: default: fewer full reloads (each is a full render) during origin hiccups)
- **Navigation event contract and add-on opt-outs** [NodeBB hooks.js onPage and action:ajaxify.start; Discourse page:changed and api.onPageChange; Shinka per-template opt-in] Events: uss-acc:start (cancellable; detail.url=null vetoes), uss-acc:cleanup, uss-acc:loaded (DOM swapped), uss-acc:navigated {url,title,template,cold,popstate,fromCache}, also fired with cold:true on the first load. XF.UssAcc.spa.onPage(target,type,fn) auto-removes listeners at the next start. Each handler runs in try/catch. Opt-outs: data-uss-spa="false" on a link or ancestor, and <xf:page option="ussAccForceFull" value="1" />, read from templater page params by Spa\Renderer (forceFull:'template'). (fit: default: zero server work; makes third-party add-ons manageable)
- **CI drift check between PAGE_CONTAINER and uss_acc_spa_frame** [XF staff: JSON replies carry no container data; the PAGE_CONTAINER chrome definition] In tools/build-xf-addon.sh or a unit test: extract the region from container_breadcrumb_top_above to the bottom breadcrumb ad in the target XF version's master PAGE_CONTAINER. Normalise whitespace, sha1 it, compare with the hash pinned in the frame template header, and fail with a diff on drift. (fit: default (build tooling): guards fidelity across 2.3.x releases)
- **Delayed progress indicator plus aria-busy** [Turbo Drive progress bar (500 ms delay); Discourse loading-slider (rolling average, spinner after 2 s)] Start a 300 ms timer at navigation start and show XF.ActionIndicator only if the request is still pending; set aria-busy on <html> for the duration. Keep the show/hide balanced once per navigation (B2.2). A rolling-average slider is optional later. (fit: default: removes flicker on fast cached fragments; client-only)
- **Anchor-based scroll restore on threads, and list return to the last opened thread** [NodeBB topic navigatorCallback (index-based restore); Discourse history-store UUID state; Flarum IndexPage lastDiscussion] Throttled (250 ms) scroll handler: find the first .message[data-content] whose bottom is below the sticky header and replaceState({...state, anchor:{id, dy}}). On pop, after the swap, scroll to that element minus dy; fall back to scrollY. When leaving a list via .structItem--thread, store its data-content-key; on return, scrollIntoView({block:'nearest'}) if the row is off screen. The visible URL never changes. (fit: default: robust against late images and embeds; client-only)
- **Realtime post events: author id for own-post exclusion, unfocused title count, one thread subscription per page** [flarum/realtime OwnState X-Socket-ID origin exclusion; flarum titleCount; NodeBB rooms.enter/leaveCurrentRoom] Publisher adds user_id to {t:'post'} (the post is already visible to channel subscribers). The client ignores events where user_id === XF.config.userId; when !document.hasFocus() it prefixes '(N) ' to the title and clears it on focus. On uss-acc:cleanup, unsubscribe the previous thread channel before subscribing the new one. Still no automatic fetch. (fit: default (when C is on): zero server work)
- **Ad-slot contract for SPA swaps** [[MC] Infinite Scroll ad notes (AdSense unsupported); Discourse AdSense virtual pageview threads; NodeBB widgets render per template] A template modification adds data-uss-ad=position wrappers around <xf:ad> in the frame. uss-acc:navigated detail.adSlots lists the new nodes so ussAccSpaPageChangeJs can call googletag.pubads().refresh() or push adsbygoogle. The README states that AdSense auto ads do not refresh; ussAccSpaReloadAfter stays the backstop. (fit: default (hook + docs): client-only)
- **View Transitions: same-document around the swap and cross-document @view-transition** [nixfifty.com XF 2.3 style; dalez/flarum-view-transition hookMithril.js; Chrome cross-document VT docs; Swup animateHistoryBrowsing=false] Option ussAccViewTransitions off/spa/all. spa: wrap the swap in document.startViewTransition for link clicks only (never popstate), skip under prefers-reduced-motion or if a transition is already running, and give .p-header/.p-nav/.p-navSticky a view-transition-name. all: also inject a tiny guest-neutral <style>@media (prefers-reduced-motion:no-preference){@view-transition{navigation:auto}}</style> into the PAGE_CONTAINER head via a template modification. No blocking=render. (fit: opt-in: zero server cost, but adds a frame of latency, GPU cost on low-end Android, and poor animation with late ads)
- **Idle warm-up of thread_view JS handlers** [Flarum 2.x drainPrefetchQueue and preloadChunk] After the first load, requestIdleCallback with XF.Loader.loadJs for the lazy handler files thread pages use (quick reply, lightbox, share), one at a time, ignoring errors. Skipped when navigator.connection.saveData or 2g. (fit: opt-in: static nginx files (no PHP), but costs bandwidth on metered data)
- **nginx load shedding of speculative requests carrying a session cookie** [Cloudflare Speed Brain (503 on miss); Chrome discards non-2xx speculations] setup.sh adds a map: $http_sec_purpose ~ prefetch AND $xf_guest_cookie = 1 gives 503 in location = /index.php before PHP. A safety valve if member speculation ever appears (Speed Brain or third-party rules). (fit: opt-in: removes member speculative renders at no cost)
- **No-Vary-Search for tracking parameters** [Chrome No-Vary-Search / expects_no_vary_search] Send No-Vary-Search: params=("utm_source" "utm_medium" "utm_campaign" "fbclid" "gclid") on guest pages, matching the strip list in http.d/cache_key_uri.conf. (fit: opt-in: small gain; nginx already keys on the stripped URI)
- **Discourse-style view-count / consumed beacon (POST /uss-acc/pv)** [Discourse beacon-pageview.js, request_tracker.rb defer_topic_view; platform report's consumed beacon] Not implemented. Rendering keeps counting views (deferred by A2). Without a prefetch flag (idea 2) nothing needs replaying. (fit: rejected: one more PHP request per navigation, or per cached guest view)
- **Discourse chunked post streams / Flarum near-window post loading** [Discourse post-stream.ts appendMore and posts.json?post_ids[]; Flarum PostStreamState and ShowDiscussionController] Not implemented. XF pages server-side; B2.4's same-document jump covers in-page targets. Any future 'load next page' must use replaceState only. (fit: rejected: a new endpoint and extra requests, duplicates ThreadController paging, DOM growth, ad breakage)
- **NodeBB-style client-side templates and per-user JSON** [NodeBB ajaxify.loadTemplate (new Function), render.js isAPI JSON] Not implemented; ussspa returns server-rendered frames. (fit: rejected: duplicates XF's PHP templates, needs unsafe-eval CSP, and per-user JSON cannot be guest-cached)
- **Flarum store identity map and stale-while-revalidate on back for members** [Flarum Store.ts, PaginatedListState.revalidate (2.x)] Only the cheap part is adopted: back/forward reuses the in-memory fragment (idea 3) without a revalidation fetch. (fit: rejected: SWR adds a member render on every back navigation)
- **MessageBus long-poll and localStorage poll throttling** [discourse/message_bus assets/message-bus.js] Keep Centrifugo WebSocket plus the navigator.locks leader with CrossTab relay. Adopt only the presence cutoff and reconnect rules (idea 4). (fit: rejected: heavier than our existing leader-tab design)
- **Lazy guest CSRF endpoint, and the member CSRF token in the uss block** [Discourse ajax.ts updateCsrfToken; Flarum X-CSRF-Token response header] Already covered. nginx hides Set-Cookie on guest cache entries; XF.KeepAlive refreshes the token when the xf_csrf cookie is missing and every ~50 min with cross-tab sharing; spa.js refreshTokens rewrites form tokens in guest frames. (fit: rejected: duplicates existing behaviour and adds surface)
- **Force members onto the guest cache under overload** [Discourse anonymous_cache.rb should_force_anonymous?] Not implemented in 1.0. (fit: rejected for now: complex nginx key mapping and a private-node leak risk; revisit as an opt-in later)
- **Background request header with 429 / Retry-After shedding** [Discourse Discourse-Background; message_bus backoff] Realtime never auto-fetches, so there is nothing to shed. Rate-limit uss-acc/realtime-token with the existing h5bp limit_req zones instead. (fit: rejected: no matching request class in our design)
- **Navigation API as the SPA router** [web.dev Baseline Navigation API (Jan 2026); MDN NavigateEvent] Deferred. Keep the XF.History click delegate; revisit after 1.0. (fit: rejected for 1.0: it must fully own history (conflicts with XF.History), carries rewrite risk, and gains no CPU)
- **Re-run the hash scroll after XF lazy handler activation** [XF 2.3 boosting-performance announcement; core.js checkLazyRegistration (activates the document 50 ms after registration)] Core already re-activates late handlers, so no promise wiring is needed. After the swap, if a #hash target exists, scroll again once on the next XF.layoutChange or after 100 ms. (fit: default: tiny client fix; corrects the research's claim that navigation must wait for the loader)
