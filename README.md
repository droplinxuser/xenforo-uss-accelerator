# USS Accelerator (XenForo 2.3 add-on)

Add-on ID `USS/Accelerator`, version 1.2.6 (`1020670`). Requires XenForo 2.3.0+ (built and checked
against the 2.3.14 sources) and PHP 8.5+ (8.6 is the rollback series and must also work).

The add-on is built for the `setup.sh` stack: compiled nginx with the guest `fastcgi_cache`
(server-configs-nginx `h5bp/php_xf.conf`), source PHP-FPM, MariaDB, and Valkey on
`/run/valkey/valkey.sock`. SV RedisCache uses that Valkey for the XenForo cache and for sessions.

Guests on cacheable URLs never reach PHP, so the add-on works on everything else: logged-in
members, guest cache bypasses and cache misses. [DESIGN.md](DESIGN.md) is the design contract and
describes the implementation in detail.

> **Status.** 1.0.x was installed, tested end to end and benchmarked on XenForo 2.3.14
> ([BENCHMARKS.md](BENCHMARKS.md)); gains marked "estimate" below are still reasoned from the source.
> 1.1.0 (live threads, live direct messages, live notifications, Messenger, SPA theme mode) passed
> its end-to-end suites on a 2.3.14 test forum on four style setups (default, a heavily customised
> PAGE_CONTAINER, a dark variation, RTL), and pages without live UI run the same number of queries
> with it on and off. 1.1.1 was A/B-benchmarked on the Intel (Xeon E-2236) test host
> ([BENCHMARKS.md](BENCHMARKS.md)) and passed a 12-member, 10-minute live load test on one thread
> with browser observers. The repository's no-regression gate applies: a feature becomes a default
> only after the [benchmark plan](#benchmark-plan) shows no tier losing req/s or p99 beyond noise on
> the Intel test host (the AMD test host no longer exists). 1.2.5 also passed a live run on a public test
> board with a real certificate: 12 members plus browser observers, and a big-forum run with 100+ members.

## Features

All features are off when `ussAccEnabled` is off. Each feature also has its own switch, and on
any exception the add-on logs it (`USS Accelerator: ` prefix in the server error log) and lets
core behaviour continue. The default path adds no database queries and no cache round trips:
settings come only from the preloaded options and from `config.php`.

### A. Server CPU and latency for uncached pages

| Part | What it does | Why (estimate, unmeasured) |
|---|---|---|
| A1 Early flush (`Defer`) | After the response is built and the session saved, calls `fastcgi_finish_request()` and only then runs the deferred work. With nothing deferred the request ends exactly as in core. Only for requests that went through XenForo's dispatcher in the public app under PHP-FPM; skipped in debug mode and for file and stream responses. | XenForo never calls `fastcgi_finish_request()`. Shutdown work (read marks, view counts, session activity, cache writes, push) currently delays the bytes the visitor is waiting for. |
| A2 Deferred thread writes | On a member's thread view (GET only), `logThreadView` runs after the flush; the read mark stays synchronous so the next page never shows the thread as unread. POST, API and job paths stay synchronous. | Takes the view-count write off the critical path of the most common member page. |
| A3 Activity throttle | Writes a member's `xf_session_activity` row at most once per interval (default 60 s, capped at a tenth of XenForo's "Online status timeout", 90 s with the default 15 minutes), after the flush. Guests always take the core path. | Removes one `INSERT … ON DUPLICATE KEY UPDATE` from most member page views. The "current location" in the online list can lag by up to the interval; online status is kept, because the cap gives at least ten writes per timeout window. |
| A4 Session write elision | Skips the session SET when the session data has not changed and was written within the last quarter of the session lifetime. Never skips when the session id changed. | Saves one serialize and one Valkey SET per member page. Trade-off: an idle session can expire up to lifetime/4 earlier (1 h with the 4 h default). |
| A5 Emoji fast path | `EmojiFormatter::formatEmojiToImage()` returns text that has no byte ≥ 0x80 unchanged without running the emoji regex, and builds the rule set once per request. It was checked against the source that the regex cannot change pure-ASCII input. | The unicode emoji regex runs on every formatted string. |
| A6 Post render cache | Caches the rendered HTML of post bodies (`bb_code` in `post` context) in the XenForo cache (Valkey) and fetches a whole thread page with one multi-get. Assets and page params that the render adds (CSS, JS, inline JS/CSS, `hasLb`, `jsState`) are replayed on a hit. The key covers every viewer-dependent input found in the renderer (attachment permission, ignored quoted members, third-party cookie consent for media, style, language, host and base path, attachments, unfurl state and a global epoch); the message itself is hashed with xxh128. Not cached: requests whose Host header is not the board URL's host (aliases, IPs, random values), posts using tags outside the whitelist, `[EMBED]`, pending unfurls, non-GET requests, renders that contain the CSRF token, renders with template errors, and entries over the size limit. | BB code parsing and rendering is usually the largest PHP cost of a thread page. |
| A7 Server-Timing | Optional `Server-Timing` (`app`, `dispatch`, `render`, `db;desc="N queries"`, `rc;desc="hit/miss/skip"`) and `X-USS-Acc: rc=hits/misses/skips` headers, for administrators or all members. **Never sent to guests.** | For benchmarking and verification only. |

Render cache epoch: saving or deleting an add-on, BB code, media site, language, option (only when
its value changes), phrase, smilie, style, style property, template or template modification raises
the epoch once per request, after commit. Install, upgrade, rebuild and enabling or disabling the
add-on raise it too. The TTL is the backstop for everything the key cannot see.

### B. SPA navigation

Members by default (`ussAccSpa = members`). Same-site link clicks and GET form submits fetch the
destination with `_ussSpa=1` added, as a plain same-origin `fetch` with no `X-Requested-With` and no
`_xfToken`. The server routes the request as a normal HTML page (so canonical-URL and page
redirects apply and there is no CSRF check) and only renders the final reply differently: XenForo's
own JSON reply whose HTML is a *frame*, a verbatim copy of PAGE_CONTAINER's `.p-body-inner` region
without the notices, plus a `uss` block (title, section, navigation and sub-navigation markup, head
tags, quick-search box, style, language and user ids, asset revision, error code). The client swaps
the region between the `<!--ussAcc:frame-->` markers, updates the title, head tags and navigation,
loads new CSS and JS through XenForo's loader, and fires `xf:page-load-complete` and its own events.

- **Request handling.** The server strips `_ussSpa` from the request input, `REQUEST_URI` and the
  superglobals before routing, so links, canonical URLs and redirects never carry it. The reply is
  switched to the internal `ussspa` response type after the controller has run
  (`dispatcher_post_dispatch`); XenForo forces a CSRF check on every `js*` type, so the SPA never
  uses `json`. Non-HTML replies (downloads, XML, RSS) are never rendered as frames: the client gets
  a `forceFull` answer and loads the URL normally.
- **Errors in place.** 4xx error pages render inside the frame and keep the history entry; 502/504
  get one retry after 300–800 ms, then a full load; a network error while offline shows a flash
  message and keeps the page.
- **Intent warms.** Members start the request on `mousedown` (on touch, after the finger has stayed
  60 ms), never on hover; guests (only with `ussAccSpa = all`) also on a 75 ms hover. The warm *is*
  the navigation request, so no extra PHP render happens when the click follows. At most two in
  flight; none on Save-Data or 2G.
- **Cache.** Memory only: click warms live 10 s, back/forward entries 10 minutes; 20 entries or
  about 4 M characters; conversations, account pages and error frames are never kept; cleared when
  the user, style, language or asset revision changes.
- **Full-load fallback** for anything the client cannot handle: non-JSON replies, a missing `uss`
  block, `forceFull` (page uses another container, style outside `ussAccSpaStyleIds`, a template
  that sets `<xf:page option="ussAccForceFull" value="1" />`, non-HTML reply), a style, language,
  user or asset-revision change (JS or style updated since the page loaded), the reload-after limit,
  excluded routes, dirty forms and editors with content, links or forms inside
  `data-uss-spa="false"`, and any exception.
- **Scroll.** Back/forward restores the position anchored to the message that was on screen;
  returning to a list scrolls the last opened row into view. `#post-N` links to a post already on
  the page scroll without a fetch.
- **Guest-cache safety.** Guest SPA replies (only with `all`) are ordinary guest-cacheable URLs;
  nginx keys the cache on the full URI, so they are stored under their own key and never under the
  page key. Frame replies contain nothing visitor-specific: no visitor block, no job state, no CSRF
  token. Theme-mode replies (see Install) hold exactly what the cached guest HTML page for the same
  URL holds. The client writes its own CSRF token into the forms it inserts.
- **Guest link prefetch.** When guests are not SPA'd, guest HTML pages carry inline speculation
  rules (`<script type="speculationrules">`), so Chromium browsers prefetch forum, thread, category
  and tag pages on press (or hover with `moderate`). These are guest cache hits. Members never get
  them. No web server change is needed; the forum's base path is added to the URL patterns.
  Login and logout responses send `Clear-Site-Data: "prefetchCache", "prerenderCache"`.
- **Ad slots.** The ten `container_*` ad positions are wrapped in
  `<div class="ussAcc-ad" data-uss-ad="<position>">` on full pages and in frames alike (nothing is
  output for an empty position), and `uss-acc:navigated` lists the new slots in `adSlots`.
- **Events for themes and add-ons.** `uss-acc:start` (cancelable), `uss-acc:cleanup`,
  `uss-acc:loaded`, `uss-acc:navigated {url, title, template, cold, popstate, fromCache, adSlots,
  uss}` (also once on the first page load with `cold: true`), all dispatched on `document`.
  `XF.UssAcc.Spa.onPage(target, type, fn)` adds a listener that is removed after the next
  page's cleanup.

Why (estimate, unmeasured): a member navigation stops downloading, parsing and executing the full
page chrome and the core JS bundle. PHP still renders the content and the frame. The main expected
win is client time, not server CPU.

### C. WebSocket push (Centrifugo)

Members only. Guests get no token, no socket and no realtime script, so cached guest HTML does
not change.

- **Badge counts.** Alert and conversation badge counts are pushed to the member's personal
  channel `<prefix>:user_<user_id>` (a server-side subscription carried in the connection token;
  no client can subscribe to it on its own). They are sent after any alert insert, any mark-viewed that
  changes the count, any alert delete, and any conversation-user change. Counts go through
  `XF.updateVisitorCounts()`. Each push carries the time the server read the counts, so a push that
  arrives after a newer one is ignored.
- **New replies.** On the latest page of a date-ordered thread, a new visible reply shows XenForo's
  own "Messages have been posted since you loaded this page" notice. Nothing is fetched until the
  member clicks it, and no post content is sent through Centrifugo. The event carries only thread,
  post and author ids: the author's own tabs ignore their own reply, and a tab without focus shows
  `(N)` new replies in its title until it is focused. Channel `<prefix>:thread_<thread_id>`, joined
  with a subscription token only when the member can view the thread. One thread channel per page;
  the SPA's `uss-acc:cleanup` drops it before the next page subscribes.
- **Publishing.** The server publishes after the flush, in one batched HTTP call per request to the
  Centrifugo server API on loopback: 0.5 s timeout, 0.2 s connect timeout, and after a failure the
  API is skipped for 30 s (failures are logged at most once a minute). On PHP 8.5 the call goes
  through a persistent cURL share handle (`curl_share_init_persistent`), so each PHP-FPM worker
  reuses its keep-alive connection to Centrifugo across requests.
- **One socket per browser.** The browser keeps a single socket, with a leader tab elected through
  `navigator.locks`. Other tabs relay through `XF.CrossTab`.
- **Idle and back/forward.** When every tab of the member has been hidden for 30 minutes the socket
  closes and token refreshes stop; it reconnects as soon as a tab is visible again. A page put
  into the back/forward cache closes its socket and gives up the lock (so the page stays
  bfcache-eligible and another tab takes over); on restore it rejoins, and a restore after more
  than 60 s also runs `XF.KeepAlive.refresh()` (CSRF token and "active user changed" check). The
  client stops if a token's `sub` does not match `XF.config.userId`.
- **Reconnects.** A dead or stuck connection is detected after the server ping interval plus 10 s
  of silence (20 s for a connection still opening) and replaced at once, with backoff. Coming back
  online, or switching back to a tab, retries instead of waiting out a long backoff. After a
  reconnect the badge counts are re-read once, so alerts or messages that arrived while
  disconnected show up.

Why (estimate, unmeasured): live counts without polling, and no `XF.ajax` traffic just to refresh
badges. The cost on the server is one `hash_hmac` per member page and no added queries.

### C2. Live threads, direct messages, notifications and the Messenger (1.1.0)

Everything runs on the same Centrifugo connection and is members only. Centrifugo carries **signals**
(ids and dates), never content: each viewer's browser fetches the HTML from XenForo with its own
session and permissions, so nothing leaves PHP without the viewer's own permission check. Pages
without live UI run no extra queries.

- **Live threads** (`ussAccLiveThreads`). On a thread's last page, new replies appear without a
  reload: `POST uss-acc/live/post` renders them by the ids the event carries. The last page stops at
  the thread's page size (XF's messages per page, by post position): later replies show XF's
  "Messages have been posted" notice linking the next page. A reply that lands below the part of the
  page being read shows a "New replies below" button. Whenever the page could
  have missed events (its first subscription after the page was rendered, a back/forward page from
  the SPA cache, a reconnect, a channel resubscribed on a live connection) it asks the same route for
  the thread's post ids from 60 s before the newest post shown and renders the ones it lacks, so a
  reply whose request ran long and committed after a newer one is not skipped either (core
  `threads/<id>/new-posts` only as a fallback). Edits, reactions, soft deletes and
  approvals update the post in place through the same `POST uss-acc/live/post` (CSRF-checked, `Post::canView()` per post, `{gone:true}`
  when the viewer may not see it, which fades the post out). An older post that is approved or
  undeleted is inserted in id order for viewers who never saw it; posts moved away, and every post of
  a thread that is deleted, hidden or merged away, are re-checked the same way. Events are merged for 50 ms, several
  changed posts are re-rendered in one request (up to 20), only visible tabs fetch, jitter spreads a
  crowd only above 25 viewers (up to 1.5 s), and `ussAccLiveFetchPerMinute` caps each member's
  `uss-acc/live/*` calls, all tabs together (Valkey counter, HTTP 429); the catch-up is one counted
  ids-only call per last-page view. The core `new-posts` fallback is paced by the browser from the same budget but not counted by the
  server. Earlier pages keep XF's own "messages have been posted" notice.
  Re-renders of one post or message run one at a time, so an older answer never overwrites a newer
  one; a change to a post you have open in the editor, or with a menu open, is applied once you save,
  cancel or close the menu.
  Once live posts extend a page, the address follows the post being read.
- **Live forum activity** (`ussAccLiveForums`, 1.2.5, off by default). On page 1 of a forum's thread
  list, a bar at the top of the list says how many posts became visible in that forum since the page
  loaded ("20+" past 20, the member's own posts not counted); Show reloads the list. Nothing is fetched
  until that click: each new post adds one `forum` signal to the Centrifugo batch it already sends.
- **Typing and Activity** (`ussAccLiveTyping`, `ussAccLivePresence`). "Name is typing…" and a
  "Viewing now" block after the quick reply. Browsers publish `{t:'typing'}` straight to Centrifugo
  (at most once per 4 s) and read presence from it: no PHP. Names and avatars come only from the
  connection token's signed `info` claim, never from what a browser sends. Members who hide their
  online status are left out of presence by Centrifugo itself (their subscription tokens turn presence
  off), so they appear neither in the Activity block nor in the raw presence list; with
  `ussAccLivePresence` off nobody is added to presence.
- **Live direct messages** (`ussAccLiveDm`, `ussAccLiveDmSeen`). On the core conversation view, new
  messages, edits and reactions arrive live (`POST uss-acc/live/dm-message`, recipient check as in
  core), "Seen" shows under your last message, and the conversation list moves rows on new
  messages. Channel `<prefix>:dm_<conversation_id>`; its token is issued only to current recipients,
  and leaving a conversation ends the open subscription at once (server unsubscribe). A conversation
  view also makes one counted ids-only catch-up call (`uss-acc/live/dm-message` after mode) once
  subscribed, and again after a reconnect, so messages sent while it was not subscribed appear.
- **Live notifications** (`ussAccLiveToast`, `ussAccLiveToastPosition`, `ussAccLiveToastDuration`,
  `ussAccLiveToastAvatar`, `ussAccLiveSound`, `ussAccLiveDesktop`). A new alert shows a toast in the
  visible tab, rendered with XF's own alerts popup template (`POST uss-acc/live/alert`, at most once
  per 5 s; alerts that arrive together stack, up to 3 toasts). It marks nothing viewed or read. Toasts avoid sticky headers, the cookie notice and
  composer buttons; no toast for an alert about a post the page is inserting live. Sound and desktop
  notifications are off by default.
- **Messenger** (`ussAccMessenger`: `realtime` = on when realtime is on (default), `always`, `off`;
  `ussAccMessengerEnterSend`). A two-pane chat at `messenger/` and `messenger/<id>/` on XF's own
  direct messages (no new tables, no import): keyset-paged list with search (title, starter and
  participant names of the member's own conversations), bubbles grouped by sender with date
  separators, history loading upward, Enter to send with an optimistic bubble, typing, ticks,
  online dots, live list reordering, a one-pane mobile layout with the back gesture. Replies post to
  the core `direct-messages/<id>/add-reply` (core flood check, attachments, drafts). Every action
  starts from the visitor's own `xf_conversation_user` row, as core does. Message bodies use the
  render cache (`conversation_message` context) on Messenger requests. Messenger requests
  (`messenger/list`, `messenger/<id>/chat`, `messenger/<id>/messages`) have their own per-member
  cap, `ussAccMessengerPerMinute` (default 180 per minute, 1.2.6); the client keeps well under it
  (event fetches wait 0–1.5 s, coalesced per second, visible tab only, at most 20 ids or 50 new
  messages per request) and waits out a 429 instead of dropping the update.
- **Style auto-adaptation.** All live UI and the Messenger are built from XF classes (`block`,
  `message`, `bbWrapper`, `avatar`, `button`, `notices`, …) and LESS on XF style properties
  (`uss_acc_live.less`, `uss_acc_messenger.less`): no literal colours, fonts or radii, logical
  properties for RTL, so custom styles and dark variations restyle it without configuration.
  Since 1.2.0 the Messenger's bubbles, grouping, date pills, jump button and composer come from the
  shared chat stylesheet `uss_acc_chat.less` (see C3).

### C3. Shoutbox (1.2.0)

A native, Telegram-style shoutbox: one public chat room with live updates over the same Centrifugo
connection, and polling when realtime is off. It replaces Siropu Shoutbox for the features a board
actually uses; its shouts, bans, permissions and widgets can be imported (below). Off with
`ussAccShoutbox`.

- **Where it shows.** The widget definition "Shoutbox (USS Accelerator)" works in any widget position
  (forum list sidebar, above or below content, …) and on page nodes through `<xf:widget key="…" />`;
  its only option is the height in pixels (0 = style default, else 200–1200). The full page is at
  `shouts/` (navigation tab "Shoutbox", shown to visitors who may view it), with deep links
  `shouts/#shout-<id>` from alerts, reports and the moderator log. A widget hides itself on the full
  page.
- **Posting.** A pill composer with smilie and GIF menus (the editor's own smilie list and GIPHY search,
  when GIPHY is enabled). Allowed BB code: bold, italic, underline, strike, links, images (at most 3) and
  mentions, plus smilies and emoji; any other tag is stripped on save and shown as text if an older or
  imported shout holds one. Links are never unfurled or embedded. Core censoring, spam checks (for members
  who still need them) and the flood check apply. Enter sends, Shift+Enter adds a line, Esc cancels an
  edit, Arrow Up in an empty box edits your last shout.
- **Actions** (hover on desktop, tap or long-press on touch, Enter or F10 on a focused shout): reply
  (inserts `@name`), edit, delete, report, ban, and reactions. Likes are XF reactions: they show the
  usual reaction list and send an alert, but never change a member's reaction score. Mentions send an
  alert. Both alerts can be turned off in a member's alert preferences.
- **Moderation.** Moderator edits and deletes of another member's shout go to the moderator log.
  Deletes are permanent. Reports go to the report centre. "Ban from shoutbox" (permanent or until a
  date, with a reason) is listed and lifted at `shouts/bans`; administrators, moderators and staff
  cannot be banned. A banned member sees a notice instead of the shoutbox, gets no live tokens, and is
  unsubscribed from its channel at once.
- **Live and polling.** The channel `<prefix>:shout_1` carries ids only. Each browser fetches the
  shouts with its own session through one endpoint, `POST shouts/sync`, which returns only shouts the
  browser does not hold (or holds in an older version) plus the room's id list, so any sync heals
  missed edits, deletes, reactions and purges. An unchanged room answers from one cache read with no
  query. Without a socket (realtime off, `ussAccShoutboxLive` off, the socket down for 20 s, or a
  guest) the browser polls every `ussAccShoutboxPoll` seconds (guests at twice that), only while the
  tab is visible, and pauses after 10 minutes without activity ("Updates paused. Click to resume.").
  Typing uses the existing typing channels and is shown only to and from members who may post;
  presence is always off in the shoutbox.
- **Retention.** The newest `ussAccShoutboxDisplay` shouts (10–100) are shown; there is no history
  beyond them. The cron entry "USS Accelerator: purge old shouts" (every 15 minutes) deletes shouts
  older than `ussAccShoutboxMaxAge` hours and beyond the newest `ussAccShoutboxKeep`, and lifts expired
  bans. Reports keep their own copy of the reported text. Moderators with the `prune` permission can
  type `/prune` in the composer to clear the room immediately (XenForo-styled confirmation first);
  every open client clears live and posting continues normally.
- **Guests.** No access by default. Granting the guest group "View the shoutbox" lets guests read by
  polling (no token, no composer; rate-limited per address in PHP).
- **Style.** Shoutbox and Messenger share `uss_acc_chat.less` (bubbles with tails, own messages at the
  inline end in accent colours, grouping, date pills, jump button, pill composer); the shoutbox's own
  rules are in `uss_acc_shoutbox.less`. Everything comes from style properties, so dark variations and
  RTL work without configuration.

Permissions (ACP → Groups & permissions; group "Shoutbox permissions" and, for moderators,
"Shoutbox moderator permissions"):

| Permission | Install / upgrade default (copied once) |
|---|---|
| View the shoutbox (`view`) | `general.viewNode`; then removed from the guest group |
| Post shouts (`post`) | `forum.postReply` |
| Edit own shouts (`editOwn`) | `forum.editOwnPost` (time limit: `ussAccShoutboxEditWindow`) |
| Delete own shouts (`deleteOwn`) | `forum.deleteOwnPost` (same time limit) |
| React to shouts (`react`) | `forum.react` |
| Edit any shout (`editAny`) | `forum.editAnyPost` |
| Delete any shout (`deleteAny`) | `forum.deleteAnyPost` |
| Ban members from the shoutbox (`ban`) | `general.banUser` |
| Prune the shoutbox (`prune`) | shoutbox `deleteAny` (one-time upgrade default) |

The defaults are copied (group and per-member entries) only when no shoutbox permission is set yet, so
an upgrade never overwrites permissions an administrator has changed. "Bypass flood check" and "Report
content" are the core general permissions (`bypassFloodCheck`, `report`).

**Importing from Siropu Shoutbox.** Run the importer from the board root while Siropu Shoutbox is still
installed (before disabling or uninstalling it):

```sh
php cmd.php uss-acc:shoutbox-import --dry-run   # counts only, writes nothing
php cmd.php uss-acc:shoutbox-import             # shouts, bans, permissions, widgets
```

| Part | What it copies |
|---|---|
| shouts | the newest shouts of Siropu's public room (room 0), at most `max(ussAccShoutboxKeep, ussAccShoutboxDisplay)` and within `ussAccShoutboxMaxAge`; only into an empty shoutbox. Likes are not imported. |
| bans | active Siropu shoutbox bans (permanent or with an end date in the future); an existing native ban is never changed |
| permissions | Siropu's group and member permissions: view, use → post, edit/delete own, edit/delete any, like → react, ban |
| widgets | every Siropu shoutbox widget becomes a native one with the same key, positions and height, so page nodes with `<xf:widget key="…" />` keep working |

Flags: `--dry-run`; `--no-shouts`, `--no-bans`, `--no-permissions`, `--no-widgets` skip a part;
`--force=<part>` (repeatable: `shouts`, `bans`, `permissions`, `widgets`) runs a part that already ran.
Each part runs once and remembers when it did; the shouts part refuses a non-empty shoutbox even with
`--force`. Without Siropu's tables the command does nothing. It reads Siropu's tables with SQL and never
loads Siropu code. Siropu's reports stay with Siropu: close them there first. Siropu used the route
prefix `shoutbox/`; the native one is `shouts/` (a route filter `shoutbox/` → `shouts/` keeps old
links working once Siropu is uninstalled).

## Options

Group **USS Accelerator** (ACP → Setup → Options). Display order: performance 100–199, SPA
200–299, realtime 300–349, live 350–399, Messenger 400–419, shoutbox 420–499.

| Option | Type / default | Meaning |
|---|---|---|
| `ussAccEnabled` | on/off, on | Master switch for every feature. |
| `ussAccEarlyFlush` | on/off, on | A1: flush the response, then run deferred work (PHP-FPM only). |
| `ussAccDeferThreadWrites` | on/off, on | A2: defer thread view count and read marking on member GETs. Needs A1. |
| `ussAccActivityInterval` | seconds 0–900, 60 | A3: session activity write interval for members; 0 = core behaviour. Capped at `onlineStatusTimeout` × 60 / 10 s (90 s by default). |
| `ussAccSessionElision` | on/off, on | A4: skip unchanged session writes. |
| `ussAccEmojiFastPath` | on/off, on | A5: skip the emoji regex for ASCII-only text. |
| `ussAccRenderCache` | on/off, on | A6: post body HTML cache. |
| `ussAccRenderCacheTtl` | seconds ≥ 60, 14400 | A6: entry lifetime (backstop; edits invalidate immediately). |
| `ussAccRenderCacheMaxBytes` | bytes, 65536 | A6: larger bodies are not stored; 0 = no limit. |
| `ussAccRenderCacheTags` | text (advanced) | A6: BB code tags a cacheable post may use: `b,i,u,s,color,font,size,url,email,img,quote,code,icode,php,html,plain,list,*,left,center,right,justify,indent,user,attach,media,spoiler,ispoiler,heading,table,tr,th,td,hr`. |
| `ussAccServerTiming` | off / admin / all, off | A7: `Server-Timing` and `X-USS-Acc` headers for administrators (`admin`) or all members (`all`); never for guests. |
| `ussAccSpa` | off / members / all, **members** | B: who gets SPA navigation. `all` gives every guest page a second nginx cache entry; keep it off until the bench gate passes. |
| `ussAccSpaExclude` | text, `/attachments/`, `/account/upgrades`, `/misc/contact` | B: one route prefix or `/regex/flags` per line never handled by the SPA. Login, logout, register, lost password, ACP, style/language/cookie choosers, account security, two-step, account deletion, connected accounts, purchases, attachments, `…/download` routes, URLs with a token are always excluded. |
| `ussAccSpaSidebarWidgets` | on/off, on | B: render global sidebar widgets in SPA frames. Off saves their queries, but the widgets then disappear on SPA-reached pages. |
| `ussAccSpaReloadAfter` | count 0–1000, 50 | B: full page load after this many SPA navigations; 0 = never. |
| `ussAccSpaStyleIds` | text, empty | B: comma-separated style IDs that use the SPA; empty = every style (staged rollout on a test style). |
| `ussAccSpaPageChangeJs` | JS function body (advanced), empty | B: runs after every SPA navigation with `event` = the navigated detail (ad refresh, analytics). Public: put nothing secret in it. |
| `ussAccSpeculation` | off / conservative / moderate, conservative | B: guest inline speculation rules (link prefetch; only while `ussAccSpa` is not `all`, and only with friendly URLs). |
| `ussAccSpaAnalytics` | history / gtag / datalayer / off, history | B: page views for SPA navigations. `history` sends nothing (GA4 enhanced measurement and GTM history triggers already count them); `gtag` sends `page_view`; `datalayer` pushes `{event: 'virtualPageView', page_location, page_title}`. |
| `ussAccSpaRegion` | text (advanced), `.p-body-inner` | B: theme mode only (styles whose PAGE_CONTAINER, own copy or after other add-ons' template modifications, changes the body region): CSS selector of the swapped region; further lines name extra elements swapped whole. |
| `ussAccViewTransitions` | off / spa / all, off | B: view transitions around SPA swaps (`spa`), plus cross-document transitions on normal loads (`all`); never under reduced motion. |
| `ussAccRealtime` | on/off, off | C: enable push (needs Centrifugo and a secret). |
| `ussAccRealtimeWsUrl` | text, empty | C: public `wss://…/connection/websocket`; empty = same origin. |
| `ussAccRealtimeApiUrl` | text, `http://127.0.0.1:8001/api` | C: Centrifugo server API on its internal port; `http://` is accepted only for loopback, otherwise `https://`. |
| `ussAccRealtimeApiKey` | text, empty | C: server API key (prefer `config.php`). |
| `ussAccRealtimeSecret` | text, empty | C: HS256 token secret (prefer `config.php`). At least 32 characters; a shorter one (here or in `config.php`) counts as unset, so realtime stays off and the server error log says why. Saving 1–31 characters here is refused. |
| `ussAccRealtimeTokenTtl` | seconds 300–86400, 3600 (advanced) | C: connection token lifetime. Subscription tokens (threads, direct messages) last at most 900 s (15 min), or this value when it is lower. |
| `ussAccRealtimeChannelPrefix` | text, `xf` (advanced) | C: Centrifugo namespace (2–64 of `A-Z a-z 0-9 - _`, the v6 namespace rule); invalid values fall back to `xf`. |
| `ussAccRealtimeThreads` | on/off, on | C: XF's "messages have been posted" notice on thread pages (all pages when live threads are off; earlier pages when they are on). |
| `ussAccLiveThreads` | on/off, on | C2: new replies, edits, reactions and state changes appear live on thread pages. |
| `ussAccLiveForums` | on/off, **off** | C2 (1.2.5): on page 1 of a forum's thread list, a bar counts new visible posts and threads in that forum since the page loaded ("20+" past 20); Show reloads the list. Nothing is fetched before the click; each post adds one publication to the batch it already sends. Forum channel tokens only for members with the forum's view, `viewOthers` and `viewContent` permissions. |
| `ussAccLiveDm` | on/off, on | C2: live direct messages on the core conversation view and the list; dm channel tokens. |
| `ussAccLiveDmSeen` | on/off, on | C2: "Seen" receipts (needs `ussAccLiveDm`). |
| `ussAccLiveTyping` | on/off, on | C2: typing indicators (threads, direct messages, Messenger). |
| `ussAccLivePresence` | on/off, on | C2: "Viewing now" Activity block and Messenger online dots (Centrifugo presence). |
| `ussAccLiveFetchPerMinute` | 0–600, 60 (advanced) | C2: calls to `uss-acc/live/post`, `uss-acc/live/dm-message` and `uss-acc/live/alert` per member per minute, all tabs together; 0 = no cap. Not counted: core `threads/<id>/new-posts`, the `direct-messages/` list refresh, Messenger requests (their own cap, `ussAccMessengerPerMinute`). |
| `ussAccLiveToast` | on/off, on | C2: toast for a new alert. |
| `ussAccLiveToastPosition` | top-right / bottom-right / bottom-left, bottom-right | C2: toast corner (mirrored in RTL). |
| `ussAccLiveToastDuration` | seconds 2–60, 8 | C2: how long a toast stays (paused while hovered or focused). |
| `ussAccLiveToastAvatar` | on/off, on | C2: show the alerting member's avatar in the toast. |
| `ussAccLiveSound` | on/off, off | C2: short tone with a toast (after a user gesture). |
| `ussAccLiveDesktop` | on/off, off | C2: desktop notification while every tab is hidden (permission asked only after a click). |
| `ussAccMessenger` | realtime / always / off, realtime | C2: the Messenger at `messenger/` (`realtime` = only while `ussAccRealtime` is on). |
| `ussAccMessengerEnterSend` | on/off, on | C2: default of the Messenger's "Enter to send" box (each member can change it). |
| `ussAccMessengerPerMinute` | 0–1200, 180 (advanced) | C2 (1.2.6): Messenger JSON requests (`messenger/list`, `messenger/<id>/chat`, `messenger/<id>/messages`) per member per minute, all tabs together; the full `messenger/` page is not counted; 0 = no cap. Over the cap the reply is HTTP 429 with `retry_after`: background updates wait and then load, a chat the member opens shows a short notice. |
| `ussAccShoutbox` | on/off, on | C3: the shoutbox (widget and `shouts/` page). Who sees it is set by the shoutbox permissions. |
| `ussAccShoutboxLive` | on/off, on | C3: live updates over Centrifugo (needs `ussAccRealtime`). Off, or while the socket is down, browsers poll. |
| `ussAccShoutboxMaxLength` | characters 20–2000, 280 | C3: maximum length of the stored message; mentions and image/GIF links count at their BB code length. |
| `ussAccShoutboxFlood` | seconds 0–600, 5 | C3: minimum time between a member's shouts; 0 = none. "Bypass flood check" is never limited. |
| `ussAccShoutboxEditWindow` | minutes, 0 | C3: how long members may edit or delete their own shouts; 0 = always. Moderators are never limited. |
| `ussAccShoutboxDisplay` | count 10–100, 50 | C3: the newest shouts shown (the window every sync returns). |
| `ussAccShoutboxPoll` | seconds 3–300, 10 | C3: polling interval when live updates are unavailable; guests poll at twice this. |
| `ussAccShoutboxMaxAge` | hours, 48 | C3: the purge cron deletes older shouts; 0 = no age limit. |
| `ussAccShoutboxKeep` | count, 500 | C3: the purge cron keeps at most the newest N shouts; 0 = no limit. |

## config.php overrides

Secrets belong in `src/config.php`, not in the database. Non-empty values here override the options:

```php
$config['ussAccelerator']['realtime'] = [
	'apiUrl'   => 'http://127.0.0.1:8001/api',  // http_server.internal_port
	'apiKey'   => 'REPLACE_WITH_THE_CENTRIFUGO_HTTP_API_KEY',
	'secret'   => 'REPLACE_WITH_THE_CENTRIFUGO_HMAC_SECRET',  // 32+ characters (64+ random advised)
	'wsUrl'    => '',  // '' = wss://<forum host>/connection/websocket
	'audience' => '',  // optional; must equal client.token.audience when that is set
];
```

Optional: a separate cache for the post render cache. When this context is missing, entries go to
the global cache.

```php
$config['cache']['context']['ussAccRender'] = [
	'provider' => 'SV\RedisCache\Redis',
	'config' => [/* same keys as the global SV RedisCache config, e.g. another database */],
];
```

## Install

Releases are built with XenForo's own release builder, as in XenForo's
[Let's build an add-on](https://docs.xenforo.com/devs/lets-build-an-add-on#building-the-add-on)
guide (`php cmd.php xf-addon:build-release`). `tools/build-xf-addon.sh` wraps it. It needs a
throwaway XenForo 2.3 install with development mode on (`$config['development']['enabled'] = true;`
in `src/config.php`):

```sh
XF_DEV_ROOT=/var/www/xf-dev XF_AS=www-data tools/build-xf-addon.sh
# PAGE_CONTAINER drift check: ok (84 lines, 40d26d2e…)
# build-xf-addon: xf-addon:upgrade USS/Accelerator ...
# build-xf-addon: xf-addon:build-release USS/Accelerator
# -> dist/USS-Accelerator-1.2.6.zip
```

The script:

1. Runs the pre-flight checks. Each `.min.js` must match its source and the pinned terser version.
   The SPA frame must match the PAGE_CONTAINER region it copies (DESIGN.md B3.13).
2. Copies `upload/src/addons/USS/Accelerator` and `upload/js/uss/accelerator` into the dev install.
3. Installs the add-on there, or upgrades or rebuilds it, from `_data`.
4. Runs `php cmd.php xf-addon:build-release USS/Accelerator` (as `XF_AS` when set). XenForo exports
   `_data` from the database, adds the `build.json` `additional_files` (`js/uss/accelerator`), writes
   `hashes.json` and saves `_releases/USS-Accelerator-<version>.zip`.
5. Copies the exported `_data` back into the repository (XenForo's canonical order) and the zip into
   `dist/`.

The zip has XenForo's standard layout: `upload/src/addons/USS/Accelerator/…` and
`upload/js/uss/accelerator/…`.

`tools/build-xf-addon.sh --check` runs only the pre-flight checks. It needs no PHP and works on any
machine with bash 3.2 or later. The upstream PAGE_CONTAINER comparison reads `XF_TEMPLATES_XML`,
which defaults to the dev install's `src/addons/XF/_data/templates.xml`. Without that file the
comparison is skipped with a warning; the frame is still checked against its own pinned hash. On
drift the build prints a diff and fails. To fix it, re-copy the region into `uss_acc_spa_frame` and
update the `uss-acc-page-container-region-sha256:` line.

Pages load the minified files (`<xf:js ... min="1">`). XenForo loads the readable ones only with the
`fullJs` development setting. After editing a `.js` file, run `tools/minify-js.sh` (Node.js, terser
5.51.2 pinned). Each `.min.js` names the terser version and the sha256 of its source and its body in
its first line, and the build fails on a stale or hand-edited one. The add-on's CSS comes from LESS
templates, which XenForo compiles minified (`compress`) outside debug mode, so there is no separate
CSS file to minify.

Upgrading from 1.0.1 or earlier: `js/uss/accelerator/speculation-guest*.json` are no longer used and
can be deleted, together with any nginx location added for them.

To install or upgrade a board, use ACP → Add-ons → Install/upgrade from archive and upload the zip.
From the command line:

```sh
unzip USS-Accelerator-1.2.6.zip -d /tmp/uss && cp -R /tmp/uss/upload/. /var/www/forum/
php cmd.php xf:addon-upgrade USS/Accelerator    # or xf:addon-install on a new board
```

The repository's bench harness (`tests/bench-php-matrix/install-addons.sh`) picks up
`/root/work/pkg/xenforo_addon_*.zip`. Copy the zip there under that name:

```sh
scp dist/USS-Accelerator-1.2.6.zip root@203.0.113.10:/root/work/pkg/xenforo_addon_USS-Accelerator-1.2.6.zip
ssh root@203.0.113.10 'tests/bench-php-matrix/install-addons.sh USS/Accelerator'
```

Files in the archive carry a timestamp derived from `version_id`, so `unzip` / `cp -a` give each
release new mtimes and PHP's opcache (`validate_timestamps=1`) picks up the new classes within
`revalidate_freq`. If you copy files of a rebuilt archive with the *same* `version_id` over a live
install, `touch` them (or reload PHP-FPM): an unchanged mtime keeps the old compiled code running.

After install, check ACP → Appearance → Template modifications. Every `uss_acc_*`
modification must apply: `uss_acc_page_js`, `uss_acc_view_transitions`, `uss_acc_spa_frame_start`,
`uss_acc_spa_frame_end`, `uss_acc_js_config`, `uss_acc_js_phrases`, `uss_acc_rt_js_config`,
`uss_acc_live_js_config`, `uss_acc_live_js_phrases`, `uss_acc_rt_thread_marker`, `uss_acc_rt_dm_marker`,
`uss_acc_rt_forum_marker`, `uss_acc_compat_view_transition_guard`, `uss_acc_messenger_conv_menu` and
`uss_acc_messenger_visitor_menu` once each (`uss_acc_compat_hidebbcode_action_js` only finds its target
with that add-on installed), and
`uss_acc_spa_ad_slots` ten times (one per container ad position). A style that has customised
PAGE_CONTAINER, `helper_js_global`, `thread_view`, `conversation_view` or `account_visitor_menu` may
need the same edits by hand.

The SPA frame is rendered from `uss_acc_spa_frame`, a copy of the master PAGE_CONTAINER region
between the `container_breadcrumb_top_above` and `container_breadcrumb_bottom_below` ads. When the
PAGE_CONTAINER a style renders changes that region (whitespace aside), either in the style's own
copy or through another add-on's (or an admin's) template modification, or the frame marker
modifications did not apply to it, and `uss_acc_spa_frame` is not customised, SPA requests in that
style use **theme mode**: the style's own full page is rendered (`uss.mode: "theme"`) and the
browser swaps the element matching the first line of `ussAccSpaRegion` (default `.p-body-inner`;
further lines name extra elements swapped whole, such as a sidebar the style moved out of the body)
plus the title, head tags, navigation and quick-search row taken from that page. Theme mode keeps
the client-side speed but not the server saving of the frame; a style that customises
`uss_acc_spa_frame` to match its region gets the cheap frame back. If a region selector matches on
only one of the two pages, that click loads normally. The check runs once per style after each
template change (cached in its own data-registry entry).

## nginx

### Guest speculation rules

Nothing to configure: the rules are inline in guest pages. Check: a guest page (with `ussAccSpa`
not `all`) contains `<script type="speculationrules">`, and Chrome DevTools → Application →
Speculative loads lists the rule set without errors. A Content-Security-Policy, if the site sends
one, must allow inline speculation rules (`script-src 'inline-speculation-rules'`).

### Centrifugo WebSocket

An upstream, plus an exact-match location in the forum's server block. Only the WebSocket endpoint
is proxied; `/api` is never reachable from outside.

```nginx
upstream xf_centrifugo {
  zone xf_centrifugo_zone 64k;
  server 127.0.0.1:8000;
}

server {
  server_name site-a.example;
  # ...
  location = /connection/websocket {
    limit_except GET { deny all; }
    access_log off;
    proxy_pass http://xf_centrifugo;
    include h5bp/proxy_ws_lean.conf;
  }
}
```

This is what `setup.sh --centrifugo` installs as `h5bp/location/xf_centrifugo.conf`. A WebSocket connection is
long-lived, so the upstream needs no `keepalive` pool. `h5bp/proxy_ws_lean.conf` already sets the upgrade headers, Host and the X-Forwarded headers. Do not
set them again in the location: duplicate Host headers break the handshake.

### Token route rate limit

`POST uss-acc/realtime-token/` is members-only and CSRF-checked, but each call is a PHP request. A
browser calls it about every 13.5 minutes while it holds thread or DM channels, plus once per wake,
back/forward restore or reconnect (up to four in a row after a permission change), and backs off on
any failure (15 s doubling to 10 min). Limit it twice, each **20 a minute after a burst of 10**: per
member session, so members behind one proxy or carrier NAT address do not share a bucket, and per
address, so a client inventing a new session cookie per request cannot get a fresh bucket each
time. Friendly URLs only (the route is then a real path):

```nginx
# http {} context.  Session key: <cookie prefix>session (xf_session with the default xf_ prefix;
# check config.php).  Requests without the cookie fall back to the client address.
map $cookie_xf_session $uss_acc_rt_key {
  default $cookie_xf_session;
  ""      $binary_remote_addr;
}
limit_req_zone $uss_acc_rt_key      zone=uss_acc_rt_token:10m rate=20r/m;
limit_req_zone $binary_remote_addr  zone=uss_acc_rt_addr:10m  rate=20r/m;

# server {} block; try_files as in the site's main XenForo location
location = /uss-acc/realtime-token/ {
  limit_req zone=uss_acc_rt_token burst=10 nodelay;
  limit_req zone=uss_acc_rt_addr  burst=10 nodelay;
  limit_req_status 429;
  try_files $uri /index.php?$uri&$args;
}
```

`limit_req` runs before `try_files`, so both limits apply before PHP; the client backs off on 429.
Configure `set_real_ip_from` / `real_ip_header` for every proxy in front of the origin first
(Cloudflare: `real_ip_header CF-Connecting-IP;` plus its ranges), or `$binary_remote_addr` is the
proxy and the address limit covers the whole board. Members behind one large office or CGNAT
address share its 20 a minute.

### Shoutbox sync rate limit (optional)

`POST shouts/sync` is the shoutbox's only read endpoint: boot, live catch-up and polling all use it.
PHP already limits it (members: `max(120, 2 × ussAccLiveFetchPerMinute)` per minute, or no cap when that
option is 0; guests: 30 per minute per address hash; HTTP 429 with `Retry-After`), and an unchanged room
costs one cache read. A browser normally sends at most one sync every 1.5–5 s while the room is busy,
and one per poll interval while it is quiet. An nginx limit stops the requests before PHP; key it on the
session cookie as above, so members behind one address do not share a bucket:

```nginx
# http {} context (reuses the $uss_acc_rt_key map from the token snippet above)
limit_req_zone $uss_acc_rt_key zone=uss_acc_shout_sync:10m rate=60r/m;

# server {} block
location = /shouts/sync {
  limit_req zone=uss_acc_shout_sync burst=30 nodelay;
  try_files $uri /index.php?$uri&$args;
}
```

This needs friendly URLs. Keep nginx's default rejection status (503; do not set `limit_req_status 429`
here): the client reads the wait of a 429 from the JSON `retry_after` that only PHP sends, while a 503
is an ordinary temporary failure that it backs off from (5 s doubling to 5 minutes), keeping the
shoutbox on screen. Writes (`shouts/post`, edits, deletes, reactions) have their own PHP limits and the
flood check.

## Centrifugo setup (Feature C)

1. Install the Centrifugo **v6** binary as `/usr/local/bin/centrifugo`, under a dedicated system user.
2. Copy [`centrifugo/config.json.example`](centrifugo/config.json.example) to
   `/etc/centrifugo/config.json` (mode 0640, owner `root:centrifugo`). Generate the HMAC secret and
   the API key (for example `openssl rand -hex 48`, 96 characters), put the same values in
   `config.php` (above), and set `client.allowed_origins` to the forum origin, for example
   `https://site-a.example`. A secret under 32 characters counts as unset: realtime stays off and
   the server error log (Admin control panel > Logs > Server error log) shows
   `USS Accelerator: Realtime: the token secret is shorter than 32 characters ...` at most once an hour.
3. Namespaces: the channel names are `<prefix>:user_<user_id>` (personal, joined server-side through
   the connection token's `channels` claim), `<prefix>:thread_<thread_id>` and
   `<prefix>:dm_<conversation_id>` (joined with subscription tokens). The namespace `name` must equal
   `ussAccRealtimeChannelPrefix` (`xf` by default). Keys used on the `xf` namespace (all in the
   example):
   - `presence: true` and `allow_presence_for_subscriber: true` for the Activity block and the
     Messenger's online dots (`ussAccLivePresence`);
   - `allow_publish_for_subscriber: false`: only the board (server API) publishes here;
   - `publication_data_format: "json_object"`: Centrifugo rejects any publication that is not a
     JSON object;
   - `join_leave: false`, `force_push_join_leave: false` (presence is polled, no join/leave traffic).

   Typing indicators (`ussAccLiveTyping`) use a second namespace, `<prefix>_typing` (`xf_typing` by
   default), the only one browsers publish to. Each thread / dm channel has a twin there
   (`xf_typing:thread_<id>`, `xf_typing:dm_<id>`) with its own board-signed subscription token. Keys:
   `allow_publish_for_subscriber: true`, `publication_data_format: "json_object"`, `presence: false`.
   Clients accept only `{t:'typing'}` from it and take the name from the signed connection token.
   Without this namespace typing is off (the subscription is refused); everything else works.

   Leave `allow_subscribe_for_client`, `allow_user_limited_channels` and `allow_publish_for_client`
   off in both, so no client can join a channel without a token the board signed. Without live
   presence you can also drop `presence` and `allow_presence_for_subscriber`. Centrifugo OSS has no
   per-client publish rate limit; the client throttles typing to one publish per 4 s and
   `websocket.message_size_limit` caps a frame: set it to `16384` as in the example config (the
   client splits long command batches into frames of at most 8000 characters since 1.1.2; raise it
   only for older clients). With typing on, each open thread or
   conversation takes two subscriptions; the Messenger's 50 conversations stay under Centrifugo's
   default `client.channel_limit` (128).
4. The WebSocket listens on `127.0.0.1:8000` (`http_server.port`, proxied by nginx). The server API
   (and `/health`, if enabled) listens on the internal port `127.0.0.1:8001`
   (`http_server.internal_address` / `internal_port`), which only PHP calls. This is the same layout as
   ubuntu-setup-script's `--centrifugo`. Nothing listens on a public address.
5. Several boards on one Centrifugo: give each board its own prefix and add its two namespaces
   (`<prefix>`, `<prefix>_typing`). Pick prefixes so that no `<prefix>_typing` equals another board's
   prefix.
   Tokens name the exact channels, so boards with distinct prefixes stay apart even when user ids
   overlap. With a shared HMAC secret any board's administrator can sign tokens for the other
   boards' channels; use one Centrifugo per board when the boards do not trust each other.

systemd unit sketch (`/etc/systemd/system/centrifugo.service`):

```ini
[Unit]
Description=Centrifugo realtime server (USS Accelerator)
After=network.target

[Service]
User=centrifugo
Group=centrifugo
ExecStart=/usr/local/bin/centrifugo --config=/etc/centrifugo/config.json
Restart=on-failure
LimitNOFILE=65536
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

Firewall: **never open the Centrifugo ports (8000 WebSocket, 8001 API).** UFW needs no rule, because
traffic arrives through nginx on 443. With Cloudflare in front, WebSockets must be enabled for
the zone.

Check: as a member, the browser's developer tools show one `wss://site-a.example/connection/websocket`
connection per browser, and receiving an alert updates the badge without a reload.

## Valkey sizing for the render cache

On the default stack the render cache shares the Valkey instance with the XenForo cache and with
**sessions**. The instance runs `maxmemory-policy allkeys-lru`, so when memory runs out, eviction
can remove session keys as well as cached post HTML, and members are logged out.

- Rough size: (posts viewed within the TTL) × (average rendered body + about 200 bytes of key
  and overhead). For example, 200,000 distinct posts × 3 KB is about 600 MB. Entries above
  `ussAccRenderCacheMaxBytes` (64 KB) are never stored.
- Raise `maxmemory` by that amount (`setup.sh --valkey ram=…`), or lower `ussAccRenderCacheTtl`.
- On large boards, route the render cache to its own cache context (see `config.php` above), so
  that eviction under pressure hits post HTML, not sessions.
- Watch `evicted_keys` in `valkey-cli -s /run/valkey/valkey.sock info stats`. It should stay at 0
  in normal operation.

## Measured results

First A/B (2026-12-02): Xeon E-2236 at 3.6 GHz, PHP 8.5.13, XenForo 2.3.14 with seeded content, member
sessions, 3 rotated rounds. Full method and ranges are in [BENCHMARKS.md](BENCHMARKS.md).

| Member tier (uncached) | Add-on off | Add-on on | Change |
|---|---|---|---|
| Forum index, full page | 324 req/s | 323 req/s | noise |
| Thread, full page | 357 req/s | 366 req/s | +2.5 % |
| Forum index, SPA navigation vs full page | 324 req/s | 345 req/s | +6.5 % |
| Thread, SPA navigation vs full page | 357 req/s | 392 req/s | +9.8 % |

No tier regressed. AMD and BB-code-heavy threads are still to be measured.

## Benchmark plan

Use the repository's harness (`tests/bench-php-matrix/`) on the Intel and the AMD test host, with
the seeded XF 2.3.14 forum (`seed-xf.sh`), SV RedisCache, and the add-on installed through
`install-addons.sh`.

1. **Correctness first.** Compare the HTML of the median thread with the add-on disabled and
   enabled (render cache hit), byte for byte, after normalising CSRF tokens, timestamps and unfurl
   `data-result-token`. Run `php -l` (8.5 and 8.6) and `node --check` on every file.
2. **A/B tiers.** Disable the add-on (`cmd.php xf:addon-disable USS/Accelerator`) for run A and
   enable it for run B. Alternate A and B at least three times per host:

   ```sh
   LABEL=acc-off TIERS="cached bypass home thread spa-home spa-thread guest-spa" RUNS=3 \
     tests/bench-php-matrix/bench-thread-tiers.sh >> /root/audit/uss-acc.tsv
   LABEL=acc-on  TIERS="cached bypass home thread spa-home spa-thread guest-spa" RUNS=3 \
     tests/bench-php-matrix/bench-thread-tiers.sh >> /root/audit/uss-acc.tsv
   ```

   `spa-home` and `spa-thread` request the member pages with `_ussSpa=1`. `guest-spa` requests
   `/?_ussSpa=1` without a cookie; it returns an SPA frame only with `ussAccSpa = all` (with the
   default `members` it is a full guest page, which is the point of the default). With the add-on
   disabled, the SPA tiers measure the full HTML page (the parameter is ignored), which is the
   baseline a non-SPA click costs.
3. **Per feature.** Switch the options off one at a time (early flush, deferred writes, activity
   interval, session elision, emoji fast path, render cache, speculation rules). Each must be at
   least neutral on every tier. An option that is ≥ 2 % faster on some tier, with no tier slower,
   stays on by default. Anything slower beyond noise is fixed or turned off by default.
4. **Render cache.** Measure the thread tier cold (just after an epoch bump) and warm. Check
   `X-USS-Acc` as a member with `ussAccServerTiming=all` during a separate, unmeasured verification
   run, and watch Valkey `used_memory` and `evicted_keys`.
5. **Guest SPA decision.** Before `ussAccSpa = all` can become a default, measure guest cache hit
   rate and guest misses with `fastcgi_cache_min_uses 2` (each guest URL gains a second key).
6. **Realtime.** With Centrifugo running, repeat `home` and `thread` (token signing on every member
   page) and a reply-posting loop, to measure the publish cost after the flush with the persistent
   cURL share handle.

## Known limitations

- **AMD host not benchmarked.** 1.1.1 was A/B-benchmarked on the Intel test host only (see the
  status note at the top).
- **Render cache blind spots.** The cache cannot see:
  - admin-defined media sites whose PHP callbacks or embed templates read the visitor;
  - third-party add-ons that change BB code output per viewer (`bb_code_renderer`/`bb_code_rules`
    listeners, renderer extensions, `bb_code_tag_*` post-render listeners);
  - a change of `globalSalt` in `config.php`.

  Only the TTL covers these. Turn the render cache off if such add-ons are installed.
- **Early flush.** It depends on PHP-FPM's `fastcgi_finish_request()`. It is untested with
  `zlib.output_compression`.
- **Session elision.** An idle member session can expire up to a quarter of the session lifetime
  earlier than in core.
- **Activity throttle.** The online list's location and the last activity time can lag by up to the
  activity interval, which is capped at a tenth of the "Online status timeout" option (90 s by
  default). A very short timeout therefore brings back more of the core writes.
- **Extension order.** Four features skip core when they apply: the activity throttle, session
  elision, the emoji fast path and render-cache hits. All USS class extensions use
  `execute_order` 1, so add-ons that extend the same methods at the usual order (10) wrap USS and
  always run. An add-on that extends them with order 0 or 1 can sit inside USS and is then skipped
  together with core. Turn the matching USS option off if such an add-on must see every call.
- **SPA:**
  - Pages whose scripts assume a fresh document can misbehave after a swap. Add those routes to
    `ussAccSpaExclude`, or set `<xf:page option="ussAccForceFull" value="1" />` in the template.
  - XenForo's multi-quote and select-to-quote handlers register cross-tab and document listeners
    that cannot be released from outside; each SPA navigation leaks a few, bounded by
    `ussAccSpaReloadAfter`.
  - Front-end optimisers that strip HTML comments remove the frame markers, and the client then
    swaps everything except the notices.
  - Add-ons that listen to `app_pub_render_page` or `navigation_setup` and assume a full HTML page
    run on SPA frames too.
  - Off-canvas navigation badges can be stale until the next full load.
  - A template modification by another add-on (or by an admin) that changes the PAGE_CONTAINER body
    region, between the `container_breadcrumb_top_above` and `container_breadcrumb_bottom_below`
    ads, puts every style it applies to in theme mode, the default style included, even when its
    markup sits behind a condition that is off. Those styles lose the frame's server saving. To get
    the frame back, customise `uss_acc_spa_frame` in the style to include that markup; it then no
    longer follows add-on updates. Modifications outside that region do not change the mode, and
    the SPA does not refresh what they add.
  - **AdSense auto ads do not refresh** on SPA navigation (Google places them once per document).
    Use ad units in the `data-uss-ad` slots and refresh them from `uss-acc:navigated` /
    `ussAccSpaPageChangeJs` (for example `googletag.pubads().refresh()` for Google Ad Manager), or
    exclude ad-heavy routes.
- **Speculation rules:** Chromium only; need friendly URLs;
  `Clear-Site-Data` `prefetchCache`/`prerenderCache` are Chromium-specific values. Cached guest
  pages (XenForo's page cache or nginx's) keep the rules they were rendered with until they expire.
  Behaviour of the exact URL patterns in Chrome is unverified.
- **View transitions** add a frame of delay and GPU work on low-end phones; ads that load late can
  animate badly. Off by default.
- **Realtime:**
  - Conversation deletes done through raw SQL resync only on the member's next `XF.ajax` response.
  - Back/forward-cache eligibility with an open socket and Web Locks is not verified in every
    browser.
- **Live threads, direct messages, Messenger (1.1.0):**
  - A subscription token stays valid until it expires (at most 15 minutes). A member who is banned,
    disabled, rejected or deleted is disconnected at once in every tab; a member whose user groups
    change, or who logs out, is disconnected and reconnects with tokens issued under the new
    permissions (a logged-out browser gets none and stops). Other
    permission edits (group, node or per-member permissions) take effect at the next subscription
    refresh, within 15 minutes; until then a member who lost a thread keeps receiving its signals
    (ids, dates, typing names); content is always re-checked by PHP. A member who leaves a direct
    message is unsubscribed at once. Centrifugo OSS cannot revoke a token: a modified client could
    still reconnect with its connection token (its own personal channel only, until
    `ussAccRealtimeTokenTtl` runs out) or resubscribe with a subscription token until it expires.
  - Read receipts ("Seen") are visible to every participant of a direct message, as are typing and
    presence; there is no per-member opt-out except hiding the online status (presence only).
  - Thread "Viewing now" lists members whose browser holds the thread's channel (the thread open in
    any tab, until the 30-minute all-tabs-hidden disconnect), not XF's online list; guests never see
    it and are never listed.
  - `ussAccLiveFetchPerMinute` counts only `uss-acc/live/*` calls. Messenger requests have their own
    cap (`ussAccMessengerPerMinute`, 1.2.6). The core `threads/<id>/new-posts` fallback and the core
    `direct-messages/` list refresh have no server-side per-minute cap: browsers coalesce, jitter and
    pace them, which does not bind a modified client. For a hard bound add an nginx `limit_req` on
    `location /messenger/` (and `/uss-acc/live/`), keeping the site's front-controller `try_files`
    line as in the token snippet above. This needs friendly URLs
    (`index.php?messenger/` does not match), and it also counts Messenger page loads. Messenger replies
    go through the core reply action and its flood check.
  - XF has no per-message delete or search for direct messages; the Messenger has neither.
  - The Messenger search matches non-ASCII participant names case-sensitively (it searches XF's
    recipients cache, which stores them JSON-escaped).
  - The SPA destroys XF editors of pages it leaves, but XF's editor wrapper and a few core handlers
    (h-scroller, lightbox, select-to-quote) still leave a handful of small listeners per page that
    cannot be released from outside; `ussAccSpaReloadAfter` bounds this.
  - Theme mode renders the style's full page on every SPA request, so that style loses the frame's
    server saving; its guest SPA replies hold what the guest HTML page holds.
- **Shoutbox (1.2.0):**
  - One room. There is no archive, search or "load older": only the newest `ussAccShoutboxDisplay`
    shouts (10–100) are shown, and the retention options delete older ones.
  - Mentions alert when a shout is created, not when it is edited. Editing a shout shows its raw BB code
    in the composer (`[USER=n]name[/USER]`, `[IMG]…[/IMG]`).
  - A ban stops live delivery at once (server unsubscribe), but a modified client that keeps its old
    subscription token can resubscribe, and publish typing on the typing channel, until that token
    expires (at most 15 minutes). Payloads are ids only and every sync re-checks the ban, so no shout
    text reaches a banned member.
  - A permission removed without saving the member (a group or permission edit) reaches live delivery at
    the next token renewal (within 15 minutes); syncs and actions enforce it at once.
  - Signals lost while the publisher's breaker is open (Centrifugo unreachable) are healed by the
    2-minute safety sync or the next interaction. A poll that lands in the millisecond between a commit
    and the room revision update sees "unchanged" and catches up on the next poll.
  - Changes that affect only one viewer (ignoring or un-ignoring a member) show after the next change in
    the room or a page load.
  - Guests, when allowed, only poll; their replies are identical for every guest.
- **Unbundled JS.** The scripts load separately (minified); there is no bundler.

## Not implemented

Deliberately left out of 1.0.0 (reasons in `research/SPA-RESEARCH-SYNTHESIS.md` and DESIGN.md B2/B3):

- Speculation rules or prerender for members, and prerender for anyone (a member prefetch is a full
  authenticated render, and XenForo would skip read marking for it).
- A prefetch flag (`Sec-Purpose`) or any server-side special case for warms: the warm is the
  navigation.
- View beacons, chunked post streams, client-side templates, client identity-map stores,
  stale-while-revalidate for members, long-poll fallbacks, a Navigation API rewrite.
- Badge polling (Feature C pushes counts) and reserved ad-space boxes.
- A PHP flood check on the token route (the nginx `limit_req` snippet above is the limit).
- Guest SPA by default (`ussAccSpa = all` stays opt-in until the bench gate passes).
