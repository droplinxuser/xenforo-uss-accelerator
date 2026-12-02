# Changelog

## 1.1.0 (2026-12-02)

Live threads, live direct messages, live notifications and a Messenger (DESIGN.md C2). Everything is
members only and runs on the existing Centrifugo v6 connection; guests stay on the nginx cache.

Smaller downloads:
- Pages load minified JavaScript (`spa.min.js`, `realtime.min.js`, `messenger.min.js`, built with
  terser 5 by `tools/minify-js.sh`); the readable files stay for XenForo's `fullJs` development
  setting. Gzipped (level 9), the three scripts shrink from 77.9 KB to 37.8 KB (−51 %).
- The build fails when a `.min.js` was not rebuilt after its source changed.
- The CSS is LESS compiled by XenForo, which already minifies it outside debug mode; the two inline
  view-transition `<style>` blocks are now compact too.

Live threads (`ussAccLiveThreads`, default on):
- New replies appear without a reload on the thread's last page. They are fetched per viewer through the
  core `threads/<id>/new-posts`, only from visible tabs. A reply, reaction or edit shows on other
  members' pages about 0.07 s after it is saved. Events are merged for 50 ms; jitter is added only for
  audiences of more than 25 viewers (up to 1.5 s).
- Edits, reactions and state changes that arrive together are re-rendered in one request (`post_ids`,
  up to 20 posts). Past half of `ussAccLiveFetchPerMinute` (now 60 by default) a tab spaces its fetches
  out instead of stalling at the cap.
- A page that is no longer the thread's last one shows XF's "messages have been posted" notice with a
  link to the new posts, instead of nothing.
- Once live posts or messages extend a page, the address follows the post or message being read
  (XF's own permalink), so a reload or a shared link opens the right page.
- Edits, reactions, soft deletes and approvals update the post in place. Each viewer re-fetches the
  post through the new `POST uss-acc/live/post` route with their own permissions, and a post the viewer
  can no longer see fades out.
- "Name is typing…" and a "Viewing now" Activity block after the quick reply (`ussAccLiveTyping`,
  `ussAccLivePresence`). Both run on Centrifugo client publish and presence, so they cost no PHP.
  Members who hide their online status are left out of presence.

Live direct messages (`ussAccLiveDm`, `ussAccLiveDmSeen`, default on):
- On the core conversation view, new messages, edits and reactions arrive live through the new
  `POST uss-acc/live/dm-message` route.
- "Seen" appears under your last message once another participant has read it.
- The conversation list refreshes when a conversation is added or gets a new message, also when it
  was unread already.

Live notifications:
- When a new alert arrives, the visible tab shows a toast built from XF's own alerts popup template
  (`POST uss-acc/live/alert`).
  `ussAccLiveToast` (default on) switches it on and off. `ussAccLiveToastPosition`,
  `ussAccLiveToastDuration` and `ussAccLiveToastAvatar` set its position, duration and avatar.
- Optional sound (`ussAccLiveSound`) and desktop notifications (`ussAccLiveDesktop`), both off by
  default.
- The toast marks nothing viewed or read: the alerts badge keeps its count until the member opens the
  alerts menu.
- No toast for an alert about a post the page is inserting live (a reply, mention or quote in the
  thread being read); the post itself is the notice. A bottom toast keeps above the quick reply's
  buttons, the Messenger composer and the buttons of the focused form, and re-measures on scroll,
  resize, focus and input while it shows.

Messenger (`ussAccMessenger`: `realtime` (default) / `always` / `off`; `ussAccMessengerEnterSend`):
- A two-pane chat at `messenger/` and `messenger/<id>/`, built on XF's own conversations with no data
  changes.
- Features:
  - keyset-paged list with search;
  - bubbles grouped by sender, with date separators;
  - history loads upward;
  - Enter to send;
  - optimistic send;
  - typing indicator, ticks and online dots;
  - a one-pane mobile layout that works with the back gesture.
- Links in the direct-messages menu and the account menu.
- Message bodies use the render cache (`conversation_message` context) on Messenger requests only.

SPA theme mode:
- Styles whose PAGE_CONTAINER changes the body region now get "theme mode" instead of full page loads.
  The SPA renders the style's own page, and the client swaps the region.
- New option `ussAccSpaRegion` (default `.p-body-inner`; further lines name extra regions).
- `messenger/` is never kept in the SPA fragment cache.

Realtime:
- The connection token carries `info {u, n, a[, h]}`. It is signed by PHP and is the only source of
  typing and presence identity.
- Events: `post_edit`, `post_state`, `react`, `dm`, `dm_edit`, `dm_read` and `dm_new`, plus `alert_id`
  on `counts`.
- Clients accept browser-published data only as `{t:'typing'}`.
- Centrifugo: the `xf` namespace needs `presence`, `allow_presence_for_subscriber`,
  `allow_publish_for_subscriber` and `publication_data_format: "json_object"` (see
  `centrifugo/config.json.example`). **Upgrade step:** add these keys to your Centrifugo config and
  restart Centrifugo.
- Leaving a direct message (or its deletion) unsubscribes the member's open connections from its
  channel at once (server API `unsubscribe` in the same batch), instead of when the token expires.
- The realtime namespace regex now follows Centrifugo v6 (`^[-a-zA-Z0-9_]{2,}$`).
- Options renumbered into bands: realtime 300–349, live 350–399, Messenger 400–449.

Fixes found in integration on XenForo 2.3.14:
- **Fixed:** archives had the fixed timestamp 2020-01-01 on every file. After an upgrade with
  `unzip`/`cp -a`, opcache kept running the previous release's PHP classes, which broke new templates and
  routes. The timestamp is now derived from `version_id`.
- **Fixed:** the Messenger's subscriptions were lost when its page initialised before realtime.js.
  `subscribe()` calls made before realtime.js starts are now queued.
- **Fixed:** on the core conversation view, a live message did not mark the conversation read, so the
  other side never saw "Seen". The newest fetched message now marks it read.
- **Fixed:** a `dm` event was published for the first message of a new conversation.
- **Fixed:** pressing a Messenger row or its back button also sent a wasted SPA warm-up request for a
  full page.
- **Fixed:** the composer logged an attachment-manager console error for members without upload
  permission.
- **Fixed:** a post faded out live (deleted or unapproved) left an empty placeholder element between
  two posts, so the next post lost its top margin (XF spaces posts with `.message + .message`). The
  placeholder is now a comment node, which sibling selectors ignore.
- **Fixed:** replies saved in the same second as the newest post shown were skipped (post dates have
  one-second precision), including your own quick reply when it shared a second with a post just
  inserted live. New posts are now fetched from one second earlier, with posts already on the page
  dropped before insertion, and a missing own reply is fetched live.
- **Fixed:** an edit, reaction or removal above the post being read moved the page. The reading
  position is now kept, and posts removed above the viewport skip the fade.

Final review (security, cache safety, default-path cost, leaks, style adaptation):
- **Fixed:** a subscriber could publish any payload (strings, arrays, large objects) to a thread or
  direct-message channel. Clients already ignored everything but `{t:'typing'}`, but the payloads
  still reached every subscriber. The namespace now sets `publication_data_format: "json_object"`.
- **Fixed:** a member who left a direct message kept receiving its signals, typing and read receipts
  until the subscription token expired (up to `ussAccRealtimeTokenTtl`). The open subscription now
  ends at once.
- **Fixed:** every SPA navigation away from a page with an editor (thread quick reply, direct
  message, Messenger composer), and every chat switch in the Messenger, leaked about twenty window
  and document listeners and kept the old editor alive (36 navigations: +700 listeners, +4.4 MB
  heap). The editors of removed content are now destroyed; a handful of XF core listeners per page
  remain (bounded by `ussAccSpaReloadAfter`).
- **Fixed:** the option explanations of `ussAccLiveToast` (said the toast marks alerts viewed) and
  `ussAccLiveFetchPerMinute` (described the old fixed 0–1.5 s delay) did not match the behaviour.
- Verified: identical query counts with realtime + live on and off on forum, thread, direct message
  and member pages; Messenger list, keyset, search and chat queries are index-backed (no filesort);
  no literal colours, fonts or radii in the LESS; guest HTML carries no realtime config.

## 1.0.2 (2026-12-02)

Fixes from end-to-end checks on XenForo 2.3.14:
- **Render cache:** byte-identical output and cross-viewer isolation verified.
- **Server shortcuts:** all checks pass.
- **Centrifugo realtime:** all checks pass.
- **SPA features:** two defects found, both fixed (see below).

SPA:
- **Fixed:** after you posted a quick reply or a DM, Back or a quick re-click showed a cached copy of the
  page without your post. Any successful AJAX POST now clears the fragment cache.
- **Fixed:** browser Back with unsaved editor text discarded the text. Drafts are now saved before the
  swap, and dirty editors block the SPA swap on Back.
- **Fixed:** multi-quote stopped toggling after an odd number of thread navigations, because its handlers
  were leaking.
- **Fixed:** direct-message pages (`direct-messages/`) were kept in the fragment cache.
- **Fixed:** after logout, Back showed member pages as logged in. On bfcache restore the cache is now
  cleared and the session re-checked.
- **Fixed:** a restored server draft marked the page as dirty, so its links did full loads.
- **Fixed:** scroll restore at the very end of a long page landed about 80 px short.
- **Fixed:** guest Speculation Rules were ignored, because the rule files were served as
  `application/json`. The rules are now inline and guest-neutral.
- **Fixed:** styles with a customised PAGE_CONTAINER lost their theme markup after an SPA navigation.
  Such styles now get full page loads, detected per style.

Realtime:
- **Fixed:** the realtime config could emit invalid JS (`ussAccRt: ,`) while the add-on was being
  disabled or enabled.

Docs: BB-code-heavy benchmark in BENCHMARKS.md. With the render cache, a quote, code and media heavy
thread serves +53 % requests/s, and an SPA click +58 %.

## 1.0.1 (2026-12-02)

- **Fixed:** guest SPA clicks fetched the page frame twice. A hover warm-up was scheduled 75 ms after
  the pointer entered a link. It fired after the click had already used the mousedown warm-up and
  started a second request. A press and a navigation now cancel any pending hover or touch-hold
  warm-up, so each click sends one request.
- **Docs:** first add-on off/on benchmark (BENCHMARKS.md). SPA navigation serves 6.5–9.8 % more member
  requests/s than a full page, and no tier regressed.

## 1.0.0 (2026-12-02)

First release:
- post-response work queue;
- deferred thread writes;
- session-activity throttle and session write elision;
- emoji ASCII fast path;
- post render cache;
- members-only Server-Timing;
- SPA navigation on the custom `ussspa` response type, with guest Speculation Rules prefetch;
- opt-in Centrifugo realtime push.
