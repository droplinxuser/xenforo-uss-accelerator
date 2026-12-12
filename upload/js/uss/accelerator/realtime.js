/*
 * USS Accelerator - realtime (Feature C) and live threads / direct messages / notifications (C2, 1.1.0)
 *
 * Minimal Centrifugo v6 bidirectional JSON-protocol client over WebSocket (no centrifuge-js):
 *   connect with a JWT whose `channels` claim subscribes the member to the personal channel server-side
 *   (the client never subscribes to it itself), subscribe to thread / dm / shout channels with
 *   subscription tokens, refresh/sub_refresh before expiry, reconnect with exponential backoff and
 *   full jitter.  Channel kinds: '<prefix>:thread_<id>', '<prefix>:dm_<id>', '<prefix>:shout_<id>'
 *   (the shoutbox room, 1.2.0; only through XF.UssAcc.Realtime.subscribe(), never a page marker),
 *   '<prefix>:forum_<node id>' (live forum activity, 1.2.5; no typing twin).
 *
 * One socket per browser: the tab that holds the navigator.locks lock is the leader.  Other tabs tell
 * it which channels they need (XF.CrossTab) and receive every publication back the same way, so the
 * XF.UssAcc.Realtime API delivers events in every tab.  Presence and typing publishes of a follower go
 * to the leader as small cross-tab requests.  Badge counts go through XF.updateVisitorCounts(counts,
 * true), which already fans out to every tab.  Without navigator.locks (insecure context, old browser)
 * every tab runs its own socket.
 *
 * Lifecycle (DESIGN.md B3.17):
 *   - bfcache: on pagehide with persisted the socket closes and the lock (or the queued lock request)
 *     is given up, so the page stays bfcache-eligible and another tab takes over; on pageshow with
 *     persisted the tab rejoins as a follower.  A restore after more than 60 s also calls
 *     XF.KeepAlive.refresh() (CSRF token + XF's own "active user changed" check).
 *   - idle: when every tab of this member has been hidden for 30 minutes the leader closes the socket
 *     and stops refreshing tokens (no PHP work for nobody); the first tab to become visible wakes it.
 *     A wake fetches a fresh token first, and XF applies the visitor counts in that reply, which
 *     catches up the badges missed while disconnected.
 *   - identity: every connection token's `sub` must equal XF.config.userId, otherwise the client stops
 *     and shows XF's "active user changed" message.
 *   - pages: at most one thread, one dm and one forum channel per page (markers); `uss-acc:navigated`
 *     (SPA) rescans them, so a channel the next page keeps stays subscribed.  Channels taken through
 *     XF.UssAcc.Realtime.subscribe() (the Messenger) stay until .unsubscribe().
 *   - tokens: a connect renews every stale thread / dm / shout / forum token in the same token request; an
 *     expired subscription (109 / 2501) is renewed once at once, then with the token backoff.  A
 *     channel the token endpoint no longer returns is revoked in every tab: older page tokens for it
 *     are ignored, and API listeners get a 'revoked' event ({t:'revoked'}, meta.channel = that channel).
 *
 * Trust: browsers publish only to the typing namespace '<prefix>_typing' (allow_publish_for_subscriber
 * there and nowhere else; each thread / dm / shout channel has a typing twin with its own subscription
 * token).
 * Publications WITH Centrifugo client info are honoured only on those typing channels and only as
 * {t:'typing'}; the sender identity is taken from that signed info (connection token claim `info` =
 * {u, n, a}), never from the data.  Every other event type is honoured only from publications WITHOUT
 * client info (the server API) on the thread / dm / shout / personal channels.  No typing namespace in the
 * config (cfg.live.tns) = typing is off.
 *
 * Live UI (C2): events are signals; HTML is always fetched from XenForo with the viewer's own session,
 * from visible tabs only, coalesced per key, 50 ms after the event (jitter only for audiences over 25),
 * batched (posts), paced past half the per-minute cap.
 *
 * Members only: XF.config.ussAccRt is rendered only for $xf.visitor.user_id.
 */
((window, document) =>
{
	'use strict'

	if (!window.XF)
	{
		return
	}

	XF.UssAcc = XF.UssAcc || {}
	if (XF.UssAcc.Realtime)
	{
		return // loaded twice (different script URL): keep the first instance
	}

	const MARKER = '[data-uss-rt-channel][data-uss-rt-token]'
	const EV_WANT = 'ussAccRtWant'
	const EV_HELLO = 'ussAccRtHello'
	const EV_PUB = 'ussAccRtPub'
	const EV_REVOKE = 'ussAccRtRevoke'
	const EV_RPC = 'ussAccRtRpc'
	const EV_RPC_R = 'ussAccRtRpcR'
	const EV_STATE = 'ussAccRtState'
	const EV_ALERT = 'ussAccRtAlert'
	const EV_STOP = 'ussAccRtStop'
	const MAX_TOKEN_CHANNELS = 20 // RealtimeController::MAX_THREADS: thread ids per token request
	const MAX_TOKEN_DMS = 50 // RealtimeController::MAX_DMS: dm ids per token request
	const MAX_TOKEN_SHOUTS = 1 // RealtimeController: only ShoutRepository::ROOM_ID is honoured in shout_ids
	const MAX_TOKEN_FORUMS = 5 // RealtimeController::MAX_FORUMS: forum (node) ids per token request
	const FORUM_COUNT_MAX = 20 // the live forum activity bar shows "20+" past this
	const SUB_TOKEN_TTL_S = 900 // Config::SUB_TOKEN_TTL_MAX: no subscription token lives longer
	const MAX_FRAME_CHARS = 8000 // one outgoing frame; Centrifugo websocket.message_size_limit is 16384
	const DISCONNECT_RECHECK = 4000 // Publisher::DISCONNECT_RECHECK: permissions changed, new tokens first
	const DISCONNECT_REVOKED = 4500 // Publisher::DISCONNECT_REVOKED: banned / disabled / deleted, stop all tabs
	const THREAD_TOKEN_LEAD_S = 60 // a channel token closer than this to exp is renewed before subscribing
	const HEARTBEAT_MS = 60000
	const OWNER_TTL_MS = 150000
	const BACKOFF_BASE_MS = 1000
	const BACKOFF_CAP_MS = 30000
	const STABLE_MS = 60000 // a connection that lasts this long resets the backoff
	const CATCHUP_SPREAD_MS = 5000 // catch-ups after a reconnect start within this window
	const TOAST_SWITCH_MS = 300 // a toast stack changing its free run beside a composer glides this long (@ussAcc-slide + a frame or two)
	const TOKEN_BACKOFF_BASE_MS = 15000
	const TOKEN_BACKOFF_CAP_MS = 600000
	const IDLE_MS = 30 * 60 * 1000 // every tab hidden this long: close the socket
	const RESTORE_KEEPALIVE_MS = 60000 // bfcache restore after this long hidden: XF.KeepAlive.refresh()
	const SUB_WAIT_MS = 20000 // subscribe() promise: false after this long without a subscription
	const RPC_TIMEOUT_MS = 5000
	const TYPING_SEND_MS = 4000 // at most one typing publish per channel per 4 s
	const TYPING_SHOW_MS = 6000 // a typing indicator expires 6 s after the last event
	// typing received from one member on one channel more often than this is dropped before it is
	// delivered or relayed to the other tabs (the sender throttle is 4 s, the display lasts 6 s)
	const TYPING_RECV_MS = 2000
	const RECHECK_SPREAD_MS = 4000 // thread_state / thread_move -> token re-check after a random 0..4 s
	const PRESENCE_POLL_MS = 20000
	// presence: counts (presence_stats) every round; the full list only for an audience up to this size
	const PRESENCE_LIST_MAX = 50
	const PRESENCE_POLL_MAX_MS = 300000 // big audiences poll less often, up to this
	// Live fetch scheduling: a short window merges one write's burst of events (post + counts, an edit and
	// its reaction); jitter only spreads a crowd, so it scales with the audience seen in presence.
	const LIVE_COALESCE_MS = 50
	const LIVE_JITTER_MS = 1500 // reached at LIVE_JITTER_FREE + 75 viewers; larger crowds: LIVE_FETCH_RATE
	const LIVE_JITTER_FREE = 25 // viewers who may fetch at once with no spreading
	const LIVE_JITTER_UNKNOWN_MS = 300 // audience size unknown (presence off, or no answer yet)
	const LIVE_FETCH_RATE = 150 // live fetches a second per event the jitter aims at for a big audience
	const LIVE_JITTER_CAP_MS = 8000 // jitter ceiling at any audience size
	const LIVE_POSTS_MAX = 20 // posts re-rendered per uss-acc/live/post request (server cap too)
	const DM_AFTER_MAX = 20 // message ids per DM catch-up reply (LiveController::DM_AFTER_MAX)
	// post_date / message_date are the request START (XF::$time), but events go out in COMMIT order: a
	// reply whose request ran long can commit after a newer-dated one was shown.  A catch-up asks from
	// this long before the newest date shown and skips the ids already on the page.
	const LATE_COMMIT_SLACK_S = 60
	// a page-load catch-up whose channel is held within this long of the render is folded into the
	// next live event (runCatchUpWhenHeld)
	const CATCHUP_FRESH_MS = 5000
	// a thread catch-up that finds more posts than this missing shows XF's notice instead of inserting them
	const CATCHUP_POSTS_MAX = 60
	const LIVE_FADE_MS = 200 // live insert / removal fades: opacity only
	const LIVE_GROW_MS = 5000 // after a live insert or re-render: late growth (images, embeds) keeps the pin still
	// a live update for a message the member has open in an editor waits; checked this often for the close
	const EDIT_HOLD_MS = 1000
	const URL_FOLLOW_MS = 250
	// own replies go through XF's quick reply, which asks for posts after its last_date (1 s precision):
	// a reply saved in the same second as a post just inserted live is left out, so check after this
	const OWN_REPLY_CHECK_MS = 1500
	// alerts popup fetched at most once per 5 s (shared by every tab); the alerts of a burst that arrive
	// meanwhile are shown together by the next fetch
	const TOAST_MIN_GAP_MS = 5000
	const ALERT_PENDING_MAX_MS = 10 * 60 * 1000
	const VIEWERS_MAX = 10
	// a post this tab just saved through an edit form (quick edit shows the result itself): its
	// post_edit signal is skipped here only, so the member's other tabs and devices still update
	const OWN_EDIT_MS = 10000
	// once the save is answered the signal follows within moments (Publisher sends after the response);
	// a save that changed nothing publishes no post_edit, so its mark is not kept for the full window
	const OWN_EDIT_AFTER_REPLY_MS = 3000
	const ownEdits = new Map() // post id -> Date.now() of the edit form submit
	const editFormPostId = form =>
	{
		const m = form instanceof HTMLFormElement
			? /posts\/(\d+)\/edit(?:[/?&#]|$)/.exec(form.getAttribute('action') || '')
			: null
		return m ? parseInt(m[1], 10) : 0
	}
	// marked on submit (the signal can arrive before the reply is handled)
	document.addEventListener('submit', e =>
	{
		const postId = editFormPostId(e.target)
		if (postId)
		{
			ownEdits.set(postId, Date.now())
		}
	}, true)
	// a rejected save changed nothing and publishes nothing: its mark goes, so the member's next real
	// edit of that post from another tab or device still updates this one
	document.addEventListener('ajax-submit:response', e =>
	{
		const postId = editFormPostId(e.target)
		if (!postId || !ownEdits.has(postId))
		{
			return
		}
		const d = e.data
		if (!d || d.errors || d.exception || d.status === 'error')
		{
			ownEdits.delete(postId)
		}
		else
		{
			ownEdits.set(postId, Math.min(ownEdits.get(postId), Date.now() - OWN_EDIT_MS + OWN_EDIT_AFTER_REPLY_MS))
		}
	}, true)
	const isOwnRecentEdit = postId =>
	{
		const at = ownEdits.get(postId)
		if (!at)
		{
			return false
		}
		ownEdits.delete(postId)
		return Date.now() - at < OWN_EDIT_MS
	}

	const tabId = Math.random().toString(36).slice(2) + Date.now().toString(36)

	let cfg = null
	let booted = false // init() has run (realtime on or not)
	const preInitSubs = [] // subscribe() calls that arrived before init(): { ch, tok, typingTok, resolve }
	let myUid = 0 // XF.config.userId (the page's member)
	let mode = 'off' // off | follower | leader | solo
	let timeOffset = 0 // server seconds - local seconds
	let stopped = false
	let tokenFailures = 0 // consecutive non-fatal token endpoint failures (shared by refresh and reconnect)
	let releaseLock = null // settles the navigator.locks hold of the leader tab
	let lockAbort = null // AbortController of a queued (not yet granted) lock request
	let frozen = false // between pagehide (persisted) and pageshow (persisted)
	let hiddenAt = 0 // Date.now() at the last pagehide
	let dormant = false // leader/solo: socket closed because every tab is idle
	let lastVisibleAt = Date.now() // leader/solo: last time any tab of this member was visible
	let idleTimer = null
	let catchUp = false // next openSocket fetches a fresh token first (badge catch-up + sub check)
	let navFromCache = false // the last uss-acc:navigated frame came from the SPA cache (may be minutes old)
	// a connection that was up dropped: personal-channel publications (counts) sent meanwhile are lost,
	// so once connected again the counts are re-read through one token request, spread out (a Centrifugo
	// restart drops every member at once)
	let owesCounts = false
	let countsTimer = null
	let chanPrefix = '' // '<prefix>:' of every channel of this board (from cfg.ch)
	// '<prefix>_typing:' (cfg.live.tns): the typing namespace, the only one browsers publish to; ''
	// = typing off.  Each thread / dm channel has its typing twin there, with its own token.
	let typingPrefix = ''

	// channels this tab needs: channel -> { kind, id, tok, exp }
	// = page markers (markerWants) + XF.UssAcc.Realtime.subscribe() (apiWants)
	let markerWants = new Map()
	const apiWants = new Map()
	let localWants = new Map()

	// channels a token refresh found no longer viewable: channel -> exp of the newest token held at that
	// moment.  A token with exp <= that value was issued before the failed permission check and is
	// ignored (page markers, follower announcements, subscribe()); only a page rendered later, whose
	// token passed a fresh permission check, brings the channel back.
	const revoked = new Map()

	const isRevoked = (ch, exp) => revoked.has(ch) && (parseInt(exp, 10) || 0) <= revoked.get(ch)

	const now = () => Math.floor(Date.now() / 1000) + timeOffset

	const log = (...args) =>
	{
		if (XF.config && XF.config.fullJs && window.console)
		{
			console.debug('[uss-acc rt]', ...args)
		}
	}

	const toInt = v => parseInt(v, 10) || 0

	// "1,234" / 1234 -> 1234
	const parseCount = v => parseInt(String(v === undefined || v === null ? '' : v).replace(/[^\d]/g, ''), 10) || 0

	const isTypingChannel = ch => !!typingPrefix && typeof ch === 'string' && ch.indexOf(typingPrefix) === 0

	// '<prefix>:thread_5' -> '<prefix>_typing:thread_5'; '' when typing is off
	const typingOf = ch => typingPrefix && chanPrefix && typeof ch === 'string' && ch.indexOf(chanPrefix) === 0
		? typingPrefix + ch.slice(chanPrefix.length)
		: ''

	// '<prefix>_typing:thread_5' -> '<prefix>:thread_5'
	const mainOf = ch => isTypingChannel(ch) ? chanPrefix + ch.slice(typingPrefix.length) : ch

	// { kind: 'thread' | 'dm' | 'shout' | 'forum', id, typing } of '<prefix>:thread_<id>' / '<prefix>:dm_<id>' /
	// '<prefix>:shout_<id>' / '<prefix>:forum_<node id>' (or their typing twins) on this board, or null.
	// scanMarkers only accepts thread, dm and forum markers, so a shout channel comes from the subscribe()
	// API alone.  A forum channel has no typing twin (the server issues no token for one).
	const parseChannel = ch =>
	{
		const typing = isTypingChannel(ch)
		if (typeof ch !== 'string' || (!typing && chanPrefix && ch.indexOf(chanPrefix) !== 0))
		{
			return null
		}
		const m = /:(thread|dm|shout|forum)_(\d+)$/.exec(ch)
		if (!m)
		{
			return null
		}
		const id = toInt(m[2])
		return id > 0 ? { kind: m[1], id, typing } : null
	}

	// ------------------------------------------------------------------ page side: channel markers

	// the marker kinds and the attribute that holds each one's id
	const MARKER_KINDS = [['thread', 'data-uss-rt-thread'], ['dm', 'data-uss-rt-dm'], ['forum', 'data-uss-rt-forum']]

	// at most one thread, one dm and one forum channel per page: the first valid marker of each kind
	const scanMarkers = () =>
	{
		const wants = new Map()
		const kinds = new Set()
		for (const el of document.querySelectorAll(MARKER))
		{
			const found = MARKER_KINDS.find(k => el.hasAttribute(k[1]))
			const kind = found ? found[0] : ''
			if (!kind || kinds.has(kind))
			{
				continue
			}
			const ch = el.getAttribute('data-uss-rt-channel')
			const tok = el.getAttribute('data-uss-rt-token')
			const id = toInt(el.getAttribute(found[1]))
			const exp = toInt(el.getAttribute('data-uss-rt-exp'))
			const parsed = parseChannel(ch)
			if (tok && id > 0 && parsed && !parsed.typing && parsed.kind === kind && parsed.id === id && !isRevoked(ch, exp))
			{
				wants.set(ch, { kind, id, tok, exp })
				kinds.add(kind)
				const tch = typingOf(ch)
				const ttok = el.getAttribute('data-uss-rt-typing-token')
				if (tch && ttok && !isRevoked(tch, exp))
				{
					wants.set(tch, { kind, id, tok: ttok, exp, typing: true })
				}
			}
		}

		return wants
	}

	const computeWants = () =>
	{
		const all = new Map(markerWants)
		for (const [ch, w] of apiWants)
		{
			const m = all.get(ch)
			if (!m || (w.exp || 0) > (m.exp || 0))
			{
				all.set(ch, w)
			}
		}
		return all
	}

	const sameKeys = (a, b) =>
	{
		if (a.size !== b.size)
		{
			return false
		}
		for (const k of a.keys())
		{
			if (!b.has(k))
			{
				return false
			}
		}
		return true
	}

	const formatCount = n =>
	{
		const s = String(Math.max(0, parseInt(n, 10) || 0))
		const sep = cfg && typeof cfg.ts === 'string' ? cfg.ts : ','
		return sep ? s.replace(/\B(?=(\d{3})+(?!\d))/g, sep) : s
	}

	// a claim of a JWT (base64url JSON); undefined when unreadable
	const tokenClaim = (tok, name) =>
	{
		try
		{
			const part = String(tok).split('.')[1] || ''
			const b64 = part.replace(/-/g, '+').replace(/_/g, '/')
			const json = JSON.parse(atob(b64 + '==='.slice((b64.length + 3) % 4)))
			return json ? json[name] : undefined
		}
		catch (e)
		{
			return undefined
		}
	}

	// `sub` claim of a JWT; '' when unreadable
	const tokenSub = tok =>
	{
		const sub = tokenClaim(tok, 'sub')
		return sub !== undefined && sub !== null ? String(sub) : ''
	}

	const subMatches = tok => tokenSub(tok) === String(myUid)

	// the session now belongs to someone else (or nobody): stop and say so the way XF.KeepAlive does
	const userChanged = () =>
	{
		stop('token sub does not match XF.config.userId')
		if (!document.querySelector('.js-activeUserChangeMessage'))
		{
			XF.addFixedMessage(XF.phrase('active_user_changed_reload_page'), {
				class: 'js-activeUserChangeMessage',
			})
		}
	}

	// newest `at` (server read time, ms) of a counts publication applied; reset when a token reply
	// brings fresh counts from XF, never on a reconnect (a replayed older publication must not win)
	let countsAt = 0

	const applyCounts = data =>
	{
		XF.updateVisitorCounts({
			conversations_unread: formatCount(data.conversations_unread),
			alerts_unviewed: formatCount(data.alerts_unviewed),
			total_unread: formatCount(data.total_unread),
		}, true)
	}

	const getLastDate = marker =>
	{
		const input = document.querySelector('.js-quickReply input[name="last_date"]')
		const fromInput = input ? parseInt(input.value, 10) : 0
		const fromMarker = marker ? toInt(marker.getAttribute('data-uss-rt-last')) : 0

		return Math.max(fromInput || 0, fromMarker)
	}

	// after live content was inserted: the quick reply and the next live fetch continue from here
	const setLastDate = (marker, date) =>
	{
		date = toInt(date)
		if (!date)
		{
			return
		}
		const input = document.querySelector('.js-quickReply input[name="last_date"]')
		if (input && toInt(input.value) < date)
		{
			input.value = date
		}
		if (marker && toInt(marker.getAttribute('data-uss-rt-last')) < date)
		{
			marker.setAttribute('data-uss-rt-last', String(date))
		}
	}

	const getMessagesContainer = () =>
		document.querySelector('div[data-type="post"] .js-replyNewMessageContainer')
		|| document.querySelector('.js-replyNewMessageContainer')

	// Same markup as the core thread_save_draft template, so XF.MessageLoaderClick (message.js) loads the
	// posts in place and QuickReply removes the indicator after a reply.  Used when live threads are off,
	// and on a page that is no longer the thread's last one (navigate: the link goes to the new posts
	// instead of loading them under this page's posts; threads/new-posts redirects to the first new one).
	// data null: posts may have been missed (a gap a live fetch could not fill), no event to check.
	// after: the date the link continues from (default: the page's last date)
	const showNewPostsIndicator = (marker, data, navigate, after) =>
	{
		if (data && byId('js-post-' + data.post_id))
		{
			return
		}

		const container = getMessagesContainer()
		if (!container || container.querySelector('.js-newMessagesIndicator'))
		{
			return
		}

		const lastDate = toInt(after) || getLastDate(marker)
		if (data && !(parseInt(data.post_date, 10) > lastDate))
		{
			return
		}

		const base = marker.getAttribute('data-uss-rt-href')
		if (!base)
		{
			return
		}
		const href = base + (base.includes('?') ? '&' : '?') + 'after=' + lastDate

		const indicator = document.createElement('div')
		indicator.className = 'message js-newMessagesIndicator'
		const inner = document.createElement('div')
		inner.className = 'message-inner'
		const cell = document.createElement('div')
		cell.className = 'message-cell message-cell--alert'
		cell.appendChild(document.createTextNode((marker.getAttribute('data-uss-rt-text') || '') + ' '))
		const link = document.createElement('a')
		link.setAttribute('href', href)
		if (!navigate)
		{
			link.setAttribute('data-xf-click', 'message-loader')
		}
		link.textContent = marker.getAttribute('data-uss-rt-view') || ''
		cell.appendChild(link)
		inner.appendChild(cell)
		indicator.appendChild(inner)

		// without message.js (no quick reply on this page) the link is a normal navigation, and
		// threads/new-posts redirects to the first new post
		appendLive(container, [indicator])
	}

	// posts this page is inserting live (post_id -> ms): an alert about one of them (watched thread,
	// mention, quote) needs no toast here, the post itself appears on this page
	const liveInserted = new Map()
	const LIVE_INSERTED_MS = 120000

	// alive(): whether this tab still shows the page that inserts it (SPA navigation leaves it)
	const noteLiveInserted = (id, alive) =>
	{
		const now = Date.now()
		for (const [k, v] of liveInserted)
		{
			if (now - v.at > LIVE_INSERTED_MS)
			{
				liveInserted.delete(k)
			}
		}
		if (id)
		{
			liveInserted.set(id, { at: now, alive })
		}
	}

	const isLiveInserted = id =>
	{
		const v = liveInserted.get(id)
		return !!v && Date.now() - v.at <= LIVE_INSERTED_MS && v.alive()
	}

	// "(N) " new replies in the title while this tab has no focus; XF's own "(count) " prefix (title_count)
	// is replaced the same way XF.pageTitleCounterUpdate replaces it, and the exact title is put back
	// on focus unless something else changed it meanwhile
	const titlePosts = new Set()
	let titleRestore = null // document.title before our prefix
	let titlePlain = '' // title without any "(count) " prefix
	let titleSet = null // the title we set

	const bumpTitleCount = key =>
	{
		if (document.hasFocus())
		{
			return
		}

		titlePosts.add(key)

		const current = document.title
		if (titleSet === null || current !== titleSet)
		{
			titleRestore = current
			titlePlain = (XF.pageTitleCache && current !== XF.pageTitleCache && current.charAt(0) === '(')
				? XF.pageTitleCache
				: current
		}

		titleSet = '(' + formatCount(titlePosts.size) + ') ' + titlePlain
		document.title = titleSet
	}

	const resetTitleCount = () =>
	{
		if (titleSet !== null && document.title === titleSet)
		{
			document.title = titleRestore
		}
		titlePosts.clear()
		titleRestore = null
		titlePlain = ''
		titleSet = null
	}

	// ------------------------------------------------------------------ event delivery (every tab)

	// type ('post', 'typing', 'counts', ... or 'state') -> Set(fn)
	const listeners = new Map()

	const emit = (type, data, meta) =>
	{
		const set = listeners.get(type)
		if (!set)
		{
			return
		}
		for (const fn of Array.from(set))
		{
			try
			{
				fn(data, meta)
			}
			catch (e)
			{
				log('listener failed', type, e)
			}
		}
	}

	// trusted identity of a client publication / presence entry: ClientInfo {user, client, conn_info}
	// with conn_info = the connection token's `info` claim {u, n, a}; null when unusable
	const normInfo = info =>
	{
		if (!info || typeof info !== 'object')
		{
			return null
		}
		let ci = info.conn_info
		if (typeof ci === 'string')
		{
			try
			{
				ci = JSON.parse(ci)
			}
			catch (e)
			{
				ci = null
			}
		}
		ci = ci && typeof ci === 'object' ? ci : {}

		// `user` is the token's sub; `u` the same id inside the signed info
		const u = toInt(info.user) || toInt(ci.u)
		if (!u)
		{
			return null
		}
		const n = typeof ci.n === 'string' ? ci.n.slice(0, 100) : ''
		const a = typeof ci.a === 'string' && /^(https?:\/\/|\/)/i.test(ci.a) ? ci.a : null
		// XF's letter avatar [background, colour, letter] (Templater::getDefaultAvatarStyling())
		const hex = v => typeof v === 'string' && /^#[0-9a-f]{3,8}$/i.test(v)
		const d = !a && Array.isArray(ci.d) && hex(ci.d[0]) && hex(ci.d[1]) && typeof ci.d[2] === 'string'
			? [ci.d[0], ci.d[1], ci.d[2].slice(0, 2)]
			: null

		return { u, n, a, d, h: !!ci.h }
	}

	// { data, info } to deliver, or null: see "Trust" in the header
	const normalizePub = pub =>
	{
		const data = pub ? pub.data : null
		if (!data || typeof data !== 'object' || typeof data.t !== 'string')
		{
			return null
		}

		if (pub.info)
		{
			if (data.t !== 'typing')
			{
				return null
			}
			const info = normInfo(pub.info)
			return info ? { data: { t: 'typing' }, info } : null
		}

		if (data.t === 'typing')
		{
			return null
		}

		return { data, info: null }
	}

	// one publication in this tab: API listeners first, then this page's live UI
	const deliver = (ch, data, info) =>
	{
		const meta = { channel: ch }
		if (info)
		{
			meta.info = info
		}
		emit(data.t, data, meta)

		try
		{
			Live.onEvent(ch, data, info)
		}
		catch (e)
		{
			log('live handler failed', e)
		}

		try
		{
			ForumBar.onEvent(ch, data)
		}
		catch (e)
		{
			log('forum bar failed', e)
		}
	}

	// ------------------------------------------------------------------ token endpoint

	// the entries of [[channel, info], ...] (in order) that one token request renews: MAX_TOKEN_CHANNELS
	// thread ids, MAX_TOKEN_DMS dm ids, MAX_TOKEN_SHOUTS shout ids and MAX_TOKEN_FORUMS forum ids; a typing
	// channel shares its main channel's id
	const tokenBatch = list =>
	{
		const sets = { thread: new Set(), dm: new Set(), shout: new Set(), forum: new Set() }
		const caps = { thread: MAX_TOKEN_CHANNELS, dm: MAX_TOKEN_DMS, shout: MAX_TOKEN_SHOUTS, forum: MAX_TOKEN_FORUMS }
		const out = []
		for (const entry of list)
		{
			const info = entry[1]
			const kind = (info.kind === 'dm' || info.kind === 'shout' || info.kind === 'forum') ? info.kind : 'thread'
			const ids = sets[kind]
			if (!ids.has(info.id))
			{
				if (ids.size >= caps[kind])
				{
					continue
				}
				ids.add(info.id)
			}
			out.push(entry)
		}
		return out
	}

	// infos: [{ kind, id }]; thread ids, dm ids, shout ids and forum ids go in one request (a shout or
	// forum id is never sent as a thread id: the reply's `shouts` / `forums` map answers it)
	const fetchTokens = async infos =>
	{
		const threadIds = []
		const dmIds = []
		const shoutIds = []
		const forumIds = []
		for (const info of infos || [])
		{
			if (info && info.kind === 'dm')
			{
				dmIds.push(info.id)
			}
			else if (info && info.kind === 'shout')
			{
				shoutIds.push(info.id)
			}
			else if (info && info.kind === 'forum')
			{
				forumIds.push(info.id)
			}
			else if (info && info.id)
			{
				threadIds.push(info.id)
			}
		}

		// a channel and its typing twin share one entry
		const params = { thread_ids: Array.from(new Set(threadIds)) }
		if (dmIds.length)
		{
			params.dm_ids = Array.from(new Set(dmIds))
		}
		if (shoutIds.length)
		{
			params.shout_ids = Array.from(new Set(shoutIds))
		}
		if (forumIds.length)
		{
			params.forum_ids = Array.from(new Set(forumIds))
		}

		const res = await XF.ajax('POST', cfg.tokenUrl, params, null, {
			skipDefault: true,
			skipError: true,
			global: false,
			timeout: 20000,
		})

		const data = res && res.data
		if (!data || data.status !== 'ok' || !data.ussRt || !data.ussRt.tok)
		{
			const err = new Error('token refresh failed')
			const status = res && res.response ? res.response.status : 0
			// 403 = logged out / no permission, 404 = feature off: a terminal state for this page
			err.fatal = status === 403 || status === 404
			if (!err.fatal)
			{
				// 503 = board closed, 400 = CSRF / session changed: these last, so back off harder
				tokenFailures += (status === 503 || status === 400) ? 3 : 1
			}
			throw err
		}

		tokenFailures = 0
		countsAt = 0

		// XF itself applies data.visitor (badge counts) on ajax:complete, so this reply doubles as the
		// catch-up after a reconnect
		if (!subMatches(data.ussRt.tok))
		{
			userChanged()
			const err = new Error('user changed')
			err.fatal = true
			throw err
		}

		if (data.ussRt.now)
		{
			timeOffset = parseInt(data.ussRt.now, 10) - Math.floor(Date.now() / 1000)
		}

		cfg.tok = data.ussRt.tok
		cfg.exp = parseInt(data.ussRt.exp, 10) || 0

		return data.ussRt
	}

	// ------------------------------------------------------------------ leader side: socket

	// channel -> { kind, id, tok, exp, owners: Map(tabId -> lastSeen ms) }  (thread / dm channels)
	const desired = new Map()
	// channel -> 'pending' | 'ok' | 'failed'
	const subscribed = new Map()

	let ws = null
	let cmdId = 0
	let pending = new Map()
	let connected = false
	let attempt = 0
	let stableTimer = 0
	let reconnectTimer = null
	let reconnectAt = 0 // Date.now() when reconnectTimer fires
	let lastWakeRetry = 0
	let offlineDeferred = false // openSocket skipped one round on navigator.onLine === false
	let watchdogTimer = null
	let refreshTimer = null
	let pingSeconds = 0
	let wantPong = false
	let refreshing = false
	let connExpiresAt = 0 // server seconds; 0 = never
	const subExpiresAt = new Map()

	// followers: the leader's connection state (EV_STATE)
	let leaderConnected = false
	let lastStateSent = null
	let lastStateSentAt = 0
	// leader: follower tabs it has answered; a tab it has not seen yet gets the state at once
	const stateTold = new Set()

	const isConnected = () => (mode === 'leader' || mode === 'solo') ? connected : (mode === 'follower' && leaderConnected)

	const emitState = () =>
	{
		const up = isConnected()
		emit('state', { connected: up, mode }, { channel: null })
		Live.onState(up)
	}

	// leader: tell the followers (on change, and now and then so a new tab learns it)
	const broadcastState = force =>
	{
		if (mode !== 'leader' || !XF.CrossTab)
		{
			return
		}
		if (!force && lastStateSent === connected && Date.now() - lastStateSentAt < 5000)
		{
			return
		}
		lastStateSent = connected
		lastStateSentAt = Date.now()
		XF.CrossTab.trigger(EV_STATE, { uid: cfg.uid, connected })
	}

	const setConnected = value =>
	{
		const changed = connected !== value
		connected = value
		if (changed)
		{
			broadcastState(true)
			emitState()
		}
	}

	// subscribe() waiters (leader / solo): channel -> Set(fn(ok))
	const subWaiters = new Map()

	const settleWaiters = (ch, ok) =>
	{
		const set = subWaiters.get(ch)
		if (!set)
		{
			return
		}
		subWaiters.delete(ch)
		for (const fn of Array.from(set))
		{
			fn(ok)
		}
	}

	const waitSubscribed = ch => new Promise(resolve =>
	{
		if (subscribed.get(ch) === 'ok')
		{
			resolve(true)
			return
		}
		let done = false
		let set = subWaiters.get(ch)
		if (!set)
		{
			set = new Set()
			subWaiters.set(ch, set)
		}
		const fn = ok =>
		{
			if (done)
			{
				return
			}
			done = true
			clearTimeout(timer)
			const s = subWaiters.get(ch)
			if (s)
			{
				s.delete(fn)
				if (!s.size)
				{
					subWaiters.delete(ch)
				}
			}
			resolve(!!ok)
		}
		const timer = setTimeout(() => fn(false), SUB_WAIT_MS)
		set.add(fn)
	})

	const clearTimers = () =>
	{
		clearTimeout(watchdogTimer)
		clearTimeout(refreshTimer)
		watchdogTimer = null
		refreshTimer = null
		clearRetryTimers()
	}

	const sendCommands = cmds =>
	{
		if (!ws || ws.readyState !== WebSocket.OPEN || !cmds.length)
		{
			return false
		}

		// newline-delimited batches; JSON.stringify output is strict RFC 8259.  A long batch (reconcile after
		// a reconnect: up to ~140 subscribes of ~360 bytes each) goes out as several frames of at most
		// MAX_FRAME_CHARS, under Centrifugo's websocket.message_size_limit; one command is under 2 KB
		let frame = ''
		for (const c of cmds)
		{
			const line = JSON.stringify(c)
			if (frame && frame.length + 1 + line.length > MAX_FRAME_CHARS)
			{
				ws.send(frame)
				frame = ''
			}
			frame = frame ? frame + '\n' + line : line
		}
		ws.send(frame)
		return true
	}

	// returns the command; cb(reply) gets the reply object ({id, <method>: result} or {id, error})
	const command = (method, params, cb) =>
	{
		const id = ++cmdId
		if (cb)
		{
			pending.set(id, cb)
		}

		return { id, [method]: params }
	}

	const armWatchdog = () =>
	{
		clearTimeout(watchdogTimer)
		if (pingSeconds > 0)
		{
			watchdogTimer = setTimeout(() =>
			{
				log('no frame within ping + slack, reconnecting')
				// the link is presumed dead (or still CONNECTING): do not wait for the close handshake,
				// which a dead link holds open for up to 60 s.  scheduleReconnect keeps `attempt`
				if (ws)
				{
					dropSocket()
					scheduleReconnect()
				}
			}, (pingSeconds + 10) * 1000)
		}
	}

	// after a failed token fetch: 15 s doubling up to 10 min, the upper half jittered
	const tokenBackoff = () =>
	{
		const max = Math.min(TOKEN_BACKOFF_CAP_MS, TOKEN_BACKOFF_BASE_MS * Math.pow(2, Math.min(tokenFailures, 12) - 1))
		return Math.floor(max / 2 + Math.random() * (max / 2))
	}

	// this tab should hold a socket right now
	const canRun = () => !stopped && !frozen && !dormant && (mode === 'leader' || mode === 'solo')

	const scheduleReconnect = (minDelay = 0) =>
	{
		if (!canRun() || reconnectTimer)
		{
			return
		}

		const max = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * Math.pow(2, attempt))
		const delay = Math.max(250, minDelay, Math.floor(Math.random() * max)) // full jitter
		attempt = Math.min(attempt + 1, 10)

		reconnectTimer = setTimeout(() =>
		{
			reconnectTimer = null
			openSocket()
		}, delay)
		reconnectAt = Date.now() + delay
	}

	// the member looks at a page again (a real hidden -> visible change of a tab, never a follower
	// heartbeat): do not leave it unlive for the rest of a long (token) backoff.  At most once per 30 s
	// and only when more than 15 s are left; tokenFailures is kept, so a failing retry backs off as before
	const retryOnWake = () =>
	{
		if (!canRun() || connected || opening || !reconnectTimer || reconnectAt - Date.now() < 15000
			|| Date.now() - lastWakeRetry < 30000)
		{
			return
		}
		lastWakeRetry = Date.now()
		clearTimeout(reconnectTimer)
		reconnectTimer = null
		openSocket()
	}

	// drop the current socket and its per-connection state now, without waiting for its onclose (ignored
	// from here on); the caller decides whether to reconnect
	const dropSocket = () =>
	{
		const socket = ws
		if (!socket)
		{
			return
		}
		ws = null
		if (connected)
		{
			owesCounts = true
		}
		pending = new Map()
		subscribed.clear()
		subExpiresAt.clear()
		connExpiresAt = 0
		clearTimers()
		setConnected(false)
		try
		{
			socket.close()
		}
		catch (e)
		{
			// ignore
		}
	}

	// deliberate close (idle, bfcache, stop): no reconnect, all per-connection state dropped
	const closeSocket = () =>
	{
		clearTimers()
		clearTimeout(reconnectTimer)
		reconnectTimer = null
		clearTimeout(countsTimer)
		countsTimer = null
		attempt = 0

		const socket = ws
		ws = null // onclose ignores a socket that is no longer current
		pending = new Map()
		subscribed.clear()
		subExpiresAt.clear()
		connExpiresAt = 0
		setConnected(false)

		if (socket)
		{
			try
			{
				socket.close()
			}
			catch (e)
			{
				// ignore
			}
		}
	}

	// give up the lock, or the queued request for it, so another tab can lead
	const giveUpLock = () =>
	{
		if (lockAbort)
		{
			lockAbort.abort()
			lockAbort = null
		}
		if (releaseLock)
		{
			const release = releaseLock
			releaseLock = null
			release()
		}
	}

	const stop = reason =>
	{
		log('stopped:', reason)
		stopped = true
		clearTimeout(idleTimer)
		idleTimer = null
		closeSocket() // its final {connected:false} still goes to the followers while mode is 'leader'
		// a stopped ex-leader must not answer follower heartbeats with a stale state after another tab
		// took over: every leader-only handler and broadcastState go quiet
		mode = 'off'
		for (const ch of Array.from(subWaiters.keys()))
		{
			settleWaiters(ch, false)
		}

		// let another tab of this member lead (it may still have a working session)
		giveUpLock()
	}

	const scheduleRefresh = () =>
	{
		clearTimeout(refreshTimer)
		refreshTimer = null

		// each token is renewed 10% of its own lifetime before it expires: the connection token lives
		// ussAccRealtimeTokenTtl (cfg.ttlHint), subscription tokens at most SUB_TOKEN_TTL_S (one lead for
		// both would renew 900 s tokens every 5 s under a long connection lifetime)
		const connTtl = cfg.ttlHint || 3600
		const subLead = Math.max(30, Math.floor(Math.min(connTtl, SUB_TOKEN_TTL_S) * 0.1))
		let due = connExpiresAt ? connExpiresAt - Math.max(30, Math.floor(connTtl * 0.1)) : 0
		for (const exp of subExpiresAt.values())
		{
			if (exp && (!due || exp - subLead < due))
			{
				due = exp - subLead
			}
		}
		if (!due)
		{
			return
		}

		const inMs = Math.max(5, due - now()) * 1000
		refreshTimer = setTimeout(refreshTokens, inMs)
	}

	// thread_state / thread_move (the thread was hidden, deleted, merged or moved): re-check the channel's
	// token soon, so a viewer who may no longer see it is dropped (revokeChannel) instead of keeping its
	// signals, typing and presence until the token expires.  Spread over RECHECK_SPREAD_MS: every viewer
	// of the thread gets the same event.
	const recheckChannels = new Set()
	let recheckTimer = null
	const recheckChannel = ch =>
	{
		recheckChannels.add(ch)
		if (recheckTimer)
		{
			return
		}
		recheckTimer = setTimeout(() =>
		{
			recheckTimer = null
			for (const c of recheckChannels)
			{
				if (desired.has(c))
				{
					subExpiresAt.set(c, 1) // the soonest to expire: renewed first, in the next batch
				}
			}
			recheckChannels.clear()
			clearTimeout(refreshTimer)
			if (refreshing)
			{
				scheduleRefresh() // the running batch did not include them: due now
			}
			else
			{
				refreshTokens()
			}
		}, Math.floor(Math.random() * RECHECK_SPREAD_MS))
	}

	// refresh (connection) + sub_refresh (each thread / dm channel) in one batched frame
	const refreshTokens = async () =>
	{
		if (refreshing || !canRun())
		{
			return
		}
		refreshing = true

		try
		{
			// the endpoint renews at most MAX_TOKEN_CHANNELS thread ids and MAX_TOKEN_DMS dm ids per call:
			// the soonest to expire first, the rest come up again through scheduleRefresh
			const list = []
			for (const [ch, state] of subscribed)
			{
				if (state === 'ok' && desired.has(ch))
				{
					list.push([ch, desired.get(ch)])
				}
			}
			list.sort((a, b) => (subExpiresAt.get(a[0]) || 0) - (subExpiresAt.get(b[0]) || 0))
			const batch = tokenBatch(list)
			const channels = batch.map(entry => entry[0])
			const infos = new Map(batch)

			const fresh = await fetchTokens(Array.from(infos.values()))
			const cmds = []

			if (connExpiresAt)
			{
				cmds.push(command('refresh', { token: fresh.tok }, reply =>
				{
					if (reply.error)
					{
						log('refresh error', reply.error)
						if (ws)
						{
							ws.close() // reconnect with the new token
						}
						return
					}
					const r = reply.refresh || {}
					connExpiresAt = r.expires && r.ttl ? now() + r.ttl : 0
					scheduleRefresh()
				}))
			}

			for (const ch of channels)
			{
				const info = infos.get(ch)
				if (desired.get(ch) !== info)
				{
					continue // dropped or replaced while the request ran
				}
				const t = channelToken(fresh, ch, info)
				if (!t)
				{
					// no longer viewable: drop it here and in every tab of this member
					revokeChannel(ch, info)
					continue
				}

				info.tok = t.token
				info.exp = t.exp
				if (subscribed.get(ch) !== 'ok')
				{
					continue // reconcile / renewChannel subscribes it with the new token
				}
				cmds.push(command('sub_refresh', { channel: ch, token: t.token }, reply =>
				{
					if (reply.error)
					{
						log('sub_refresh error', ch, reply.error)
						if (!reply.error.temporary)
						{
							// a refused token (109 under clock skew, ...) must not drive the refresh timer every
							// 5 s: Centrifugo unsubscribes the channel at exp (2501) and renewChannel resubscribes
							// it with its per-channel backoff.  A temporary error keeps the old exp: retried soon
							subExpiresAt.delete(ch)
							scheduleRefresh()
						}
						return
					}
					const r = reply.sub_refresh || {}
					subExpiresAt.set(ch, r.expires && r.ttl ? now() + r.ttl : 0)
					scheduleRefresh()
				}))
			}

			sendCommands(cmds)
		}
		catch (e)
		{
			log('token refresh failed', e)
			if (e && e.fatal)
			{
				stop('token endpoint refused')
				return
			}
			if (!canRun())
			{
				return // went idle or into the bfcache meanwhile
			}
			// try again with backoff; Centrifugo grants a grace period after exp, and once the
			// connection expires (3005) openSocket continues with the same backoff
			clearTimeout(refreshTimer)
			refreshTimer = setTimeout(refreshTokens, tokenBackoff())
		}
		finally
		{
			refreshing = false
		}
	}

	const dropChannel = ch =>
	{
		desired.delete(ch)
		subExpiresAt.delete(ch)
		if (subscribed.get(ch) === 'ok' || subscribed.get(ch) === 'pending')
		{
			sendCommands([command('unsubscribe', { channel: ch })])
		}
		subscribed.delete(ch)
		clearTimeout(retryTimers.get(ch))
		retryTimers.delete(ch)
		settleWaiters(ch, false)
	}

	// the renewed subscription token for this channel from a token reply, or null when the thread /
	// conversation / shoutbox / forum is no longer viewable; { token, exp }
	const channelToken = (fresh, ch, info) =>
	{
		const maps = { dm: 'dms', shout: 'shouts', forum: 'forums' }
		const map = fresh ? fresh[maps[info.kind] || 'threads'] : null
		const main = map ? map[String(info.id)] : null
		// a typing channel's token comes with its main channel's (same lifetime)
		const t = main && info.typing ? main.typing : main
		if (!t || typeof t !== 'object' || t.channel !== ch || !t.token)
		{
			return null
		}
		return { token: t.token, exp: parseInt(main.exp, 10) || cfg.exp }
	}

	// leader / solo: the token endpoint refused this channel (permission check failed).  Drop it,
	// remember the newest token held so it cannot come back from a page marker or a follower, and tell
	// the other tabs of this member so they stop announcing it (they may lead later).
	const revokeChannel = (ch, info) =>
	{
		const exp = Math.max(info ? info.exp || 0 : 0, revoked.get(ch) || 0)
		revoked.set(ch, exp)
		dropChannel(ch)
		forgetRevoked(ch)
		if (mode === 'leader' && XF.CrossTab)
		{
			XF.CrossTab.trigger(EV_REVOKE, { uid: cfg.uid, ch, exp })
		}
		// API consumers (the shoutbox) learn that this channel cannot be live any more on their token;
		// emit, not deliver: the page's own live UI has no use for it
		emit('revoked', { t: 'revoked' }, { channel: ch })
		// no typing without the channel itself (a recipient removed, a thread no longer viewable)
		const tch = typingOf(ch)
		if (tch && (desired.has(tch) || markerWants.has(tch) || apiWants.has(tch)))
		{
			revokeChannel(tch, desired.get(tch) || markerWants.get(tch) || apiWants.get(tch))
		}
	}

	// drop a revoked channel from this tab's own wants (the marker stays in the DOM, inert)
	const forgetRevoked = ch =>
	{
		let changed = false
		for (const map of [markerWants, apiWants])
		{
			const w = map.get(ch)
			if (w && isRevoked(ch, w.exp))
			{
				map.delete(ch)
				changed = true
			}
		}
		if (changed)
		{
			localWants = computeWants()
			if (mode === 'follower')
			{
				announce()
			}
		}
	}

	// channel -> setTimeout id of a delayed renewChannel
	const retryTimers = new Map()

	const clearRetryTimers = () =>
	{
		for (const id of retryTimers.values())
		{
			clearTimeout(id)
		}
		retryTimers.clear()
	}

	const scheduleChannelRetry = (ch, delay) =>
	{
		clearTimeout(retryTimers.get(ch))
		retryTimers.set(ch, setTimeout(() =>
		{
			retryTimers.delete(ch)
			if (connected && subscribed.get(ch) === 'failed' && desired.has(ch))
			{
				renewChannel(ch)
			}
		}, delay))
	}

	// a 'failed' channel whose token expired (109 on subscribe, 2501 push): fetch a new token, then
	// subscribe.  A failed fetch, or a fresh token that is refused again (clock skew), retries with the
	// token backoff instead of leaving the channel dead or looping on the endpoint.
	const renewChannel = ch =>
	{
		const info = desired.get(ch)
		if (!info || retryTimers.has(ch) || info.renewing)
		{
			return
		}
		info.renewing = true

		fetchTokens([info]).then(fresh =>
		{
			info.renewing = false
			if (desired.get(ch) !== info)
			{
				return
			}
			const t = channelToken(fresh, ch, info)
			if (!t)
			{
				revokeChannel(ch, info)
				return
			}
			info.tok = t.token
			info.exp = t.exp
			info.recheck = false
			// on a closed socket `subscribed` is empty and the next connect's reconcile uses the new token
			if (connected && subscribed.get(ch) === 'failed')
			{
				sendCommands([subscribeCommand(ch, info.tok)])
			}
		}).catch(e =>
		{
			info.renewing = false
			log('token fetch failed', ch, e)
			if (e && e.fatal)
			{
				stop('token endpoint refused')
				return
			}
			if (desired.get(ch) === info && canRun())
			{
				scheduleChannelRetry(ch, tokenBackoff())
			}
		})
	}

	const subscribeCommand = (ch, tok) =>
	{
		subscribed.set(ch, 'pending')

		const params = { channel: ch }
		if (tok)
		{
			params.token = tok
		}

		return command('subscribe', params, reply =>
		{
			if (!reply.error)
			{
				subscribed.set(ch, 'ok')
				const di = desired.get(ch)
				if (di)
				{
					di.rejected = 0
					if (di.resync && !di.typing)
					{
						// the channel was down on a live socket (expired, refused, resubscribe push):
						// publications meanwhile are lost, so its pages catch up (Live 'resync', the Messenger)
						di.resync = false
						deliver(ch, { t: 'resync' }, null)
						if (mode === 'leader')
						{
							XF.CrossTab.trigger(EV_PUB, { uid: cfg.uid, ch, data: { t: 'resync' }, info: null })
						}
					}
				}
				const r = reply.subscribe || {}
				if (tok)
				{
					subExpiresAt.set(ch, r.expires && r.ttl ? now() + r.ttl : 0)
					scheduleRefresh()
				}
				settleWaiters(ch, true)
				return
			}

			const code = reply.error.code
			if (code === 105) // already subscribed
			{
				subscribed.set(ch, 'ok')
				settleWaiters(ch, true)
				return
			}

			subscribed.set(ch, 'failed')
			log('subscribe error', ch, reply.error)
			if (desired.has(ch) && (code === 109 || reply.error.temporary))
			{
				desired.get(ch).resync = true // retried: catch up once it is held
			}

			if (code === 109 && desired.has(ch)) // token expired: fetch a fresh one
			{
				// the first rejection renews at once; a token refused again right after a renewal (server
				// and Centrifugo clocks apart by more than the TTL) waits 15 s doubling to 10 min
				const info = desired.get(ch)
				info.rejected = (info.rejected || 0) + 1
				if (info.rejected === 1)
				{
					renewChannel(ch)
				}
				else
				{
					const max = Math.min(TOKEN_BACKOFF_CAP_MS, TOKEN_BACKOFF_BASE_MS * Math.pow(2, Math.min(info.rejected, 12) - 2))
					scheduleChannelRetry(ch, Math.floor(max / 2 + Math.random() * (max / 2)))
				}
			}
			else if (reply.error.temporary)
			{
				setTimeout(() =>
				{
					if (connected && subscribed.get(ch) === 'failed' && desired.has(ch))
					{
						sendCommands([subscribeCommand(ch, desired.get(ch).tok)])
					}
				}, 5000 + Math.floor(Math.random() * 5000))
			}
			else
			{
				// 102 unknown channel (namespace missing), 103 permission denied: give up on this channel
				settleWaiters(ch, false)
			}
		})
	}

	// bring Centrifugo subscriptions in line with `desired`
	const reconcile = () =>
	{
		if (!connected)
		{
			return
		}

		const cmds = []

		// cfg.ch (personal channel) is a server-side subscription from the connection token: never
		// subscribed or unsubscribed from here
		for (const [ch, info] of desired)
		{
			if (!subscribed.has(ch))
			{
				cmds.push(subscribeCommand(ch, info.tok))
			}
		}

		for (const [ch, state] of Array.from(subscribed))
		{
			if (ch !== cfg.ch && !desired.has(ch))
			{
				if (state === 'ok' || state === 'pending')
				{
					cmds.push(command('unsubscribe', { channel: ch }))
				}
				subscribed.delete(ch)
				subExpiresAt.delete(ch)
			}
		}

		sendCommands(cmds)
	}

	const typingSeenAt = new Map() // '<channel>:<user id>' -> ms of the last typing event delivered

	const onPublication = (ch, pub) =>
	{
		const ev = normalizePub(pub)
		if (!ev)
		{
			return
		}

		if (ch === cfg.ch)
		{
			if (ev.data.t === 'counts')
			{
				// stamped when the server read them: an older read arriving late is dropped (not applied,
				// not relayed), so it cannot overwrite a newer badge
				const at = toInt(ev.data.at)
				if (at && at < countsAt)
				{
					return
				}
				countsAt = Math.max(countsAt, at)
				Alerts.onCountsLeader(ev.data) // reads the badge before it changes
				applyCounts(ev.data)
			}
		}
		else if (!desired.has(ch))
		{
			return // a late publication of a channel just dropped
		}

		// client publications are honoured on typing channels only, and only typing is read from them; the
		// thread / dm channels carry the server's events (Centrifugo refuses client publishes there)
		if (isTypingChannel(ch) !== !!ev.info)
		{
			return
		}
		if (ev.info)
		{
			ch = mainOf(ch) // handlers know the thread / dm channel
			// typing (the only client publication honoured): a member publishing faster than any stock
			// client would costs one render and one cross-tab relay per 2 s, not one per frame
			const key = ch + ':' + ev.info.u
			const t = Date.now()
			if (t - (typingSeenAt.get(key) || 0) < TYPING_RECV_MS)
			{
				return
			}
			if (typingSeenAt.size > 500)
			{
				typingSeenAt.clear()
			}
			typingSeenAt.set(key, t)
		}

		if (!ev.info && (ev.data.t === 'thread_state' || ev.data.t === 'thread_move') && desired.has(ch))
		{
			recheckChannel(ch)
		}
		deliver(ch, ev.data, ev.info)
		if (mode === 'leader')
		{
			XF.CrossTab.trigger(EV_PUB, { uid: cfg.uid, ch, data: ev.data, info: ev.info })
		}
	}

	const onPush = push =>
	{
		const ch = push.channel
		if (push.pub)
		{
			onPublication(ch, push.pub)
		}
		else if (push.unsubscribe && ch === cfg.ch)
		{
			// server-side subscription: only a new connection can restore it
			log('personal channel unsubscribed', push.unsubscribe)
			if (push.unsubscribe.code >= 2500 && ws)
			{
				ws.close()
			}
		}
		else if (push.unsubscribe)
		{
			// codes < 2500 are final, >= 2500 mean "resubscribe"
			const code = push.unsubscribe.code || 0
			subscribed.delete(ch)
			subExpiresAt.delete(ch)
			if (code >= 2500)
			{
				if (desired.has(ch))
				{
					desired.get(ch).resync = true // the socket stays up, so onState never sees this gap
				}
				if (code === 2501 && desired.has(ch))
				{
					// subscription expired: get a new token first (reconcile skips a 'failed' channel,
					// renewChannel subscribes it, or retries with backoff)
					subscribed.set(ch, 'failed')
					renewChannel(ch)
				}
				else
				{
					reconcile()
				}
			}
			else if (desired.has(ch))
			{
				// final (2000: the server dropped this member, e.g. no longer a recipient): a reconnect
				// must not resubscribe with the token still held, in this tab or any other
				revokeChannel(ch, desired.get(ch))
			}
			else
			{
				subscribed.set(ch, 'failed')
			}
		}
		// join / leave / message / subscribe / connect / refresh pushes are not used (presence is polled)
	}

	const onReply = msg =>
	{
		const cb = pending.get(msg.id)
		if (cb)
		{
			pending.delete(msg.id)
			try
			{
				cb(msg)
			}
			catch (e)
			{
				log('reply handler failed', e)
			}
		}
	}

	const onFrame = e =>
	{
		armWatchdog()

		if (typeof e.data !== 'string')
		{
			return
		}

		let sawPing = false
		const lines = e.data.trim().split('\n')
		for (const line of lines)
		{
			if (!line)
			{
				continue
			}

			let msg
			try
			{
				msg = JSON.parse(line)
			}
			catch (err)
			{
				continue
			}

			if (!msg || typeof msg !== 'object')
			{
				continue
			}

			if (msg.id)
			{
				onReply(msg)
			}
			else if (msg.push)
			{
				onPush(msg.push)
			}
			else if (Object.keys(msg).length === 0)
			{
				sawPing = true
			}
		}

		// pong only after the whole frame has been handled
		if (sawPing && wantPong && ws && ws.readyState === WebSocket.OPEN)
		{
			ws.send('{}')
		}
	}

	const onConnectReply = reply =>
	{
		if (reply.error)
		{
			log('connect error', reply.error)
			if (reply.error.code === 109) // token expired
			{
				cfg.exp = 0 // forces a fetch before the next attempt
			}
			if (ws)
			{
				ws.close()
			}
			return
		}

		const r = reply.connect || {}
		// the backoff restarts only once the link has held: a server that accepts and then drops every
		// connection would otherwise see each client back within a second, for good
		clearTimeout(stableTimer)
		stableTimer = setTimeout(() =>
		{
			attempt = 0
		}, STABLE_MS)
		pingSeconds = parseInt(r.ping, 10) || 0
		wantPong = !!r.pong
		connExpiresAt = r.expires && r.ttl ? now() + r.ttl : 0
		armWatchdog()
		setConnected(true)
		scheduleRefresh()
		reconcile()
		if (owesCounts)
		{
			owesCounts = false
			clearTimeout(countsTimer)
			countsTimer = setTimeout(() =>
			{
				countsTimer = null
				if (canRun() && connected && !refreshing)
				{
					// XF applies data.visitor from the reply (ajax:complete); a failure is left to the next
					// counts push or refresh round, a terminal one stops as in refreshTokens
					fetchTokens([]).catch(e =>
					{
						if (e && e.fatal && !stopped)
						{
							stop('token endpoint refused')
						}
					})
				}
			}, 1000 + Math.floor(Math.random() * 20000))
		}
	}

	let opening = false

	// channels in `desired` whose token is missing its exp, expires within THREAD_TOKEN_LEAD_S, or
	// predates a permission change (recheck, set by a DISCONNECT_RECHECK close), soonest first, at most
	// one endpoint batch: [[channel, info], ...]
	const staleChannels = () =>
	{
		const t = now()
		const list = []
		for (const [ch, info] of desired)
		{
			if (info.recheck || !info.exp || info.exp - t < THREAD_TOKEN_LEAD_S)
			{
				list.push([ch, info])
			}
		}
		list.sort((a, b) => (a[1].exp || 0) - (b[1].exp || 0))
		return tokenBatch(list)
	}

	const openSocket = async () =>
	{
		if (!canRun() || opening || (ws && ws.readyState <= WebSocket.OPEN))
		{
			return
		}

		// onLine === false is only a hint (some Linux / VPN / webview setups report it wrongly): the 'online'
		// listener reconnects at once; otherwise wait one slow round, then try anyway (a real outage then
		// fails through the usual token / socket backoff)
		if (navigator.onLine === false && !offlineDeferred)
		{
			offlineDeferred = true
			scheduleReconnect(BACKOFF_CAP_MS)
			return
		}
		offlineDeferred = false

		// token missing or about to expire (old tab, long backoff), back from idle / bfcache, or a channel
		// token in `desired` about to expire: get fresh ones first, in one request (the reply also carries
		// the current badge counts), instead of one 109 and one token request per channel
		let stale = staleChannels()
		if (catchUp || !cfg.tok || !cfg.exp || cfg.exp - now() < 30 || stale.length)
		{
			opening = true
			try
			{
				// after a DISCONNECT_RECHECK every channel is due: one request per endpoint batch, 4 at most
				// (whatever is left is renewed by the next scheduleRefresh round)
				for (let round = 0; round < 4; round++)
				{
					const fresh = await fetchTokens(stale.map(([, info]) => info))
					catchUp = false
					owesCounts = false // this reply already carried the counts
					for (const [ch, info] of stale)
					{
						info.recheck = false
						if (desired.get(ch) !== info)
						{
							continue
						}
						const t = channelToken(fresh, ch, info)
						if (t)
						{
							info.tok = t.token
							info.exp = t.exp
						}
						else
						{
							revokeChannel(ch, info)
						}
					}
					stale = staleChannels()
					if (!stale.length || !canRun())
					{
						break
					}
				}
			}
			catch (e)
			{
				if (e && e.fatal)
				{
					stop('token endpoint refused')
				}
				else
				{
					scheduleReconnect(tokenBackoff())
				}
				return
			}
			finally
			{
				opening = false
			}

			if (!canRun() || (ws && ws.readyState <= WebSocket.OPEN))
			{
				return
			}
		}

		const url = cfg.ws || ((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/connection/websocket')

		let socket
		try
		{
			socket = new WebSocket(url)
		}
		catch (e)
		{
			log('WebSocket failed', e)
			scheduleReconnect()
			return
		}

		ws = socket
		cmdId = 0
		pending = new Map()
		setConnected(false)
		// TCP + TLS + upgrade must finish within ~20 s (a browser may wait minutes on a blackholed link,
		// and the guard above blocks every retry meanwhile); onopen re-arms for the connect reply
		pingSeconds = 10
		armWatchdog()

		socket.onopen = () =>
		{
			if (ws !== socket)
			{
				return
			}
			// the connect reply must arrive within ~20 s; onConnectReply re-arms with the server ping
			pingSeconds = 10
			armWatchdog()
			sendCommands([command('connect', { token: cfg.tok, name: 'uss-acc' }, onConnectReply)])
		}

		socket.onmessage = e =>
		{
			if (ws === socket)
			{
				onFrame(e)
			}
		}

		socket.onclose = e =>
		{
			if (ws !== socket)
			{
				return
			}

			ws = null
			if (connected)
			{
				owesCounts = true // counts pushed while down are lost: onConnectReply re-reads them
			}
			pending = new Map()
			subscribed.clear()
			subExpiresAt.clear()
			connExpiresAt = 0
			clearTimers()
			clearTimeout(stableTimer)
			setConnected(false)

			const code = e.code || 0
			log('closed', code, e.reason)

			// 3500-3999 / 4500-4999: terminal (invalid token, bad request, force disconnect, limits ...)
			if ((code >= 3500 && code < 4000) || (code >= 4500 && code < 5000))
			{
				if (code === DISCONNECT_REVOKED && mode === 'leader' && XF.CrossTab)
				{
					// the board revoked this member (ban, account disabled, deleted): no other tab may take
					// the lock and reconnect with the connection token its page still holds
					XF.CrossTab.trigger(EV_STOP, { uid: cfg.uid, code })
				}
				stop('terminal disconnect ' + code)
				return
			}

			if (code === 3005 || code === 3006 || code === DISCONNECT_RECHECK)
			{
				cfg.exp = 0 // connection / subscription expired: new tokens before reconnecting
			}
			if (code === DISCONNECT_RECHECK)
			{
				// permissions changed: every channel token held predates the change (openSocket renews them
				// all before connecting; the token reply also carries the badge counts)
				catchUp = true
				for (const info of desired.values())
				{
					info.recheck = true
				}
			}

			scheduleReconnect()
		}

		socket.onerror = () =>
		{
			// onclose follows
		}
	}

	const setDesiredFromOwner = (owner, subs, seen) =>
	{
		const wanted = new Set()

		for (const s of subs)
		{
			// a revoked channel comes back only with a token issued after the failed permission check
			const parsed = s ? parseChannel(s.ch) : null
			if (!parsed || !s.tok || isRevoked(s.ch, s.exp))
			{
				continue
			}
			wanted.add(s.ch)

			let info = desired.get(s.ch)
			if (!info)
			{
				info = {
					kind: parsed.kind,
					id: parsed.id,
					typing: parsed.typing,
					tok: s.tok,
					exp: s.exp || 0,
					owners: new Map(),
				}
				desired.set(s.ch, info)
			}
			else if ((s.exp || 0) > (info.exp || 0))
			{
				info.tok = s.tok
				info.exp = s.exp
			}
			info.owners.set(owner, seen)
		}

		for (const [ch, info] of Array.from(desired))
		{
			if (!wanted.has(ch) && info.owners.has(owner))
			{
				info.owners.delete(owner)
				if (!info.owners.size)
				{
					desired.delete(ch)
					settleWaiters(ch, false)
				}
			}
		}

		reconcile()
	}

	const purgeOwners = () =>
	{
		const cutoff = Date.now() - OWNER_TTL_MS
		let changed = false
		for (const [ch, info] of Array.from(desired))
		{
			for (const [owner, seen] of Array.from(info.owners))
			{
				if (owner !== tabId && seen < cutoff)
				{
					info.owners.delete(owner)
				}
			}
			if (!info.owners.size)
			{
				desired.delete(ch)
				changed = true
			}
		}
		if (changed)
		{
			reconcile()
		}
	}

	const wantsToList = () => Array.from(localWants, ([ch, w]) => ({ ch, tok: w.tok, exp: w.exp }))

	// ------------------------------------------------------------------ presence and typing (leader side)

	const presenceList = r =>
	{
		const map = r && r.presence && typeof r.presence === 'object' ? r.presence : {}
		const seen = new Set()
		const list = []
		for (const key of Object.keys(map))
		{
			const info = normInfo(map[key])
			if (!info || seen.has(info.u))
			{
				continue
			}
			seen.add(info.u)
			list.push(info.d ? { u: info.u, n: info.n, a: info.a, d: info.d, h: info.h } : { u: info.u, n: info.n, a: info.a, h: info.h })
		}
		return list
	}

	// stats: the number of members on the channel (presence_stats, no list) instead of the list
	const doPresence = (ch, stats) => new Promise((resolve, reject) =>
	{
		if (!connected || subscribed.get(ch) !== 'ok')
		{
			reject(new Error('not subscribed'))
			return
		}
		const timer = setTimeout(() => reject(new Error('presence timeout')), RPC_TIMEOUT_MS)
		const sent = sendCommands([command(stats ? 'presence_stats' : 'presence', { channel: ch }, reply =>
		{
			clearTimeout(timer)
			if (reply.error)
			{
				reject(new Error('presence error ' + reply.error.code))
				return
			}
			resolve(stats ? toInt((reply.presence_stats || {}).num_users) : presenceList(reply.presence))
		})])
		if (!sent)
		{
			clearTimeout(timer)
			reject(new Error('socket closed'))
		}
	})

	// ch: the thread / dm channel; the frame goes to its typing twin
	const doPublishTyping = ch =>
	{
		const tch = typingOf(ch)
		if (!connected || !tch || subscribed.get(tch) !== 'ok')
		{
			return
		}
		sendCommands([command('publish', { channel: tch, data: { t: 'typing' } }, reply =>
		{
			if (reply.error)
			{
				log('typing publish refused', tch, reply.error)
			}
		})])
	}

	// ------------------------------------------------------------------ follower -> leader requests

	let rpcSeq = 0
	const rpcPending = new Map() // rid -> fn(msg)

	const rpc = (op, args, timeoutMs) => new Promise((resolve, reject) =>
	{
		if (!XF.CrossTab || mode !== 'follower')
		{
			reject(new Error('no leader'))
			return
		}
		const rid = tabId + '.' + (++rpcSeq)
		const timer = setTimeout(() =>
		{
			rpcPending.delete(rid)
			reject(new Error('rpc timeout'))
		}, timeoutMs || RPC_TIMEOUT_MS)
		rpcPending.set(rid, msg =>
		{
			clearTimeout(timer)
			rpcPending.delete(rid)
			resolve(msg)
		})
		XF.CrossTab.trigger(EV_RPC, Object.assign({ uid: cfg.uid, tab: tabId, rid, op }, args))
	})

	const rpcReply = (msg, payload) =>
	{
		XF.CrossTab.trigger(EV_RPC_R, Object.assign({ uid: cfg.uid, tab: msg.tab, rid: msg.rid }, payload))
	}

	const onRpc = msg =>
	{
		if (mode !== 'leader' || frozen || stopped || !msg || msg.uid !== cfg.uid || !msg.tab || msg.tab === tabId
			|| typeof msg.ch !== 'string')
		{
			return
		}

		switch (msg.op)
		{
			case 'presence':
				doPresence(msg.ch)
					.then(list => rpcReply(msg, { ok: true, list }))
					.catch(() => rpcReply(msg, { ok: false }))
				break

			case 'presence_stats':
				doPresence(msg.ch, true)
					.then(users => rpcReply(msg, { ok: true, users }))
					.catch(() => rpcReply(msg, { ok: false }))
				break

			case 'substate':
				waitSubscribed(msg.ch).then(ok => rpcReply(msg, { ok }))
				break

			case 'typing':
				doPublishTyping(msg.ch)
				break
		}
	}

	// ------------------------------------------------------------------ idle (leader / solo)

	const goDormant = () =>
	{
		if (dormant || !(mode === 'leader' || mode === 'solo'))
		{
			return
		}
		log('every tab idle for 30 min: closing the socket')
		dormant = true
		catchUp = true // events published meanwhile are lost: re-read counts on wake
		closeSocket()
	}

	const scheduleIdleCheck = () =>
	{
		clearTimeout(idleTimer)
		idleTimer = null
		if (stopped || frozen || dormant || !(mode === 'leader' || mode === 'solo') || !document.hidden)
		{
			return // a visible leader is never idle
		}

		const left = IDLE_MS - (Date.now() - lastVisibleAt)
		if (left <= 0)
		{
			goDormant()
			return
		}
		idleTimer = setTimeout(scheduleIdleCheck, left + 1000)
	}

	// this tab, or (leader) a follower of the same member, is visible now
	const markActive = () =>
	{
		lastVisibleAt = Date.now()
		if (dormant)
		{
			log('a tab is visible again: reconnecting')
			dormant = false
			attempt = 0
			openSocket()
		}
		scheduleIdleCheck()
	}

	// ------------------------------------------------------------------ leader / solo

	const startSocket = newMode =>
	{
		mode = newMode
		dormant = false
		log('mode', mode)

		desired.clear()
		setDesiredFromOwner(tabId, wantsToList(), Date.now())

		if (mode === 'leader')
		{
			// followers re-announce their channels (and whether they are visible)
			XF.CrossTab.trigger(EV_HELLO, { uid: cfg.uid, tab: tabId })
			broadcastState(true)
		}
		emitState()

		if (!document.hidden)
		{
			lastVisibleAt = Date.now()
		}
		scheduleIdleCheck()
		if (!dormant)
		{
			openSocket()
		}
	}

	// ------------------------------------------------------------------ follower side

	// wake: sent from a real hidden -> visible change of this tab (the leader may cut a long backoff short)
	const announce = (wake = false) =>
	{
		if (mode === 'follower' && !frozen && !stopped)
		{
			XF.CrossTab.trigger(EV_WANT, { uid: cfg.uid, tab: tabId, subs: wantsToList(), vis: !document.hidden, wake: !!wake })
		}
	}

	const requestLeadership = () =>
	{
		mode = 'follower'
		lockAbort = new AbortController()
		const controller = lockAbort
		const options = { signal: controller.signal }

		// granted to one tab at a time; held until this tab goes away, enters the bfcache or stops
		navigator.locks.request('uss-acc-rt-' + cfg.uid, options, () =>
		{
			if (lockAbort === controller)
			{
				lockAbort = null
			}
			if (stopped || frozen)
			{
				return null // release so another tab can lead
			}
			startSocket('leader')
			return new Promise(resolve =>
			{
				releaseLock = resolve
			})
		}).catch(e =>
		{
			if (e && e.name === 'AbortError')
			{
				return // pagehide gave up the queued request
			}
			log('navigator.locks failed, running solo', e)
			if (mode === 'follower' && !stopped && !frozen)
			{
				startSocket('solo')
			}
		})

		announce()
	}

	// ------------------------------------------------------------------ page changes (SPA)

	// a channel kept across an SPA hop (the next page of the same thread) with a newer page token
	const newerToken = (prev, next) =>
	{
		for (const [ch, w] of next)
		{
			const old = prev.get(ch)
			if (old && (w.exp || 0) > (old.exp || 0))
			{
				return true
			}
		}
		return false
	}

	const setLocalWants = next =>
	{
		const changed = !sameKeys(localWants, next) || newerToken(localWants, next)
		localWants = next

		if (!changed || frozen)
		{
			return
		}

		if (mode === 'leader' || mode === 'solo')
		{
			setDesiredFromOwner(tabId, wantsToList(), Date.now())
		}
		else if (mode === 'follower')
		{
			announce()
		}
	}

	const rescan = () =>
	{
		if (cfg && !stopped)
		{
			markerWants = scanMarkers()
			setLocalWants(computeWants())
		}
	}

	const onNavigated = e =>
	{
		navFromCache = !!(e && e.detail && e.detail.fromCache)
		rescan()
		if (cfg && !stopped)
		{
			Live.scan()
			ForumBar.scan()
		}
	}

	// uss-acc:cleanup: the old page is about to go.  Its channels stay wanted until the next page's
	// uss-acc:navigated rescans the markers: paging through one thread keeps its subscription (no
	// unsubscribe + subscribe per hop), any other page drops it there (one thread / dm channel per page).
	// Events meanwhile find no live page and are ignored.
	const onCleanup = () =>
	{
		resetTitleCount()
		Live.cleanup()
		ForumBar.cleanup()
	}

	// ------------------------------------------------------------------ visibility and bfcache

	// one KeepAlive refresh per restore, also when another USS script (the SPA) does the same
	const refreshKeepAlive = () =>
	{
		const last = XF.UssAcc.keepAliveRefreshAt || 0
		if (Date.now() - last < 5000 || !XF.KeepAlive || typeof XF.KeepAlive.refresh !== 'function')
		{
			return
		}
		XF.UssAcc.keepAliveRefreshAt = Date.now()
		XF.KeepAlive.refresh()
	}

	const onVisibility = () =>
	{
		if (stopped || frozen)
		{
			return
		}

		if (document.hidden)
		{
			lastVisibleAt = Date.now()
			scheduleIdleCheck()
			return
		}

		if (mode === 'follower')
		{
			announce(true) // carries vis: true, which wakes an idle leader, and wake: true
		}
		else
		{
			markActive()
			retryOnWake()
		}

		Live.onVisible()
		Alerts.onVisible()
	}

	const onPageHide = e =>
	{
		hiddenAt = Date.now()
		resetTitleCount()

		if (!e.persisted)
		{
			// the page is going away for good (the browser drops its lock)
			if (mode === 'follower')
			{
				XF.CrossTab.trigger(EV_WANT, { uid: cfg.uid, tab: tabId, subs: [] })
			}
			return
		}

		if (stopped)
		{
			return
		}

		// into the bfcache: an open WebSocket or a held / requested Web Lock would keep the page out of it
		if (mode === 'follower')
		{
			XF.CrossTab.trigger(EV_WANT, { uid: cfg.uid, tab: tabId, subs: [] })
		}
		frozen = true
		clearTimeout(idleTimer)
		idleTimer = null
		closeSocket()
		desired.clear()
		if (mode === 'leader')
		{
			mode = 'follower'
		}
		leaderConnected = false
		Live.onState(false) // a follower emits nothing here: the page catches up after the restore
		giveUpLock()
	}

	const onPageShow = e =>
	{
		if (!e.persisted || !frozen)
		{
			return
		}
		frozen = false

		const away = Date.now() - hiddenAt
		if (myUid && away > RESTORE_KEEPALIVE_MS)
		{
			// CSRF token + XF's own "active user changed" message (core.js KeepAlive.applyChanges)
			refreshKeepAlive()
		}

		if (stopped)
		{
			return
		}

		// counts and tokens may be stale: the next socket starts with a token fetch
		catchUp = catchUp || away > RESTORE_KEEPALIVE_MS
		dormant = false
		lastVisibleAt = Date.now()
		markerWants = scanMarkers()
		localWants = computeWants()

		if (mode === 'solo')
		{
			startSocket('solo')
		}
		else
		{
			requestLeadership()
		}
	}

	// ------------------------------------------------------------------ small helpers for the live UI

	const lsGet = key =>
	{
		try
		{
			const raw = window.localStorage.getItem(key)
			return raw ? JSON.parse(raw) : null
		}
		catch (e)
		{
			return null
		}
	}

	const lsSet = (key, value) =>
	{
		try
		{
			window.localStorage.setItem(key, JSON.stringify(value))
		}
		catch (e)
		{
			// private mode / blocked storage: per-tab behaviour only
		}
	}

	const createEl = (tag, className, text) =>
	{
		const el = document.createElement(tag)
		if (className)
		{
			el.className = className
		}
		if (text !== undefined && text !== null)
		{
			el.textContent = text
		}
		return el
	}

	// XF.ajax with no global loading indicator and no error overlay; resolves to the reply data, null
	// (network error, other failures), or { rateLimited: true, retryAfter: seconds } for LiveController's
	// HTTP 429: the caller keeps its work queued and retries after that
	const liveAjax = async (method, url, data) =>
	{
		try
		{
			const res = await XF.ajax(method, url, data || {}, null, {
				skipDefault: true,
				skipError: true,
				global: false,
			})
			if (res && res.response && res.response.status === 429)
			{
				return { rateLimited: true, retryAfter: Math.max(1, toInt(res.data && res.data.retry_after) || 60) }
			}
			if (!res || !res.data || typeof res.data !== 'object' || res.data.status === 'error')
			{
				return null
			}
			return res.data
		}
		catch (e)
		{
			log('live fetch failed', url, e)
			return null
		}
	}

	// the first .message element of an inserted HTML node (element or fragment)
	const firstMessage = node =>
	{
		if (!node)
		{
			return null
		}
		if (node.nodeType === Node.ELEMENT_NODE && node.matches('.message'))
		{
			return node
		}
		return typeof node.querySelector === 'function' ? node.querySelector('.message') : null
	}

	// A faded-out message leaves a comment node in its place, never an element: XF and themes space
	// messages with sibling rules (`.block--messages .message + .message { margin-top }`), and any
	// element left between two messages, even a hidden one, removes the gap under it. Comment nodes
	// are invisible to sibling selectors. They are found again by element id through this map.
	const fadedNodes = new Map() // element id -> comment node

	// the element with this id, or the faded placeholder (a comment node) that stands in for it
	const byId = id =>
	{
		const el = document.getElementById(id)
		if (el)
		{
			return el
		}
		const ph = fadedNodes.get(id)
		if (ph && ph.isConnected)
		{
			return ph
		}
		fadedNodes.delete(id)
		// a deleted-post placeholder rendered with the page (thread_view, post_macros::post_deleted) has no
		// element id: found by data-content, msgId() then gives it js-post-<id>
		const m = /^js-post-(\d+)$/.exec(id)
		const stub = m ? document.querySelector('.message--deleted.message--post[data-content="post-' + m[1] + '"]') : null
		if (stub)
		{
			msgId(stub)
			return stub
		}
		return null
	}

	const isFaded = node => !!node && node.nodeType === Node.COMMENT_NODE

	// posts carry their id on the .message itself (js-post-<id>); core conversation messages carry it on
	// an inner anchor span (convMessage-<id>, conversation_message_macros), so map both ways
	const MSG_SEL = '.message[id^="js-post-"], .message--conversationMessage'
	const msgId = m =>
	{
		if (m.id)
		{
			return m.id
		}
		// core's deleted-post placeholder (post_macros::post_deleted) carries its id only in data-content;
		// it gets the js-post-<id> every live lookup keys on (byId, faded placeholders, placement by id), so
		// a later undelete or permanent delete finds it
		const del = m.matches('.message--deleted.message--post') ? /^post-(\d+)$/.exec(m.getAttribute('data-content') || '') : null
		if (del)
		{
			m.id = 'js-post-' + del[1]
			return m.id
		}
		const a = m.querySelector('[id^="convMessage-"]')
		return a ? a.id : ''
	}
	const msgById = id =>
	{
		const n = id ? document.getElementById(id) : null
		return n ? (n.matches('.message') ? n : n.closest('.message')) : null
	}

	const reducedMotion = () => !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)

	// opacity only, over LIVE_FADE_MS: no height or position animation, so nothing around the element
	// moves while it runs; none at all with prefers-reduced-motion
	const fade = (el, show, done) =>
	{
		const finish = () =>
		{
			if (done)
			{
				const fn = done
				done = null
				fn()
			}
		}
		if (reducedMotion() || typeof el.animate !== 'function')
		{
			finish()
			return
		}
		try
		{
			const a = el.animate(show
				? [{ opacity: 0 }, { opacity: 1 }]
				: [{ opacity: 1 }, { opacity: 0 }], { duration: LIVE_FADE_MS, easing: 'ease-out', fill: show ? 'none' : 'forwards' })
			a.onfinish = finish
			a.oncancel = finish
		}
		catch (e)
		{
			finish()
		}
	}

	const inView = el =>
	{
		const r = el.getBoundingClientRect()
		return r.bottom > 0 && r.top < window.innerHeight
	}

	// Live changes above the reader (a post re-rendered, a reactions bar appearing, a post removed) must
	// not move what they are reading. Browser scroll anchoring cannot help when its anchor is inside the
	// replaced element, so keep the first message in view at the same place by hand.
	// skip: an element about to go (never the anchor); pin: keep this element in place instead
	// the bottom edge of a header stuck at the top of the window (the style's sticky navigation), or 0:
	// what sits under it is not being read
	const stuckTop = () =>
	{
		let top = 0
		for (const el of document.querySelectorAll('.p-navSticky, [data-xf-init~="sticky-header"], .p-staffBar'))
		{
			const r = el.getBoundingClientRect()
			if (!r.height || r.top > 1 || r.bottom <= top || r.bottom >= window.innerHeight / 2)
			{
				continue
			}
			const pos = window.getComputedStyle(el).position
			if (pos === 'sticky' || pos === 'fixed')
			{
				top = r.bottom
			}
		}
		return top
	}

	// nested or same-frame calls share one hold: the first saves the page's own value, the last frame
	// callback restores it (a save and restore per call would leave 'none' stuck on <html>)
	let anchorHolds = 0
	let anchorSaved = ''
	const keepReadingPosition = (fn, skip, pin) =>
	{
		let anchor = pin || null
		let top = pin ? pin.getBoundingClientRect().top : 0
		if (!anchor)
		{
			// the first message whose top is in view below a stuck header: a change to the message
			// above it (mostly scrolled away, e.g. its reactions bar appearing) then stays above the
			// reading point and is compensated; one tall message filling the screen anchors itself
			const visibleTop = stuckTop()
			let partial = null
			let partialTop = 0
			for (const m of document.querySelectorAll(MSG_SEL))
			{
				if (m === skip)
				{
					continue
				}
				const r = m.getBoundingClientRect()
				if (r.bottom <= visibleTop)
				{
					continue
				}
				if (r.top >= visibleTop)
				{
					if (r.top < window.innerHeight)
					{
						anchor = m
						top = r.top
					}
					break
				}
				if (!partial)
				{
					partial = m
					partialTop = r.top
				}
			}
			if (!anchor && partial)
			{
				anchor = partial
				top = partialTop
			}
		}
		// the browser's own anchoring would adjust too, after this, and move the page twice: off for this
		// change, back on in the next frame
		const root = document.scrollingElement || document.documentElement
		if (!anchorHolds++)
		{
			anchorSaved = root.style.overflowAnchor
			root.style.overflowAnchor = 'none'
		}
		let result
		try
		{
			const anchorId = anchor && !pin ? msgId(anchor) : ''
			result = fn()
			// the message being read may itself be among the replaced ones (an edit to it arriving in the
			// same batch as changes above it): measure its replacement, found by the same id
			const now = anchor && anchor.isConnected ? anchor : msgById(anchorId)
			if (now)
			{
				const shift = now.getBoundingClientRect().top - top
				if (Math.abs(shift) > 1)
				{
					window.scrollBy(0, shift)
				}
			}
		}
		finally
		{
			requestAnimationFrame(() =>
			{
				if (anchorHolds > 0 && !--anchorHolds)
				{
					root.style.overflowAnchor = anchorSaved
				}
			})
		}
		return result
	}

	// replaced or removed nodes stay reachable through XF.eventHandlers and tooltip triggers (core.js
	// keeps a strong reference to every element, and a tooltip shown for one stays on screen): the SPA's
	// shared helper releases them.  Without it (SPA off) nothing is released, as before.
	const releaseOld = nodes =>
	{
		const shared = XF.UssAcc && XF.UssAcc.releaseRemoved
		const list = (nodes || []).filter(n => n && n.nodeType === Node.ELEMENT_NODE && !n.isConnected)
		if (typeof shared !== 'function' || !list.length)
		{
			return
		}
		try
		{
			shared(list)
		}
		catch (e)
		{
			// a leak is better than a broken live update
		}
	}

	// keepId: leave a placeholder for the element's id, so a later state change (undelete, approval)
	// can put the message back in its place
	const fadeRemove = (el, keepId) =>
	{
		if (!el || el.nodeType !== Node.ELEMENT_NODE || !el.isConnected || el.hasAttribute('data-uss-rt-fading'))
		{
			return
		}
		el.setAttribute('data-uss-rt-fading', '1')
		const done = () =>
		{
			if (!el.isConnected)
			{
				return
			}
			// the gap closes at once (no height animation); what the member reads stays where it is
			keepReadingPosition(() =>
			{
				if (keepId && el.id)
				{
					const ph = document.createComment(' uss-rt-faded ' + el.id + ' ')
					fadedNodes.set(el.id, ph)
					el.replaceWith(ph)
				}
				else
				{
					el.remove()
				}
			}, el, endPin(el))
			releaseOld([el])
		}
		// out of view: nothing to see fading
		if (inView(el))
		{
			fade(el, false, done)
		}
		else
		{
			done()
		}
	}

	// a message element the member is editing (quick edit form), or has a menu open in (its "..." or
	// Share menu, a moderator's tools), is never replaced under them: the update is held until it closes
	const isEditing = el => !!(el && el.querySelector('form, textarea, [contenteditable="true"], .menu.is-active, .is-menuOpen'))

	// a post removed (or hidden from this viewer) while the member has it open in quick edit: the editor
	// and its draft stay, a notice says the post is gone, and Save is held back here, since the server
	// could only answer "post not found" with an error overlay.  The held update fades the post out
	// once the editor closes, as for every other viewer; a later visible render (restored) lifts it.
	const GONE_ATTR = 'data-uss-rt-gone'
	const markGone = el =>
	{
		const form = el.querySelector('form')
		if (el.hasAttribute(GONE_ATTR) || !form || !form.parentNode)
		{
			return
		}
		el.setAttribute(GONE_ATTR, '1')
		const hint = createEl('div', 'blockMessage blockMessage--warning blockMessage--small ussAcc-goneHint', XF.phrase('uss_acc_live_post_gone_editing'))
		hint.setAttribute('role', 'alert')
		hint.tabIndex = -1
		form.parentNode.insertBefore(hint, form)
	}
	const clearGone = el =>
	{
		el.removeAttribute(GONE_ATTR)
		el.querySelectorAll('.ussAcc-goneHint').forEach(h => h.remove())
	}
	// capture phase on the document: runs before XF's own ajax submit handler on the form, so neither
	// the request nor its error overlay happen; the draft stays in the editor to be copied
	document.addEventListener('submit', e =>
	{
		const msg = e.target instanceof HTMLFormElement ? e.target.closest('.message[' + GONE_ATTR + ']') : null
		if (!msg || !editFormPostId(e.target))
		{
			return
		}
		e.preventDefault()
		e.stopPropagation()
		const hint = msg.querySelector('.ussAcc-goneHint')
		if (hint)
		{
			hint.focus({ preventScroll: inView(hint) }) // brought into view only when it is off screen
		}
	}, true)

	// the form the member is typing in, when it is on screen below the messages container (the quick
	// reply) or inside one of its messages (quick edit): content inserted around it must not move it
	// under their fingers
	const pinnedComposer = container =>
	{
		const active = document.activeElement
		const form = active && active !== document.body && active.closest ? active.closest('form') : null
		if (!form)
		{
			return null
		}
		if (container.contains(form))
		{
			return form.closest('.message') && inView(form) ? form : null
		}
		if (!(container.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING))
		{
			return null
		}
		return inView(form) ? form : null
	}

	// a reader at the end of the page (chat-like): what follows the messages (the quick reply, the
	// pagination below them) stays where it is and the conversation grows upward, as in a messenger
	// "At the end" is decided from the element after the messages, not from the page end alone, so
	// growth below it (the Activity block's first show, the share buttons) never takes a reader out of
	// chat mode.
	const bottomPin = container =>
	{
		const block = container.closest('.block')
		const candidates = [
			document.querySelector('form.js-quickReply'),
			block ? block.querySelector('.block-outer--after') : null,
		]
		const el = candidates.find(c => c && c.getClientRects().length && inView(c)
			&& (container.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING)
			&& !container.contains(c)) || null
		if (!el)
		{
			return null
		}
		const root = document.scrollingElement || document.documentElement
		const atEnd = window.scrollY + window.innerHeight >= root.scrollHeight - 48
			|| el.getBoundingClientRect().bottom <= window.innerHeight + 1
		return atEnd ? el : null
	}

	// what to hold still for a change to the messages of `el`'s list (a live re-render, a removal, an
	// append): the composer the member types in, or the content after the messages for a reader at
	// the end; null = keepReadingPosition's own anchor (the message being read)
	const endPin = el =>
	{
		const container = (el && el.closest && el.closest('.js-replyNewMessageContainer')) || getMessagesContainer()
		return container ? (pinnedComposer(container) || bottomPin(container)) : null
	}

	// keepReadingPosition measures once; images and embeds in the new nodes size themselves later.  For
	// LIVE_GROW_MS the pin stays still against that growth of nodes before it: compensated by their own
	// height change, never more than the pin really moved (a scroll by the member, or the browser's own
	// anchoring, is never undone), and only while the pin is in view
	const holdPinWhileGrowing = (pin, nodes) =>
	{
		if (!pin || typeof ResizeObserver !== 'function')
		{
			return
		}
		const watch = (nodes || []).filter(n => n && n.nodeType === Node.ELEMENT_NODE && n.isConnected
			&& !n.contains(pin) && (n.compareDocumentPosition(pin) & Node.DOCUMENT_POSITION_FOLLOWING))
		if (!watch.length)
		{
			return
		}
		const heights = new Map(watch.map(n => [n, n.getBoundingClientRect().height]))
		let pinTop = pin.getBoundingClientRect().top
		const onScroll = () =>
		{
			pinTop = pin.getBoundingClientRect().top
		}
		let ro = null
		const stop = () =>
		{
			if (ro)
			{
				ro.disconnect()
				ro = null
				window.removeEventListener('scroll', onScroll)
			}
		}
		ro = new ResizeObserver(entries =>
		{
			if (!pin.isConnected || !inView(pin))
			{
				stop()
				return
			}
			let delta = 0
			for (const e of entries)
			{
				const n = e.target
				if (!n.isConnected)
				{
					heights.delete(n) // replaced since: its height is not growth
					continue
				}
				const h = n.getBoundingClientRect().height
				if (heights.has(n))
				{
					delta += h - heights.get(n)
				}
				heights.set(n, h)
			}
			const moved = pin.getBoundingClientRect().top - pinTop
			const shift = delta > 0 ? Math.min(delta, moved) : Math.max(delta, moved)
			if (Math.abs(shift) > 1 && (shift > 0) === (delta > 0))
			{
				window.scrollBy(0, shift)
			}
			pinTop = pin.getBoundingClientRect().top
		})
		window.addEventListener('scroll', onScroll, { passive: true })
		for (const n of watch)
		{
			ro.observe(n)
		}
		setTimeout(stop, LIVE_GROW_MS)
	}

	// append live nodes (messages, the new-messages notice) at the end of the messages container; the
	// stale "messages have been posted" notices go in the same step.  Keeps the composer in place while
	// the member types, fades the new nodes in, then activates them.
	// numeric id of a post (js-post-<id>) or a core conversation message (inner convMessage-<id> anchor)
	const postIdOf = el => toInt(msgId(el).replace(/^(js-post-|convMessage-)/, ''))

	const appendLive = (container, nodes) =>
	{
		const added = []
		const pin = endPin(container)
		keepReadingPosition(() =>
		{
			if (nodes.some(n => !n.matches('.js-newMessagesIndicator')))
			{
				for (const el of container.querySelectorAll('.js-newMessagesIndicator, .js-replyNoMessages'))
				{
					el.remove()
				}
			}
			for (const n of nodes)
			{
				// a post or conversation message that arrives late (a live fetch waiting out a 429, the
				// own-message fallback, catch-up ids, while the member's own reply brought newer ones) goes
				// before the first newer one of its kind, never after it
				const sel = n.matches('.message--post') ? ':scope > .message--post'
					: (n.matches('.message--conversationMessage') ? ':scope > .message--conversationMessage' : '')
				const id = sel ? postIdOf(n) : 0
				const next = id ? Array.from(container.querySelectorAll(sel)).find(m => postIdOf(m) > id) : null
				if (next)
				{
					next.before(n)
				}
				else
				{
					container.appendChild(n)
				}
				added.push(n)
			}
		}, null, pin)
		for (const n of added)
		{
			XF.activate(n)
			fade(n, true)
		}
		holdPinWhileGrowing(pin, added)
		return added
	}

	// insert messages (posts or conversation messages) at the end of the container, each activated like
	// a quick reply's; a message whose id is already on the page (an own quick reply raced us) is dropped
	const insertLiveMessages = (html, container, onDone) =>
	{
		XF.setupHtmlInsert(html, (node, data, onComplete) =>
		{
			const nodes = []
			const seen = new Set()
			// several top-level nodes come wrapped in XF's created container (as XF.Message.insertMessages)
			for (const n of (XF.isCreatedContainer(node) ? Array.from(node.childNodes) : [node]))
			{
				if (n.nodeType !== Node.ELEMENT_NODE)
				{
					continue
				}
				const id = n.matches('.message') ? msgId(n) : ''
				if (id && (seen.has(id) || document.getElementById(id)))
				{
					continue
				}
				seen.add(id)
				nodes.push(n)
			}
			onComplete(true)
			const added = nodes.length ? appendLive(container, nodes) : []
			if (onDone)
			{
				onDone(added)
			}
			return false
		})
	}

	// what this viewer opened in the old render (an expanded quote, a spoiler, ignored content shown)
	// stays open in the new one, when the blocks still line up one to one
	const keepViewerState = (el, fresh) =>
	{
		for (const [sel, cls] of [['.bbCodeBlock--expandable', 'is-expanded'], ['.bbCodeSpoiler-button, .bbCodeSpoiler-content', 'is-active']])
		{
			const was = el.querySelectorAll(sel)
			const now = fresh.querySelectorAll(sel)
			if (was.length !== now.length)
			{
				continue
			}
			was.forEach((o, i) =>
			{
				if (o.classList.contains(cls))
				{
					now[i].classList.add(cls)
				}
			})
		}
		if (!el.classList.contains('is-ignored') && fresh.classList.contains('is-ignored'))
		{
			fresh.classList.remove('is-ignored')
		}
		// the unread marker this viewer was shown stays until the next page load, as core's does: the live
		// insert marked the thread read (mark_read), so a re-render (an edit, a state change) comes back
		// without it while an unedited neighbour keeps it
		if (el.classList.contains('is-unread') && !fresh.classList.contains('is-unread'))
		{
			fresh.classList.add('is-unread')
			const was = el.querySelector('.message-newIndicator')
			const list = fresh.querySelector('.message-attribution-opposite')
			if (was && list && !list.querySelector('.message-newIndicator'))
			{
				// core wraps it in an <li> of that list (post_macros); a style may not
				list.prepend((was.closest('.message-attribution-opposite > li') || was).cloneNode(true))
			}
		}
	}

	// replace a whole message, or only its reactions bar, with the freshly rendered one
	// put one freshly rendered message in place of el (an element or a faded placeholder); returns the node
	// to activate, or null when nothing was changed
	// removed: an array collecting the replaced nodes for one releaseOld call (released at once without it)
	const applyFresh = (el, fresh, what, removed) =>
	{
		// a reactions bar is swapped under an open editor too: it sits in the (hidden) quick-edit target,
		// never in the edit form
		if (!fresh || !el || !el.isConnected || (!isFaded(el) && what !== 'react' && isEditing(el)))
		{
			return null
		}
		if (what === 'react' && !isFaded(el))
		{
			const oldList = el.querySelector('.js-reactionsList')
			const newList = fresh.querySelector('.js-reactionsList')
			const inForm = oldList ? oldList.closest('form, [contenteditable="true"]') : null
			if (!oldList || !newList || (inForm && el.contains(inForm)))
			{
				return null
			}
			oldList.replaceWith(newList)
			removed ? removed.push(oldList) : releaseOld([oldList])
			// the viewer's own React button (has-reaction, label, reaction id in its href) sits in the action
			// bar, outside the list, and changes when the viewer reacted from another tab or device; a stale
			// one would toggle the wrong way.  Its state is copied onto the existing element, so the
			// reaction handler bound to it stays live.
			const btnSel = '.actionBar-action--reaction, .actionBar [data-xf-init~="reaction"]'
			const oldBtn = el.querySelector(btnSel)
			const newBtn = fresh.querySelector(btnSel)
			if (oldBtn && newBtn && oldBtn.outerHTML !== newBtn.outerHTML)
			{
				oldBtn.className = newBtn.className
				for (const a of Array.from(newBtn.attributes))
				{
					if (a.name !== 'class' && a.name !== 'id')
					{
						oldBtn.setAttribute(a.name, a.value)
					}
				}
				oldBtn.innerHTML = newBtn.innerHTML
			}
			return newList
		}
		if (isFaded(el) && fadedNodes.get(fresh.id) === el)
		{
			fadedNodes.delete(fresh.id)
		}
		if (!isFaded(el))
		{
			keepViewerState(el, fresh)
		}
		el.replaceWith(fresh)
		if (el.nodeType === Node.ELEMENT_NODE)
		{
			removed ? removed.push(el) : releaseOld([el])
		}
		return fresh
	}

	const replaceMessage = (el, html, what) =>
	{
		XF.setupHtmlInsert(html, (node, data, onComplete) =>
		{
			const pin = endPin(el)
			const removed = []
			const target = keepReadingPosition(() => applyFresh(el, firstMessage(node), what, removed), null, pin)
			onComplete(true)
			if (target)
			{
				XF.activate(target)
				holdPinWhileGrowing(pin, [target])
			}
			releaseOld(removed)
			return false
		})
	}

	// every top-level .message in an inserted node (element or fragment)
	const allMessages = node =>
	{
		if (!node)
		{
			return []
		}
		if (node.nodeType === Node.ELEMENT_NODE && node.matches('.message'))
		{
			return [node]
		}
		if (typeof node.querySelectorAll !== 'function')
		{
			return []
		}
		return Array.from(node.querySelectorAll('.message')).filter(m => !m.parentElement || !m.parentElement.closest('.message'))
	}

	// ------------------------------------------------------------------ live UI (threads, dms, list)

	const Live = (() =>
	{
		let L = {} // XF.config.ussAccRt.live (+ XF.config.ussAccLiveUi)
		let page = null

		// fetch scheduling: key -> async fn; coalesced, jittered, visible tabs only, capped per minute
		const queue = new Map()
		let timer = null
		let waitVisible = false
		const fetchTimes = []
		let blockedUntil = 0 // ms: the server said 429, nothing is fetched before this
		let lastConvUnread = -1

		const configure = () =>
		{
			const rt = cfg && cfg.live && typeof cfg.live === 'object' ? cfg.live : {}
			const ui = XF.config && XF.config.ussAccLiveUi && typeof XF.config.ussAccLiveUi === 'object'
				? XF.config.ussAccLiveUi
				: {}
			L = Object.assign({}, ui, rt)
			L.perMin = Math.max(0, toInt(L.perMin === undefined ? 60 : L.perMin))
			lastConvUnread = XF.config && XF.config.visitorCounts
				? parseCount(XF.config.visitorCounts.conversations_unread)
				: -1
		}

		// ms to wait before the next fetch; 0 = go
		const rateOk = () =>
		{
			const blocked = blockedUntil - Date.now()
			if (blocked > 0)
			{
				return blocked
			}
			if (!L.perMin)
			{
				return 0 // 0 = no cap
			}
			const cutoff = Date.now() - 60000
			while (fetchTimes.length && fetchTimes[0] < cutoff)
			{
				fetchTimes.shift()
			}
			// two under the server's fixed one-minute bucket: request arrival order and clock skew never
			// push the 60th into the next request's bucket
			const cap = L.perMin > 4 ? L.perMin - 2 : L.perMin
			return fetchTimes.length < cap ? 0 : fetchTimes[fetchTimes.length - cap] + 60000 - Date.now() + 250
		}

		const arm = () =>
		{
			if (timer || !queue.size)
			{
				return
			}
			if (document.hidden)
			{
				waitVisible = true // hidden tabs fetch once, on becoming visible
				return
			}
			timer = setTimeout(flush, Math.max(LIVE_COALESCE_MS + Math.floor(Math.random() * jitterMax()), pace()))
		}

		// only a crowd needs spreading: no jitter for up to LIVE_JITTER_FREE viewers, then 20 ms per viewer;
		// the audience is unknown until the first presence round answers (or while it keeps failing)
		const jitterMax = () =>
		{
			if (!page || !page.pollPresence || !(page.viewerCount >= 0))
			{
				return LIVE_JITTER_UNKNOWN_MS
			}
			const n = page.viewerCount
			const crowd = Math.max(0, (n - LIVE_JITTER_FREE) * 20)
			if (crowd < LIVE_JITTER_MS)
			{
				return crowd
			}
			// past LIVE_JITTER_MS the window grows with the crowd so the board sees about LIVE_FETCH_RATE
			// requests a second per event, up to LIVE_JITTER_CAP_MS (a thread with thousands of viewers)
			return Math.min(LIVE_JITTER_CAP_MS, Math.max(LIVE_JITTER_MS, Math.floor(n * 1000 / LIVE_FETCH_RATE)))
		}

		// a further request inside one job (the flush loop counted the first): false when over the cap now
		const spend = () =>
		{
			if (rateOk() > 0)
			{
				return false
			}
			fetchTimes.push(Date.now())
			return true
		}

		// LiveController answered 429: wait as long as it says, in every job of this tab
		const backOff = seconds =>
		{
			blockedUntil = Math.max(blockedUntil, Date.now() + seconds * 1000)
		}

		// past half the per-minute budget, space fetches evenly instead of running into the cap and
		// stalling until the minute window frees up
		const pace = () =>
		{
			if (!L.perMin)
			{
				return 0
			}
			rateOk() // prunes entries older than a minute
			if (fetchTimes.length < L.perMin / 2)
			{
				return 0
			}
			// spaced a little wider than perMin, which leaves room for the alert toast fetch and the
			// member's other tabs (the server counts every live call of the member in one budget)
			return Math.max(0, fetchTimes[fetchTimes.length - 1] + Math.ceil(60000 / (L.perMin * 0.85)) - Date.now())
		}

		const enqueue = (key, fn) =>
		{
			queue.set(key, fn)
			arm()
		}

		// an update for a message the member has open in an editor is held, not dropped: once the editor
		// closes (saved or cancelled) retry(what) queues it again, so a cancel never leaves pre-edit
		// content.  Checked on a local timer, so nothing is queued or counted while the editor stays open.
		// An open menu in the message (isEditing) is held the same way.
		const holdWhileEditing = (p, key, getEl, what, retry) =>
		{
			if (!p.held)
			{
				p.held = new Map()
				p.detach.push(() => clearTimeout(p.heldTimer))
			}
			const prev = p.held.get(key)
			// a full re-render covers a reaction change
			p.held.set(key, { getEl, what: prev && prev.what === 'full' ? 'full' : what, retry })
			if (p.heldTimer)
			{
				return
			}
			const tick = () =>
			{
				p.heldTimer = null
				if (page !== p)
				{
					return
				}
				for (const [k, h] of Array.from(p.held))
				{
					const el = h.getEl()
					if (!el)
					{
						p.held.delete(k)
					}
					else if (isFaded(el) || !isEditing(el))
					{
						p.held.delete(k)
						h.retry(h.what)
					}
				}
				if (p.held.size)
				{
					p.heldTimer = setTimeout(tick, EDIT_HOLD_MS)
				}
			}
			p.heldTimer = setTimeout(tick, EDIT_HOLD_MS)
		}

		// ids a live insert has asked for and not placed yet: a change signalled meanwhile may postdate
		// the render, so it is replayed once they are on the page (replay null: the ids are fetched
		// again later, which renders them fresh)
		const settleLate = (inflight, late, ids, replay) =>
		{
			for (const id of ids)
			{
				inflight.delete(id)
				const what = late.get(id)
				late.delete(id)
				if (what && replay)
				{
					replay(id, what)
				}
			}
		}

		const flush = async () =>
		{
			timer = null
			if (document.hidden)
			{
				waitVisible = true
				return
			}

			// run what is queued now; events arriving meanwhile re-arm, so they get coalesced and paced too
			const jobs = Array.from(queue.keys())
			while (jobs.length)
			{
				const wait = rateOk()
				if (wait > 0)
				{
					timer = setTimeout(flush, wait)
					return
				}
				const key = jobs.shift()
				const fn = queue.get(key)
				queue.delete(key)
				if (!fn)
				{
					continue
				}
				fetchTimes.push(Date.now())
				try
				{
					await fn()
				}
				catch (e)
				{
					log('live job failed', key, e)
				}
			}
			arm()
		}

		const onVisible = () =>
		{
			if (spreadTimer)
			{
				clearTimeout(spreadTimer)
				spreadTimer = 0
				if (up && page)
				{
					runCatchUpWhenHeld(page)
				}
			}
			if (waitVisible)
			{
				waitVisible = false
				arm()
			}
			if (page && page.pollPresence)
			{
				page.pollPresence()
			}
		}

		// ------------------------------------------------ Activity block (presence + typing)

		const memberUrl = u =>
		{
			const tpl = typeof L.memberUrl === 'string' ? L.memberUrl : ''
			return tpl && tpl.includes('2147483647') ? tpl.replace('2147483647', String(u)) : ''
		}

		// the uss_acc_live_activity template's block; null when a style removed it (no Activity block)
		const buildActivity = () =>
		{
			const tpl = document.getElementById('ussAcc-liveActivityTpl')
			const block = tpl && tpl.content && tpl.content.firstElementChild ? tpl.content.firstElementChild.cloneNode(true) : null
			if (!block || !block.querySelector('.js-ussAccViewers') || !block.querySelector('.js-ussAccTyping'))
			{
				return null
			}
			block.hidden = true
			return block
		}

		// after the style's quick reply wherever it is; without one, after the messages block
		const placeActivity = block =>
		{
			const qr = document.querySelector('.js-quickReply')
			if (qr)
			{
				qr.after(block)
				return true
			}
			const container = document.querySelector('.js-replyNewMessageContainer')
			const anchor = container ? container.closest('.block') : null
			if (anchor)
			{
				anchor.after(block)
				return true
			}
			return false
		}

		const viewerItem = v =>
		{
			const li = createEl('li')
			const href = memberUrl(v.u)
			const link = createEl(href ? 'a' : 'span', 'avatar avatar--xxs')
			if (href)
			{
				link.setAttribute('href', href)
				link.setAttribute('data-xf-init', 'member-tooltip')
			}
			link.setAttribute('data-user-id', String(v.u))
			link.setAttribute('title', v.n || '')
			if (v.a)
			{
				const img = createEl('img')
				img.setAttribute('src', v.a)
				img.setAttribute('alt', v.n || '')
				img.setAttribute('loading', 'lazy')
				img.className = 'avatar-u' + v.u + '-s'
				link.appendChild(img)
			}
			else
			{
				const span = createEl('span')
				span.setAttribute('role', 'img')
				span.setAttribute('aria-label', v.n || '')
				if (v.d)
				{
					// as core's dynamic default avatar: per-member colours from the signed info claim
					link.classList.add('avatar--default', 'avatar--default--dynamic')
					link.style.backgroundColor = v.d[0]
					link.style.color = v.d[1]
					span.className = 'avatar-u' + v.u + '-s'
					span.textContent = v.d[2]
				}
				else
				{
					link.classList.add('avatar--default', 'avatar--default--text')
				}
				link.appendChild(span)
			}
			li.appendChild(link)
			return li
		}

		const renderActivity = p =>
		{
			const block = p.activity
			if (!block)
			{
				return
			}

			// viewers (presence), other members only, hidden-status entries never shown; an audience too big
			// for the list shows its size only (presence_stats, this member not counted)
			// sorted by member id: presence order follows Centrifugo's client ids, which would reshuffle the row
			const viewers = (p.viewers || []).filter(v => v.u !== myUid && !v.h).sort((a, b) => a.u - b.u)
			const crowd = !p.viewers && p.viewerCount > PRESENCE_LIST_MAX ? p.viewerCount - 1 : 0
			const shown = crowd || viewers.length
			const row = block.querySelector('.js-ussAccViewersRow') || block.querySelector('.js-ussAccViewers').parentNode
			const list = block.querySelector('.js-ussAccViewers')
			const more = block.querySelector('.js-ussAccViewersMore')
			const key = crowd ? 'n' + crowd : viewers.map(v => v.u + ':' + (v.a || (v.d ? v.d[2] : ''))).join(',')
			if (key !== p.viewersKey)
			{
				p.viewersKey = key
				// diffed by member: avatars (and their member tooltips) of viewers who stay are kept, so a
				// join or leave on a busy thread changes one avatar instead of rebuilding the row
				const old = new Map()
				for (const li of Array.from(list.children))
				{
					old.set(li.getAttribute('data-uss-key'), li)
				}
				const added = []
				let at = list.firstElementChild
				for (const v of crowd ? [] : viewers.slice(0, VIEWERS_MAX))
				{
					const k = v.u + ':' + (v.a || (v.d ? v.d[2] : ''))
					let li = old.get(k)
					if (li)
					{
						old.delete(k)
					}
					else
					{
						li = viewerItem(v)
						li.setAttribute('data-uss-key', k)
						added.push(li)
					}
					if (li === at)
					{
						at = at.nextElementSibling
					}
					else
					{
						list.insertBefore(li, at)
					}
				}
				const gone = Array.from(old.values())
				gone.forEach(li => li.remove())
				releaseOld(gone)
				const extra = crowd || viewers.length - VIEWERS_MAX
				const setMore = n =>
				{
					if (more)
					{
						more.textContent = n > 0 ? XF.phrase('uss_acc_live_x_more', { '{count}': formatCount(n) }) : ''
					}
				}
				setMore(extra)
				if (list.firstChild)
				{
					added.forEach(li => XF.activate(li))
					// the heap is one avatar high and wraps: avatars that do not fit move to the hidden second
					// line instead of showing as a cut slice, and are counted in "N more"
					requestAnimationFrame(() =>
					{
						if (p.viewersKey !== key || !list.firstElementChild)
						{
							return
						}
						const top = list.firstElementChild.offsetTop
						let clipped = 0
						for (const li of list.children)
						{
							if (li.offsetTop > top)
							{
								clipped++
							}
						}
						if (clipped)
						{
							setMore(Math.max(0, extra) + clipped)
						}
					})
				}
			}
			if (row)
			{
				row.hidden = !shown
			}

			// typing
			const typingEl = block.querySelector('.js-ussAccTyping')
			const t = Date.now()
			const names = []
			for (const [u, entry] of Array.from(p.typers))
			{
				if (entry.until <= t)
				{
					p.typers.delete(u)
				}
				else
				{
					names.push(entry.n || '?')
				}
			}
			let text = ''
			// two and three names have their own phrases ("A and B", "A, B and C"): a joined list cannot say
			// "and" in every language.  Without them (a page rendered before 1.2.2) the joined list stays.
			const listed = names.length === 2 ? 'uss_acc_live_x_and_y_are_typing'
				: (names.length === 3 ? 'uss_acc_live_x_y_and_z_are_typing' : '')
			if (names.length === 1)
			{
				text = XF.phrase('uss_acc_live_x_is_typing', { '{name}': names[0] })
			}
			else if (listed && XF.phrases && XF.phrases[listed])
			{
				text = XF.phrase(listed, { '{name1}': names[0], '{name2}': names[1], '{name3}': names[2] || '' })
			}
			else if (names.length > 1 && names.length <= 3)
			{
				text = XF.phrase('uss_acc_live_x_are_typing', { '{names}': names.join(typeof L.commaSeparator === 'string' ? L.commaSeparator : ', ') })
			}
			else if (names.length > 3)
			{
				text = XF.phrase('uss_acc_live_several_typing')
			}
			if (typingEl.textContent !== text)
			{
				typingEl.textContent = text
			}
			typingEl.hidden = !text

			// once the block has shown on this page it keeps its place (only fades out when empty), and so
			// does each row once it has shown (has-viewers / has-typed, uss_acc_live.less): content after it,
			// and the page height under a reader at the bottom, stay put.  An emptied block collapses once
			// it is out of view (collapseActivity), where nobody sees what follows it move.
			if (shown)
			{
				block.classList.add('has-viewers')
			}
			if (text)
			{
				block.classList.add('has-typed')
			}
			if (shown || text)
			{
				p.activityShown = true
				block.hidden = false
				block.classList.remove('is-empty')
				if (p.activityIo)
				{
					p.activityIo.disconnect()
					p.activityIo = null
				}
			}
			else if (p.activityShown)
			{
				block.classList.add('is-empty')
				if (!p.activityIo && typeof IntersectionObserver === 'function')
				{
					// the first callback reports the current state: a block already out of view goes at once
					p.activityIo = new IntersectionObserver(entries =>
					{
						if (!entries[entries.length - 1].isIntersecting)
						{
							collapseActivity(p)
						}
					})
					p.activityIo.observe(block)
				}
			}
			else
			{
				block.hidden = true
			}

			// next expiry
			clearTimeout(p.typingTimer)
			p.typingTimer = null
			if (p.typers.size)
			{
				let soonest = Infinity
				for (const entry of p.typers.values())
				{
					soonest = Math.min(soonest, entry.until)
				}
				p.typingTimer = setTimeout(() =>
				{
					if (page === p)
					{
						renderActivity(p)
					}
				}, Math.max(100, soonest - Date.now() + 50))
			}
		}

		// an emptied Activity block out of view gives its room back.  Below the window nothing on screen
		// moves; above it, the content under it stays where it is on screen (pinned by keepReadingPosition:
		// no message is in view there to anchor on, and the browser's own anchoring is off meanwhile).
		const collapseActivity = p =>
		{
			const block = p.activity
			if (page !== p || !block || !block.isConnected || !block.classList.contains('is-empty'))
			{
				return
			}
			const r = block.getBoundingClientRect()
			if (r.bottom > 0 && r.top < window.innerHeight)
			{
				return
			}
			if (p.activityIo)
			{
				p.activityIo.disconnect()
				p.activityIo = null
			}
			p.activityShown = false
			const collapse = () =>
			{
				block.hidden = true
				block.classList.remove('is-empty', 'has-viewers', 'has-typed')
			}
			let pin = null
			if (r.bottom <= 0)
			{
				// the first rendered box after the block, at any depth of its ancestors' later siblings
				for (let n = block; n && !pin && n !== document.body; n = n.parentElement)
				{
					for (let s = n.nextElementSibling; s; s = s.nextElementSibling)
					{
						if (s.getClientRects().length)
						{
							pin = s
							break
						}
					}
				}
			}
			if (pin)
			{
				keepReadingPosition(collapse, null, pin)
			}
			else
			{
				collapse()
			}
		}

		const setupActivity = p =>
		{
			if (!L.presence && !L.typing)
			{
				return
			}
			const block = buildActivity()
			if (!block || !placeActivity(block))
			{
				return
			}
			p.activity = block
			if (!L.presence)
			{
				const row = block.querySelector('.js-ussAccViewersRow')
				if (row)
				{
					row.hidden = true
				}
			}

			if (L.presence)
			{
				p.presenceAt = 0
				// Every visible viewer polls, so the list (O(viewers) per reply) is fetched only for a small
				// audience; a big one costs a count per round, and polls less often as it grows.
				const gap = () => Math.min(PRESENCE_POLL_MAX_MS, PRESENCE_POLL_MS * Math.max(1, p.viewerCount / 100))
				p.pollPresence = () =>
				{
					if (page !== p || document.hidden || p.polling || Date.now() - p.presenceAt < gap() - 1000)
					{
						return
					}
					p.polling = true
					p.presenceAt = Date.now()
					presence(p.ch, true)
						.catch(() => -1) // presence_stats refused: fall back to the list
						.then(n =>
						{
							if (page !== p)
							{
								return null
							}
							if (n > PRESENCE_LIST_MAX)
							{
								p.viewerCount = n
								p.viewers = null
								return null
							}
							return presence(p.ch).then(list =>
							{
								p.viewerCount = Math.max(n, list.length)
								p.viewers = list
							})
						})
						.then(() =>
						{
							if (page === p)
							{
								renderActivity(p)
							}
						})
						.catch(() =>
						{
							// presence off in the namespace, not subscribed yet, no leader: try next round
						})
						.finally(() =>
						{
							p.polling = false
						})
				}
				// first round once the subscription is up, then every 20 s while visible
				subscribedPromise(p.ch).then(ok =>
				{
					if (ok && page === p)
					{
						p.pollPresence()
					}
				})
				p.presenceTimer = setInterval(p.pollPresence, PRESENCE_POLL_MS)
			}
		}

		const onTyping = (p, info) =>
		{
			if (!L.typing || !p.activity || !info || info.u === myUid)
			{
				return
			}
			p.typers.set(info.u, { n: info.n, until: Date.now() + TYPING_SHOW_MS })
			// a member typing who is not in "Viewing now" yet joined since the last presence round (up to
			// PRESENCE_POLL_MS ago): one early round makes both agree.  Once per member per page and at most
			// one every 5 s, never for a crowd (count only, no list), so a busy thread adds no rounds.
			if (p.pollPresence && Array.isArray(p.viewers) && !p.viewers.some(v => v.u === info.u)
				&& !p.earlyPolled.has(info.u) && Date.now() - p.earlyPollAt > 5000)
			{
				p.earlyPolled.add(info.u)
				p.earlyPollAt = Date.now()
				p.presenceAt = 0 // past pollPresence's interval guard, once
				p.pollPresence()
			}
			renderActivity(p)
		}

		const stopTyping = (p, u) =>
		{
			if (p.typers && p.typers.delete(u))
			{
				renderActivity(p)
			}
		}

		// publish {t:'typing'} while the quick reply editor receives input; nothing after a submit
		const setupTypingSender = p =>
		{
			if (!L.typing)
			{
				return
			}
			const form = document.querySelector('.js-quickReply')
			if (!form)
			{
				return
			}
			let suppressUntil = 0
			const onInput = e =>
			{
				if (Date.now() < suppressUntil || page !== p || (e && e.isComposing))
				{
					return
				}
				publishTyping(p.ch)
			}
			const onSubmit = () =>
			{
				suppressUntil = Date.now() + 3000
				typingSentAt.delete(p.ch)
				if (p.kind === 'dm')
				{
					setTimeout(() => page === p && renderSeen(p), 1500)
				}
			}
			const onBlur = e =>
			{
				// focus moving inside the form (editor toolbar, attachment button) is not leaving it
				if (e.relatedTarget && form.contains(e.relatedTarget))
				{
					return
				}
				typingSentAt.delete(p.ch) // typing again later announces at once
			}
			form.addEventListener('input', onInput, true)
			form.addEventListener('submit', onSubmit, true)
			form.addEventListener('ajax-submit:before', onSubmit)
			form.addEventListener('ajax-submit:response', onSubmit)
			form.addEventListener('focusout', onBlur)
			p.detach.push(() =>
			{
				form.removeEventListener('input', onInput, true)
				form.removeEventListener('submit', onSubmit, true)
				form.removeEventListener('ajax-submit:before', onSubmit)
				form.removeEventListener('ajax-submit:response', onSubmit)
				form.removeEventListener('focusout', onBlur)
			})
		}

		// ------------------------------------------------ "New replies below"

		// A live reply that lands below the window while the member reads further up changes nothing on
		// screen (the page keeps their place), so a small button at the bottom of the window says so and
		// scrolls to the first one.  It goes once that reply comes into view, on a click, and with the page.
		// Not for the member's own messages, nor for one already in view.
		const isOwnMessage = el =>
		{
			const a = el.querySelector('.message-cell--user [data-user-id], .message-user [data-user-id]')
			return !!a && toInt(a.getAttribute('data-user-id')) === myUid
		}

		const hideNewBelow = p =>
		{
			const nb = p ? p.newBelow : null
			if (!nb)
			{
				return
			}
			p.newBelow = null
			nb.io.disconnect()
			window.removeEventListener('resize', nb.place)
			nb.button.remove()
		}

		const showNewBelow = (p, added) =>
		{
			const label = XF.phrases && XF.phrases.uss_acc_live_new_replies_below
			if (page !== p || p.newBelow || !label || typeof IntersectionObserver !== 'function')
			{
				return
			}
			const vh = window.innerHeight
			const first = added.find(n => n.isConnected && n.matches('.message') && !n.matches('.js-newMessagesIndicator')
				&& !isOwnMessage(n) && n.getBoundingClientRect().top >= vh)
			if (!first)
			{
				return
			}

			const button = createEl('button', 'button button--primary ussAcc-newBelow')
			button.type = 'button'
			button.appendChild(createEl('span', 'button-text ussAcc-newBelow-text', label))
			const icon = createEl('span', 'ussAcc-newBelow-icon')
			icon.setAttribute('aria-hidden', 'true')
			button.appendChild(icon)

			// clear of a bar fixed to the bottom of the window (the cookie notice, a style's phone navigation)
			const place = () =>
			{
				const h = window.innerHeight
				let offset = 0
				if (typeof document.elementsFromPoint === 'function')
				{
					for (const el of document.elementsFromPoint(window.innerWidth / 2, h - 2))
					{
						if (button.contains(el) || el === document.body || el === document.documentElement || el.closest('.ussAcc-toasts'))
						{
							continue
						}
						const pos = window.getComputedStyle(el).position
						const r = el.getBoundingClientRect()
						if ((pos === 'fixed' || pos === 'sticky') && r.top > h / 2)
						{
							offset = Math.max(offset, Math.round(h - r.top))
						}
					}
				}
				button.style.setProperty('--ussAcc-newBelow-offset', offset + 'px')
			}

			const io = new IntersectionObserver(entries =>
			{
				if (entries[entries.length - 1].isIntersecting)
				{
					hideNewBelow(p)
				}
			})
			p.newBelow = { button, io, place }

			button.addEventListener('click', () =>
			{
				let keyboard = false
				try
				{
					keyboard = button.matches(':focus-visible')
				}
				catch (e)
				{
					// no :focus-visible: treated as a pointer click
				}
				hideNewBelow(p)
				if (!first.isConnected)
				{
					return
				}
				// its top just under a stuck header
				const top = window.scrollY + first.getBoundingClientRect().top - stuckTop() - 8
				window.scrollTo({ top: Math.max(0, top), behavior: reducedMotion() ? 'auto' : 'smooth' })
				// the button is gone: a keyboard user continues from the reply, not from the top of the page
				if (keyboard)
				{
					if (!first.hasAttribute('tabindex'))
					{
						first.setAttribute('tabindex', '-1')
					}
					first.focus({ preventScroll: true })
				}
			})

			document.body.appendChild(button)
			place()
			window.addEventListener('resize', place, { passive: true })
			io.observe(first)
		}

		// ------------------------------------------------ threads

		// Core threads/new-posts (posts after the last date shown): the fallback when uss-acc/live/post
		// (and so its catch-up mode, fetchThreadAfter) is missing or failed.  Core returns the newest 3
		// at most, plus an id-less "there are more posts" notice linking the oldest one left out, and it
		// always returns the newest 3, so it cannot be paged forward.
		const fetchNewPosts = async p =>
		{
			if (page !== p)
			{
				return
			}
			const container = getMessagesContainer()
			const base = p.marker.getAttribute('data-uss-rt-href')
			if (!container || !base)
			{
				return
			}
			// post dates have one-second precision: two replies saved in the same second as the newest one
			// shown would be skipped by after=<last date>, so ask from one second earlier and drop what is
			// already on the page before inserting
			const lastDate = getLastDate(p.marker)
			const data = await liveAjax('GET', base + (base.includes('?') ? '&' : '?') + 'after=' + Math.max(0, lastDate - 1))
			// an older lastDate only means a live insert ran while this was in flight: posts already shown
			// are dropped below by id, the rest were missed and are still merged (appendLive orders by id,
			// setLastDate never moves back)
			if (page !== p || !data || !data.html || typeof data.html.content !== 'string' || !toInt(data.lastDate))
			{
				return
			}
			const tpl = document.createElement('template')
			tpl.innerHTML = data.html.content
			for (const m of Array.from(tpl.content.querySelectorAll('[id^="js-post-"]')))
			{
				if (byId(m.id))
				{
					(m.closest('.message') || m).remove()
				}
				else
				{
					p.newPosts.delete(toInt(m.id.slice(8)))
				}
			}
			// The notice means more than 3 posts are newer than `after`.  Since `after` is one second before
			// the last date, it always links the post shown last here, and one more new post than the 3
			// returned may or may not exist: the reply cannot tell.  Treat it as a gap: insert none of them,
			// keep the last date, and link to the first new post instead (never skip posts silently).
			let gap = false
			for (const n of Array.from(tpl.content.children))
			{
				if (n.matches('.message') && !n.matches('[id^="js-post-"]'))
				{
					gap = true
					n.remove()
				}
			}
			if (gap)
			{
				showNewPostsIndicator(p.marker, null, true)
				return
			}
			if (!tpl.content.querySelector('.message'))
			{
				setLastDate(p.marker, data.lastDate)
				return
			}
			data.html.content = tpl.innerHTML
			setLastDate(p.marker, data.lastDate)
			insertLiveMessages(data.html, container, added =>
			{
				startFollow(p)
				showNewBelow(p, added)
			})
		}

		// Catch-up by id (requestCatchUp): the ids of the thread's posts from `from` [date, id] on, from
		// live/post's after mode, paged by its cursor.  `from` lies LATE_COMMIT_SLACK_S before the newest
		// date the page showed when the gap began, so a reply that committed late is found too; ids on
		// the page, or below its first post (an earlier page), are skipped.  The rest go through fetchNew
		// like event ids (rendered, de-duplicated and placed by id), or, beyond CATCHUP_POSTS_MAX, XF's
		// notice links them.  A failed reply falls back to core new-posts, so nothing is skipped silently.
		const fetchThreadAfter = async (p, from) =>
		{
			const container = getMessagesContainer()
			if (page !== p || !container)
			{
				return
			}
			if (!L.postUrl)
			{
				await fetchNewPosts(p)
				return
			}
			const shown = Array.from(container.querySelectorAll(':scope > .message--post')).map(postIdOf).filter(Boolean)
			const first = shown.length ? Math.min(...shown) : 0
			const missing = new Map()
			let cursor = from
			for (let round = 0; ; round++)
			{
				if (round && !spend())
				{
					enqueue('catchup-more', () => fetchThreadAfter(p, cursor))
					break
				}
				const data = await liveAjax('POST', L.postUrl, {
					thread_id: toInt(p.marker.getAttribute('data-uss-rt-thread')),
					after_date: cursor[0],
					after_id: cursor[1],
				})
				if (page !== p)
				{
					return
				}
				if (data && data.rateLimited)
				{
					backOff(data.retryAfter)
					enqueue('catchup-more', () => fetchThreadAfter(p, cursor))
					break
				}
				if (!data || !Array.isArray(data.posts))
				{
					if (!data || !data.gone)
					{
						await fetchNewPosts(p)
					}
					break
				}
				for (const pair of data.posts)
				{
					const id = Array.isArray(pair) ? toInt(pair[0]) : 0
					if (id && id > first && !byId('js-post-' + id) && !p.newPosts.has(id))
					{
						missing.set(id, toInt(pair[1]))
					}
				}
				const next = Array.isArray(data.next) ? [toInt(data.next[0]), toInt(data.next[1])] : null
				if (!next || missing.size > CATCHUP_POSTS_MAX
					|| next[0] < cursor[0] || (next[0] === cursor[0] && next[1] <= cursor[1]))
				{
					break
				}
				cursor = next
			}
			if (missing.size > CATCHUP_POSTS_MAX)
			{
				showNewPostsIndicator(p.marker, null, true, Math.max(0, Math.min(...missing.values()) - 1))
				return
			}
			if (missing.size)
			{
				for (const [id, date] of missing)
				{
					p.newPosts.set(id, date)
				}
				enqueue('newposts', () => fetchNew(p))
			}
		}

		// New posts by the ids their 'post' events carried, rendered for this viewer by uss-acc/live/post
		// (LIVE_POSTS_MAX per request, oldest first): none is skipped however many arrive while the tab
		// is hidden.  A failed request keeps its ids for the next event and shows XF's notice meanwhile; a
		// 429 waits and retries.  The last date only moves past posts that were rendered or are gone.
		// one run per page at a time: a second flush (events arriving during a request re-arm the queue)
		// would otherwise ask for the same ids again, since they leave newPosts only once answered
		const fetchNew = async p =>
		{
			if (p.newBusy)
			{
				p.newAgain = true
				return
			}
			p.newBusy = true
			try
			{
				await fetchNewRun(p)
			}
			finally
			{
				p.newBusy = false
				if (p.newAgain && page === p)
				{
					p.newAgain = false
					enqueue('newposts', () => fetchNew(p))
				}
			}
		}

		const fetchNewRun = async p =>
		{
			if (page !== p)
			{
				return
			}
			const container = getMessagesContainer()
			if (!container)
			{
				return
			}
			if (!L.postUrl)
			{
				p.newPosts.clear()
				await fetchNewPosts(p)
				return
			}
			const ids = []
			for (const id of Array.from(p.newPosts.keys()).sort((a, b) => a - b))
			{
				if (byId('js-post-' + id))
				{
					p.newPosts.delete(id)
				}
				else
				{
					ids.push(id)
				}
			}
			for (let i = 0; i < ids.length; i += LIVE_POSTS_MAX)
			{
				if (i && !spend())
				{
					enqueue('newposts', () => fetchNew(p))
					return
				}
				const chunk = ids.slice(i, i + LIVE_POSTS_MAX)
				for (const id of chunk)
				{
					p.postInflight.add(id)
				}
				const params = { post_ids: chunk.join(','), thread_id: toInt(p.marker.getAttribute('data-uss-rt-thread')), mark_read: 1 }
				// the newest post shown: posts on a later page than it (XF's paging) come back as `beyond`
				const shown = Array.from(container.querySelectorAll(':scope > .message--post')).map(postIdOf).filter(Boolean)
				if (shown.length)
				{
					params.page_last = Math.max(...shown)
				}
				const data = await liveAjax('POST', L.postUrl, params)
				if (page !== p)
				{
					return
				}
				if (data && data.rateLimited)
				{
					settleLate(p.postInflight, p.postLate, chunk, null)
					backOff(data.retryAfter)
					enqueue('newposts', () => fetchNew(p))
					return
				}
				if (!data || (!data.html && !Array.isArray(data.gone)))
				{
					settleLate(p.postInflight, p.postLate, chunk, null)
					showNewPostsIndicator(p.marker, null, true)
					return
				}
				// posts on the thread's next page: the last date stays before them, so XF's notice links the
				// first of them
				const beyond = new Set(Array.isArray(data.beyond) ? data.beyond.map(toInt) : [])
				let date = 0
				for (const id of chunk)
				{
					if (!beyond.has(id))
					{
						date = Math.max(date, p.newPosts.get(id) || 0)
					}
					p.newPosts.delete(id)
				}
				setLastDate(p.marker, date)
				const replay = (id, what) => queuePost(p, id, what) // a post that is gone stays off the page
				// this page has reached its size: it stops growing, as a reload would show it, and from now on
				// behaves as an earlier page (XF's notice linking the new posts, no catch-up)
				const pageFull = () =>
				{
					if (beyond.size && page === p)
					{
						p.latest = false
						p.newPosts.clear()
						// not shown here after all: an alert about one of them may toast
						for (const id of beyond)
						{
							liveInserted.delete(id)
						}
						showNewPostsIndicator(p.marker, null, true)
					}
				}
				if (data.html && data.html.content)
				{
					insertLiveMessages(data.html, container, added =>
					{
						startFollow(p)
						showNewBelow(p, added)
						settleLate(p.postInflight, p.postLate, chunk, replay)
						pageFull()
					})
				}
				else
				{
					settleLate(p.postInflight, p.postLate, chunk, replay)
					pageFull()
				}
				if (beyond.size)
				{
					return // the later chunks are newer still
				}
			}
		}

		const queueNewPost = (p, postId, date) =>
		{
			if (postId)
			{
				p.newPosts.set(postId, date)
			}
			enqueue('newposts', () => fetchNew(p))
		}

		// A thread quick reply (load_extra) answers with the 3 newest posts after its last_date and, when
		// there are more, core's id-less "There are more posts to display" notice in front of them, which
		// QuickReply would leave between posts for good (last_date falls behind while a live fetch waits out
		// a 429).  Capture on the document runs before QuickReply.afterSubmit: the notice is taken out, and
		// once XF has inserted the reply the live queue brings the skipped posts (in id order, appendLive),
		// or, with nothing queued, XF's own notice goes at the end.
		// A thread or conversation reply also answers with every message after the last_date it sent, which
		// may include one a live fetch inserted while the reply was in flight (another member's, or the
		// member's own after OWN_REPLY_CHECK_MS); XF.Message.insertMessages has no id check, so those go too.
		document.addEventListener('ajax-submit:response', e =>
		{
			const p = page
			const form = e.target
			const d = e.data
			if (!p || (p.kind !== 'thread' && p.kind !== 'dm') || !(form instanceof HTMLFormElement) || !form.matches('.js-quickReply')
				|| !d || d.errors || d.exception || !d.html || typeof d.html.content !== 'string')
			{
				return
			}
			const tpl = document.createElement('template')
			tpl.innerHTML = d.html.content
			let gap = false
			let dup = false
			for (const n of Array.from(tpl.content.children))
			{
				const id = n.matches('.message') ? msgId(n) : ''
				if (id && byId(id))
				{
					n.remove()
					dup = true
				}
				else if (p.kind === 'thread' && n.matches('.message') && !n.matches('[id^="js-post-"]'))
				{
					n.remove()
					gap = true
				}
			}
			if (gap || dup)
			{
				d.html.content = tpl.innerHTML
			}
			if (!gap)
			{
				return
			}
			const input = form.querySelector('input[name="last_date"]')
			const before = input ? toInt(input.value) : 0
			setTimeout(() =>
			{
				if (page !== p)
				{
					return
				}
				if (p.newPosts.size)
				{
					enqueue('newposts', () => fetchNew(p))
				}
				else if (before)
				{
					// from the pre-reply date (afterSubmit has moved last_date past the gap); a link to the
					// first skipped post, since loading in place would repeat the reply's posts
					showNewPostsIndicator(p.marker, null, true, before)
				}
			}, 0)
		}, true)

		// Once live messages extend a page past what the server rendered, a reload or a shared link of
		// the old URL would land on the wrong page or post. From then on the URL follows the message being
		// read: XF's own permalink for it (threads/<thread>/post-<id>, direct-messages/replies/<id>), taken
		// from the message's attribution link, so route filters and custom routes are respected.
		// The SPA replaces the URL itself (XF.UssAcc.Spa.replaceUrl), so its own current URL, scroll position
		// and anchor follow too and Back / Forward stay right; without the SPA a plain replaceState does.
		const messageLink = el =>
		{
			const id = msgId(el)
			const pid = id.startsWith('js-post-') ? id.slice(8) : ''
			const mid = id.startsWith('convMessage-') ? id.slice(12) : ''
			const sel = pid
				? 'a[href*="/post-' + pid + '"]'
				: (mid ? 'a[href*="/replies/' + mid + '/"]' : '')
			const a = sel ? el.querySelector(sel) : null
			return a ? a.href : ''
		}

		const followUrl = p =>
		{
			if (page !== p || !p.follow)
			{
				return
			}
			const container = getMessagesContainer() || document
			const line = Math.round(window.innerHeight / 3)
			let reading = null
			for (const m of container.querySelectorAll(MSG_SEL))
			{
				if (m.getBoundingClientRect().top <= line)
				{
					reading = m
				}
				else
				{
					break
				}
			}
			const href = reading ? messageLink(reading) : ''
			if (!href)
			{
				return
			}
			try
			{
				const u = new URL(href, location.href)
				const path = u.pathname + u.search
				if (u.origin === location.origin && path !== location.pathname + location.search)
				{
					const spa = XF.UssAcc.Spa
					if (!spa || typeof spa.replaceUrl !== 'function' || !spa.replaceUrl(path))
					{
						history.replaceState(history.state, '', path)
					}
				}
			}
			catch (e)
			{
				// ignore
			}
		}

		const startFollow = p =>
		{
			if (page !== p)
			{
				return
			}
			if (!p.follow)
			{
				p.follow = true
				const onScroll = () =>
				{
					clearTimeout(p.followTimer)
					p.followTimer = setTimeout(() => followUrl(p), URL_FOLLOW_MS)
				}
				window.addEventListener('scroll', onScroll, { passive: true })
				p.detach.push(() =>
				{
					window.removeEventListener('scroll', onScroll)
					clearTimeout(p.followTimer)
				})
			}
			clearTimeout(p.followTimer)
			p.followTimer = setTimeout(() => followUrl(p), URL_FOLLOW_MS)
		}

		// posts re-rendered for this viewer (edits, reactions, state changes), up to LIVE_POSTS_MAX per
		// request: a burst of edits and reactions costs one fetch, not one per post
		// one run per page at a time, as fetchNew: a flush re-armed during a request would start a second
		// run, and two replies for one post can arrive out of order (an older reactions bar, or a gone that
		// fades a post undeleted meanwhile, would win).  Wants arriving meanwhile wait in postWant.
		const fetchPosts = async p =>
		{
			if (p.postsBusy)
			{
				p.postsAgain = true
				return
			}
			p.postsBusy = true
			try
			{
				await fetchPostsRun(p)
			}
			finally
			{
				p.postsBusy = false
				if ((p.postsAgain || p.postWant.size) && page === p)
				{
					p.postsAgain = false
					enqueue('posts', () => fetchPosts(p))
				}
			}
		}

		const holdPost = (p, id, what) => holdWhileEditing(p, 'post:' + id, () => byId('js-post-' + id), what, w => queuePost(p, id, w))

		const fetchPostsRun = async p =>
		{
			const want = p.postWant
			p.postWant = new Map()
			if (page !== p || !L.postUrl)
			{
				return
			}
			const ids = []
			for (const [id, what] of want)
			{
				const el = byId('js-post-' + id)
				// a post open in an editor is still asked for: only the reply says whether it is gone (the
				// member is told, Save is held back) or still visible.  Either way nothing is applied under
				// the editor: the reply below holds it until the editor closes
				if (el && !(what === 'react' && isFaded(el)))
				{
					ids.push(id)
				}
			}
			// over the cap or answered 429: what is not done yet goes back in the queue (a newer request for
			// the same post wins; a full re-render covers a reaction)
			const requeue = rest =>
			{
				for (const id of rest)
				{
					if (p.postWant.get(id) !== 'full')
					{
						p.postWant.set(id, want.get(id))
					}
				}
				enqueue('posts', () => fetchPosts(p))
			}
			for (let i = 0; i < ids.length && page === p; i += LIVE_POSTS_MAX)
			{
				if (i && !spend())
				{
					requeue(ids.slice(i))
					return
				}
				const chunk = ids.slice(i, i + LIVE_POSTS_MAX)
				const data = await liveAjax('POST', L.postUrl, chunk.length === 1
					? { post_id: chunk[0], thread_id: toInt(p.marker.getAttribute('data-uss-rt-thread')) }
					: { post_ids: chunk.join(','), thread_id: toInt(p.marker.getAttribute('data-uss-rt-thread')) })
				if (page !== p)
				{
					return
				}
				if (data && data.rateLimited)
				{
					backOff(data.retryAfter)
					requeue(ids.slice(i))
					return
				}
				if (!data)
				{
					continue // failed: left as it is until the next change to these posts
				}
				// single-post replies say gone:true; batch replies list the ids this viewer cannot see
				const gone = data.gone === true ? chunk : (Array.isArray(data.gone) ? data.gone.map(toInt) : [])
				for (const id of gone)
				{
					const el = byId('js-post-' + id)
					if (el && !isFaded(el) && isEditing(el))
					{
						// the editor keeps its text; the member is told the post is gone and Save is held back
						markGone(el)
						holdPost(p, id, 'full')
						continue
					}
					fadeRemove(el, true)
				}
				if (data.html && data.html.content)
				{
					XF.setupHtmlInsert(data.html, (node, d, onComplete) =>
					{
						const targets = []
						const removed = []
						// computed before the change: a reactions bar or an edit on the last post must not
						// push the quick reply down under a reader at the end
						const pin = endPin(null)
						keepReadingPosition(() =>
						{
							for (const fresh of allMessages(node))
							{
								const id = postIdOf(fresh) // a deleted placeholder gets its js-post-<id> here
								const cur = id && want.has(id) ? byId('js-post-' + id) : null
								const what = cur ? want.get(id) : ''
								if (cur && !isFaded(cur) && what !== 'react' && isEditing(cur))
								{
									clearGone(cur) // visible again (restored): its Save works once more
									holdPost(p, id, what) // an editor opened during the request
									continue
								}
								const t = cur ? applyFresh(cur, fresh, what, removed) : null
								if (t)
								{
									targets.push(t)
								}
							}
						}, null, pin)
						onComplete(true)
						for (const t of targets)
						{
							XF.activate(t)
						}
						holdPinWhileGrowing(pin, targets)
						releaseOld(removed)
						return false
					})
				}
			}
		}

		const queuePost = (p, postId, what) =>
		{
			const el = byId('js-post-' + postId)
			if (!el)
			{
				// asked for by a live insert and not placed yet: its render may predate this change
				if (p.postInflight.has(postId) && p.postLate.get(postId) !== 'full')
				{
					p.postLate.set(postId, what)
				}
				return // not on this page
			}
			if (what === 'react' && isFaded(el))
			{
				return // faded out for this viewer: only a state change can bring it back
			}
			// a full re-render covers a reaction change too
			if (p.postWant.get(postId) !== 'full')
			{
				p.postWant.set(postId, what)
			}
			enqueue('posts', () => fetchPosts(p))
		}

		const onThread = (p, data, info) =>
		{
			switch (data.t)
			{
				case 'typing':
					onTyping(p, info)
					return

				case 'resync':
					requestCatchUp(p)
					return

				case 'post':
				{
					const author = toInt(data.user_id)
					stopTyping(p, author)
					const postId = toInt(data.post_id)
					// own reply: quick reply shows it, unless it was saved in the same second as a post
					// inserted live (see OWN_REPLY_CHECK_MS); then the live fetch brings it
					if (author && author === myUid)
					{
						if (p.latest && p.live && postId)
						{
							setTimeout(() =>
							{
								if (page === p && !byId('js-post-' + postId))
								{
									queueNewPost(p, postId, toInt(data.post_date))
								}
							}, OWN_REPLY_CHECK_MS)
						}
						return
					}
					if (byId('js-post-' + postId))
					{
						return // on the page (or faded out here): post_state re-fetches it
					}
					// the same second as the newest post shown is still new (dates have 1 s precision)
					if (toInt(data.post_date) < getLastDate(p.marker))
					{
						// an older post approved or undeleted (it keeps its post_date) that this viewer never had
						// rendered, so post_state finds nothing to re-fetch, or a reply that committed after a
						// newer-dated one (post_date is the request start, events go out in commit order): fetch
						// it by id when it belongs between the posts this page shows (on the last page: above
						// the first one).  Date 0 keeps last_date where it is; appendLive places it by id.
						const container = getMessagesContainer()
						const ids = container && p.live && L.postUrl && postId
							? Array.from(container.querySelectorAll(':scope > .message--post')).map(postIdOf).filter(Boolean)
							: []
						if (ids.length && postId > Math.min(...ids) && (p.latest || postId < Math.max(...ids)))
						{
							queueNewPost(p, postId, 0)
						}
						return
					}
					if (!p.latest)
					{
						// an earlier page: its posts stay as they are; say there is more, link to it
						showNewPostsIndicator(p.marker, data, true)
						bumpTitleCount('p' + toInt(data.post_id))
					}
					else if (p.live)
					{
						noteLiveInserted(postId, () => page === p)
						bumpTitleCount('p' + postId)
						if (p.catchDeferred && p.catchFrom !== null)
						{
							runCatchUpNow(p) // brings this post and any the render -> subscribe window missed
						}
						else
						{
							queueNewPost(p, postId, toInt(data.post_date))
						}
					}
					else
					{
						showNewPostsIndicator(p.marker, data)
						bumpTitleCount('p' + toInt(data.post_id))
					}
					return
				}

				case 'post_edit':
					// the member's own edit from another tab or device is applied too; only the tab
					// that saved it (quick edit already shows the result) skips it.  ownEdits is filled
					// by this tab's own edit-form submit, so the signal needs no editor id
					if (p.live && !isOwnRecentEdit(toInt(data.post_id)))
					{
						queuePost(p, toInt(data.post_id), 'full')
					}
					return

				case 'post_state':
					if (p.live)
					{
						queuePost(p, toInt(data.post_id), 'full')
					}
					return

				case 'thread_state':
				{
					// the thread was hidden, deleted or merged away (no state): re-fetch every post shown,
					// pinned to this thread_id.  live/post fades them out where this viewer may no longer
					// see them (all of them after a merge) and re-renders them for viewDeleted viewers
					const container = p.live ? getMessagesContainer() : null
					if (container)
					{
						for (const el of container.querySelectorAll(':scope > .message--post'))
						{
							queuePost(p, postIdOf(el), 'full')
						}
					}
					return
				}

				case 'react':
					if (p.live && data.content_type === 'post')
					{
						queuePost(p, toInt(data.content_id), 'react')
					}
			}
		}

		// ------------------------------------------------ direct messages (core conversation view)

		const dmMessageEl = id =>
		{
			const anchor = document.getElementById('convMessage-' + id)
			return anchor ? anchor.closest('.message') : null
		}

		// one request per message id (live/dm-message), oldest first; an id leaves dmPending only once
		// its request was answered, so a 429 or the per-minute cap re-queues the rest instead of leaving a
		// hole in the conversation
		// one run per page at a time, as fetchNew: ids stay in dmPending until answered
		const fetchDmNew = async p =>
		{
			if (p.dmBusy)
			{
				p.dmAgain = true
				return
			}
			p.dmBusy = true
			try
			{
				await fetchDmNewRun(p)
			}
			finally
			{
				p.dmBusy = false
				if (p.dmAgain && page === p)
				{
					p.dmAgain = false
					enqueue('dmnew', () => fetchDmNew(p))
				}
			}
		}

		const fetchDmNewRun = async p =>
		{
			const ids = Array.from(p.dmPending.keys()).sort((a, b) => a - b)
			let sent = false
			for (const id of ids)
			{
				if (page !== p)
				{
					return
				}
				if (!p.dmPending.has(id) || dmMessageEl(id))
				{
					p.dmPending.delete(id)
					continue
				}
				const container = document.querySelector('.js-replyNewMessageContainer')
				if (!container || !p.msgUrl)
				{
					return
				}
				if (sent && !spend())
				{
					enqueue('dmnew', () => fetchDmNew(p))
					return
				}
				sent = true
				// the newest one marks the conversation read, as opening it would (core actionView): this
				// tab is visible (enqueue runs visible only), which also publishes dm_read for "Seen"
				const params = { message_id: id }
				if (id === ids[ids.length - 1] && document.visibilityState === 'visible')
				{
					params.mark_read = 1
				}
				p.dmInflight.add(id)
				const data = await liveAjax('POST', p.msgUrl, params)
				if (page !== p)
				{
					return
				}
				if (data && data.rateLimited)
				{
					settleLate(p.dmInflight, p.dmLate, [id], null)
					backOff(data.retryAfter)
					enqueue('dmnew', () => fetchDmNew(p))
					return
				}
				const date = p.dmPending.get(id)
				p.dmPending.delete(id)
				const replay = (mid, what) => queueDmMessage(p, mid, what)
				if (!data || data.gone || !data.html || dmMessageEl(id))
				{
					settleLate(p.dmInflight, p.dmLate, [id], dmMessageEl(id) ? replay : null)
					continue
				}
				setLastDate(p.marker, toInt(data.message_date) || date)
				insertLiveMessages(data.html, container, added =>
				{
					renderSeen(p)
					startFollow(p)
					showNewBelow(p, added)
					settleLate(p.dmInflight, p.dmLate, [id], replay)
				})
			}
		}

		// Catch-up by id (requestCatchUp): the ids of the conversation's messages from `from` [date, id]
		// on, from live/dm-message's after mode, paged by its cursor (`next`).  `from` lies
		// LATE_COMMIT_SLACK_S before the newest date shown when the gap began (a message can commit after
		// a newer-dated one); ids already shown are skipped, the rest go through fetchDmNew.  A failed
		// request (null) is asked again on the next reconnect; a reply without message_ids (gone) stops
		// the catch-up for this page only, not for the later pages of an SPA session.  Ids below the
		// first message shown (an earlier page, when the last page spans less than the slack) are skipped.
		const fetchDmAfter = async (p, from) =>
		{
			const container = document.querySelector('.js-replyNewMessageContainer')
			if (page !== p || p.dmAfterMissing || !p.msgUrl || !container)
			{
				return
			}
			const shown = Array.from(container.querySelectorAll(':scope > .message--conversationMessage')).map(postIdOf).filter(Boolean)
			const first = shown.length ? Math.min(...shown) : 0
			let cursor = from
			let queued = false
			for (let round = 0; ; round++)
			{
				if (round && !spend())
				{
					enqueue('catchup-more', () => fetchDmAfter(p, cursor))
					break
				}
				const data = await liveAjax('POST', p.msgUrl, {
					conversation_id: toInt(p.marker.getAttribute('data-uss-rt-dm')),
					after_date: cursor[0],
					after_id: cursor[1],
				})
				if (page !== p)
				{
					return
				}
				if (data && data.rateLimited)
				{
					backOff(data.retryAfter)
					enqueue('catchup-more', () => fetchDmAfter(p, cursor))
					break
				}
				if (!data)
				{
					break // network error, stale CSRF token, XF error: transient, the next reconnect asks again
				}
				if (!Array.isArray(data.message_ids))
				{
					p.dmAfterMissing = true // gone: not asked again on this page
					break
				}
				for (const id of data.message_ids.map(toInt))
				{
					if (id && id > first && !dmMessageEl(id) && !p.dmPending.has(id))
					{
						p.dmPending.set(id, 0)
						queued = true
					}
				}
				// a full page (server cap DM_AFTER_MAX) carries the cursor of its last row
				const next = Array.isArray(data.next) && data.message_ids.length >= DM_AFTER_MAX
					? [toInt(data.next[0]), toInt(data.next[1])] : null
				if (!next || next[0] < cursor[0] || (next[0] === cursor[0] && next[1] <= cursor[1]))
				{
					break
				}
				cursor = next
			}
			if (queued)
			{
				enqueue('dmnew', () => fetchDmNew(p))
			}
		}

		// one request per message at a time, a full re-render covering a reaction: two in flight could
		// answer out of order and the older render would win.  A change arriving meanwhile waits in dmWant
		// and is fetched once the running request has been answered.
		const queueDmMessage = (p, id, what) =>
		{
			if (!dmMessageEl(id))
			{
				// asked for by a live insert and not placed yet: its render may predate this change
				if (p.dmInflight.has(id) && p.dmLate.get(id) !== 'full')
				{
					p.dmLate.set(id, what)
				}
				return
			}
			if (p.dmWant.get(id) !== 'full')
			{
				p.dmWant.set(id, what)
			}
			const key = 'dm:' + id
			const hold = w => holdWhileEditing(p, key, () => dmMessageEl(id), w, h => queueDmMessage(p, id, h))
			const job = async () =>
			{
				if (p.dmRunning.has(id))
				{
					return // the running request queues this again when it ends
				}
				const want = p.dmWant.get(id)
				p.dmWant.delete(id)
				const el = dmMessageEl(id)
				if (!want || page !== p || !el || !p.msgUrl)
				{
					return
				}
				if (want !== 'react' && isEditing(el))
				{
					hold(want) // open in an editor: applied once it closes
					return
				}
				p.dmRunning.add(id)
				let data
				try
				{
					data = await liveAjax('POST', p.msgUrl, { message_id: id })
				}
				finally
				{
					p.dmRunning.delete(id)
					if (p.dmWant.has(id) && page === p)
					{
						enqueue(key, job)
					}
				}
				const current = dmMessageEl(id)
				if (page !== p || !data || !current)
				{
					return
				}
				if (data.rateLimited)
				{
					backOff(data.retryAfter)
					if (p.dmWant.get(id) !== 'full')
					{
						p.dmWant.set(id, want)
					}
					enqueue(key, job)
				}
				else if ((data.gone || want !== 'react') && isEditing(current))
				{
					hold(data.gone ? 'full' : want) // an editor opened during the request
				}
				else if (data.gone)
				{
					fadeRemove(current)
				}
				else if (data.html)
				{
					replaceMessage(current, data.html, want)
				}
			}
			enqueue(key, job)
		}

		const messageUserId = el =>
		{
			const u = el.querySelector('.message-cell--user [data-user-id], .message-user [data-user-id]')
			return u ? toInt(u.getAttribute('data-user-id')) : 0
		}

		const messageDate = el =>
		{
			const time = el.querySelector('.message-attribution-main time[data-timestamp], time[data-timestamp]')
			return time ? toInt(time.getAttribute('data-timestamp')) : 0
		}

		// "Seen" under the last own message once another recipient's last_read_date reaches it
		const renderSeen = p =>
		{
			if (!p.seen || page !== p)
			{
				return
			}
			const container = document.querySelector('.js-replyNewMessageContainer')
			if (!container)
			{
				return
			}
			let lastOwn = null
			for (const el of container.querySelectorAll('.message'))
			{
				if (messageUserId(el) === myUid)
				{
					lastOwn = el
				}
			}
			let readMax = 0
			for (const d of p.readDates.values())
			{
				readMax = Math.max(readMax, d)
			}

			const show = lastOwn && readMax && messageDate(lastOwn) && messageDate(lastOwn) <= readMax ? lastOwn : null
			const stale = Array.from(container.querySelectorAll('.ussAcc-seen')).filter(el => !show || !show.contains(el))
			const add = show && !show.querySelector('.ussAcc-seen')
			if (!stale.length && !add)
			{
				return
			}
			// the mark moving down from an earlier message must not move what the member reads; at the end
			// (or while typing) the reply form stays put and the messages grow upward, as for other live changes
			keepReadingPosition(() =>
			{
				for (const el of stale)
				{
					el.remove()
				}
				if (add)
				{
					const mark = createEl('div', 'ussAcc-seen', XF.phrase('uss_acc_live_seen'))
					const anchor = show.querySelector('.message-main') || show.querySelector('.message-cell--main') || show
					anchor.appendChild(mark)
				}
			}, null, endPin(container))
		}

		const onDm = (p, data, info) =>
		{
			switch (data.t)
			{
				case 'typing':
					onTyping(p, info)
					return

				case 'resync':
					requestCatchUp(p)
					return

				case 'dm':
				{
					const id = toInt(data.message_id)
					const author = toInt(data.user_id)
					stopTyping(p, author)
					if (id && author && author === myUid && p.latest)
					{
						// own message: the core reply form shows it, unless it was saved in the same second
						// as a message inserted live; fetch it by id then
						setTimeout(() =>
						{
							if (page === p && !dmMessageEl(id))
							{
								p.dmPending.set(id, toInt(data.message_date))
								enqueue('dmnew', () => fetchDmNew(p))
							}
						}, OWN_REPLY_CHECK_MS)
						return
					}
					// de-duplicated by id only: message_date is the request start, not the publish order, so
					// an older date can still be a message this page has not shown (a dm event is sent on
					// insert only, never for an old message)
					if (!id || (author && author === myUid) || dmMessageEl(id) || !p.latest)
					{
						return
					}
					bumpTitleCount('m' + id)
					if (p.catchDeferred && p.catchFrom !== null)
					{
						runCatchUpNow(p) // brings this message and any the render -> subscribe window missed
						return
					}
					p.dmPending.set(id, toInt(data.message_date))
					enqueue('dmnew', () => fetchDmNew(p))
					return
				}

				case 'dm_edit':
					queueDmMessage(p, toInt(data.message_id), 'full')
					return

				case 'react':
					if (data.content_type === 'conversation_message')
					{
						queueDmMessage(p, toInt(data.content_id), 'react')
					}
					return

				case 'dm_read':
				{
					const u = toInt(data.user_id)
					const d = toInt(data.last_read_date)
					if (u && u !== myUid && d > (p.readDates.get(u) || 0))
					{
						p.readDates.set(u, d)
						renderSeen(p)
					}
				}
			}
		}

		// ------------------------------------------------ direct-messages/ list

		// the rows' .block-body of the core conversation_list template (filter bar and pagenav stay)
		const listBody = scope =>
		{
			const block = scope && typeof scope.querySelector === 'function'
				? scope.querySelector('.block[data-type="conversation"]')
				: null
			return block ? (block.querySelector(':scope > .block-container > .block-body') || block.querySelector('.block-body')) : null
		}

		const refreshList = async p =>
		{
			if (page !== p)
			{
				return
			}
			const body = listBody(document)
			if (!body || body.querySelector('input:checked') || document.querySelector('.menu.is-active'))
			{
				return // a selection or an open menu: never reshuffle under the member
			}
			const data = await liveAjax('GET', window.location.href)
			if (page !== p || !data || !data.html)
			{
				return
			}
			XF.setupHtmlInsert(data.html, (node, d, onComplete) =>
			{
				// a lone top-level block is the node itself: wrap it so querySelector finds it
				let scope = node
				if (node.nodeType === Node.ELEMENT_NODE)
				{
					scope = document.createDocumentFragment()
					scope.appendChild(node)
				}
				const freshBody = listBody(scope)
				if (!freshBody || !body.isConnected || body.querySelector('input:checked'))
				{
					onComplete(true)
					return false
				}
				body.replaceWith(freshBody)
				onComplete(true)
				XF.activate(freshBody)
				releaseOld([body])
				return false
			})
		}

		// ------------------------------------------------ page scan / cleanup

		const cleanup = () =>
		{
			queue.clear()
			clearTimeout(timer)
			timer = null
			waitVisible = false
			fadedNodes.clear() // placeholders of the page being left
			if (!page)
			{
				return
			}
			const p = page
			page = null
			clearInterval(p.presenceTimer)
			clearTimeout(p.typingTimer)
			if (p.activityIo)
			{
				p.activityIo.disconnect()
				p.activityIo = null
			}
			hideNewBelow(p)
			for (const fn of p.detach)
			{
				try
				{
					fn()
				}
				catch (e)
				{
					// ignore
				}
			}
			if (p.activity)
			{
				p.activity.remove()
			}
		}

		const markerFor = kind =>
		{
			for (const el of document.querySelectorAll(kind === 'thread' ? '[data-uss-rt-thread][data-uss-rt-channel]' : '[data-uss-rt-dm][data-uss-rt-channel]'))
			{
				if (localWants.has(el.getAttribute('data-uss-rt-channel')))
				{
					return el
				}
			}
			return null
		}

		const newPage = (kind, marker) => ({
			kind,
			marker,
			ch: marker ? marker.getAttribute('data-uss-rt-channel') : null,
			typers: new Map(),
			viewers: null, // presence list; null until known, or while the audience is too big for it
			viewerCount: -1, // members on the channel (this one included); -1 = not known yet
			viewersKey: null,
			detach: [],
			postWant: new Map(), // post id -> 'full' | 'react', fetched together
			newPosts: new Map(), // post id -> post_date of 'post' events not inserted yet
			postInflight: new Set(), // post ids a live insert asked for and has not placed yet
			postLate: new Map(), // post id -> 'full' | 'react' signalled while in postInflight
			dmWant: new Map(), // message id -> 'full' | 'react' waiting for its re-render
			dmRunning: new Set(), // message ids with a re-render request out
			dmInflight: new Set(), // message ids a live insert asked for and has not placed yet
			dmLate: new Map(), // message id -> 'full' | 'react' signalled while in dmInflight
			catchFrom: null, // date a pending catch-up asks from (requestCatchUp); null = none pending
			renderedAt: 0, // ms epoch the page's HTML was rendered (0 = unknown / from the SPA cache)
			catchSkippable: false, // the pending catch-up is the page-load one (see runCatchUpWhenHeld)
			catchDeferred: false, // page-load catch-up folded into the next post / dm event's fetch
			follow: false, // the URL follows the message being read (after live inserts extend the page)
			followTimer: null,
			dmPending: new Map(),
			dmAfterMissing: false, // live/dm-message's after mode answered without message_ids (gone)
			readDates: new Map(),
			activity: null,
			presenceTimer: null,
			typingTimer: null,
			pollPresence: null,
			presenceAt: 0,
			earlyPolled: new Set(), // members whose typing brought an early presence round (onTyping)
			earlyPollAt: 0,
			activityIo: null, // IntersectionObserver collapsing an emptied Activity block out of view
			newBelow: null, // the "New replies below" button and its observer (showNewBelow)
		})

		const scan = () =>
		{
			const thread = markerFor('thread')
			const dm = thread ? null : markerFor('dm')
			const marker = thread || dm
			const template = document.documentElement.getAttribute('data-template') || ''
			const isList = !marker && template === 'conversation_list' && L.dm !== false

			if (page && ((marker && page.marker === marker && marker.isConnected) || (isList && page.kind === 'list')))
			{
				return // the same page (uss-acc:navigated also fires for the first load)
			}
			cleanup()

			if (thread)
			{
				const p = newPage('thread', thread)
				p.latest = thread.getAttribute('data-uss-rt-latest') === '1'
				p.live = thread.getAttribute('data-uss-rt-live') === '1'
				if (thread.getAttribute('data-uss-rt-post-url'))
				{
					L.postUrl = L.postUrl || thread.getAttribute('data-uss-rt-post-url')
				}
				page = p
				setupActivity(p)
				setupTypingSender(p)
				requestCatchUp(p, renderTime())
			}
			else if (dm)
			{
				const p = newPage('dm', dm)
				p.latest = dm.getAttribute('data-uss-rt-latest') === '1'
				p.msgUrl = dm.getAttribute('data-uss-rt-msg-url') || L.dmUrl || ''
				p.seen = dm.getAttribute('data-uss-rt-seen') === '1'
				page = p
				setupActivity(p)
				setupTypingSender(p)
				requestCatchUp(p, renderTime())
			}
			else if (isList)
			{
				page = newPage('list', null)
			}
			firstScanDone = true
		}

		// when the page's HTML was rendered: the navigation start for the document's own page, now for a
		// frame the SPA has just fetched, 0 (unknown) for a frame from the SPA cache
		let firstScanDone = false
		const renderTime = () =>
		{
			if (!firstScanDone)
			{
				return Math.floor(performance.timeOrigin || 0)
			}
			return navFromCache ? 0 : Date.now()
		}

		const onEvent = (ch, data, info) =>
		{
			if (ch === (cfg && cfg.ch))
			{
				if (page && page.kind === 'list')
				{
					const p = page
					if (data.t === 'dm_new')
					{
						enqueue('list', () => refreshList(p))
					}
					else if (data.t === 'counts')
					{
						const n = parseCount(data.conversations_unread)
						if (lastConvUnread >= 0 && n !== lastConvUnread)
						{
							enqueue('list', () => refreshList(p))
						}
					}
				}
				if (data.t === 'counts')
				{
					lastConvUnread = parseCount(data.conversations_unread)
				}
				return
			}

			if (!page || ch !== page.ch)
			{
				return
			}

			if (page.kind === 'thread')
			{
				onThread(page, data, info)
			}
			else if (page.kind === 'dm')
			{
				onDm(page, data, info)
			}
		}

		// Catch-up.  A page receives nothing while its channel is not held, so publications are lost:
		// - between the server render and the first subscription (full load, SPA hop, a back/forward frame
		//   from the SPA cache that may be minutes old);
		// - while the connection is down (network loss, idle close, bfcache, leader failover: a new leader
		//   starts with its own socket down);
		// - while the channel alone is down on a live socket ('resync' from the transport).
		// The latest page then fetches what it missed by id (fetchThreadAfter / fetchDmAfter) once its
		// channel is held, through the queue (jitter, visible tabs only, cap).  catchFrom keeps the earliest
		// date still owed, so a live insert meanwhile cannot move the catch-up past the gap.  A thread page
		// without live posts gets XF's notice from the next post event instead: a catch-up would mark the
		// thread read for posts this member never sees.
		const canCatchUp = p => !!(p && p.ch && p.latest && (p.kind === 'dm' || (p.kind === 'thread' && p.live)))

		// renderedAt: set for the page-load catch-up only (requestCatchUp from scan); any other gap (socket
		// down, channel resync) makes the pending catch-up a mandatory one
		const markCatchUp = (p, renderedAt) =>
		{
			if (!canCatchUp(p))
			{
				return
			}
			const from = Math.max(0, getLastDate(p.marker) - LATE_COMMIT_SLACK_S)
			p.catchFrom = p.catchFrom === null ? from : Math.min(p.catchFrom, from)
			if (renderedAt === undefined)
			{
				p.catchSkippable = false
				p.catchDeferred = false
			}
			else
			{
				p.renderedAt = renderedAt
				p.catchSkippable = renderedAt > 0
			}
		}

		const runCatchUpNow = p =>
		{
			p.catchDeferred = false
			// read when the job runs: a later markCatchUp merges into the queued one (min), never replaces it
			enqueue('catchup', () =>
			{
				if (page !== p || p.catchFrom === null)
				{
					return
				}
				const from = [p.catchFrom, 0]
				p.catchFrom = null
				return p.kind === 'thread' ? fetchThreadAfter(p, from) : fetchDmAfter(p, from)
			})
		}

		// A subscribe that times out leaves catchFrom set: the next 'up' or 'resync' tries again.
		// The page-load catch-up costs one PHP request per page view, almost always for nothing.  When the
		// channel is held within CATCHUP_FRESH_MS of the render, it is folded into the next post / dm
		// event instead: that event fetches everything after catchFrom (by id) in place of its own single
		// post, so a post published in the render -> subscribe window still shows, at no extra request.
		// A page that gets no further event keeps such a post hidden until reload (documented).
		const runCatchUpWhenHeld = p =>
		{
			if (!canCatchUp(p) || p.catchFrom === null)
			{
				return
			}
			subscribedPromise(p.ch).then(ok =>
			{
				if (!ok || page !== p || p.catchFrom === null)
				{
					return
				}
				if (p.catchSkippable && p.renderedAt && Date.now() - p.renderedAt <= CATCHUP_FRESH_MS)
				{
					p.catchSkippable = false
					p.catchDeferred = true
					return
				}
				p.catchSkippable = false
				runCatchUpNow(p)
			})
		}

		const requestCatchUp = (p, renderedAt) =>
		{
			markCatchUp(p, renderedAt)
			runCatchUpWhenHeld(p)
		}

		let up = false
		let everUp = false
		let spreadTimer = 0
		const onState = isUp =>
		{
			clearTimeout(spreadTimer)
			if (!isUp)
			{
				if (up)
				{
					markCatchUp(page)
				}
				up = false
				return
			}
			up = true
			if (!everUp)
			{
				everUp = true
				runCatchUpWhenHeld(page)
				return
			}
			// back after a drop: when Centrifugo restarts every open page on the board reconnects within
			// seconds, so the catch-ups of background tabs are spread rather than all sent to PHP at once; a
			// page in front catches up now (and a background one as soon as it comes to the front: onVisible)
			if (document.visibilityState === 'visible')
			{
				runCatchUpWhenHeld(page)
				return
			}
			const p = page
			spreadTimer = setTimeout(() =>
			{
				spreadTimer = 0
				if (up && page === p)
				{
					runCatchUpWhenHeld(p)
				}
			}, Math.floor(Math.random() * CATCHUP_SPREAD_MS))
		}

		return {
			configure,
			scan,
			cleanup,
			onEvent,
			onVisible,
			onState,
			getPage: () => page,
			// the same per-minute budget for live calls made outside the queue (the alert toast)
			budgetWait: rateOk,
			trySpend: spend,
			backOff,
		}
	})()

	// ------------------------------------------------------------------ live forum activity (1.2.5)

	// Page 1 of a forum's thread list (forum_view marker .ussAcc-rtForum) counts the forum channel's `forum`
	// signals for posts by other members and shows a bar at the top of the thread list; its Show button
	// reloads the page (through the SPA when it runs).  Nothing is fetched before that click, so the
	// signals cost no PHP request.  Signals lost while the channel was not held are not caught up: the
	// bar is a hint, and the reload it offers shows the real list.

	const ForumBar = (() =>
	{
		let state = null // { marker, ch, id, count, bar, text } of the forum page on screen

		const markerFor = () =>
		{
			for (const el of document.querySelectorAll('[data-uss-rt-forum][data-uss-rt-channel]'))
			{
				if (localWants.has(el.getAttribute('data-uss-rt-channel')))
				{
					return el
				}
			}
			return null
		}

		const cleanup = () =>
		{
			if (!state)
			{
				return
			}
			const s = state
			state = null
			if (s.bar)
			{
				s.bar.remove()
			}
		}

		const scan = () =>
		{
			const marker = markerFor()
			if (state && marker && state.marker === marker && marker.isConnected)
			{
				return // the same page (uss-acc:navigated also fires for the first load)
			}
			cleanup()
			if (marker)
			{
				state = {
					marker,
					ch: marker.getAttribute('data-uss-rt-channel'),
					id: toInt(marker.getAttribute('data-uss-rt-forum')),
					count: 0,
					bar: null,
					text: null,
				}
			}
		}

		// '' while the phrases are missing (a page rendered before the option was turned on): no bar
		const label = count =>
		{
			const phrases = XF.phrases || {}
			if (count === 1 && phrases.uss_acc_live_one_new_post_in_forum)
			{
				return phrases.uss_acc_live_one_new_post_in_forum
			}
			const shown = count > FORUM_COUNT_MAX ? FORUM_COUNT_MAX + '+' : String(count)
			return String(phrases.uss_acc_live_x_new_posts_in_forum || '').replace('{count}', shown)
		}

		// the same page again, fresh: an SPA navigation that skips the SPA's page cache, else a reload.
		// The hash is dropped: the SPA treats a URL that differs from the current one only in its hash as
		// an in-page jump, not a load.
		const reload = () =>
		{
			const spa = XF.UssAcc.Spa
			if (spa && typeof spa.go === 'function')
			{
				Promise.resolve(spa.go(window.location.href.split('#')[0], { bypassCache: true }))
					.catch(e => log('forum reload failed', e))
				return
			}
			window.location.reload()
		}

		// at the top of the thread list block (the marker sits just before it), else right after the marker
		const place = (s, bar) =>
		{
			const block = s.marker.nextElementSibling
			const container = block && block.matches('.block') ? block.querySelector(':scope > .block-container') : null
			if (container)
			{
				container.prepend(bar)
			}
			else
			{
				s.marker.after(bar)
			}
		}

		const render = s =>
		{
			const text = label(s.count)
			const show = XF.phrases && XF.phrases.uss_acc_live_show
			if (!text || !show)
			{
				return
			}
			if (s.bar)
			{
				s.text.textContent = text
				return
			}

			// grid rows 0fr -> 1fr (uss_acc_live.less): the bar grows from nothing instead of pushing the
			// list down in one jump
			const bar = createEl('div', 'ussAcc-forumBar')
			const clip = createEl('div', 'ussAcc-forumBar-clip')
			const row = createEl('div', 'block-row block-row--minor block-row--highlighted ussAcc-forumBar-row')
			const textEl = createEl('span', 'ussAcc-forumBar-text')
			// a polite live region: the first count and later ones are read out without moving focus
			textEl.setAttribute('role', 'status')
			const button = createEl('button', 'button button--link button--small ussAcc-forumBar-show', show)
			button.type = 'button'
			button.addEventListener('click', reload)
			row.appendChild(textEl)
			row.appendChild(button)
			clip.appendChild(row)
			bar.appendChild(clip)
			place(s, bar)
			s.bar = bar
			s.text = textEl
			// set after insertion, so screen readers announce it
			textEl.textContent = text
			// lay the closed state out first, or the browser would show the open state with no transition
			void bar.offsetHeight
			bar.classList.add('is-open')
		}

		const onEvent = (ch, data) =>
		{
			const s = state
			if (!s || ch !== s.ch || data.t !== 'forum' || toInt(data.node_id) !== s.id)
			{
				return
			}
			// the member's own post (from any tab): they know about it already
			if (myUid && toInt(data.user_id) === myUid)
			{
				return
			}
			s.count++
			render(s)
		}

		return {
			scan,
			cleanup,
			onEvent,
		}
	})()

	// ------------------------------------------------------------------ live alert toasts

	const Alerts = (() =>
	{
		const LS_MAX = 'ussAccLiveAlertMax' // newest alert id a toast was decided for (leader)
		const LS_CLAIM = 'ussAccLiveAlertClaim' // newest alert id a tab took on
		const LS_AT = 'ussAccLiveAlertAt' // last alerts popup fetch (ms)
		const LS_PENDING = 'ussAccLiveAlertPending' // { id, at } for the next visible tab

		let U = {}
		let lastUnviewed = -1
		let fetchTimer = null
		// alert ids this tab claimed and has not fetched yet: a burst inside one throttle window is shown
		// together by the next fetch, not only its newest alert
		const claimedIds = []
		let audioCtx = null

		const enabled = () => !!(U.toast || U.desktop)

		const configure = () =>
		{
			U = XF.config && XF.config.ussAccLiveUi && typeof XF.config.ussAccLiveUi === 'object'
				? XF.config.ussAccLiveUi
				: {}
			lastUnviewed = XF.config && XF.config.visitorCounts
				? parseCount(XF.config.visitorCounts.alerts_unviewed)
				: -1

			if (U.sound)
			{
				// browsers start audio only after a gesture on the page
				const prime = () =>
				{
					if (audioCtx)
					{
						return
					}
					const Ctx = window.AudioContext || window.webkitAudioContext
					if (Ctx)
					{
						try
						{
							audioCtx = new Ctx()
						}
						catch (e)
						{
							audioCtx = null
						}
					}
				}
				document.addEventListener('pointerdown', prime, { capture: true, once: true, passive: true })
				document.addEventListener('keydown', prime, { capture: true, once: true, passive: true })
			}
		}

		// leader / solo, from every personal-channel `counts`: a toast is due when the server names a
		// newer unviewed alert AND the unviewed count went up (a count publish for a DM or a mark-read
		// also carries the newest unviewed alert id, which must not toast again)
		const onCountsLeader = data =>
		{
			const id = toInt(data.alert_id)
			const unviewed = parseCount(data.alerts_unviewed)
			// the alerts badge holds the newest count any tab applied (XF fans counts out per tab)
			const badge = document.querySelector('.js-badge--alerts')
			const prev = badge && badge.hasAttribute('data-badge')
				? parseCount(badge.getAttribute('data-badge'))
				: lastUnviewed
			lastUnviewed = unviewed
			if (!enabled() || !id || prev < 0 || unviewed <= prev)
			{
				return
			}
			const max = toInt(lsGet(LS_MAX))
			if (id <= max)
			{
				return
			}
			lsSet(LS_MAX, id)
			if (mode === 'leader' && XF.CrossTab)
			{
				XF.CrossTab.trigger(EV_ALERT, { uid: cfg.uid, id })
			}
			onAlert(id)
		}

		const claimed = id => toInt(lsGet(LS_CLAIM)) >= id

		const claim = id =>
		{
			if (claimed(id))
			{
				return false
			}
			lsSet(LS_CLAIM, id)
			claimedIds.push(id)
			if (claimedIds.length > 20)
			{
				claimedIds.shift()
			}
			return true
		}

		// every tab: the visible one shows it; with all tabs hidden the leader may notify the desktop,
		// otherwise the next tab to become visible shows it
		const onAlert = id =>
		{
			if (!enabled() || stopped)
			{
				return
			}
			if (!document.hidden)
			{
				if (claim(id))
				{
					scheduleFetch()
				}
				return
			}
			setTimeout(() =>
			{
				if (claimed(id) || !(mode === 'leader' || mode === 'solo'))
				{
					return
				}
				if (desktopReady())
				{
					claim(id)
					scheduleFetch()
				}
				else
				{
					lsSet(LS_PENDING, { id, at: Date.now() })
				}
			}, 400 + Math.floor(Math.random() * 300))
		}

		const onVisible = () =>
		{
			const pend = lsGet(LS_PENDING)
			if (!pend || !toInt(pend.id))
			{
				return
			}
			lsSet(LS_PENDING, null)
			if (Date.now() - toInt(pend.at) < ALERT_PENDING_MAX_MS && claim(toInt(pend.id)))
			{
				scheduleFetch()
			}
		}

		// once per burst, at most once per TOAST_MIN_GAP_MS across tabs; it spends from the live budget the
		// thread and dm fetches use (the server counts them together), and waits instead of dropping the
		// toast when that budget is used up or the server answers 429.  Every alert claimed until the fetch
		// goes out is shown by it (the reply holds the newest 5 unviewed).
		const scheduleFetch = (delay = 0) =>
		{
			if (fetchTimer)
			{
				return
			}
			const last = toInt(lsGet(LS_AT))
			const wait = Math.max(800, delay, last + TOAST_MIN_GAP_MS - Date.now())
			fetchTimer = setTimeout(async () =>
			{
				fetchTimer = null
				const url = U.alertsUrl
				if (!url || stopped)
				{
					return
				}
				if (!Live.trySpend())
				{
					scheduleFetch(Live.budgetWait())
					return
				}
				lsSet(LS_AT, Date.now())
				// taken now: an alert claimed while this request is out may be missing from its reply, and
				// goes to the next fetch instead
				const ids = claimedIds.splice(0)
				// uss-acc/live/alert: the newest unviewed alerts, marking nothing viewed or read (the
				// alerts badge keeps its count until the member opens the alerts menu)
				const data = await liveAjax('POST', url)
				if (data && data.rateLimited)
				{
					claimedIds.unshift(...ids)
					Live.backOff(data.retryAfter)
					scheduleFetch(data.retryAfter * 1000)
				}
				else if (data && data.html)
				{
					present(data.html, ids)
				}
			}, wait)
		}

		const desktopReady = () => !!U.desktop && typeof window.Notification === 'function' && Notification.permission === 'granted'

		const pickAlert = (node, claimId) =>
		{
			const scope = node && typeof node.querySelector === 'function' ? node : null
			if (!scope)
			{
				return null
			}
			// the claimed alert only: when it is no longer among the newest unviewed (read through a live
			// fetch, gone with an unreact, not viewable) an older alert must not be shown as new
			if (claimId)
			{
				return scope.querySelector('.js-alert[data-alert-id="' + claimId + '"]')
			}
			return scope.querySelector('.js-alert.is-unread') || scope.querySelector('.js-alert')
		}

		// the post an alert row links to: core alert_post_* templates use link('posts', $content), friendly
		// "/posts/N/" or "?posts/N/"; boards whose alerts link the thread permalink instead (a watched-thread
		// reply or a reaction as "/threads/.../page-N#post-N" or "/threads/.../post-N") name it in the
		// fragment or the last path part.  Post ids are global, so either form names the same post.
		const alertPostId = row =>
		{
			for (const a of row.querySelectorAll('a[href]'))
			{
				const href = a.getAttribute('href') || ''
				const m = /[/?]posts\/(\d+)(?:[/?#]|$)/.exec(href)
					|| /#post-(\d+)$/.exec(href)
					|| /\/threads\/[^?#]*\/post-(\d+)(?:[/?#]|$)/.exec(href)
				if (m)
				{
					return toInt(m[1])
				}
			}
			return 0
		}

		const alertTargetIsLive = row =>
		{
			const id = alertPostId(row)
			return !!id && isLiveInserted(id)
		}

		// ids: the alerts this tab claimed for this fetch (a burst inside one throttle window)
		const present = (html, ids) =>
		{
			if (!ids.length)
			{
				ids = [toInt(lsGet(LS_CLAIM))]
			}
			XF.setupHtmlInsert(html, (node, data, onComplete) =>
			{
				onComplete(true)
				// oldest first, so the newest lands nearest the stack's corner; only the newest 3 (the stack's
				// size) are shown
				const rows = []
				for (const id of ids.slice().sort((a, b) => a - b))
				{
					const item = pickAlert(node, id)
					const row = item ? item.querySelector('.contentRow') : null
					// about a post this visible page is inserting live (a reply in the thread the member is
					// reading, often while composing at its bottom): the post is the notice, a toast would
					// only cover the page; the alerts badge still counts it
					if (!row || (!document.hidden && alertTargetIsLive(row)))
					{
						continue
					}
					// the read toggle needs the alerts-list handler of the menu: not in a toast
					for (const el of row.querySelectorAll('.js-alertToggle'))
					{
						const wrap = el.closest('.u-pullRight')
						;(wrap || el).remove()
					}
					rows.push(row)
				}
				if (!rows.length)
				{
					return false
				}
				if (document.hidden)
				{
					// one notification (they share a tag, so a second would only replace the first)
					if (desktopReady())
					{
						desktop(rows[rows.length - 1])
					}
				}
				else if (U.toast)
				{
					for (const row of rows.slice(-3))
					{
						toast(row)
					}
					beep()
				}
				return false
			})
		}

		const desktop = row =>
		{
			try
			{
				const main = row.querySelector('.contentRow-main')
				const minor = main ? main.querySelector('.contentRow-minor') : null
				if (minor)
				{
					minor.remove()
				}
				const body = (main ? main.textContent : row.textContent).replace(/\s+/g, ' ').trim()
				const img = row.querySelector('.contentRow-figure img')
				const link = row.querySelector('a.fauxBlockLink-blockLink') || row.querySelector('.contentRow-main a[href]')
				const href = link ? link.href : ''
				const n = new Notification(XF.phrase('uss_acc_live_new_alert'), {
					body,
					icon: img ? img.src : undefined,
					tag: 'ussAcc-alert',
				})
				n.onclick = () =>
				{
					window.focus()
					if (href)
					{
						XF.redirect(href)
					}
					n.close()
				}
			}
			catch (e)
			{
				log('desktop notification failed', e)
			}
		}

		const beep = () =>
		{
			if (!U.sound || !audioCtx)
			{
				return
			}
			try
			{
				if (audioCtx.state === 'suspended')
				{
					audioCtx.resume()
				}
				const t = audioCtx.currentTime
				const osc = audioCtx.createOscillator()
				const gain = audioCtx.createGain()
				osc.type = 'sine'
				osc.frequency.setValueAtTime(880, t)
				osc.frequency.setValueAtTime(1320, t + 0.09)
				gain.gain.setValueAtTime(0.0001, t)
				gain.gain.exponentialRampToValueAtTime(0.08, t + 0.015)
				gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.25)
				osc.connect(gain)
				gain.connect(audioCtx.destination)
				osc.start(t)
				osc.stop(t + 0.27)
			}
			catch (e)
			{
				// no audio: silent
			}
		}

		const positions = ['top-right', 'bottom-right', 'bottom-left']

		// the stack's place: inside the band between the style's navigation / sticky bars (top) and the
		// cookie notice / bottom fixer (bottom), as near its corner as it fits without covering a composer
		// the member may use (the quick reply, the Messenger composer, the form of the focused field) in its
		// column (full width on phones).  A bottom stack moves above or stays below the composer, a top stack
		// below or above it.  With no room clear of the whole composer (a phone, a tall draft) it keeps clear
		// of the composer's buttons and the focused field; with no room even for that it steps aside
		// (is-yielding hides it at once, no fade over the field) until the member scrolls or leaves the field.
		const isField = el => !!el && el.matches && (el.matches('input:not([type="hidden"]), textarea, select') || el.isContentEditable)
		const measure = (stack, pos) =>
		{
			const top = pos.indexOf('top') === 0
			const vh = window.innerHeight
			const half = vh / 2
			let minY = 0
			let maxY = vh
			// the navigation bar holds the account, inbox and alerts links: never cover it, stuck or not (at
			// the top of the page the sticky bar sits below the header); other sticky or fixed bars only
			// while they are in the top half of the window
			for (const el of document.querySelectorAll('.p-nav, .p-navSticky, [data-xf-init~="sticky-header"], .p-staffBar'))
			{
				const r = el.getBoundingClientRect()
				if (!r.height || r.bottom <= 0 || r.top >= half || r.bottom <= minY)
				{
					continue
				}
				if (!el.matches('.p-nav'))
				{
					const style = window.getComputedStyle(el)
					if (style.position !== 'sticky' && style.position !== 'fixed')
					{
						continue
					}
				}
				minY = r.bottom
			}
			const col = stack.getBoundingClientRect()
			// a bar fixed or stuck to the bottom of the window in the stack's column: the cookie notice
			// (.u-bottomFixer) and a style's own bottom navigation (XenFocus .mobile-navigation-bar on phones)
			const bars = new Set(document.querySelectorAll('.u-bottomFixer'))
			if (typeof document.elementsFromPoint === 'function')
			{
				for (const x of [col.left + 2, col.right - 2])
				{
					for (const el of document.elementsFromPoint(x, vh - 2))
					{
						if (!stack.contains(el) && el !== document.body && el !== document.documentElement)
						{
							const p = window.getComputedStyle(el).position
							if (p === 'fixed' || p === 'sticky')
							{
								bars.add(el)
							}
						}
					}
				}
			}
			for (const el of bars)
			{
				const r = el.getBoundingClientRect()
				if (r.height && r.bottom >= vh - 1 && r.top > half && r.right > col.left && r.left < col.right)
				{
					maxY = Math.min(maxY, r.top)
				}
			}

			const composers = new Set(document.querySelectorAll('form.js-quickReply, .js-ussMsgrComposer'))
			const keep = new Set(document.querySelectorAll('.js-quickReply .formButtonGroup, .js-ussMsgrComposer .ussAccMsgr-composerBar'))
			let focused = null
			const active = document.activeElement
			if (isField(active) && !stack.contains(active))
			{
				focused = active.closest('.fr-box') || active
				keep.add(focused)
				const form = active.closest('form')
				// a form taller than the window (a full editor page) cannot be avoided: only its field
				composers.add(form && form.getBoundingClientRect().height < (maxY - minY) / 2 ? form : focused)
				const group = form ? form.querySelector('.formButtonGroup, .ussAccMsgr-composerBar') : null
				if (group)
				{
					keep.add(group)
				}
			}

			const cs = window.getComputedStyle(stack)
			const gap = parseFloat(top ? cs.top : cs.bottom) || 0
			const h = stack.offsetHeight
			const lo = minY + gap
			const hi = maxY - gap
			const blocks = list =>
			{
				const out = []
				for (const el of list)
				{
					const r = el.getBoundingClientRect()
					if (r.height && r.bottom > lo - gap && r.top < hi + gap && r.right > col.left && r.left < col.right)
					{
						out.push([r.top - gap, r.bottom + gap])
					}
				}
				return out.sort((a, b) => a[0] - b[0])
			}
			// the offset of the free run nearest the stack's corner that holds it, or null
			const place = list =>
			{
				const runs = []
				let a = lo
				for (const [s, e] of blocks(list))
				{
					if (s > a)
					{
						runs.push([a, Math.min(s, hi)])
					}
					a = Math.max(a, e)
				}
				runs.push([a, hi])
				const fit = runs.filter(([s, e]) => e - s >= h)
				if (!fit.length)
				{
					return null
				}
				return top ? fit[0][0] - gap : vh - gap - fit[fit.length - 1][1]
			}

			const base = top ? minY : vh - maxY
			let offset = place(composers)
			if (offset === null)
			{
				offset = place(keep)
			}
			const yielding = offset === null && !!focused
			if (offset === null)
			{
				offset = base
			}
			offset = Math.max(0, Math.round(offset))
			// a move caused by a composer follows it at once (a glide would trail across its buttons while the
			// page scrolls); only the sticky header or bottom bar settling glides
			const bound = offset !== Math.max(0, Math.round(base))
			// following: the stack stays against the same composer (the page scrolls under both), or a
			// composer reaches the corner and lifts the stack, or leaves it the way it came.  Any other move
			// of a composer-placed stack is a switch of free run (the composer scrolled past the corner, a
			// new toast no longer fits beside it): that glides, and keeps gliding for TOAST_SWITCH_MS so a
			// scroll meanwhile retargets the glide instead of snapping it to the end
			const now = performance.now()
			const baseOffset = Math.max(0, Math.round(base))
			// the offset that puts the stack just beyond an element (place(): a run ends at its edge)
			const edges = new Map()
			for (const el of [...composers, ...keep])
			{
				const r = el.getBoundingClientRect()
				if (r.height)
				{
					edges.set(el, Math.round(top ? r.bottom : vh - r.top))
				}
			}
			let against = null
			if (bound)
			{
				for (const [el, edge] of edges)
				{
					if (Math.abs(offset - edge) <= 2)
					{
						against = el
						break
					}
				}
			}
			const was = stack.ussAccAgainst || null
			const wasEdges = stack.ussAccEdges || new Map()
			const prevOffset = stack.ussAccOffset
			let follows
			if (prevOffset === undefined || Math.abs(offset - prevOffset) < 1)
			{
				follows = true
			}
			else if (against && against === was)
			{
				follows = true
			}
			else if (against && !was)
			{
				follows = (wasEdges.has(against) ? wasEdges.get(against) : -Infinity) <= baseOffset + 2
			}
			else if (!against && was && !bound)
			{
				follows = edges.has(was) ? edges.get(was) <= baseOffset + 2 : false
			}
			else
			{
				follows = false
			}
			const placed = bound || stack.ussAccBound === true
			if (placed && !follows)
			{
				stack.ussAccGlideUntil = now + TOAST_SWITCH_MS
			}
			stack.classList.toggle('is-tracking', placed && now >= (stack.ussAccGlideUntil || 0))
			stack.ussAccBound = bound
			stack.ussAccOffset = offset
			stack.ussAccAgainst = against
			stack.ussAccEdges = edges
			stack.classList.toggle('is-yielding', yielding)
			stack.style.setProperty('--ussAcc-toast-offset', offset + 'px')
		}

		// while a toast shows, the page scrolls, resizes and moves focus under it: measure again
		let remeasureBound = false
		let remeasureFrame = 0
		const remeasure = () =>
		{
			if (remeasureFrame)
			{
				return
			}
			remeasureFrame = requestAnimationFrame(() =>
			{
				remeasureFrame = 0
				for (const pos of positions)
				{
					const stack = document.querySelector('.ussAcc-toasts--' + pos)
					if (stack && stack.firstElementChild)
					{
						measure(stack, pos)
					}
				}
			})
		}
		const bindRemeasure = () =>
		{
			if (remeasureBound)
			{
				return
			}
			remeasureBound = true
			window.addEventListener('scroll', remeasure, { passive: true })
			window.addEventListener('resize', remeasure, { passive: true })
			if (window.visualViewport)
			{
				window.visualViewport.addEventListener('resize', remeasure, { passive: true })
			}
			document.addEventListener('focusin', remeasure)
			document.addEventListener('focusout', remeasure)
			document.addEventListener('input', remeasure, { passive: true })
			// live changes fire no scroll or input (a reactions bar or an edit above the quick reply): any
			// change to the page height measures again (remeasure runs once per frame, and only with toasts)
			if (typeof ResizeObserver === 'function')
			{
				new ResizeObserver(remeasure).observe(document.body)
			}
		}

		const getStack = pos =>
		{
			let stack = document.querySelector('.ussAcc-toasts--' + pos)
			if (!stack)
			{
				stack = createEl('div', 'ussAcc-toasts ussAcc-toasts--' + pos)
				stack.setAttribute('role', 'status')
				stack.setAttribute('aria-live', 'polite')
				document.body.appendChild(stack)
				// a toast added, removed or wrapping onto more lines changes the room it needs
				if (typeof ResizeObserver === 'function')
				{
					new ResizeObserver(remeasure).observe(stack)
				}
			}
			return stack
		}

		// FLIP: toasts that stay glide (transform only, @ussAcc-slide) to their new place when one is added
		// or removed, instead of jumping; nothing moves with prefers-reduced-motion
		const flipToasts = (stack, mutate) =>
		{
			const before = new Map()
			for (const el of stack.children)
			{
				before.set(el, el.getBoundingClientRect().top)
			}
			mutate()
			if (reducedMotion())
			{
				return
			}
			for (const el of stack.children)
			{
				const top = before.get(el)
				const dy = top === undefined ? 0 : top - el.getBoundingClientRect().top
				if (Math.abs(dy) >= 1 && typeof el.animate === 'function')
				{
					// a longer way takes a little longer, so a tall toast arriving never makes the others race
					el.animate([{ transform: `translateY(${ dy }px)` }, { transform: 'translateY(0)' }],
						{ duration: Math.min(420, 220 + Math.round(Math.abs(dy) * 0.6)), easing: 'ease-out', composite: 'add' })
				}
			}
		}
		// fade out in place (opacity), then remove with the others gliding into the space
		const leaveToast = (stack, el) =>
		{
			if (!el || el.classList.contains('is-leaving'))
			{
				return
			}
			el.classList.add('is-leaving')
			el.classList.remove('is-active')
			setTimeout(() => flipToasts(stack, () => el.remove()), 200)
		}

		const toast = row =>
		{
			const pos = positions.includes(U.toastPos) ? U.toastPos : 'bottom-right'
			const stack = getStack(pos)
			const fresh = !stack.firstElementChild

			if (U.toastAvatar === false || U.toastAvatar === 0)
			{
				for (const fig of row.querySelectorAll('.contentRow-figure'))
				{
					fig.remove()
				}
			}

			const item = createEl('div', 'ussAcc-toast')
			const content = createEl('div', 'menu-content ussAcc-toast-content')
			const body = createEl('div', 'menu-row ussAcc-toast-row fauxBlockLink')
			body.appendChild(row)
			content.appendChild(body)

			const footer = createEl('div', 'menu-footer ussAcc-toast-footer')
			if (U.desktop && typeof window.Notification === 'function' && Notification.permission === 'default')
			{
				const ask = createEl('button', 'button button--link button--small ussAcc-toast-desktop', XF.phrase('uss_acc_live_enable_desktop'))
				ask.type = 'button'
				ask.addEventListener('click', () =>
				{
					// asked only from this click (a user gesture)
					try
					{
						const r = Notification.requestPermission()
						if (r && typeof r.then === 'function')
						{
							r.then(() => ask.remove(), () => ask.remove())
						}
						else
						{
							ask.remove()
						}
					}
					catch (e)
					{
						ask.remove()
					}
				})
				footer.appendChild(ask)
			}
			// compact: a small × in the top corner; the footer only exists for the desktop-notification offer
			const close = createEl('button', 'ussAcc-toast-close')
			close.type = 'button'
			close.setAttribute('aria-label', XF.phrase('close'))
			close.title = XF.phrase('close')
			const x = createEl('span', '', '×')
			x.setAttribute('aria-hidden', 'true')
			close.appendChild(x)
			content.appendChild(close)
			if (footer.firstElementChild)
			{
				content.appendChild(footer)
			}
			item.appendChild(content)

			// newest nearest to the anchored edge; at most 3 (the oldest beyond that fades out like a dismiss)
			flipToasts(stack, () =>
			{
				if (pos.indexOf('top') === 0)
				{
					stack.prepend(item)
				}
				else
				{
					stack.appendChild(item)
				}
			})
			const live = Array.from(stack.querySelectorAll('.ussAcc-toast:not(.is-leaving)'))
			for (let i = 3; i < live.length; i++)
			{
				leaveToast(stack, pos.indexOf('top') === 0 ? live[i] : live[live.length - 1 - i])
			}
			// measured with the new toast in it (the room it needs includes it).  A new or empty stack takes
			// its place at once (its offset may be 0 or stale): only the toast's own small rise animates, never
			// a slide of the whole stack across the quick reply
			if (fresh)
			{
				stack.style.transition = 'none'
				measure(stack, pos)
				void stack.offsetHeight
				stack.style.transition = ''
			}
			else
			{
				measure(stack, pos)
			}
			bindRemeasure()

			XF.activate(item)

			let hideTimer = null
			const dismiss = () =>
			{
				clearTimeout(hideTimer)
				leaveToast(stack, item)
			}
			const arm = () =>
			{
				clearTimeout(hideTimer)
				const ms = Math.max(2000, toInt(U.toastMs) || 8000)
				hideTimer = setTimeout(dismiss, ms)
			}
			item.addEventListener('mouseenter', () => clearTimeout(hideTimer))
			item.addEventListener('mouseleave', arm)
			item.addEventListener('focusin', () => clearTimeout(hideTimer))
			item.addEventListener('focusout', arm)
			close.addEventListener('click', dismiss)
			body.addEventListener('click', e =>
			{
				if (e.target.closest('a[href]'))
				{
					dismiss()
				}
			})

			// next frame: the transition runs from the hidden state
			requestAnimationFrame(() => requestAnimationFrame(() => item.classList.add('is-active')))
			arm()
		}

		return {
			configure,
			onCountsLeader,
			onAlert,
			onVisible,
		}
	})()

	// ------------------------------------------------------------------ public API (also used by the Messenger)

	const typingSentAt = new Map() // channel -> ms of the last typing publish from this tab

	const on = (type, fn) =>
	{
		if (typeof type !== 'string' || typeof fn !== 'function')
		{
			return () => {}
		}
		let set = listeners.get(type)
		if (!set)
		{
			set = new Set()
			listeners.set(type, set)
		}
		set.add(fn)
		return () =>
		{
			const s = listeners.get(type)
			if (s)
			{
				s.delete(fn)
			}
		}
	}

	// resolves true once this browser's socket holds the channel, false on refusal / timeout / no socket
	const subscribedPromise = ch =>
	{
		if (!cfg || stopped)
		{
			return Promise.resolve(false)
		}
		if (mode === 'leader' || mode === 'solo')
		{
			return waitSubscribed(ch)
		}
		if (mode === 'follower')
		{
			// a tab starts as a follower until its lock request settles: when it becomes the leader
			// meanwhile, its own socket answers instead of the (absent) other leader
			return new Promise(resolve =>
			{
				let done = false
				let watch = null
				const finish = ok =>
				{
					if (!done)
					{
						done = true
						clearInterval(watch)
						resolve(!!ok)
					}
				}
				const local = () => mode === 'leader' || mode === 'solo'
				watch = setInterval(() =>
				{
					if (local())
					{
						clearInterval(watch)
						waitSubscribed(ch).then(finish)
					}
				}, 250)
				rpc('substate', { ch }, SUB_WAIT_MS + 2000).then(
					r => finish(r && r.ok),
					() => local() ? waitSubscribed(ch).then(finish) : finish(false)
				)
			})
		}
		return Promise.resolve(false)
	}

	// typingTok: the token of the channel's typing twin (data-rt-typing-token); without it the channel
	// works as before, only typing is not sent or received
	const subscribe = (ch, tok, typingTok) =>
	{
		if (!booted)
		{
			// a caller initialised before this file's XF.ready handler (e.g. the Messenger on a full
			// page load): hold the request until init() has read the config and the channel prefix
			return new Promise(resolve => preInitSubs.push({ ch, tok, typingTok, resolve }))
		}
		const parsed = parseChannel(ch)
		if (!cfg || stopped || !parsed || parsed.typing || typeof tok !== 'string' || !tok)
		{
			return Promise.resolve(false)
		}
		const exp = toInt(tokenClaim(tok, 'exp'))
		if (isRevoked(ch, exp))
		{
			return Promise.resolve(false)
		}
		apiWants.set(ch, { kind: parsed.kind, id: parsed.id, tok, exp })
		const tch = typingOf(ch)
		if (tch && typeof typingTok === 'string' && typingTok && !isRevoked(tch, exp))
		{
			apiWants.set(tch, { kind: parsed.kind, id: parsed.id, tok: typingTok, exp, typing: true })
		}
		setLocalWants(computeWants())
		return subscribedPromise(ch)
	}

	const unsubscribe = ch =>
	{
		if (!cfg || !apiWants.delete(ch))
		{
			return
		}
		apiWants.delete(typingOf(ch))
		typingSentAt.delete(ch)
		setLocalWants(computeWants())
	}

	const publishTyping = ch =>
	{
		if (!cfg || stopped || !localWants.has(ch))
		{
			return false
		}
		const t = Date.now()
		if (t - (typingSentAt.get(ch) || 0) < TYPING_SEND_MS)
		{
			return false
		}
		typingSentAt.set(ch, t)
		if (mode === 'leader' || mode === 'solo')
		{
			doPublishTyping(ch)
		}
		else if (mode === 'follower' && XF.CrossTab)
		{
			XF.CrossTab.trigger(EV_RPC, { uid: cfg.uid, tab: tabId, rid: '', op: 'typing', ch })
		}
		return true
	}

	// members on the channel now: [{u, n, a, d, h}] from Centrifugo presence (this member included);
	// stats: their number only (presence_stats), for an audience too big to list every round
	const presence = (ch, stats) =>
	{
		if (!cfg || stopped || !localWants.has(ch))
		{
			return Promise.reject(new Error('not subscribed'))
		}
		if (mode === 'leader' || mode === 'solo')
		{
			return doPresence(ch, stats)
		}
		return rpc(stats ? 'presence_stats' : 'presence', { ch }).then(r =>
		{
			if (!r || !r.ok || (stats ? typeof r.users !== 'number' : !Array.isArray(r.list)))
			{
				throw new Error('presence failed')
			}
			// the leader's entries, checked again like its own (normInfo keeps the letter avatar `d`)
			return stats ? r.users : r.list.map(v => normInfo({ user: v && v.u, conn_info: v })).filter(Boolean)
		})
	}

	// ------------------------------------------------------------------ boot

	const init = () =>
	{
		try
		{
			boot()
		}
		finally
		{
			booted = true
			for (const p of preInitSubs.splice(0))
			{
				p.resolve(subscribe(p.ch, p.tok, p.typingTok))
			}
		}
	}

	const boot = () =>
	{
		// XF.config.ussAccRt (this feature's own helper_js_global modification)
		const c = XF.config ? XF.config.ussAccRt || null : null
		if (!c || !c.uid || !c.ch || !c.tokenUrl || typeof WebSocket === 'undefined')
		{
			return
		}
		if (typeof XF.getApp === 'function' && XF.getApp() !== 'public')
		{
			return
		}

		cfg = Object.assign({}, c)
		cfg.uid = parseInt(cfg.uid, 10) || 0
		cfg.exp = parseInt(cfg.exp, 10) || 0
		myUid = parseInt(XF.config.userId, 10) || 0
		const colon = String(cfg.ch).indexOf(':')
		chanPrefix = colon > 0 ? String(cfg.ch).slice(0, colon + 1) : ''
		// only '<prefix>_typing', the namespace the server mints typing tokens for
		const tns = cfg.live && typeof cfg.live === 'object' ? String(cfg.live.tns || '') : ''
		typingPrefix = chanPrefix && tns === chanPrefix.slice(0, -1) + '_typing' ? tns + ':' : ''

		// the page's member, the config's member and the token's sub must all agree
		if (!myUid || cfg.uid !== myUid || !subMatches(cfg.tok))
		{
			userChanged()
			return
		}

		// a back/forward load served from the HTTP cache (not bfcache): the inline config is as old as
		// the cached HTML, so neither its clock nor its token can be trusted
		let fromHttpCache = false
		try
		{
			const nav = performance.getEntriesByType('navigation')[0]
			fromHttpCache = !!nav && nav.type === 'back_forward' && nav.transferSize === 0
		}
		catch (e)
		{
			// ignore
		}

		if (fromHttpCache)
		{
			catchUp = true
			cfg.exp = 0
			if (!cfg.now || Math.floor(Date.now() / 1000) - parseInt(cfg.now, 10) > RESTORE_KEEPALIVE_MS / 1000)
			{
				refreshKeepAlive()
			}
		}
		else if (cfg.now)
		{
			timeOffset = parseInt(cfg.now, 10) - Math.floor(Date.now() / 1000)
		}
		if (cfg.now)
		{
			cfg.ttlHint = Math.max(300, (parseInt(c.exp, 10) || 0) - parseInt(cfg.now, 10))
		}

		Live.configure()
		Alerts.configure()

		markerWants = scanMarkers()
		localWants = computeWants()

		// SPA events are dispatched on document and bubble to window: listen once, on window
		window.addEventListener('uss-acc:navigated', onNavigated)
		window.addEventListener('uss-acc:cleanup', onCleanup)
		window.addEventListener('focus', resetTitleCount)
		window.addEventListener('pagehide', onPageHide)
		window.addEventListener('pageshow', onPageShow)
		document.addEventListener('visibilitychange', onVisibility)
		window.addEventListener('online', () =>
		{
			if (canRun())
			{
				clearTimeout(reconnectTimer)
				reconnectTimer = null
				attempt = 0
				offlineDeferred = false
				if (ws && ws.readyState === WebSocket.CONNECTING)
				{
					dropSocket() // started on the old network path: it would block this retry for minutes
				}
				openSocket()
			}
		})

		const locks = navigator.locks
		if (locks && typeof locks.request === 'function' && XF.CrossTab)
		{
			// registered once; each handler checks the tab's current role
			XF.CrossTab.on(EV_WANT, msg =>
			{
				if (mode === 'leader' && !frozen && msg && msg.uid === cfg.uid && msg.tab && msg.tab !== tabId
					&& Array.isArray(msg.subs))
				{
					setDesiredFromOwner(msg.tab, msg.subs, Date.now())
					if (msg.vis)
					{
						markActive()
					}
					if (msg.wake)
					{
						retryOnWake()
					}
					// a new follower must not wait for the next heartbeat to learn the state
					const isNew = !stateTold.has(msg.tab)
					if (isNew)
					{
						if (stateTold.size > 256)
						{
							stateTold.clear()
						}
						stateTold.add(msg.tab)
					}
					broadcastState(isNew)
				}
			})
			XF.CrossTab.on(EV_HELLO, msg =>
			{
				if (mode === 'follower' && msg && msg.uid === cfg.uid)
				{
					announce()
				}
			})
			XF.CrossTab.on(EV_REVOKE, msg =>
			{
				// the leader's token refresh found a channel no longer viewable: never announce this tab's
				// (older) token for it again, also if this tab leads later
				if (msg && msg.uid === cfg.uid && typeof msg.ch === 'string' && !stopped)
				{
					const exp = parseInt(msg.exp, 10) || 0
					revoked.set(msg.ch, Math.max(exp, revoked.get(msg.ch) || 0))
					forgetRevoked(msg.ch)
					emit('revoked', { t: 'revoked' }, { channel: msg.ch })
				}
			})
			XF.CrossTab.on(EV_STOP, msg =>
			{
				// the leader was disconnected for good (DISCONNECT_REVOKED): this tab must not lead next
				if (msg && msg.uid === cfg.uid && !stopped)
				{
					stop('terminal disconnect ' + (parseInt(msg.code, 10) || 0) + ' in another tab')
				}
			})
			XF.CrossTab.on(EV_PUB, msg =>
			{
				if (mode === 'follower' && !frozen && !stopped && msg && msg.uid === cfg.uid && typeof msg.ch === 'string'
					&& msg.data && typeof msg.data === 'object' && typeof msg.data.t === 'string')
				{
					// the leader validated it (see "Trust"); typing keeps only the trusted identity
					const info = msg.data.t === 'typing' ? normInfo({ user: msg.info && msg.info.u, conn_info: msg.info }) : null
					if (msg.data.t === 'typing' && !info)
					{
						return
					}
					if (!leaderConnected)
					{
						// a relayed publication proves the leader's connection (its state message may be late)
						leaderConnected = true
						emitState()
					}
					deliver(msg.ch, msg.data.t === 'typing' ? { t: 'typing' } : msg.data, info)
				}
			})
			XF.CrossTab.on(EV_RPC, onRpc)
			XF.CrossTab.on(EV_RPC_R, msg =>
			{
				if (msg && msg.uid === cfg.uid && msg.tab === tabId && msg.rid && rpcPending.has(msg.rid))
				{
					rpcPending.get(msg.rid)(msg)
				}
			})
			XF.CrossTab.on(EV_STATE, msg =>
			{
				if (mode === 'follower' && msg && msg.uid === cfg.uid)
				{
					const was = leaderConnected
					leaderConnected = !!msg.connected
					if (was !== leaderConnected)
					{
						emitState()
					}
				}
			})
			XF.CrossTab.on(EV_ALERT, msg =>
			{
				if (mode === 'follower' && !frozen && msg && msg.uid === cfg.uid)
				{
					Alerts.onAlert(toInt(msg.id))
				}
			})

			setInterval(() =>
			{
				if (frozen || stopped)
				{
					return
				}
				if (mode === 'follower')
				{
					announce()
				}
				else if (mode === 'leader')
				{
					purgeOwners()
				}
			}, HEARTBEAT_MS)

			requestLeadership()
		}
		else
		{
			startSocket('solo')
		}

		// after the role is known: the Activity block's first presence round waits for the subscription
		Live.scan()
		ForumBar.scan()
	}

	XF.UssAcc.Realtime = {
		rescan,
		stop: () => stop('stopped by page'),
		getState: () => ({
			mode,
			connected,
			dormant,
			frozen,
			stopped,
			subscribed: Array.from(subscribed.entries()),
			wants: Array.from(localWants.keys()),
			page: Live.getPage() ? Live.getPage().kind : null,
		}),
		on,
		subscribe,
		unsubscribe,
		whenSubscribed: subscribedPromise,
		publishTyping,
		presence,
		isConnected,
	}

	XF.ready(init)
})(window, document)
