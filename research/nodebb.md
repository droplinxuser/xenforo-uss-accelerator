# NodeBB's "ajaxify" SPA and socket.io realtime: source study, with notes on what USS Accelerator can borrow

**Source:** NodeBB `master` at commit `6c8bef2f76027b2886e961e64c341b4780aafad9`. I downloaded each file below and read it directly; nothing here comes only from search snippets.

Permalink base: `https://github.com/NodeBB/NodeBB/blob/6c8bef2f76027b2886e961e64c341b4780aafad9/`. Line numbers refer to that commit.

**Files read:**
- `public/src/ajaxify.js`
- `public/src/app.js`
- `public/src/sockets.js`
- `public/src/modules/hooks.js`
- `public/src/modules/navigator.js`
- `public/src/client/topic.js`
- `public/src/client/topic/events.js`
- `public/src/client/topic/posts.js`
- `public/src/client/infinitescroll.js`
- `src/routes/helpers.js`
- `src/routes/api.js`
- `src/routes/index.js`
- `src/middleware/render.js`
- `src/middleware/index.js`
- `src/middleware/csrf.js`
- `src/middleware/ratelimit.js`
- `src/socket.io/index.js`
- `src/socket.io/meta.js`
- `src/socket.io/helpers.js`
- `src/api/helpers.js`
- `src/meta/templates.js`

The hooks docs page (docs.nodebb.org/development/plugins/hooks/) confirms the server-side `filter:middleware.render` and `filter:<template>.build` hooks. It does not document the client-side ajaxify hooks, so for those the source is the only reference. Nothing was behind Cloudflare.

## 1. Architecture in one paragraph

Each page has one controller and one URL, registered twice:
- **HTML route:** `GET /<route>` with the full middleware chain plus `middleware.buildHeader`.
- **JSON route:** `GET /api/<route>` with the same middlewares and the same controller, but no header build (`src/routes/helpers.js` L9-38, `setupPageRoute`).

A blanket `router.all(/^\/+api.../, middleware.prepareAPI)` sets `res.locals.isAPI = true` (`src/routes/index.js` L136, `src/middleware/index.js` L130-133). The overridden `res.render` in `src/middleware/render.js` (L29-120) builds `options` and stops at that flag:
- **JSON route:** returns `res.json(options)`, the raw template data. It is not HTML.
- **HTML route:** renders header, content and footer with Benchpress, then embeds the same `options` object as `<script id="ajaxify-data">window._ajaxifyData=…</script>`, escaping `</` as `<\/`.

The `options` object holds:
- page data and `template:{name, [name]:true}`
- `bodyClass`
- `widgets` (rendered server-side per template)
- `_header.tags` (meta and link tags)
- `loggedInUser`, `url` and `title`

On the client, `ajaxify.go()` fetches `/api/<path>`, then renders the precompiled Benchpress template `data.templateToRender || data.template.name` in the browser and replaces `#content`.

Templates are compiled to JS at build time (`src/meta/templates.js` L105-132, `Benchpress.precompile`). The client loads them lazily: `ajaxify.loadTemplate` fetches `/assets/templates/<name>.js` and evaluates it with `new Function('module', script)` (`ajaxify.js` L491-512). That means Benchpress runs the same template on both sides: server for the first load, browser for later navigations.

**Transfer verdict:** the routing pattern transfers ("same controller, alternate output selected by a flag") and is what our `ussspa` response type already is. Client-side templating does **not** transfer. XenForo templates are PHP-compiled with no JS runtime, and the JSON-data approach is exactly what made the field-survey add-on and XF's `json` type CSRF-gated. Our design is right to send server-rendered HTML fragments.

## 2. Link interception

**Delegated click.** One delegated handler, `$(document.body).on('click','a', …)` (`ajaxify.js` L586-663), is installed only if `history.pushState` exists (progressive enhancement, L665-668). It returns early for `target != ''` and for any protocol other than http/https. It acts only on a plain left click: no ctrl, shift or meta, and `e.which === 1`.

**`ajaxify.check()` is tri-state** (L30-87):
- `true`: ajaxify the link.
- `false`: let the browser handle it.
- `null`: call `preventDefault` and do nothing.

How links are classified:
- An element with `data-ajaxify="false"` gets `false` if the link is external, or `null` if internal. This is the per-link opt-out.
- Empty, `#` or `javascript:` hrefs get `null`.
- Internal links ending `.rss`, `/sitemap*.xml`, or under `/uploads`, `/assets/` or `/api/` get `false` (hard-coded deny prefixes).

**Same-path hash links.** If `location.pathname === this.pathname && this.hash`, the handler only sets `location.hash`, with no fetch (L605-607).

**Unsaved changes.** When `app.flags._unsaved === true`, a confirm modal opens before navigating (L635-649).

**Outgoing links** can be rewritten to an `/outgoing?url=` interstitial, or forced into a new tab with `opener=null` (L611-627).

**Admin boundary.** Client-to-admin and admin-to-client moves are a hard `window.open(url,'_top')` (`handleRedirects`, L170-182). This is a "section change means full load" rule.

**Double-click guard.** If the same URL is requested again within 500 ms it is ignored (L95-100). A navigation already in flight is aborted with `apiXHR.abort()` (L112-114).

**Cancellable start.** `ajaxify.start()` fires `action:ajaxify.start` with a mutable `{url}` payload. If a listener sets `url` to null, the navigation aborts (L120-126, L184-197).

**Transfer:**
- Add a declarative per-link opt-out attribute (`data-uss-spa="false"`) next to the admin regex list.
- Add the 500 ms same-URL debounce.
- Make the `uss-acc:before-navigate` event cancellable by mutating its detail.
- NodeBB has no hover or mousedown prefetch and no client cache. Our B2 intent-prefetch and LRU are ahead of it.

## 3. Request shape and caching

`ajaxify.loadData` (L444-489) makes this request:
- `$.ajax({url: relative_path + '/api/' + url, cache:false, headers:{'X-Return-To': app.previousUrl}})`
- jQuery's `cache:false` appends a `_=<timestamp>` cache-buster.
- `X-Return-To` carries the previous URL, used for post-login return.

On the server, `render.js` unconditionally sets `cache-control: private, no-cache` (L50). The payload is also per-visitor (`loggedInUser`, `privileges`, `loggedIn`), so NodeBB does **no** shared or HTTP caching of its SPA responses. Every navigation is a full controller run.

Infinite scroll uses the same endpoint with query parameters (`scroll.loadMoreXhr`, `infinitescroll.js` L89-106). `scroll.removeExtra` (L108-127) caps how many items stay in the DOM and corrects `scrollTop` by the height that was removed above the viewport.

**Transfer:** the contrast confirms our design choice. NodeBB's per-user JSON is why it cannot cache, while our guest frame is identical for every guest and nginx-cacheable. Two lessons:
- Never add a cache-buster parameter (`_=`) or a request header that varies per visitor (such as `X-Return-To`) to guest SPA requests.
- The DOM cap with scroll compensation is worth having if we ever add infinite scroll or Centrifugo-appended posts on very long pages.

## 4. CSRF

Page GETs under `/api/*` carry **no CSRF token**:
- `setupPageRoute` does not include `applyCSRF`.
- CSRF is applied only to `/api/config`, where the token is issued, and to POST/upload routes (`src/routes/api.js` L13, L28-36).
- `src/middleware/csrf.js` (csrf-sync) reads the token from the `x-csrf-token` header, the body (`csrf_token`/`_csrf`) or the query (`_csrf`).

NodeBB relies on the same reasoning we documented in B2: a GET returns only what the user could already see, and the JSON is same-origin with no CORS.

The **socket.io handshake**, however, must carry `query:{_csrf: config.csrf_token}` (`public/src/sockets.js` L13-22). It is validated in `allowRequest` with `csrf.isRequestValid` (`src/socket.io/index.js` L43-59). Origins are restricted through `cors.origin` in production (L60-73), which guards against cross-site WebSocket hijacking with cookie auth.

**Transfer:**
- This validates our token-less `ussspa` GET.
- For Centrifugo, the equivalents are a JWT connection token, which already proves session ownership, plus Centrifugo's `allowed_origins`. Set both and never rely on cookies alone.

## 5. Rendering, history and scroll

**Render.** `renderTemplate` (L263-282):
- fires `action:ajaxify.loadingTemplates`
- runs `benchpress.render(tpl, data)`
- swaps the old `bodyClass` for the new one on `<body>`
- replaces `$('#content').html(html)`
- calls `ajaxify.end()`, then `updateTitle()` and `updateTags()`

The `.ajaxifying` class on `#content` and `#footer` is the loading state, toggled around the fetch.

**Title.** `updateTitle` (L284-302) applies `config.titleLayout` (`{pageTitle} | {browserTitle}`) and truncates the page title to 60 characters.

**Head tags.** `updateTags` (L304-348) deletes and re-adds whitelisted head tags from `data._header.tags`:
- meta: `title`, `description`, `/og:.+/`, `/article:.+/`, `robots`
- link: `canonical`, `alternate`, `up`
- only whitelisted attributes are copied
This is broader than our B design (canonical plus description only). `robots` matters: navigating from a `noindex` page must not leave a stale tag, and vice versa.

**History.** `updateHistory` (L199-213) uses `pushState({url}, '', path)`, or `replaceState` when the navigation is "quiet". A navigation is quiet when it targets the current page (L106-108), on `ajaxify.refresh()`, and on popstate. History is updated **after** the data arrives, and not for 302/308 errors (L131-138), so failed redirects never leave a dead history entry.

**popstate** (L560-574):
- If `state.url` is set, it closes open dropdowns and tooltips (`handleTransientElements`), then calls `ajaxify.go(state.url, cb, true)`, which always refetches because there is no cache. It then fires `action:popstate`.
- A `{url:null, returnPath}` state is handled specially for modals.

**bfcache fix.** On `pageshow` with `ev.persisted`, if `#content` still has `.ajaxifying`, the page calls `ajaxify.refresh()` (L576-584). This fixes the case where a full-page redirect happened mid-navigation and the page was frozen in the back/forward cache with a spinner.

**Scroll.**
- `history.scrollRestoration = 'manual'` (L26-28).
- `ajaxify.end()` calls `scrollTo(0,0)` except on the cold load. On topic pages it then scrolls to `ajaxify.data.postIndex` (L350-361). The post index is part of the URL (`/topic/<slug>/<index>`), so scrolling to it avoids a flash of the wrong posts.
- NodeBB does **not** store pixel offsets per history entry. Instead the topic page rewrites the URL as the reader scrolls: `Topic.navigatorCallback` calls `history.replaceState` with `topic/<slug>/<index>` when `ajaxify.data.updateUrlWithPostIndex` is set (`client/topic.js` L490-516).
- So back and forward restore to the **post** the reader was on, which is robust against images loading late and changing heights. The same callback also marks the topic read when the reader reaches the end, and updates a local bookmark.

**Transfer:**
- Adopt the meta/link whitelist sync.
- Adopt the `pageshow` persisted fix.
- Update history only after a successful response.
- Combine B2 #5 (scroll Map) with anchor-based restore: store `{postId, offsetWithinPost}` of the topmost visible `.message` in `history.state` through `replaceState` (throttled). On back/forward, scroll to that element. Use pixel offsets only for non-thread pages.
- Rewriting the visible URL to `/posts/N/` is not recommended for XF. It would change canonical and cache keys. Keeping the anchor in `history.state` has the same benefit.

## 6. Lifecycle, script loading and plugin hooks

**Cold load uses the same path.** `ajaxify.coldLoad()` runs once from the footer. It calls `start` → `updateHistory(url, true)` → `end`, then fires `action:ajaxify.coldLoad` (L159-164). Page modules therefore initialise identically whether the page was server-rendered or swapped in; `ajaxify.isCold()` distinguishes the two cases (`count <= 1`).

**`ajaxify.end`** (L350-371):
1. Scroll handling.
2. `ajaxify.loadScript(tpl_url, …)`. When all scripts have run, it fires **`action:ajaxify.end` {url, tpl_url, title}** and flushes hook logs.
3. `ajaxify.widgets.render(tpl_url)`.
4. Fires `action:ajaxify.contentLoaded`.
5. `app.processPage()`: nav highlight by pathname prefix, timeago and tooltips (`app.js` L247-253).

**`ajaxify.loadScript`** (L389-442) builds `scripts: ['forum/' + tpl_url]`:
- fires `action:script.load`, then **`filter:script.load`**, which lets plugins append module names or functions for that page
- loads each module with `app.require`, which uses webpack chunked dynamic `import()` per `forum/`, `admin/` and `modules/` (`app.js` L121-147)
- fires `static:script.init` {tpl_url, name, module}, which lets a plugin replace or wrap core logic
- calls `module.init()`
So each page is "the module named after its template, with an `init()`".

**Cleanup.** `ajaxify.cleanup` runs before every navigation (L528-533):
- `app.leaveCurrentRoom()` leaves the socket room
- `$(window).off('scroll')`, which bluntly removes every scroll handler
- destroys Bootstrap tooltips
- fires `action:ajaxify.cleanup`

Page modules also clean themselves up on `action:ajaxify.start`. For example, the topic page removes its socket listeners and disables the navigator (`client/topic.js` L32-40).

**Hook bus** (`public/src/modules/hooks.js`):
- `action:` hooks are fire-and-forget. They are also re-triggered as jQuery window events for backwards compatibility.
- `filter:` hooks are a sequential promise chain that transforms data.
- `static:` hooks run with `allSettled` and isolate exceptions per listener.
- **`hooks.onPage()` / `registerPage()`** registers a listener that is automatically unregistered on the next `action:ajaxify.start` (L69-80). This is the key tool against leaks in long-lived SPAs.
- `hooks.one()` runs once.

On the server, plugins shape SPA and HTML data identically through `filter:<template>.build` and `filter:middleware.render` (`render.js` L52-69), because both outputs come from the same `options` object.

**Transfer:** XF already activates JS per inserted fragment (`XF.activate` / `data-xf-init`) and ships per-template JS in the reply's `js` list, so we do not need per-template modules. The event vocabulary and the page-scoped listener API are worth copying:
- Fire `uss-acc:start` (cancellable), `uss-acc:cleanup`, `uss-acc:loaded` (after swap, before scripts) and `uss-acc:navigated` (after scripts, `{url, template, cold}`).
- Fire them on the cold load too, so add-on authors write one init path.
- Expose `USS.spa.onPage(type, fn)`, which auto-removes listeners at the next navigation.
- Do the opposite of `$(window).off('scroll')`: track our own listeners and remove only those.
- Highlighting nav by URL prefix as a fallback matches NodeBB's `highlightNavigationLink`.

## 7. Errors and fallback

`onAjaxError` (L215-261):

| Response | NodeBB behaviour |
|---|---|
| 400, 403, 404, 500, 502, 503 | Renders the **error template in place** (`renderTemplate(url, '404', responseJSON)`), keeping the SPA shell and the history entry. |
| 502 | Retried **once** (`retry` flag) before being shown as 500. |
| 401 | Toast, remembers `previousUrl`, full navigation to `/login`. |
| Network status 0 | Mapped to 500 with `[[error:no-connection]]`. |
| Aborts | Ignored. |

**Redirects.** XHR follows 3xx transparently, so NodeBB answers API redirects with **HTTP 200 + an `X-Redirect` header + a JSON body** holding the target, or `{external: url}` for SSO and external targets (`controllers/helpers.js` L168-186, `ajaxify.js` L460-468). The client then:
- follows a relative target with `ajaxify.go`
- does a full `location.href` for absolute http(s) or `external` targets
- sanitises the target with `utils.isSafeHref`

**Transfer:**
- XF's `{status:'ok', redirect}` already fits.
- Add a single retry for 502/504.
- Render XF error and no-permission replies in place, since `ussspa` already returns the error frame, rather than always falling back to a full load.
- Run every redirect target through a same-origin and safe-scheme check.

## 8. socket.io realtime

**Who connects.** Every visitor with `uid >= 0` connects, guests included (uid 0). `autoConnect:false`, then `socket.connect()` (`sockets.js` L13-48). Transports default to `['polling','websocket']`. Clusters require the Redis adapter (`src/socket.io/index.js` L32-39).

**Rooms on connect** (L139-147):
- `uid_<uid>` and `online_users` for members
- `online_guests` for guests
- `sess_<sessionId>` for everyone
The server then emits `checkSession` with its uid. If that uid differs from `app.user.uid`, the client disconnects and shows a session-mismatch message (`sockets.js` L88-92, L124-134). `event:invalid_session` forces logout.

**One page room per socket.** `app.enterRoom('topic_<tid>')` runs on topic init (`client/topic.js` L48). The server-side `meta.rooms.enter` (`src/socket.io/meta.js` L30-81):
- refuses guests (`if (!socket.uid) return`)
- re-checks `topics:read` and the deleted/scheduled flags, or category `read`
- forbids joining other users' `uid_` or `chat_` rooms
- leaves the previous room, then joins the new one, so each socket is in at most one page room
`ajaxify.cleanup` calls `leaveCurrentRoom` on every navigation, and `ajaxify.go` reconnects a dropped socket before navigating (L90-93).

**What goes where:**
- **Topic room events:** in-topic mutations such as votes, edits, deletes, locks and pins are emitted to `topic_<tid>` (`src/api/helpers.js` L139-160). The topic page binds about 20 `event:*` handlers and unbinds them on navigation (`client/topic/events.js` L18-59).
- **New posts:** these are **not** broadcast to the topic room. `SocketHelpers.notifyNew` (`src/socket.io/helpers.js` L20-80) takes **all online uids** and filters them by `topics:read` privilege, watch/ignore state and blocks, with plugin filters. It then emits `event:new_post` / `event:new_topic` individually to each `uid_<uid>` room, so cost is O(online users) per post.
- **Client merge:** the topic page accepts the post only if its `tid` matches `ajaxify.data.tid`. It re-derives the edit/delete tool flags from `ajaxify.data.privileges` and renders the post client-side (`client/topic/posts.js` L20-80).
- **Notification counts:** pushed as `event:notifications.updateCount` to `uid_<uid>` (helpers L195).

**Load limits:**
- A per-socket flood check: more than 100 emits per 10 s disconnects the socket (`src/middleware/ratelimit.js`, applied in `onMessage` L195-198 except for `admin.*`).
- Session revalidation and IP blacklist checks run on every message.
- Nothing else: no presence throttling, and guests hold sockets.

**Transfer to Centrifugo:**
- Keep **members only** (NodeBB's guest sockets are pure cost).
- Use a per-thread channel subscribed on SPA navigation and unsubscribed on leave, with at most one page channel at a time, mirroring `enterRoom`/`leaveCurrentRoom`.
- Authorise it with a short-lived subscription token minted by XF only when `canView()`, the equivalent of the room privilege re-check.
- Keep per-user channels (`#<userId>`) for badge counts.
- For new posts, publish a tiny `{postId, threadId}` event to the thread channel instead of a per-user fan-out with rendered data. The client then fetches the post HTML: for guests through the nginx-cached fragment, if guests ever get realtime, and for members through the normal permission-checked path. This avoids NodeBB's O(online users) loop and per-user rendering.
- Compare the user id on (re)connect with the page's user id, and force a full reload on mismatch.
- Reconnect a dropped socket on the next SPA navigation.
- Use Centrifugo's client command rate limits, the equivalent of `isFlooding`.

## 9. What NodeBB does not do, where our design is ahead

- No prefetch.
- No client response cache: back/forward always refetches.
- No shared HTTP cache: everything is `private, no-cache` plus a cache-buster.
- No "reload after N navigations".
- No abort token beyond aborting one XHR.
- The full page data JSON is duplicated into the first HTML page.
- Templates are evaluated with `new Function`, which needs a `script-src 'unsafe-eval'`-like CSP allowance.

Our B/B2 design avoids all of these, so take NodeBB's lifecycle and event structure, not its data flow.

## IDEAS
- **Tri-state link check plus a declarative per-link opt-out attribute (data-uss-spa="false"), next to the admin exclude list. Hard-coded deny for .rss, sitemap*.xml, attachments/data/ and /js/ paths.** [NodeBB public/src/ajaxify.js L30-87 (ajaxify.check, data-ajaxify="false") https://github.com/NodeBB/NodeBB/blob/6c8bef2f76027b2886e961e64c341b4780aafad9/public/src/ajaxify.js#L30-L87] check(a) returns true (SPA), false (browser default) or null (preventDefault, no-op for #/javascript: hrefs). An attribute on the link or an ancestor opts out without admin config. (fit: Direct fit. Lets XF template authors and add-ons mark links as non-SPA without touching ussAccSpaExclude.)
- **Ignore a repeat navigation to the same URL within 500 ms.** [ajaxify.js L95-100] Keep requestedPage and timestamp; if the same URL is requested again within 500 ms, return true (handled) without a new fetch. (fit: Complements the B2 AbortController and stops double-tap duplicate PHP renders for members. Trivial to add.)
- **Cancellable start event: listeners can mutate or veto the URL before the fetch.** [ajaxify.js L120-126, L184-197 (action:ajaxify.start with mutable payload; url null aborts)] Dispatch uss-acc:before-navigate with detail {url}; if a listener sets detail.url = null or calls preventDefault, abort and leave the page untouched. (fit: Fits the event-based client. Gives add-ons (editors, games, media players) a veto without the core dirty-form heuristics.)
- **Page-scoped listener API that auto-unregisters at the next navigation.** [public/src/modules/hooks.js L69-80 (hooks.onPage/registerPage cleared on action:ajaxify.start)] USS.spa.onPage(target, type, fn) records listeners in a Set; on uss-acc:start, remove them all. Track only our own listeners, unlike NodeBB's blunt $(window).off('scroll'). (fit: Strong fit for memory hygiene across many SPA navigations; could let ussAccSpaReloadAfter be raised.)
- **One lifecycle for cold and warm loads: fire uss-acc:loaded and uss-acc:navigated (with cold:true) on the first server-rendered page too.** [ajaxify.js L159-168 (coldLoad calls start/updateHistory/end), L350-371 (ajaxify.end fires action:ajaxify.end after scripts, plus contentLoaded)] On DOMContentLoaded, replaceState({ussSpa:1, url}) and dispatch the same events a swap dispatches, with {url, template, cold}. Separate events: start (cancellable), cleanup, loaded (DOM swapped), navigated (scripts done). (fit: Fits; add-on authors and ussAccSpaPageChangeJs need only one init path. No server change.)
- **Sync a whitelist of head tags on every navigation: meta description, robots, og:*, article:*, and link canonical/alternate/prev/next.** [ajaxify.js L304-348 (updateTags whitelists) and render.js _header.tags] Server puts the head tags PAGE_CONTAINER would print into the uss block as [{tag, attrs}]. Client removes whitelisted old tags and re-creates new ones, copying only whitelisted attributes. (fit: Extends B (canonical + description only). Robots matters most (noindex pages); og tags help share previews generated from the live DOM. Guest-safe since the values are page-level.)
- **Update history only after a successful response, and use replaceState for same-URL and refresh navigations.** [ajaxify.js L106-108, L131-138, L199-213] pushState after the 200 response (not on 302-style replies); if the target equals the current URL, or this is a refresh or popstate, use replaceState. (fit: Fits the XF.History-based design; prevents dead or duplicate history entries.)
- **bfcache recovery: on pageshow with persisted, if the page was frozen mid-navigation, refresh it.** [ajaxify.js L576-584] Set a 'navigating' flag on <html>. In the pageshow handler, if ev.persisted and the flag is set, clear the action indicator and re-run the navigation, or location.reload(). (fit: Fits; covers full-load fallbacks and external redirects started mid-navigation. Also reconnect Centrifugo on persisted pageshow.)
- **Anchor-based scroll restoration for threads: store the topmost visible post id and its offset in history.state instead of a pixel offset.** [client/topic.js L490-516 (navigatorCallback replaceState with post index), ajaxify.js L26-28 (scrollRestoration manual), L350-361 (scroll to postIndex after render)] Throttled scroll listener: find the first .message whose bottom is below the viewport top and replaceState({...state, anchor:{postId, dy}}). On back/forward, after the swap, scroll to #js-post-ID minus dy; fall back to the pixel Map from B2 #5. (fit: Better than pixel memory on XF thread pages, where images, embeds and the RenderCache change heights. Leave the visible URL unchanged so canonical and nginx keys are unaffected.)
- **Render error replies in place and retry once on 502/504; 401 goes to login with a return path; network status 0 shows a 'no connection' notice instead of a reload loop.** [ajaxify.js L215-261 (onAjaxError)] ussspa returns XF's error and no-permission frames with their status code; the client swaps them in like any page (keeping history). 502/504 get one silent retry; other non-JSON or unexpected replies get a full load. (fit: Fits Spa\Renderer: XF Error and Message replies already render via the same frame. Fewer full reloads during an origin hiccup, with a bounded retry.)
- **Safe redirect following: sanitise every redirect target, send external and SSO targets to a full load, and follow same-origin targets through the SPA.** [controllers/helpers.js L168-186 (200 + X-Redirect + JSON body), ajaxify.js L241-256 (utils.isSafeHref, external)] For XF {status:'ok', redirect}: check URL origin and http(s) scheme. Same origin means XF.History.replace plus refetch (max 3 hops); otherwise location.assign. (fit: Already mostly in B; add the explicit scheme/origin check so a javascript: or data: redirect target can never execute.)
- **One page channel per connection: subscribe to the thread channel on SPA navigation and unsubscribe on leave, with a server-side permission check at subscribe time.** [src/socket.io/meta.js L30-95 (rooms.enter with privilege recheck, leave previous), app.js L150-185, ajaxify.js L528-533 (cleanup leaves room)] On uss-acc:navigated for a thread page, request a short-lived Centrifugo subscription token from XF (issued only if thread canView()), subscribe to thread:<id>, and unsubscribe from the previous one in cleanup. Members only. (fit: Direct fit for Feature C. Avoids keeping every visited thread subscribed and enforces XF permissions per subscription, like NodeBB's room re-check.)
- **Publish a tiny 'new post' event to the thread channel and let the client fetch the HTML; avoid a per-user fan-out with rendered payloads.** [src/socket.io/helpers.js L20-80 (notifyNew loops all online uids, privilege-filters, emits to each uid_ room); client/topic/posts.js L20-80 (client re-derives privileges and renders)] On post insert, publish {postId, threadId, position} to thread:<id>. The client, if on the last page, GETs the rendered post (permission-checked, RenderCache-backed) and appends it; otherwise it shows a 'N new replies' bar. (fit: Fits server rendering and cuts the O(online users) loop NodeBB pays per post. Uses existing XF permission checks on the fetch.)
- **Check the user id on (re)connect and handle mismatches.** [src/socket.io/index.js L139-147 (emit checkSession uid), public/src/sockets.js L88-92, L124-134] The Centrifugo connect token carries the user id. On connect or reconnect, compare it with the page's XF.config.userId (and the SPA uss.userId); on mismatch, disconnect and full-reload (logged in or out in another tab). (fit: Fits; mirrors the B rule of a full load on user id change and covers the realtime side.)
- **Reconnect a dropped realtime connection on the next SPA navigation; rate-limit client commands.** [ajaxify.js L90-93 (app.reconnect on go), src/middleware/ratelimit.js (100 emits/10 s then disconnect)] In uss-acc:start, if the Centrifuge client is disconnected, call connect(). Configure Centrifugo client command rate limits rather than custom code. (fit: Fits; low effort, and avoids silent stale badge counts after laptop sleep.)
- **Cap DOM size when appending posts live, compensating scrollTop for nodes removed above the viewport.** [public/src/client/infinitescroll.js L108-127 (removeExtra)] When realtime appends would push a thread page past N posts, remove from the top and add back the removed height to scrollTop so the reader does not jump. (fit: Optional; only needed if live append or infinite scroll lands. Pure client.)
- **Do not copy: cache-busters, per-user JSON, X-Return-To headers, guest sockets, embedded page-data JSON, new Function templates.** [ajaxify.js L449-454 (cache:false, X-Return-To), render.js L50 (private, no-cache), L94-105 (window._ajaxifyData), ajaxify.js L491-512 (new Function), sockets.js L45-48 (guests connect)] These are why NodeBB cannot use a shared cache and pays socket cost for guests; each conflicts with the nginx guest cache or CSP. (fit: Negative guidance: confirms the B/B2 choices (HTML fragments, guest-identical replies, members-only realtime).)
