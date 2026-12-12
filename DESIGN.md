# USS Accelerator — XenForo 2.3 add-on design (v1.2.7)

Add-on ID `USS/Accelerator`, namespace `USS\Accelerator`, version `1.2.7` (`version_id` 1020770),
requires XenForo 2.3.0 (`2030070`) and PHP 8.5+.  Built for the `setup.sh` stack: compiled nginx with
the guest `fastcgi_cache` (server-configs-nginx `h5bp/php_xf.conf`), source PHP-FPM 8.5 (static pool,
OPcache JIT, `validate_timestamps=1`), MariaDB, Valkey on `/run/valkey/valkey.sock` used by
SV RedisCache for the XF cache **and sessions** (maxmemory-policy `allkeys-lru`), no APCu.

Guests on cacheable URLs never reach PHP.  This add-on targets everything else: logged-in members,
guest cache bypasses, cache misses, and the page container work behind them.

This document describes what **is implemented** in 1.2.7 (sections A, B, C, C2, C3 native shoutbox,
C4 shared chat style, request lifecycle) and keeps the design history (B2, B3) with a status on every
item.  1.0.x and 1.1.0 were installed,
linted with `php -l` and tested end to end on a XenForo 2.3.14 test forum; see "Verification" at
the end.

## Layout

```
xenforo-uss-accelerator/   (repository root)
  DESIGN.md  README.md  research/*.md  centrifugo/config.json.example     (not shipped)
  upload/src/addons/USS/Accelerator/
    addon.json  build.json  Setup.php
    _data/  (options, option_groups, phrases, code_event_listeners, class_extensions,
             template_modifications, templates, routes .xml; 1.2.0 adds permissions,
             permission_interface_groups, navigation, content_type_fields, cron,
             widget_definitions .xml for C3)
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
    Realtime/RateLimit.php     per-minute request cap shared by live and shoutbox routes (C2, C3)
    Pub/Controller/RealtimeController.php                                (C)
    Pub/Controller/LiveController.php  MessengerController.php           (C2)
    Pub/Controller/ShoutController.php       shouts/ routes: page, sync, post, edit, delete,
                                             react, reactions, report, ban, bans, lift-ban (C3)
    Entity/Shout.php  Entity/ShoutBan.php    xf_uss_acc_shout, xf_uss_acc_shout_ban (C3)
    Finder/ShoutFinder.php                   window query helpers (C3)
    Repository/ShoutRepository.php          gates, window, rows, rev, purge (C3)
    Repository/ShoutBanRepository.php       ban registry ussAccShoutBans (C3)
    Service/Shout/PreparerService.php        BB code subset at save (C3)
    Service/Shout/CreatorService.php  EditorService.php  DeleterService.php
    Service/Shout/NotifierService.php        mention alerts (C3)
    Service/Shout/BanService.php             ban / lift + moderator log (C3)
    Widget/Shoutbox.php                      widget definition uss_acc_shoutbox (C3)
    Alert/ShoutHandler.php  Reaction/ShoutHandler.php  Report/ShoutHandler.php
    ModeratorLog/ShoutHandler.php  Spam/Cleaner/Shout.php   content type uss_acc_shout (C3)
    Cron/Shoutbox.php                        purge + expired bans (C3)
    Listener/Shoutbox.php                    bb_code_rules (hint uss_acc_shout), user rename /
                                             merge / delete clean-up (C3)
  upload/js/uss/accelerator/spa.js  realtime.js  messenger.js  shoutbox.js   (+ .min.js each)
tools/build-xf-addon.sh        -> dist/USS-Accelerator-<ver>.zip (XenForo xf-addon:build-release)
                                  (with the PAGE_CONTAINER drift check, B3.13)
```

Every option, phrase, template and listener uses these prefixes:
options `ussAcc*`, option group `ussAccelerator`, phrases `uss_acc_*` (and XF's `option.ussAcc*`,
`option_explain.ussAcc*`, `option_group.ussAccelerator`, `option_group_description.ussAccelerator`),
templates and template modifications `uss_acc_*`, route prefixes `uss-acc`, `messenger` and `shouts`
(C3), JS namespace `XF.UssAcc`,
CSS class prefix `ussAcc-`, data attributes `data-uss-*`, DOM events `uss-acc:*`.  Option display
order bands: performance 100–199, SPA 200–299, realtime 300–349, live 350–399, Messenger 400–419, shoutbox
420–499.  Phrases carry the `version_id` of the release that added or changed them (1.2.0: 1020070).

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
   `parent::`.  *Exception (1.1.2):* five methods (four features) return without calling `parent::`
   when their feature applies: A3 `SessionActivityRepository::updateSessionActivity()` (inside the
   interval), A4 `Session::save()` (elided write), A5 `EmojiFormatter::formatEmojiToImage()` (pure
   ASCII) and `getRuleset()` (cached copy), A6 `Templater::fnBbCode()` (render-cache hit).  For this
   reason every class extension has `execute_order` 1.  XF applies extensions in ascending
   `execute_order`, and each one extends the previous, so the lowest order is innermost: it extends
   the core class directly, and its method runs last, just before core.  Add-ons at the usual 10
   therefore wrap USS and always run.  Only core and add-ons at order 0 or a tied 1 are skipped.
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
| `ussAccDeferThreadWrites` | onoff / 1 (120) | member GET: defer `logThreadView` to after the flush (the read mark stays synchronous) |
| `ussAccActivityInterval` | spinbox 0–900 s / 60 (130) | members: write `xf_session_activity` at most once per N s (0 = core behaviour), N capped at `onlineStatusTimeout`×60/10 |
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
`XF\Repository\ThreadRepository` extension: `logThreadView()` pushes a closure that calls
`parent::` when `ussAccEnabled`, `ussAccDeferThreadWrites`, `Defer::willFlush()` and the request is a GET
(memoised per request).  `markThreadReadByVisitor()` stays synchronous, as in core: deferred, the next
request of a fast reader (an SPA click tens of milliseconds later) could still render the thread as unread.
POST / API / job paths stay synchronous.  SV RedisViewCounter, if installed, extends
`logThreadView` too.  Up to 1.1.1 both used `execute_order` 10 and XF breaks ties by class name, so
SV was inner and its counter ran inside the deferred closure.  Since 1.1.2 USS is innermost
(`execute_order` 1): SV wraps it and runs synchronously before the response, and only the chain below
USS (core's `xf_thread_view` insert) is deferred.  If SV's `logThreadView` does not call `parent::`,
A2 has no effect on the view count.

### A3. Session activity throttle (implemented)
`XF\Repository\SessionActivityRepository::updateSessionActivity()` extension, members only (guests,
including `PageCache::setSessionActivity`, take the core path).  The session keeps
`ussAccAct = [user_id, time]` of the last real write; within the effective interval the call
returns without writing; otherwise the write is pushed to `Defer` (key `ussAccActivity`) and the
marker set at once.  The effective interval is `min(ussAccActivityInterval,
intdiv(onlineStatusTimeout × 60, 10))` (no cap when the timeout is 0 or missing), so a member gets
at least ten writes per online-status window and online status is kept; only `view_date`,
`last_activity` and the online-list location lag, by at most that interval.  The marker changes
only once per interval, so it does not defeat A4.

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
`$type === 'html'`; `$context === 'post'`; `$content instanceof \XF\Entity\Post` and it exists; the request
recorded posts for a batch (`RenderCache::postsActive()`, 1.2.7: thread pages, `uss-acc/live` post fetches;
a new-posts widget, search or the approval queue take the core path); the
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
  records the posts, as does `LiveController` (single and batched post fetches, 1.2.7); the first
  lookup builds every key (options `[]`) and fetches them with one `getItems()` (MGET).  Misses are
  written back with `getItem()`+`set()`+`expiresAfter()`+`save()` in one `Defer` closure (key
  `ussAccRenderCacheWrite`): one `SETEX` per entry, no read (checked with Valkey MONITOR, 1.2.7).
* Epoch: data-registry key `ussAccRenderEpoch` (its own row since 1.1.2, preloaded through the
  `app_registry_preload` listener `Listener\Perf::appRegistryPreload`; no stored epoch means the
  request is not cached).  1.0.0-1.1.1 kept it in the shared simpleCache blob, where a concurrent
  whole-blob write (such as the frame-region map) could roll it back.  Bumped once per request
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
   forceFull reasons: `container` (page set its own `template`), `style` (outside
   `ussAccSpaStyleIds`), `template` (`<xf:page option="ussAccForceFull" value="1" />`, compiled to
   `Templater::setPageParam`), `type:<type>`. A style whose effective PAGE_CONTAINER changes the
   frame region while `uss_acc_spa_frame` is not customised gets theme mode instead (C2 item 5):
   `Frame::styleChangesFrameRegion` compares the master region with the style's own copy or the
   master, after replaying every other add-on's applied template modification on it (1.1.2), cached
   per style and style last-modified time in the data-registry key `ussAccFrameRegion`.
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
  POST (`ajax:before-success`; not the realtime token refresh, the live alert fetch or the read-only
  shoutbox sync, 1.2.7) and on a bfcache restore (`pageshow` persisted, which also re-checks a
  member's identity with one frame fetch and reloads on a mismatch).
* Back / forward on a page with unsaved editor text saves each `XF.Draft` form first; a draft XF
  prefilled and left unchanged does not make the page dirty.
* Newest navigation wins (AbortController + token); `XF.ActionIndicator` after 300 ms, one show/hide
  pair per navigation; `aria-busy` on `<html>`.
* Swap: `uss-acc:cleanup` → region between the markers replaced (`XF.setupHtmlInsert`), title, head
  sync (canonical, alternate, prev/next, description, robots, referrer, `og:*`, `twitter:*` from
  `headHtml`), `<html>`/`<body>` template attributes, nav and sub-nav, quick-search constraints
  (`searchHtml`), CSS inserted before `extra.less`, late `DOMContentLoaded`/`load` listener patch,
  inline-mod bar cleanup → editor box hold (1.2.7: Froala fills an activated editor's box a frame after
  the swap paints, so each new box is held at the height the same editor had at its last `editor:init`,
  else at the textarea's, until its own `editor:init`) → `uss-acc:loaded` → `XF.layoutChange()`, scroll (top, `#hash` re-run on the
  next layout change or at 400 ms unless the visitor scrolled, or the restored anchor) →
  `uss-acc:navigated`.
* Focus (1.2.7): after a swap to a post anchor, a post jump or a same-page hash pop, focus moves to the
  post (`tabindex=-1` when not focusable, no scroll); a scroll-position hold stops when the reader
  scrolls more than 40 px away from the held position 150 ms after the last layout.
* Redirects: same-origin http(s) only as SPA hops (max 3); other http(s) → full load; `javascript:`,
  `data:`, malformed → dropped.  Same URL within 500 ms ignored; same-URL navigation uses replace and
  bypasses the cache.
* Errors: 4xx frames render in place; 502/504 one retry after 300–800 ms jitter, then full load;
  network error while offline → `XF.flashMessage(uss_acc_offline)`, page kept.  Full load on:
  non-JSON, missing `uss`, `forceFull`, style/language/user/`av` mismatch, `reloadAfter` (link navigations only:
  back/forward stay SPA so the saved position is restored), exception.
* Scroll anchor (B3.11): throttled `replaceState` of `{scrollY, anchor:{id,dy}}` (on lists without
  messages `anchor:{row,dy}`, the first `js-*ListItem-N` / `node--idN` row, so an ad slot or widget
  above the list with another height on return cannot shift it; followed only within one viewport
  of `scrollY`, as a refetched list may have reordered); back/forward restores to the
  message or row; leaving a list stores the `js-*ListItem-N` row (`lastRow`), returning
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
| `ussAccRealtimeApiUrl` | textbox / `http://127.0.0.1:8001/api` (320) | server API base on Centrifugo's internal port (WebSocket stays on 8000); validated: http only on loopback, else https |
| `ussAccRealtimeApiKey` | textbox / '' (330) | API key (prefer config.php) |
| `ussAccRealtimeSecret` | textbox / '' (340) | HMAC secret for HS256 tokens (prefer config.php); validated (`Config::verifySecretOption`): empty or at least 32 characters |
| `ussAccRealtimeTokenTtl` | spinbox 300–86400, advanced / 3600 (344) | connection token lifetime; subscription tokens live `min(option, Config::SUB_TOKEN_TTL_MAX = 900)` |
| `ussAccRealtimeChannelPrefix` | textbox, advanced / `xf` (346) | Centrifugo namespace; must match `/^[-a-zA-Z0-9_]{2,64}$/` (Centrifugo v6 namespace rule), else `xf` |
| `ussAccRealtimeThreads` | onoff / 1 (348) | "new replies" notice on thread pages (without live threads, or on earlier pages) |

`$config['ussAccelerator']['realtime'] = ['apiUrl', 'apiKey', 'secret', 'wsUrl', 'audience']` in
`src/config.php` overrides the options (non-empty values).

Secret length (1.1.2): `Config::build()` treats a secret shorter than `Config::MIN_SECRET_LENGTH`
(32, after trim) as `''`, from either source (a short config.php value does not fall back to the
option), so `enabled` is false and no token is signed with a guessable key.  It sets `secretError`
and, when `ussAccEnabled` and `ussAccRealtime` are on, writes it with `\XF::logError()` (prefix
`USS Accelerator: `) at most once an hour: key `uss_acc_rt_secret_errlog` in the global cache, or the
simple-cache value `USS/Accelerator.secretErrLog` without one.  The option itself refuses 1–31
characters on save (`verifySecretOption`, phrase `uss_acc_rt_secret_too_short`).

* **Members only.**  Guests get no token, no socket, no realtime JS → guest HTML stays cacheable.
* **Channels.**  Personal: `<prefix>:user_<user_id>`, subscribed **server-side** through the
  connection token's `channels` claim (no client can subscribe to it; the namespace needs no
  `allow_user_limited_channels`).  Thread: `<prefix>:thread_<thread_id>`, client subscription with a
  subscription token (no `allow_subscribe_*` on the namespace).
* **Tokens** (`Tokens`, HS256 via `hash_hmac`): connection `{sub: "<user_id>", iat, exp, channels:
  [personal]}` (+ `aud` when configured); subscription `{sub, channel, iat, exp}` (+ `aud`), only when
  the visitor can view the thread.  Connection token rendered into `XF.config.ussAccRt`; thread token
  into the `thread_view` marker (latest page of a date-ordered thread only; with live threads (C2) on
  every page, `data-uss-rt-latest` tells the client whether new replies are inserted or announced).  Refresh:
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
  "messages have been posted" indicator when live threads (C2) are off or the page is not the last
  one, never an automatic fetch there; own posts and posts already on the
  page ignored (by id; on a live last page an older-dated post above the first one shown is fetched
  and placed by id, since `post_date` is the request start, not the commit order); `(N) ` title prefix while unfocused.  One thread
  subscription per page, dropped on `uss-acc:cleanup`, re-scanned on `uss-acc:navigated`.  Identity:
  `XF.config.userId` = `cfg.uid` = JWT `sub` at start, and every refreshed token's `sub` must match,
  else stop and show `active_user_changed_reload_page`.  Idle: all tabs hidden 30 min → socket closed,
  refreshes stop, lock kept; a visible tab wakes it with a token fetch.  bfcache: `pagehide`
  persisted closes the socket and gives up the lock; `pageshow` rejoins; away > 60 s → token fetch and
  `XF.KeepAlive.refresh()` (shared 5 s stamp `XF.UssAcc.keepAliveRefreshAt`).
  Transport (1.1.3): a socket must open within ~20 s and then see a frame within ping + 10 s, else the
  watchdog drops it at once (no wait for the close handshake) and reconnects with backoff; `online`
  drops a socket still connecting.  `navigator.onLine === false` delays one 30 s round, then the client
  tries anyway.  A tab turning visible (leader directly, a follower through `ussAccRtWant` with
  `wake: true`) cuts a pending reconnect short when more than 15 s are left, at most once per 30 s,
  keeping the failure count.  After a connection that was up drops, the next connect re-reads the
  badge counts with one token request 1-21 s later (skipped when the connect already fetched one).  A
  `sub_refresh` refused with a non-temporary error stops driving the refresh timer for that channel;
  Centrifugo unsubscribes it at expiry and the per-channel backoff resubscribes it.
* **Shoutbox channel kind (1.2.0, C3).**  realtime.js knows three subscription kinds, parsed from the
  channel name by `parseChannel` (`/:(thread|dm|shout)_(\d+)$/`): `thread_<id>`, `dm_<id>` and
  `shout_<id>` (only `shout_1` exists).  The token refresh batch carries a third set: the client sends
  `shout_ids[]` (at most `MAX_TOKEN_SHOUTS` = 1, never mixed into `thread_ids`), and
  `POST uss-acc/realtime-token/` always answers `shouts: {}` or `shouts: {'1': {channel, token, exp,
  typing: {channel, token} | null}}` (`Tokens::shout()`, C3), next to `threads` and `dms`.
* **`revoked` API event (1.2.0).**  When the client drops a channel because its token was refused or
  revoked (`revokeChannel()`, or a follower tab told so over `XF.CrossTab`), it emits
  `{t:'revoked'}` to API listeners with `meta.channel` = the revoked main or typing channel.  It goes
  through `emit`, not `deliver`, so `Live.onEvent` never sees it.  The shoutbox uses it to sync once
  and fall back to polling.  `state` events are emitted with `meta.channel === null`: API consumers
  must not filter them on their channel.

## C2. Live threads, live direct messages, live notifications (1.1.0)

Feature parity target: the [MMO] Live Threads / Live Conversations add-ons (Centrifugo-based):
- new posts and messages appear without a reload;
- edits, reactions and deletes update in place;
- "X is typing…" indicators;
- live alerts.

Our constraints:
- server CPU stays flat;
- no content leaves PHP without the viewer's own permission check;
- members only (guests stay on the nginx cache).

**Event model.** Events are signals, not content. PHP publishes small events after commit through
`Realtime\Publisher` (one batched call after the flush). `post` and `dm` carry the author's `user_id`
so clients can skip their own. Edit and state signals carry neither the editor nor the new state: every
subscriber gets the same frame, and core shows who edited only with the edit-history permission and
which moderation action hid a post only with viewDeleted / viewModerated (1.1.3).

| Event (channel) | Payload | Published from |
|---|---|---|
| `post` (thread) | thread_id, post_id, post_date, user_id | Post postInsertedVisible / postMadeVisible (exists); Post\MoverService for each moved visible post, on the target thread, in a move of up to 20 posts (1.1.3) |
| `post_edit` (thread) | thread_id, post_id, last_edit_date (no editor id; the tab that saved the edit knows it from its own form submit) | Post _postSave when message / attachments changed and visible |
| `post_state` (thread) | thread_id, post_id (no state: each viewer's outcome comes from uss-acc/live/post) | Post _postSave on message_state entering / leaving visible, _postDelete of a visible or soft-deleted post; Post\MoverService for each moved post, on the old thread, in a move of up to 20 posts (1.1.3) |
| `thread_state` (thread) | thread_id (no state) | Thread _postSave on discussion_state leaving visible, _postDelete; Thread\MergerService for each source thread (moderated source threads too, 1.2.7); Post\MoverService for each old thread in a move of more than 20 posts (1.1.3) |
| `react` (thread / dm) | content type, id, reaction_score | ReactionContent save/delete for post and conversation_message |
| `dm` (dm_<conversation_id>) | conversation_id, message_id, message_date, user_id | ConversationMessage insert |
| `dm_edit` (dm) | conversation_id, message_id | ConversationMessage edit |
| `dm_read` (dm) | conversation_id, user_id, last_read_date | ConversationUser read-state change (optional "seen") |
| `counts` (personal) | existing, plus `alert_id` of the newest unviewed alert and `at` (server read time in ms; the client drops a publication older than one it applied, 1.1.3) | UserAlertRepository (exists) |
| `forum` (forum_<node_id>, 1.2.5) | node_id, user_id (the author; no thread or post id) | Post postInsertedVisible / postMadeVisible in a visible thread, the first post of a new thread included; Thread _postSave on discussion_state entering visible. Only with `ussAccLiveForums`; coalesced per forum per request |
| `thread_move` (thread, 1.2.7) | thread_id | Thread _postSave when node_id changed on a visible thread |

Channels:
- **Thread:** `<prefix>:thread_<id>` (exists), subscription token issued only when the visitor can view the thread.
- **Forum (1.2.5):** `<prefix>:forum_<node_id>`, subscription token (no typing twin) issued only when the visitor
  can view the forum and has its `viewOthers` and `viewContent` node permissions. Presence is off on it
  (`override.presence.value = false`, 1.2.7): nothing reads it, and it would list who has the forum open.
- **Direct messages:** `<prefix>:dm_<conversation_id>`, subscription token issued on the conversation view only to a current recipient.
- **Personal:** `<prefix>:user_<id>` (exists, server-side subscription).

**Live forum activity (1.2.5, `ussAccLiveForums`, off by default).** Page 1 of a forum's thread list
(`forum_view`, template modification `uss_acc_rt_forum_marker` after the `forum_view_above_thread_list`
ad position) carries a hidden `.ussAcc-rtForum` marker with the forum channel token
(`uss_acc_rt_forum_token($forum)` -> `Tokens::forum`). realtime.js subscribes to it through the same
markers / desired channels / token renewal as a thread channel (`forum_ids[]`, at most 5, on
`uss-acc/realtime-token`), counts `forum` signals whose `user_id` is not the member's own, and shows
"N new posts in this forum since you loaded this page" ("20+" past 20) in a highlighted block row at the
top of the thread list, grown from zero height (grid rows 0fr -> 1fr, no transition with
prefers-reduced-motion). Show reloads the page (`XF.UssAcc.Spa.go(url, {bypassCache: true})`, else
`location.reload()`). Nothing is fetched before that click: the only cost per post is one more
publication in the batch the post already sends. The token needs `viewOthers` and `viewContent` because
the signal says that someone posted in a thread of this forum, which a member limited to their own
threads or to the thread list could not learn from the forum itself; `user_id` reveals no more than the
list shows after the reload. Signals missed while the channel was not held are not caught up (the bar is
a hint).

**Rendering stays per viewer.** On a `post`, `post_edit` or `react` event the client fetches HTML from
XenForo with its own session:
- **New posts:** by id through `uss-acc/live/post` (`post_ids`); core `threads/{id}/new-posts` only as
  the catch-up fallback.
- **One post** (edit, reaction, state change): a new route `uss-acc/live/post` (POST, CSRF, `post_id`)
  returns `message_macros` output for that post after `canView()`. The render cache makes repeat renders
  cheap, and a CSRF-checked POST keeps it out of every cache.
- **Direct messages:** the core conversation endpoint for new messages, if one exists (verify), otherwise
  `uss-acc/live/dm-message`, checked with the same recipient test as the core conversation view.

Thundering-herd control:
- **Who fetches:** only tabs whose thread page is the last page, or a conversation view at the bottom,
  fetch new posts.
- **When:** events are coalesced for 50 ms (one write publishes its events in one batch). Jitter only
  spreads a crowd: none for up to 25 viewers in Centrifugo presence, then 20 ms per further viewer, at
  most 1500 ms (300 ms when presence is off and the audience is unknown). Measured on the test forum:
  a reply, reaction or edit shows on another member's page about 0.14 s after the server responds
  (1.2–2.5 s with the earlier 1 s window plus 0–1.5 s jitter).
- **Batching:** edits, reactions and state changes queued in one window are re-rendered in one request
  (`post_ids`, up to 20 posts of one thread), so a burst costs one fetch per viewer.
- **Ordering (1.1.3):** a flush re-armed during a request runs alongside it, so re-renders are
  serialised: one post re-render run per page at a time (as the new-posts run), one request per
  conversation message at a time (`full` covering `react`), and the Messenger keeps its ids timer set
  until the answer is placed.  Changes arriving meanwhile wait and are fetched after, never dropped,
  so an older answer cannot land after a newer one.  A change signalled for a post or message a live
  insert has asked for but not placed yet is replayed once it is on the page (the insert's render may
  predate it).  An update for a message the member has open in an editor (quick edit), or has a menu
  open in (its "..." or Share menu, moderator tools), is held, checked once a second on a local timer
  that queues and counts nothing, and fetched once the editor or menu closes (saved or cancelled); a
  reactions bar is still swapped under an open editor (with the viewer's own
  React button in the action bar, its state copied onto the existing element), and a `gone` answer
  never removes an open editor.  The tab that saved an edit forgets its own-edit mark when the save
  is rejected, and keeps it only 3 s after an accepted reply, so a later own edit from another tab
  or device still shows.  Live inserts and quick replies are de-duplicated by id both ways: a live
  insert skips ids already on the page, and a thread or conversation quick reply's answer drops the
  messages a live fetch placed while it was in flight before XF inserts it.  Late posts and
  conversation messages go before the first newer one of their kind.
- **Layout stability (1.1.3):** every live change to the messages (insert, re-render, removal, the
  "Seen" mark) keeps one element still: the form the member types in when it is in view (the quick
  reply, or a quick-edit form inside a message), else for a reader at the end the content after the
  messages (chat mode: the conversation grows upward), else the first message in view.  Browser
  scroll anchoring is off during the change and restored in the next frame; nested or same-frame
  changes share one hold, so it is always restored.  For 5 s after an insert or re-render, late growth
  of the new nodes (images, embeds) is compensated while the pin is in view, by their own height
  change and never more than the pin moved (a scroll by the member is not undone).  A full re-render
  keeps the quotes and spoilers the viewer expanded and ignored content they revealed (when the blocks
  still line up).  Replaced and removed nodes are released through the SPA's shared helper (handler
  entries, tooltips, also a tooltip still on screen); without the SPA nothing is released.
- **Pacing:** past half the per-minute budget a tab spaces its fetches evenly (60 s / budget) instead
  of running into the cap and waiting for the minute window.
- **Earlier pages:** a page that is no longer the thread's last one keeps its posts and shows XF's own
  "messages have been posted" notice, linked to the new posts.
- **URL:** once live posts or messages extend a page, the address follows the message being read
  (XF's permalink from the message's attribution link, `history.replaceState` with the SPA's state), so
  a reload or a shared link opens the right page.
- **Hidden tabs:** they fetch once, on becoming visible.
- **Catch-up (1.1.3):** a page holds no subscription, and so loses publications, between the server
  render and its first subscribe (full load, SPA hop, a back/forward frame from the SPA cache up to
  10 min old), while the connection is down, and while its channel alone is down on a live socket
  (unsubscribe push >= 2500, a subscribe refused with 109 or a temporary error; the transport delivers
  `{t:'resync'}` to the page and API listeners such as the Messenger once it is held again).  The
  latest page (live threads on, or a conversation) then asks, once the channel is held, for ids by
  keyset `(date, id)`: `uss-acc/live/post` with `thread_id + after_date + after_id` (up to 50
  `[post_id, post_date]` in the states the viewer may see, plus a `next` cursor when full) or
  `uss-acc/live/dm-message` with `conversation_id + after_date + after_id` (up to 20 ids, plus `next`).
  It asks from 60 s before the newest date shown when the gap began (`post_date` / `message_date` are
  the request start, events go out in commit order, so a reply can commit after a newer-dated one),
  skips ids already shown or below the page's first post, and renders the rest through the id paths
  (placed by id).  A thread gap of more than 60 missing posts shows XF's notice instead.  The
  first-subscribe catch-up is deferred when the channel is held within 5 s of the render (full load:
  `performance.timeOrigin`; SPA hop: the swap time; a page from the SPA cache always asks): the page
  then asks only when its first live event arrives, and that event's own fetch is replaced by the
  after-mode request.  Limitation: a reply committed in those first seconds with no later event on
  the channel stays hidden until the next event, reconnect or reload.  Cost: one counted ids-only
  request per reconnect, per page restored from the SPA cache, per late subscribe, and per page view
  whose first live event follows a quick subscribe; a failed thread reply falls back to core
  `threads/<id>/new-posts`.  Edits, reactions and deletes made in the gap
  are not recovered, only new posts and messages.
- **Server cap:** at most N (`ussAccLiveFetchPerMinute`) calls to `uss-acc/live/post`,
  `uss-acc/live/dm-message` and `uss-acc/live/alert` per member per minute, all tabs together, in a fixed
  one-minute window in the XF cache (HTTP 429 + `retry_after`). Core `threads/<id>/new-posts`, the
  `direct-messages/` list refresh are not counted; the browser paces them only. Messenger requests have
  their own counter (`ussAccMessengerPerMinute`, 1.2.6; see C2 Messenger).
- **Read mark (1.2.7):** a live post fetch with `mark_read` for a viewer whose thread read date is under
  60 s old (`READ_FORUM_GAP`) only moves that row (`UPDATE xf_thread_read ... WHERE thread_read_date < ?`,
  falling back to core when no row changed); otherwise core's `markThreadReadByVisitor()` runs, with its
  forum-wide unread check. So a busy thread costs core's forum check at most once a minute per viewer.

**Typing indicators cost no PHP.** The connection token gets an `info` claim
`{"u": user_id, "n": username, "a": small avatar URL or null}` (signed by PHP; plus `d` = XF's
dynamic default avatar `[background, colour, letter]` when there is no avatar, and `h: 1` when the
member hides their online status, which keeps them out of presence lists).  Centrifugo attaches it to
client publications (`Publication.info.conn_info`) and presence entries (`ClientInfo.conn_info`).
- **Sending:** while a member types in a thread's or conversation's quick reply, the client publishes
  `{t:'typing'}` at most once every 4 s to the channel's typing twin in the `<prefix>_typing` namespace
  (`xf_typing:thread_<id>`, `xf_typing:dm_<id>`), the only namespace with `allow_publish_for_subscriber`.
  `Tokens::thread()` / `dm()` sign a second subscription token for the twin (same claims and lifetime;
  no presence override) and return it as `typing: {channel, token}`; markers carry it as
  `data-uss-rt-typing-token`, the Messenger as `data-rt-typing-token`, and `cfg.live.tns` names the
  namespace (empty when typing is off).  The twin token is issued only when `Thread::canReply()` /
  `ConversationMaster::canReply()` is true (1.1.3): it is a publish grant, and Centrifugo OSS cannot
  grant subscribe without publish on one namespace, so members who cannot reply (locked thread, reply
  ban, no reply permission, closed conversation) see no typing indicators either.  The main namespace
  refuses client publishes (Centrifugo error 103), so a subscriber cannot publish anything there at all.  When a channel is revoked its twin is
  revoked with it; the dm unsubscribe on recipient removal covers both.
- **Display:** receivers read the publisher's name from Centrifugo's trusted `pub.info`, never from the
  data, and show "Name is typing…". It expires 6 s after the last event and ignores the user's own events.
- **Rate limit:** the client throttle only.  Centrifugo OSS has no per-client publish rate limit
  (operation rate limits are a Centrifugo PRO feature); `websocket.message_size_limit` (16384 in the
  example config, Centrifugo's default is 64 KB) caps one frame.  `sendCommands` splits a batch into
  frames of at most `MAX_FRAME_CHARS` (8000): a reconnect's reconcile (up to ~140 subscribes of ~360
  bytes) used to be one ~50 KB frame.
- **Data checks:** the namespace sets `publication_data_format: "json_object"`, so Centrifugo rejects
  any publication that is not a JSON object (error 107), from browsers and the server API alike.
  Clients honour only `{t:'typing'}`, only on typing channels, from publications that carry client info
  (browser publishes), and every other event type only from publications without it (the server API) on
  the main channels, so a subscriber cannot forge posts, counts or state changes.
- **Removal:** when a member stops being a recipient (their `xf_conversation_user` row is deleted:
  leaving, or the conversation deleted) the same batch sends a server API `unsubscribe {user, channel}`
  for `<prefix>:dm_<id>`; the client treats it as final (code 2000) and its next token request gets no
  token for the channel.  Limitation: a modified client could resubscribe with its old subscription
  token until that token expires (at most 900 s, `Config::SUB_TOKEN_TTL_MAX`).  It would see signals
  only (ids, dates, typing names): message HTML is always re-checked by PHP.
- **Revocation (1.1.2):** `XF\Entity\User` and `XF\Entity\UserBan` extensions call
  `Publisher::queueDisconnect()`, sent as a server API `disconnect {user, disconnect: {code, reason}}`
  with the revocations at the head of the batch after commit (exempt from MAX_EVENTS, sent while the
  breaker is open).  Code 4500 (Centrifugo custom range 4500-4999, no reconnect): ban insert,
  `is_banned` set, `user_state` to `disabled` / `rejected`, user deleted; the leader tab stops and
  broadcasts `ussAccRtStop` so no follower takes the lock and reconnects with its page's connection
  token.  Code 4000 (4000-4499, reconnect): `user_group_id`, `secondary_group_ids` or
  `permission_combination_id` changed through an entity save, or `user_state` left `valid` for another
  logged-in state; the client marks every channel `recheck`, fetches a fresh connection token and
  fresh subscription tokens (up to 4 batched requests) before connecting, and drops any channel the
  endpoint refuses (revokeChannel).  Permission edits that never save the user are bounded by the
  900 s subscription token lifetime.  Logout (1.1.3, `XF\Session\Session::logoutUser()`) also queues
  code 4000: the member's other logged-in devices reconnect with fresh tokens, and a tab of the
  logged-out browser that still holds the socket gets 403 from the token endpoint and stops.  Only a
  front-end logout does this: the Admin CP session uses the same class, and leaving it disconnects
  nothing.  XF's
  "log out other devices" removes sessions without `logoutUser()`, so those sockets last until their
  connection token is next refreshed.

**Live notifications:**
- **Counts:** on a `counts` event with a new `alert_id`, the leader tab updates the badges (exists).
- **Toast:** the leader tab fetches the newest unviewed alerts through `POST uss-acc/live/alert` (core
  `account_alerts_popup` template; unlike XF's `account/alerts-popup` it marks nothing viewed or read, so
  the alerts badge keeps its count), at most once every 5 s, and shows an XF flash-style toast for every
  alert claimed since the previous fetch (the newest 3 at most, oldest first; `ussAccLiveToast`, default on).
- **Optional extras:**
  - a sound (`ussAccLiveSound`, default off);
  - a desktop Notification when the tab is hidden and the user has granted permission
    (`ussAccLiveDesktop`, default off; asked only after a user gesture).

**Additions from the Genesis Studio survey** (gnz.is: Real-Time Threads, XenForo Messenger, Real-Time Alerts):
- **Thread "Activity" block.** A small block at the top of the thread's quick-reply area (and in the
  sidebar position if the style has one) that lists:
  - who is typing, from the typing events above;
  - who is viewing now, from Centrifugo presence on the thread channel (`presence` enabled in the `xf`
    namespace and `allow_presence_for_subscriber`). Names come from the trusted connection `info`; the
    block shows up to 10 avatars or names plus "+N".

  No PHP per update. Option `ussAccLivePresence` (default on).
- **Smart post management.** On a `post_state` event the post fades out (no longer visible to this
  viewer) or is re-fetched (made visible, or the viewer can see soft-deleted posts).
  The single-post route decides by the viewer's permissions: it returns HTML or `{gone:true}`.
  A post approved or undeleted keeps its old `post_date`, so viewers who never had it rendered get it
  from the `post` event instead: a live page fetches it by id when its id falls between the posts the
  page shows (on the last page: above the first one), without moving `last_date`, and it is placed by
  id. Moved posts get `post_state` on the old thread (the batch is pinned to that thread, so they fade
  out) and `post` on the target thread (placed the same way); a move of more than 20 posts sends one
  `thread_state` per old thread instead and nothing to the target thread. On `thread_state` (thread hidden,
  deleted or merged away) a live page re-fetches every post it shows through the same pinned batch.
  On `thread_state` and `thread_move` (1.2.7) realtime.js also re-checks the thread channel's token after a
  random 0-4 s (spread over the viewers): the token route refuses it to a viewer who lost the thread, and the
  client unsubscribes, instead of keeping signals until the token expired (up to 15 minutes).
  The target thread of a merge or of a large move gets no signal: its viewers see those posts on their
  next load.
- **Messenger-like DMs on the core conversation system.** No new tables and no data import.
  - **Live list:** the conversation list (`direct-messages/`) updates live. On a `dm` event for a
    conversation in the list, that row is re-fetched with the viewer's session, moved to the top and
    marked unread. A new conversation the user was added to, or a new last message in one of theirs
    (personal-channel event `dm_new`, published when the member's `xf_conversation_user` row is inserted
    or gets a new `last_message_id`), inserts or moves the row.
  - **Read receipts:** "Seen" under the last own message, from `dm_read` events: recipients'
    `last_read_date` is at least the message date. Option `ussAccLiveDmSeen` (default on). A recipient
    who hides their online status (`visible` = 0) neither publishes `dm_read` nor counts for "Seen" (1.2.7).
  - Message deletion and conversation search are out of scope (XF has no per-message delete; would need
    data changes).
- **Messenger: a two-pane, Telegram-like layout** (option `ussAccMessenger`, default on when realtime is
on). It sits on XF's own conversations with no data changes.

- **Route.** `messenger/` (public route, members only; guests and members without
  `conversation.start`/view permission get XF's normal no-permission reply). `messenger/<conversation_id>`
  deep-links. The core `direct-messages/` pages keep working, and a "Messenger" link is added to the
  conversations menu and the visitor menu.
- **Left pane, conversation list:**
  - each row shows avatar(s), title or participant names, a last-message snippet, time and an unread
    badge;
  - newest first, with infinite scroll (keyset paging on `last_message_date`);
  - a search box filters loaded rows instantly and queries the server (title and participant username,
    using the core `XF:ConversationUser` finder; no new index);
  - live reordering and unread updates from `dm`/`dm_new` events.
- **Right pane, chat:**
  - message bubbles: own messages right-aligned with an accent colour, others left with avatar and
    name, consecutive messages from one sender grouped, date separators ("Today", "Yesterday", dates),
    times inside bubbles;
  - attachments and BB code rendered by XF's own renderer (context `conversation_message`);
  - reactions shown under bubbles with XF's reaction bar;
  - history loads upward on scroll (older pages through a messages endpoint with `before=message_id`),
    keeping the scroll position;
  - "new messages" jump button when scrolled up;
  - ticks: ✓ sent, ✓✓ seen (from `dm_read`);
  - typing indicator in the header ("Name is typing…");
  - header shows the conversation title, participants, and an "online" dot from Centrifugo presence on
    the personal channels it can see (or last activity).
- **Composer:**
  - pinned at the bottom: XF's editor in its quick-reply form posting to the core
    `direct-messages/<id>/add-reply` (core permission checks, flood check, attachments and drafts
    all apply; `conversations/` before XF 2.3);
  - Enter to send, Shift+Enter for a newline (configurable), with an optimistic pending bubble replaced
    by the server-rendered one; a reply the server rejects (flood check, permission, validation) after
    the member has switched to another chat is saved as that conversation's draft, since its composer
    is gone;
  - starting a new conversation uses the core `direct-messages/add` overlay.
- **Mobile (< 900 px):** one pane at a time. The list slides to the chat with a back button, and it uses
  the SPA history so the back gesture returns to the list.
- **Rendering stays server-side and per viewer:**
  - list rows and bubbles come from new templates (`uss_acc_messenger`, `uss_acc_messenger_row`,
    `uss_acc_messenger_message`) served by `USS\Accelerator\Pub\Controller\MessengerController`;
  - every action checks the core `ConversationMaster::canView()` / recipient state, and `canReply()` to
    post;
  - the render cache gains the `conversation_message` context with the same safety rules as `post`
    (recipients-only content, never shared across conversations).
- **Styling:**
  - LESS template `uss_acc_messenger.less` built on XF style properties (`@xf-contentBg`,
    `@xf-paletteAccent2`, borders, radii), so it follows the active style and dark variations;
  - bubble colours come from style properties, so admins can retheme without editing CSS.
- **Performance:**
  - opening a chat costs one PHP request for the latest 30 messages; everything after that is
    incremental (new message: 1 small fetch per recipient, typing and presence: 0);
  - the list is not cached server-side (a per-user cache was planned and dropped: rows change on every
    message and the list query is index-backed); live row refreshes are coalesced client-side and ask
    for at most 20 rows (`ids[]`) per request;
  - rate limit (1.2.6): `ussAccMessengerPerMinute` (default 180, 0 = off) JSON requests (`list`, `chat`,
    `messages`) per member per minute, all tabs together, checked in `preDispatchController` with
    `Realtime\RateLimit` under its own key prefix (`uss_acc_msgr_`, separate from the live routes'
    counter); the full `messenger/` page is not counted.  Over the cap: HTTP 429, `Retry-After` and
    `retry_after`.  `quietGet` waits that long (plus up to 1 s of spread) and asks again, at most three
    times, so a live update arrives late rather than never; a `loudGet` (opening a chat, history) shows
    XF's error overlay with the wait and also holds background requests.  Client jitter (0–1.5 s),
    per-second coalescing, the visible-tab rule and the per-request limits (20 ids, 50 new messages, 30
    per history page) keep normal use well under it, and replies pass the core flood check;
  - first paint (1.2.6): the page paints in its final shape.  An inline script right after the
    container sets `--ussAccMsgr-h` from the viewport before the first paint (`fitHeight()` refines
    it); the server renders the day separators and the `is-groupStart` / `is-groupEnd` classes
    (`MessengerController::groupMessages`, the same rule as `regroup()`), so names and pills are not
    added after the paint; the script that reveals the history at the bottom runs after the composer
    (which takes its space from the pane); and while XF builds the editor the composer is held at its
    reserved height, clipped, until `editor:init` adds `is-editorReady` (the toolbar arrives before the
    textarea is hidden, ~45px for a frame).  Before, a deep link moved the composer by 59px and every
    bubble by a line, and the newest message could drop out of view for a frame;
  - query plans (EXPLAIN on MariaDB, XF 2.3.14): list and keyset pages use
    `xf_conversation_user (owner_user_id, last_message_date)` with no filesort; chat pages use
    `xf_conversation_message (conversation_id, message_date)`; search scans only the member's own
    `xf_conversation_user` rows (LIKE on the joined master's title, starter and recipients cache).
- **SPA teardown.** Leaving a page through the SPA, or switching chats in the Messenger, destroys the
  XF editors (Froala) of the removed content: Froala binds about twenty window / document listeners
  per instance and removes them only in `destroy()`.  XF's own editor wrapper and a few core handlers
  (h-scroller, lightbox, selection watcher) still add a handful of anonymous listeners per page that
  cannot be removed from outside; `ussAccSpaReloadAfter` bounds that growth.

**Style auto-adaptation (hard requirement, applies to the SPA, the live UI, the Activity block, the
toasts and the Messenger).** Every feature must look native and keep working on any custom style a
live board uses (third-party themes rewrite PAGE_CONTAINER, change palettes and add dark variations),
with no per-theme configuration:

1. **No hard-coded design values.** Colours, fonts, sizes, radii, borders, shadows and spacing come
   only from XF style properties in the LESS templates (`@xf-*` / `xf-intrinsic`/`property()` mixins,
   verified against XF 2.3's LESS API), and from the CSS custom properties XF 2.3 emits, if it does
   (verify). No literal colours.
2. **Reuse XF building blocks** so themes restyle us automatically:
   - `block`, `block-container`, `block-row`, `button`, `avatar`, `menu`, `tooltip`, `notices`,
     `structItem`, `message`, `bbWrapper`;
   - the bubble look is a thin layer on `message`/`bbWrapper`.
3. **Dark mode and variations.** Every colour is derived from style properties, so style variations
   (light/dark, `data-color-scheme`) switch automatically. Verify on a style with a dark variation.
4. **RTL.** Use logical properties (`margin-inline-start` etc.) or XF's `@ltr`/`@rtl` helpers;
   own-message alignment flips in RTL.
5. **SPA on themed PAGE_CONTAINERs** (replaces the "copied master excerpt only" approach):
   - When the frame region of the PAGE_CONTAINER the active style renders (its own copy or the master,
     with every other add-on's and the admin's applied template modifications replayed on it, 1.1.2)
     matches the master region, keep the cheap frame (the copied `.p-body-inner` excerpt).
   - When it differs (the style's own version, or another add-on's modification inside the region),
     or our frame markers' template modifications did not apply to it, switch to **theme mode**. The SPA request renders the
     style's own full page, and the client swaps the style's own `.p-body-inner` (or a configurable
     region selector). The CPU saving is lost for that style, but correctness and the client-side speed
     benefits stay.
   - Decide per style, cached per style id: the template's modification state and the style's
     `last_modified` key.
   - Option `ussAccSpaRegion` (default `.p-body-inner`) for themes that rename the body region.
   - Client side: if the region selector, or a required element is missing, in either the current DOM or
     the response, fall back to a full page load. Never a broken page.
6. **Placement adapts.** Toasts anchor to the viewport and avoid fixed headers and footers by measuring
   them (`.p-navSticky`, cookie notice), and never cover a composer's submit buttons (quick reply,
   Messenger composer, focused form; re-measured while shown). No toast for an alert about a post the
   page is inserting live. The Activity block is inserted after the theme's quick-reply
   block wherever it is (located by the `.js-quickReply` hook, not by layout position).
7. **Verification (E2E):** run the SPA, live and Messenger tests on:
   - (a) the default style;
   - (b) a child style with a heavily customised PAGE_CONTAINER (renamed and wrapped regions, moved
     sidebar);
   - (c) a style with a dark variation and different palette, fonts and radii;
   - (d) an RTL language.

   Take screenshots of each, and make sure no element shows a hard-coded colour (computed styles must
   track the style properties).

**Alert toast style.** Options for the toast position (`ussAccLiveToastPosition`: top-right,
  bottom-right, bottom-left), the display duration, and whether it shows the alert's avatar. It uses XF's
  own `.notices`/flash styling so themes inherit it; CSS lives in a `uss_acc_live.less` template the
  admin can edit.

Options:
- `ussAccLiveThreads` (default on);
- `ussAccLiveDm` (default on);
- `ussAccLiveTyping` (default on);
- `ussAccLiveToast` (default on);
- `ussAccLiveSound` (default off);
- `ussAccLiveDesktop` (default off);
- `ussAccLiveFetchPerMinute` (default 60): `uss-acc/live/*` calls only.

Everything is under `ussAccRealtime`.

## C3. Native shoutbox (1.2.0)

One public chat room (widget + `shouts/` page) that replaces Siropu Shoutbox for the features the
board uses: posting with a small BB code subset, mentions, likes, edit/delete, report, ban, typing,
retention and a one-time import.  It reuses the add-on's realtime transport (C) and follows the same
rules: signals only, HTML per viewer, members-only tokens, zero cost on pages without it.

| Option | Type / default (order) | What |
|---|---|---|
| `ussAccShoutbox` | onoff / 1 (420) | feature switch (with `ussAccEnabled`) |
| `ussAccShoutboxLive` | onoff / 1 (425) | live delivery over Centrifugo; off = polling.  A missing row reads as on (upgrade in progress) |
| `ussAccShoutboxMaxLength` | spinbox 20–2000 / 280 (430) | stored message length (mentions, links at BB code length) |
| `ussAccShoutboxFlood` | spinbox 0–600 s / 5 (435) | core `assertNotFlooding('uss_acc_shout', …)`; `general.bypassFloodCheck` skips it |
| `ussAccShoutboxEditWindow` | spinbox ≥ 0 min / 0 (440) | own edit / delete window; 0 = none |
| `ussAccShoutboxDisplay` | spinbox 10–100 / 50 (445) | window size (clamped to 10..`MAX_WINDOW`) |
| `ussAccShoutboxPoll` | spinbox 3–300 s / 10 (450) | poll interval (guests ×2) |
| `ussAccShoutboxMaxAge` | spinbox ≥ 0 h / 48 (460) | purge by age; 0 = off |
| `ussAccShoutboxKeep` | spinbox ≥ 0 / 500 (465) | purge beyond the newest N; 0 = off |

### Decisions

| # | Decision | Reason |
|---|----------|--------|
| D1 | One room, no room column.  `ShoutRepository::ROOM_ID = 1` only names the channel `<p>:shout_1`. | The board uses one public room; `parseChannel` requires an id > 0. |
| D2 | Content type `uss_acc_shout`; public route prefix `shouts`, not `shoutbox`. | `shoutbox` is Siropu's prefix: a duplicate prefix fails to import while Siropu is installed.  A route filter `shoutbox/` → `shouts/` can keep old links. |
| D3 | Likes are XF reactions (`ReactionTrait`, reaction handler, core `ReactionPlugin`, `xf:react` / `xf:reactions`); `reactionsCounted()` = false. | Core gives toggle, list overlay, alert and opt-out for free; `updateContentReactions()` saves the entity, so `_postSave` publishes.  Shouts never change reaction score. |
| D4 | Hard delete.  Moderator actions on others' shouts go to the XF moderator log (entity option `log_moderator`). | Simple; matches what the board needs. |
| D5 | Bans in `xf_uss_acc_shout_ban`, mirrored into data-registry key `ussAccShoutBans` (`[user_id => end_date]`); no `xf_user` column. | No ALTER on a large `xf_user`; read lazily on shoutbox paths only. |
| D6 | Realtime = signals only (ids).  Each viewer fetches HTML with its own session through ONE idempotent endpoint `POST shouts/sync`, which also serves polling and guests. | One code path for live, fallback and catch-up. |
| D7 | The client mirrors the server window (newest N visible shouts) as `{id → ver}`; every non-short-circuited sync reply carries the full window index.  `ver` is a content hash (crc32 of the visible state), not a counter. | Any sync heals deletes, edits, reactions, purges and lost signals; a hash cannot lose concurrent updates. |
| D8 | Typing uses the existing typing namespace and twin token, issued only to members who may post.  Presence is always off on the shout channel (`override.presence.value = false`). | No presence leak, no typing without post permission. |
| D9 | Composer = plain `<textarea>` with core `textarea-handler user-mentioner emoji-completer`, plus smilie and GIF menus fed by core `editor/smilies-emoji`, `editor/insert-gif`, `editor/insert-gif-search`.  No Froala. | Telegram pill composer, lean. |
| D10 | BB code subset `b i u s url img user` (+ smilies / emoji) enforced twice: at save (preparer: limit action strips other tags; autolink with unfurl, embed and title fetch off) and at render (`bb_code_rules` listener, hint `uss_acc_shout`, removes every other tag from the rule set). | Imported or foreign rows render disallowed tags as text. |
| D11 | JS phrases travel in the root's `data-uss-shout` JSON and are merged into `XF.phrases` by shoutbox.js; nothing is added to `helper_js_global`. | Pages without a shoutbox stay byte-identical. |
| D12 | Banned members see a ban notice instead of the shoutbox, get no tokens, and every action replies 403 `{banned: true}`. | Siropu parity. |
| D13 | Guests: no access by default.  If granted `view`, guests read by polling only (2× interval), no tokens, no composer, PHP rate-limited per IP hash; their HTML is identical for every guest. | Guest pages stay cacheable and cheap. |
| D14 | Feature gate `ussAccEnabled AND ussAccShoutbox`; live delivery also needs `Config::$shoutbox` (realtime enabled AND `ussAccShoutboxLive`). | Each feature has its own switch. |
| D15 | (1.2.0-1.2.6: a CLI Siropu import; removed in 1.2.7, not needed by the owner.) | Lean. |
| D16 | Room revision `rev` (XF cache key `uss_acc_shout_rev`, bumped after commit) lets an unchanged sync reply `{same: true}` with zero queries and no render. | Boot syncs and polls become one cache read. |
| D17 | Requests that return a window carry a client sequence number; an older reply is discarded entirely. | A slow sync can never undo a newer post or edit (no vanishing own shout). |
| D18 | Built as four work packages with zero file overlap: server PHP + `_data` (except templates), client JS, templates + LESS, Messenger restyle + docs. | Parallel build; the template and phrase files each have one owner. |
| D19 | `/prune` is a composer command, not a shout: the client opens XenForo's overlay confirmation, then `POST shouts/prune` deletes rows in batches, bumps the room revision and publishes one `shout_prune` with the old maximum id as a floor.  The new `prune` permission defaults to the shoutbox `deleteAny` entries, including group 4 and per-member moderators. | One destructive action, one request and one signal; a per-shout delete would exhaust the 2,000-event cap and an in-flight sync must not resurrect the old window. |

Out of scope (v1): rooms, archive / search, top or active users, `/commands` other than `/prune`, AI, rules, popup, sound,
"load older", attachments, news feed, search index, reverse order, cross-tab reply sharing.

### Schema

```
xf_uss_acc_shout
  shout_id        INT UNSIGNED NOT NULL AUTO_INCREMENT  PRIMARY KEY
  user_id         INT UNSIGNED NOT NULL
  username        VARCHAR(50)  NOT NULL
  shout_date      INT UNSIGNED NOT NULL
  message         TEXT         NOT NULL              -- prepared BB code
  edit_date       INT UNSIGNED NOT NULL DEFAULT 0    -- last message edit ("edited")
  ver             INT UNSIGNED NOT NULL DEFAULT 0    -- crc32 of the visible state (D7)
  reaction_score  INT          NOT NULL DEFAULT 0    -- core reaction trio
  reactions       BLOB NULL
  reaction_users  BLOB NOT NULL
  KEY shout_date (shout_date)
  KEY user_id (user_id)

xf_uss_acc_shout_ban
  user_id      INT UNSIGNED NOT NULL PRIMARY KEY
  ban_user_id  INT UNSIGNED NOT NULL DEFAULT 0
  ban_date     INT UNSIGNED NOT NULL
  end_date     INT UNSIGNED NOT NULL DEFAULT 0     -- 0 = permanent
  reason       VARCHAR(255) NOT NULL DEFAULT ''
  KEY end_date (end_date)
```

- Ids rise with time (inserts use `\XF::$time`; the importer only fills an empty table, ascending by
  date), so "older than" = "id at or below", which the purge and `shout_trim` rely on.
- `ver` = `crc32(json_encode([message, edit_date, reaction_score, reactions, reaction_users]))`, set in
  `_preSave` on insert and every update; `edit_date` changes only when `message` does.
- Registry `ussAccShoutBans`: `array<int user_id, int end_date>`, always stored.  Registry
  `ussAccShoutImport`: `{shouts?, bans?, permissions?, widgets?}` (unix time each import part ran).
- Cache key `uss_acc_shout_rev` (default cache context, TTL 86400): the room revision string.
- Setup: install steps 2–3 and upgrade `1020070` steps 1–2 create both tables (guarded by
  `tableExists`, not wrapped in try/catch: a schema failure must fail visibly), copy the default
  permissions once and seed the ban registry.  Uninstall drops both tables, deletes both registry keys,
  runs `uninstallContentTypeData(['uss_acc_shout'])` and removes the `uss_acc_shout_ban` /
  `uss_acc_shout_unban` moderator log rows.
- Permissions (`ussAccShoutbox`, flags): `view`, `post`, `editOwn`, `deleteOwn`, `react` (interface group
  `ussAccShoutboxPermissions`), `editAny`, `deleteAny`, `ban`, `prune` (moderator group
  `ussAccShoutboxModeratorPermissions`).  Defaults are copied with `applyGlobalPermission()` from
  `general.viewNode`, `forum.postReply`, `forum.editOwnPost`, `forum.deleteOwnPost`, `forum.react`,
  `forum.editAnyPost`, `forum.deleteAnyPost`, `general.banUser` (and the new `prune` from the shoutbox
  `deleteAny` entries), only when no `ussAccShoutbox` entry exists yet; then the guest group's entries
  are deleted (D13) and a permission rebuild is queued.
- Content type `uss_acc_shout`: entity, alert (`mention`, `reaction`, opt-out), reaction (not counted,
  no news feed), report (snapshot `{message, shout_id, shout_date, user}`; moderators act with
  `editAny`, `deleteAny` or `ban`, read directly so it works while the feature is off), moderator log
  (skips own content), spam cleaner (`deleteByUser`).  `bb_code_rules` (hint `uss_acc_shout`) enforces
  D10 at render; `user_content_change_init` / `user_delete_clean_init` keep `user_id`, `username` and
  `ban_user_id` current and drop a deleted member's ban row (the registry heals at the next cron).

### Sync protocol

All shoutbox data reaches the browser through `POST shouts/sync`, `shouts/post` and
`shouts/<id>/edit` (POST), which return the same **WindowReply**:

```
{ status: 'ok',
  html: { content: '<li class="js-ussShout" …>…</li>…', css, js },   // uss_acc_shoutbox_items
  ussShout: { same, rev, now, today, yday, win: [[id, ver], …], canPost },
  posted?: id, edited?: id }
```

- **Window.**  The server's window is the newest `ussAccShoutboxDisplay` shouts the viewer may see
  (ignored members excluded), one query with `User` and the visitor's `Reactions` joined.  `win` lists
  it ascending as `[id, ver]`.  The client sends what it holds as parallel `ids[]` / `vers[]` (≤ 100),
  plus `need[]` (≤ 20, ids it must re-render).  The server renders only shouts that are new to the
  client, whose `ver` differs, or that are in `need`; `html.content` holds only `li.js-ussShout` items
  rendered as single-item groups without anchors: the client regroups and adds day pills and anchors.
- **Content-hash `ver`** (D7).  Edits, reactions and unreactions change the hash; equal hashes mean
  equal visible state, so concurrent updates are never lost the way a counter could lose them.
- **Rev short-circuit** (D16).  `getRev()` is read before the window query.  A sync whose `rev` equals
  the current one gets `{same: true}` with `html.content` empty and no `win` / `canPost`: zero queries,
  no render.  `bumpRev()` runs after commit through `Defer::push` (CLI and cron through
  `\XF::runOnce`), because a pre-commit bump would let a concurrent reader pair the new rev with the old
  window.  Only boot, attach, visibility, poll and safety syncs send `rev`; signal-triggered syncs never
  do, so a sync racing a bump cannot short-circuit past a shout the client already knows about.
  Without a configured XF cache `rev` is `''` and the short-circuit is off.
- **Sequencing** (D17).  Each window request gets `seq = ++Room.seq`; a reply with `seq <= appliedSeq`
  is discarded entirely (a discarded sync sets `pending.sync`).  Post and edit are single-flight and
  abort an in-flight sync (which is then re-requested).
- **Tombstones.**  Ids removed by a `shout_del` signal or an overlay delete go into a FIFO set
  (`TOMB_MAX` = 500) and never come back, even from a reply that was built before the delete.
- **Floor.**  `shout_trim {upTo}` raises `floor`; ids at or below it are removed and never re-inserted.
- **Stale items.**  A shout that left the window by ageing out below it (not deleted, not trimmed) is
  removed at once when the view is pinned to the bottom; otherwise it is dimmed (`is-stale`) and removed
  the next time the view is pinned, so a reader scrolled up does not lose the line being read.
- **Apply.**  Existing items whose `data-e` (edit date) is unchanged are patched in place (reactions
  bar and react control only, keeping open menus); others are replaced, keeping focus on the
  equivalent control; new items are inserted in id order and animate only when `id > lastId` (older
  backfills are silent).  Afterwards `vers` holds the ids present in every attached view; window ids
  missing from all views go to `need`.
- **Errors.**  429 → wait `retry_after`; 403 `{banned}` → ban notice, timers stopped, unsubscribed;
  other 403 / 404 → "unavailable", no further requests; `status: 'error'` (validation) → inline notice,
  text kept; network / 5xx → backoff 5 s doubling to 5 min (±20 %), "Connecting…" after 2 failures.
  Core's error overlay is never used.

Every reply of `ShoutController` sends `Cache-control: private, no-store, max-age=0`.  Rate limits
(`Realtime\RateLimit::retryAfter`, the body of the old `LiveController::ussAccRateLimited`, same keys):
sync per member `max(120, 2 × ussAccLiveFetchPerMinute)` per minute (0 = no cap when that option is 0),
per guest IP hash 30; post / react / edit / delete POSTs 20 per minute together (posts counted since 1.2.7)
unless the visitor has `editAny`, `deleteAny` or `prune`; posting also uses the flood check.

### Events

Main channel `<p>:shout_1`; typing twin `<p>_typing:shout_1` (`Config::typingChannel()`).  Ids only.
Publishing happens only when `Config::get()->shoutbox && canPublish()`.

| Event | Payload | Published from |
|---|---|---|
| `shout` | `{t, id, u}` (u = author, to skip own) | `Shout::_postSave` on insert |
| `shout_up` | `{t, id, v}` (new `ver`) | `Shout::_postSave` on update when `ver` changed (edit, reaction) |
| `shout_del` | `{t, id}` | `Shout::_postDelete` |
| `shout_trim` | `{t, upTo}` | `ShoutRepository::purge()` (cron) |
| `shout_prune` | `{t, upTo}` | `ShoutRepository::prune()` (`/prune`) |
| `shout_resync` | `{t}` | `ShoutRepository::deleteByUser()` (spam clean-up) |
| (server unsubscribe of main + twin) | — | `ShoutBan` save while active (`Publisher::queueUnsubscribe`) |
| `typing` (twin) | `{t:'typing'}` from the browser; `meta.info = {u, n, …}` from the token | members who may post (rt throttles to 4 s) |

Coalesce keys `shout:<id>`, `shout_up:<id>`, `shout_del:<id>`, `shout_trim`, `shout_prune`, `shout_resync`.  Client
reactions: `shout` → sync after 0–1.2 s unless the id is held, tombstoned or below the floor (never
ignored because `id <= lastId`: commits can arrive out of order); `shout_up` → sync after 0–3 s when
the held `ver` differs; `shout_del` / `shout_trim` → removal without a fetch; `shout_prune` → remove
every item, raise the floor to `upTo`, clear `vers` and sync immediately; `shout_resync`, `resync`
→ sync after 0–min(10 s, 2 × poll); `revoked` → one sync, then poll mode.

### Tokens

`Tokens::shout(?Config $config = null): ?array` (members only):

```
null unless $config->shoutbox && visitor is a member && ShoutRepository::canView(visitor)  // includes the ban
claims = {sub: "<user_id>", channel: <p>:shout_1, iat, exp: now + subTokenTtl,
          override: {presence: {value: false}}}  (+ aud when configured)
return {channel, token: Jwt::hs256(claims), exp,
        typing: (typing on && ShoutRepository::canPost(visitor)) ? typingToken(channel) : null}
```

The page and widget get it in `cfg.rt = {channel, token, typing: <typing token string> | null}`;
`POST uss-acc/realtime-token/` renews it through `shout_ids[]` (only `1` honoured) and always answers
`shouts: {}` or `shouts: {'1': {…}}`.  A ban stops delivery at once (server unsubscribe of the main
channel and the twin); a client that keeps the old token can resubscribe, and publish typing, until its
`exp` (≤ 900 s).  Payloads are ids only and every sync re-checks the ban.

### Client (`shoutbox.js`)

A module singleton `XF.UssAcc.ShoutRoom` owns network, realtime, timers and state; each mounted root
(`data-xf-init="uss-acc-shoutbox"`, widget or page) is a view that owns only its DOM.  Several widgets on
one page share the Room; widgets hide themselves on the full page, so page anchors (`id="shout-<id>"`,
page views only) are never duplicated.  Constants:

| Constant | Value | Use |
|---|---|---|
| `JITTER_NEW_MS` | 1200 | `shout` → sync after random 0..1200 ms |
| `JITTER_UP_MS` | 3000 | `shout_up` → sync after random 0..3000 ms |
| `MIN_GAP_MS` | `min(2500, max(1500, poll × 250))` | minimum time between syncs (a shout right after a sync waits at most 2.5 s) |
| `RECONNECT_MAX_MS` | 10000 | after reconnect / resync: random 0..min(10000, 2 × poll × 1000) |
| `DOWN_TO_POLL_MS` | 20000 | socket down this long → poll mode |
| `SAFETY_MS` | 120000 | live, visible, no sync for 2 min → one sync (±20 %) |
| `IDLE_MS` | 600000 | poll mode without keydown / pointerdown / scroll for 10 min → paused |
| `TOMB_MAX` | 500 | tombstone FIFO size |
| `TYPING_SHOW_MS` | 6000 | typing name lifetime |
| `BOTTOM_SLACK` | 48 px | "pinned to the bottom" tolerance |
| `BACKOFF_MIN_MS` / `BACKOFF_MAX_MS` | 5000 / 300000 | error backoff, doubling, ±20 % |
| `UNSUB_GRACE_MS` | 3000 | keep the subscription across an SPA hop |
| `NOTICE_MS` | 6000 | inline notice lifetime |
| `ANNOUNCE_MAX` | 3 | screen-reader announcements per apply, then "N new" |
| `OFFLINE_AFTER` | 2 | failures before "Connecting…" |
| `NARROW_PX` | 320 | root width below which `is-narrow` applies |
| `ACTION_TTL_MS` | 60000 | overlay action record lifetime |

Modes: `init` → `live` (subscribed) or `poll` (guest, realtime off, subscribe failed, socket down 20 s,
`revoked`); `poll` → `paused` (idle) → `poll` (click); `banned` and `off` stop everything.  Mode is never
decided from `isConnected()` before `subscribe()` resolves; the first live sync (random 0–500 ms, with
`rev`) closes the gap between render and subscribe.  `state` events are handled unfiltered.  Requests
use `XF.ajax(…, {skipDefault, skipError, global: false, signal})`.  Hidden tabs never sync (a pending
sync runs when the tab becomes visible).  All JS-written text uses `textContent`; only server HTML goes
through `XF.setupHtmlInsert`.  Scrolling keeps the bottom pinned or the first visible item anchored
around every DOM change and in ResizeObserver callbacks (lazy images, textarea growth, keyboard).

### SPA lifecycle

- View listeners go through one recorded `listen()` helper.  `uss-acc:cleanup` whose `detail.nodes`
  contains the root destroys the view: listeners and ResizeObservers removed, the view's edit / menu
  requests aborted, `Room.release(view)`.
- `Room.release()` with no views left starts `UNSUB_GRACE_MS`; if no view attaches in time it
  unsubscribes the channel, calls every `off()`, clears all timers, aborts the in-flight request and
  resets the state to `init`.  An SPA hop to another page with a shoutbox re-attaches within the grace
  period and only runs one `rev` sync.
- `Room.attach(view)` rebuilds `vers` as the intersection of what every attached view holds, so a view
  that lacks an item makes the server re-render it.
- `uss-acc:navigated` with `fromCache` and `pageshow` with `persisted` sync at once (with `rev`).
- Every Room timer first drops views whose root is no longer connected (removed without
  `uss-acc:cleanup`).  Only `setTimeout` chains are used, never `setInterval`.

## C4. Shared chat style (1.2.0)

The shoutbox and the Messenger share one stylesheet, `uss_acc_chat.less`: bubbles with tails, own
messages at the inline end in the style's accent colours (`contentAccentBase`), others in the alternate
content colours (`contentAltBase`), grouping by sender (name at the group's top, avatar at its bottom,
tight inner corners, 2 px within and 10 px between groups), meta row with time / "edited" / ticks,
sticky date pills, round jump button with count, pill composer with round send button, and the
`ussAccChat-in` arrival animation on `is-new`.  `uss_acc_shoutbox.less` and `uss_acc_messenger.less`
keep only what is specific to each.

Rules:
- Every colour, font and size comes from style properties, property accessors or mixins, so any style
  and its XF 2.3 dark variation restyle it.  Colour maths (`fade()`, `mix()`) only on `@xf-*` values.
  The bubble radius (14 px) is a deliberate fixed value.
- Logical properties only (`margin-inline-*`, `inset-inline-*`, `border-start-start-radius`, …); the
  tail and the send icon mirror with `& when (@rtl)`.
- Motion: opacity / transform, 160–200 ms; `prefers-reduced-motion: reduce` disables all animation and
  transition inside `.ussAccChat`.
- Selectors are class-based (they work on `li`, `div` and `article`).  Consumer overrides use two
  classes (`.ussAccShout .ussAccChat-…`, `.ussAccMsgr .ussAccChat-…`), so stylesheet load order never
  matters.
- Actions: visible on hover / focus-within / `is-actionsOpen` on hover devices.  A root with
  `ussAccChat--tapActions` (the shoutbox) hides them on touch until a tap or long-press opens them;
  the Messenger root has no such class, so its actions stay visible on touch.

Messenger mapping.  The Messenger keeps every `js-*` class, `data-*` attribute, id, template name and
state class that messenger.js reads; only classes are added:

| Messenger element | + shared class |
|---|---|
| `article.ussAccMsgr-msg` (macro `bubble`), pending template outer `div` | `ussAccChat-msg` |
| `.ussAccMsgr-msgAvatar` | `ussAccChat-avatar` |
| `.ussAccMsgr-msgMain` | `ussAccChat-main` |
| `.ussAccMsgr-bubble` | `ussAccChat-bubble` |
| `.ussAccMsgr-msgName` | `ussAccChat-name` |
| `.message-body.ussAccMsgr-msgBody` | `ussAccChat-body` |
| `.ussAccMsgr-msgMeta` | `ussAccChat-meta` (a block row under the content: bodies can hold quotes and attachments) |
| `a.ussAccMsgr-msgTime`, `span.ussAccMsgr-ticks` | `ussAccChat-time`, `ussAccChat-ticks` |
| `.ussAccMsgr-msgActions` | `ussAccChat-actions` |
| `.ussAccMsgr-chatInner` | `ussAccChat` (not `--tapActions`) |
| `.ussAccMsgr-scrollWrap`, `-scroll`, `-msgs` | `ussAccChat-scrollWrap`, `-scroll`, `-msgs` |
| day template outer / `ussAccMsgr-dayText` | `ussAccChat-day` / `ussAccChat-dayText` |
| `.ussAccMsgr-jump`, `.ussAccMsgr-jumpCount` | `ussAccChat-jump`, `ussAccChat-jumpCount` |
| `form.ussAccMsgr-composer` | `ussAccChat-composer` (Froala stays) |
| send button | `ussAccChat-send`, now `button--iconOnly` with `fa-paper-plane` and a screen-reader label |

Both Messenger templates include `uss_acc_chat.less`.  `uss_acc_messenger.less` lost the rules the
shared sheet now owns (message grid and grouping, avatar and main column, bubble colours / border /
radius / grouped corners, name, meta / time / ticks colours, day pill, jump button, hover reveal of the
actions, and `.ussAccMsgr-msgs { gap }`, which would double the margins) and gained five rules scoped
under `.ussAccMsgr`: `.ussAccMsgr .ussAccChat-msg { max-width: min(80%, 640px) }`, `.ussAccMsgr .ussAccChat-meta
{ justify-content: flex-end }`, rounded Froala toolbar / wrapper corners inside `.ussAccChat-composer`
(never `overflow: hidden` on `.fr-box`: it clips Froala popups), and `.ussAccMsgr .ussAccMsgr-composerBar
{ align-items: center }` (centres the round send button).  The two-pane layout, list pane, header, peers, unread marker, history
loader, attachments, phone one-pane rules and touch targets stay Messenger-only.  The only functional
change in messenger.js: `appendInOrder()` (live and new messages only; history pages are placed
elsewhere) adds `is-new` unless reduced motion is requested and removes it on `animationend` /
`animationcancel`; the old WAAPI fade on those bubbles was dropped so the two animations do not
overlap.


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

1.2.6 (2026-12-12, the same local test board with its own certificate, headless Chrome on the test
host): the Messenger cap probe 7/0 (30 parallel JSON requests against a cap of 10 let exactly 10
through; the 429 carries `retry_after`, `Retry-After` and the notice; the full page and the deep link
still load over the cap; another member is unaffected; 0 turns it off); in the browser, on desktop and
phone, a member over a cap of 2 received all six messages sent by six members, once each and in order,
once the window ended, with no error overlay, console error or layout shift, and opening a chat while
capped showed XF's notice with the wait (6/0); the Messenger deep link and list page show no layout
shift, the chat stays pinned to its newest message in every frame through editor start (6 runs); the
feature suite 40/0, the security probes 10/0 and the live forum bar 21/0 again.

1.2.5 (2026-12-12, XenForo 2.3.14 test board on a public test name with a real certificate, Centrifugo v6
behind nginx, headless Chrome on the test host): the feature suite (guest cache, member, SPA, live
threads incl. the alert badge, DMs and Messenger, security, rate limit) 40/0; the live forum bar 21/0
on desktop and phone (other members' replies and new threads count, the member's own do not, one bar,
grows over several frames, Show refreshes through the SPA and counting restarts, no marker for guests
or on later pages); probes for the hidden `page_last` anchor, API URL pinning, the atomic token rate
limit (40 parallel calls against a cap of 10 let exactly 10 through), IPv6 /64 guest keys, shout nonce
de-duplication and the prune moderator log 10/0; frame-by-frame toast checks (a stack of five, and
toasts beside the quick reply while the page scrolls and the member types) with no jump on desktop or
phone.  Load: a 12-member, 10-minute run with browser observers, then a big-forum run (117 members,
455 threads): 76 HTTP members plus 24 browser tabs for 10 minutes, about 9,700 requests at p99 61 ms,
no XF error, every live thread viewer in step with the database (no gap, no duplicate) and no layout
shift in any tab.  The release zip built twice from the same tree has the same SHA-256.

1.2.4 (2026-12-03, XenForo 2.3.14 test forum): the `/prune` confirmation was verified as a XenForo
overlay form (title, confirm row, submit row, Cancel/Escape, keyboard submit) in the page, widget and
SPA states; no native browser dialog is used.

1.2.3 (2026-12-03, XenForo 2.3.14 test forum): `/prune` passed nine browser checks (moderator and
limited/member permission tiers, live clearing on a second client, draft preservation, confirmation,
non-moderator refusal, SPA navigation, posting after prune, deep-link visibility and ring) plus direct
HTTP checks for CSRF, non-moderator 403, empty-room prune and post-prune recovery.  The existing
shoutbox probe passed its functional checks; its S33 jump-button check is state-dependent and passed
again on a fuller room.

1.2.2 (2026-12-03, XenForo 2.3.14 test forum): the native shoutbox end-to-end probe passed 37/37
checks (1 skip: guest access off by default), including moderator bans, typing, edits and deletes;
the moderator-log fix for shout edits/deletes was verified against the live board.  The race suite
(S1-S10), a 150-navigation SPA stress run and a 12-member concurrent run produced no add-on console
or page errors, no duplicate or ghost posts, and no DOM drift after transport loss and hang/recovery.

1.2.0 (2026-12-03): the native shoutbox (C3) and the shared chat style (C4) were verified on the test
forum: shoutbox end-to-end probe 37 pass / 0 fail / 1 skip (guest access off by default), Siropu import
dry run and real run (second run a no-op), desktop and phone screenshots of the shoutbox and Messenger,
and a full regression (12-member 10-minute load, races S1-S10 including Centrifugo down and hung, the
feature suite on a quiet board 35/40 with the 5 failures environmental). Against the 1.1.3 run the load
observers logged no console or HTTP errors (44 before), no missed back-scroll restores (27 before) and no
toast over the quick reply (1 before); the remaining SPA shifts come from the theme's unfilled ad slot.

1.1.2 (2026-12-03, XenForo 2.3.14 test forum, Centrifugo v6.10): upgrade from 1.1.1 (registry keys
`ussAccRenderEpoch` / `ussAccFrameRegion` created, the old simple-cache set removed, every extension at
`execute_order` 1); 36 feature checks; a live member page closed with 4000 and reconnected on a user
group change, closed with 4500 and stayed down on a ban, got no realtime config on reload while
banned and reconnected after the ban was lifted; the secret validator refused 12 characters.

1.1.1 (2026-12-03, XenForo 2.3.14 test forum, Centrifugo v6.10): a 12-member, 10-minute load run on
one thread (replies, edits, reactions, unreactions, soft deletes and direct messages at the same time)
with browser observers recording layout shifts, animations, stale or missing posts and SPA back /
forward; 41 feature checks passed, including the main channels refusing client publishes (103), the
typing namespace taking only typing, and the live-fetch cap (429 with `retry_after`).  Add-on off /
on benchmark in BENCHMARKS.md.

1.1.0 (2026-12-02, XenForo 2.3.14 test forum, Centrifugo v6.10): the E2E suites for SPA, live threads,
live direct messages, toasts and the Messenger on the default style, a heavily customised
PAGE_CONTAINER child style (theme mode), a dark variation and an RTL language; the final review
additionally checked: identical query counts on forum, thread, direct message and member pages with
realtime + live on and off (Server-Timing `db`), forged subscriber publications ignored and non-object
ones rejected (107), dm tokens and live HTML only for recipients / viewers, CSRF on the live routes,
guests refused on `messenger/` with no realtime config in guest HTML, server unsubscribe on leaving a
direct message, Messenger EXPLAIN plans (C2 "Performance"), and SPA listener growth (editor teardown).

1.0.x history:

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
