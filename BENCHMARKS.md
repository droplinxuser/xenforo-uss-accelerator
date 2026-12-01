# Benchmarks

## 2026-12-02 — 1.0.0 (+ b5c31ce), add-on off vs on

**Host:** Xeon E-2236 (6C/12T), clock pinned at 3.6 GHz, 62 GB. Stack from `ubuntu-setup-script` 1.22.47:
- compiled nginx 1.31.10
- PHP 8.5.13 FPM (source build, OPcache JIT)
- MariaDB 11.8
- Valkey 9.2.1 (XF cache and sessions via SV RedisCache)

**Forum:** XenForo 2.3.14 with XFMG and XFES. Seeded with Hampel Seeder: 20,002 users, 47 nodes, 8,217 threads, 82,377 posts of plain text.

**Method:**
- `tests/bench-php-matrix/bench-thread-tiers.sh` from ubuntu-setup-script.
- Loopback HTTPS: `wrk -t4 -c100 -d10s` after a 2 s warm-up, `Accept-Encoding: gzip`.
- Member session cookie. Every tier is uncached: members bypass the nginx guest cache.
- Thread tier: a 9-post thread.
- Arms switched with `cmd.php xf:addon-disable|enable USS/Accelerator`.
- 3 rounds, with arm order rotated (off/on, on/off, off/on). Medians are reported, with the spread across rounds.
- "SPA" tiers request the same URL with `_ussSpa=1`. With the add-on off, XenForo ignores the parameter and renders the full page, so the off column is the full page.

**Results** (median req/s; range across the 3 rounds in brackets):

| Tier | off | on | Change | p99 off | p99 on |
|---|---|---|---|---|---|
| home (full page) | 324 (320–325) | 323 (321–324) | −0.3 % (noise) | 425–433 ms | 427–437 ms |
| thread (full page) | 357 (356–359) | 366 (363–366) | **+2.5 %** | 354–370 ms | 359–363 ms |
| SPA home (frame) | 323 (322–325) | 345 (342–346) | **+6.8 %** | 356–425 ms | 332–404 ms |
| SPA thread (frame) | 361 (358–361) | 392 (391–393) | **+8.6 %** | 345–378 ms | 310–336 ms |

Against the full page with the add-on off, an SPA navigation serves **+6.5 %** more requests/s on the forum index and **+9.8 %** on a thread, and its p99 is lower. On full pages the thread gain comes from the post render cache and the session/activity write savings. The index renders no posts, so it shows no change, but no regression either.

In every round the off and on ranges do not overlap for thread, SPA home and SPA thread. No tier regressed beyond noise.

**Caveats:**
- These are saturation throughput figures. CPU per request was not sampled separately.
- The seeded posts are plain text, so the render cache gain on BB-code-heavy threads (quotes, media, code) should be larger. That has not been measured yet.
- Not measured yet:
  - guest tiers (unchanged by design: nginx serves them);
  - the realtime feature (off by default);
  - client-side navigation time.
