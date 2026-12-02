# USS Accelerator — XenForo 2.3 add-on design (v1.0.0)

Add-on ID `USS/Accelerator`, namespace `USS\Accelerator`, version `1.0.0` (`version_id` 1000070),
requires XenForo 2.3.0 (`2030070`) and PHP 8.5+.  Built for the `setup.sh` stack: compiled nginx with
the guest `fastcgi_cache` (server-configs-nginx `h5bp/php_xf.conf`), source PHP-FPM 8.5 (static pool,
OPcache JIT, `validate_timestamps=1`), MariaDB, Valkey on `/run/valkey/valkey.sock` used by
SV RedisCache for the XF cache **and sessions** (maxmemory-policy `allkeys-lru`), no APCu.

Guests on cacheable URLs never reach PHP.  This add-on targets everything else: logged-in members,
guest cache bypasses, cache misses, and the page container work behind them.

This document describes what **is implemented** in 1.0.0 (sections A, B, C, request lifecycle) and
keeps the design history (B2, B3) with a status on every item.  Nothing has been installed, linted
with `php -l` or benchmarked yet (no PHP on the workstation); see "Verification" at the end.

## Layout

```
xenforo-uss-accelerator/   (repository root)
  DESIGN.md  README.md  research/*.md  centrifugo/config.json.example     (not shipped)
  upload/src/addons/USS/Accelerator/
    addon.json  build.json  Setup.php
    _data/  (options, option_groups, phrases, code_event_listeners, class_extensions,
             template_modifications, templates, routes .xml)
    Defer.php                  post-response work queue (A1)
    Timing.php                 Server-Timing collector (A7)
    RenderCache.php            post BB code HTML cache (A6)
    Listener/Perf.php          A: flush, timing, render-cache batching, epoch bumps
    Listener/Spa.php           B: request flag, renderer switch, guest speculation rules, Clear-Site-Data
    Listener/Realtime.php      C: templater functions
    XF/...                     class extensions, mirroring the XF class path
    Spa/State.php              B: request state, _ussSpa stripping, renderer.unknown wrapper
    Spa/Renderer.php           B: the 'ussspa' renderer (extends XF\Mvc\Renderer\Json)
    Spa/Frame.php              B: builds the frame + `uss` block from the page params
    Realtime/Config.php  Jwt.php  Tokens.php  Publisher.php              (C)
    Pub/Controller/RealtimeController.php                                (C)
  upload/js/uss/accelerator/spa.js  realtime.js
tools/build-xf-addon.sh        -> dist/xenforo_addon_USS-Accelerator-<ver>.zip
                                  (with the PAGE_CONTAINER drift check, B3.13)
```

Every option, phrase, template and listener uses these prefixes:
options `ussAcc*`, option group `ussAccelerator`, phrases `uss_acc_*` (and XF's `option.ussAcc*`,
`option_explain.ussAcc*`, `option_group.ussAccelerator`, `option_group_description.ussAccelerator`),
templates and template modifications `uss_acc_*`, route prefix `uss-acc`, JS namespace `XF.UssAcc`,
CSS class prefix `ussAcc-`, data attributes `data-uss-*`, DOM events `uss-acc:*`.  Option display
order bands: performance 100–199, SPA 200–299, realtime 300–399.  Every phrase is `version_id`
1000070.

## Hard rules for all code

1. **Zero added DB queries or cache round trips** on the default path.  Read settings only from
   `\XF::options()` (preloaded) or `\XF::config('ussAccelerator')`.
2. Every listener on a per-template / per-controller / per-entity event **must** carry a `hint`.
3. Markup changes go through **template modifications** (compiled once), never post-render regex.
4. Each feature has its own on/off option and fails open: any exception in add-on code is logged with
   `\XF::logException($e, false, 'USS Accelerator: ')` and core behaviour continues.
5. Nothing visitor-specific may ever appear in a guest-cacheable response (guest HTML or guest SPA JSON
   is stored by nginx and replayed to every guest).
6. No new PHP extensions (no APCu).  No external libraries; no build tooling (JS ships unminified,
   nginx compresses it).
7. **PHP 8.5+ only** (operator decision 2026-12-02; `addon.json` requires `php >= 8.5.0`, and the
   code must also run on 8.6, the deployment's rollback series).  Use 8.3–8.5 features where they make
   the hot path cheaper or simpler: `curl_share_init_persistent()` (8.5) to reuse the loopback
   connection to Centrifugo across FPM requests, `array_first()`/`array_last()` (8.5), `array_find()`/
   `array_any()`/`array_all()` (8.4), `json_validate()` (8.3), typed class constants, `#[\Override]`
   on overridden methods, first-class callables.  The pipe operator and `clone with` are allowed where
   they read better; never use a feature just to use it.  `declare(strict_types=1)` is NOT used (XF
   core does not), tabs for indentation like XF core, `XFCP_` class-extension pattern, always call
   `parent::`.
   *In use:* `curl_share_init_persistent` (Publisher), typed class constants (RenderCache, Publisher),
   `#[\Override]` on every overriding method, first-class callables (Publisher), `hash('xxh128')`
   (RenderCache message part, Session elision hash).  Considered and rejected as no gain on these
   call sites: `array_any`/`array_all` (closure per element, loses early exit), `array_first`/
   `array_last`, `json_validate`, pipe operator, `clone with`.
8. Use the XF 2.3 real class names (`XF\Pub\Controller\ThreadController`, `XF\Repository\ThreadRepository`,
   `XF\Repository\SessionActivityRepository`, `XF\Repository\UserAlertRepository` …) in
   `class_extensions.xml` and in hints.  Verify each against `src/XF` before use.

## Request lifecycle (public app, as implemented)

| Point (XF 2.3.14 source) | Add-on work |
|---|---|
| `Pub\App::start()` end → `app_pub_start_end` (Pub/App.php:255) | `Listener\Spa::appPubStartEnd`: records `State::$startUserId`; if `_ussSpa` is present, strips it from input, `REQUEST_URI`/`UNENCODED_URL`/`QUERY_STRING` and the superglobals; when it is `1`, the request is a GET and the visitor class is allowed, wraps `renderer.unknown` and sets `State::$active`.  The response type is **not** changed. |
| `dispatcher_pre_dispatch` (Mvc/Dispatcher.php:96) | `Defer::markDispatching()`: only from here on can `Defer::willFlush()` be true. |
| controller runs as `html` | Canonical-URL and page-range redirects apply exactly as for a full page; no CSRF check (only `js*` types are checked, Mvc/Controller.php:149-166).  A2/A3 push their writes to `Defer`. |
| `controller_post_dispatch`, hint `XF\Pub\Controller\ThreadController` | `RenderCache::recordReply` remembers the page's posts for one batched `getItems()`. |
| `dispatcher_post_dispatch` (Mvc/Dispatcher.php:221) | `Listener\Spa::dispatcherPostDispatch`: when `State::$active`, switches the final reply to response type `ussspa`; a non-HTML reply (file, XML, RSS) sets `forceFull = 'type:<type>'`. |
| `dispatcher_pre_render` / `dispatcher_post_render` | `Timing` render start / end. |
| render | `Spa\Renderer` (for `ussspa`) or core; `Templater::fnBbCode` serves post bodies from the render cache. |
| `Pub\App::complete()` end → `app_pub_complete` (Pub/App.php:523), after the session save and XF's own page-cache save | order 10 `Listener\Perf`: `Timing::apply` (members only), `Defer::arm`.  Order 20 `Listener\Spa`: `Clear-Site-Data` on a user change (guest speculation rules are inline, `uss_acc_page_js`). |
| shutdown, after `$response->send()` (XF.php:637, 900) | the armed closure: `fastcgi_finish_request()`, then drain the `Defer` queue (render-cache writes, thread view/read writes, activity write, realtime publish). |

## Feature A — server CPU and latency for uncached pages

| Option | Type / default | What |
|---|---|---|
| `ussAccEnabled` | onoff / 1 (100) | master switch for every feature below and B, C |
| `ussAccEarlyFlush` | onoff / 1 (110) | `fastcgi_finish_request()` after the response, then run deferred work |
| `ussAccDeferThreadWrites` | onoff / 1 (120) | member GET: defer `logThreadView` + `markThreadReadByVisitor` to after the flush |
| `ussAccActivityInterval` | spinbox 0–900 s / 60 (130) | members: write `xf_session_activity` at most once per N s (0 = core behaviour) |
| `ussAccSessionElision` | onoff / 1 (140) | skip the session SET when the data is unchanged and was written < lifetime/4 ago |
| `ussAccEmojiFastPath` | onoff / 1 (150) | return ASCII-only text from `EmojiFormatter` without running the emoji regex |
| `ussAccRenderCache` | onoff / 1 (160) | cache the rendered HTML of post bodies in the XF cache (Valkey) |
| `ussAccRenderCacheTtl` | spinbox ≥ 60 s / 14400 (161) | entry lifetime (backstop) |
| `ussAccRenderCacheMaxBytes` | spinbox / 65536 (162) | never store larger entries; 0 = no limit |
| `ussAccRenderCacheTags` | textbox, advanced / see A6 (163) | BB code tags a cacheable message may contain (comma list) |
| `ussAccServerTiming` | radio off/admin/all / off (190) | `Server-Timing` + `X-USS-Acc`; `all` = all **members**, never guests |

### A1. `Defer` (implemented)

```php
namespace USS\Accelerator;
final class Defer
{
	public static function push(\Closure $fn, ?string $key = null): void;  // keyed push replaces + moves to the end
	public static function willFlush(): bool;     // memoised; false until dispatcher_pre_dispatch
	public static function markDispatching(): void;  // dispatcher_pre_dispatch listener only
	public static function arm(\XF\Pub\App $app, \XF\Http\Response $response): void;  // app_pub_complete only
}
```

* `willFlush()` is true only when: the public app, PHP-FPM (`fastcgi_finish_request` exists),
  `ussAccEnabled` + `ussAccEarlyFlush`, not `\XF::$debugMode`, **and `dispatcher_pre_dispatch` has
  fired** (only `XF\App::run()` creates the dispatcher, so `job.php`, `unfurl.php` and other entry
  scripts that build a `Pub\App` without `run()` keep core semantics).  Before dispatch it returns
  false without memoising; after, the result is memoised.
* Otherwise `push()` hands the closure to `\XF::runOnce($key, $fn)` / `\XF::runLater($fn)`.
* `arm()` registers `\XF::runLater(fn: fastcgi_finish_request(); drain())`.  XF drains the run-once
  queue before render (Mvc/Dispatcher.php:157-164) and again at shutdown after `$response->send()`
  (XF.php:637, 900), so the closure runs after the body is sent.  Stream / file bodies and debug
  mode: no flush, just drain.
* `drain()` loops until the queue is empty (max 5 passes), each closure in try/catch → logException.
  A safety `register_shutdown_function` drains anything left if `arm()` never ran.  A push after the
  final drain runs immediately.

### A2. Deferred thread writes (implemented)
`XF\Repository\ThreadRepository` extension: `logThreadView()` and `markThreadReadByVisitor()` push a
closure that calls a private method which calls `parent::` when `ussAccEnabled`,
`ussAccDeferThreadWrites`, `Defer::willFlush()` and the request is a GET (memoised per request);
`markThreadReadByVisitor` then returns `true` (callers in `ThreadController` ignore the value).
POST / API / job paths stay synchronous.  SV RedisViewCounter, if installed, extends
`logThreadView` too; deferring the outer call keeps its behaviour.

### A3. Session activity throttle (implemented)
`XF\Repository\SessionActivityRepository::updateSessionActivity()` extension, members only (guests,
including `PageCache::setSessionActivity`, take the core path).  The session keeps
`ussAccAct = [user_id, time]` of the last real write; within `ussAccActivityInterval` the call
returns without writing; otherwise the write is pushed to `Defer` (key `ussAccActivity`) and the
marker set at once.  The marker changes only once per interval, so it does not defeat A4.

### A4. Session write elision (implemented)
`XF\Session\Session` extension.  `start()` stores `hash('xxh128', serialize($data))` and the session
id when the session existed.  `save()` returns `true` without touching the storage when the session
existed under the same id, the hash is unchanged and `_ussW` (time of the last real write) is less
than lifetime/4 old; otherwise it stamps `_ussW = \XF::$time` and calls `parent::save()`.
`regenerate()`, `changeUser()` and `logoutUser()` produce a new id and always write.

### A5. Emoji fast path (implemented)
`XF\Str\EmojiFormatter::formatEmojiToImage()` returns input with no byte ≥ 0x80 unchanged (the core
regex was checked to never change pure-ASCII input; shortname conversion is a different method and
untouched).  The rule set is built once per request.

### A6. Post render cache (`RenderCache`, implemented, entry format **v=2**)
`XF\Template\Templater::fnBbCode()` extension.  Cached only when: feature on; public app; GET;
`$type === 'html'`; `$context === 'post'`; `$content instanceof \XF\Entity\Post` and it exists; the
XF cache is configured; every BB code tag known to the `post` rule set that occurs in the message is
in `ussAccRenderCacheTags` (default
`b,i,u,s,color,font,size,url,email,img,quote,code,icode,php,html,plain,list,*,left,center,right,justify,indent,user,attach,media,spoiler,ispoiler,heading,table,tr,th,td,hr`;
`sub`/`sup` are not core tags, `[EMBED]` is excluded because it renders other content per viewer).

* Key = `uss_acc_rc_` . sha1(JSON of parts).  The message part is `hash('xxh128', $bbCode)` (the
  only large input, hashed once per post per request); all viewer-dependent parts stay inside the
  final sha1.  The docblock of `RenderCache.php` lists the 17 viewer-dependent inputs found in the
  renderer and how each is keyed (attachment permission `va`, `Post::canView` `cv`, ignored quoted
  members `ig`, third-party media consent `tp`, author link trust `lt`, base path `bu`, `sec`,
  `etn`, unfurl state `uf`, language `lang`/`xlang`, style `st`/`sm`, epoch `ep`, `js`, `xf`,
  per-post data, caller options `op`).
* Stored value (v=2): `v`, `h` (HTML) and the side effects diffed around the core render: `c` CSS
  templates, `j` JS, `i` inline JS, `ic` inline CSS, `p`/`w` page params read/written, `l` lightbox
  state (`hasLb` before/after).  A hit replays them with `includeCss()`/`includeJs()`/`inlineJs()`
  and the page params.
* Never stored: renders containing the request's CSRF token, renders that logged a template error or
  advanced `unique_id()`, pending unfurls, entries over `ussAccRenderCacheMaxBytes` (read once per
  request), non-GET.
* Batching: the `controller_post_dispatch` listener (hint `XF\Pub\Controller\ThreadController`)
  records the posts; the first lookup builds every key (options `[]`) and fetches them with one
  `getItems()` (MGET).  Misses are written back with `getItem()`+`set()`+`expiresAfter()`+`save()`
  in one `Defer` closure (key `ussAccRenderCacheWrite`).
* Epoch: simpleCache `USS/Accelerator` → `renderEpoch` (preloaded).  Bumped once per request
  (`\XF::runOnce('ussAccRenderEpoch')`, after commit) by `entity_post_save`/`entity_post_delete`
  listeners hinted for AddOn, BbCode, BbCodeMediaSite, Language, Option (only when `option_value`
  changed), Phrase, Smilie, Style, StyleProperty, Template, TemplateModification, and by Setup
  install / upgrade / rebuild / enable-disable.
* `FORMAT` bumps only when the entry format changes or an old key could map to a different meaning;
  the 1.0.0 switch from sha1 to xxh128 for the message changed every key, so old entries simply
  miss and expire.

### A7. Server-Timing (`Timing`, implemented)
`dispatcher_pre_render` / `dispatcher_post_render` record microtime; `app_pub_complete` adds
`Server-Timing: app;dur=…, dispatch;dur=…, render;dur=…, db;desc="N queries", rc;desc="hit H miss M skip S"`
and `X-USS-Acc: rc=H/M/S`.  **Never on guest responses**, in either mode: nginx stores headers with
the body and would replay one request's numbers to every guest.  `admin` = administrators only,
`all` = every member.

## Feature B — SPA navigation

| Option | Type / default (order) | What |
|---|---|---|
| `ussAccSpa` | radio off/members/all / **members** (200) | who gets SPA navigation (B3.1) |
| `ussAccSpaExclude` | textarea / `/attachments/`, `/account/upgrades`, `/misc/contact` (210) | route prefix or `/regex/flags` per line never handled by the SPA |
| `ussAccSpaSidebarWidgets` | onoff / 1 (220) | render `pub_sidebar_top/bottom` widgets in SPA frames |
| `ussAccSpaReloadAfter` | spinbox 0–1000 / 50 (230) | full page load after N SPA navigations; 0 = never |
| `ussAccSpaStyleIds` | textbox / '' (240) | staged rollout: style ids that use the SPA; empty = all (B2.9) |
| `ussAccSpaPageChangeJs` | textarea, advanced / '' (250) | function body run after every SPA navigation with `event` = navigated detail (B2.8) |
| `ussAccSpeculation` | radio off/conservative/moderate / conservative (260) | guest inline speculation rules (B3.4) |
| `ussAccSpaAnalytics` | radio history/gtag/datalayer/off / history (270) | page-view reporting (B3.5) |
| `ussAccViewTransitions` | radio off/spa/all / off (280) | view transitions (B3.16) |

### Request flow (implemented)
1. The client requests the destination with **`_ussSpa=1`** added (`?` or `&`), plain `fetch`,
   `credentials: 'same-origin'`, **no `X-Requested-With`, no `_xfToken`, no purpose header**.
2. `app_pub_start_end` (after the visitor is known, before routing): `State::stripFromRequest()`
   removes the parameter from `Request::$input`/`$server` (reflection; the properties are protected
   and have no unset API) and from `$_GET`/`$_REQUEST`/`$_SERVER`, so routing, `$xf.uri`/`$xf.fullUri`,
   breadcrumbs, canonical redirects and every link never carry it.  It is stripped even when the
   request is not served as a frame.  When the value is `1`, the request is a GET and
   `State::isAllowedFor($visitor)` (members, or everyone for `all`), the `renderer.unknown` container
   entry is wrapped to return `USS\Accelerator\Spa\Renderer` for type `ussspa` **only while
   `State::$active`** (a hand-made `?_xfResponseType=ussspa` renders HTML), and `State::$active = true`.
3. The controller runs as **`html`**: canonical-URL and page redirects behave as on a full page and
   there is no CSRF check (B2 CRITICAL correction, resolved this way rather than by setting
   `_xfResponseType`).
4. `dispatcher_post_dispatch` switches the final reply to `ussspa`.  A reply with another type
   (raw file, XML, RSS) is marked `forceFull = 'type:<type>'` and never rendered or streamed.
5. `Spa\Renderer extends XF\Mvc\Renderer\Json`:
   * View replies always render the HTML template fallback (never a view's `renderJson()`), so the
     body exposes exactly what the HTML page exposes.
   * `renderErrors()` renders the error page like `Html::renderErrors` (view `XF:Error`, template
     `error`), keeps `status: "error"` and the `errors` list; the frame is built in place (B3.8).
   * `renderRedirect()` keeps XF's `{status:'ok', redirect}` and adds `X-Accel-Expires: 0` for
     non-permanent redirects (the HTML renderer answers those with an uncacheable 303; as JSON it
     would be a cacheable 200).
   * `postFilter()`: with a `forceFull` reason → `{status:'ok', uss:{v:1, forceFull}}` +
     `X-Accel-Expires: 0`; otherwise `Frame::build()`, then default JSON params.  For guests `job`
     and `debug` are removed (core adds `visitor` only for members).
6. `Frame::build()` (View, Message and Error replies) repeats `Pub\App::renderPageHtml()`'s param
   preparation minus the notices, calls `Pub\App::getNavigation()` (so `navigation_setup` fires),
   adds sidebar widgets per option, fires `app_pub_render_page`, and renders `public:uss_acc_spa_frame`.
   forceFull reasons: `container` (page set its own `template`, or the style's own PAGE_CONTAINER
   changes the frame region while `uss_acc_spa_frame` is not customised: `Frame::styleChangesFrameRegion`,
   cached per style and style last-modified time in the simple cache), `style` (outside
   `ussAccSpaStyleIds`), `template` (`<xf:page option="ussAccForceFull" value="1" />`, compiled to
   `Templater::setPageParam`), `type:<type>`.
7. Reply: XF's JSON (`status`, `html` with `content` = frame HTML and the CSS/JS/inline lists the
   render added, `visitor` for members) plus a top-level **`uss`** block:
   `{v:1, template, containerKey, contentKey, section, selectedNavId, title, canonical, description,
   styleId, languageId, userId, headHtml, navHtml, subNavHtml, searchHtml, hasSidebar, hasSideNav,
   av, error}` (`av` = `jsLastUpdate-styleLastModified` from `State::assetRevision()`, `error` = HTTP
   code when ≥ 400, else 0).

Guest-cache safety: guest SPA replies are ordinary guest-cacheable URLs (`?_ussSpa=1` is its own
nginx key).  Every value derives from the URL, the guest visitor and the style/language cookies in
the cache key; no CSRF token, session data or job state.  The client writes its own CSRF token into
forms it inserts.

### Template modifications and templates (implemented)

| Key | Template | Order | What |
|---|---|---|---|
| `uss_acc_spa_frame_start` / `_end` | PAGE_CONTAINER | 10 | `<!--ussAcc:frame-->` / `<!--/ussAcc:frame-->` around the region |
| `uss_acc_spa_ad_slots` (preg_replace) | PAGE_CONTAINER | 30 | wraps the 10 `container_*` ad positions in `<xf:if contentcheck><div class="ussAcc-ad" data-uss-ad="POS">…</div></xf:if>` (empty position = no output) |
| `uss_acc_view_transitions` | PAGE_CONTAINER | 10 | `<style>` after the viewport meta for `spa`/`all`, inside `prefers-reduced-motion: no-preference` |
| `uss_acc_page_js` | PAGE_CONTAINER | 10 | includes `uss_acc_page_js` before `helper_js_global::body` (spa.js when allowed, realtime.js for members) |
| `uss_acc_js_config` | helper_js_global | 10 | `XF.config.ussAcc = {spa, spaExclude, reloadAfter, spaStyleIds, pageChangeJs, styleId, languageId, analytics, viewTransitions, av, v}` (guest-neutral) and phrase `uss_acc_offline` |
| `uss_acc_rt_js_config` | helper_js_global | 20 | members: `ussAccRt` (connection token) |
| `uss_acc_rt_thread_marker` | thread_view | 20 | thread channel marker with subscription token |

Templates: `uss_acc_page_js`, `uss_acc_realtime_js`, `uss_acc_spa_frame` (verbatim copy of the
PAGE_CONTAINER `.p-body-inner` region without notices, `PAGE_CONTAINER::` macro calls, the same
ad wrappers; its first comment line pins the drift hash, B3.13).

### Client (`js/uss/accelerator/spa.js`, implemented)
* Delegated click on same-origin `a[href]` (left button, no modifiers, not `defaultPrevented`, no
  `target`/`download`/`data-xf-click`/`rel~=external`/`data-fancybox`, not hash-only, not excluded,
  not in `[contenteditable]`, no dirty form or editor with content, no `data-uss-spa="false"`/`"off"`
  on the link, form or an ancestor).  Always excluded: `admin.php`, `install/`, `job.php`, `css.php`,
  login/logout/register/lost-password, style/language/cookie choosers, account security, two-step,
  delete and connected accounts, purchases, `attachments/`, `data/`, `internal_data/`, `uss-acc/`,
  `…/download` routes, URLs carrying `_xfToken`.
* GET forms (search, filters) navigate through the SPA (`formmethod`/`formaction`/`formtarget`,
  submitter included); POST forms never do.
* Intent warms (B3.2): members on `mousedown`, and on touch only after the finger stays 60 ms
  (touchmove/touchend cancel); guests (only when SPA'd) on `mousedown`/`touchstart` and a 75 ms
  hover entered from outside.  The warm **is** the navigation request; a click consumes it.  Max 2
  in flight (oldest aborted); none on `saveData`/2g, after `reloadAfter`, for same-page post jumps,
  or for members with a dirty page.
* Fragment cache (B3.3): `WARM_TTL` 10 s for clicks, `RESTORE_TTL` 600 s for back/forward only, 20
  entries / ~4 M characters, memory only; never `conversations/`, `direct-messages/`, `account/` or
  error frames; cleared on user, style, language or `av` change, after any successful `XF.ajax`
  POST (`ajax:before-success`; not the realtime token refresh) and on a bfcache restore (`pageshow`
  persisted, which also re-checks a member's identity with one frame fetch and reloads on a mismatch).
* Back / forward on a page with unsaved editor text saves each `XF.Draft` form first; a draft XF
  prefilled and left unchanged does not make the page dirty.
* Newest navigation wins (AbortController + token); `XF.ActionIndicator` after 300 ms, one show/hide
  pair per navigation; `aria-busy` on `<html>`.
* Swap: `uss-acc:cleanup` → region between the markers replaced (`XF.setupHtmlInsert`), title, head
  sync (canonical, alternate, prev/next, description, robots, referrer, `og:*`, `twitter:*` from
  `headHtml`), `<html>`/`<body>` template attributes, nav and sub-nav, quick-search constraints
  (`searchHtml`), CSS inserted before `extra.less`, late `DOMContentLoaded`/`load` listener patch,
  inline-mod bar cleanup → `uss-acc:loaded` → `XF.layoutChange()`, scroll (top, `#hash` re-run on the
  next layout change or at 400 ms unless the visitor scrolled, or the restored anchor) →
  `uss-acc:navigated`.
* Redirects: same-origin http(s) only as SPA hops (max 3); other http(s) → full load; `javascript:`,
  `data:`, malformed → dropped.  Same URL within 500 ms ignored; same-URL navigation uses replace and
  bypasses the cache.
* Errors: 4xx frames render in place; 502/504 one retry after 300–800 ms jitter, then full load;
  network error while offline → `XF.flashMessage(uss_acc_offline)`, page kept.  Full load on:
  non-JSON, missing `uss`, `forceFull`, style/language/user/`av` mismatch, `reloadAfter`, exception.
* Scroll anchor (B3.11): throttled `replaceState` of `{scrollY, anchor:{id,dy}}`; back/forward
  restores to the message; leaving a list stores the `js-*ListItem-N` row (`lastRow`), returning
  scrolls it into view if off screen.  The visible URL never changes while scrolling.
* Events (B3.9): `uss-acc:start` (cancelable; `preventDefault()` or `detail.url = null` → full load),
  `uss-acc:cleanup`, `uss-acc:loaded`, `uss-acc:navigated {url,title,template,cold,popstate,fromCache,adSlots,uss}`
  (also once at init with `cold: true`).  `XF.UssAcc.Spa.onPage(target, type, fn)` returns a
  remover; listeners are removed right after the next `uss-acc:cleanup` (they still receive it), so a
  navigation that fails keeps them.
* Analytics (B3.5): `history`/`off` send nothing, `gtag` sends `page_view`, `datalayer` pushes
  `{event:'virtualPageView', page_location, page_title}`; replace and same-URL navigations skipped;
  waits for `prerenderingchange`.
* View transitions (B3.16): `spa`/`all` wrap the swap in `document.startViewTransition` for link
  clicks only; never on popstate, under reduced motion, or while one is running.  `all` also turns
  on cross-document `@view-transition` in CSS.

### Guest speculation rules and Clear-Site-Data (implemented, `Listener\Spa`)
* `Clear-Site-Data: "prefetchCache", "prerenderCache"` (`appPubComplete`) when the session's
  `userId` differs from `State::$startUserId` (one comparison covers login, two-step, register,
  connected-account login, logout: `Session::changeUser`/`logoutUser`, Session.php:268-292).
* Inline `<script type="speculationrules">` printed by `Spa::renderSpeculationRules` through an
  `<xf:callback>` in `uss_acc_page_js` (inside PAGE_CONTAINER) only for: guests;
  `ussAccSpeculation` conservative/moderate; `ussAccSpa` ≠ `all`; friendly URLs; not an SPA frame;
  HTTP 200.  Inline rather than a `Speculation-Rules` header: a header rule set is ignored unless
  served as `application/speculationrules+json`, which stock nginx/h5bp configs do not do.  The
  output is the same for every guest, so XF's page cache and nginx's both store it.
* Rules: prefetch only, document rules, allowlist `<base>`, `<base>forums/*`, `<base>threads/*`,
  `<base>categories/*`, `<base>tags/*`, `<base>whats-new/` (exact; `<base>` = `request.pather`
  base path, URL-pattern syntax characters escaped); excluded thread reply/watch/report/edit/delete,
  forum post-thread/watch/mark-read, tag edit, any `_xfToken=` URL, and links matching
  `[data-xf-click]`, `[data-uss-spa="false"]`, `[rel~="nofollow"]`, `[download]`, `[target="_blank"]`,
  `?t=`/`&t=`, `.js-noSpeculate`.

### Ad-slot contract (B3.15, implemented)
The 10 container ad positions carry `data-uss-ad="<position>"` wrappers both on a full page
(modification) and in the frame (template), so the DOM matches.  `navigated.detail.adSlots` lists
the new `[data-uss-ad]` elements; ads inside content templates join by adding `data-uss-ad` to their
HTML.  AdSense auto ads do not refresh on SPA navigation (README).

## Feature C — WebSocket push via Centrifugo v6

| Option | Type / default (order) | What |
|---|---|---|
| `ussAccRealtime` | onoff / 0 (300) | enable (needs a Centrifugo server) |
| `ussAccRealtimeWsUrl` | textbox / '' (310) | public `wss://…/connection/websocket`; '' = same origin |
| `ussAccRealtimeApiUrl` | textbox / `http://127.0.0.1:8000/api` (320) | server API base; validated: http only on loopback, else https |
| `ussAccRealtimeApiKey` | textbox / '' (330) | API key (prefer config.php) |
| `ussAccRealtimeSecret` | textbox / '' (340) | HMAC secret for HS256 tokens (prefer config.php) |
| `ussAccRealtimeTokenTtl` | spinbox 300–86400, advanced / 3600 (350) | connection / subscription token lifetime |
| `ussAccRealtimeChannelPrefix` | textbox, advanced / `xf` (360) | Centrifugo namespace; must match `/^[-a-zA-Z0-9_.]{2,64}$/`, else `xf` |
| `ussAccRealtimeThreads` | onoff / 1 (370) | live "new replies" notice on thread pages |

`$config['ussAccelerator']['realtime'] = ['apiUrl', 'apiKey', 'secret', 'wsUrl', 'audience']` in
`src/config.php` overrides the options (non-empty values).

* **Members only.**  Guests get no token, no socket, no realtime JS → guest HTML stays cacheable.
* **Channels.**  Personal: `<prefix>:user_<user_id>`, subscribed **server-side** through the
  connection token's `channels` claim (no client can subscribe to it; the namespace needs no
  `allow_user_limited_channels`).  Thread: `<prefix>:thread_<thread_id>`, client subscription with a
  subscription token (no `allow_subscribe_*` on the namespace).
* **Tokens** (`Tokens`, HS256 via `hash_hmac`): connection `{sub: "<user_id>", iat, exp, channels:
  [personal]}` (+ `aud` when configured); subscription `{sub, channel, iat, exp}` (+ `aud`), only when
  the visitor can view the thread.  Connection token rendered into `XF.config.ussAccRt`; thread token
  into the `thread_view` marker (latest page of a date-ordered thread only).  Refresh:
  `POST uss-acc/realtime-token/` (members, CSRF-checked); rate-limit it in nginx (README).
* **Publishing** (`Publisher`, one `POST <api>/batch` per request after the flush via
  `Defer::push(…, 'ussAccRealtimeFlush')`): timeout 500 ms / connect 200 ms (250 / 100 when it must run
  inline), `NOSIGNAL`, `NOPROXY '*'`, no redirects, empty `Expect:`, HTTP/1.1, protocols http/https.
  On PHP 8.5 libcurl with `curl_share_init_persistent([CURL_LOCK_DATA_DNS, CURL_LOCK_DATA_CONNECT])`
  (each FPM worker keeps its keep-alive connection; logged once and unshared if it throws); Guzzle
  fallback without it.  30 s breaker after a failure, logged at most once a minute.
  * counts → personal channel after alert insert / mark-viewed that changes the count / alert delete
    (`UserAlertRepository`) and any `ConversationUser` save/delete; coalesced per user, one query for
    all affected users: `{t:'counts', conversations_unread, alerts_unviewed, total_unread}`.
  * post → thread channel (`Post` extension, visible inserts and approvals):
    `{t:'post', thread_id, post_id, user_id, post_date}`.  No content, no HTML.
* **Client** (`realtime.js`): minimal Centrifugo JSON-protocol client, one socket per browser (leader
  via `navigator.locks`, followers relay through `XF.CrossTab`; fallback every tab connects); listeners
  registered once.  Counts → `XF.updateVisitorCounts(payload, true)`.  Post events → XF's own
  "messages have been posted" indicator, never an automatic fetch; own posts and posts already on the
  page or not newer than `last_date` ignored; `(N) ` title prefix while unfocused.  One thread
  subscription per page, dropped on `uss-acc:cleanup`, re-scanned on `uss-acc:navigated`.  Identity:
  `XF.config.userId` = `cfg.uid` = JWT `sub` at start, and every refreshed token's `sub` must match,
  else stop and show `active_user_changed_reload_page`.  Idle: all tabs hidden 30 min → socket closed,
  refreshes stop, lock kept; a visible tab wakes it with a token fetch.  bfcache: `pagehide`
  persisted closes the socket and gives up the lock; `pageshow` rejoins; away > 60 s → token fetch and
  `XF.KeepAlive.refresh()` (shared 5 s stamp `XF.UssAcc.keepAliveRefreshAt`).

## B2. Refinements from a field survey (2026-12-02) — history with status
Survey of a commercial XenForo 2.3 SPA add-on on a large live board (its ~250 KB client read in a
browser, its public write-up).  It uses `XF.ajax`-style GETs with `X-Requested-With`,
`_xfResponseType=json`, `_xfToken` etc., wraps the region in `#xh-spa-body`, and has a route deny-list.

| # | Item | Status |
|---|---|---|
| 1 | Intent prefetch with `Sec-Purpose: prefetch` | **Done as amended by B3.2**: warms implemented; no purpose header, no server special case. |
| 2 | Newest navigation wins, balanced ActionIndicator | Done. |
| 3 | Canonical URLs in SPA mode | Done by design: the controller runs as `html`, so XF's canonical redirect applies and comes back as a JSON redirect. |
| 4 | Same-document post jumps | Done. |
| 5 | Scroll memory per history entry | Done, superseded by B3.11 (`history.state` anchor). |
| 6 | Late `DOMContentLoaded`/`load` listener patch | Done. |
| 7 | SPA CSS before `extra.less` | Done. |
| 8 | `ussAccSpaPageChangeJs` | Done (option 250). |
| 9 | `ussAccSpaStyleIds` staged rollout | Done (option 240, forceFull `style`). |
| 10 | GET forms through the SPA | Done. |
| 11 | Multi-quote / inline-moderation cleanup | Done: inline-mod bar/cover outside the frame removed; a removed page's `XF.MultiQuote` keeps its document click listener (message.js:627), so its add/remove are made no-ops in `beforeSwap` (otherwise every odd navigation cancelled the toggle).  Open: those listeners and SelectToQuote's `selectionchange` still leak per navigation (bounded by `ussAccSpaReloadAfter`). |
| 12 | Server-side `forceFull` with reason | Done (`container`, `style`, `template`, `type:*`). |
| 13 | Quick-search constraints | Done (`uss.searchHtml`). |
| 14 | `hasSidebar`/`hasSideNav` flags | Sent; the client needs none because the `p-body-main--with*` classes are inside the frame. |

**CRITICAL correction (2026-12-02):** XenForo enforces CSRF on every `js*` response type, GET included
(Mvc/Controller.php:149-166); a token-less `_xfResponseType=json` GET returns "Security error
occurred".  **Resolution as implemented:** the request is never given a `js*` type.  It routes as
`html` and only the final reply is switched to the custom `ussspa` type in `dispatcher_post_dispatch`;
`renderer.unknown` maps `ussspa` to `Spa\Renderer` while the SPA flag is set.  The earlier
`XF\Mvc\Renderer\Json` class extension is gone.  Safe without a token for the same reason an HTML GET
is: the body holds only what the HTML page holds, same-origin only (no CORS), `nosniff`.

Deliberately different from the surveyed add-on (unchanged): no `X-Requested-With`, no `_xfToken` in
GET URLs, no badge polling (Feature C pushes), no reserved ad-space boxes.

## B3. Decisions from the forum-SPA research (2026-12-02) — status
Full reports in `research/` (synthesis: `research/SPA-RESEARCH-SYNTHESIS.md`).  These override B and
B2 where they conflict.

| # | Decision | Status |
|---|---|---|
| 1 | `ussAccSpa` default `members` | Done. |
| 2 | Drop the prefetch flag; member warm on mousedown/touchstart is the navigation; guests on hover | Done (touch warms wait 60 ms of stillness). |
| 3 | `WARM_TTL` 10 s, `RESTORE_TTL` 600 s, 20 entries / ~4 MB, skip `conversations/`, `direct-messages/`, `account/`, clear on identity change | Done (also cleared on `av` change; error frames never stored). |
| 4 | Guest speculation rules (off/conservative/moderate), `Clear-Site-Data` on login/logout | Done (inline rules, no server config).  Chrome behaviour unverified. |
| 5 | `ussAccSpaAnalytics`, no unconditional `gtag` | Done. |
| 6 | Asset-revision guard `uss.av` | Done. |
| 7 | Redirect safety, same-URL handling | Done. |
| 8 | Errors in place, 502/504 retry, offline flash | Done. |
| 9 | Event contract, `onPage`, opt-outs, `ussAccForceFull` page option | Done; `onPage` removal moved to just after the next cleanup (deliberate). |
| 10 | Progress after 300 ms, `aria-busy` | Done. |
| 11 | Scroll anchor, list row restore | Done. |
| 12 | Head sync list | Done. |
| 13 | Build-time PAGE_CONTAINER drift check | Done: `tools/build-xf-addon.sh` (see below). |
| 14 | Re-run `#hash` scroll after the first layout change | Done. |
| 15 | Ad-slot contract | Done (modification + frame wrappers, `adSlots`, README note). |
| 16 | `ussAccViewTransitions` | Done. |
| 17 | Realtime bfcache, idle, `sub` check, `user_id`, title count, one thread subscription, KeepAlive, token rate limit | Done (rate limit is an nginx snippet in the README, no PHP flood check). |

Rejected (reasons in the synthesis): member speculation/prerender, view beacons, chunked post streams,
client-side templates, identity-map stores, stale-while-revalidate for members, MessageBus long-poll,
Navigation API rewrite for 1.0.

### B3.13 drift check (as implemented)
* Upstream region: in XF master `src/addons/XF/_data/templates.xml`, inside
  `<template type="public" title="PAGE_CONTAINER"`, from the first line containing
  `<xf:ad position="container_breadcrumb_top_above" />` through the next line containing
  `<xf:ad position="container_breadcrumb_bottom_below" />`.
* Normalisation: delete CR, trim each line, drop empty lines, join with LF plus a final LF, sha256.
  2.3.14: 84 lines, `40d26d2e09c9f7971cabce96ae908988c35499f0f18e5a0127ab4ca39524fb98`, pinned in
  the first line of the `uss_acc_spa_frame` comment as
  `uss-acc-page-container-region-sha256: <hash> (XenForo 2.3.14)`.
* The build always checks that the frame's own region (between the `data-uss-ad` top_above and
  bottom_below lines, ad wrappers unwrapped, `PAGE_CONTAINER::breadcrumbs` → `breadcrumbs`) hashes to
  the pin, and, with `XF_TEMPLATES_XML=<path>`, that the upstream region does too (on drift it prints
  a diff and fails).  Without `XF_TEMPLATES_XML` the upstream check is skipped with a warning.

## Verification

Done on the workstation: `xmllint --noout` on every `_data/*.xml`; JSON rule files through
`python3 -m json.tool`; JS parsed with JavaScriptCore (`new Function`); XML cross-check (both phrases
per option, listener callbacks and signatures vs the `fire()` calls, class-extension files and XFCP
declarations, modification find strings vs 2.3.14 templates, no duplicate ids); drift check.

Open (needs a test host):
* `php -l` on every PHP file on 8.5 and 8.6; install on a seeded XF 2.3.14 with SV RedisCache; all
  8 template modifications applied.
* Thread HTML with the add-on off vs on (render cache hit) byte for byte after normalising
  CSRF/timestamps/unfurl tokens.
* Bench tiers (`bench-thread-tiers.sh`): `home`, `thread`, `spa-home`, `spa-thread`, `guest-spa`,
  A/B add-on disabled vs enabled on Intel and AMD; the no-regression gate applies; per-option A/B.
* Untested paths: error framing, forceFull `template`, Clear-Site-Data headers and
  Chrome's handling of the inline rules, ad-slot `contentcheck` wrappers compiling around `xf:ad`,
  `curl_share_init_persistent` with `CURLOPT_SHARE` in `curl_setopt_array`, bfcache eligibility with
  Web Locks / WebSocket, touch warms, view transitions, GA4 counts.
* Checked in the source: `RenderCache::prefetchBatch` builds keys with options `[]`, and every core
  2.3.14 post template calls `bb_code($post.message, 'post', $post)` without options, so batched keys
  match.  A style or add-on that passes options gets per-post `getItem()` lookups instead (still
  correct, one round trip per post).
