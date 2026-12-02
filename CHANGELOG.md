# Changelog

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
