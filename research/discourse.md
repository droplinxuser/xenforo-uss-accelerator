## Discourse SPA architecture: what USS Accelerator can borrow

All Discourse code citations point to commit `49806798af28c58443a241fc9ede331c4349acf7` of discourse/discourse (base for links: `https://github.com/discourse/discourse/blob/49806798af28c58443a241fc9ede331c4349acf7/`). The front end now lives under `frontend/discourse/app/`, not `app/assets/javascripts`. The MessageBus client citations point to discourse/message_bus at `97055fb0807e03d34ca09716b267d2303966547c`, file `assets/message-bus.js`. I read every file below directly from raw.githubusercontent.com. No Cloudflare problems.

### 1. Architecture and the first page load

Discourse is a full Ember.js client. The server never renders the app's HTML for browsers. Every page sends the same Ember shell, and the data for the first route is embedded in that shell as JSON.

- **Layout** (`app/views/layouts/application.html.erb`):
  - `<meta id="data-discourse-setup" data-...>` holds boot settings (line 96).
  - `<script type="application/json" id="data-preloaded">` holds a map of key to JSON string (line 114), produced by `ApplicationHelper#preloaded_json` (`app/helpers/application_helper.rb:1189`).
  - A `<noscript data-path=...>` block (lines 124-136) wraps the server-rendered "crawler" HTML between `<!-- preload-content: -->` markers. Non-JS clients still get content, and the noscript copy is free once the template is rendered.
- **PreloadStore** (`frontend/discourse/app/lib/preload-store.js`): `populatePreloadStore()` parses `#data-preloaded` into a Map. Routes call `PreloadStore.getAndRemove(key, finder)`. If the key exists, the preloaded value is consumed once and deleted. Otherwise the finder runs (an XHR to the `.json` endpoint). Example: `build-category-route.js:66` with `getAndRemove("topic_list")`. Because each key is consumed once, the first route is hydrated with no extra round trip, and later visits to the same route always fetch fresh data.
- **Crawler view** (`lib/crawler_detection.rb:72` `crawler_layout_request?`): bots, `?print`, `_escaped_fragment_` and outdated browsers get the server-rendered `layouts/crawler.html.erb` instead of the Ember shell. Override with the `Discourse-Render: crawler|desktop` header (`application_controller.rb:129-137`). `X-Discourse-Crawler-View: true` is set on those replies (line 1260).
- **Transfer to XF:** we already do the opposite, and it is the better fit. Every first load is full server HTML, and SPA navigations fetch a server-rendered fragment. What does transfer is the *one-shot preload consume* pattern for side data, such as the first `uss` block or initial Centrifugo channel tokens. Embedding them in a `<script type="application/json">` block avoids a second request at boot.

### 2. Route transitions and data loading

- **Same URL, two representations:** `/t/slug/123` returns the Ember shell for HTML requests and JSON when the client asks for it. The `ajax()` helper sets `dataType: "json"` on every GET (`frontend/discourse/app/lib/ajax.ts`, around line 245), and many routes use explicit `.json` paths (`/latest.json`, `/t/{id}/posts.json`). `lib/vary_header.rb` adds `Vary: Accept` when no explicit `format` param is present.
  - The anon cache key includes `X-Requested-With` and the full `Accept` header (`lib/middleware/anonymous_cache.rb:169-172`), so the JSON and HTML variants can never collide.
  - *Transfer:* our `_ussSpa=1` query parameter is the right choice for nginx, because nginx keys on the URI and nothing else needs adding. Discourse's design confirms the principle: **the representation selector must be part of the cache key**. If we ever move the selector to a header, add `Vary` and put that header in `fastcgi_cache_key`.
- **Topic post stream** (`frontend/discourse/app/models/post-stream.ts`, `lib/topic_view.rb`):
  - The first topic JSON returns 20 posts (`TopicView::CHUNK_SIZE = 20`, `topic_view.rb:83`), plus `post_stream.stream`, the full ordered list of post IDs. For mega topics (10,000+ posts, `MEGA_TOPIC_POSTS_COUNT`, line 4) it returns `gaps` and `isMegaTopic` instead.
  - Scrolling calls `appendMore` / `prependMore`. These slice the next `chunk_size` IDs from `stream` and call `findPostsByIds`. That function filters out posts already in the client identity map and fetches only the missing ones with `GET /t/{id}/posts.json?post_ids[]=…` (`loadIntoIdentityMap`, lines 1385-1430). The server caps a request at 100 IDs (`topics_controller.rb:346`).
  - Mega topics page by `post_number` + `asc` instead (`fetchNextWindow`, line 1343).
  - Same-topic links (`/t/x/123/45`) never re-route. `DiscourseURL.navigatedToPost` (`lib/url.js:449`) calls `replaceState` and `jumpToPost`, and loads the window around that post if it is not already loaded.
  - *Transfer:* XF pages threads on the server, so a full post-stream model is out of scope. Two pieces do transfer:
    - The B2-4 same-document jump already matches `navigatedToPost`. Extend it to a link whose post is on the *next* page by fetching only that page's fragment and appending it, as infinite scroll does.
    - `replaceState` (not push) for in-thread jumps keeps history clean.
- **Live new posts:** MessageBus pushes to `/topic/{id}` with a post id. `triggerNewPostsInStream` (`post-stream.ts:889`) batches the missing IDs into `_loadingPostIds` and fetches them with one `posts.json?post_ids[]` call. It sends `Discourse-Background: true` when the load was not user-initiated (lines 1404-1407).
  - *Transfer to Feature C:* push only *IDs*, never HTML, then fetch the rendered post through a cacheable or permission-checked GET. This keeps Centrifugo payloads free of permission data. Coalesce bursts into one request.

### 3. Click interception, scroll and history

- **Click interception** (`lib/intercept-click.js`): only plain left-clicks with no modifier and no `target`. It skips:
  - `#` hrefs, `mailto:`, `.lightbox`, `.mention`, `.raw-link`, `[contenteditable]`, `data-share-url` and `data-auto-route`;
  - external hosts.
  
  `DiscourseURL.routeTo` (`lib/url.js:272`) then forces a full load for `SERVER_SIDE_ONLY` regexes (`/uploads/`, `/assets/`, `/raw/`, `*.json`, `*.rss`, `/logs`, line 43) and for "server_side" homepage options. It also forces a full load when `Session.requiresRefresh` is set (line 296), and plugins can change that decision with the value transformer `full-page-refresh-on-navigation`.
  - *Transfer:* our exclude list matches this. Two things are worth adding: a JS hook (an event or callback) that lets other add-ons veto an SPA navigation, and a client "requires refresh" flag (see §8).
- **Scroll memory** (`services/route-scroll-manager.js` and `services/history-store.js`):
  - On `routeWillChange` the scroll position is saved into a per-history-entry store. On `routeDidChange` it scrolls to the stored position, or to 0,0 on a new page, after render.
  - The store is keyed by a UUID kept in `history.state` and capped at 100 entries (`HISTORY_SIZE`). A pending store is committed only if the transition succeeds, so an aborted navigation cannot corrupt the previous entry.
  - `isPoppedState` tells routes whether this is back/forward. Routes can opt out per route with `scrollOnTransition` metadata.
  - *Transfer:* key our scroll Map (B2-5) by a UUID we put into `history.state`, not by URL. The same URL can appear twice in history with different positions. Commit only on a successful swap.
- **Topic-list back restore** (`routes/build-topic-route.js:38-57`): on back/forward (`historyStore.isPoppedState`), the route reuses `session.topicList` only if it has the same filter and params **and** holds more topics than one page (`topics.length > per_page`), meaning the user had infinite-scrolled. Otherwise it refetches.
  - *Transfer:* this is a sharp heuristic for our 60-second fragment LRU. On popstate, reuse the stored fragment when the user had loaded more than the server's first page, or when the fragment is under N seconds old. Otherwise refetch, so counts are fresh.
- **DOM cleanup** (`instance-initializers/clean-dom-on-route-change.js`): after each transition it:
  - closes dropdowns, header menus, PhotoSwipe and modals;
  - blurs the link that triggered navigation, unless focus was moved deliberately;
  - resets the title context count and fires `dom:clean`.
  
  This matches our `XF.hideOverlays()` plan. Add the lightbox close (`XF.Lightbox`/Fancybox) and the focus-blur rule.
- **Meta tags** (`instance-initializers/meta-tag-updater.js`): on `page:changed` it updates `og:title`, `og:url`, `twitter:title`, `twitter:url` and `link[rel=canonical]`. The comments explain why: iOS Safari share uses og tags, and mobile Chrome share uses the canonical URL.
  - *Transfer:* add og/twitter title and url to the `uss` block and update them. Today we only plan canonical and description.

### 4. Loading indicator

`services/loading-slider.js`:
- keeps a rolling average of the last 5 load durations (min 0.2 s, default 0.3 s) and animates the top slider to that expected duration;
- ignores nested transitions (`if (this.loading) return`);
- schedules a fallback spinner when loading takes more than 2 s (`STILL_LOADING_DURATION`);
- uses the `page_loading_indicator` site setting to choose slider or spinner.

*Transfer:* a 2 KB rolling-average progress bar is better feedback than XF's binary action indicator. Keep the "show once per navigation" balance from B2-2.

### 5. Push without WebSockets: MessageBus

- **Transport:** HTTP long-poll, or chunked streaming when `enableChunkedEncoding` and XHR `onprogress` are available. The client POSTs `{channel: last_id,…}` to `/message-bus/{clientId}/poll`, with `?dlp=t` to disable long-polling, and sends `X-SILENCE-LOGGER`. Server long-poll interval: 25 s (`config/initializers/004-message_bus.rb`).
- **Polling policy** (`assets/message-bus.js`):
  - Defaults (lines 362-373): `callbackInterval` 15 s, `backgroundCallbackInterval` 60 s, `minPollInterval` 100 ms, `maxPollInterval` 3 min, `minHiddenPollInterval` 1.5 s.
  - Discourse sets anonymous visitors to `anon_polling_interval` and logged-in users to `polling_interval`. It stops long-polling after 20 minutes without user presence (`instance-initializers/message-bus.js`, `LONG_POLL_AFTER_UNSEEN_TIME`) and resumes on `visibilitychange`.
- **Cross-tab coordination:** there is no SharedWorker or leader election. The client writes `localStorage.__mbLastAjax` on every request. A *hidden* tab skips polling while another tab polled less than `minHiddenPollInterval` ago (lines 80-94, 440-445), and retries after a random 500-1000 ms delay.
- **Backoff** (lines 279-330):
  - HTTP 429 honours `Retry-After`, with a 15 s minimum.
  - After 3 failures, the delay grows linearly (`callbackInterval × failCount`) up to 3 min.
  - After data in long-poll mode, it re-polls immediately.
  - Otherwise the next poll is scheduled N seconds after the previous one *started*.
- **Server load shedding:** requests marked `Discourse-Background: true` get a 429 with `wait_seconds` 5-10 s when the request queue time exceeds `background_requests_max_queue_length` (`anonymous_cache.rb:412-428`).
- **Security:**
  - Channels are published with `user_ids` / `group_ids` / `client_ids`. The server resolves the poller's identity with `MessageBus.user_id_lookup`, `group_ids_lookup` and `is_admin_lookup` (initializer lines 99-116) and filters the backlog per subscriber. A channel name is not a capability.
  - Polls get `Cache-Control: no-transform, must-revalidate, private, max-age=0` (line 79).
  - CORS is limited to the base URL or configured origins.
- **Transfer:** Centrifugo is stronger, but copy two things:
  - Our channel JWT or subscribe-proxy must enforce per-user and per-node permission on the server, as `user_id_lookup` does.
  - Cross-tab economy and backoff: open one Centrifugo connection per browser with a BroadcastChannel/localStorage leader, or at least defer reconnects in hidden tabs. Use jittered linear or exponential backoff honouring `Retry-After`, a presence timeout (disconnect after about 20 minutes hidden or idle), and immediate resume on `visibilitychange`.

### 6. CSRF on GET JSON

Discourse does **not** require CSRF on GETs.
- `instance-initializers/csrf-token.js` adds `X-CSRF-Token` from `meta[name=csrf-token]` to same-origin jQuery requests.
- `ajax.ts` (around line 258) fetches `/session/csrf` lazily **only for non-GET requests and only when no token is held**. The comment explains: "For cached pages we strip out CSRF tokens… bypass for GET, not needed".
- `["BAD CSRF"]` 403 responses clear the token so the next write refetches it, deliberately without an automatic retry loop.

This validates the B2 `ussspa` decision: tokenless GET plus an HTML-equivalent body. It also gives the missing piece for guests on cached pages: **strip `_xfToken` from guest-cached HTML and fetch it lazily from a small uncached endpoint** before the first POST (login overlay, register, contact). That stops cached guest HTML from carrying one visitor's token.

### 7. Anonymous caching

`lib/middleware/anonymous_cache.rb`:
- **What is cached:** Redis-backed Rack middleware. A response is cacheable for GET with no auth cookie, no `_bypass_cache` cookie and no API key (lines 242-297). The controller opts in with `discourse_expires_in 1.minute` (`application_controller.rb:571`; topics `topics_controller.rb:209`).
- **Cache key:** XHR flag, Accept, scheme, host, URI, plus segments for mobile, crawler, old browser, brotli, theme_ids cookie, locale, color-scheme cookies and auto-translate (lines 14-29, 163-176).
- **Store threshold** `anon_cache_store_threshold`: a response is stored only after N hits within the TTL (`REDIS_STORE_SCRIPT`, lines 340-350). One-off URLs never pollute the cache. This is nginx's `fastcgi_cache_min_uses`.
- **Stored headers:** `Set-Cookie` is removed before storing (line 360). Debug header `X-Discourse-Cached: store|true|skip`.
- **Force anonymous under load** (lines 280-290, 407-409, 439): if a logged-in GET waits in the queue longer than `force_anonymous_min_queue_seconds`, and that URL exceeds `force_anonymous_min_per_10_seconds`, the request is stripped of cookies and served the anonymous cached copy. The response sets `dosp=1` so the client can show a degraded-mode notice.
- **Browser caching:** responses still send `no-cache` plus `no-store` (or `private` in bfcache-compatibility mode) to browsers (`dont_cache_page`, lines 117-122), so this is a server cache, not a CDN cache.
- **Session id placeholder:** a per-request `discourse-track-view-session-id` is injected into cached HTML *after* the cache. The template prints a placeholder (`application_helper.rb:74-77`), and `lib/middleware/track_view_session_id_injector.rb` substitutes a fresh random id when the placeholder header is present.

*Transfer:*
- `fastcgi_cache_min_uses 2` for SPA fragment keys is worth benchmarking, since hover prefetches create many one-off keys.
- Under overload, serve members the guest-cached page for hot thread URLs. This trades personalisation for survival, needs an opt-in option, and must exclude private nodes.
- Per-request values in cached HTML: use nginx `sub_filter` on a placeholder, or better, move them to the uncached beacon (below).

### 8. View counting, analytics and the page lifecycle

- **Page-change event** (`lib/page-tracker.js`): on `routeDidChange` (not aborted), it refreshes the title and then, in the *next run loop* so the debounced title is final, fires `appEvents.trigger("page:changed", {url, title, currentRouteName, replacedOnlyQueryParams})`. `setTransient` / `getTransient` hold data that expires after N transitions.
- **Analytics** (`instance-initializers/page-tracking.js`):
  - Built-in adapters for legacy `_gaq`, `ga()`, `gtag('event','page_view',{page_location,page_title})` and GTM `dataLayer.push({event:'virtualPageView', page:{title,url}})`.
  - All of them skip `replacedOnlyQueryParams` transitions (replaceState with only query parameters changed).
  - `addGTMPageChangedCallback` lets themes add to the GTM payload.
- **View counting**, both legacy and current:
  - *Legacy:* `RequestTracker.extract_view_tracking_data` (`lib/middleware/request_tracker.rb:558-597`) counts a page view for 200 non-XHR GETs whose Content-Type is text/html, or when the `Discourse-Track-View: 1|true` header is sent. That header was how XHR route changes were counted; it now carries a "TODO(01-2027): Remove" comment.
  - *Current:* on every route change, `handleRouteDidChange` sends a **beacon** `POST /srv/pv` with `fetch(..., {keepalive:true})` (`lib/beacon-pageview.js`). The body is `{session_id, url, referrer, language, topic_id?, navigation:true?}`.
  - The server (`request_tracker.rb:669-699`) counts in-app navigations only when `navigation==true`, because the first load is already counted by its HTML. It calls `TopicsController.defer_topic_view(topic_id, ip, user_id)` (`request_tracker.rb:139-145`; `topics_controller.rb:1551`). The topic view is recorded asynchronously with a Guardian `can_see_topic?` check, so a forged beacon cannot record views on hidden topics. Crawler UAs and IPs and login-required guests are excluded (`tracks_browser_page_view?`, line 600).
  - *Transfer (high value):* this solves our prefetch and cache view-count problems in one move. Today XF counts thread views during rendering, which cached guest pages and prefetches distort. Instead:
    - suppress `logThreadView` on all `ussspa` renders and on guest-cache-eligible HTML;
    - count views from a tiny uncached `POST /uss-acc/pv` beacon sent after a *real* navigation, carrying `thread_id`;
    - have the server check permission and batch-insert into `xf_thread_view` through A2.
    
    Hover prefetch then never counts, nginx-cached guest views are counted (today they are invisible), and bots that do not run JS are excluded.
- **Back/forward cache** (`application_controller.rb:112-122`; layout lines 36-46; `instance-initializers/verify-session-after-restore.js`):
  - The `cache_control_bfcache_compatibility` setting switches `no-store` to `private` so browsers may keep pages in bfcache.
  - An inline head script reloads when `performance.getEntriesByType('navigation')[0]` is `back_forward` with `transferSize===0`. That means the HTML came from the HTTP cache, not bfcache, and may be stale.
  - On `pageshow` with `event.persisted`, the client fetches `/session/current.json` and reloads if the user id differs from the one booted (logout or login in another tab).
  - *Transfer:* direct. XF members get `private, no-cache` pages. Adopt the `pageshow` session check, comparing `data-user-id` against a small endpoint or the Centrifugo connection state, plus the stale-HTTP-cache reload.
- **Deploy invalidation:** when assets change, the server publishes to MessageBus `/global/asset-version` (`Discourse.assets_digest` in `lib/discourse.rb`). The client marks the session as needing a refresh. The *next route transition* becomes a full page load (`url.js:296` `requiresRefresh`), with a prompt only after a long delay (Meta threads below).
  - *Transfer:* publish the XF `jsVersion` / style `last_modified` on a Centrifugo broadcast channel, or compare it with a value in the `uss` block. On mismatch, turn the next SPA click into `location.assign`. This is cleaner than our current check on style, language and user id only.
- **Plugin and theme JS:** Discourse plugins and theme components are compiled into Ember modules. They are `modulepreload`ed in the layout (lines 72-77) and re-initialised by Ember's component lifecycle, never by re-executing page scripts. Theme authors hook `api.onPageChange(url,title)`, which wraps `page:changed`.
  - *Transfer:* the lesson is the *event contract*. Our `uss-acc:navigated` event should fire one run loop after the title is set, carry `{url, title, template, replacedOnlyQuery}`, and come with a documented `onPageChange`-style helper for third-party XF add-ons. XF scripts are not modules, so the B2-6 late-listener patch is still needed.

### 9. Prefetching

The Discourse core tree has no hover or intent prefetch: there is no file matching `prefetch` or `speculation` in the repo tree. Discourse relies on `modulepreload` for code, small JSON payloads and the one-shot PreloadStore. This supports our B2-1 caution for members (prefetch on press only).

### 10. Things Discourse does that we should not copy

- An Ember shell for every first load (bad for XF themes and add-ons).
- jQuery `$.ajaxPrefilter` CSRF on all XHR.
- Long-poll transport (Centrifugo WebSocket plus SSE fallback is lighter).

Sources beyond the code:
- [When does the global update message get displayed?](https://meta.discourse.org/t/when-is-the-site-just-updated-message-displayed/34440)
- [Discourse module docs (asset-version channel)](https://rubydoc.info/github/discourse/discourse/Discourse)
- ["This site was just updated" not working](https://meta.discourse.org/t/this-site-was-just-updated-refresh-now-for-the-latest-version-not-working/118609)

I could not find where `requiresRefresh` is set in the current front end (web search found nothing). The asset-version mechanism is confirmed by the Meta threads and `url.js:296`.

## IDEAS
- **Count thread views with a beacon instead of during the render: skip logThreadView on ussspa and guest-cache-eligible renders, and send POST /uss-acc/pv {thread_id, navigation, session_id} with fetch keepalive after each real navigation and on first load. The server checks view permission and batches the inserts through A2.** [discourse lib/beacon-pageview.js; frontend/discourse/app/instance-initializers/page-tracking.js handleRouteDidChange; lib/middleware/request_tracker.rb:139-145,600-699; app/controllers/topics_controller.rb:1551 defer_topic_view] Rendering never counts. The client beacon counts only after the swap completes, so hover prefetch, crawlers and abandoned fetches never count, and nginx-cached guest pages get counted (today they are invisible). Use a Guardian-style can-view check so forged beacons cannot touch hidden threads. Count the first load with navigation=false and later SPA navigations with navigation=true. (fit: High. It supersedes the B2-1 Sec-Purpose special case, works with the nginx guest cache, and uses A2 deferred writes. Needs an uncached nginx location and rate limiting.)
- **Strip _xfToken from guest-cached HTML and fetch a CSRF token lazily before the first POST** [discourse frontend/discourse/app/lib/ajax.ts (updateCsrfToken, the comment 'For cached pages we strip out CSRF tokens'), instance-initializers/csrf-token.js] Guest pages carry no token. Before any non-GET request (login overlay, register, contact form), call GET /uss-acc/csrf (uncached, private) once, set XF.config.csrf and the form inputs, then submit. On an XF security error, clear the token without auto-retrying, so the client cannot loop. (fit: High for the nginx guest cache. No per-visitor token lands in shared cache entries, logs or Referer headers. Needs a hook into XF.ajax and form submit for guests only.)
- **Mark the session as needing a refresh on deploy or style change: the next SPA click becomes a full load** [discourse frontend/discourse/app/lib/url.js:296 (requiresRefresh, the full-page-refresh-on-navigation transformer); MessageBus /global/asset-version (meta.discourse.org/t/34440)] Put XF jsVersion and the style last_modified in the uss block and in page config. Optionally publish them on a Centrifugo broadcast channel. On mismatch, set a flag, and the next intercepted click does location.assign instead of a swap. Expose a veto hook so other add-ons can force full loads. (fit: High. It replaces guesswork about stale JS and CSS after an add-on upgrade or a style edit, at almost no cost.)
- **Scroll and state memory keyed by a UUID in history.state, committed only after a successful swap** [discourse frontend/discourse/app/services/history-store.js (HISTORY_SIZE 100, pending store), services/route-scroll-manager.js] pushState({ussId: uuid}). Before navigating, save [scrollX, scrollY] into Map[uuid]. Write into a pending entry and commit it only if the swap succeeds. On popstate, restore after the swap, or go to the top or #hash for new entries. Cap at 100 entries and evict the oldest. Expose isPoppedState to the fragment LRU. (fit: High. It refines B2-5: the same URL can appear twice in history with different scroll positions, and aborted navigations no longer overwrite state.)
- **Reuse the fragment on back only if the user had loaded more than the first page; otherwise refetch** [discourse frontend/discourse/app/routes/build-topic-route.js:38-57 (session.topicList with topics.length > per_page on isPoppedState)] On popstate, reuse the stored fragment from the LRU when the user expanded it (load-more, infinite scroll, expanded quotes), or when it is under 10-15 s old. Otherwise refetch, so reply counts and unread states are fresh. (fit: Medium-high. A simple rule to tune the 60 s LRU, and the back button keeps infinite-scroll position.)
- **Push only post IDs over Centrifugo and fetch rendered posts with a batched GET** [discourse frontend/discourse/app/models/post-stream.ts triggerNewPostsInStream (line 889) and loadIntoIdentityMap (/t/{id}/posts.json?post_ids[], capped at 100 in topics_controller.rb:346)] Publish {thread_id, post_id} on the thread channel. The client collects IDs for about 250 ms, skips ones already in the DOM, and calls one GET /threads/x/uss-posts?ids[]=… that returns rendered post HTML with permission checks. Send a Background header so the server can shed it under load. (fit: High for Feature C. Payloads hold no private data, the server does the permission check, and bursts coalesce.)
- **Background-request load shedding with 429 and Retry-After** [discourse lib/middleware/anonymous_cache.rb:412-428 (Discourse-Background, wait_seconds); message_bus assets/message-bus.js:279-330 (429 Retry-After, minimum 15 s, linear backoff)] Mark non-user-initiated requests (realtime post fetch, badge refresh, prefetch) with X-USS-Background: 1. The PHP side, or nginx limit_req keyed on it, returns 429 with Retry-After when the FPM queue is long. The client backs off for max(Retry-After, 15 s) with linear backoff after 3 failures. (fit: Medium-high. Protects FPM during traffic spikes. nginx limit_req or a check of the php-fpm status queue can implement it cheaply.)
- **Force members onto the anonymous cache under overload (opt-in degraded mode)** [discourse lib/middleware/anonymous_cache.rb:250-290,407-409,439 (should_force_anonymous?, dosp cookie)] When FPM queue time exceeds a threshold and a URL is hot (N hits in 10 s), serve logged-in GETs for public threads from the guest cache entry and set a cookie so the client shows a 'reduced mode' notice. Never do this for private nodes or conversations. (fit: Medium. Powerful for viral threads on a big board, but must be opt-in and benchmarked. The member-to-guest key mapping in nginx needs care (map on a cookie plus a load flag).)
- **Store guest SPA fragments in the cache only after repeat hits** [discourse lib/middleware/anonymous_cache.rb:336-370 (anon_cache_store_threshold, REDIS_STORE_SCRIPT)] Set fastcgi_cache_min_uses 2 for _ussSpa=1 keys, so one-off hover prefetches and long-tail URLs do not fill the cache zone or evict hot pages. (fit: Medium. A single nginx directive. It needs the project's A/B benchmark gate to prove no loss in req/s.)
- **bfcache safety: allow bfcache, then check the session on restore** [discourse app/controllers/application_controller.rb:112-122 (bfcache_compatibility), app/views/layouts/application.html.erb:36-46 (bfcache-stale-document-check), instance-initializers/verify-session-after-restore.js] On pageshow with persisted=true, compare the booted XF.config.userId with a tiny GET /uss-acc/whoami, or with the Centrifugo connect result, and reload on mismatch. Inline in head: if the navigation type is back_forward and transferSize is 0 (served from the HTTP cache, not bfcache), call location.reload(). (fit: High. Cheap, and it stops a logged-out user seeing a member page restored from bfcache, or stale HTML after the SPA has changed state.)
- **Calibrated progress bar: rolling average of the last 5 navigation durations, and a spinner after 2 s** [discourse frontend/discourse/app/services/loading-slider.js (RollingAverage size 5, MIN 0.2 s, STILL_LOADING 2 s), components/page-loading-slider.gjs] A top bar animates to about 90% over the average of recent load times, completes on swap, and is ignored for nested or redirect hops. A fallback spinner appears if loading exceeds 2 s. (fit: Medium. Better perceived speed than XF's binary ActionIndicator. Pure client side, about 1-2 KB.)
- **Update og:title, og:url, twitter:title, twitter:url and canonical on every navigation** [discourse frontend/discourse/app/instance-initializers/meta-tag-updater.js] Add ogTitle and ogUrl to the uss block, or derive them from title and canonical, and set the existing meta tags after the swap. iOS share uses og tags and mobile Chrome share uses canonical. (fit: High. A trivial addition to the B client. Fixes shared links pointing at the first page loaded.)
- **A page-changed event contract for other add-ons and analytics** [discourse frontend/discourse/app/lib/page-tracker.js (page:changed in next() after the title refresh, replacedOnlyQueryParams), instance-initializers/page-tracking.js (gtag, ga, GTM virtualPageView, addGTMPageChangedCallback)] Fire uss-acc:navigated one task after the title and meta are set, with {url, title, template, popstate, replacedOnlyQuery}. Built-in adapters for gtag page_view (page_location, page_title) and GTM dataLayer virtualPageView, all skipped when only the query changed through replaceState. (fit: High. It refines the B and B2-8 design. GTM support is missing from the current plan.)
- **Navigation cleanup: close the lightbox and modals, and blur the triggering link unless focus was moved on purpose** [discourse frontend/discourse/app/instance-initializers/clean-dom-on-route-change.js] Remember document.activeElement at navigation start. After the swap, blur it if it still holds focus, close XF overlays, menus, Lightbox and Fancybox, and reset the title unread-count prefix. (fit: High. Small additions to the existing hideOverlays step.)
- **Cross-tab and presence economy for the realtime connection** [message_bus assets/message-bus.js:80-94,362-373,440-478 (__mbLastAjax localStorage throttle, minHiddenPollInterval, visibilitychange resume); discourse instance-initializers/message-bus.js (20-minute presence cutoff)] Elect one leader tab through BroadcastChannel, or a localStorage heartbeat, to hold the Centrifugo socket and relay to other tabs. Drop the connection after about 20 minutes hidden or idle and reconnect immediately on visibilitychange. Use jittered backoff on reconnect. (fit: Medium-high for Feature C. Cuts the number of concurrent sockets per member, which often keep 5-10 forum tabs open.)
