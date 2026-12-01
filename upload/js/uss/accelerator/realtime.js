/*
 * USS Accelerator - realtime (Feature C)
 *
 * Minimal Centrifugo v6 bidirectional JSON-protocol client over WebSocket (no centrifuge-js):
 *   connect with a JWT whose `channels` claim subscribes the member to the personal channel server-side
 *   (the client never subscribes to it itself), subscribe to thread channels with subscription tokens,
 *   refresh/sub_refresh before expiry, reconnect with exponential backoff and full jitter.
 *
 * One socket per browser: the tab that holds the navigator.locks lock is the leader.  Other tabs tell
 * it which thread channels they need (XF.CrossTab) and receive thread events back the same way.
 * Badge counts go through XF.updateVisitorCounts(counts, true), which already fans out to every tab.
 * Without navigator.locks (insecure context, old browser) every tab runs its own socket.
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
 *   - threads: at most one thread channel per page; `uss-acc:cleanup` (SPA) drops it before the next
 *     page's `uss-acc:navigated` subscribes again.  Post events from this member are ignored, and a tab
 *     without focus shows "(N) " new replies in its title until it is focused.
 *   - thread tokens: a connect renews every stale thread token in the same token request; an expired
 *     subscription (109 / 2501) is renewed once at once, then with the token backoff.  A thread the
 *     token endpoint no longer returns is revoked in every tab: older page tokens for it are ignored.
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

	const MARKER = '[data-uss-rt-thread]'
	const EV_WANT = 'ussAccRtWant'
	const EV_HELLO = 'ussAccRtHello'
	const EV_POST = 'ussAccRtPost'
	const EV_REVOKE = 'ussAccRtRevoke'
	const MAX_TOKEN_THREADS = 20 // RealtimeController::MAX_THREADS
	const THREAD_TOKEN_LEAD_S = 60 // a thread token closer than this to exp is renewed before subscribing
	const HEARTBEAT_MS = 60000
	const OWNER_TTL_MS = 150000
	const BACKOFF_BASE_MS = 1000
	const BACKOFF_CAP_MS = 30000
	const TOKEN_BACKOFF_BASE_MS = 15000
	const TOKEN_BACKOFF_CAP_MS = 600000
	const IDLE_MS = 30 * 60 * 1000 // every tab hidden this long: close the socket
	const RESTORE_KEEPALIVE_MS = 60000 // bfcache restore after this long hidden: XF.KeepAlive.refresh()

	const tabId = Math.random().toString(36).slice(2) + Date.now().toString(36)

	let cfg = null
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

	// thread channels this tab shows: channel -> { tid, tok, exp }
	let localWants = new Map()

	// thread channels a token refresh found no longer viewable: channel -> exp of the newest token held
	// at that moment.  A token with exp <= that value was issued before the failed permission check and
	// is ignored (page markers, follower announcements); only a page rendered later, whose token passed
	// a fresh canView(), brings the channel back.
	const revoked = new Map()

	const isRevoked = (ch, exp) => revoked.has(ch) && (parseInt(exp, 10) || 0) <= revoked.get(ch)

	const now =() => Math.floor(Date.now() / 1000) + timeOffset

	const log = (...args) =>
	{
		if (XF.config && XF.config.fullJs && window.console)
		{
			console.debug('[uss-acc rt]', ...args)
		}
	}

	// ------------------------------------------------------------------ page side: thread markers

	// at most one thread channel per page: the first valid marker
	const scanMarkers = () =>
	{
		const wants = new Map()
		for (const el of document.querySelectorAll(MARKER))
		{
			const ch = el.getAttribute('data-uss-rt-channel')
			const tok = el.getAttribute('data-uss-rt-token')
			const tid = parseInt(el.getAttribute('data-uss-rt-thread'), 10)
			const exp = parseInt(el.getAttribute('data-uss-rt-exp'), 10) || 0
			if (ch && tok && tid > 0 && !isRevoked(ch, exp))
			{
				wants.set(ch, { tid, tok, exp })
				break
			}
		}

		return wants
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

	// `sub` claim of a JWT (base64url JSON); '' when unreadable
	const tokenSub = tok =>
	{
		try
		{
			const part = String(tok).split('.')[1] || ''
			const b64 = part.replace(/-/g, '+').replace(/_/g, '/')
			const json = JSON.parse(atob(b64 + '==='.slice((b64.length + 3) % 4)))
			return json && json.sub !== undefined ? String(json.sub) : ''
		}
		catch (e)
		{
			return ''
		}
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
		const fromMarker = parseInt(marker.getAttribute('data-uss-rt-last'), 10) || 0

		return Math.max(fromInput || 0, fromMarker)
	}

	const getMessagesContainer = () =>
		document.querySelector('div[data-type="post"] .js-replyNewMessageContainer')
		|| document.querySelector('.js-replyNewMessageContainer')

	// Same markup as the core thread_save_draft template, so XF.MessageLoaderClick (message.js) loads the
	// posts in place and QuickReply removes the indicator after a reply.  Never fetched automatically.
	const showNewPostsIndicator = (marker, data) =>
	{
		if (document.getElementById('js-post-' + data.post_id))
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
		link.setAttribute('data-xf-click', 'message-loader')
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

	// "(N) " new replies in the title while this tab has no focus; XF's own "(count) " prefix (title_count)
	// is replaced the same way XF.pageTitleCounterUpdate replaces it, and the exact title is put back
	// on focus unless something else changed it meanwhile
	const titlePosts = new Set()
	let titleRestore = null // document.title before our prefix
	let titlePlain = '' // title without any "(count) " prefix
	let titleSet = null // the title we set

	const bumpTitleCount = postId =>
	{
		if (typeof document.hasFocus === 'function' && document.hasFocus())
		{
			return
		}

		titlePosts.add(postId)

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

	const onThreadEvent = (ch, data) =>
	{
		if (!data || data.t !== 'post' || !localWants.has(ch))
		{
			return
		}

		// this member's own reply (quick reply already shows it; another tab of theirs needs no notice)
		const author = parseInt(data.user_id, 10) || 0
		if (author && author === myUid)
		{
			return
		}

		for (const marker of document.querySelectorAll(MARKER))
		{
			if (marker.getAttribute('data-uss-rt-channel') !== ch)
			{
				continue
			}

			if (document.getElementById('js-post-' + data.post_id)
				|| !(parseInt(data.post_date, 10) > getLastDate(marker)))
			{
				return
			}

			showNewPostsIndicator(marker, data)
			bumpTitleCount(parseInt(data.post_id, 10) || 0)
			return
		}
	}

	// ------------------------------------------------------------------ token endpoint

	const fetchTokens = async threadIds =>
	{
		const res = await XF.ajax('POST', cfg.tokenUrl, { thread_ids: threadIds }, null, {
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

	// channel -> { tid, tok, exp, owners: Map(tabId -> lastSeen ms) }  (thread channels only)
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

	// returns the command id; cb(reply) gets the reply object ({id, <method>: result} or {id, error})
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
		connected = false
		pending = new Map()
		subscribed.clear()
		subExpiresAt.clear()
		connExpiresAt = 0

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

	// refresh (connection) + sub_refresh (each thread channel) in one batched frame
	const refreshTokens = async () =>
	{
		if (refreshing || !canRun())
		{
			return
		}
		refreshing = true

		try
		{
			// the endpoint renews at most MAX_TOKEN_THREADS per call: the soonest to expire first, the rest
			// come up again through scheduleRefresh
			const channels = []
			for (const [ch, state] of subscribed)
			{
				if (state === 'ok' && desired.has(ch))
				{
					channels.push(ch)
				}
			}
			channels.sort((a, b) => (subExpiresAt.get(a) || 0) - (subExpiresAt.get(b) || 0))
			channels.length = Math.min(channels.length, MAX_TOKEN_THREADS)
			const infos = new Map(channels.map(ch => [ch, desired.get(ch)]))

			const fresh = await fetchTokens(channels.map(ch => infos.get(ch).tid))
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
				const t = threadToken(fresh, ch, info)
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
	}

	// the renewed subscription token for this channel from a token reply, or null when the thread is
	// no longer viewable; { token, exp }
	const threadToken = (fresh, ch, info) =>
	{
		const t = fresh && fresh.threads ? fresh.threads[String(info.tid)] : null
		if (!t || t.channel !== ch || !t.token)
		{
			return null
		}
		return { token: t.token, exp: parseInt(t.exp, 10) || cfg.exp }
	}

	// leader / solo: the token endpoint refused this thread (canView() failed).  Drop it, remember the
	// newest token held so it cannot come back from a page marker or a follower, and tell the other tabs
	// of this member so they stop announcing it (they may lead later).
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

	// drop a revoked channel from this tab's own page wants (the marker stays in the DOM, inert)
	const forgetRevoked = ch =>
	{
		const w = localWants.get(ch)
		if (w && isRevoked(ch, w.exp))
		{
			localWants.delete(ch)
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

	// a 'failed' thread channel whose token expired (109 on subscribe, 2501 push): fetch a new token,
	// then subscribe.  A failed fetch, or a fresh token that is refused again (clock skew), retries with
	// the token backoff instead of leaving the channel dead or looping on the endpoint.
	const renewChannel = ch =>
	{
		const info = desired.get(ch)
		if (!info || retryTimers.has(ch) || info.renewing)
		{
			return
		}
		info.renewing = true

		fetchTokens([info.tid]).then(fresh =>
		{
			info.renewing = false
			if (desired.get(ch) !== info)
			{
				return
			}
			const t = threadToken(fresh, ch, info)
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
				return
			}

			const code = reply.error.code
			if (code === 105) // already subscribed
			{
				subscribed.set(ch, 'ok')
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
			// 102 unknown channel (namespace missing), 103 permission denied: give up on this channel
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
		const data = pub ? pub.data : null
		if (!data || typeof data !== 'object')
		{
			return
		}

		if (ch === cfg.ch)
		{
			if (data.t === 'counts')
			{
				applyCounts(data)
			}
			return
		}

		if (data.t === 'post')
		{
			onThreadEvent(ch, data)
			if (mode === 'leader')
			{
				XF.CrossTab.trigger(EV_POST, { uid: cfg.uid, ch, data })
			}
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
		// join / leave / message / subscribe / connect / refresh pushes are not used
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
		connected = true
		attempt = 0
		pingSeconds = parseInt(r.ping, 10) || 0
		wantPong = !!r.pong
		connExpiresAt = r.expires && r.ttl ? now() + r.ttl : 0
		armWatchdog()
		scheduleRefresh()
		reconcile()
	}

	let opening = false

	// thread channels in `desired` whose token is missing its exp or expires within THREAD_TOKEN_LEAD_S,
	// soonest first, at most one endpoint batch: [[channel, info], ...]
	const staleThreads = () =>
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
		return list.slice(0, MAX_TOKEN_THREADS)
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

		// token missing or about to expire (old tab, long backoff), back from idle / bfcache, or a thread
		// token in `desired` about to expire: get fresh ones first, in one request (the reply also carries
		// the current badge counts), instead of one 109 and one token request per thread channel
		const stale = staleThreads()
		if (catchUp || !cfg.tok || !cfg.exp || cfg.exp - now() < 30 || stale.length)
		{
			opening = true
			try
			{
				const fresh = await fetchTokens(stale.map(([, info]) => info.tid))
				catchUp = false
				for (const [ch, info] of stale)
				{
					if (desired.get(ch) !== info)
					{
						continue
					}
					const t = threadToken(fresh, ch, info)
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
		connected = false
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
			connected = false
			pending = new Map()
			subscribed.clear()
			subExpiresAt.clear()
			connExpiresAt = 0
			clearTimers()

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
			if (!s || !s.ch || !s.tok || !(s.tid > 0) || isRevoked(s.ch, s.exp))
			{
				continue
			}
			wanted.add(s.ch)

			let info = desired.get(s.ch)
			if (!info)
			{
				info = { tid: s.tid, tok: s.tok, exp: s.exp || 0, owners: new Map() }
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

	const wantsToList = () => Array.from(localWants, ([ch, w]) => ({ ch, tid: w.tid, tok: w.tok, exp: w.exp }))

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
		}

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
			setLocalWants(scanMarkers())
		}
	}

	// uss-acc:cleanup: the old page is about to go; drop its thread channel before the next page's
	// uss-acc:navigated subscribes again (one thread subscription per page)
	const onCleanup = () =>
	{
		resetTitleCount()
		if (cfg && !stopped)
		{
			setLocalWants(new Map())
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
		localWants = scanMarkers()

		if (mode === 'solo')
		{
			startSocket('solo')
		}
		else
		{
			requestLeadership()
		}
	}

	// ------------------------------------------------------------------ boot

	const init = () =>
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

		localWants = scanMarkers()

		// SPA events are dispatched on document and bubble to window: listen once, on window
		window.addEventListener('uss-acc:navigated', rescan)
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
				// the leader's token refresh found a thread no longer viewable: never announce this tab's
				// (older) token for it again, also if this tab leads later
				if (msg && msg.uid === cfg.uid && typeof msg.ch === 'string' && !stopped)
				{
					const exp = parseInt(msg.exp, 10) || 0
					revoked.set(msg.ch, Math.max(exp, revoked.get(msg.ch) || 0))
					forgetRevoked(msg.ch)
				}
			})
			XF.CrossTab.on(EV_POST, msg =>
			{
				if (mode === 'follower' && !frozen && msg && msg.uid === cfg.uid && msg.ch)
				{
					onThreadEvent(msg.ch, msg.data)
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
		}),
	}

	XF.ready(init)
})(window, document)
