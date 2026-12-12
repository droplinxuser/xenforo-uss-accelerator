# Changelog

## 1.2.7 (2026-12-12)

From a full audit of 1.2.6 (server core, realtime, shoutbox, the four scripts), each finding checked
against XenForo 2.3.14.

Removed:
- The Siropu Shoutbox importer (`php cmd.php uss-acc:shoutbox-import`). Its record of finished parts
  is deleted on upgrade.

Security and privacy:
- Live threads: a thread moved to another forum sends `thread_move`, and `thread_state` (hidden,
  deleted, merged) now does the same extra step: viewers' browsers re-check their token for the thread
  within a few seconds, so a member who may not see the new forum is dropped at once instead of
  receiving post signals, typing and presence until the token expired (up to 15 minutes). Moderated
  threads merged into another now signal their viewers too.
- Forum channels (live forum activity) no longer offer presence: nothing used it, and a token holder
  could list who had the forum's thread list open.
- "Seen" in direct messages is not shown for a member who hides their online status.
- The Centrifugo API URL may not carry `user:password@` (the `localhost` pin did not apply to it).

Fixes:
- SPA: the reply box no longer jumps after a page change. Froala fills its box a frame after the
  new page paints, so the box collapsed and grew back, and the page below it jumped about 80 px
  (CLS 0.025 per visit to a thread). The box is now held at its final height until the editor is ready.
- SPA: a shoutbox sync no longer empties the page cache and cancels hover prefetches: on any page with
  the shoutbox widget, Back went to the server every time.
- SPA: after a jump to a post ("Jump to new", a post link, Back/Forward to one), keyboard focus moves to
  the post, so Tab continues from there instead of the page top. A scroll-position restore stops when
  the reader drags the scrollbar (Firefox sends no mousedown for it).
- Messenger: a message, edit or reaction that arrived while a chat was opening is fetched once it opens
  (it stayed missing until the next event); a chat whose channel is first subscribed when it opens
  catches up once. Two refreshes of one conversation row can no longer land out of order. A missed
  catch-up of the member's own message (sent from another device) is retried. Closing a chat moves focus
  to its row; Back after starting a conversation from inside a chat returns to the list.
- Shoutbox: a sync reply that landed during an SPA page change no longer upsets the room's state (new
  shouts lost their "new" marker, ids were re-requested). The member's own shout from another device
  shows at once while this tab edits. A failed send keeps its text even if more was typed meanwhile.
  GIF "load more" retries after a failed request. Sidebar widgets ignore `#shout-<id>` links (the
  shoutbox page handles them). A reader scrolled up in a busy room keeps at most 60 aged-out shouts.
- Shoutbox: a temporary ban "until" a date lasts to the end of that day (it ended at midnight before).
  The prune page highlights the shoutbox navigation tab. Uninstall also removes prune moderator-log rows.
- Uninstall leaves nothing behind: the add-on's own clean-up no longer re-creates the render-cache
  epoch row it had just removed (pre-existing since 1.1.2).
- "Viewing now": the avatar row is updated by member instead of rebuilt (no flicker on busy threads).
- Upgrading from 1.1.x: post move and thread merge kept working only after the upgrade ran (the 1.1.x
  class names are back as empty shims).

Performance:
- Post bodies use the render cache only on thread pages and in live post fetches (now batched, one
  lookup); a new-posts widget, search or the approval queue paid one unbatched lookup per post and
  filled the cache with entries nobody read again.
- Shoutbox posts count against the per-member write cap (20 a minute, with edits and deletes;
  moderators exempt): with the flood check off or bypassed, posting was unbounded.
- Live post fetches on a busy thread: a viewer marked read within the last minute only moves the
  thread's own read row; core's forum-wide unread count runs at most once a minute per viewer.
- The shoutbox (page and widget) loads its 25 script phrases in one query instead of one each: the
  `shouts/` page runs 7 queries instead of 31, and serves 12 % more requests per second.
- Mention alerts: one permission query in all instead of one per mentioned member. The shoutbox cron
  writes the ban map only when it changed. One lazy query fewer per live direct-message read mark.
- A failed install now stops (the missing render-cache epoch made every request query the registry).
  The 1.2.3 prune permission step never overwrites an existing `prune` entry of any group or member.

## 1.2.6 (2026-12-12)

Messenger request cap (new option `ussAccMessengerPerMinute`, default 180):
- The Messenger's JSON requests (`messenger/list`, `messenger/<id>/chat`, `messenger/<id>/messages`)
  are now counted per member per minute, all tabs together, like the live routes. Before, they had
  no server-side cap: a script or a broken client could loop the list search (a text search) or the
  message reads (which write read marks) as fast as it liked. The full `messenger/` page is not
  counted. 0 turns the cap off.
- Normal use stays well under the default: browsers combine live events per second and only load
  for the visible tab.
- Over the cap the reply is HTTP 429 with `retry_after`. Background updates wait that long and then
  load, so nothing is lost; opening a chat shows XF's notice with the wait.
- Behaviour change on upgrade: the option is new and on by default. Set it to 0 to keep 1.2.5's
  unlimited Messenger requests.
- The live-updates cap's description no longer says its count is non-atomic (it has been atomic with
  SV RedisCache since 1.2.5), and both caps' descriptions say which requests each one covers.

Messenger first paint (found while testing the cap in a real browser; not new in 1.2.5):
- Opening `messenger/<id>/` directly painted the panes at a fallback height and resized them a
  moment later (the composer moved 59px on a desktop window). The height is now measured before the
  first paint.
- Sender names and day separators were added by the script after the first paint, so every bubble
  grew by a line. The server now renders them.
- The history was scrolled to the bottom before the composer was parsed, and while XF built the
  editor the composer was ~45px taller for a frame: the newest message could sit under the composer
  or drop out of view briefly. Both are fixed; the chat now stays pinned to its newest message in every
  frame, and the page shows no layout shift on desktop or phone.

## 1.2.5 (2026-12-12)

Live forum activity (new option `ussAccLiveForums`, off by default, so nothing changes on upgrade):
- On page 1 of a forum's thread list, members see a small bar at the top of the list when a post or
  thread becomes visible in that forum after the page loaded: "{count} new posts in this forum since
  you loaded this page" ("20+" past 20). Show reloads the page (through the SPA when it is on). The
  member's own posts are not counted.
- Nothing is fetched until the click: each new post adds one `forum` signal on the forum's channel to
  the Centrifugo batch call the post already makes.
- The forum channel token goes only to members who can view the forum and have its "View threads by
  others" and "View thread content" permissions; it is renewed through the token route (`forum_ids[]`)
  like thread tokens.
- The bar is XF's highlighted block row, grows from zero height instead of pushing the list down at
  once (no animation with reduced motion), and follows the style's colours, dark variations included.

Security:
- SPA: `<noscript>` elements are removed from a fetched page before it is used, which closes a
  mutation-XSS path through the parser.
- Live threads: a `page_last` anchor the member cannot see is answered like a missing post, so the
  live route no longer tells a hidden post from a deleted one.
- The realtime token route's rate limit counts atomically in Valkey/Redis (`INCR`), so a burst of
  parallel requests can no longer get past the per-minute cap.
- Shoutbox: the guest rate limit keys IPv6 addresses by their /64, so a guest cannot get a fresh
  limit by rotating through one network's addresses.

Fixes and performance:
- Shoutbox: a send retried after a network error carries the same id (`nonce`), so it can no longer
  post the shout twice. `/prune` writes a moderator log entry. GIFs in shouts added after the first
  render now pause off-screen like the others.
- Messenger: list and insert requests time out after 20 s instead of leaving the panel loading. At the
  subscription cap, conversations no longer on screen are dropped first, so new ones still go live.
- Realtime: the reconnect back-off resets only after a connection has stayed up for 60 s, so a
  flapping Centrifugo is not hammered. After a Centrifugo restart, background tabs spread their
  catch-up over 5 s; the tab in front still catches up at once. On threads with very large audiences
  the live-fetch spread grows with the audience (up to 8 s), so PHP sees about 150 fetches a second
  per event; small threads are unchanged.
- Live threads: marking alerts read is skipped when the member has none unread, and the thread read
  mark runs only when it moves forward, after the response.
- SPA: a page's own inline CSS is applied in the same frame as the page swap, so the old page never
  restyles for a frame. URLs carrying a CSRF token in either form (`_xfToken=` or `t=<time>,<hash>`)
  are never warmed or cached.
- Toasts: the glide of the other toasts when one arrives or leaves takes longer for longer distances,
  so a tall toast no longer makes the stack race.
- The Centrifugo API URL `http://localhost` is pinned to `127.0.0.1` (no resolver lookup, no
  surprise `::1`).

Build:
- The release zip is reproducible: sorted entries, fixed timestamps derived from `version_id` (or
  `SOURCE_DATE_EPOCH`), normalised modes. Two builds of the same tree have the same SHA-256.

## 1.2.4 (2026-12-03)

Shoutbox:
- The `/prune` confirmation uses XenForo's own overlay form now (block, confirm row, submit row and
  buttons) instead of the browser's native `confirm()` dialog. Cancel and Escape close it without
  deleting anything; Enter or Prune confirms. The overlay is keyboard accessible and inherits the
  active style and its light/dark variation.

## 1.2.3 (2026-12-03)

Shoutbox:
- Moderators can type `/prune` in the composer to delete every shout in the room. A confirmation
  dialog is shown first; the command is refused for everyone else and is not a plain shout for them.
  The new `prune` moderator permission is copied from the shoutbox `deleteAny` permission on upgrade,
  so existing moderators can use it immediately.
- The command clears every open shoutbox live through one coarse `shout_prune` signal; the old ids
  become a floor, so an in-flight sync cannot bring a pruned window back. Posting works normally
  afterwards.
- The deep-link/edit ring around a shout bubble uses the style's feature border colour; the deep-link
  highlight fades after 2.5 s, and a `#shout-<id>` link first puts the room in view before centring
  the target, instead of leaving the scroller above the viewport.

## 1.2.2 (2026-12-03)

From an in-depth UI, UX and performance pass on a production copy: five independent testers (shoutbox, Messenger,
SPA navigation, live threads and alerts, performance) on desktop and phone, light and dark, with every finding
reproduced by a second tester before it was fixed.

SPA navigation:
- Leaving a page with a tags or labels field no longer starts an endless loop of console errors (the token input is
  now torn down with the page).
- Memory: a page parsed in theme mode is released after use. A theme's audio player or video embeds kept a full copy
  of every visited page alive until the 50-navigation reload (about 130 MB after 46 navigations on the test board).
- XF handlers on pages that are swapped out (editor, draft autosave timer, horizontal scrollers, quote selection,
  multi-quote, lightbox) no longer leave window and document listeners or intervals behind.
- Shorter main-thread tasks per navigation on phones: the theme page parse and the swap run as separate tasks, and
  the section sub-navigation scroller is set up after the first paint instead of forcing an extra layout.
- Back and forward restore the exact scroll position even when the reader scrolled just before pressing Back.
- XFMG media thumbnails open through the SPA when the XFMG lightbox is off (previously always a full page load).
- The page heading that receives focus after a navigation (for screen readers) no longer shows a heavy focus box.

Shoutbox:
- Mention and emoji suggestions open above the composer when there is no room below, and stay inside the screen on
  phones.
- A member banned while the room is open sees the ban notice with its end date, and the room shrinks to fit it.
- The shoutbox page re-fits when content above it (ad slots, notices) changes height, also after SPA navigation.
- Image shouts show the time under the image instead of at its top corner.
- Editing a shout with a mention shows @name instead of BB code.
- Over the length limit the counter reads "N characters too many" and Send is disabled; on phones the counter sits on
  its own line.
- Keyboard users reach the composer in a few Tab presses; links inside a shout enter the tab order only when that
  shout is focused.
- The action pill no longer covers the time of the shout above.
- The empty-room message is centred; the bans page breadcrumb no longer repeats "Shoutbox".
- The ban overlay preselects a temporary ban until tomorrow instead of a permanent ban.
- A shout or edit that fails to send says so and keeps the text; "Connecting…" appears only for real connection
  trouble.
- The list no longer flashes the oldest shouts before jumping to the newest.
- Typing line for two or three members reads "A and B are typing..." / "A, B and C are typing...".
- Performance: new-shout fetches wait while no shoutbox is on screen, passive widgets spread their fetches wider, and
  sync requests read a lighter [id, ver] window index.
- Performance: the forum home's server time for the shoutbox widget (50 shouts) fell from about 22 ms to 9-10 ms.
  The hidden action pill is no longer rendered for every shout: each shout carries only the actions the visitor may
  take, and the controls are built from one copy per room the first time the pill opens (hover, focus, tap, Enter or
  F10); shouts the visitor has reacted to keep their server-rendered reaction trigger. Shout bodies use the BB code
  render cache (one batched fetch per room, with `ussAccRenderCache` on), and avatar and name link render once per
  author.

Moderator actions: editing or deleting another member's shout no longer fails with XenForo 2.3's
required `discussion_content_type` / `discussion_content_id` validation; the moderator log row now
names the shout itself as its discussion.

Messenger:
- On phones a long draft no longer pushes the Send button and "Enter to send" out of view: the editor stops at 150px
  and scrolls inside itself.
- A message you send from another device while this tab is scrolled up appears when you return to the bottom.
- Back no longer shows an old HTTP-cached copy (Messenger pages are sent no-store); a page restored from the SPA or
  back/forward cache refreshes edits and reactions on the newest messages.
- Search no longer shows an empty "More results" heading when the only match is already in the list.
- Larger touch targets for Like/Edit/Report and "Enter to send"; the back button no longer shows in the desktop
  two-pane view.
- Message actions and "Enter to send" are readable in dark styles.
- The composer no longer jumps in height while the editor loads; sending an empty message does nothing instead of
  opening an error overlay.
- On phones an open chat hides the breadcrumb and page title, giving the messages about 150px more height.
- The pane refits when an ad, a notice or the page header above it changes height.
- A conversation opens at the newest message without first showing the oldest ones.

Chat look (shoutbox and Messenger): better contrast for own-message time and "edited" in dark styles, and a softer,
more visible bubble edge.

Live threads, alerts and presence:
- Alerts that arrive together now stack (up to 3 toasts from one fetch) instead of showing one every 10 s and
  dropping those in between; the alerts fetch gap is now 5 s.
- No toast for a watched-thread reply or reaction about a post the page has just inserted live, also when alerts
  link the thread permalink (#post-N or /post-N).
- In dark variations the toast card has a visible edge, a lifted surface and a deeper shadow.
- Once the last page reaches the thread's page size, new replies are no longer added to it: XF's "Messages have been
  posted... View them?" notice links the next page, as on earlier pages.
- A "New replies below" button appears when a reply arrives below the part of the page you are reading.
- Activity block: no blank typing line under "Viewing now" and no blank viewers line above a lone typing line; once
  the last viewer leaves and the block is out of view, it gives its space back without moving what you are reading.
- A member who starts typing appears in "Viewing now" within about a second instead of after the next presence poll.
- The "New" (unread) marker stays on a post when a live edit or state change re-renders it.
- Typing: two and three names read "A and B are typing..." and "A, B and C are typing..." (new phrases).

## 1.2.1 (2026-12-03)

Fixes:
- **Shoutbox smilie and GIF menus unstyled on pages without an editor.** The menus reuse core's editor menu content
  (`menu--emoji`, `menu--gif`, `emojiList`), whose layout lives in core `editor.less`. Forum and widget pages
  without an editor never loaded it, so the smilies showed as a bulleted vertical list. The shoutbox composer
  now requires `editor.less`, so the menus take the core grid, sticky headers and any theme customisation.
- **Shoutbox smilie and GIF menus opened below the composer on phones**, under the theme's fixed bottom bar. XF
  places a menu from its height when it opens, which was the one-line "Loading" row; the placeholder now has the
  menu's full height (core's 250px scroller), so XF opens the menu above the composer when there is no room below.
- **A failed smilie or GIF menu load left "Loading" showing.** The reason (for example XF's "GIPHY integration is
  not currently available" when the server cannot reach GIPHY) now shows inside the menu, and the next open retries.
- **Shout action pill broke on short shouts.** The hover pill sat inside the bubble and took its width, so on a
  short shout the reaction link's "Like" label wrapped one letter per line and stretched every button. The pill is
  now sized by its icons, its buttons are centred on one line, the reaction link is icon-only like the other actions
  (its name stays for screen readers), and on touch screens it has the same 36px tap target.
- **Messenger send button was an oval.** As an `xf:button` it also carried core's primary button rules, whose 80px
  minimum width outranked the chat style; the send button is a 40px circle again, with the icon centred (the
  button's empty screen-reader label no longer takes a grid row below it).

## 1.2.0 (2026-12-03)

Native shoutbox (new; DESIGN.md C3):
- One public chat room, shown by the new "Shoutbox" widget (any widget position, or a page node with
  `<xf:widget key="…" />`) and as a full page at `shouts/` (navigation tab "Shoutbox"). Off with
  `ussAccShoutbox`; a widget hides itself on the full page.
- Members post short messages with bold, italic, underline, strike, links, images, GIFs (the editor's
  GIPHY search, when GIPHY is enabled), smilies, emoji and @mentions. Only those BB codes are kept when a
  shout is saved, and any other tag in an older or imported shout is shown as text. Links are never
  unfurled or embedded. Length limit (`ussAccShoutboxMaxLength`, 280), flood check
  (`ussAccShoutboxFlood`, 5 s), core censoring and spam checks apply.
- Edit and delete own shouts (optional time window, `ussAccShoutboxEditWindow`), moderators edit and delete
  any. Deletes are permanent; a moderator's edit or delete of another member's shout is written to the
  moderator log.
- Likes use XenForo reactions (reaction list, alert with opt-out); they never change a member's reaction
  score. Mentions send an alert (opt-out under alert preferences). Shouts are reported through the report
  centre.
- Shoutbox bans by moderators (`shouts/<id>/ban`, permanent or until a date, with a reason; the list and
  lifting at `shouts/bans`). Administrators, moderators and staff cannot be banned. A banned member sees a
  notice instead of the shoutbox and is disconnected from its live channel at once.
- New permission group "Shoutbox permissions" (view, post, edit own, delete own, react; moderators: edit
  any, delete any, ban). Install and upgrade copy them from the matching forum and general permissions once,
  then remove guest access: guests see nothing unless an administrator grants them "View". Guests who may
  view read by polling only.
- Live over the existing Centrifugo connection (`ussAccShoutboxLive`): the channel carries ids only and each
  browser fetches the shouts with its own session through one endpoint, `POST shouts/sync`. That endpoint
  also serves polling (`ussAccShoutboxPoll`, 10 s) when realtime is off or the socket is down, and answers
  "nothing changed" from one cache read. Any sync heals missed edits, deletes, reactions and purges.
  "Name is typing…" uses the existing typing channels; presence is always off in the shoutbox. Polling
  pauses after 10 idle minutes.
- The newest `ussAccShoutboxDisplay` shouts (50) are shown. A cron entry every 15 minutes removes shouts
  older than `ussAccShoutboxMaxAge` hours (48) and beyond the newest `ussAccShoutboxKeep` (500), and lifts
  expired bans.
- Keyboard: Enter sends, Shift+Enter adds a line, Esc cancels an edit, Arrow Up in an empty box edits your
  last shout, arrow keys move between shouts. Deep links `shouts/#shout-<id>`. Screen readers hear new
  shouts through one polite status region.
- New tables `xf_uss_acc_shout` and `xf_uss_acc_shout_ban`, content type `uss_acc_shout`; uninstall
  removes both with their reactions, alerts, reports and moderator log entries.

Telegram-style chat look (shoutbox and Messenger; DESIGN.md C4):
- One shared stylesheet, `uss_acc_chat.less`, styles both the shoutbox and the Messenger: bubbles with a
  tail, own messages at the inline end in the style's accent colours, others in the alternate content
  colours, messages grouped by sender (name at the top of a group, avatar at its bottom, tight inner
  corners), time and "edited" in small muted text inside the bubble, sticky date pills ("Today",
  "Yesterday", date), a round jump-to-bottom button with an unread count, a pill composer with a round send
  button, and a short arrival animation (none under reduced motion).
- Colours, fonts and sizes come from style properties, so custom styles and dark variations restyle it;
  logical properties mirror it in RTL.
- The Messenger keeps its markup contract and behaviour: only classes were added, its own bubble, day,
  jump and grouping rules moved into the shared stylesheet, the send button is now a round icon button,
  and new messages get the shared arrival animation (history pages loaded upward do not).

Siropu Shoutbox import:
- `php cmd.php uss-acc:shoutbox-import` copies, from an installed Siropu Shoutbox 2.x, the newest shouts of
  its public room (within the retention options), its active bans, its permissions (view, use → post,
  edit/delete own and any, like → react, ban) and its widgets (same keys and positions, so page nodes keep
  working). Each part runs once; `--dry-run` only counts, `--no-shouts`, `--no-bans`, `--no-permissions`
  and `--no-widgets` skip a part, `--force=<part>` runs a part again. Shouts are imported only into an
  empty shoutbox. Does nothing when Siropu's tables are absent; never loads Siropu code.

Compatibility with other add-ons and styles (each fix is inert without that product):
- [XenConcept] Hide BBCode: `xf/action.js` is loaded before its `check-reaction.js`, which extends
  `XF.Reaction` and threw "Cannot read properties of undefined (reading 'prototype')" for members who
  cannot react.
- Styles with cross-document view transitions (`@view-transition { navigation: auto; }`): the transition is
  switched off for navigations to feeds, attachments, media and downloads, which Chromium aborts with an
  InvalidStateError page error. The inline script carries `data-cfasync="false"` when Rocket Loader is off.
- XenFocus: the sticky navigation bar no longer grows by 4px when it sticks, which moved the whole page
  (new `uss_acc_compat.less`).

GUI fixes:
- SPA: a page's inline CSS (`<xf:css>` blocks in the head) no longer stays active after navigating away.
  Before this, visiting a page node with inline CSS hid thread bylines, bookmark links and share buttons on
  every later page, and the blocks piled up with each visit.
- SPA: Back near the end of a thread returns to the saved post again instead of about 42px off, when ads or
  widgets above open during the restore.
- Live toasts no longer cover the quick reply, the Messenger composer, the focused field or a style's bottom
  navigation bar. They step aside when there is no clear spot and follow scrolling without lagging.
- Messenger: opening a chat no longer flashes the global loading bar; it shows only after a delay.

XenForo 2.3 standards:
- Built-in functions imported with `use function`, `foreach (... AS ...)`, `::class` identifiers.
- The Post Mover and Thread Merger extensions renamed to MoverService / MergerService, after the classes
  they extend, and marked `#[\Override]`.
- Cache access through the PSR-6 adapter used by XF 2.3 core.
- "Conversation" wording replaced with "direct message" in phrases.
- Typing names joined with the language's comma separator; core's `close` phrase reused.
- Buttons use `<xf:button>`; attribute phrases pass through `|for_attr`.
- Messenger teardown reads the stored editor handler instead of `XF.Element.getHandler()`, which could
  initialise an editor on a pane being removed.
- addon.json icon set.

## 1.1.3 (2026-12-03)

Realtime privacy and permissions:
- Typing tokens (the only channels browsers may publish to) are issued only to members who may reply:
  not in a locked thread, under a reply ban, without reply permission or in a closed conversation.
  Those members no longer see typing indicators there either.
- `post_edit` and `dm_edit` signals no longer carry the editor's user id, so subscribers cannot tell
  which member or moderator edited a post (including silent edits). The tab that saved an edit still
  skips its own signal.
- `post_state` signals no longer carry the new state, so subscribers cannot tell a soft delete, a hard
  delete and a move to the approval queue apart. Each viewer's outcome still comes from the
  single-post route under their own permissions.
- Logging out disconnects the member's realtime connections (code 4000). Other tabs in the same
  browser stop instead of staying connected as that member until the token expired; the member's
  other logged-in devices reconnect with fresh tokens. Logging out of the Admin CP does not.

Realtime coverage:
- An older post that is approved or undeleted now appears live for viewers who never had it on their
  page: the live page fetches it by id when it falls between the posts shown and places it in id order.
  Previously it was dropped as older than the newest post shown and appeared only after a reload.
- Permanently deleting a soft-deleted post now signals the thread, so viewers who see deleted posts
  drop the stale placeholder.
- A live thread page or conversation catches up by id whenever it may have missed events: after its
  first subscription (replies posted between the page render and the subscribe were lost), on a
  back/forward page restored from the SPA cache, after a reconnect, and when its channel alone was
  resubscribed on a live connection (expired or refused subscription token). It lists the ids from
  60 s before the newest post or message shown and renders the ones it lacks. New after mode on
  `uss-acc/live/post` (`thread_id` + `after_date` + `after_id`); `uss-acc/live/dm-message`'s after mode
  now returns a `next` cursor. When the channel is held within 5 s of the render, the first-subscribe
  catch-up waits for the page's first live event and replaces that event's fetch, so a quiet page
  costs no extra request; a reply committed in those seconds with no later event stays hidden until
  the next event, reconnect or reload.
- A reply or message whose request ran long and committed after a newer-dated one is no longer
  dropped as older than the newest one shown: live pages de-duplicate by id and place it by id.
- A catch-up reply that arrives after a live insert has moved the last date is merged instead of
  discarded.
- The Messenger re-fetches the open chat when its channel is resubscribed on a live connection.
- Moving posts signals both threads: the moved posts fade out of the old thread's pages and are
  inserted on the target thread's live pages. A move of more than 20 posts signals each old thread
  once (`thread_state`) and leaves the target thread to the next load. Deleting, hiding or merging a thread signals it once
  (`thread_state`), and its open live pages re-check the posts they show. New class extensions:
  `XF\Entity\Thread`, `XF\Service\Post\MoverService`, `XF\Service\Thread\MergerService`.
- Badge count pushes carry the time the server read them (`at`), and the browser ignores one older
  than a push it already applied, so a late push can no longer overwrite a newer badge number.
- Live re-renders no longer overlap. A post re-render run, a conversation message re-render and the
  Messenger's message refresh each wait for the previous request to be answered, so a slower, older
  answer can no longer overwrite a newer one (a removed reaction coming back, an undeleted post fading
  out again). Changes that arrive meanwhile are fetched afterwards.
- An edit, reaction or delete signalled while its post or message is still being fetched for a live
  insert is applied once it is on the page, instead of being dropped and leaving the pre-change copy.
- Updates for a post or message the member has open in the editor are held until the editor closes
  (saved or cancelled) instead of being dropped, so a cancelled edit no longer shows stale content.
  Reaction bars still update under an open editor, and a `gone` answer no longer removes an open
  editor. The hold is checked locally and spends no fetch budget.
- An edit the server rejects no longer marks the post as this tab's own edit, so the member's next
  edit of that post from another tab or device still shows here; an accepted save keeps the mark
  only 3 s after its reply.
- A quick reply (thread or conversation) whose answer lists a post or message that a live fetch
  already inserted while the reply was in flight no longer adds a second copy of it. Previously only
  the opposite order was de-duplicated.
- A conversation message that arrives late (a fetch waiting out a 429, the own-message fallback,
  catch-up ids) is placed before the first newer message, as posts already were, instead of at the end.
- A live reaction re-render also updates the viewer's own React button, so after reacting in another
  tab or on another device a click no longer toggles the reaction the wrong way.

- Moderators who can see deleted posts get the deleted-post placeholder live when a post is
  soft-deleted, as a fresh page shows it. Before, the live update put the full post back. Placeholders
  rendered with the page are now found by later live updates (undelete, permanent delete) too.
- A post removed while its author has it open in quick edit keeps the editor and its text, shows a
  notice that the post was removed, and holds back Save, which could only fail with a "post not found"
  error. When the editor closes the post fades out as for other viewers.

Realtime layout:
- Browser scroll anchoring is always switched back on after a live change. Two changes in the same
  frame (several posts removed at once, a message and its "Seen" mark) could leave it off for the rest
  of the visit, so later image loads or expanded content above the viewport moved the page.
- A quick-edit form the member is typing in stays still while posts arrive, change or go around it,
  instead of moving with the earlier posts in chat mode.
- The "Seen" mark in a conversation no longer pushes the reply form down while the member types or
  reads at the end.
- Images and embeds that finish loading after a live insert or re-render no longer push the quick
  reply down for a reader at the end (compensated for 5 s while it is in view; a scroll by the member
  is never undone).
- Replaced and removed live posts and messages are released (handler entries, tooltips) when the SPA
  is on, so a busy page no longer keeps every old render, and a tooltip open on a replaced post closes.
- An update to a post or message with an open menu ("...", Share, moderator tools) waits until the
  menu closes, as for an open editor. A full re-render keeps the quotes and spoilers the viewer
  expanded and ignored content they revealed.

Realtime transport:
- A connection that stops receiving frames is dropped at once instead of waiting for the browser's
  close handshake (up to 60 s on a dead link), so the page stops showing as live and reconnects sooner.
- A connection that never finishes opening (blackholed network, unanswered upgrade) is given up after
  about 20 s instead of the browser's own timeout of up to several minutes. Coming back online drops
  a connection still opening on the old network path.
- `navigator.onLine === false` no longer stops realtime for the life of the page: the client waits
  one 30 s round, then tries anyway. The `online` event still reconnects at once.
- Switching back to a tab cuts a long reconnect or token backoff short (at most once per 30 s, and
  only when more than 15 s are left). Follower heartbeats do not, so the backoff still holds while
  the server keeps failing.
- After an ordinary reconnect the badge counts are re-read with one token request, spread over 1-21 s.
  Counts pushes sent while disconnected were lost, so badges stayed stale on pages without live
  threads or messages.
- A subscription token refresh that Centrifugo refuses with a non-temporary error no longer repeats
  the token request every 5 s until the subscription expires.

Messenger and conversations:
- A message the member sends from another tab or device while the open chat is fetching no longer
  stays missing: the running fetch runs one more round instead of ignoring the signal.
- After a reconnect the open chat catches up once its conversation channel is subscribed again, so a
  message sent between the catch-up and the resubscribe is no longer lost.
- Opening a chat that is replaced by another click, a back/forward step or a close while its editor
  files load no longer mounts over the newer chat (wrong conversation, a pane stuck loading, leaked
  listeners).
- A reply the server rejects after the member has switched to another chat is saved as that
  conversation's draft instead of being lost with the replaced composer.
- On live conversation pages, a failed catch-up (network error, expired CSRF token) is retried on the
  next reconnect, and a "gone" answer stops catch-up for that conversation page only. Before, either
  turned off conversation catch-up for every later page of the SPA session.

SPA:
- The auto-click of a page's `[data-load-auto-click]` element is tied to the page that scheduled it:
  the element is taken at swap time, as XF core does, and clicked 100 ms later only if that page is
  still shown. A newer page swapped in within those 100 ms no longer has its element clicked twice.
- A view transition that the browser skips or aborts (invalid state, hidden document) no longer
  surfaces as an unhandled `InvalidStateError`; the page still swaps, without the animation.
- Logging out now sends `Clear-Site-Data: "prefetchCache", "prerenderCache"`. XF 2.3 leaves the
  session not started after a logout, which the check skipped, so prefetches made as the member
  could survive the logout. The value is merged with XF's own `"cache"` instead of replacing it.

- Back/forward on thread and forum lists restores to the row that was at the top, so an ad slot or
  widget above the list with another height on return no longer shifts the position. A refetched list
  that has reordered is followed only within one screen of the saved position.
- Pages left by SPA navigation switch off the Siropu Shoutbox widget's refresh interval and timers,
  which otherwise threw "Cannot read properties of null (reading 'offsetHeight')" after the old page
  was released, and kept polling.

Live alert toasts:
- Compact card: the Close button and its footer bar are gone; a small × sits in the top corner
  (a 40 px tap target on touch screens). The footer appears only for the desktop-notification offer.
- Rounded corners, hairline border, soft layered shadow and a frosted background where supported,
  in place of the style's thick top bar. Colours still come from the style's properties.

## 1.1.2 (2026-12-03)

Owner-approved changes from the 1.1.0 audit. Some change defaults or upgrade behaviour; read the
upgrade notes first.

**Upgrade notes:**
- **Centrifugo API URL.** The default `ussAccRealtimeApiUrl` is now `http://127.0.0.1:8001/api`,
  Centrifugo's internal port; the WebSocket stays on `127.0.0.1:8000`. This is ubuntu-setup-script's
  `--centrifugo` layout, and `centrifugo/config.json.example` now sets `http_server.internal_address`
  / `internal_port`. Upgrading keeps the saved URL, and a URL in `src/config.php` still wins. If your
  Centrifugo serves the API on :8000 (the old example), keep the old URL, or add the internal port,
  restart Centrifugo and then change the URL.
- **HMAC secret.** A token secret shorter than 32 characters now counts as unset, from the option or
  from `config.php`. Realtime stays off until the secret is replaced in both Centrifugo
  (`client.token.hmac_secret_key`) and the board. The option refuses 1-31 characters on save.
- **Centrifugo message size.** Once pages from before the upgrade have aged out (one connection-token
  lifetime, 1 h by default), set `"websocket": { "message_size_limit": 16384 }` as in the example
  config.

Realtime security:
- A member who is banned, disabled, rejected or deleted is disconnected from Centrifugo at once, in
  every open tab, and is not reconnected (server API `disconnect`, code 4500); their pages get no
  connection token until the ban or state is lifted. Before, they stayed connected until their
  tokens expired.
- A member whose user groups or permission combination change is disconnected with code 4000. The
  client then fetches a fresh connection token and fresh tokens for every open thread and
  conversation before reconnecting, so channels they can no longer view are dropped.
- Subscription tokens for threads and direct messages last at most 15 minutes.
  `ussAccRealtimeTokenTtl` still sets the connection-token lifetime (id, default and range unchanged).
- The server error log says why realtime is off when the secret is too short, at most once an hour.

Realtime client:
- Each token is renewed 10% of its own lifetime before it expires.
- One token request renews up to 20 threads and 50 conversations, counted by id (a channel and its
  typing twin share one entry).
- Long command batches go out as frames of at most 8000 characters, under the 16 KB frame limit.

Render cache and SPA:
- The render-cache epoch and the SPA frame-region data have their own data-registry entries
  (`ussAccRenderEpoch`, `ussAccFrameRegion`), preloaded with `app_registry_preload`. Before, both
  lived in XenForo's shared simple cache, where a concurrent whole-blob write could roll the epoch
  back and serve stale post HTML, and public requests could overwrite other add-ons' values. The
  upgrade removes the old entries; uninstall removes the new ones. While no epoch is stored, post
  HTML is rendered normally and not cached.
- Markup that another add-on's or an admin's template modification adds inside the PAGE_CONTAINER
  body region no longer vanishes after an SPA navigation. The theme-mode check replays those
  modifications before it compares the region, also on styles that use the master PAGE_CONTAINER; a
  style where they change the region switches to theme mode. Every style re-runs the check once.
- Class extensions now run with `execute_order` 1 (was 10), next to core. Add-ons that extend the
  same methods wrap USS and always run; before, the activity throttle, session elision, the emoji
  fast path and render-cache hits could skip an add-on that sorted below USS. Render-cache hits hold
  core's BB code HTML only, so add-ons that wrap `fnBbCode` post-process every request.

Activity:
- The session-activity write interval is capped at a tenth of XenForo's "Online status timeout"
  (90 s with the default 15 minutes), so active members never show as offline. `ussAccActivityInterval`
  keeps its id, range and default.

Docs:
- `ussAccLiveFetchPerMinute` counts the live thread, direct-message and alert fetches
  (`uss-acc/live/*`); the Messenger's own requests are not counted. README, DESIGN and the option
  description now say so.

## 1.1.1 (2026-12-03)

Fixes from a full audit of 1.1.0 and from a 12-member live load test on one thread (replies, edits,
reactions, unreactions, deletes and direct messages at the same time, with browser observers).
Option ids, defaults and routes are unchanged.

**Upgrade step (Centrifugo):** typing indicators now use their own namespace. Add
`<prefix>_typing` (`xf_typing` by default) with `allow_publish_for_subscriber: true` and
`publication_data_format: "json_object"`, and set `allow_publish_for_subscriber: false` on the main
`<prefix>` namespace (see `centrifugo/config.json.example`). Until the new namespace exists, typing
is off and everything else keeps working.

Realtime security:
- Browsers publish only to the typing namespace. The thread, direct-message and personal channels
  carry the board's events only; Centrifugo refuses any client publish there, so a member can no
  longer send anything to the other viewers of a thread except "is typing". Each thread and
  conversation token now comes with a token for its typing channel.

Build:
- Releases are built with XenForo's own `php cmd.php xf-addon:build-release`.
  `tools/build-xf-addon.sh` runs the pre-flight checks, then drives the builder on a
  development-mode install (`XF_DEV_ROOT`). The archive is now `USS-Accelerator-<version>.zip`,
  XenForo's name for it. `_data` is in the order XenForo exports it. `--check` runs the pre-flight
  checks only.
- `.min.js` files name the pinned terser version (5.51.2) and the sha256 of both the source and the
  minified body. The build refuses a stale or hand-edited file.
- The build script no longer waits on standard input when it runs over ssh.

Motion and layout stability:
- Live posts, messages, the Activity block and the Messenger fade with opacity and a 4 px rise over
  200 ms, instead of XF's 400 ms height animation. With `prefers-reduced-motion` there is no motion.
- The reader's position is kept when posts, edits or reactions arrive above them, in threads and in
  the Messenger. Rows for viewers and typing keep their space, so the quick reply no longer jumps.
- SPA navigation places the scroll position as soon as the page is swapped in. Back over a `#hash`
  link restores the right position.
- A reader at the end of a thread or conversation keeps the quick reply where it is: new posts,
  reactions, edits and removals change the page above it and earlier posts move up, as in a chat. Readers further up keep the post they read in
  place, measured below the style's sticky header, so a reactions bar appearing on the post above
  no longer pushes the page down.
- The Activity block keeps its place once it has shown on a page and fades out when empty.
- Alert toasts move clear of a sticky header with a transform, so they slide instead of jumping.
  Toasts that close or are pushed out of the stack slide the others into place. A toast moves out of
  the way when a live change moves the quick reply's buttons under it.
- A toast shows only the alert it was raised for, never an older unread one.
- The first toast no longer slides up from the bottom of the window across the quick reply's
  buttons. An empty stack takes its place at once and only the toast's own small rise animates.
- The header and navigation are left out of the view transition between pages.

Live threads and direct messages:
- New posts are rendered through `uss-acc/live/post` with the page's `thread_id`. The thread is
  marked read up to the newest rendered post, as core's new-posts did.
- Live posts are added only on the last page of a thread or conversation. Earlier pages show the
  "new messages" notice. Before, any page that showed the newest post counted as the last one.
- A member's own edit made in another tab or on another device now shows live. Only the tab that
  saved it skips the update.
- The alert toast fetch shares the per-minute budget with the live thread and DM fetches, as the
  server already counts them together. When the budget is used up or the server answers 429, the
  toast waits instead of being dropped. Live fetches are spaced slightly wider than the limit, and
  the client stops two requests short of the server's cap.
- A quick reply sent while more than three posts were waiting (for example during a 429 pause) no
  longer leaves XenForo's "There are more posts to display" notice between posts. The live queue
  brings the skipped posts instead, or the notice goes at the end.
- A post that arrives late goes before any newer post already on the page, so posts stay in order.
- Read marking (A2) is synchronous again; only the view counter is deferred.
- A 429 reply is honoured: the tab waits for `retry_after` instead of retrying straight away.
- Typing events from one member are merged within 2 s.
- Presence polls the viewer count each round and asks for the full list only for small audiences.
- Members who hide their online status are now left out of presence by Centrifugo itself, not only
  by the browser, so they cannot be read from the raw presence list. With `ussAccLivePresence` off,
  nobody is added to presence.
- A channel that the server unsubscribes is not re-joined with the old token after a reconnect.
- Post state and reaction events are sent only for visible posts.
- Deleting a whole conversation (including by the spam cleaner) updates the participants' counts
  (new `XF\Entity\ConversationMaster` extension).
- Opening a direct message that was read elsewhere catches up correctly (`mark_read` replies).

SPA:
- The add-on's own background POSTs (token refresh, live renders) no longer clear the SPA page cache.
- The planned full load after `ussAccSpaReloadAfter` navigations no longer happens on Back or
  Forward, which lost the saved scroll position; the next link click does it.
- Checking for a changed visitor after a restore uses XF's keep-alive instead of a full page request.
- Removed elements release their editors and handlers, so long SPA sessions do not grow.
- Form submits keep the clicked button's name and value. Form actions are read from the attribute,
  so a field named `action` no longer breaks the submit.
- New `XF.UssAcc.Spa.replaceUrl()` and `setCurrentUrl()`. Removed `isEnabled`, `canHandle` and
  `clearCache`; `go` now checks the URL first.

Messenger:
- Enter-to-send works while XF's form script is still loading.
- Back after leaving the Messenger by an SPA link no longer reloads the page.
- Online dots turn off when a member leaves, and day separators are not announced again.
- Phrases with HTML entities show correctly. The height follows the on-screen keyboard.
- Message actions (Like, Edit, Report) line up on one baseline, avatars align with the bottom of
  their bubble, and the compose button matches the search field's height.
- Group conversations show two overlapping avatars in a fixed box, in the list and in the chat
  header. Participant names use the language's list separator.
- List rows show the short date ("14m") that XF keeps current.

Render cache:
- Only the board URL's host is cached. A request with any other Host header (an alias, an IP, a
  random value) renders normally without the cache, so it cannot fill the store shared with
  sessions with entries nobody reads again.
- One key path for posts and direct messages; route and route-filter changes bump the epoch.
- A lookup slower than 250 ms turns the cache off for the rest of the request.
- Two epoch bumps in the same second no longer collide.

Removed 1.0.x compatibility code in the JavaScript and PHP.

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
