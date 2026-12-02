# Benchmarks

## 2026-12-03 — 1.1.1 (unreleased), add-on off vs on vs on without realtime

**Host and stack:** same Xeon E-2236 test host (clock pinned at 3.6 GHz for the run: 3599–3600 MHz on every CPU under load, restored afterwards), PHP 8.5.13, MariaDB 11.8, Valkey 9.2.1, XenForo 2.3.14 with XFMG and XFES, Centrifugo v6 on loopback. USS Accelerator 1.1.1 working tree, `ussAccSpa = all`, render cache on, every live feature on.

**Forum:** a fresh, unseeded install (about 20 members, 3 forum threads) after a 12-member load test. The two 20-post bench threads (heavy BB code and plain) were made with the same generator as the 1.0.1 run. The forum index is much lighter than on the seeded forum, so its absolute numbers are not comparable with the 1.0.0 table.

**Method:** as in the sections above: loopback HTTPS, `wrk -t4 -c100 -d10s` after a 2 s warm-up, gzip, member session cookie (members bypass the nginx guest cache), 3 rounds with the arm order rotated, medians with the range in brackets. Arms:
- **off**: `xf:addon-disable USS/Accelerator`
- **on**: add-on on, `ussAccRealtime = 1`
- **nort**: add-on on, `ussAccRealtime = 0`

The add-on state and the option were read back after every switch. Before and after each tier a request had to return 200, the logged-in member, the right thread and its 20 posts; on the full pages of the "on" arm it also had to carry the realtime config. 0 non-2xx responses and no socket errors in all 45 runs.

| Tier | off | on | nort | on vs off | on vs nort (realtime cost) |
|---|---|---|---|---|---|
| home (full page) | 522 (517–525) | 514 (512–529) | 517 (507–520) | −1.6 % (noise) | −0.6 % |
| plain thread (full page) | 271 (262–271) | 275 (273–275) | 277 (276–277) | +1.7 % | −0.7 % |
| heavy thread (full page) | 184 (180–185) | 266 (265–267) | 268 (267–269) | **+44.6 %** | −0.4 % |
| SPA home (frame) | 523 (521–534)¹ | 577 (574–592) | 576 (572–577) | **+10.3 %** | +0.1 % |
| SPA heavy (frame) | 182 (181–182)¹ | 273 (272–273) | 274 (274–275) | **+50.0 %** | −0.3 % |

¹ The off arm serves the full page for `_ussSpa=1`.

| Tier | p50 off | p50 on | p99 off | p99 on |
|---|---|---|---|---|
| home | 187–190 ms | 186–192 ms | 226–230 ms | 204–227 ms |
| plain thread | 356–369 ms | 351–355 ms | 526–541 ms | 500–519 ms |
| heavy thread | 513–525 ms | 361–364 ms | 828–842 ms | 534–542 ms |
| SPA home | 184–188 ms | 166–171 ms | 205–228 ms | 180–191 ms |
| SPA heavy | 519–525 ms | 354–355 ms | 814–830 ms | 507–531 ms |

**What the numbers say:**
- The 1.0.1 result holds in 1.1.1: on BB-code-heavy content members get about 45 % more requests/s on the full page and 50 % more on an SPA navigation, with p50 down from about 520 ms to 360 ms and p99 from about 830 ms to 540 ms.
- Plain text gains a little (+1.7 %); the forum index is unchanged within noise.
- An SPA navigation to the index serves 10 % more requests/s than the full page with the add-on off, with lower p50 and p99.
- **Realtime and the live features cost nothing measurable** on member page renders: on vs nort is within ±0.7 % on every tier, inside the spread between rounds. The connection token is signed in the page render; the socket, presence and live fetches are separate requests and are not part of these figures.

**Caveats:**
- Saturation throughput on loopback only; CPU per request not sampled.
- Unseeded forum: small tables make the index cheap. The relative gains on the thread pages match the seeded 1.0.1 run (heavy +53 %, plain +4 %).
- The cost of the live traffic itself (token refreshes, presence polls, `uss-acc/live/*` fetches under a busy thread) is covered by the load test, not by this bench.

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

## 2026-12-02 — 1.0.1, BB-code-heavy thread: off vs on vs on without the render cache

**Host and stack:** same as the section above (Xeon E-2236, clock pinned at 3.6 GHz, PHP 8.5.13, MariaDB 11.8, Valkey 9.2.1, XenForo 2.3.14). USS Accelerator 1.0.1 with `ussAccSpa = all`. `cpu MHz` read every 10 s run: all 12 CPUs at 3599–3600 MHz under load.

**Threads** (made for this test, in the same forum as the 9-post thread, by two new authors; 20 posts each, so one page):
- **heavy**: realistic BB code in every post.
  - 7 quotes with member attribution, nested two deep, and 10 `[CODE]` blocks (PHP and nginx) plus `[ICODE]`.
  - `[URL]` links (40 external links), `[IMG]`, ordered and bulleted lists, 2 tables, a `[SPOILER]` with `[COLOR]`/`[SIZE]`.
  - `[USER]` mentions in every post, smilies and Unicode emoji (147 emoji images), and 2 `[MEDIA=youtube]` embeds.
  - Full page about 270 KB raw, 30 KB gzip.
- **plain**: 20 posts of plain paragraphs, the control. About 235 KB raw, 23 KB gzip.

Cookie consent is disabled on this forum, so the `[MEDIA]` posts are cacheable. With `ussAccServerTiming` switched on only for a check (and off again before the runs), the heavy page showed `rc=0/20/0` (hit/miss/skip) on the first request after an epoch bump, then `rc=20/0/0`; with `ussAccRenderCache = 0` it showed `rc=0/0/0`. The plain thread showed the same 20/0/0 pattern.

**Method:**
- Loopback HTTPS: `wrk -t4 -c100 -d10s` after a 2 s warm-up, `Accept-Encoding: gzip`, member session cookie. Members bypass the nginx guest cache.
- Arms:
  - **off**: `xf:addon-disable USS/Accelerator`
  - **on**: `xf:addon-enable`, `ussAccRenderCache = 1`
  - **on-norc**: add-on on, `ussAccRenderCache = 0`
- The add-on state and the option were read back from the database after every switch.
- 3 rounds with the arm order rotated (off/on/norc, on/norc/off, norc/off/on). Medians are given, with the range across rounds in brackets.
- Before and after every run, a curl of the same URL had to return 200, 20 `js-post-` ids, the right thread id and the logged-in member. Every run had 0 non-2xx responses and no socket errors.
- "SPA heavy" requests the heavy thread with `_ussSpa=1`. With the add-on off, XenForo ignores the parameter and serves the full page.

**Results** (median req/s; ranges in brackets):

| Tier | off | on | on-norc | on vs off | on-norc vs off | on vs on-norc |
|---|---|---|---|---|---|---|
| heavy thread (full page) | 168 (166–169) | 258 (249–260) | 183 (182–186) | **+53.4 %** | +9.2 % | **+40.5 %** |
| plain thread (full page) | 256 (247–260) | 267 (266–268) | 251 (247–258) | +4.2 % | −2.0 % (noise) | +6.3 % |
| SPA heavy (frame) | 169 (165–170)¹ | 265 (258–267) | 182 (180–185) | **+56.9 %** | +7.4 % | **+46.1 %** |

¹ The off arm serves the full page for `_ussSpa=1`.

| Tier | p50 off | p50 on | p50 on-norc | p99 off | p99 on | p99 on-norc |
|---|---|---|---|---|---|---|
| heavy thread | 563 ms | 374 ms | 515 ms | 906–933 ms | 525–557 ms | 790–809 ms |
| plain thread | 376 ms | 363 ms | 380 ms | 553–601 ms | 505–537 ms | 538–676 ms |
| SPA heavy | 560 ms | 365 ms | 523 ms | 889–927 ms | 523–547 ms | 767–788 ms |

**What the numbers say:**
- **The render cache is most of the gain on BB-code-heavy content.**
  - With the add-on off, the heavy thread serves 34 % fewer requests/s than the plain one (168 vs 256): BB code parsing and the quote, code, media and smilie templates cost about a third of the page.
  - With the render cache on, the heavy thread (258) is within 4 % of the plain one with the add-on on (267).
  - The rest of the add-on (session and activity write savings, deferred work) is worth 7–9 % on this page (on-norc vs off). The render cache adds another 40 % on top.
- p99 on the heavy thread drops from about 0.92 s to 0.55 s, and p50 from 563 ms to 374 ms.
- On plain text the gain is small (+4 to +7 %), which matches the +2.5 % measured above on the 9-post plain thread.
- An SPA navigation to the heavy thread serves **+57.9 %** more requests/s than the full page with the add-on off (265 vs 168). Against the full page with the add-on on, the SPA frame adds only about 3 %: on this page, rendering the posts costs far more than the page chrome.
- The SPA frame is larger raw than the full page (about 285 KB vs 273 KB, because of JSON escaping of the HTML) but smaller gzipped (about 28.7 KB vs 30.2 KB).

**Cross-check:** two more 3-round runs on the same threads gave the same picture:
- heavy on vs off +56.4 % and +53.9 %; on vs on-norc +42.2 % and +40.1 %; plain +6.9 % and +7.4 %.
- The pooled 8 valid rounds give: heavy off 167, on 257, on-norc 184; SPA heavy on 266.
- In the first of these runs another test workflow was running browser tests on the host during most tiers.
- In the second, the first round's "off" arm was invalid and has been dropped: the `xf:addon-disable` confirmation prompt read stdin, so the add-on stayed on. The bench script now pipes `y` to the CLI and aborts on any arm-state mismatch.

**Caveats:**
- In the reported run, the bench waited for the host to go idle before each tier (up to 5 min). Even so, the other workflow's browser tests overlapped part of 12 of the 27 tiers. In 11 of them a Chrome process was present only when wrk finished; in one (off, heavy, round 3) one was present at the start. Those tiers fall inside the ranges of the uncontended ones, and the results match the two other runs.
- The full-page byte counts drift by about 1–3 % between runs, because of member-specific page chrome (alerts, session data changed by other tests). Every check confirmed the 20 posts and the thread.
- Saturation throughput only. CPU per request was not sampled separately.

## 2026-12-02 — 1.1.0, live updates and download size

**Host and stack:** same Xeon E-2236 test host as above (PHP 8.5.13, MariaDB 11.8, Valkey 9.2.1, XenForo 2.3.14), Centrifugo v6 on loopback, USS Accelerator 1.1.0 with every live feature on.

**Live-update latency.** A probe times each action from the moment XenForo answers the acting member's request to the moment the change is visible in another member's open thread page (headless Chrome, MutationObserver), 6 actions per kind:

| Action | 1.1.0 draft (1 s window + 0–1.5 s jitter) | 1.1.0 final (50 ms window, batched) |
|---|---|---|
| new reply | 1326–2404 ms | 67–71 ms |
| reaction | 1381–2216 ms | 63–66 ms |
| edit | 1238–2496 ms | 65–66 ms |
| 6 reactions on 6 posts at once | 1744 ms | 67 ms (one request) |

Three members replying in the same second, three times: every post appeared exactly once in the other member's page.

**Simulated activity.** 10 members (9 over HTTP through XenForo's own routes, 1 posting through the quick reply in Chrome) for 10 minutes on one thread: 97 replies, 210 reactions, 30 reaction removals, 75 edits and 32 deletes, all accepted. Three observers (desktop and phone on the latest page, the posting member) ended with no missing post, no stale text or reaction bar and no deleted post left on screen; a reader on page 1 got XenForo's "messages have been posted" notice. A reader stopped part-way through a post kept their place (0 px drift, desktop and phone) through reactions, edits and deletes above, on and below it.

**JavaScript size** (bytes; gzip −9 measured with gzip, "nginx" = what the test server's nginx sent):

| File | raw | gzip −9 | nginx gzip | nginx brotli |
|---|---|---|---|---|
| spa.js | 91,986 | 27,549 | 28,601 | 32,102 |
| spa.min.js | 33,758 | 12,154 | 12,470 | 14,152 |
| realtime.js | 113,486 | 33,160 | 34,379 | 38,339 |
| realtime.min.js | 45,181 | 15,544 | 15,937 | 17,975 |
| messenger.js | 64,756 | 17,199 | 18,003 | 20,589 |
| messenger.min.js | 34,566 | 10,127 | 10,497 | 12,065 |

The test server's brotli output is larger than its gzip output, so its nginx brotli level is set low; that is a server setting, not the add-on.

**Not measured for 1.1.0:**
- The full 1.0.2 vs 1.1.0 throughput A/B (member pages, 3 rotated rounds) was started but not completed: XenForo refuses to rebuild an add-on over a newer installed version, so the 1.0.2 arm ran mixed code and was discarded, and the test host was handed back before a corrected run.
- What was measured: the 1.1.0 E2E suite's realtime + live on vs `ussAccRealtime` off on the member thread page, 3 rotated rounds, three times: 0.7–1.1 % below off, with an A/A spread of about 1.2 % (within noise). A query-count check showed the same number of queries with realtime and live on and off on the forum index, a forum, the thread's last page, a conversation and the member list.
- No AMD run (the AMD test host no longer exists).
