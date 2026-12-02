/*
 * USS Accelerator - realtime (Feature C) and live threads / direct messages / notifications (C2, 1.1.0)
 *
 * Minimal Centrifugo v6 bidirectional JSON-protocol client over WebSocket (no centrifuge-js):
 *   connect with a JWT whose `channels` claim subscribes the member to the personal channel server-side
 *   (the client never subscribes to it itself), subscribe to thread / dm channels with subscription
 *   tokens, refresh/sub_refresh before expiry, reconnect with exponential backoff and full jitter.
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
 *   - pages: at most one thread channel and one dm channel per page (markers); `uss-acc:cleanup` (SPA)
 *     drops them before the next page's `uss-acc:navigated` subscribes again.  Channels taken through
 *     XF.UssAcc.Realtime.subscribe() (the Messenger) stay until .unsubscribe().
 *   - tokens: a connect renews every stale thread / dm token in the same token request; an expired
 *     subscription (109 / 2501) is renewed once at once, then with the token backoff.  A channel the
 *     token endpoint no longer returns is revoked in every tab: older page tokens for it are ignored.
 *
 * Trust: publications WITH Centrifugo client info come from browsers (allow_publish_for_subscriber);
 * only {t:'typing'} is honoured from them and the sender identity is taken from that signed info
 * (connection token claim `info` = {u, n, a}), never from the data.  Every other event type is honoured
 * only from publications WITHOUT client info (the server API).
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
	const EV_POST = 'ussAccRtPost' // 1.0.x leaders relayed 'post' events only; still accepted
	const EV_PUB = 'ussAccRtPub'
	const EV_REVOKE = 'ussAccRtRevoke'
	const EV_RPC = 'ussAccRtRpc'
	const EV_RPC_R = 'ussAccRtRpcR'
	const EV_STATE = 'ussAccRtState'
	const EV_ALERT = 'ussAccRtAlert'
	const MAX_TOKEN_CHANNELS = 20 // RealtimeController::MAX_THREADS (dm: 50)
	const THREAD_TOKEN_LEAD_S = 60 // a channel token closer than this to exp is renewed before subscribing
	const HEARTBEAT_MS = 60000
	const OWNER_TTL_MS = 150000
	const BACKOFF_BASE_MS = 1000
	const BACKOFF_CAP_MS = 30000
	const TOKEN_BACKOFF_BASE_MS = 15000
	const TOKEN_BACKOFF_CAP_MS = 600000
	const IDLE_MS = 30 * 60 * 1000 // every tab hidden this long: close the socket
	const RESTORE_KEEPALIVE_MS = 60000 // bfcache restore after this long hidden: XF.KeepAlive.refresh()
	const SUB_WAIT_MS = 20000 // subscribe() promise: false after this long without a subscription
	const RPC_TIMEOUT_MS = 5000
	const TYPING_SEND_MS = 4000 // at most one typing publish per channel per 4 s
	const TYPING_SHOW_MS = 6000 // a typing indicator expires 6 s after the last event
	const PRESENCE_POLL_MS = 20000
	// Live fetch scheduling: a short window merges one write's burst of events (post + counts, an edit and
	// its reaction); jitter only spreads a crowd, so it scales with the audience seen in presence.
	const LIVE_COALESCE_MS = 50
	const LIVE_JITTER_MS = 1500 // ceiling, reached at LIVE_JITTER_FREE + 75 viewers
	const LIVE_JITTER_FREE = 25 // viewers who may fetch at once with no spreading
	const LIVE_JITTER_UNKNOWN_MS = 300 // presence off: audience size unknown
	const LIVE_POSTS_MAX = 20 // posts re-rendered per uss-acc/live/post request (server cap too)
	const URL_FOLLOW_MS = 250
	// own replies go through XF's quick reply, which asks for posts after its last_date (1 s precision):
	// a reply saved in the same second as a post just inserted live is left out, so check after this
	const OWN_REPLY_CHECK_MS = 1500
	const TOAST_MIN_GAP_MS = 10000 // alerts popup fetched at most once per 10 s (shared by every tab)
	const ALERT_PENDING_MAX_MS = 10 * 60 * 1000
	const VIEWERS_MAX = 10

	const tabId = Math.random().toString(36).slice(2) + Date.now().toString(36)

	let cfg = null
	let booted = false // init() has run (realtime on or not)
	const preInitSubs = [] // subscribe() calls that arrived before init(): { ch, tok, resolve }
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
	let chanPrefix = '' // '<prefix>:' of every channel of this board (from cfg.ch)

	// channels this tab needs: channel -> { kind, id, tid, tok, exp }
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

	// { kind: 'thread' | 'dm', id } of '<prefix>:thread_<id>' / '<prefix>:dm_<id>' on this board, or null
	const parseChannel = ch =>
	{
		if (typeof ch !== 'string' || (chanPrefix && ch.indexOf(chanPrefix) !== 0))
		{
			return null
		}
		const m = /:(thread|dm)_(\d+)$/.exec(ch)
		if (!m)
		{
			return null
		}
		const id = toInt(m[2])
		return id > 0 ? { kind: m[1], id } : null
	}

	// ------------------------------------------------------------------ page side: channel markers

	// at most one thread and one dm channel per page: the first valid marker of each kind
	const scanMarkers = () =>
	{
		const wants = new Map()
		const kinds = new Set()
		for (const el of document.querySelectorAll(MARKER))
		{
			const kind = el.hasAttribute('data-uss-rt-thread') ? 'thread' : (el.hasAttribute('data-uss-rt-dm') ? 'dm' : '')
			if (!kind || kinds.has(kind))
			{
				continue
			}
			const ch = el.getAttribute('data-uss-rt-channel')
			const tok = el.getAttribute('data-uss-rt-token')
			const id = toInt(el.getAttribute(kind === 'thread' ? 'data-uss-rt-thread' : 'data-uss-rt-dm'))
			const exp = toInt(el.getAttribute('data-uss-rt-exp'))
			const parsed = parseChannel(ch)
			if (tok && id > 0 && parsed && parsed.kind === kind && parsed.id === id && !isRevoked(ch, exp))
			{
				wants.set(ch, { kind, id, tid: kind === 'thread' ? id : 0, tok, exp })
				kinds.add(kind)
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
		if (typeof XF.addFixedMessage === 'function' && !document.querySelector('.js-activeUserChangeMessage'))
		{
			XF.addFixedMessage(XF.phrase('active_user_changed_reload_page'), {
				class: 'js-activeUserChangeMessage',
			})
		}
	}

	const applyCounts = data =>
	{
		if (typeof XF.updateVisitorCounts !== 'function')
		{
			return
		}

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
	const showNewPostsIndicator = (marker, data, navigate) =>
	{
		if (byId('js-post-' + data.post_id))
		{
			return
		}

		const container = getMessagesContainer()
		if (!container || container.querySelector('.js-newMessagesIndicator'))
		{
			return
		}

		const lastDate = getLastDate(marker)
		if (!(parseInt(data.post_date, 10) > lastDate))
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

		if (XF.Message && typeof XF.Message.insertMessage === 'function')
		{
			XF.Message.insertMessage(indicator, container, true)
		}
		else
		{
			// no quick reply on this page (message.js not loaded): the link falls back to a normal
			// navigation, and threads/new-posts redirects to the first new post
			container.appendChild(indicator)
			if (typeof XF.activate === 'function')
			{
				XF.activate(indicator)
			}
		}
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
		if (typeof document.hasFocus === 'function' && document.hasFocus())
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
	}

	// ------------------------------------------------------------------ token endpoint

	// infos: [{ kind, id }]; thread ids and dm ids go in one request
	const fetchTokens = async infos =>
	{
		const threadIds = []
		const dmIds = []
		for (const info of infos || [])
		{
			if (info && info.kind === 'dm')
			{
				dmIds.push(info.id)
			}
			else if (info && (info.id || info.tid))
			{
				threadIds.push(info.id || info.tid)
			}
		}

		const params = { thread_ids: threadIds }
		if (dmIds.length)
		{
			params.dm_ids = dmIds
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

	// channel -> { kind, id, tid, tok, exp, owners: Map(tabId -> lastSeen ms) }  (thread / dm channels)
	const desired = new Map()
	// channel -> 'pending' | 'ok' | 'failed'
	const subscribed = new Map()

	let ws = null
	let cmdId = 0
	let pending = new Map()
	let connected = false
	let attempt = 0
	let reconnectTimer = null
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
		emit('state', { connected: isConnected(), mode }, { channel: null })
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

		// newline-delimited batch; JSON.stringify output is strict RFC 8259
		ws.send(cmds.map(c => JSON.stringify(c)).join('\n'))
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
				if (ws)
				{
					ws.close()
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
	}

	// deliberate close (idle, bfcache, stop): no reconnect, all per-connection state dropped
	const closeSocket = () =>
	{
		clearTimers()
		clearTimeout(reconnectTimer)
		reconnectTimer = null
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
		closeSocket()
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

		let soonest = connExpiresAt
		for (const exp of subExpiresAt.values())
		{
			if (exp && (!soonest || exp < soonest))
			{
				soonest = exp
			}
		}
		if (!soonest)
		{
			return
		}

		const lead = Math.max(30, Math.floor((cfg.ttlHint || 3600) * 0.1))
		const inMs = Math.max(5, soonest - now() - lead) * 1000
		refreshTimer = setTimeout(refreshTokens, inMs)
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
			// the endpoint renews at most MAX_TOKEN_CHANNELS per call: the soonest to expire first, the
			// rest come up again through scheduleRefresh
			const channels = []
			for (const [ch, state] of subscribed)
			{
				if (state === 'ok' && desired.has(ch))
				{
					channels.push(ch)
				}
			}
			channels.sort((a, b) => (subExpiresAt.get(a) || 0) - (subExpiresAt.get(b) || 0))
			channels.length = Math.min(channels.length, MAX_TOKEN_CHANNELS)
			const infos = new Map(channels.map(ch => [ch, desired.get(ch)]))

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
	// conversation is no longer viewable; { token, exp }
	const channelToken = (fresh, ch, info) =>
	{
		const kind = info.kind || 'thread'
		const id = info.id || info.tid
		const map = fresh ? (kind === 'dm' ? (fresh.dms || fresh.conversations) : fresh.threads) : null
		const t = map ? map[String(id)] : null
		if (!t || t.channel !== ch || !t.token)
		{
			return null
		}
		return { token: t.token, exp: parseInt(t.exp, 10) || cfg.exp }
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
				if (desired.has(ch))
				{
					desired.get(ch).rejected = 0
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
				Alerts.onCountsLeader(ev.data) // reads the badge before it changes
				applyCounts(ev.data)
			}
		}
		else if (!desired.has(ch))
		{
			return // a late publication of a channel just dropped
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
			else if (ch !== cfg.ch)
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
		attempt = 0
		pingSeconds = parseInt(r.ping, 10) || 0
		wantPong = !!r.pong
		connExpiresAt = r.expires && r.ttl ? now() + r.ttl : 0
		armWatchdog()
		setConnected(true)
		scheduleRefresh()
		reconcile()
	}

	let opening = false

	// channels in `desired` whose token is missing its exp or expires within THREAD_TOKEN_LEAD_S,
	// soonest first, at most one endpoint batch: [[channel, info], ...]
	const staleChannels = () =>
	{
		const t = now()
		const list = []
		for (const [ch, info] of desired)
		{
			if (!info.exp || info.exp - t < THREAD_TOKEN_LEAD_S)
			{
				list.push([ch, info])
			}
		}
		list.sort((a, b) => (a[1].exp || 0) - (b[1].exp || 0))
		return list.slice(0, MAX_TOKEN_CHANNELS)
	}

	const openSocket = async () =>
	{
		if (!canRun() || opening || (ws && ws.readyState <= WebSocket.OPEN))
		{
			return
		}

		if (navigator.onLine === false)
		{
			return // the 'online' listener reconnects
		}

		// token missing or about to expire (old tab, long backoff), back from idle / bfcache, or a channel
		// token in `desired` about to expire: get fresh ones first, in one request (the reply also carries
		// the current badge counts), instead of one 109 and one token request per channel
		const stale = staleChannels()
		if (catchUp || !cfg.tok || !cfg.exp || cfg.exp - now() < 30 || stale.length)
		{
			opening = true
			try
			{
				const fresh = await fetchTokens(stale.map(([, info]) => info))
				catchUp = false
				for (const [ch, info] of stale)
				{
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
		pingSeconds = 0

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
			pending = new Map()
			subscribed.clear()
			subExpiresAt.clear()
			connExpiresAt = 0
			clearTimers()
			setConnected(false)

			const code = e.code || 0
			log('closed', code, e.reason)

			// 3500-3999 / 4500-4999: terminal (invalid token, bad request, force disconnect, limits ...)
			if ((code >= 3500 && code < 4000) || (code >= 4500 && code < 5000))
			{
				stop('terminal disconnect ' + code)
				return
			}

			if (code === 3005 || code === 3006)
			{
				cfg.exp = 0 // connection / subscription expired: new tokens before reconnecting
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
					tid: parsed.kind === 'thread' ? parsed.id : 0,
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

	// `tid` stays for 1.0.x leaders (thread channels only)
	const wantsToList = () => Array.from(localWants, ([ch, w]) => ({ ch, tid: w.tid || 0, tok: w.tok, exp: w.exp }))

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

	const doPresence = ch => new Promise((resolve, reject) =>
	{
		if (!connected || subscribed.get(ch) !== 'ok')
		{
			reject(new Error('not subscribed'))
			return
		}
		const timer = setTimeout(() => reject(new Error('presence timeout')), RPC_TIMEOUT_MS)
		const sent = sendCommands([command('presence', { channel: ch }, reply =>
		{
			clearTimeout(timer)
			if (reply.error)
			{
				reject(new Error('presence error ' + reply.error.code))
				return
			}
			resolve(presenceList(reply.presence))
		})])
		if (!sent)
		{
			clearTimeout(timer)
			reject(new Error('socket closed'))
		}
	})

	const doPublishTyping = ch =>
	{
		if (!connected || subscribed.get(ch) !== 'ok')
		{
			return
		}
		sendCommands([command('publish', { channel: ch, data: { t: 'typing' } }, reply =>
		{
			if (reply.error)
			{
				log('typing publish refused', ch, reply.error)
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

	const announce = () =>
	{
		if (mode === 'follower' && !frozen && !stopped)
		{
			XF.CrossTab.trigger(EV_WANT, { uid: cfg.uid, tab: tabId, subs: wantsToList(), vis: !document.hidden })
		}
	}

	const requestLeadership = () =>
	{
		mode = 'follower'
		lockAbort = typeof AbortController === 'function' ? new AbortController() : null
		const controller = lockAbort
		const options = controller ? { signal: controller.signal } : {}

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

	const setLocalWants = next =>
	{
		const changed = !sameKeys(localWants, next)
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

	const onNavigated = () =>
	{
		rescan()
		if (cfg && !stopped)
		{
			Live.scan()
		}
	}

	// uss-acc:cleanup: the old page is about to go; drop its channels before the next page's
	// uss-acc:navigated subscribes again (one thread / dm subscription per page)
	const onCleanup = () =>
	{
		resetTitleCount()
		Live.cleanup()
		if (cfg && !stopped)
		{
			markerWants = new Map()
			setLocalWants(computeWants())
		}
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
			announce() // carries vis: true, which wakes an idle leader
		}
		else
		{
			markActive()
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

	// XF.ajax with no global loading indicator and no error overlay; resolves to the reply data or null
	const liveAjax = async (method, url, data) =>
	{
		try
		{
			const res = await XF.ajax(method, url, data || {}, null, {
				skipDefault: true,
				skipError: true,
				global: false,
			})
			return res && res.data && typeof res.data === 'object' ? res.data : null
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
		return null
	}

	const isFaded = node => !!node && node.nodeType === Node.COMMENT_NODE

	// Live changes above the reader (a post re-rendered, a reactions bar appearing, a post removed) must
	// not move what they are reading. Browser scroll anchoring cannot help when its anchor is inside the
	// replaced element, so keep the first message in view at the same place by hand.
	const keepReadingPosition = fn =>
	{
		let anchor = null
		let top = 0
		for (const m of document.querySelectorAll('.message[id^="js-post-"], .message[id^="convMessage-"]'))
		{
			const r = m.getBoundingClientRect()
			if (r.bottom > 0)
			{
				anchor = m
				top = r.top
				break
			}
		}
		// the browser's own anchoring would adjust too, after this, and move the page twice: off for this
		// change, back on in the next frame
		const root = document.scrollingElement || document.documentElement
		const prev = root.style.overflowAnchor
		root.style.overflowAnchor = 'none'
		let result
		try
		{
			const anchorId = anchor ? anchor.id : ''
			result = fn()
			// the message being read may itself be among the replaced ones (an edit to it arriving in the
			// same batch as changes above it): measure its replacement, found by the same id
			const now = anchor && anchor.isConnected ? anchor : (anchorId ? document.getElementById(anchorId) : null)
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
				root.style.overflowAnchor = prev
			})
		}
		return result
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
		// entirely above the viewport: nothing to see fading, and the collapse would move the page
		const above = el.getBoundingClientRect().bottom <= 0
		const done = () =>
		{
			if (!el.isConnected)
			{
				return
			}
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
		}
		if (above)
		{
			keepReadingPosition(done)
		}
		else if (XF.Animate && typeof XF.Animate.fadeUp === 'function')
		{
			XF.Animate.fadeUp(el, { complete: done })
		}
		else
		{
			done()
		}
	}

	// a message element the member is editing (quick edit form) is never replaced under them
	const isEditing = el => !!(el && el.querySelector('form, textarea, [contenteditable="true"]'))

	// insert messages (posts or conversation messages) the way XF's quick reply does, so every handler
	// activates; drops a message whose id is already on the page (an own quick reply raced us)
	const insertLiveMessages = (html, container, onDone) =>
	{
		const dedupe = messages =>
		{
			for (const m of messages)
			{
				const anchor = m.id ? m : m.querySelector('[id^="convMessage-"], [id^="js-post-"]')
				const id = anchor ? anchor.id : ''
				if (id && document.querySelectorAll('[id="' + id.replace(/"/g, '') + '"]').length > 1)
				{
					m.remove()
				}
			}
			if (onDone)
			{
				onDone(messages)
			}
		}

		if (XF.Message && typeof XF.Message.insertMessages === 'function')
		{
			XF.Message.insertMessages(html, container, true, dedupe)
			return
		}

		// message.js not loaded (no quick reply on this page): same steps without the animation
		XF.setupHtmlInsert(html, (node, data, onComplete) =>
		{
			const nodes = node.nodeType === Node.ELEMENT_NODE ? [node] : Array.from(node.childNodes)
			const inserted = []
			for (const n of nodes)
			{
				if (n.nodeType === Node.ELEMENT_NODE)
				{
					container.appendChild(n)
					inserted.push(n)
				}
			}
			onComplete(true)
			for (const n of inserted)
			{
				XF.activate(n)
			}
			dedupe(inserted)
			return false
		})
	}

	// replace a whole message, or only its reactions bar, with the freshly rendered one
	// put one freshly rendered message in place of el (an element or a faded placeholder); returns the node
	// to activate, or null when nothing was changed
	const applyFresh = (el, fresh, what) =>
	{
		if (!fresh || !el || !el.isConnected || (!isFaded(el) && isEditing(el)))
		{
			return null
		}
		if (what === 'react' && !isFaded(el))
		{
			const oldList = el.querySelector('.js-reactionsList')
			const newList = fresh.querySelector('.js-reactionsList')
			if (!oldList || !newList)
			{
				return null
			}
			oldList.replaceWith(newList)
			return newList
		}
		if (isFaded(el) && fadedNodes.get(fresh.id) === el)
		{
			fadedNodes.delete(fresh.id)
		}
		el.replaceWith(fresh)
		return fresh
	}

	const replaceMessage = (el, html, what) =>
	{
		XF.setupHtmlInsert(html, (node, data, onComplete) =>
		{
			const target = keepReadingPosition(() => applyFresh(el, firstMessage(node), what))
			onComplete(true)
			if (target)
			{
				XF.activate(target)
			}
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

		const rateOk = () =>
		{
			if (!L.perMin)
			{
				return 0 // 0 = no cap
			}
			const cutoff = Date.now() - 60000
			while (fetchTimes.length && fetchTimes[0] < cutoff)
			{
				fetchTimes.shift()
			}
			return fetchTimes.length < L.perMin ? 0 : fetchTimes[0] + 60000 - Date.now() + 50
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

		// only a crowd needs spreading: no jitter for up to LIVE_JITTER_FREE viewers, then 20 ms per viewer
		const jitterMax = () =>
		{
			if (!page || !page.pollPresence)
			{
				return LIVE_JITTER_UNKNOWN_MS
			}
			const n = Array.isArray(page.viewers) ? page.viewers.length : 0
			return Math.min(LIVE_JITTER_MS, Math.max(0, (n - LIVE_JITTER_FREE) * 20))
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
			return Math.max(0, fetchTimes[fetchTimes.length - 1] + Math.ceil(60000 / L.perMin) - Date.now())
		}

		const enqueue = (key, fn) =>
		{
			queue.set(key, fn)
			arm()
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
			if (waitVisible)
			{
				waitVisible = false
				arm()
			}
			if (page && page.pollPresence)
			{
				if (Date.now() - page.presenceAt > PRESENCE_POLL_MS)
				{
					page.pollPresence()
				}
			}
		}

		// ------------------------------------------------ Activity block (presence + typing)

		const memberUrl = u =>
		{
			const tpl = typeof L.memberUrl === 'string' ? L.memberUrl : ''
			return tpl && tpl.includes('2147483647') ? tpl.replace('2147483647', String(u)) : ''
		}

		const buildActivity = () =>
		{
			const tpl = document.getElementById('ussAcc-liveActivityTpl')
			let block = null
			if (tpl && tpl.content && tpl.content.firstElementChild)
			{
				block = tpl.content.firstElementChild.cloneNode(true)
			}
			if (!block || !block.querySelector('.js-ussAccViewers') || !block.querySelector('.js-ussAccTyping'))
			{
				// the template was removed from the style: the same markup, built here
				block = createEl('div', 'block ussAcc-activity')
				const container = createEl('div', 'block-container')
				const body = createEl('div', 'block-body')
				const row = createEl('div', 'block-row block-row--minor ussAcc-activity-row js-ussAccViewersRow')
				row.appendChild(createEl('span', 'ussAcc-activity-label', XF.phrase('uss_acc_live_viewing_now')))
				row.appendChild(createEl('ul', 'listHeap ussAcc-activity-viewers js-ussAccViewers'))
				row.appendChild(createEl('span', 'ussAcc-activity-more js-ussAccViewersMore'))
				const typing = createEl('div', 'block-row block-row--minor ussAcc-activity-typing js-ussAccTyping')
				typing.setAttribute('aria-live', 'polite')
				body.appendChild(row)
				body.appendChild(typing)
				container.appendChild(body)
				block.appendChild(container)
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

			// viewers (presence), other members only, hidden-status entries never shown
			const viewers = (p.viewers || []).filter(v => v.u !== myUid && !v.h)
			const row = block.querySelector('.js-ussAccViewersRow') || block.querySelector('.js-ussAccViewers').parentNode
			const list = block.querySelector('.js-ussAccViewers')
			const more = block.querySelector('.js-ussAccViewersMore')
			const key = viewers.map(v => v.u + ':' + (v.a || (v.d ? v.d[2] : ''))).join(',')
			if (key !== p.viewersKey)
			{
				p.viewersKey = key
				list.textContent = ''
				for (const v of viewers.slice(0, VIEWERS_MAX))
				{
					list.appendChild(viewerItem(v))
				}
				const extra = viewers.length - VIEWERS_MAX
				if (more)
				{
					more.textContent = extra > 0 ? XF.phrase('uss_acc_live_x_more', { '{count}': formatCount(extra) }) : ''
				}
				if (viewers.length)
				{
					XF.activate(list)
				}
			}
			if (row)
			{
				row.hidden = !viewers.length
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
			if (names.length === 1)
			{
				text = XF.phrase('uss_acc_live_x_is_typing', { '{name}': names[0] })
			}
			else if (names.length > 1 && names.length <= 3)
			{
				text = XF.phrase('uss_acc_live_x_are_typing', { '{names}': names.join(', ') })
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

			block.hidden = !viewers.length && !text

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

		const setupActivity = p =>
		{
			if (!L.presence && !L.typing)
			{
				return
			}
			const block = buildActivity()
			if (!placeActivity(block))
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
				p.pollPresence = () =>
				{
					if (page !== p || document.hidden || p.polling)
					{
						return
					}
					p.polling = true
					p.presenceAt = Date.now()
					presence(p.ch)
						.then(list =>
						{
							if (page === p)
							{
								p.viewers = list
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
			const onBlur = () =>
			{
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

		// ------------------------------------------------ threads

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
			if (page !== p || !data || !data.html || typeof data.html.content !== 'string' || !toInt(data.lastDate)
				|| toInt(data.lastDate) < getLastDate(p.marker))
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
			}
			if (!tpl.content.querySelector('.message'))
			{
				setLastDate(p.marker, data.lastDate)
				return
			}
			data.html.content = tpl.innerHTML
			// XF's own "messages have been posted" notices (draft autosave, 1.0.x) are now stale
			for (const el of container.querySelectorAll('.js-newMessagesIndicator'))
			{
				el.remove()
			}
			setLastDate(p.marker, data.lastDate)
			insertLiveMessages(data.html, container, () => startFollow(p))
		}

		// Once live messages extend a page past what the server rendered, a reload or a shared link of
		// the old URL would land on the wrong page or post. From then on the URL follows the message being
		// read: XF's own permalink for it (threads/<thread>/post-<id>, direct-messages/replies/<id>), taken
		// from the message's attribution link, so route filters and custom routes are respected.
		// replaceState keeps history.state (the SPA's entry), so Back and Forward are unchanged.
		const messageLink = el =>
		{
			const pid = el.id && el.id.startsWith('js-post-') ? el.id.slice(8) : ''
			const mid = el.id && el.id.startsWith('convMessage-') ? el.id.slice(12) : ''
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
			for (const m of container.querySelectorAll('.message[id^="js-post-"], .message[id^="convMessage-"]'))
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
				if (u.origin === location.origin && u.pathname + u.search !== location.pathname + location.search)
				{
					history.replaceState(history.state, '', u.pathname + u.search)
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
		const fetchPosts = async p =>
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
				if (el && (isFaded(el) || !isEditing(el)) && !(what === 'react' && isFaded(el)))
				{
					ids.push(id)
				}
			}
			for (let i = 0; i < ids.length && page === p; i += LIVE_POSTS_MAX)
			{
				const chunk = ids.slice(i, i + LIVE_POSTS_MAX)
				const data = await liveAjax('POST', L.postUrl, chunk.length === 1 ? { post_id: chunk[0] } : { post_ids: chunk.join(',') })
				if (page !== p || !data)
				{
					return
				}
				// single-post replies say gone:true; batch replies list the ids this viewer cannot see
				const gone = data.gone === true ? chunk : (Array.isArray(data.gone) ? data.gone.map(toInt) : [])
				for (const id of gone)
				{
					fadeRemove(byId('js-post-' + id), true)
				}
				if (data.html && data.html.content)
				{
					XF.setupHtmlInsert(data.html, (node, d, onComplete) =>
					{
						const targets = []
						keepReadingPosition(() =>
						{
							for (const fresh of allMessages(node))
							{
								const id = toInt(String(fresh.id || '').replace('js-post-', ''))
								const t = id && want.has(id) ? applyFresh(byId('js-post-' + id), fresh, want.get(id)) : null
								if (t)
								{
									targets.push(t)
								}
							}
						})
						onComplete(true)
						for (const t of targets)
						{
							XF.activate(t)
						}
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
									enqueue('newposts', () => fetchNewPosts(p))
								}
							}, OWN_REPLY_CHECK_MS)
						}
						return
					}
					// the same second as the newest post shown is still new (dates have 1 s precision)
					if (byId('js-post-' + postId) || toInt(data.post_date) < getLastDate(p.marker))
					{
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
						noteLiveInserted(toInt(data.post_id), () => page === p)
						bumpTitleCount('p' + toInt(data.post_id))
						enqueue('newposts', () => fetchNewPosts(p))
					}
					else
					{
						showNewPostsIndicator(p.marker, data)
						bumpTitleCount('p' + toInt(data.post_id))
					}
					return
				}

				case 'post_edit':
					if (p.live && toInt(data.user_id) !== myUid)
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

		const fetchDmNew = async p =>
		{
			const ids = Array.from(p.dmPending.keys()).sort((a, b) => a - b)
			for (const id of ids)
			{
				const date = p.dmPending.get(id)
				p.dmPending.delete(id)
				if (page !== p || dmMessageEl(id))
				{
					continue
				}
				const container = document.querySelector('.js-replyNewMessageContainer')
				if (!container || !p.msgUrl)
				{
					return
				}
				// the newest one marks the conversation read, as opening it would (core actionView): this
				// tab is visible (enqueue runs visible only), which also publishes dm_read for "Seen"
				const params = { message_id: id }
				if (id === ids[ids.length - 1] && document.visibilityState === 'visible')
				{
					params.mark_read = 1
				}
				const data = await liveAjax('POST', p.msgUrl, params)
				if (page !== p || !data || data.gone || !data.html || dmMessageEl(id))
				{
					continue
				}
				setLastDate(p.marker, date)
				insertLiveMessages(data.html, container, () =>
				{
					renderSeen(p)
					startFollow(p)
				})
			}
		}

		const queueDmMessage = (p, id, what) =>
		{
			if (!dmMessageEl(id))
			{
				return
			}
			enqueue('dm:' + id + ':' + what, async () =>
			{
				const el = dmMessageEl(id)
				if (page !== p || !el || isEditing(el) || !p.msgUrl)
				{
					return
				}
				const data = await liveAjax('POST', p.msgUrl, { message_id: id })
				const current = dmMessageEl(id)
				if (page !== p || !data || !current)
				{
					return
				}
				if (data.gone)
				{
					fadeRemove(current)
				}
				else if (data.html)
				{
					replaceMessage(current, data.html, what)
				}
			})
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
			for (const el of container.querySelectorAll('.ussAcc-seen'))
			{
				if (!show || !show.contains(el))
				{
					el.remove()
				}
			}
			if (show && !show.querySelector('.ussAcc-seen'))
			{
				const mark = createEl('div', 'ussAcc-seen', XF.phrase('uss_acc_live_seen'))
				const anchor = show.querySelector('.message-main') || show.querySelector('.message-cell--main') || show
				anchor.appendChild(mark)
			}
		}

		const onDm = (p, data, info) =>
		{
			switch (data.t)
			{
				case 'typing':
					onTyping(p, info)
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
					if (!id || (author && author === myUid) || dmMessageEl(id) || !p.latest
						|| toInt(data.message_date) < getLastDate(p.marker))
					{
						return
					}
					bumpTitleCount('m' + id)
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
			if (!page)
			{
				return
			}
			const p = page
			page = null
			clearInterval(p.presenceTimer)
			clearTimeout(p.typingTimer)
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
			viewers: [],
			viewersKey: null,
			detach: [],
			postWant: new Map(), // post id -> 'full' | 'react', fetched together
			follow: false, // the URL follows the message being read (after live inserts extend the page)
			followTimer: null,
			dmPending: new Map(),
			readDates: new Map(),
			activity: null,
			presenceTimer: null,
			typingTimer: null,
			pollPresence: null,
			presenceAt: 0,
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
				// 1.0.x markers carry neither attribute: they are only rendered on the latest page
				p.latest = !thread.hasAttribute('data-uss-rt-latest') || thread.getAttribute('data-uss-rt-latest') === '1'
				p.live = thread.hasAttribute('data-uss-rt-live')
					? thread.getAttribute('data-uss-rt-live') === '1'
					: !!L.threads
				if (thread.getAttribute('data-uss-rt-post-url'))
				{
					L.postUrl = L.postUrl || thread.getAttribute('data-uss-rt-post-url')
				}
				page = p
				setupActivity(p)
				setupTypingSender(p)
			}
			else if (dm)
			{
				const p = newPage('dm', dm)
				p.latest = !dm.hasAttribute('data-uss-rt-latest') || dm.getAttribute('data-uss-rt-latest') === '1'
				p.msgUrl = dm.getAttribute('data-uss-rt-msg-url') || L.dmUrl || ''
				p.seen = dm.hasAttribute('data-uss-rt-seen') ? dm.getAttribute('data-uss-rt-seen') === '1' : !!L.seen
				page = p
				setupActivity(p)
				setupTypingSender(p)
			}
			else if (isList)
			{
				page = newPage('list', null)
			}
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

		return {
			configure,
			scan,
			cleanup,
			onEvent,
			onVisible,
			getPage: () => page,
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

		// once per burst, at most once per 10 s across tabs
		const scheduleFetch = () =>
		{
			if (fetchTimer)
			{
				return
			}
			const last = toInt(lsGet(LS_AT))
			const wait = Math.max(800, last + TOAST_MIN_GAP_MS - Date.now())
			fetchTimer = setTimeout(async () =>
			{
				fetchTimer = null
				lsSet(LS_AT, Date.now())
				const url = U.alertsUrl
				if (!url || stopped)
				{
					return
				}
				// uss-acc/live/alert: the newest unviewed alerts, marking nothing viewed or read (the
				// alerts badge keeps its count until the member opens the alerts menu)
				const data = await liveAjax('POST', url)
				if (data && data.html)
				{
					present(data.html)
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
			return (claimId && scope.querySelector('.js-alert[data-alert-id="' + claimId + '"]'))
				|| scope.querySelector('.js-alert.is-unread')
				|| scope.querySelector('.js-alert')
		}

		// the post an alert row links to (core alert_post_* templates: link('posts', $content), friendly
		// "/posts/N/" or "?posts/N/")
		const alertPostId = row =>
		{
			for (const a of row.querySelectorAll('a[href]'))
			{
				const m = /[/?]posts\/(\d+)(?:[/?#]|$)/.exec(a.getAttribute('href') || '')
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

		const present = html =>
		{
			const claimId = toInt(lsGet(LS_CLAIM))
			XF.setupHtmlInsert(html, (node, data, onComplete) =>
			{
				const item = pickAlert(node, claimId)
				const row = item ? item.querySelector('.contentRow') : null
				onComplete(true)
				if (!row)
				{
					return false
				}
				// about a post this visible page is inserting live (a reply in the thread the member is
				// reading, often while composing at its bottom): the post is the notice, a toast would
				// only cover the page; the alerts badge still counts it
				if (!document.hidden && alertTargetIsLive(row))
				{
					return false
				}
				// the read toggle needs the alerts-list handler of the menu: not in a toast
				for (const el of row.querySelectorAll('.js-alertToggle'))
				{
					const wrap = el.closest('.u-pullRight')
					;(wrap || el).remove()
				}
				if (document.hidden)
				{
					if (desktopReady())
					{
						desktop(row)
					}
				}
				else if (U.toast)
				{
					toast(row)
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

		// keep clear of the style's sticky header (top) and the cookie notice / bottom fixer (bottom)
		const measure = (stack, pos) =>
		{
			let offset = 0
			if (pos.indexOf('top') === 0)
			{
				// the navigation bar holds the account, inbox and alerts links: never cover it, stuck or
				// not (at the top of the page the sticky bar sits below the header); other sticky or fixed
				// bars only while they are in the top half of the window
				const half = window.innerHeight / 2
				for (const el of document.querySelectorAll('.p-nav, .p-navSticky, [data-xf-init~="sticky-header"], .p-staffBar'))
				{
					const r = el.getBoundingClientRect()
					if (!r.height || r.bottom <= 0 || r.top >= half || r.bottom <= offset)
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
					offset = r.bottom
				}
			}
			else
			{
				for (const el of document.querySelectorAll('.u-bottomFixer'))
				{
					const r = el.getBoundingClientRect()
					if (r.height && r.bottom >= window.innerHeight - 1)
					{
						offset = Math.max(offset, window.innerHeight - r.top)
					}
				}
				// never over a composer's submit buttons: the quick reply's button group, the Messenger
				// composer, and the buttons of the form holding the focused editor or field, while they
				// are in the lower half of the window in the toast's column
				const obstacles = new Set(document.querySelectorAll('.js-quickReply .formButtonGroup, .js-ussMsgrComposer'))
				const active = document.activeElement
				if (active && active !== document.body && active.closest)
				{
					const form = active.closest('form')
					const group = form ? form.querySelector('.formButtonGroup') : null
					if (group)
					{
						obstacles.add(group)
					}
				}
				const col = stack.getBoundingClientRect()
				const half = window.innerHeight / 2
				for (const el of obstacles)
				{
					const r = el.getBoundingClientRect()
					if (!r.height || r.top >= window.innerHeight || r.bottom <= half
						|| r.right <= col.left || r.left >= col.right)
					{
						continue
					}
					offset = Math.max(offset, window.innerHeight - r.top)
				}
			}
			stack.style.setProperty('--ussAcc-toast-offset', Math.max(0, Math.round(offset)) + 'px')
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
			document.addEventListener('focusin', remeasure)
			document.addEventListener('focusout', remeasure)
			document.addEventListener('input', remeasure, { passive: true })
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
			}
			return stack
		}

		const toast = row =>
		{
			const pos = positions.includes(U.toastPos) ? U.toastPos : 'bottom-right'
			const stack = getStack(pos)
			measure(stack, pos)
			bindRemeasure()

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
			const close = createEl('button', 'button button--link button--small ussAcc-toast-close', XF.phrase('uss_acc_live_close'))
			close.type = 'button'
			footer.appendChild(close)
			content.appendChild(footer)
			item.appendChild(content)

			// newest nearest to the anchored edge; at most 3
			if (pos.indexOf('top') === 0)
			{
				stack.prepend(item)
			}
			else
			{
				stack.appendChild(item)
			}
			const items = stack.querySelectorAll('.ussAcc-toast')
			for (let i = 3; i < items.length; i++)
			{
				const old = pos.indexOf('top') === 0 ? items[i] : items[items.length - 1 - i]
				old.remove()
			}

			XF.activate(item)

			let hideTimer = null
			const dismiss = () =>
			{
				clearTimeout(hideTimer)
				item.classList.remove('is-active')
				setTimeout(() => item.remove(), 400)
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

	const subscribe = (ch, tok) =>
	{
		if (!booted)
		{
			// a caller initialised before this file's XF.ready handler (e.g. the Messenger on a full
			// page load): hold the request until init() has read the config and the channel prefix
			return new Promise(resolve => preInitSubs.push({ ch, tok, resolve }))
		}
		const parsed = parseChannel(ch)
		if (!cfg || stopped || !parsed || typeof tok !== 'string' || !tok)
		{
			return Promise.resolve(false)
		}
		const exp = toInt(tokenClaim(tok, 'exp'))
		if (isRevoked(ch, exp))
		{
			return Promise.resolve(false)
		}
		apiWants.set(ch, { kind: parsed.kind, id: parsed.id, tid: parsed.kind === 'thread' ? parsed.id : 0, tok, exp })
		setLocalWants(computeWants())
		return subscribedPromise(ch)
	}

	const unsubscribe = ch =>
	{
		if (!cfg || !apiWants.delete(ch))
		{
			return
		}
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

	// members on the channel now: [{u, n, a}] from Centrifugo presence (this member included)
	const presence = ch =>
	{
		if (!cfg || stopped || !localWants.has(ch))
		{
			return Promise.reject(new Error('not subscribed'))
		}
		if (mode === 'leader' || mode === 'solo')
		{
			return doPresence(ch)
		}
		return rpc('presence', { ch }).then(r =>
		{
			if (!r || !r.ok || !Array.isArray(r.list))
			{
				throw new Error('presence failed')
			}
			return r.list
				.map(v => ({ u: toInt(v && v.u), n: v && typeof v.n === 'string' ? v.n : '', a: v && typeof v.a === 'string' ? v.a : null, h: !!(v && v.h) }))
				.filter(v => v.u)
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
				p.resolve(subscribe(p.ch, p.tok))
			}
		}
	}

	const boot = () =>
	{
		// XF.config.ussAccRt (this feature's own helper_js_global modification); XF.config.ussAcc.rt is
		// accepted as a fallback for builds whose SPA config block also carries it
		const c = XF.config
			? (XF.config.ussAccRt || (XF.config.ussAcc && XF.config.ussAcc.rt) || null)
			: null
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
			XF.CrossTab.on(EV_POST, msg =>
			{
				// a 1.0.x leader (another tab not yet reloaded after an upgrade)
				if (mode === 'follower' && !frozen && !stopped && msg && msg.uid === cfg.uid && msg.ch
					&& msg.data && msg.data.t === 'post')
				{
					deliver(msg.ch, msg.data, null)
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
		publishTyping,
		presence,
		isConnected,
	}

	XF.ready(init)
})(window, document)
