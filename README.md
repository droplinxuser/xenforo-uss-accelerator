# USS Accelerator (XenForo 2.3 add-on)

Add-on ID `USS/Accelerator`, version 1.0.0 (`1000070`). Requires XenForo 2.3.0+ (built and checked
against the 2.3.14 sources) and PHP 8.5+ (8.6 is the rollback series and must also work).

The add-on is built for the `setup.sh` stack: compiled nginx with the guest `fastcgi_cache`
(server-configs-nginx `h5bp/php_xf.conf`), source PHP-FPM, MariaDB, and Valkey on
`/run/valkey/valkey.sock`. SV RedisCache uses that Valkey for the XenForo cache and for sessions.

Guests on cacheable URLs never reach PHP, so the add-on works on everything else: logged-in
members, guest cache bypasses and cache misses. [DESIGN.md](DESIGN.md) is the design contract and
describes the implementation in detail.

> **Status: nothing in this add-on has been measured yet.** Every gain below is an estimate
> reasoned from the XenForo source, not a benchmark result. As of 1.0.0 the code has not been
> through `php -l`, has not been installed on XenForo, and has not been A/B-benchmarked (the JS was
> only parsed with JavaScriptCore, the XML only linted). The repository's no-regression gate
> applies: a feature becomes a default only after the [benchmark plan](#benchmark-plan) shows no
> tier losing req/s or p99 beyond noise on both the Intel and the AMD test host.

## Features

All features are off when `ussAccEnabled` is off. Each feature also has its own switch, and on
any exception the add-on logs it (`USS Accelerator: ` prefix in the server error log) and lets
core behaviour continue. The default path adds no database queries and no cache round trips:
settings come only from the preloaded options and from `config.php`.

### A. Server CPU and latency for uncached pages

| Part | What it does | Why (estimate, unmeasured) |
|---|---|---|
| A1 Early flush (`Defer`) | After the response is built and the session saved, calls `fastcgi_finish_request()` and only then runs the deferred work. With nothing deferred the request ends exactly as in core. Only for requests that went through XenForo's dispatcher in the public app under PHP-FPM; skipped in debug mode and for file and stream responses. | XenForo never calls `fastcgi_finish_request()`. Shutdown work (read marks, view counts, session activity, cache writes, push) currently delays the bytes the visitor is waiting for. |
| A2 Deferred thread writes | On a member's thread view (GET only), `logThreadView` and `markThreadReadByVisitor` run after the flush. POST, API and job paths stay synchronous. | Takes 2 to 4 write queries off the critical path of the most common member page. |
| A3 Activity throttle | Writes a member's `xf_session_activity` row at most once per interval (default 60 s), after the flush. Guests always take the core path. | Removes one `INSERT … ON DUPLICATE KEY UPDATE` from most member page views. The "current location" in the online list can lag by up to the interval. |
| A4 Session write elision | Skips the session SET when the session data has not changed and was written within the last quarter of the session lifetime. Never skips when the session id changed. | Saves one serialize and one Valkey SET per member page. Trade-off: an idle session can expire up to lifetime/4 earlier (1 h with the 4 h default). |
| A5 Emoji fast path | `EmojiFormatter::formatEmojiToImage()` returns text that has no byte ≥ 0x80 unchanged without running the emoji regex, and builds the rule set once per request. It was checked against the source that the regex cannot change pure-ASCII input. | The unicode emoji regex runs on every formatted string. |
| A6 Post render cache | Caches the rendered HTML of post bodies (`bb_code` in `post` context) in the XenForo cache (Valkey) and fetches a whole thread page with one multi-get. Assets and page params that the render adds (CSS, JS, inline JS/CSS, `hasLb`, `jsState`) are replayed on a hit. The key covers every viewer-dependent input found in the renderer (attachment permission, ignored quoted members, third-party cookie consent for media, style, language, host and base path, attachments, unfurl state and a global epoch); the message itself is hashed with xxh128. Not cached: posts using tags outside the whitelist, `[EMBED]`, pending unfurls, non-GET requests, renders that contain the CSRF token, renders with template errors, and entries over the size limit. | BB code parsing and rendering is usually the largest PHP cost of a thread page. |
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
  page key. They contain nothing visitor-specific: no visitor block, no job state, no CSRF token.
  The client writes its own CSRF token into the forms it inserts.
- **Guest link prefetch.** When guests are not SPA'd, guest HTML pages carry a `Speculation-Rules`
  header pointing at a static rule file, so Chromium browsers prefetch forum, thread, category and
  tag pages on press (or hover with `moderate`). These are guest cache hits. Members never get it.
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
  `XF.updateVisitorCounts()`.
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

Why (estimate, unmeasured): live counts without polling, and no `XF.ajax` traffic just to refresh
badges. The cost on the server is one `hash_hmac` per member page and no added queries.

## Options

Group **USS Accelerator** (ACP → Setup → Options). Display order: performance 100–199, SPA
200–299, realtime 300–399.

| Option | Type / default | Meaning |
|---|---|---|
| `ussAccEnabled` | on/off, on | Master switch for every feature. |
| `ussAccEarlyFlush` | on/off, on | A1: flush the response, then run deferred work (PHP-FPM only). |
| `ussAccDeferThreadWrites` | on/off, on | A2: defer thread view count and read marking on member GETs. Needs A1. |
| `ussAccActivityInterval` | seconds 0–900, 60 | A3: session activity write interval for members; 0 = core behaviour. |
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
| `ussAccSpeculation` | off / conservative / moderate, conservative | B: guest `Speculation-Rules` link prefetch (only while `ussAccSpa` is not `all`). Needs the nginx content type below. |
| `ussAccSpaAnalytics` | history / gtag / datalayer / off, history | B: page views for SPA navigations. `history` sends nothing (GA4 enhanced measurement and GTM history triggers already count them); `gtag` sends `page_view`; `datalayer` pushes `{event: 'virtualPageView', page_location, page_title}`. |
| `ussAccViewTransitions` | off / spa / all, off | B: view transitions around SPA swaps (`spa`), plus cross-document transitions on normal loads (`all`); never under reduced motion. |
| `ussAccRealtime` | on/off, off | C: enable push (needs Centrifugo and a secret). |
| `ussAccRealtimeWsUrl` | text, empty | C: public `wss://…/connection/websocket`; empty = same origin. |
| `ussAccRealtimeApiUrl` | text, `http://127.0.0.1:8000/api` | C: Centrifugo server API; `http://` is accepted only for loopback, otherwise `https://`. |
| `ussAccRealtimeApiKey` | text, empty | C: server API key (prefer `config.php`). |
| `ussAccRealtimeSecret` | text, empty | C: HS256 token secret (prefer `config.php`). |
| `ussAccRealtimeTokenTtl` | seconds 300–86400, 3600 (advanced) | C: connection and subscription token lifetime. |
| `ussAccRealtimeChannelPrefix` | text, `xf` (advanced) | C: Centrifugo namespace (2–64 of `A-Z a-z 0-9 - _ .`); invalid values fall back to `xf`. |
| `ussAccRealtimeThreads` | on/off, on | C: live new-replies notice on thread pages. |

## config.php overrides

Secrets belong in `src/config.php`, not in the database. Non-empty values here override the options:

```php
$config['ussAccelerator']['realtime'] = [
	'apiUrl'   => 'http://127.0.0.1:8000/api',
	'apiKey'   => 'REPLACE_WITH_THE_CENTRIFUGO_HTTP_API_KEY',
	'secret'   => 'REPLACE_WITH_THE_CENTRIFUGO_HMAC_SECRET',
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

Build the archive on the workstation. Pass XenForo's master template file so the build can check
that the SPA frame still matches the release's PAGE_CONTAINER (DESIGN.md B3.13):

```sh
XF_TEMPLATES_XML=/path/to/xenforo/src/addons/XF/_data/templates.xml tools/build-xf-addon.sh
# PAGE_CONTAINER drift check: ok (84 lines, 40d26d2e…)
# -> dist/xenforo_addon_USS-Accelerator-1.0.0.zip
```

Without `XF_TEMPLATES_XML` the upstream comparison is skipped with a warning (the frame is still
checked against its own pinned hash). On drift the build prints a diff and fails: re-copy the region
into `uss_acc_spa_frame` and update the `uss-acc-page-container-region-sha256:` line.

The archive contains `upload/src/addons/USS/Accelerator` (with `hashes.json`, generated the way
XenForo's release builder does it) and `upload/js/uss/accelerator` (`spa.js`, `realtime.js` and the
two speculation rule files).

On a test host, with the repository's bench harness:

```sh
scp dist/xenforo_addon_USS-Accelerator-1.0.0.zip root@203.0.113.10:/root/work/pkg/
ssh root@203.0.113.10 'tests/bench-php-matrix/install-addons.sh USS/Accelerator'
```

`install-addons.sh` unpacks every `/root/work/pkg/xenforo_addon_*.zip` into the forum root and runs
`cmd.php xf:addon-install` for the IDs given. Upgrades use `cmd.php xf:addon-upgrade USS/Accelerator`.

Without the harness: ACP → Add-ons → Install/upgrade from archive, and upload the zip.

After install, check ACP → Appearance → Template modifications. All eight `uss_acc_*`
modifications must apply: `uss_acc_page_js`, `uss_acc_view_transitions`, `uss_acc_spa_frame_start`,
`uss_acc_spa_frame_end`, `uss_acc_js_config`, `uss_acc_rt_js_config` and `uss_acc_rt_thread_marker`
once each, and `uss_acc_spa_ad_slots` ten times (one per container ad position). A style that has
customised PAGE_CONTAINER, `helper_js_global` or `thread_view` may need the same edits by hand.

## nginx

### Speculation rule files (guest prefetch)

Chrome ignores a `Speculation-Rules` rule set unless it is served as
`application/speculationrules+json`. server-configs-nginx maps `.json` to `application/json`, and
the `location ^~ /js/` block in `h5bp/xf2.conf` has no override, so as shipped the rules would be
ignored. Add inside that `/js/` block:

```nginx
location ~ ^/js/uss/accelerator/speculation-guest(?:-moderate)?\.json$ {
  types { }
  default_type application/speculationrules+json;
  add_header Cache-Control "public, max-age=3600";
  # repeat the security headers of the parent block here if it sets any with add_header
  try_files $uri =404;
}
```

Check: `curl -sI https://site-a.example/js/uss/accelerator/speculation-guest.json` shows
`content-type: application/speculationrules+json`, and a guest page shows
`speculation-rules: "/js/uss/accelerator/speculation-guest.json"`. In Chrome DevTools →
Application → Speculative loads the rule set must be listed without errors.

The header is not sent when `javaScriptUrl` points at another origin (a cross-origin rule set needs
CORS). For a forum in a sub-directory, edit the root-relative paths in both rule files.

### Centrifugo WebSocket

An upstream, plus an exact-match location in the forum's server block. Only the WebSocket endpoint
is proxied; `/api` is never reachable from outside.

```nginx
upstream xf_centrifugo {
  server 127.0.0.1:8000;
  keepalive 16;
}

server {
  server_name site-a.example;
  # ...
  location = /connection/websocket {
    proxy_pass http://xf_centrifugo;
    include h5bp/proxy_ws.conf;
  }
}
```

`h5bp/proxy_ws.conf` already sets the upgrade headers, Host and the X-Forwarded headers. Do not
set them again in the location: duplicate Host headers break the handshake.

### Token route rate limit

`POST uss-acc/realtime-token/` is members-only and CSRF-checked, but each call is a PHP request. A
normal browser calls it about once per token lifetime (one batched request renews the connection
and every thread channel), plus once per wake from idle, back/forward restore or reconnect, and
backs off on any failure. Limit it **per member session, not per IP**: behind a reverse proxy
without `real_ip`, or on mobile carrier NAT, one address covers thousands of members, and a per-IP
bucket would starve all of them at once. With friendly URLs (the route is then a real path nginx
can match):

```nginx
# http {} context.  Key: the XenForo session cookie (<cookie prefix>session, xf_session with the
# default prefix xf_; use the board's own prefix from config.php).  Requests without the cookie
# fall back to the client address.
map $cookie_xf_session $uss_acc_rt_key {
  default $cookie_xf_session;
  ""      $binary_remote_addr;
}
limit_req_zone $uss_acc_rt_key zone=uss_acc_rt_token:10m rate=6r/m;

# server {} block, next to the WebSocket location
location = /uss-acc/realtime-token/ {
  limit_req zone=uss_acc_rt_token burst=10 nodelay;
  # same front-controller fallback as the site's main XenForo location
  try_files $uri /index.php?$uri&$args;
}
```

`limit_req` runs before `try_files`, so the limit applies before PHP. Copy the `try_files` line
from the site's main XenForo location. The client treats a 429 or 503 like any other temporary
failure and backs off (15 s doubling to 10 min).

The cookie key stops a normal browser from exhausting anyone else's budget; a client that invents
a new cookie per request gets a fresh bucket each time, but such a request has no member session
and XenForo rejects it (403 or the CSRF 400) without building any token. If you also want a
per-address backstop, add a second, much higher limit (for example a `$binary_remote_addr` zone at
`600r/m` with `limit_req zone=... burst=200 nodelay;` in the same location), and only after
`set_real_ip_from` / `real_ip_header` are configured for every proxy in front of the origin
(Cloudflare: `real_ip_header CF-Connecting-IP;` plus its published ranges). Without that,
`$binary_remote_addr` is the proxy's address and any per-IP limit applies to the whole board.

## Centrifugo setup (Feature C)

1. Install the Centrifugo **v6** binary as `/usr/local/bin/centrifugo`, under a dedicated system user.
2. Copy [`centrifugo/config.json.example`](centrifugo/config.json.example) to
   `/etc/centrifugo/config.json` (mode 0640, owner `root:centrifugo`). Generate the HMAC secret and
   the API key (for example `openssl rand -hex 48`), put the same values in `config.php` (above),
   and set `client.allowed_origins` to the forum origin, for example `https://site-a.example`.
3. Namespaces: the channel names are `<prefix>:user_<user_id>` (personal, joined server-side through
   the connection token's `channels` claim) and `<prefix>:thread_<thread_id>` (joined with a
   subscription token). The namespace `name` must equal `ussAccRealtimeChannelPrefix` (`xf` by
   default). It needs no `allow_subscribe_for_client`, `allow_user_limited_channels` or
   `allow_publish_*` setting: leave them off, so no client can join or publish without a token the
   board signed.
4. The server API and WebSocket share `127.0.0.1:8000`. Nothing listens on a public address.
5. Several boards on one Centrifugo: give each board its own prefix and add one namespace per prefix.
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

Firewall: **never open the Centrifugo port (8000) or its API.** UFW needs no rule, because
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
   interval, session elision, emoji fast path, render cache, Speculation-Rules). Each must be at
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

- **Not run.** Nothing has been executed, installed or benchmarked yet (see the status note at the
  top).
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
- **Activity throttle.** The online list's location can lag by up to the activity interval.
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
  - **AdSense auto ads do not refresh** on SPA navigation (Google places them once per document).
    Use ad units in the `data-uss-ad` slots and refresh them from `uss-acc:navigated` /
    `ussAccSpaPageChangeJs` (for example `googletag.pubads().refresh()` for Google Ad Manager), or
    exclude ad-heavy routes.
- **Speculation rules:** Chromium only; ignored unless nginx sends the right content type;
  `Clear-Site-Data` `prefetchCache`/`prerenderCache` are Chromium-specific values. XenForo's own
  PHP page cache (if enabled instead of nginx's) stores pages before the header is added, so its
  entries lack it. Behaviour of the exact URL patterns in Chrome is unverified.
- **View transitions** add a frame of delay and GPU work on low-end phones; ads that load late can
  animate badly. Off by default.
- **Realtime:**
  - Conversation deletes done through raw SQL resync only on the member's next `XF.ajax` response.
  - The Centrifugo frame shapes come from the protocol documentation and have not been tested
    against a live server; back/forward-cache eligibility with an open socket and Web Locks is not
    yet verified in browsers.
- **Unbundled JS.** JS ships unminified (nginx compresses it); there is no build tooling.

## Not implemented

Deliberately left out of 1.0.0 (reasons in `research/SPA-RESEARCH-SYNTHESIS.md` and DESIGN.md B2/B3):

- Speculation rules or prerender for members, and prerender for anyone (a member prefetch is a full
  authenticated render, and XenForo would skip read marking for it).
- A prefetch flag (`Sec-Purpose`) or any server-side special case for warms: the warm is the
  navigation.
- View beacons, chunked post streams, client-side templates, client identity-map stores,
  stale-while-revalidate for members, long-poll fallbacks, a Navigation API rewrite.
- Badge polling (Feature C pushes counts) and reserved ad-space boxes.
- Automatic insertion of new replies: the realtime notice only offers XenForo's own "load new
  messages" link; no post content travels over the socket.
- A PHP flood check on the token route (the nginx `limit_req` snippet above is the limit).
- Guest SPA by default (`ussAccSpa = all` stays opt-in until the bench gate passes).
