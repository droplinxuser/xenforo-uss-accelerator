# Changelog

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
