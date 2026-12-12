# Benchmarks

## 2026-12-12 — 1.2.7 vs 1.2.6 on a 20,000-member forum

**Host and stack:** Xeon E-2236 test host, `mitigations=off`, clock pinned at 3.6 GHz for the run (restored afterwards), PHP 8.5, MariaDB 11.8, Valkey, XenForo 2.3.14 with XFMG and XFES, Centrifugo v6 on loopback. `ussAccSpa = all`, render cache on, every live feature on.

**Forum:** a seeded board: 20,143 members, 8,680 threads, about 62,200 posts, 3,000 conversations, plus the 20-post plain and BB-code-heavy bench threads.

**Method:** loopback HTTPS, `wrk -t4 -c100 -d10s` after a 2 s warm-up, gzip, member session cookie, canonical URLs, 3 rounds with the arm order rotated, medians with the range in brackets. The arms swap only the add-on's files on the same install and database:
- **off**: the add-on disabled
- **1.2.6**: the v1.2.6 tag's files
- **1.2.7**: this release's files

Before each arm a request had to return the logged-in member and the expected page; CPU and queries per request are measured as in the 1.2.5 run. 0 non-2xx responses in every run with the add-on on.

| Tier | off req/s | 1.2.6 req/s | 1.2.7 req/s | 1.2.7 vs 1.2.6 |
|---|---|---|---|---|
| home (full page) | 437 (410–440) | 432 (401–437) | 434 (403–439) | +0.5 % |
| plain thread | 284 (279–285) | 289 (286–291) | 291 (290–291) | +0.7 % |
| heavy thread | 165 (163–166) | 276 (276–278) | 277 (275–278) | +0.4 % |
| SPA home (frame) | 434 (406–439) | 482 (446–488) | 479 (450–484) | −0.6 % |
| SPA heavy (frame) | 165 (165–166) | 293 (292–294) | 293 (291–295) | 0.0 % |

| Tier | p50 ms (off / 1.2.6 / 1.2.7) | p99 ms (off / 1.2.6 / 1.2.7) | CPU ms per request | queries per request |
|---|---|---|---|---|
| home | 224 / 227 / 226 | 280 / 271 / 268 | 26.5 / 26.7 / 26.6 | 12.3 / 11.3 / 11.3 |
| plain thread | 344 / 337 / 336 | 484 / 471 / 476 | 40.7 / 39.4 / 39.3 | 9.3 / 8.3 / 8.3 |
| heavy thread | 574 / 352 / 351 | 934 / 480 / 483 | 70.8 / 41.1 / 41.0 | 9.6 / 8.3 / 8.3 |
| SPA home | 226 / 204 / 205 | 271 / 241 / 246 | 26.3 / 23.8 / 23.9 | 12.3 / 11.3 / 11.2 |
| SPA heavy | 576 / 333 / 333 | 911 / 465 / 463 | 70.8 / 38.9 / 38.8 | 9.5 / 8.3 / 8.3 |

The first round of the home tiers was lower in every arm (the low ends of the ranges); the medians are the middle rounds and are not affected.

**Shoutbox page (`shouts/`, 50 shouts in the room), measured separately after the phrase fix:** the shoutbox loaded its 25 script phrases one query each. Loading them in one query takes the page from 31.5 to 7.1 queries per request and from 443 (439–445) to 496 (482–497) req/s, +12 %, p50 221 → 199 ms. The same fix applies to every page with the shoutbox widget.

**Shoutbox sync, a change that was measured and dropped:** a 1.2.7 draft took the shouts of a sync reply rendering 4 or more from the render cache. 50 syncs of 50 shouts each, 3 rounds: plain shouts 18.3 ms (1.2.6) vs 18.6 ms; BB-code shouts (mentions, links, bold, italics, smilies) 20.7 vs 21.0 ms. The cache lookup and write cost more than the render they save, so the release keeps 1.2.6's direct render.

**Live load on the same host (1.2.7):** 100 members for 10 minutes: 76 HTTP members (9,685 requests: page views, replies, reactions, new threads, shouts) and 24 real browser tabs (watching the busy thread live, forum pages with the bar, and SPA navigation on desktop and phone). Request latency p50 22 ms, p95 73 ms, p99 87 ms, max 160 ms; peak load average 2.0; no XF errors and no layout shift in any tab. Every live thread viewer showed every new post in order, with no gaps or duplicates, until its page was full, then XF's "more posts" notice.

**JavaScript (minified, bytes):**

| File | 1.2.6 raw / gzip -9 / brotli 11 | 1.2.7 raw / gzip -9 / brotli 11 |
|---|---|---|
| spa.min.js | 41,464 / 14,578 / 13,199 | 42,890 / 15,071 / 13,655 |
| realtime.min.js | 70,852 / 24,061 / 21,369 | 71,482 / 24,244 / 21,489 |
| messenger.min.js | 42,475 / 12,670 / 11,347 | 43,273 / 12,920 / 11,574 |
| shoutbox.min.js | 55,547 / 15,816 / 14,249 | 56,025 / 15,934 / 14,370 |

spa.min.js grows by 456 bytes brotli: the editor box hold that removes the reply box jump after an SPA swap, and the focus handling after a post jump. The others grow by 120–230 bytes for the fixes listed in the CHANGELOG.

## 2026-12-12 — 1.2.5 vs 1.2.4, and the live forum bar's own cost

**Host and stack:** Xeon E-2236 test host, `mitigations=off`, clock pinned at 3.6 GHz for the run (restored afterwards), PHP 8.5, MariaDB 11.8, Valkey, XenForo 2.3.14 with XFMG and XFES, Centrifugo v6 on loopback. `ussAccSpa = all`, render cache on, every live feature on.

**Forum:** the live-test board after the big-forum run: 117 members, 455 threads, about 12,700 posts. Two new 20-post bench threads made by `bench-seed.php`: plain text, and BB-code heavy (nested quotes, code, lists, links, inline styles, spoiler, table).

**Method:** loopback HTTPS, `wrk -t4 -c100 -d10s` after a 2 s warm-up, gzip, member session cookie (members bypass the nginx guest cache), canonical URLs (no redirects), 3 rounds with the arm order rotated, medians with the range in brackets. The arms swap only the add-on's PHP files on the same install and database:
- **1.2.4**: the v1.2.4 tag's files, `ussAccLiveForums = 0`
- **1.2.5**: this release's files, `ussAccLiveForums = 0`
- **bar**: this release's files, `ussAccLiveForums = 1` (forum pages carry the forum channel token)

Before each arm a request had to return the logged-in member, the bench thread's 20 posts and the realtime config; the forum page had to carry the forum marker only in the "bar" arm. CPU is the host's busy CPU time over the run divided by the requests; queries are MariaDB's `Questions` delta divided by the requests. 0 non-2xx responses and no socket errors in all 54 runs.

| Tier | 1.2.4 req/s | 1.2.5 req/s | bar req/s | 1.2.5 vs 1.2.4 | bar vs 1.2.5 |
|---|---|---|---|---|---|
| home (full page) | 497 (494–500) | 497 (477–501) | 497 (495–498) | −0.1 % | 0.0 % |
| forum (thread list) | 432 (430–433) | 431 (431–435) | 430 (428–431) | −0.1 % | −0.2 % |
| plain thread | 288 (287–289) | 288 (287–290) | 287 (287–288) | −0.2 % | −0.2 % |
| heavy thread | 277 (277–280) | 279 (278–280) | 277 (277–280) | +0.7 % | −0.6 % |
| SPA home (frame) | 561 (558–563) | 560 (558–563) | 557 (556–557) | −0.1 % | −0.6 % |
| SPA heavy (frame) | 294 (292–297) | 292 (289–297) | 293 (292–293) | −0.7 % | +0.1 % |

| Tier | p50 ms (1.2.4 / 1.2.5 / bar) | p99 ms (1.2.4 / 1.2.5 / bar) | CPU ms per request | queries per request |
|---|---|---|---|---|
| home | 198 / 198 / 198 | 212 / 218 / 229 | 23.1 / 23.2 / 23.2 | 12.3 / 12.2 / 12.3 |
| forum | 228 / 228 / 228 | 258 / 263 / 268 | 26.5 / 26.5 / 26.6 | 7.2 / 7.2 / 7.2 |
| plain thread | 338 / 338 / 339 | 478 / 470 / 479 | 39.3 / 39.5 / 39.5 | 8.3 / 8.3 / 8.3 |
| heavy thread | 351 / 349 / 351 | 487 / 484 / 491 | 40.9 / 40.8 / 41.0 | 8.3 / 8.3 / 8.3 |
| SPA home | 176 / 176 / 177 | 189 / 189 / 190 | 20.4 / 20.5 / 20.6 | 12.2 / 12.2 / 12.2 |
| SPA heavy | 333 / 333 / 333 | 445 / 463 / 433 | 38.6 / 38.7 / 38.9 | 8.3 / 8.3 / 8.2 |

**What the numbers say:**
- 1.2.5 renders pages exactly as fast as 1.2.4: every tier is within ±0.7 %, inside the spread between rounds, with the same CPU and the same queries per request. The fixes in this release are on the live and realtime paths, not on page renders.
- The live forum bar costs nothing measurable on the forum page: no extra query (the forum token reads the node permissions the page has already loaded) and about 0.1 ms of CPU for signing the token.
- On this board the render cache brings the BB-code-heavy thread within 4 % of the plain one (277 vs 288 req/s).
- One round of the 1.2.5 home tier shows 16.3 queries per request and 477 req/s: XF's cron ran during that run. The other two rounds of the same arm show 12.2.

**Live load on the same host (1.2.5):** 100 members for 10 minutes: 76 HTTP members (about 9,700 requests: page views, 770 replies, 2,200 reactions, 70 new threads, 590 shouts) and 24 real browser tabs (12 watching the busy thread live, 6 on forum pages with the bar, 6 navigating through the SPA on desktop and phone). Request latency p50 22 ms, p99 61 ms, max 120 ms; peak load average 2.2; no XF errors. Every live thread viewer showed every new post in order, with no gaps or duplicates, until its page was full, then XF's "more posts" notice. No layout shift in any tab.

**JavaScript (minified, bytes):**

| File | 1.2.4 raw / gzip -9 / brotli 11 | 1.2.5 raw / gzip -9 / brotli 11 |
|---|---|---|
| spa.min.js | 41,388 / 14,544 / 13,179 | 41,464 / 14,578 / 13,199 |
| realtime.min.js | 67,896 / 23,068 / 20,439 | 70,852 / 24,061 / 21,369 |
| messenger.min.js | 41,127 / 12,275 / 10,977 | 41,801 / 12,437 / 11,125 |
| shoutbox.min.js | 55,249 / 15,696 / 14,141 | 55,547 / 15,816 / 14,249 |

realtime.min.js grows by 930 bytes brotli: the forum bar module (about two thirds) and the toast placement and reconnect fixes.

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
