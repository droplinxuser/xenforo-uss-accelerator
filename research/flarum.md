## Flarum: how its SPA works and what transfers to USS Accelerator (XenForo 2.3, nginx guest cache)

**Sources.** I made sparse clones of `flarum/framework`, the official monorepo, and read the files directly.
- **1.x branch**, commit `eb19cdf4`. Permalink base: `https://github.com/flarum/framework/blob/eb19cdf45615ed95fc0d39cc15e54b601b20e136/`, shortened below as **P1/**.
- **2.x branch**, commit `aab66838` (2026-12-01). Permalink base: `https://github.com/flarum/framework/blob/aab66838cef812f43926b476b265f5fb22644c36/`, shortened as **P2/**.
- The `main` branch has not changed since June 2024 and is not the active line. 2.x is.
- flarum.org says 2.0.0 is stable. The upgrade guides are https://docs.flarum.org/2.x/extend/update-2_0/ and https://docs.flarum.org/2.x/extend/update-2_0-api.

None of the sources were behind a Cloudflare challenge; everything came from GitHub.

---

### 1. First page: server HTML plus an embedded JSON:API payload

**What it is.** Every Flarum URL returns the same HTML shell. The shell carries:
- one JSON blob that boots the JS app;
- a `<noscript>` server render, there for search engines and no-JS visitors.

**How it works.**
- `Frontend\Document` builds the page (P1/framework/core/src/Frontend/Document.php). It sets `title`, `canonicalUrl`, `page` and `hasNextPage`. From those it writes `<link rel=prev/next/canonical>`, adding `?page=N` to the canonical URL. It also writes `preloads` as `<link rel=preload>`.
- The view is `views/frontend/app.blade.php`. It prints `<script id="flarum-json-payload" type="application/json">@json($payload)</script>`, then calls `app.load(data); app.bootExtensions(flarum.extensions); app.boot()`.
- If boot throws, the script copies `#flarum-content` (a `<noscript>`) into `#flarum-loading-error`. That gives readers a no-JS fallback.
- `Content/CorePayload.php` fills the payload:
  - `resources`: the forum resource plus its `included`;
  - `session: {userId, csrfToken}`;
  - `locales`, `locale`;
  - in 2.x, also `assetsRevision`, `maintenanceMode` and `bisecting`.
- Per-route content classes add `payload['apiDocument']`. An example is `Forum/Content/Discussion.php`, which calls the internal API client (`$this->api->withParentRequest($request)->get("/discussions/$id")`).
  - The same class renders a simplified Blade view (`views/frontend/content/discussion.blade.php`): an h1, then 20 posts with prev/next page links.
  - The 1.x branch now makes a second internal `GET /posts` call to fetch exactly that page's posts. Before this change, `included` also held posts quoted from other pages via mentions, and those were printed on the wrong page. The fix is a comment in the file.
- On the client, `Application.preloadedApiDocument()` (P1/framework/core/js/src/common/Application.tsx ~L390) pushes `data.apiDocument` into the store once, and only if `window.location.href === this.initialRoute`. It then nulls it out.
  - So the embedded data is used for the very first render only.
  - Any later navigation calls the REST API instead (`app.store.find`).

**Caching.** The payload holds the session's `csrfToken`, and every visitor, guests included, gets a session. **A Flarum page is therefore per-visitor and cannot sit in a shared nginx cache.** That is a key difference from our design: the HTML-plus-boot-payload model does not transfer to a cached guest tier. Our `ussspa` fragment, which is the same for every guest and carries no token, is the right choice. The one pattern worth copying is "consume preloaded data only while the URL is unchanged." Our LRU and prefetch entries should be keyed by the full normalised URL and dropped when the URL changes.

### 2. Route resolution and component lifecycle (Mithril)

- **Routing.** `Application.mount()` calls `m.route(#content, basePath+'/', mapRoutes(routes, basePath))`. `ForumApplication` sets `m.route.prefix = ''`, so URLs are plain pushState paths. It also rewrites the admin-chosen default route to `/`.
- **Resolvers.** `mapRoutes.ts` wraps each route in a `DefaultResolver` (P1/framework/core/js/src/common/resolvers/DefaultResolver.ts).
  - Its `makeKey()` returns `routeName + JSON.stringify(m.route.param())`. Mithril remounts a component only when that key changes.
  - `DiscussionPageResolver.ts` overrides `makeKey()`. It strips `near` and keeps only the numeric part of the slug.
  - Result: moving between posts of the same discussion does not remount the page. `onmatch` instead sets `scrollToPostNumber`, and `render` calls `stream.goToNumber(n)` inside a `setTimeout`.
- **Page lifecycle.** `Page.tsx`:
  - `oninit` sets `app.previous = app.current` and creates a new `PageState`, then closes the drawer and any modal.
  - `oncreate` adds the page's `bodyClass` to `#app`, scrolls to top if `scrollTopOnCreate`, and sets `history.scrollRestoration` to `auto` or `manual` per page.
  - `onremove` removes the body class.
- **Persistent chrome.** Header, navigation, composer, modal and alerts are separate `m.mount` roots that persist across navigations. Only `#content` is routed. This is the same split as our `.p-body-inner` swap.
- **Forced refresh.** `setRouteWithForcedRefresh` passes `state.key = Date.now()` so that clicking the current link still re-renders. `Link.js` uses `replace` (not push) when `href === m.route.get()`. Both are cheap behaviours worth copying.
- **Link interception, 1.x.** Only `m.route.Link` components are intercepted. Links inside post HTML do a full page load.
- **Link interception, 2.x.** Two pieces were added:
  - Server side, `Formatter::configureDefaultsOnLinks` (P2/framework/core/src/Formatter/Formatter.php ~L406) gives same-host links `class="UrlLink UrlLink--internal"`, `target=_self` and `rel=noopener`, and annotates discussion links with `discussionid`/`postnumber`.
  - Client side, `forum/utils/routeInternalLinks.ts` adds one delegated `click` listener on `document`. It skips anything but an unmodified left click, a `defaultPrevented` event, `target` other than `_self`, cross-origin links and paths outside `basePath`. Crucially, it also skips any path that matches no registered route (compiled to regexes from `app.routes` plus `defaultRoute`): uploads, feeds, the API and admin.
  - It also ignores a link whose URL is exactly the current page, so same-page anchors keep native behaviour.
  - Why the route check matters: the comments explain that without it, every same-host link (uploaded files, admin, API) would fall through to Mithril's default route and silently open the index.
  - **Transfers.** XenForo already renders internal links with a `link--internal` class. Our delegate can keep a route-prefix allowlist and drop the "intercept everything except a deny-list" approach for links inside message bodies.

### 3. Store: an identity map, not a response cache

- `common/Store.ts` keeps `data[type][id]` models. `pushPayload` merges `included` and then `data`, and `pushObject` updates the existing model in place (`curr.pushData`).
- `find()` always sends a request; there is no read-through or TTL cache. The benefit is that models already loaded render instantly while the request is in flight.
  - `PostStreamState.loadRange` reuses posts already in the store and fetches only missing ids (`app.store.find('posts', ids)`).
  - The discussion list is a singleton (`app.discussions`) that survives navigation. `IndexPage.oninit` calls `refreshParams()`, which re-fetches only when the list is empty or the filters changed (`PaginatedListState.paramsChanged`). Going back from a discussion to the list is therefore instant, with no network request.
- **2.x addition.** `PaginatedListState.revalidate()` (P2/framework/core/js/src/common/states/PaginatedListState.ts ~L300) is stale-while-revalidate:
  - it keeps the current results on screen and swaps them when new data arrives;
  - it shares one in-flight promise and ignores a result whose `generation` is stale;
  - it swallows errors.
  - The realtime extension calls it after a websocket reconnect, so nothing gets blanked behind a spinner.
- **Transfers.** For members (uncached), the back/forward LRU entry can be shown immediately and then revalidated in the background. The swap is applied only if the user is still on that entry and has not scrolled or interacted. The generation counter is the same as our B2 "newest navigation wins" token.

### 4. History, back behaviour and scroll

- **App-level history stack.** `forum/utils/History.ts` is separate from browser history. `push(name, title, url)` collapses repeated entries of the same name: index→discussion→index keeps one index entry. `back()` pops and calls `m.route.set(previous.url)`; `home()` clears the stack.
  - It drives the mobile "back" control and the header back button. That gives a meaningful "Back to discussions" even when the browser history is a chain of post-to-post jumps.
- **Pane** (`forum/utils/Pane.js`) is a slide-out discussion list on discussion pages. It toggles `hasPane`, `paneShowing` and `panePinned` (pinned is kept in localStorage). It works because the list state persists.
- **Scroll memory on lists.** `IndexPage` saves `app.cache.scrollTop` in `onbeforeremove`. When it is recreated after a discussion (`app.previous.matches(DiscussionPage)`):
  - it restores scrollTop, adjusted for hero-height differences;
  - it then makes sure the `li[data-id=lastDiscussion]` is visible, scrolling it under the header if needed.
  - On a filter change it scrolls to top. On a real reload it leaves scrolling to the browser (`app.previous.type == null`).
- **Position in the URL.** `DiscussionPage.positionChanged(start, end)` runs `window.history.replaceState(null, title, /d/slug/near)` as the reader scrolls. It updates `app.history`, and for members saves `lastReadPostNumber` once they scroll past it.
  - Refresh, share and back therefore land on the post being read.
- **Transfers.**
  - Our per-entry scroll Map should also record the `data-content-key` of the last thread opened from a list. On return to that list, scroll that row into view if it is off screen.
  - On thread pages, a throttled `history.replaceState` can write `.../page-N#post-M` while the user scrolls. Only page URLs are used, so nginx cache keys stay bounded.

### 5. Post streams loaded in ranges (`near`)

- **Server side**, `Api/Controller/ShowDiscussionController.php`:
  - `page[near]` is turned into an offset with `posts->getIndexForNumber(discussionId, near, actor)`, minus `limit/2`.
  - It loads **all visible post ids** (`loadPostIds`) and splices full post objects into that window.
  - `ListPostsController` accepts `page[near]` only together with `filter[discussion]` and the default sort.
- **Client side**, `forum/states/PostStreamState.ts`:
  - `loadCount = 20`.
  - `loadNearNumber`/`loadNearIndex` reset the stream and fetch around a target.
  - `_loadNext` and `_loadPrevious` are throttled to 300 ms. They extend `visibleStart`/`visibleEnd` and discard pages more than two pages away, so the DOM stays a sliding window.
  - `loadPage` delays a load by 1 s when another page is already loading, and keeps scroll anchored with `anchorScroll` on `.PostStream-item[data-index]`.
- **2.x**: `PostStream` and `PostStreamScrubber` are code-split. `Discussion.php` calls `$document->preloadChunk('core', 'forum/components/PostStream')`, which writes `<link rel=preload as=script>` so the chunk downloads alongside the main bundle.
- **Transfers.** Only partly. XenForo is page-based and our fragments are whole pages. "Load next page in place" would need a separate fragment mode (`_ussSpa=posts`), and each page fragment would have its own guest cache key. It is optional, not core.

### 6. Extensions and the JS extend API

- Each extension's bundle registers into `flarum.extensions[...]`.
- `bootExtensions` runs each extension's `extend` array of extenders:
  - P2/framework/core/js/src/common/extenders: `Routes`, `Store`, `Model`, `PostTypes`, `Search`, `Notification`, `ThemeMode`, `Admin`, `Conditional`.
  - Initializers (`app.initializers.add`) then run inside `boot()`. Each one is wrapped in try/catch, so a broken extension shows an alert instead of killing the app.
- Everything else is monkey-patching component prototypes with `extend()`/`override()` on lifecycle hooks (`oncreate`/`onremove`/`view`). The pusher extension is a typical example.
- **Script lifecycle.** All extension JS is in the single forum bundle loaded on the first page. Navigation never injects scripts, so Flarum avoids the late-`DOMContentLoaded` problem our B2.6 has to patch.
- **2.x**: `app.prefetch` is an ItemList of chunk loaders, drained in idle time after mount (`common/utils/drainPrefetchQueue.ts`). It uses `requestIdleCallback` (with a 200 ms fallback), loads one chunk at a time and ignores errors.
- **Transfers.** Our try/catch-wrapped `uss-acc:navigated` handlers already cover isolation. The idle prefetch maps directly onto XenForo: after first load, use `requestIdleCallback` to load the JS that thread pages need (via `XF.Loader`), so the first SPA visit to a thread does not wait on script downloads.

### 7. CSRF

- `Http/Middleware/CheckCsrfToken.php` exempts `GET/HEAD/OPTIONS` and named exempt routes. Otherwise the token must match `csrfToken` in the body or the `X-CSRF-Token` header.
- The client sends `X-CSRF-Token` on every request, GETs included. It turns PATCH/DELETE into POST with `X-HTTP-Method-Override`.
- It reads a rotated token back from the `X-CSRF-Token` response header (`Application.transformRequestOptions`). A long-lived SPA tab therefore never holds a stale token.
- The 2.x realtime extension exempts `websocket.auth` from CSRF. The comment in `extend.php` says the check "would time out after being inactive for 60 minutes."
- **Transfers.**
  - GETs need no token, which matches our `ussspa` design.
  - Members (never cached) could receive the current `csrf` in the `uss` block so the client refreshes `XF.config.csrf` and `data-csrf`. Without this, a tab open for days would fail its first POST. Check against XF's own token-refresh path before relying on it.
  - Guests must never receive it.

### 8. Realtime: `flarum/pusher` (1.x) and `flarum/realtime` (2.x)

**flarum/pusher** (P1/extensions/pusher):
- `extend.php` registers `POST /api/pusher/auth` and puts `pusherKey`/`pusherCluster` on the forum resource.
- `Api/Controller/AuthController.php` signs only `private-user{actorId}` (`$pusher->socket_auth`) and returns 403 for anything else.
- `Listener/PushNewPost.php`:
  - a guest-visible post triggers `newPost {postId, discussionId, tagIds}` on `public`;
  - otherwise it lists every `private-user*` channel via `get_channels`, runs `User::find` and `isVisibleTo` for each, and triggers on the ones that can see it. That costs O(online members) queries per post.
- `SendPusherNotificationsJob` triggers `notification` with a **null** payload.
- Client (`js/src/forum/index.tsx`):
  - lazy-loads `pusher-js` from a CDN, sending `X-CSRF-Token` in the auth headers;
  - on lists it buffers ids into `app.pushedUpdates`, shows a "N updated discussions" button and sets the title count;
  - on the open discussion it re-fetches the discussion and calls `stream.update()`. That is a refetch storm: every viewer sends one API GET per post.
  - Notifications bump counts using `count() ?? 0 + 1`. Operator precedence makes this `?? 1`, so the existing count does not grow. 2.x adds the parentheses.

**flarum/realtime** (P2/extensions/realtime; needs core ^2.1). It is a self-hosted Pusher-protocol daemon (Ratchet, `php flarum realtime:serve`), proxied by nginx at `/apps` (`.nginx.conf`).
- **Channels:**
  - `private-user={id}` for members;
  - `public` for guests, which can be disabled with `websocket.disallow_connection`;
  - `public-index-typing` and `private-index-typing-tag={id}` for typing presence.
- **Auth:** `POST /api/websocket/auth`, CSRF-exempt.
- **Fan-out** (`Push/Jobs/SendTriggerJob.php`): for each **connected** member who can see the item, a queued `SendGeneratedPayloadJob` makes an internal API request and pushes that member's personalised JSON:API payload.
  - The public channel gets only discussion events. Post events there "would multiply what the websocket server sends" (#5174).
  - `WithoutOverlapping` dedupes per model.
  - `Audience.php` fails closed when the daemon cannot be asked.
- **Origin exclusion:** the client sends `X-Socket-ID` on writes (`extend/OwnState.ts` L108-114). The server skips the author's own socket and skips building a payload at all if that is the author's only connection.
- **Client resilience** (`extend/Application.ts`):
  - a `bind_global` frame timestamp;
  - on `visibilitychange` after more than 5 s hidden, it force-reconnects on iOS or if the socket is not connected or silent for over 65 s;
  - `pageshow` with `persisted` (a bfcache restore) also forces a reconnect;
  - after a reconnect, `catchUp()` calls `discussions.revalidate()` and `catchUpDiscussion()`, which appends new posts only when the reader was at the end (`stream.viewingEnd()`), plus own-state sync.
  - `RealtimeState` re-runs channel-ready callbacks on every reconnect and gives components a disposer to call from `onremove`.
- **Deploy detection:** `Listener/BroadcastAssetsRevision` pushes `assetsRevision` over the socket.
  - `Api/Middleware/AddAssetsRevisionHeader` adds `X-Flarum-Assets-Revision` to every API response.
  - `ForumApplication.checkAssetsRevision` compares it with the boot value (an xxh128 hash of the forum asset manifest, with admin assets excluded; `Frontend/Compiler/AssetsRevision.php`) and shows one "reload" alert.

**Transfers to our Centrifugo design.**
- Keep id-only events and the "new messages" indicator, not auto-fetch. Flarum's own history shows both the 1.x refetch storm and the 2.x per-user render cost.
- Copy these:
  - origin exclusion (put the publishing client/session id in the event and have the client ignore its own);
  - reconnect on visibility, staleness and bfcache restore, with a catch-up;
  - re-bind handlers per SPA navigation, with disposal;
  - an asset-revision push;
  - a title count while the tab is unfocused.

### 9. 2.0 changes that matter here

- The JSON:API layer was rewritten, so extensions need manual changes (see the update-2_0-api guide).
- Mithril 2.2.
- Server-marked internal links are routed by the client (§2).
- Code splitting with `preloadChunk` and idle `drainPrefetchQueue`.
- Stale-while-revalidate lists.
- An assets-revision header and a reload prompt.
- An optional service worker (`Forum/ServiceWorker.php`, `/sw`): an offline page, extension script parts, and skip paths for admin and API.
- Critical inline CSS for the body background (dark mode).
- `preconnect`/`dns-prefetch` for off-origin assets, ahead of the render-blocking stylesheet. `Document::makeHead` also puts extension `<head>` content after core CSS so overrides win the cascade, the same concern as our B2.7.
- The new first-party realtime extension with guest connections.

### Bottom line for USS Accelerator

Flarum is a client-rendered app. Its first page is per-session because it carries the CSRF token, so its rendering model does not fit an nginx-cached guest tier, and our server-rendered fragment design stays correct. Several of its navigation and realtime details do transfer, and each is cheap to add (see ideas). The highest value:
- an asset-revision check that forces a full load;
- link interception limited to a route allowlist for links inside message bodies;
- returning to a list scrolls the last-opened thread row into view;
- stale-while-revalidate on back/forward for members;
- idle prefetch of the JS each template needs;
- websocket reconnect and catch-up on visibility change and bfcache restore;
- origin-socket exclusion;
- refreshing a member's CSRF token in long-lived tabs.

## IDEAS
- **Asset/style revision check: put a revision token (XF jsVersion + style last_modified + language id hash) in the uss block and in a response header; client compares with boot value and does a full load (location.assign) instead of swapping when it differs; also push it on the Centrifugo personal channel after cache rebuild** [Flarum 2.x Frontend/Compiler/AssetsRevision.php, Api/Middleware/AddAssetsRevisionHeader.php, ForumApplication.checkAssetsRevision, realtime Listener/BroadcastAssetsRevision (P2 @ aab66838)] Server hashes forum asset manifest (admin assets excluded) to xxh128 token; embedded in boot payload and sent as X-Flarum-Assets-Revision on every API response; mismatch shows one reload prompt (fit: High. Our fallback list already includes style/language id change; adding a template/JS revision catches deploys and add-on upgrades mid-session. Token is identical for all guests so nginx cacheability is unaffected.)
- **Message-body link interception by route allowlist: intercept a.link--internal (XF already marks these) only when the path matches a known public route prefix (threads/, forums/, members/, posts/, goto/, tags/, search?...), never attachments/, data/, admin.php, api/, uploads; leave exact-current-URL links (anchors) to the browser** [Flarum 2.x framework/core/js/src/forum/utils/routeInternalLinks.ts and Formatter::configureDefaultsOnLinks] Server marks same-host links with UrlLink--internal + target=_self; one delegated document click handler compiles route patterns to regexes and calls m.route.set only on a match; anything else falls through to a normal load (fit: High. Complements our deny-list ussAccSpaExclude with an allowlist for user content, avoiding SPA fetches of attachment/upload/feed URLs that return non-HTML.)
- **List scroll-back to last opened thread: when navigating from a list (forum_view, whats-new, search) to a thread, remember the thread's content key; on back to the list restore scroll and, if that thread row is off-screen, scroll it into view below the sticky header** [Flarum IndexPage.tsx oninit/oncreate/onbeforeremove (lastDiscussion, app.cache.scrollTop)] Saves scrollTop on remove; on recreate from DiscussionPage restores it adjusted by hero height, then checks li[data-id=lastDiscussion] bounds and scrolls it under the header (fit: High. Pure client; extends our B2.5 scroll Map with data-content-key of .structItem--thread rows.)
- **Stale-while-revalidate for members on back/forward: render the LRU fragment instantly, then refetch in background and swap only if the user is still on that history entry, has not interacted, and the generation token matches; errors are swallowed** [Flarum 2.x PaginatedListState.revalidate() (common/states/PaginatedListState.ts ~L300)] Keeps current results rendered, single in-flight promise, generation counter discards stale results, failure leaves screen as is (fit: Medium-high for members (uncached, counts change). For guests skip the revalidate; nginx cache already makes refetch cheap.)
- **Idle prefetch of per-template JS: after first load, requestIdleCallback-drain a small list of XF.Loader JS/CSS needed by thread_view and forum_view (e.g. message/quick-reply/editor bundles) one at a time, ignoring errors** [Flarum 2.x common/utils/drainPrefetchQueue.ts, app.prefetch registrations in forum/routes.ts, Document::preloadChunk] ItemList of dynamic import loaders drained sequentially in idle periods after mount; server also emits <link rel=preload as=script> for chunks the route needs (fit: High. Removes script-download latency from the first SPA visit to a thread; static assets are cacheable, no PHP cost. Also consider emitting rel=preload for the fragment's html.js list before the swap.)
- **Throttled replaceState of reading position on thread pages: as the user scrolls, history.replaceState to the current page URL plus #post-N (no new entries) so refresh/share/back land on the post being read** [Flarum DiscussionPage.positionChanged() (forum/components/DiscussionPage.tsx ~L269)] PostStream reports visible start/end; URL rebuilt with near=start and replaced in window.history and app.history; members' lastReadPostNumber saved (fit: Medium. Use page URLs only (/page-N#post-M) so nginx cache keys stay bounded; do not save read state from the client (XF handles read marking server-side).)
- **Same-URL click forces refresh with replace: clicking a link whose href equals the current URL (logo, current forum tab) uses history.replace and bypasses the LRU instead of pushing a duplicate entry or doing nothing** [Flarum common/components/Link.js (replace when href === m.route.get()), common/utils/setRouteWithForcedRefresh.ts (state.key = Date.now())] Mithril route key changes force remount; replace avoids duplicate history entries (fit: High, trivial in spa.js.)
- **Realtime reconnect and catch-up: track last frame time; on visibilitychange after >5 s hidden reconnect if socket not connected or silent >65 s (always on iOS); on pageshow with persisted=true (bfcache) reconnect; after any reconnect refresh counts and re-check thread for new posts (show indicator)** [flarum/realtime js/src/forum/extend/Application.ts (RECONNECT_HIDDEN_THRESHOLD_MS, STALE_CONNECTION_THRESHOLD_MS, forceReconnect, catchUp)] bind_global updates lastFrameAt; state_change to connected after first connect triggers catchUp (revalidate lists, catchUpDiscussion only if viewingEnd) (fit: High for realtime.js; also apply pageshow persisted to the SPA (resync visitor counts and title).)
- **Origin exclusion for own actions: client sends its Centrifugo client id (X-USS-Client header) with quick-reply POSTs; server includes it as origin in the published post event; the originating tab ignores the event (or skip publish when it is the only subscriber)** [flarum/realtime extend/OwnState.ts L108-114 (X-Socket-ID), src/Push/OriginSocket.php, SendTriggerJob::onlyOriginIsConnected] Pusher protocol socket_id excluded on trigger; job skips building payload when the actor's only connection is the origin (fit: High; prevents the 'new messages' indicator appearing for the member's own reply. Minimal: compare post user_id with visitor id client-side as a fallback.)
- **Re-bind realtime handlers per SPA navigation with disposers, and re-fire channel-ready callbacks after reconnect** [flarum/realtime js/src/forum/RealtimeState.ts (onChannelsReconnected returns disposer), extend/Discussion/NewActivity.ts oncreate/onremove] Components bind on oncreate, register a reconnect callback, and unbind/dispose on onremove (fit: High; on uss-acc:navigated unsubscribe the previous thread channel and subscribe the new one, dispose on swap to avoid leaked subscriptions.)
- **Never auto-fetch on push, and if ever auto-appending new posts do it only when the reader is at the end and focused, with random jitter** [flarum/pusher 1.x index.tsx (every viewer refetches /api/discussions/{id} per newPost) vs flarum/realtime catchUpDiscussion.ts (syncEnd only if wasViewingEnd); SendTriggerJob comment on #5174 public fan-out cost] 1.x caused per-viewer API GET per post; 2.x pushes per-user rendered payloads via internal API jobs (O(connected members) renders per event) and refuses post events on public (fit: Confirms our id-only events + indicator design; document it as a deliberate choice.)
- **Unfocused tab title counter for new posts: when a post event arrives and !document.hasFocus(), set '(N) title' and reset on focus** [flarum/pusher and realtime DiscussionPage handlers (app.setTitleCount, window focus once)] Application.titleCount prefixes document.title; cleared on focus (fit: High, small; integrate with XF.pageTitleCache handling we already reset on SPA swaps.)
- **Keep members' CSRF token fresh in long-lived SPA tabs: include current csrf in the uss block for members only and update XF.config.csrf and html[data-csrf]; never for guests** [Flarum Application.transformRequestOptions reads rotated X-CSRF-Token response header; realtime exempts websocket.auth because tokens time out after inactivity (extensions/realtime/extend.php ~L130)] Every response may carry a fresh token which the client stores in app.session.csrfToken (fit: Medium; members are uncached so no cache impact. Verify against XF's own token expiry/refresh behaviour before relying on it.)
- **Offline-aware fallback: if the SPA fetch fails with a network error and navigator.onLine is false, show an XF flash message and keep the page instead of location.assign (which would show the browser error page)** [Flarum 2.x Forum/ServiceWorker.php + OfflineController (offline page, skip admin/api), forum/utils/registerServiceWorker.ts] Service worker serves a versioned offline page on navigation failure; unregisters itself cleanly when disabled (fit: Medium for the simple client check; a full service worker is out of scope (cache interplay with nginx).)
- **Update rel=prev/next alongside canonical on swap, mirroring server pagination hints** [Flarum Frontend/Document.php makeHead (canonical with ?page, rel prev/next from page/hasNextPage)] Document holds page/hasNextPage and emits link tags; no-JS noscript content offers prev/next links (fit: Low-medium; cheap addition to the uss block (prevUrl/nextUrl) so head stays consistent with a full load.)
- **Wrap each injected page-script / navigated hook in try/catch and report once, so one broken add-on script cannot break navigation** [Flarum Application.boot() initializer loop collecting caughtInitializationErrors and showing an alert per failing extension] Each initializer run in try/catch; errors surfaced after mount with extension name (fit: High; aligns with our 'any exception -> full load' rule but lets non-critical hook failures avoid a full reload.)
