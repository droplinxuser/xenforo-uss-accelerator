/**
 * USS Accelerator native shoutbox (DESIGN.md C3, 1.2.0): one public chat room shown by the "Shoutbox"
 * widget and at shouts/.  Markup comes from the server (templates uss_acc_shoutbox and
 * uss_acc_shoutbox_items, rendered per viewer by USS\Accelerator\Pub\Controller\ShoutController); this
 * file only moves server-rendered HTML around, plus a few text-only lines (typing, notices, day pills).
 *
 * Structure:
 *   - Room (XF.UssAcc.ShoutRoom): a module singleton that owns the network, the realtime subscription,
 *     the timers and the sync state.  Every mounted view (a widget and / or the full page) shares it, so
 *     a page never runs two sync streams or two subscriptions.
 *   - ShoutView (XF.UssAcc.Shoutbox element handler, data-xf-init="uss-acc-shoutbox"): the DOM of one
 *     mounted shoutbox: scrolling, grouping, composer, actions.  Views own DOM only.
 *
 * Sync protocol (DESIGN.md C3; one endpoint, POST shouts/sync, also used by polling and guests):
 *   - the client mirrors the server window (the newest N visible shouts) as {id -> ver}, where ver is a
 *     content hash of the shout's visible state.  Every full reply carries the whole window index, so
 *     any sync heals deletes, edits, reactions, purges and lost signals;
 *   - realtime payloads are signals only (ids); every viewer fetches HTML with its own session;
 *   - a room revision `rev` lets an unchanged boot / poll / safety sync answer {same:true} from one
 *     cache read.  Signal-triggered syncs never send it: a sync racing the post-commit revision bump
 *     must not short-circuit past a shout it was told about;
 *   - requests carry a sequence number; an older reply is discarded whole (never a vanishing own shout);
 *   - deleted ids are tombstoned and ids at or below a purge floor never come back, also when an
 *     in-flight reply still lists them.
 *
 * Server cost rules: signal syncs wait a random 0-1.2 s (0-2.5 s when only widgets nobody is using show the
 * room; edits / reactions 0-3 s), at most one sync per MIN_GAP, only from visible tabs; hidden tabs sync once
 * when shown.  A shout / shout_up signal while no view is near the viewport (a widget scrolled away, a phone's
 * sidebar below the content) is held: the view syncs once when it comes near, so N signals cost one request
 * and most passive readers never fetch at all.  Without a socket (guests, realtime
 * off, socket down for 20 s, channel revoked) the Room polls at the configured interval (guests at
 * twice it), pausing after 10 minutes without activity.
 *
 * Text written by this file always goes through textContent; only server HTML goes through
 * XF.setupHtmlInsert.  JS phrases arrive in the root's data-uss-shout JSON (no helper_js_global
 * change), so pages without a shoutbox stay byte-identical.
 *
 * SPA (spa.js): a view is destroyed on the uss-acc:cleanup that removes it; the Room keeps its
 * subscription for UNSUB_GRACE_MS so a hop to another page with a shoutbox reuses it.
 */
((window, document) =>
{
	'use strict'

	if (!window.XF || !XF.Element)
	{
		return
	}

	if (XF.UssAcc && XF.UssAcc.ShoutRoom)
	{
		return // loaded twice (different script URL): keep the first instance
	}

	XF.UssAcc = XF.UssAcc || {}

	const JITTER_NEW_MS = 1200 // 'shout' signal -> sync after a random 0..1200 ms
	const JITTER_WIDGET_MS = 2500 // the same when only widgets nobody is using show it (spreads the burst wider)
	const JITTER_UP_MS = 3000 // 'shout_up' signal -> random 0..3000 ms
	const ONSCREEN_MARGIN = '200px 0px' // a view this close to the viewport counts as on screen
	const RECONNECT_MAX_MS = 10000 // after reconnect / resync: random 0..min(10000, 2 * poll)
	const DOWN_TO_POLL_MS = 20000 // socket down this long -> poll mode
	const SAFETY_MS = 120000 // live, visible, no sync for 2 min -> one sync (±20 %)
	const IDLE_MS = 600000 // poll mode: no keydown / pointerdown / scroll for 10 min -> paused
	const TOMB_MAX = 500
	const STALE_MAX = 60 // aged-out shouts kept (dimmed) while the reader is scrolled up; older ones above the view go
	const TYPING_SHOW_MS = 6000
	const BOTTOM_SLACK = 48 // px from the bottom that still counts as "at the bottom"
	const BACKOFF_MIN_MS = 5000
	const BACKOFF_MAX_MS = 300000
	const UNSUB_GRACE_MS = 3000
	const NOTICE_MS = 6000
	const ANNOUNCE_MAX = 3
	const OFFLINE_AFTER = 2 // consecutive failures before the "Connecting…" status
	const NARROW_PX = 320
	const ACTION_TTL_MS = 60000 // overlay action record lifetime
	const GROUP_GAP = 600 // seconds; ShoutRepository::GROUP_GAP (grouping rule, same as the server)
	const SYNC_MAX_IDS = 100 // ShoutRepository::SYNC_MAX_IDS
	const SYNC_MAX_NEED = 20 // ShoutRepository::SYNC_MAX_NEED
	const NEED_MISS_MAX = 3 // an id asked for this often without arriving is not asked for again
	const REQUEST_TIMEOUT_MS = 20000
	const HTML_INSERT_MS = 15000 // XF.setupHtmlInsert never calls back for unparsable HTML: give up then
	const GIF_SEARCH_MS = 400
	const READER_INPUT_MS = 400 // a scroll this soon after reader input is the reader's
	const ACTIONS_SCROLL_CLOSE = 8 // px of scrolling that closes an open action pill
	const SCROLL_KEYS = new Set(['PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'Home', 'End', ' '])
	const COMPLETER_GAP = 3 // px between the composer and a mention / emoji suggestion list (core's own gap)
	const COMPLETER_PAD = 8 // px a suggestion list keeps from the viewport edges
	// every focusable control inside a shout (avatar, name, links in the text, actions, reaction summary): only
	// the focused shout's are in the tab order (roving tabindex)
	const SHOUT_CONTROLS = 'a, button'
	// the controls Enter / F10 on a focused shout opens and focuses, in this order
	const SHOUT_ACTIONS = '.ussAccChat-actions a, .ussAccChat-actions button, .js-ussShoutReact a, .js-ussShoutReact button'
	// a shout's data-acts letters (uss_acc_shoutbox_items::shout) and the control of the room's actions template
	// (uss_acc_shoutbox_items::actions) each one stands for, in the pill's order
	const ACTS = [
		['m', '[data-shout-action="mention"]'],
		['r', '.js-ussShoutReact'],
		['e', '[data-shout-action="edit"]'],
		['d', '[data-shout-action="delete"]'],
		['p', '[data-shout-action="report"]'],
		['b', '[data-shout-action="ban"]'],
	]

	// ------------------------------------------------------------------ helpers

	const toInt = v => parseInt(v, 10) || 0

	// length as the server's preparer counts it (code points, utf8_strlen), not UTF-16 units: an emoji is one
	const textLength = s => Array.from(s || '').length
	// 22 url-safe characters, 128 random bits: names one send of a shout (see submit())
	const newNonce = () =>
	{
		const bytes = new Uint8Array(16)
		crypto.getRandomValues(bytes)
		return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
	}

	const now = () => Date.now()

	// random integer in [min, max]
	const rand = (min, max) => min + Math.floor(Math.random() * (Math.max(min, max) - min + 1))

	// ms ±20 %
	const spread = ms => Math.round(ms * (0.8 + Math.random() * 0.4))

	const reducedMotion = () =>
	{
		try
		{
			return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
		}
		catch (e)
		{
			return false
		}
	}

	const rtApi = () =>
	{
		const rt = XF.UssAcc && XF.UssAcc.Realtime
		return (rt && typeof rt.on === 'function' && typeof rt.subscribe === 'function') ? rt : null
	}

	/**
	 * Height of fixed or sticky bars along the bottom of the window (a style's phone navigation bar, the
	 * cookie notice) that would cover the end of the chat: the element at the bottom edge, or one of its
	 * ancestors, that is fixed / sticky, starts in the lower half and reaches the bottom.
	 */
	const bottomInset = (root, viewport) =>
	{
		if (typeof document.elementsFromPoint !== 'function')
		{
			return 0
		}
		let inset = 0
		const seen = new Set()
		for (const x of [window.innerWidth * 0.25, window.innerWidth * 0.75])
		{
			for (let el of document.elementsFromPoint(x, viewport - 2))
			{
				for (; el && el !== document.body && el !== document.documentElement; el = el.parentElement)
				{
					if (seen.has(el) || (root && root.contains(el)))
					{
						break
					}
					seen.add(el)
					const pos = window.getComputedStyle(el).position
					if (pos !== 'fixed' && pos !== 'sticky')
					{
						continue
					}
					const r = el.getBoundingClientRect()
					if (r.height && r.top > viewport / 2 && r.bottom >= viewport - 1)
					{
						inset = Math.max(inset, viewport - r.top)
					}
				}
			}
		}
		return Math.ceil(inset)
	}

	// typing may be switched off board-wide in the realtime config (XF.config.ussAccRt.live.typing)
	const typingAllowed = () =>
	{
		const c = XF.config && XF.config.ussAccRt
		const live = c && c.live && typeof c.live === 'object' ? c.live : null
		return !live || live.typing !== false
	}

	const absUrl = url =>
	{
		try
		{
			return new URL(url, window.location.href)
		}
		catch (e)
		{
			return null
		}
	}

	const samePath = (a, b) => !!a && !!b && a.origin === b.origin && a.pathname === b.pathname && a.search === b.search

	/** Phrases are exported as rendered HTML (entities) but shown through textContent: decode once. */
	const decodeHtml = s =>
	{
		const ta = document.createElement('textarea')
		ta.innerHTML = s
		return ta.value
	}

	const phrase = (key, vars) => XF.phrase(key, vars)

	/**
	 * Detached nodes stay reachable through XF.eventHandlers and tooltip triggers (core.js keeps a
	 * strong reference to every element): the SPA's shared helper drops them.  Without it (SPA off)
	 * nothing is released, as for any other XF page.
	 */
	const releaseRemoved = nodes =>
	{
		const shared = XF.UssAcc.releaseRemoved
		if (typeof shared !== 'function' || !nodes || !nodes.length)
		{
			return
		}
		try
		{
			shared(nodes)
		}
		catch (e)
		{
			// a leak is better than a broken shoutbox
		}
	}

	const removeNodes = nodes =>
	{
		const gone = []
		for (const n of nodes)
		{
			if (n && n.parentNode)
			{
				n.parentNode.removeChild(n)
				gone.push(n)
			}
		}
		releaseRemoved(gone)
	}

	/**
	 * Marks a newly arrived bubble with is-new: uss_acc_chat.less runs its arrival animation on that
	 * class.  It goes on animationend (or animationcancel), so a bubble moved later never replays it.
	 * Reduced motion: no class at all.
	 */
	const markNew = el =>
	{
		if (!el || reducedMotion())
		{
			return
		}
		const done = e =>
		{
			if (e.target !== el)
			{
				return // an animation inside the bubble (an image, a reaction) bubbled up
			}
			el.classList.remove('is-new')
			el.removeEventListener('animationend', done)
			el.removeEventListener('animationcancel', done)
		}
		el.addEventListener('animationend', done)
		el.addEventListener('animationcancel', done)
		el.classList.add('is-new')
	}

	/**
	 * Parses server HTML through XF's loader (CSS / JS / inline scripts / jsState) and resolves to its
	 * top-level elements plus the onComplete callback, which the caller runs once they are placed.
	 * Resolves to null when nothing usable came back.
	 */
	const parseHtml = html => new Promise(resolve =>
	{
		const content = typeof html === 'object' && html ? html.content : html
		if (typeof content !== 'string' || !content.trim())
		{
			// setupHtmlInsert() never calls back for empty content
			resolve({ nodes: [], done: () => {} })
			return
		}
		let settled = false
		const timer = setTimeout(() =>
		{
			if (!settled)
			{
				settled = true
				resolve(null)
			}
		}, HTML_INSERT_MS)

		XF.setupHtmlInsert(html, (element, container, onComplete) =>
		{
			if (settled)
			{
				return false
			}
			settled = true
			clearTimeout(timer)
			let nodes = []
			if (element)
			{
				// several top-level nodes come wrapped in div.js-createdContainer (XF.createElementFromString)
				nodes = XF.isCreatedContainer && XF.isCreatedContainer(element) ? Array.from(element.children) : [element]
			}
			nodes = nodes.filter(n => n.nodeType === Node.ELEMENT_NODE)
			// inline scripts and jsState run once the nodes are in place; activation is per node (below)
			resolve({ nodes, done: () => onComplete(true) })
			return false
		})
	})

	const activateAll = nodes =>
	{
		for (const n of nodes)
		{
			if (n && n.isConnected)
			{
				try
				{
					XF.activate(n)
				}
				catch (e)
				{
					console.error('USS Accelerator shoutbox:', e)
				}
			}
		}
	}

	const shoutId = li => toInt(li && li.getAttribute('data-id'))

	// ------------------------------------------------------------------ overlay actions (document level)

	/** Overlay forms launched from a shoutbox (delete, report, ban): {type, id, href, at, view}. */
	let pendingAction = null

	XF.on(document, 'click', e =>
	{
		const trigger = e.target && e.target.closest ? e.target.closest('.js-ussShoutOverlay, [data-xf-click~="overlay"]') : null
		if (!trigger)
		{
			return
		}
		const root = trigger.closest('.ussAccShout')
		if (!trigger.classList.contains('js-ussShoutOverlay') || !root)
		{
			// another overlay: an action from a cancelled shoutbox overlay must not apply to it
			pendingAction = null
			return
		}
		const li = trigger.closest('.js-ussShout')
		pendingAction = {
			type: trigger.getAttribute('data-shout-action') || '',
			id: shoutId(li),
			href: trigger.getAttribute('href') || '',
			at: now(),
			root,
		}
	}, { capture: true })

	XF.on(document, 'ajax-submit:response', e =>
	{
		if (!pendingAction || now() - pendingAction.at > ACTION_TTL_MS)
		{
			return
		}
		const form = e.target
		const overlay = form && form.closest ? form.closest('.overlay') : null
		const data = e.data
		if (!overlay || !data || data.errors || data.exception || data.errorHtml || data.status !== 'ok')
		{
			return
		}
		// delete / report / ban overlays post back to the link's own route
		if (!samePath(absUrl(form.getAttribute('action') || ''), absUrl(pendingAction.href)))
		{
			return
		}

		const action = pendingAction
		pendingAction = null
		// the visitor stays on the page they are on (a widget on a thread): no redirect
		e.preventDefault()
		XF.trigger(overlay, 'overlay:hide')
		if (data.message)
		{
			XF.flashMessage(data.message, 1500)
		}
		Room.onOverlayDone(action)
	})

	// ------------------------------------------------------------------ the Room (one per page)

	class ShoutRoom
	{
		constructor ()
		{
			this.views = new Set()
			this.timers = { sync: 0, poll: 0, safety: 0, idle: 0, unsub: 0, down: 0, typing: 0 }
			this.life = 0 // bumped by every reset: continuations of an older lifetime do nothing
			this.resetState()
		}

		resetState ()
		{
			this.cfg = null
			this.mode = 'init' // 'init' | 'live' | 'poll' | 'paused' | 'banned' | 'off'
			this.channel = ''
			this.lastId = 0
			this.vers = new Map() // id -> ver, ids held by every attached view in the last applied window
			this.rev = ''
			this.tomb = new Set()
			this.floor = 0
			this.seq = 0
			this.appliedSeq = 0
			this.inflight = null // {ctrl, seq, kind, own, life}
			this.pending = { sync: false, need: new Set() }
			this.deferred = 0 // a signal held while no view was on screen: the first request seq that covers it
			this.needMisses = new Map() // id -> times asked for without arriving
			this.syncDue = 0
			this.syncRev = false // a boot / attach / visibility / poll / safety sync asked for this timer
			this.syncSignal = false // a signal / follow-up sync asked for it too: no rev
			this.lastSyncAt = 0
			this.lastActivity = now()
			this.nextAllowedAt = 0
			this.backoff = 0
			this.fails = 0
			this.wasConnected = false
			this.minGap = 1500
			this.offs = []
			this.docOffs = []
			this.typers = new Map() // user id -> {name, until}
			this.today = ''
			this.yday = ''
		}

		// ############################## attach / release ##############################

		attach (view)
		{
			const cfg = view.cfg
			if (this.timers.unsub)
			{
				clearTimeout(this.timers.unsub)
				this.timers.unsub = 0
			}

			if (this.mode === 'banned' || this.mode === 'off')
			{
				// a freshly rendered shoutbox means the server lets this visitor in again (ban lifted,
				// feature back on): start over.  A cached SPA render is checked by the boot sync.
				this.teardown()
			}

			const first = this.mode === 'init' && !this.cfg
			const others = this.views.size > 0
			this.cfg = cfg // newest wins: fresh token, canPost, rev
			this.views.add(view)
			if (cfg.today)
			{
				this.today = cfg.today
				this.yday = cfg.yday || ''
			}

			// what the views show: rev only stays meaningful while every view shows the same render
			if (!others)
			{
				this.rev = typeof cfg.rev === 'string' ? cfg.rev : ''
			}
			else if (cfg.rev !== this.rev)
			{
				this.rev = ''
			}
			this.recomputeVers()
			this.lastId = Math.max(this.lastId, toInt(cfg.lastId), view.maxId())

			if (!this.docOffs.length)
			{
				this.listenDocument()
			}

			if (first)
			{
				this.boot().catch(e =>
				{
					console.error('USS Accelerator shoutbox:', e)
					this.enterPoll()
				})
				return
			}

			if (this.mode === 'init')
			{
				return // the first view's boot is still subscribing: its sync covers this view too
			}

			// a page view is activity
			this.lastActivity = now()
			if (this.mode === 'paused')
			{
				// the new view's resume button is hidden as rendered: it would show a list that never
				// updates, with nothing to click.  Navigating is activity: poll again (resume() syncs).
				this.resume()
			}
			else
			{
				this.ensureTimers()
				this.requestSync(rand(0, 500), { rev: true })
			}
			if (this.mode === 'poll' && !this.cfg.guest)
			{
				// a newer page may carry a token that works again (e.g. after a revocation)
				this.trySubscribe(true).catch(() => {})
			}
		}

		/**
		 * Re-arms the current mode's timer chain.  A timer that fires while no view is attached (the gap
		 * of an SPA hop, inside UNSUB_GRACE_MS) returns without re-arming itself, so without this the
		 * next page would never poll again (or never pause, or lose its safety sync).
		 */
		ensureTimers ()
		{
			if (this.mode === 'poll')
			{
				if (!this.timers.poll)
				{
					this.schedulePoll(rand(0, this.pollInterval()))
				}
				if (!this.timers.idle)
				{
					this.scheduleIdle()
				}
			}
			else if (this.mode === 'live' && !this.timers.safety)
			{
				this.startSafety()
			}
		}

		release (view)
		{
			if (!this.views.delete(view))
			{
				return
			}
			if (this.views.size)
			{
				this.recomputeVers()
				return
			}
			if (this.timers.unsub)
			{
				clearTimeout(this.timers.unsub)
			}
			// an SPA hop to another page with a shoutbox attaches again within the grace period
			this.timers.unsub = setTimeout(() =>
			{
				this.timers.unsub = 0
				if (!this.views.size)
				{
					this.teardown()
				}
			}, UNSUB_GRACE_MS)
		}

		/** Drops views whose root left the DOM without a uss-acc:cleanup (removed by other code). */
		prune ()
		{
			for (const view of Array.from(this.views))
			{
				if (!view.root.isConnected)
				{
					view.destroy()
				}
			}
			return this.views.size > 0
		}

		/** Stops everything: unsubscribe, listeners, timers, the in-flight request; back to 'init'. */
		teardown ()
		{
			const rt = rtApi()
			// also after a subscribe that never resolved true: the API still holds the wish for it
			if (rt && this.channel)
			{
				try
				{
					rt.unsubscribe(this.channel)
				}
				catch (e)
				{
					// nothing to release
				}
			}
			for (const off of this.offs.concat(this.docOffs))
			{
				try
				{
					off()
				}
				catch (e)
				{
					// already gone
				}
			}
			for (const k of Object.keys(this.timers))
			{
				if (this.timers[k])
				{
					clearTimeout(this.timers[k])
					this.timers[k] = 0
				}
			}
			if (this.inflight)
			{
				this.inflight.own = true
				this.inflight.ctrl.abort()
			}
			this.life++
			const views = this.views
			this.resetState()
			this.views = views
		}

		listenDocument ()
		{
			const on = (target, type, fn, opts) =>
			{
				target.addEventListener(type, fn, opts)
				this.docOffs.push(() => target.removeEventListener(type, fn, opts))
			}
			on(document, 'visibilitychange', () =>
			{
				if (document.visibilityState === 'visible' && this.views.size)
				{
					this.requestSync(rand(0, 500), { rev: true })
				}
			})
			on(window, 'pageshow', e =>
			{
				if (e.persisted && this.views.size)
				{
					this.requestSync(0, { rev: true })
				}
			})
			// an SPA page served from its cache shows an older render: heal it at once (no rev)
			on(document, 'uss-acc:navigated', e =>
			{
				const d = e.detail || {}
				if (d.fromCache && this.views.size)
				{
					this.requestSync(0)
				}
			})
		}

		/** Rebuilds `vers` as the intersection over every attached view (same id and same data-v). */
		recomputeVers ()
		{
			let map = null
			for (const view of this.views)
			{
				const m = new Map()
				for (const li of view.items())
				{
					if (!li.classList.contains('is-stale') && li.hasAttribute('data-v'))
					{
						m.set(shoutId(li), li.getAttribute('data-v'))
					}
				}
				if (map === null)
				{
					map = m
				}
				else
				{
					for (const [id, v] of map)
					{
						if (m.get(id) !== v)
						{
							map.delete(id)
						}
					}
				}
			}
			const vers = new Map()
			for (const [id, v] of map || [])
			{
				if (id > 0)
				{
					vers.set(id, toInt(v))
				}
			}
			this.vers = vers
		}

		// ############################## boot / modes ##############################

		async boot ()
		{
			const cfg = this.cfg
			const life = this.life
			const poll = Math.max(1, toInt(cfg.poll) || 30)
			this.minGap = Math.min(2500, Math.max(1500, poll * 250))

			if (cfg.banned)
			{
				this.setBanned()
				return
			}

			const rt = rtApi()
			if (cfg.rt && cfg.rt.channel && cfg.rt.token && rt && !cfg.guest)
			{
				this.channel = cfg.rt.channel
				this.registerEvents(rt)
				const ok = await this.trySubscribe(false)
				if (life !== this.life || this.mode !== 'init')
				{
					return
				}
				this.wasConnected = !!rt.isConnected()
				if (ok)
				{
					this.enterLive()
					// closes the render-to-subscribe gap; cheap through the rev short-circuit
					this.requestSync(rand(0, 500), { rev: true })
				}
				else
				{
					this.enterPoll()
				}
				return
			}

			this.enterPoll()
		}

		/**
		 * rt.subscribe() with the newest view's token.  later: an attach while polling; when it works the
		 * Room goes live again.  Resolves to the subscribe result.
		 */
		async trySubscribe (later)
		{
			const rt = rtApi()
			const cfg = this.cfg
			if (!rt || !cfg || !cfg.rt || !cfg.rt.channel || !cfg.rt.token)
			{
				return false
			}
			if (!this.channel)
			{
				this.channel = cfg.rt.channel
				this.registerEvents(rt)
			}
			const life = this.life
			let ok = false
			try
			{
				ok = !!(await rt.subscribe(cfg.rt.channel, cfg.rt.token, cfg.rt.typing || undefined))
			}
			catch (e)
			{
				ok = false
			}
			if (life !== this.life)
			{
				return false
			}
			if (later && ok && (this.mode === 'poll' || this.mode === 'paused'))
			{
				this.wasConnected = !!rt.isConnected()
				this.enterLive()
			}
			return ok
		}

		registerEvents (rt)
		{
			if (this.offs.length)
			{
				return
			}
			const on = (type, fn) =>
			{
				try
				{
					const off = rt.on(type, fn)
					if (typeof off === 'function')
					{
						this.offs.push(off)
					}
				}
				catch (e)
				{
					console.error('USS Accelerator shoutbox:', e)
				}
			}
			const mine = (meta, fn) => meta && meta.channel === this.channel && this.channel && fn()
			for (const type of ['shout', 'shout_up', 'shout_del', 'shout_trim', 'shout_prune', 'shout_resync', 'resync'])
			{
				on(type, (d, meta) => mine(meta, () => this.onSignal(type, d || {})))
			}
			on('typing', (d, meta) => mine(meta, () => this.onTyping(meta)))
			// the typing twin's revocation follows its main channel's: only the main one matters
			on('revoked', (d, meta) => mine(meta, () => this.onRevoked()))
			// `state` carries meta.channel === null: never filtered on the channel
			on('state', d => this.onState(d || {}))
		}

		enterLive ()
		{
			if (this.mode === 'banned' || this.mode === 'off')
			{
				return
			}
			this.mode = 'live'
			this.clearTimer('poll')
			this.clearTimer('idle')
			this.clearTimer('down')
			this.eachView(v => v.showResume(false))
			this.startSafety()
		}

		pollInterval ()
		{
			const cfg = this.cfg || {}
			const s = Math.max(5, toInt(cfg.poll) || 30)
			return s * 1000 * (cfg.guest ? 2 : 1)
		}

		reconnectDelay ()
		{
			const poll = Math.max(1, toInt(this.cfg && this.cfg.poll) || 30)
			return rand(0, Math.min(RECONNECT_MAX_MS, 2 * poll * 1000))
		}

		enterPoll ()
		{
			if (this.mode === 'banned' || this.mode === 'off')
			{
				return
			}
			this.mode = 'poll'
			this.clearTimer('safety')
			this.clearTimer('down')
			this.eachView(v => v.showResume(false))
			// the first poll lands anywhere in the interval: no lockstep after a shared outage
			this.schedulePoll(rand(0, this.pollInterval()))
			this.lastActivity = now()
			this.scheduleIdle()
		}

		schedulePoll (delay)
		{
			this.setTimer('poll', delay, () =>
			{
				if (this.mode !== 'poll')
				{
					return
				}
				if (document.visibilityState !== 'hidden')
				{
					this.requestSync(0, { rev: true })
				}
				this.schedulePoll(spread(this.pollInterval()))
			})
		}

		scheduleIdle ()
		{
			const left = Math.max(1000, IDLE_MS - (now() - this.lastActivity))
			this.setTimer('idle', left, () =>
			{
				if (this.mode !== 'poll')
				{
					return
				}
				if (now() - this.lastActivity >= IDLE_MS)
				{
					this.pause()
				}
				else
				{
					this.scheduleIdle()
				}
			})
		}

		pause ()
		{
			this.mode = 'paused'
			this.clearTimer('poll')
			this.clearTimer('idle')
			this.eachView(v => v.showResume(true))
		}

		resume ()
		{
			if (this.mode !== 'paused')
			{
				return
			}
			this.eachView(v => v.showResume(false))
			this.mode = 'poll'
			this.lastActivity = now()
			this.schedulePoll(spread(this.pollInterval()))
			this.scheduleIdle()
			this.requestSync(0)
			const rt = rtApi()
			if (rt && this.channel && this.cfg && this.cfg.rt && rt.isConnected())
			{
				this.trySubscribe(true).catch(() => {})
			}
		}

		/** Any keydown / pointerdown / scroll in a view: keeps polling awake. */
		activity ()
		{
			this.lastActivity = now()
		}

		startSafety ()
		{
			if (this.mode !== 'live')
			{
				return
			}
			this.setTimer('safety', spread(SAFETY_MS), () =>
			{
				if (this.mode !== 'live')
				{
					return
				}
				if (document.visibilityState !== 'hidden' && now() - this.lastSyncAt >= SAFETY_MS * 0.8)
				{
					this.requestSync(0, { rev: true })
				}
				this.startSafety()
			})
		}

		/** message: the server's ban text (with the end date when there is one); the plain phrase without it. */
		setBanned (message)
		{
			this.mode = 'banned'
			this.stopNetwork()
			this.eachView(v => v.showBanned(message))
		}

		setOff ()
		{
			this.mode = 'off'
			this.stopNetwork()
			this.eachView(v => v.showOff())
		}

		/** banned / off: no timers, no subscription, no further requests (the views stay). */
		stopNetwork ()
		{
			for (const k of ['sync', 'poll', 'safety', 'idle', 'down', 'typing'])
			{
				this.clearTimer(k)
			}
			this.pending.sync = false
			this.pending.need.clear()
			this.typers.clear()
			this.eachView(v => v.renderTyping([]))
			const rt = rtApi()
			if (rt && this.channel)
			{
				try
				{
					rt.unsubscribe(this.channel)
				}
				catch (e)
				{
					// nothing to release
				}
			}
			for (const off of this.offs)
			{
				try
				{
					off()
				}
				catch (e)
				{
					// already gone
				}
			}
			this.offs = []
		}

		// ############################## timers ##############################

		setTimer (name, ms, fn)
		{
			this.clearTimer(name)
			const life = this.life
			this.timers[name] = setTimeout(() =>
			{
				this.timers[name] = 0
				if (life !== this.life || !this.prune())
				{
					return
				}
				fn()
			}, Math.max(0, ms))
		}

		clearTimer (name)
		{
			if (this.timers[name])
			{
				clearTimeout(this.timers[name])
				this.timers[name] = 0
			}
		}

		eachView (fn)
		{
			for (const view of Array.from(this.views))
			{
				try
				{
					fn(view)
				}
				catch (e)
				{
					console.error('USS Accelerator shoutbox:', e)
				}
			}
		}

		/** Some view is on or near the screen (the page always is; a widget scrolled away is not). */
		onScreen ()
		{
			return Array.from(this.views).some(v => !v.destroyed && v.onScreen)
		}

		/** Someone is using the room: the full page, or a view with the focus (composer, a shout). */
		inUse ()
		{
			const active = document.activeElement
			return Array.from(this.views).some(v => !v.destroyed && (v.mode === 'page' || (active && v.root.contains(active))))
		}

		/** A view came near the screen: fetch what was held while none was. */
		viewShown ()
		{
			if (this.deferred && this.mode !== 'banned' && this.mode !== 'off')
			{
				this.requestSync(rand(0, 500))
			}
		}

		// ############################## realtime events ##############################

		onSignal (type, d)
		{
			if (this.mode === 'banned' || this.mode === 'off' || !this.views.size)
			{
				return
			}
			const id = toInt(d.id)
			switch (type)
			{
				case 'shout':
					// never ignored on id <= lastId: commits can arrive out of order
					if (!id || this.vers.has(id) || this.tomb.has(id) || id <= this.floor)
					{
						return
					}
					// this tab's own post is in flight: its reply carries the whole window anyway
					if (toInt(d.u) && toInt(d.u) === toInt(this.cfg && this.cfg.uid) && this.inflight && this.inflight.kind === 'post')
					{
						return
					}
					this.typers.delete(toInt(d.u))
					this.renderTyping()
					this.requestSync(rand(0, this.inUse() ? JITTER_NEW_MS : JITTER_WIDGET_MS), { deferrable: true })
					break

				case 'shout_up':
					if (id && this.vers.has(id) && this.vers.get(id) !== toInt(d.v))
					{
						this.requestSync(rand(0, JITTER_UP_MS), { deferrable: true })
					}
					break

				case 'shout_del':
					if (id)
					{
						this.removeShouts(li => shoutId(li) === id, [id])
					}
					break

				case 'shout_trim':
				{
					const upTo = toInt(d.upTo)
					if (upTo > this.floor)
					{
						this.floor = upTo
						this.removeShouts(li => shoutId(li) <= upTo, [])
						for (const vid of Array.from(this.vers.keys()))
						{
							if (vid <= upTo)
							{
								this.vers.delete(vid)
							}
						}
					}
					break
				}

				case 'shout_resync':
				case 'resync':
					this.requestSync(this.reconnectDelay())
					break

				case 'shout_prune':
				{
					// a moderator cleared the room: drop everything now, and remember the old ids as a
					// floor so an in-flight sync cannot put them back before the empty window arrives
					const upTo = toInt(d.upTo)
					if (upTo > this.floor)
					{
						this.floor = upTo
					}
					this.removeShouts(() => true, [])
					this.vers.clear()
					this.lastId = Math.max(this.lastId, upTo)
					this.requestSync(0)
					break
				}
			}
		}

		onRevoked ()
		{
			if (this.mode === 'banned' || this.mode === 'off')
			{
				return
			}
			// the sync tells whether this is a ban (403) or a lost permission; either way the channel
			// cannot be live any more on this token
			this.requestSync(0)
			if (this.mode === 'live' || this.mode === 'init')
			{
				this.enterPoll()
			}
		}

		onState (d)
		{
			if (this.mode === 'banned' || this.mode === 'off' || this.mode === 'init')
			{
				this.wasConnected = !!d.connected
				return
			}
			const connected = !!d.connected
			if (!connected)
			{
				if (this.mode === 'live' && !this.timers.down)
				{
					this.setTimer('down', DOWN_TO_POLL_MS, () =>
					{
						const rt = rtApi()
						if (this.mode === 'live' && !(rt && rt.isConnected()))
						{
							this.enterPoll()
						}
					})
				}
			}
			else if (!this.wasConnected || this.mode === 'poll')
			{
				this.clearTimer('down')
				const rt = rtApi()
				if ((this.mode === 'poll' || this.mode === 'paused') && this.cfg && this.cfg.rt && rt && this.channel)
				{
					const life = this.life
					Promise.resolve(rt.whenSubscribed(this.channel)).then(ok =>
					{
						if (ok && life === this.life && (this.mode === 'poll' || this.mode === 'paused'))
						{
							this.enterLive()
						}
					}, () => {})
				}
				// one spread catch-up per tab after a reconnect
				this.requestSync(this.reconnectDelay())
			}
			this.wasConnected = connected
		}

		onTyping (meta)
		{
			if (this.mode === 'banned' || this.mode === 'off')
			{
				return
			}
			const info = meta.info || {}
			const u = toInt(info.u)
			const cfg = this.cfg || {}
			const ign = Array.isArray(cfg.ign) ? cfg.ign.map(toInt) : []
			if (!u || u === toInt(cfg.uid) || ign.includes(u))
			{
				return
			}
			this.typers.set(u, { name: typeof info.n === 'string' ? info.n : '', until: now() + TYPING_SHOW_MS })
			this.renderTyping()
		}

		/** Writes the typing line in every view and arms one timer for the soonest expiry. */
		renderTyping ()
		{
			const t = now()
			let soonest = 0
			const names = []
			for (const [u, entry] of Array.from(this.typers))
			{
				if (entry.until <= t)
				{
					this.typers.delete(u)
					continue
				}
				names.push(entry.name)
				soonest = soonest ? Math.min(soonest, entry.until) : entry.until
			}
			this.eachView(v => v.renderTyping(names))
			if (soonest)
			{
				this.setTimer('typing', soonest - t + 20, () => this.renderTyping())
			}
			else
			{
				this.clearTimer('typing')
			}
		}

		/** A member of this Room typed in a composer. */
		typing ()
		{
			const rt = rtApi()
			const cfg = this.cfg
			if (this.mode !== 'live' || !rt || !cfg || !cfg.rt || !cfg.rt.typing || !this.channel || !typingAllowed())
			{
				return
			}
			try
			{
				rt.publishTyping(this.channel)
			}
			catch (e)
			{
				// typing is cosmetic
			}
		}

		// ############################## removal ##############################

		tombstone (id)
		{
			this.tomb.delete(id)
			this.tomb.add(id)
			while (this.tomb.size > TOMB_MAX)
			{
				this.tomb.delete(this.tomb.values().next().value)
			}
		}

		/** Removes matching shouts from every view (anchor kept); ids are tombstoned. */
		removeShouts (match, tombIds)
		{
			for (const id of tombIds)
			{
				this.tombstone(id)
				this.vers.delete(id)
			}
			this.eachView(v => v.removeMatching(match))
		}

		onOverlayDone (action)
		{
			if (!action || this.mode === 'banned' || this.mode === 'off')
			{
				return
			}
			if (action.type === 'delete' && action.id)
			{
				const origin = Array.from(this.views).find(v => v.root === action.root) || null
				const next = origin ? origin.neighbourOf(action.id) : null
				this.removeShouts(li => shoutId(li) === action.id, [action.id])
				if (origin)
				{
					origin.focusAfterDelete(next)
				}
			}
			else if (action.type === 'ban')
			{
				this.requestSync(0)
			}
		}

		// ############################## requests ##############################

		writing ()
		{
			return !!(this.inflight && this.inflight.kind !== 'sync')
		}

		/**
		 * Schedules one sync.  opts.rev: a boot / attach / visibility / poll / safety sync, which may send
		 * the room revision.  Any other request merged into the same timer cancels that (a signal sync
		 * must never be short-circuited past the shout it announced).  opts.deferrable: a new / changed
		 * shout signal, held while no view is on screen (viewShown fetches it; any full window reply sent
		 * after the signal covers it too).
		 */
		requestSync (delay, opts)
		{
			if (this.mode === 'banned' || this.mode === 'off' || !this.views.size)
			{
				return
			}
			if (opts && opts.deferrable && !this.onScreen())
			{
				// requests already sent may predate the signal: only a later one covers it
				this.deferred = this.seq + 1
				return
			}
			if (document.visibilityState === 'hidden' || this.inflight)
			{
				this.pending.sync = true
				return
			}
			if (opts && opts.rev)
			{
				this.syncRev = true
			}
			else
			{
				this.syncSignal = true
			}
			const t = now()
			const at = Math.max(t + Math.max(0, delay || 0), this.lastSyncAt + this.minGap, this.nextAllowedAt)
			if (this.timers.sync && this.syncDue <= at)
			{
				return // an earlier timer is kept
			}
			this.syncDue = at
			this.setTimer('sync', at - t, () => this.runSync())
		}

		runSync ()
		{
			if (this.mode === 'banned' || this.mode === 'off')
			{
				return
			}
			if (document.visibilityState === 'hidden' || this.inflight)
			{
				this.pending.sync = true
				this.syncRev = this.syncSignal = false
				return
			}
			const useRev = this.syncRev && !this.syncSignal && !this.pending.need.size
			this.syncRev = this.syncSignal = false
			this.send('sync', this.cfg.syncUrl, {}, useRev).then(r => this.afterReply(r), e => console.error('USS Accelerator shoutbox:', e))
		}

		/** After every request: the follow-up sync a reply left pending. */
		afterReply (result)
		{
			if (!result || result.stale)
			{
				return
			}
			if (this.pending.sync || this.pending.need.size)
			{
				this.requestSync(this.minGap)
			}
		}

		post (text, nonce)
		{
			if (!this.cfg || this.writing() || this.mode === 'banned' || this.mode === 'off')
			{
				return Promise.resolve({ ok: false })
			}
			return this.send('post', this.cfg.postUrl, { message: text, nonce }, false).then(r =>
			{
				this.afterReply(r)
				return r
			})
		}

		editUrl (id)
		{
			const cfg = this.cfg || {}
			const sentinel = String(cfg.sentinel || 2147483647)
			return String(cfg.editUrl || '').split(sentinel).join(String(id))
		}

		edit (id, text)
		{
			if (!this.cfg || this.writing() || this.mode === 'banned' || this.mode === 'off')
			{
				return Promise.resolve({ ok: false })
			}
			return this.send('edit', this.editUrl(id), { message: text }, false).then(r =>
			{
				this.afterReply(r)
				return r
			})
		}

		/** Moderator `/prune`: one request, then the normal empty-window reply clears every view. */
		pruneAll ()
		{
			if (!this.cfg || !this.cfg.canPrune || this.writing() || this.mode === 'banned' || this.mode === 'off')
			{
				return Promise.resolve({ ok: false })
			}
			return this.send('prune', this.cfg.pruneUrl, {}, false).then(r =>
			{
				this.afterReply(r)
				return r
			})
		}

		/**
		 * One request (kind 'sync' | 'post' | 'edit').  Resolves to {ok, data?, error?, stale?}.  A post
		 * or edit aborts an in-flight sync (its reply would be older) and asks for a sync afterwards.
		 */
		async send (kind, url, extra, useRev)
		{
			const seq = ++this.seq
			if (kind === 'sync')
			{
				this.pending.sync = false
			}
			else if (this.inflight && this.inflight.kind === 'sync')
			{
				// its reply would be older than this write's: dropped, and asked for again afterwards
				this.inflight.own = true
				this.inflight.ctrl.abort()
				this.inflight = null
				this.pending.sync = true
			}
			const rec = { ctrl: new AbortController(), seq, kind, own: false, life: this.life }
			this.inflight = rec
			if (kind !== 'sync')
			{
				this.eachView(v => v.updateComposer())
			}

			const ids = Array.from(this.vers.keys()).sort((a, b) => a - b).slice(-SYNC_MAX_IDS)
			const data = Object.assign({ ids, vers: ids.map(id => this.vers.get(id)) }, extra || {})
			if (kind === 'sync')
			{
				const need = Array.from(this.pending.need).slice(0, SYNC_MAX_NEED)
				data.need = need
				for (const id of need)
				{
					this.pending.need.delete(id)
				}
				if (useRev)
				{
					data.rev = this.rev
				}
			}

			let res = null
			try
			{
				res = await XF.ajax('post', url, data, null, {
					skipDefault: true,
					skipError: true,
					global: false,
					signal: rec.ctrl.signal,
					timeout: REQUEST_TIMEOUT_MS,
				})
			}
			catch (e)
			{
				res = { error: e }
			}

			if (rec.life !== this.life)
			{
				return { ok: false, stale: true }
			}
			if (rec.own)
			{
				// aborted by our own sequencing: silent (the follow-up sync is already pending)
				return { ok: false, stale: true }
			}

			let result
			try
			{
				result = await this.handleReply(res, rec)
			}
			catch (e)
			{
				console.error('USS Accelerator shoutbox:', e)
				result = { ok: false }
			}
			finally
			{
				if (this.inflight === rec)
				{
					this.inflight = null
				}
				if (kind !== 'sync')
				{
					this.eachView(v => v.updateComposer())
				}
			}
			return result
		}

		async handleReply (res, rec)
		{
			const response = res ? res.response : null
			const status = response ? response.status : 0
			const data = res && res.data && typeof res.data === 'object' ? res.data : null

			if (!response)
			{
				return this.failed(rec)
			}

			if (status === 429)
			{
				let after = toInt(data && data.retry_after)
				if (!after)
				{
					after = toInt(response.headers && response.headers.get('Retry-After'))
				}
				this.nextAllowedAt = now() + Math.max(1, after || 5) * 1000
				if (rec.kind === 'sync')
				{
					this.pending.sync = true
				}
				return { ok: false, error: phrase('uss_acc_shout_slow_down') }
			}

			if (status === 403 && data && data.banned)
			{
				// the reply's text carries the end date, as the reloaded page shows it
				this.setBanned(this.firstError(data))
				return { ok: false, final: true }
			}

			if (status === 403 || status === 404)
			{
				if (rec.kind !== 'sync')
				{
					// a write refused for this one shout (edit window over, permission changed, or a 404
					// because the shout was deleted before its shout_del arrived): the next sync tells
					// whether the shoutbox itself is still available (a disabled feature 404s there too)
					this.pending.sync = true
					return { ok: false, error: this.firstError(data) || phrase('uss_acc_shout_unavailable') }
				}
				this.setOff()
				return { ok: false, final: true }
			}

			if (status >= 500 || !data)
			{
				return this.failed(rec)
			}

			if (data.status === 'error' || data.errors)
			{
				if (rec.kind === 'sync')
				{
					return this.failed(rec)
				}
				// validation (length, flood, spam, empty): the composer keeps the text
				this.recovered()
				return { ok: false, error: this.firstError(data) || phrase('uss_acc_shout_unavailable') }
			}

			if (data.status !== 'ok' || !data.ussShout || typeof data.ussShout !== 'object')
			{
				return this.failed(rec)
			}

			const applied = await this.apply(data, rec.seq, rec.kind)
			return { ok: true, applied, data }
		}

		firstError (data)
		{
			const errors = data && data.errors
			if (Array.isArray(errors) && errors.length)
			{
				return decodeHtml(String(errors[0]).replace(/<[^>]*>/g, ''))
			}
			if (errors && typeof errors === 'object')
			{
				const first = Object.values(errors)[0]
				return first ? decodeHtml(String(first).replace(/<[^>]*>/g, '')) : ''
			}
			return ''
		}

		/**
		 * Network failure, timeout, 5xx or an unusable reply: back off, retry later.  "Connecting…" only for
		 * real connection trouble (OFFLINE_AFTER failures in a row, or offline): a single failed post or edit
		 * says so in its own notice (the view's submit), with the text kept in the composer.
		 */
		failed (rec)
		{
			this.backoff = this.backoff ? Math.min(this.backoff * 2, BACKOFF_MAX_MS) : BACKOFF_MIN_MS
			this.nextAllowedAt = now() + spread(this.backoff)
			this.fails++
			if (this.fails >= OFFLINE_AFTER || navigator.onLine === false)
			{
				this.eachView(v => v.showStatus(true))
			}
			this.pending.sync = true
			return { ok: false, failed: true }
		}

		recovered ()
		{
			this.fails = 0
			this.backoff = 0
			this.eachView(v => v.showStatus(false))
		}

		// ############################## apply a window reply ##############################

		async apply (data, seq, kind)
		{
			const u = data.ussShout
			if (seq <= this.appliedSeq)
			{
				if (kind === 'sync')
				{
					this.pending.sync = true
				}
				return false
			}
			this.appliedSeq = seq
			this.recovered()
			this.rev = typeof u.rev === 'string' ? u.rev : ''
			if (typeof u.today === 'string' && u.today)
			{
				this.today = u.today
				this.yday = typeof u.yday === 'string' ? u.yday : this.yday
			}

			if (!u.same)
			{
				const ok = await this.applyWindow(data, u, seq)
				if (!ok)
				{
					// the HTML could not be parsed: nothing changed, ask again later
					this.pending.sync = true
					this.rev = ''
				}
				else if (this.deferred && seq >= this.deferred)
				{
					// a full window sent after the held signal: it holds that shout
					this.deferred = 0
				}
			}

			this.lastSyncAt = now()
			this.backoff = 0
			if (this.mode === 'live')
			{
				this.startSafety()
			}
			return true
		}

		async applyWindow (data, u, seq)
		{
			const life = this.life
			const win = []
			for (const entry of Array.isArray(u.win) ? u.win : [])
			{
				const id = toInt(Array.isArray(entry) ? entry[0] : 0)
				if (id > 0 && !this.tomb.has(id) && id > this.floor)
				{
					win.push([id, toInt(entry[1])])
				}
			}
			const winIds = new Set(win.map(e => e[0]))
			const minWin = win.length ? Math.min(...winIds) : Infinity

			const parsed = await parseHtml(data.html)
			if (life !== this.life || this.mode === 'banned' || this.mode === 'off')
			{
				return true
			}
			if (seq !== this.appliedSeq)
			{
				// a newer reply (the visitor's own post) was applied while this one's HTML loaded: this
				// older window must not remove what that one added
				this.pending.sync = true
				return true
			}
			if (!parsed)
			{
				return false
			}

			const views = Array.from(this.views).filter(v => !v.destroyed)
			if (!views.length)
			{
				// released during an SPA hop: the next view syncs afresh; nothing here may advance lastId
				this.pending.sync = true
				return true
			}
			const items = parsed.nodes.filter(n => n.matches && n.matches('li.js-ussShout'))
			const uid = toInt(this.cfg && this.cfg.uid)
			const lastId = this.lastId
			const fresh = [] // {id, li} of shouts new to this Room, not the visitor's own

			// copies for every view but the last, made before anything is placed or activated
			const perView = items.map(li => views.map((v, i) => i === views.length - 1 ? li : li.cloneNode(true)))
			const placed = []

			views.forEach((view, vi) =>
			{
				view.mutate(() =>
				{
					view.removeOutside(winIds, minWin, this.tomb, this.floor)
					items.forEach((li, ii) =>
					{
						const id = shoutId(li)
						if (!winIds.has(id) || this.tomb.has(id) || id <= this.floor)
						{
							return
						}
						const node = perView[ii][vi]
						const isNew = id > lastId
						placed.push(...view.upsert(node, id, isNew))
					})
					view.regroup()
				})
			})
			parsed.done()
			activateAll(placed)

			for (const li of items)
			{
				const id = shoutId(li)
				if (id > lastId && winIds.has(id) && !this.tomb.has(id))
				{
					const author = toInt(li.getAttribute('data-user-id'))
					this.typers.delete(author)
					if (!uid || author !== uid)
					{
						fresh.push({ id, li })
					}
				}
			}

			// bookkeeping: ids every view holds at the server's ver; anything else is asked for again
			const vers = new Map()
			for (const [id, v] of win)
			{
				let match = 0
				for (const view of views)
				{
					const li = view.byId(id)
					if (li && toInt(li.getAttribute('data-v')) === v)
					{
						match++
					}
				}
				if (views.length && match === views.length)
				{
					vers.set(id, v)
					this.needMisses.delete(id)
				}
				else
				{
					const misses = (this.needMisses.get(id) || 0) + 1
					this.needMisses.set(id, misses)
					// held by no view, or by some only, or at another version: kept out of vers (so it is
					// rendered again) and asked for, a few times at most
					if (misses <= NEED_MISS_MAX)
					{
						this.pending.need.add(id)
					}
				}
			}
			for (const id of Array.from(this.needMisses.keys()))
			{
				if (!winIds.has(id))
				{
					this.needMisses.delete(id)
				}
			}
			this.vers = vers
			if (winIds.size)
			{
				this.lastId = Math.max(this.lastId, ...winIds)
			}

			if (fresh.length)
			{
				fresh.sort((a, b) => a.id - b.id)
				this.eachView(v => v.countNew(fresh.length))
				this.announce(fresh)
			}
			this.renderTyping()

			if (typeof u.canPost === 'boolean' && this.cfg)
			{
				this.cfg.canPost = u.canPost
				this.eachView(v => v.setCanPost(u.canPost))
			}

			// an edit whose shout left the window
			this.eachView(v => v.checkEditing())
			// a deep link whose target arrived with this window
			this.eachView(v =>
			{
				if (!v.deepLinkDone)
				{
					v.deepLink()
				}
			})
			return true
		}

		/** Screen reader announcement of new shouts (never edits, reactions or removals). */
		announce (fresh)
		{
			const view = Array.from(this.views).find(v => v.root.contains(document.activeElement))
				|| Array.from(this.views).find(v => !v.destroyed)
			if (!view)
			{
				return
			}
			const parts = []
			for (const item of fresh.slice(0, ANNOUNCE_MAX))
			{
				const body = item.li.querySelector('.ussAccChat-body')
				let text = ''
				if (body)
				{
					const copy = body.cloneNode(true)
					copy.querySelectorAll('.ussAccChat-meta').forEach(m => m.remove())
					text = (copy.textContent || '').replace(/\s+/g, ' ').trim()
				}
				if (text.length > 140)
				{
					text = text.slice(0, 139) + '…'
				}
				parts.push(phrase('uss_acc_shout_new_from_x', {
					'{name}': item.li.getAttribute('data-username') || '',
					'{message}': text,
				}))
			}
			if (fresh.length > ANNOUNCE_MAX)
			{
				parts.push(phrase('uss_acc_shout_x_new', { '{count}': fresh.length - ANNOUNCE_MAX }))
			}
			view.announce(parts.join(' '))
		}
	}

	const Room = new ShoutRoom()

	// ------------------------------------------------------------------ a mounted shoutbox (one per root)

	const mounted = new WeakMap() // root -> ShoutView

	class ShoutView
	{
		constructor (root)
		{
			this.root = root
			this.cfg = null
			this.offs = []
			this.observers = []
			this.aborts = new Set()
			this.destroyed = false
			this.pinned = true
			this.progTop = -1 // scrollTop we set ourselves: its scroll event is not the reader's
			this.anchors = [] // [{el, offset}] first visible items, kept while not pinned
			this.lastSH = 0
			this.lastCH = 0
			this.userInputAt = 0
			this.jumpCount = 0
			this.editing = 0
			this.draft = ''
			this.editAbort = null
			this.noticeTimer = 0
			this.deepLinkDone = false
			this.deepLinkTries = 0
			this.pruneOpening = false
			this.failNotice = false // the notice shows a failed send / save: it stays until the next try
			this.fitFrame = 0
			this.fitTop = NaN // the root's document top at the last fit
			this.onScreen = true // until the IntersectionObserver says otherwise
			this.actionsTop = 0
			this.menusReady = { smilies: false, gifs: false }
			this.gifTimer = 0
			this.gifObservers = []
			this.gifMoreIo = null
		}

		$ (sel)
		{
			return this.root.querySelector(sel)
		}

		init ()
		{
			const root = this.root
			let cfg = null
			try
			{
				cfg = JSON.parse(root.getAttribute('data-uss-shout') || '')
			}
			catch (e)
			{
				cfg = null
			}
			if (!cfg || typeof cfg !== 'object')
			{
				return false
			}
			this.cfg = cfg
			this.mode = cfg.mode === 'page' ? 'page' : 'widget'

			if (cfg.phrases && typeof cfg.phrases === 'object')
			{
				for (const [k, v] of Object.entries(cfg.phrases))
				{
					if (typeof v === 'string' && !Object.prototype.hasOwnProperty.call(XF.phrases, k))
					{
						XF.phrases[k] = decodeHtml(v)
					}
				}
			}

			this.scroll = this.$('.js-ussShoutScroll')
			this.list = this.$('.js-ussShoutList')
			if (!this.scroll || !this.list)
			{
				return false
			}
			this.emptyEl = this.$('.js-ussShoutEmpty')
			this.typingEl = this.$('.js-ussShoutTyping')
			this.jumpEl = this.$('.js-ussShoutJump')
			this.jumpCountEl = this.$('.js-ussShoutJumpCount')
			this.announceEl = this.$('.js-ussShoutAnnounce')
			this.statusEl = this.$('.js-ussShoutStatus')
			this.noticeEl = this.$('.js-ussShoutNotice')
			this.resumeEl = this.$('.js-ussShoutResume')
			this.form = this.$('.js-ussShoutForm')
			this.input = this.$('.js-ussShoutInput')
			this.sendBtn = this.$('.js-ussShoutSend')
			this.countEl = this.$('.js-ussShoutCount')
			this.editBar = this.$('.js-ussShoutEditBar')
			this.editCancel = this.$('.js-ussShoutEditCancel')
			this.smiliesBtn = this.$('.js-ussShoutSmilies')
			this.smilieContent = this.$('.js-ussShoutSmilieContent')
			this.gifsBtn = cfg.gif ? this.$('.js-ussShoutGifs') : null
			this.gifContent = cfg.gif ? this.$('.js-ussShoutGifContent') : null
			this.dayTpl = this.$('template.js-ussShoutDayTpl')
			this.pendingTpl = this.$('template.js-ussShoutPendingTpl')
			this.actionsTpl = this.$('template.js-ussShoutActionsTpl')

			if (this.mode === 'page')
			{
				this.fitHeight()
			}
			this.regroup()

			// the newest shouts in view (the template's inline script already did this while the page was
			// parsing; an SPA or AJAX insert does not run it)
			this.setScrollTop(this.scroll.scrollHeight)
			this.pinned = true
			this.deepLink()
			this.rememberLayout()
			// positioned: the list may show (it stays hidden until here when the inline script did not run or
			// left a #shout-<id> link to deepLink)
			this.scroll.classList.remove('is-unpositioned')

			this.setupListeners()
			this.setupObservers()
			if (this.form && this.input)
			{
				this.setupComposer()
			}

			mounted.set(root, this)
			Room.attach(this)
			return true
		}

		destroy ()
		{
			if (this.destroyed)
			{
				return
			}
			this.destroyed = true
			for (const off of this.offs)
			{
				try
				{
					off()
				}
				catch (e)
				{
					// already gone
				}
			}
			this.offs = []
			for (const o of this.observers.concat(this.gifObservers))
			{
				o.disconnect()
			}
			this.observers = []
			this.gifObservers = []
			this.gifMoreIo = null
			for (const ctrl of this.aborts)
			{
				ctrl.abort()
			}
			this.aborts.clear()
			clearTimeout(this.noticeTimer)
			clearTimeout(this.gifTimer)
			if (this.fitFrame)
			{
				cancelAnimationFrame(this.fitFrame)
				this.fitFrame = 0
			}
			if (mounted.get(this.root) === this)
			{
				mounted.delete(this.root)
			}
			Room.release(this)
		}

		listen (target, type, fn, opts)
		{
			if (!target)
			{
				return
			}
			target.addEventListener(type, fn, opts)
			this.offs.push(() => target.removeEventListener(type, fn, opts))
		}

		/** An XHR this view started (edit text, menus): aborted when the view goes. */
		ajax (method, url, data)
		{
			const ctrl = new AbortController()
			this.aborts.add(ctrl)
			return XF.ajax(method, url, data || {}, null, {
				skipDefault: true,
				skipError: true,
				global: false,
				signal: ctrl.signal,
				timeout: REQUEST_TIMEOUT_MS,
			}).then(res =>
			{
				this.aborts.delete(ctrl)
				if (this.destroyed || ctrl.signal.aborted)
				{
					return null
				}
				return res
			}, () =>
			{
				this.aborts.delete(ctrl)
				return null
			})
		}

		// ############################## listeners ##############################

		setupListeners ()
		{
			const root = this.root
			const s = this.scroll

			this.listen(document, 'uss-acc:cleanup', e =>
			{
				const nodes = (e.detail && e.detail.nodes) || []
				if (nodes.some(n => n && (n === root || (n.contains && n.contains(root)))))
				{
					this.destroy()
				}
			})

			this.listen(s, 'scroll', () => this.onScroll(), { passive: true })
			const input = () =>
			{
				this.userInputAt = now()
				Room.activity()
			}
			// pointerdown also covers the scrollbar (thumb drag, track click)
			for (const type of ['wheel', 'touchstart', 'touchmove', 'pointerdown'])
			{
				this.listen(s, type, input, { passive: true })
			}
			this.listen(root, 'keydown', e =>
			{
				Room.activity()
				if (SCROLL_KEYS.has(e.key) && e.target === s)
				{
					input()
				}
			})
			this.listen(root, 'pointerdown', () => Room.activity(), { passive: true })
			// images and GIFs above the bottom finish loading late: keep the bottom / the anchor
			this.listen(s, 'load', () => this.repin(), true)

			this.listen(root, 'click', e => this.onClick(e))
			this.listen(root, 'contextmenu', e => this.onContextMenu(e))
			this.listen(root, 'keydown', e => this.onKeydown(e))
			this.listen(root, 'focusin', e => this.onFocusIn(e))
			// a #shout-<id> link clicked while the room is already open changes only the hash
			this.listen(window, 'hashchange', () =>
			{
				this.deepLinkDone = false
				this.deepLinkTries = 0
				this.deepLink()
			})
			// hover shows a shout's actions (CSS): build them as the pointer enters it, before that paints
			this.listen(this.list, 'pointerover', e =>
			{
				const li = e.target && e.target.closest ? e.target.closest('li.js-ussShout') : null
				if (li && li.hasAttribute('data-acts'))
				{
					this.ensureActions(li)
				}
			}, { passive: true })
			this.listen(document, 'click', e => this.onDocumentClick(e))

			if (this.mode === 'page')
			{
				this.listen(window, 'resize', () => this.scheduleFit(), { passive: true })
				if (window.visualViewport)
				{
					// the on-screen keyboard (iOS) shrinks only the visual viewport
					this.listen(window.visualViewport, 'resize', () => this.scheduleFit(), { passive: true })
				}
				this.listen(document, 'xf:layout', () => this.scheduleFit())
			}
		}

		setupObservers ()
		{
			if (!('ResizeObserver' in window))
			{
				return
			}
			// lazy images / GIFs, textarea autosize, the keyboard: the same re-pin as after an insert
			const ro = new ResizeObserver(() =>
			{
				if (!this.destroyed)
				{
					this.repin()
				}
			})
			ro.observe(this.scroll)
			ro.observe(this.list)
			this.observers.push(ro)

			const narrow = new ResizeObserver(entries =>
			{
				const entry = entries[entries.length - 1]
				const w = entry && entry.contentRect ? entry.contentRect.width : this.root.clientWidth
				this.root.classList.toggle('is-narrow', w > 0 && w < NARROW_PX)
			})
			narrow.observe(this.root)
			this.observers.push(narrow)

			if (this.mode === 'page')
			{
				this.observeLayoutAbove()
			}

			if ('IntersectionObserver' in window)
			{
				// the Room holds new-shout fetches while no view is on screen (a widget scrolled away)
				const seen = new IntersectionObserver(entries =>
				{
					const entry = entries[entries.length - 1]
					const on = !!(entry && entry.isIntersecting)
					if (on !== this.onScreen && !this.destroyed)
					{
						this.onScreen = on
						if (on)
						{
							Room.viewShown()
						}
					}
				}, { rootMargin: ONSCREEN_MARGIN })
				seen.observe(this.root)
				this.observers.push(seen)
			}
		}

		/**
		 * Page mode is fitted to the viewport from the room's top, which moves when content above it changes
		 * height after the fit: an ad slot that fills or collapses (an SPA visit measures it at full height,
		 * a full load before it fills), a notice, late fonts.  Every element above the room is inside a
		 * previous sibling of the room or of one of its ancestors, so those siblings and the ancestors (for
		 * content inserted later) are watched; a fit runs only when the room's place in the document moved,
		 * so the room's own height change (which resizes its ancestors) settles after one pass.
		 */
		observeLayoutAbove ()
		{
			const above = new ResizeObserver(() =>
			{
				if (!this.destroyed && Math.abs(this.docTop() - this.fitTop) >= 1)
				{
					this.scheduleFit()
				}
			})
			for (let el = this.root; el && el !== document.documentElement; el = el.parentElement)
			{
				if (el !== this.root)
				{
					above.observe(el)
				}
				for (let sib = el.previousElementSibling; sib; sib = sib.previousElementSibling)
				{
					if (sib !== document.head)
					{
						above.observe(sib)
					}
				}
			}
			this.observers.push(above)
		}

		docTop ()
		{
			return this.root.getBoundingClientRect().top + (window.scrollY || 0)
		}

		// ############################## page height ##############################

		/** Page mode fills the viewport below the header; measured, never hard-coded. */
		fitHeight ()
		{
			if (this.destroyed || !this.root.isConnected || this.root.classList.contains('is-banned'))
			{
				return // a banned room is as tall as its notice
			}
			this.fitTop = this.docTop()
			const vv = window.visualViewport
			// not while pinch-zoomed: the box would shrink and grow with the zoom
			const useVv = vv && Math.abs(vv.scale - 1) < 0.01
			const viewport = useVv ? vv.height : (window.innerHeight || document.documentElement.clientHeight)
			const sticky = document.querySelector('.p-navSticky')
			const stickyH = sticky && getComputedStyle(sticky).position === 'sticky' ? sticky.getBoundingClientRect().height : 0
			const top = Math.max(this.root.getBoundingClientRect().top - (useVv ? vv.offsetTop : 0), stickyH)
			const min = viewport < 600 ? 200 : 360
			const h = Math.max(min, Math.floor(viewport - top - bottomInset(this.root, viewport) - 8))
			this.root.style.setProperty('--ussAccShout-h', h + 'px')
		}

		scheduleFit ()
		{
			if (this.fitFrame)
			{
				return
			}
			this.fitFrame = requestAnimationFrame(() =>
			{
				this.fitFrame = 0
				this.fitHeight()
			})
		}

		// ############################## DOM queries ##############################

		items ()
		{
			return Array.from(this.list.querySelectorAll(':scope > li.js-ussShout'))
		}

		byId (id)
		{
			return this.list.querySelector(':scope > li.js-ussShout[data-id="' + toInt(id) + '"]')
		}

		maxId ()
		{
			let max = 0
			for (const li of this.items())
			{
				max = Math.max(max, shoutId(li))
			}
			return max
		}

		// ############################## scrolling ##############################

		isAtBottom ()
		{
			const s = this.scroll
			return s.scrollHeight - s.scrollTop - s.clientHeight <= BOTTOM_SLACK
		}

		setScrollTop (top)
		{
			const s = this.scroll
			const before = s.scrollTop
			s.scrollTop = top
			this.progTop = s.scrollTop !== before ? s.scrollTop : -1
		}

		rememberLayout ()
		{
			this.lastSH = this.scroll.scrollHeight
			this.lastCH = this.scroll.clientHeight
		}

		/** The first items whose bottom is below the scroller's top, with their offsets. */
		rememberAnchor ()
		{
			const s = this.scroll
			const top = s.getBoundingClientRect().top
			const anchors = []
			for (const li of this.list.children)
			{
				if (!li.classList.contains('ussAccChat-msg'))
				{
					continue
				}
				const r = li.getBoundingClientRect()
				if (r.bottom > top)
				{
					anchors.push({ el: li, offset: r.top - top })
					if (anchors.length >= 3)
					{
						break
					}
				}
			}
			this.anchors = anchors
		}

		/** After a layout change: back to the bottom (pinned) or the remembered item where it was. */
		repin ()
		{
			const s = this.scroll
			if (this.pinned)
			{
				if (s.scrollHeight - s.scrollTop - s.clientHeight > 0)
				{
					this.setScrollTop(s.scrollHeight)
				}
			}
			else
			{
				const a = this.anchors.find(x => x.el.isConnected)
				if (a)
				{
					const delta = a.el.getBoundingClientRect().top - s.getBoundingClientRect().top - a.offset
					if (Math.abs(delta) >= 1)
					{
						this.setScrollTop(s.scrollTop + delta)
					}
				}
				this.rememberAnchor()
			}
			this.rememberLayout()
		}

		/** Every DOM change goes through here: the reader's position survives it. */
		mutate (fn)
		{
			if (!this.pinned)
			{
				this.rememberAnchor()
			}
			try
			{
				fn()
			}
			finally
			{
				if (this.pinned)
				{
					this.clearStale()
				}
				this.repin()
				this.updateJump()
			}
		}

		scrollToBottom (smooth)
		{
			const s = this.scroll
			this.pinned = true
			this.clearStale()
			this.jumpCount = 0
			if (smooth && !reducedMotion() && typeof s.scrollTo === 'function')
			{
				s.scrollTo({ top: s.scrollHeight, behavior: 'smooth' })
			}
			else
			{
				this.setScrollTop(s.scrollHeight)
			}
			this.rememberLayout()
			this.updateJump()
		}

		onScroll ()
		{
			const s = this.scroll
			// Room.activity() only for the reader's own scrolling (below): our scrollTop changes for
			// arriving shouts and late images would otherwise keep an idle poll awake for ever
			if (s.scrollHeight !== this.lastSH || s.clientHeight !== this.lastCH)
			{
				// the box or its content changed size: not the reader scrolling, unless there was input
				if (now() - this.userInputAt > READER_INPUT_MS && (this.pinned || this.anchors.length))
				{
					this.repin()
					return
				}
				this.rememberLayout()
			}
			if (this.progTop >= 0 && Math.abs(s.scrollTop - this.progTop) < 1)
			{
				// our own scrollTop change keeps pinned / anchor as they are
				this.progTop = -1
				if (!this.pinned)
				{
					this.rememberAnchor()
				}
				return
			}
			this.progTop = -1
			Room.activity()
			const was = this.pinned
			this.pinned = this.isAtBottom()
			if (this.pinned && !was)
			{
				this.mutate(() => this.clearStale())
				this.jumpCount = 0
				this.updateJump()
			}
			if (!this.pinned)
			{
				this.rememberAnchor()
			}
			// a scroll past a few pixels closes an open action pill (touch)
			if (Math.abs(s.scrollTop - this.actionsTop) > ACTIONS_SCROLL_CLOSE)
			{
				this.closeActions()
			}
		}

		clearStale ()
		{
			const stale = Array.from(this.list.querySelectorAll(':scope > li.js-ussShout.is-stale'))
			if (stale.length)
			{
				removeNodes(stale)
				this.regroup()
			}
		}

		/** New shouts (not the visitor's own) arrived while this view is scrolled up. */
		countNew (n)
		{
			if (this.pinned || this.destroyed)
			{
				return
			}
			this.jumpCount += n
			this.updateJump()
		}

		updateJump ()
		{
			if (!this.jumpEl)
			{
				return
			}
			if (this.pinned)
			{
				this.jumpCount = 0
			}
			const show = !this.pinned && this.jumpCount > 0
			this.jumpEl.hidden = !show
			if (this.jumpCountEl)
			{
				this.jumpCountEl.hidden = !show
				this.jumpCountEl.textContent = show ? String(this.jumpCount) : ''
			}
			if (show)
			{
				this.jumpEl.setAttribute('aria-label', phrase('uss_acc_shout_jump_new')
					+ ' (' + phrase('uss_acc_shout_x_new', { '{count}': this.jumpCount }) + ')')
			}
			else
			{
				this.jumpEl.setAttribute('aria-label', phrase('uss_acc_shout_jump_new'))
			}
		}

		deepLink ()
		{
			const m = /^#shout-(\d+)$/.exec(window.location.hash || '')
			if (!m || this.mode !== 'page')
			{
				this.deepLinkDone = true
				return
			}
			const li = this.byId(toInt(m[1]))
			if (!li)
			{
				// the server window may not contain the target yet (a fresh reply, a boot sync): retry
				// after the next applied window; only then say it is not in view
				if (this.deepLinkTries++ >= 3)
				{
					this.deepLinkDone = true
					this.notice(phrase('uss_acc_shout_not_in_view'))
				}
				return
			}
			this.deepLinkDone = true
			// a later hash change replaces the highlight, never leaves two
			for (const old of this.list.querySelectorAll(':scope > li.js-ussShout.is-target'))
			{
				old.classList.remove('is-target')
			}
			li.classList.add('is-target')
			const target = li
			setTimeout(() =>
			{
				if (target.isConnected)
				{
					target.classList.remove('is-target')
				}
			}, 2500)
			const s = this.scroll
			const offset = li.getBoundingClientRect().top - s.getBoundingClientRect().top
			this.setScrollTop(s.scrollTop + offset - (s.clientHeight - li.offsetHeight) / 2)
			// the browser's own #shout-<id> fragment scroll can move the whole room above the viewport;
			// put the room back in view, then centre the target inside it
			try
			{
				this.root.scrollIntoView({ block: 'start' })
			}
			catch (e)
			{
				// no scrollIntoView (very old browser): the inner scroll still works
			}
			this.pinned = this.isAtBottom()
			if (!this.pinned)
			{
				this.rememberAnchor()
			}
		}

		// ############################## list changes ##############################

		/** Removal step of a window reply (inside mutate). */
		removeOutside (winIds, minWin, tomb, floor)
		{
			const gone = []
			for (const li of this.items())
			{
				const id = shoutId(li)
				if (winIds.has(id))
				{
					continue
				}
				if (tomb.has(id) || id <= floor || id >= minWin || this.pinned)
				{
					gone.push(li)
				}
				else
				{
					// aged out below the window: kept (dimmed) until the reader is back at the bottom
					li.classList.add('is-stale')
				}
			}
			this.trimStale(gone)
			removeNodes(gone)
		}

		/**
		 * A reader who stays scrolled up in a busy room would otherwise keep every aged-out shout: past
		 * STALE_MAX, the oldest ones wholly above the visible part of the list are dropped (the anchor
		 * restore in mutate keeps the view still).
		 */
		trimStale (gone)
		{
			const stale = this.items().filter(li => li.classList.contains('is-stale') && !gone.includes(li))
			if (stale.length <= STALE_MAX)
			{
				return
			}
			const top = this.scroll.getBoundingClientRect().top
			for (const li of stale.slice(0, stale.length - STALE_MAX))
			{
				if (li.getBoundingClientRect().bottom > top)
				{
					break
				}
				gone.push(li)
			}
		}

		/**
		 * Inserts or replaces one shout (inside mutate).  Returns the elements to activate.
		 */
		upsert (node, id, isNew)
		{
			if (this.mode === 'page')
			{
				node.id = 'shout-' + id
			}
			else
			{
				node.removeAttribute('id')
			}
			if (this.editing === id)
			{
				node.classList.add('is-editing')
			}

			const existing = this.byId(id)
			if (existing)
			{
				existing.classList.remove('is-stale')
				// same edit date, author name and edit right: only reactions differ.  Anything else (a
				// renamed member, an edit button that came or went) replaces the whole item
				const sameAttr = name => existing.getAttribute(name) === node.getAttribute(name)
				if (sameAttr('data-e') && sameAttr('data-username') && sameAttr('data-can-edit'))
				{
					// reactions only: patch in place, so an open reaction menu stays open
					const out = []
					const oldBar = existing.querySelector('.js-reactionsList')
					const newBar = node.querySelector('.js-reactionsList')
					if (oldBar && newBar)
					{
						oldBar.className = newBar.className
						const old = Array.from(oldBar.childNodes)
						oldBar.replaceChildren(...Array.from(newBar.childNodes))
						releaseRemoved(old.filter(n => n.nodeType === Node.ELEMENT_NODE))
						out.push(oldBar)
					}
					if (existing.hasAttribute('data-acts'))
					{
						// actions not built yet: take the server's letters and its trigger (a reacted shout)
						// as they are
						const oldBox = existing.querySelector('.ussAccChat-actions')
						const newBox = node.querySelector('.ussAccChat-actions')
						if (oldBox && newBox)
						{
							const old = Array.from(oldBox.children)
							oldBox.replaceChildren(...Array.from(newBox.childNodes))
							releaseRemoved(old)
							out.push(oldBox)
						}
						existing.setAttribute('data-acts', node.getAttribute('data-acts') || '')
					}
					else
					{
						// built: build the new state too, so its reaction trigger can take the old one's place
						this.buildActions(node)
					}
					const oldReact = existing.querySelector('.js-ussShoutReact')
					const newReact = node.querySelector('.js-ussShoutReact')
					if (oldReact && newReact)
					{
						const keepFocus = oldReact.contains(document.activeElement)
						const old = Array.from(oldReact.childNodes)
						oldReact.replaceChildren(...Array.from(newReact.childNodes))
						releaseRemoved(old.filter(n => n.nodeType === Node.ELEMENT_NODE))
						out.push(oldReact)
						if (keepFocus)
						{
							const ctl = oldReact.querySelector('a, button')
							if (ctl)
							{
								ctl.focus({ preventScroll: true })
							}
						}
					}
					existing.setAttribute('data-v', node.getAttribute('data-v') || '0')
					return out
				}

				// the message changed: replace, keeping focus on the equivalent control
				const active = document.activeElement
				let focusType = ''
				if (active && existing.contains(active))
				{
					const ctl = active.closest('[data-shout-action]')
					focusType = ctl && existing.contains(ctl) ? ctl.getAttribute('data-shout-action') : 'li'
				}
				for (const cls of ['is-actionsOpen', 'is-target'])
				{
					if (existing.classList.contains(cls))
					{
						node.classList.add(cls)
					}
				}
				if (!existing.hasAttribute('data-acts'))
				{
					// the old one's actions were built (shown, or focused): so are the new one's
					this.buildActions(node)
				}
				existing.replaceWith(node)
				releaseRemoved([existing])
				if (focusType)
				{
					const ctl = focusType !== 'li' ? node.querySelector('[data-shout-action="' + focusType + '"]') : null
					const target = ctl || node
					if (target === node)
					{
						node.tabIndex = 0
					}
					target.focus({ preventScroll: true })
				}
				return [node]
			}

			// a new one: in id order, before any pending own bubble
			let before = null
			for (const li of this.list.children)
			{
				if (li.classList.contains('js-ussShout') ? shoutId(li) > id : li.classList.contains('is-pending'))
				{
					before = li
					break
				}
			}
			this.list.insertBefore(node, before)
			if (isNew)
			{
				markNew(node)
			}
			return [node]
		}

		/** Removes shouts matching fn (deleted, trimmed), regrouping; leaves an edit of one of them. */
		removeMatching (fn)
		{
			const gone = this.items().filter(fn)
			if (!gone.length)
			{
				return
			}
			const editingGone = this.editing && gone.some(li => shoutId(li) === this.editing)
			this.mutate(() =>
			{
				removeNodes(gone)
				this.regroup()
			})
			if (editingGone)
			{
				this.cancelEdit()
				this.notice(phrase('uss_acc_shout_edit_gone'))
			}
		}

		neighbourOf (id)
		{
			const li = this.byId(id)
			if (!li)
			{
				return null
			}
			let n = li.nextElementSibling
			while (n && !n.classList.contains('js-ussShout'))
			{
				n = n.nextElementSibling
			}
			if (!n)
			{
				n = li.previousElementSibling
				while (n && !n.classList.contains('js-ussShout'))
				{
					n = n.previousElementSibling
				}
			}
			return n
		}

		focusAfterDelete (next)
		{
			if (next && next.isConnected)
			{
				next.tabIndex = 0
				next.focus({ preventScroll: true })
			}
			else if (this.input && !this.form.hidden)
			{
				this.input.focus({ preventScroll: true })
			}
		}

		/**
		 * Grouping, day pills and the roving tabindex (DESIGN.md C3; the same rule as
		 * ShoutRepository::decorate): same member, same day and less than GROUP_GAP seconds apart.
		 */
		regroup ()
		{
			const msgs = this.items()
			const same = (a, b) => !!a && !!b
				&& a.getAttribute('data-user-id') === b.getAttribute('data-user-id')
				&& a.getAttribute('data-day') === b.getAttribute('data-day')
				&& toInt(b.getAttribute('data-date')) - toInt(a.getAttribute('data-date')) < GROUP_GAP

			// the Room's dates come from the newest reply; before the first one, this render's
			const today = Room.today || this.cfg.today || ''
			const yday = Room.today ? Room.yday : (this.cfg.yday || '')
			const keep = new Set()
			msgs.forEach((li, i) =>
			{
				const prev = i > 0 ? msgs[i - 1] : null
				const next = i < msgs.length - 1 ? msgs[i + 1] : null
				li.classList.toggle('is-groupStart', !same(prev, li))
				li.classList.toggle('is-groupEnd', !same(li, next))

				const day = li.getAttribute('data-day') || ''
				if (!prev || prev.getAttribute('data-day') !== day)
				{
					let pill = li.previousElementSibling
					if (!pill || !pill.classList.contains('ussAccChat-day') || keep.has(pill))
					{
						pill = this.makePill()
						if (!pill)
						{
							return
						}
						li.before(pill)
					}
					keep.add(pill)
					const label = day && day === today
						? phrase('uss_acc_shout_today')
						: (day && day === yday ? phrase('uss_acc_shout_yesterday') : (li.getAttribute('data-day-label') || day))
					const text = pill.querySelector('.ussAccChat-dayText') || pill
					if (text.textContent !== label)
					{
						text.textContent = label
					}
				}
			})
			removeNodes(Array.from(this.list.querySelectorAll(':scope > .ussAccChat-day')).filter(p => !keep.has(p)))

			if (this.emptyEl)
			{
				this.emptyEl.hidden = msgs.length > 0
			}
			this.applyRoving(msgs)
		}

		makePill ()
		{
			if (this.dayTpl && this.dayTpl.content && this.dayTpl.content.firstElementChild)
			{
				return this.dayTpl.content.firstElementChild.cloneNode(true)
			}
			const li = document.createElement('li')
			li.className = 'ussAccChat-day'
			li.setAttribute('role', 'separator')
			const span = document.createElement('span')
			span.className = 'ussAccChat-dayText'
			li.appendChild(span)
			return li
		}

		/** One shout per view in the tab order (the focused one, else the last); its controls follow. */
		applyRoving (msgs)
		{
			msgs = msgs || this.items()
			const active = document.activeElement
			const focused = active ? msgs.find(li => li.contains(active)) : null
			const rover = focused || msgs[msgs.length - 1] || null
			for (const li of msgs)
			{
				const t = li === rover ? '0' : '-1'
				if (li.getAttribute('tabindex') !== t)
				{
					li.setAttribute('tabindex', t)
				}
				this.setControlsTabbable(li, !!focused && li === focused)
			}
		}

		/**
		 * Every link and button of a shout, not only its actions: the avatar and name links, links in the text
		 * and the reaction summary would otherwise put dozens of stops between the list and the composer.  A
		 * member's profile stays reachable: arrow to the shout, then Tab through its controls.
		 */
		setControlsTabbable (li, on)
		{
			for (const ctl of li.querySelectorAll(SHOUT_CONTROLS))
			{
				if (on)
				{
					ctl.removeAttribute('tabindex')
				}
				else if (ctl.getAttribute('tabindex') !== '-1')
				{
					ctl.setAttribute('tabindex', '-1')
				}
			}
		}

		// ############################## status, notices, typing ##############################

		notice (text, persistent)
		{
			if (!this.noticeEl)
			{
				return
			}
			clearTimeout(this.noticeTimer)
			this.failNotice = false
			this.mutate(() =>
			{
				this.noticeEl.textContent = text || ''
				this.noticeEl.hidden = !text
			})
			if (text && !persistent)
			{
				this.noticeTimer = setTimeout(() =>
				{
					if (!this.destroyed)
					{
						this.mutate(() =>
						{
							this.noticeEl.hidden = true
							this.noticeEl.textContent = ''
						})
					}
				}, NOTICE_MS)
			}
		}

		/**
		 * A post or edit that never reached the server (network, timeout, 5xx): the text is back in the
		 * composer, and this says so until the member tries again or changes it (an auto-hiding notice
		 * would leave unsent text with no hint on a phone).
		 */
		noticeNotSent (text)
		{
			this.notice(text, true)
			this.failNotice = true
		}

		clearFailNotice ()
		{
			if (this.failNotice)
			{
				this.notice('')
			}
		}

		showStatus (on)
		{
			if (this.statusEl && this.statusEl.hidden === on)
			{
				this.mutate(() =>
				{
					this.statusEl.textContent = phrase('uss_acc_shout_connecting')
					this.statusEl.hidden = !on
				})
			}
		}

		showResume (on)
		{
			if (this.resumeEl && this.resumeEl.hidden === on)
			{
				this.mutate(() =>
				{
					this.resumeEl.textContent = phrase('uss_acc_shout_paused_resume')
					this.resumeEl.hidden = !on
				})
			}
		}

		renderTyping (names)
		{
			if (!this.typingEl)
			{
				return
			}
			names = names || []
			let text = ''
			if (names.length === 1)
			{
				text = phrase('uss_acc_live_x_is_typing', { '{name}': names[0] })
			}
			else if (names.length === 2)
			{
				// "A and B" / "A, B and C" have their own phrases: a joined list cannot say "and" in every language
				text = phrase('uss_acc_live_x_and_y_are_typing', { '{name1}': names[0], '{name2}': names[1] })
			}
			else if (names.length === 3)
			{
				text = phrase('uss_acc_live_x_y_and_z_are_typing', { '{name1}': names[0], '{name2}': names[1], '{name3}': names[2] })
			}
			else if (names.length > 3)
			{
				text = phrase('uss_acc_live_several_typing')
			}
			if (this.typingEl.textContent !== text)
			{
				this.typingEl.textContent = text
			}
			this.typingEl.classList.toggle('is-active', !!text)
		}

		announce (text)
		{
			if (!this.announceEl || !text)
			{
				return
			}
			// a change of content is what screen readers announce: clear first, then write
			this.announceEl.textContent = ''
			requestAnimationFrame(() =>
			{
				if (!this.destroyed)
				{
					this.announceEl.textContent = text
				}
			})
		}

		/**
		 * Banned (403 banned): the list area becomes the ban notice (the server's text, with the end date, as
		 * the reloaded page shows it) and the room shrinks to it (is-banned: no fitted or widget height).
		 */
		showBanned (message)
		{
			this.cancelEdit()
			const wrap = this.$('.ussAccChat-scrollWrap')
			const msg = document.createElement('div')
			msg.className = 'blockMessage blockMessage--error ussAccShout-banned'
			msg.setAttribute('role', 'alert')
			msg.textContent = message || phrase('uss_acc_shout_you_are_banned')
			this.root.classList.add('is-banned')
			if (wrap)
			{
				const old = Array.from(wrap.querySelectorAll('*'))
				wrap.replaceWith(msg)
				releaseRemoved(old)
			}
			for (const el of [this.form, this.statusEl, this.resumeEl, this.noticeEl])
			{
				if (el)
				{
					el.hidden = true
				}
			}
			this.renderTyping([])
		}

		/** Feature off or no permission any more: a lasting notice, no composer. */
		showOff ()
		{
			this.cancelEdit()
			if (this.form)
			{
				this.form.hidden = true
			}
			if (this.statusEl)
			{
				this.statusEl.hidden = true
			}
			if (this.resumeEl)
			{
				this.resumeEl.hidden = true
			}
			this.renderTyping([])
			this.notice(phrase('uss_acc_shout_unavailable'), true)
		}

		setCanPost (can)
		{
			if (!this.form)
			{
				return
			}
			if (!can && this.editing)
			{
				this.cancelEdit()
			}
			if (this.form.hidden === can)
			{
				this.mutate(() =>
				{
					this.form.hidden = !can
				})
			}
		}

		// ############################## actions ##############################

		onClick (e)
		{
			const t = e.target
			if (!t || !t.closest)
			{
				return
			}
			if (this.jumpEl && t.closest('.js-ussShoutJump') === this.jumpEl)
			{
				this.scrollToBottom(true)
				return
			}
			if (this.resumeEl && t.closest('.js-ussShoutResume') === this.resumeEl)
			{
				Room.resume()
				return
			}
			if (this.editCancel && t.closest('.js-ussShoutEditCancel') === this.editCancel)
			{
				this.cancelEdit()
				if (this.input)
				{
					this.input.focus()
				}
				return
			}
			const action = t.closest('button[data-shout-action]')
			if (action && this.root.contains(action))
			{
				const li = action.closest('.js-ussShout')
				const type = action.getAttribute('data-shout-action')
				if (li && type === 'mention')
				{
					e.preventDefault()
					this.mention(li)
				}
				else if (li && type === 'edit')
				{
					e.preventDefault()
					this.startEdit(shoutId(li))
				}
				return
			}
			// tap on a bubble toggles its action pill (touch)
			const bubble = t.closest('.ussAccChat-bubble')
			if (bubble && this.isPlainBubbleTarget(t))
			{
				const li = bubble.closest('.js-ussShout')
				if (li && this.root.contains(li))
				{
					this.toggleActions(li)
				}
			}
		}

		isPlainBubbleTarget (t)
		{
			if (t.closest('a, img, button, input, textarea, .js-reactionsList, .ussAccChat-actions'))
			{
				return false
			}
			const sel = window.getSelection ? window.getSelection() : null
			return !(sel && !sel.isCollapsed && String(sel).length)
		}

		onContextMenu (e)
		{
			const t = e.target
			const bubble = t && t.closest ? t.closest('.ussAccChat-bubble') : null
			if (!bubble || !this.isPlainBubbleTarget(t))
			{
				return
			}
			const li = bubble.closest('.js-ussShout')
			if (li)
			{
				e.preventDefault()
				this.toggleActions(li)
			}
		}

		toggleActions (li, force)
		{
			const open = force === undefined ? !li.classList.contains('is-actionsOpen') : force
			if (open)
			{
				this.ensureActions(li)
			}
			for (const other of this.root.querySelectorAll('.js-ussShout.is-actionsOpen'))
			{
				if (other !== li)
				{
					other.classList.remove('is-actionsOpen')
				}
			}
			li.classList.toggle('is-actionsOpen', open)
			this.actionsTop = this.scroll.scrollTop
		}

		/**
		 * Builds a shout's action controls (inside mutate, or on a detached node), once: the server sends only
		 * the letters of what the visitor may do with it (data-acts, see ACTS) and, once per room, every control
		 * for the shout id cfg.sentinel (template js-ussShoutActionsTpl), instead of rendering the hidden pill
		 * for every shout.  The reaction trigger of a shout the visitor has reacted to (it shows the chosen
		 * reaction) comes rendered with the shout and is kept.  The copies are the server's markup with the
		 * shout's id in their links: XF's reaction handler reads its href when activated.  Returns the actions
		 * element when it was built (its contents still to activate), else null.
		 */
		buildActions (li)
		{
			const acts = li.getAttribute('data-acts')
			if (acts === null)
			{
				return null
			}
			li.removeAttribute('data-acts')
			const box = li.querySelector('.ussAccChat-actions')
			if (!box)
			{
				return null
			}
			const served = box.querySelector('.js-ussShoutReact')
			const tpl = this.actionsTpl && this.actionsTpl.content
			const id = String(shoutId(li))
			const sentinel = String(this.cfg.sentinel || 2147483647)
			const controls = []
			for (const [letter, sel] of ACTS)
			{
				if (letter === 'r' && served)
				{
					controls.push(served)
					continue
				}
				const source = acts.includes(letter) && tpl ? Array.from(tpl.children).find(c => c.matches(sel)) : null
				if (!source)
				{
					if (letter === 'r')
					{
						// no trigger (an own shout, no react permission): the empty slot xf:react leaves, which a
						// sync can fill (upsert)
						const slot = document.createElement('span')
						slot.className = 'js-ussShoutReact'
						controls.push(slot)
					}
					continue
				}
				const copy = source.cloneNode(true)
				for (const a of [copy, ...copy.querySelectorAll('[href]')])
				{
					const href = a.getAttribute('href')
					if (href)
					{
						a.setAttribute('href', href.split(sentinel).join(id))
					}
				}
				controls.push(copy)
			}
			box.replaceChildren(...controls)
			return box
		}

		/** buildActions() for a shout in the list: activated, and in the tab order only while it has focus. */
		ensureActions (li)
		{
			const box = this.buildActions(li)
			if (box)
			{
				activateAll([box])
				this.setControlsTabbable(li, li.contains(document.activeElement))
			}
		}

		closeActions ()
		{
			for (const li of this.root.querySelectorAll('.js-ussShout.is-actionsOpen'))
			{
				li.classList.remove('is-actionsOpen')
			}
		}

		onDocumentClick (e)
		{
			const open = this.root.querySelector('.js-ussShout.is-actionsOpen')
			if (open && !(e.target && open.contains(e.target)))
			{
				open.classList.remove('is-actionsOpen')
			}
		}

		onFocusIn (e)
		{
			const li = e.target && e.target.closest ? e.target.closest('li.js-ussShout') : null
			if (!li || !this.list.contains(li))
			{
				return
			}
			// focus shows the shout's actions (CSS :focus-within)
			this.ensureActions(li)
			for (const other of this.items())
			{
				if (other !== li)
				{
					if (other.getAttribute('tabindex') !== '-1')
					{
						other.setAttribute('tabindex', '-1')
					}
					this.setControlsTabbable(other, false)
				}
			}
			li.setAttribute('tabindex', '0')
			this.setControlsTabbable(li, true)
		}

		onKeydown (e)
		{
			const t = e.target
			if (!t || !t.closest || e.defaultPrevented)
			{
				return
			}
			if (e.key === 'Escape')
			{
				const open = t.closest('li.js-ussShout')
				if (open && open !== t && this.list.contains(open))
				{
					// from inside the actions: back to the shout
					e.preventDefault()
					open.classList.remove('is-actionsOpen')
					open.focus()
					return
				}
				if (this.root.querySelector('.js-ussShout.is-actionsOpen') && !t.closest('.js-ussShoutForm'))
				{
					this.closeActions()
				}
				return
			}
			if (!t.matches || !t.matches('li.js-ussShout') || !this.list.contains(t))
			{
				return
			}
			if (e.altKey || e.ctrlKey || e.metaKey)
			{
				return
			}
			if (e.key === 'ArrowUp' || e.key === 'ArrowDown')
			{
				const msgs = this.items()
				const i = msgs.indexOf(t)
				const next = msgs[i + (e.key === 'ArrowUp' ? -1 : 1)]
				e.preventDefault()
				if (next)
				{
					next.setAttribute('tabindex', '0')
					next.focus()
					next.scrollIntoView({ block: 'nearest' })
				}
			}
			else if (e.key === 'Enter' || e.key === 'F10')
			{
				this.ensureActions(t)
				const ctl = t.querySelector(SHOUT_ACTIONS)
				e.preventDefault()
				this.toggleActions(t, true)
				this.setControlsTabbable(t, true)
				if (ctl)
				{
					ctl.focus()
				}
			}
		}

		mention (li)
		{
			if (!this.input || this.form.hidden)
			{
				return
			}
			const name = li.getAttribute('data-username') || ''
			if (!name)
			{
				return
			}
			this.closeActions()
			XF.insertIntoTextBox(this.input, '@' + name + ' ')
			this.input.focus()
			this.updateComposer()
		}

		// ############################## composer ##############################

		setupComposer ()
		{
			const form = this.form
			const input = this.input

			// one form-level Enter, bubbling: textarea handlers (autocomplete, Ctrl+Enter) run first
			this.listen(form, 'keydown', e => this.onComposerKey(e))
			// every submit (send button, TextAreaHandler's Ctrl/Cmd+Enter) ends here, never natively
			this.listen(form, 'submit', e =>
			{
				e.preventDefault()
				this.submit()
			})
			this.listen(input, 'input', e =>
			{
				this.clearFailNotice()
				this.updateComposer()
				if (input.value.trim() && !(e && e.isComposing))
				{
					Room.typing()
				}
			})
			this.watchCompleters()

			if (this.smiliesBtn && this.smilieContent)
			{
				this.listen(this.smiliesBtn, 'menu:opened', () => this.loadSmilies())
				this.listen(this.smilieContent, 'click', e => this.onEmojiPick(e))
				this.listen(this.smilieContent, 'keydown', e =>
				{
					if (e.key === 'Enter' || e.key === ' ')
					{
						this.onEmojiPick(e)
					}
				})
			}
			if (this.gifsBtn && this.gifContent)
			{
				this.listen(this.gifsBtn, 'menu:opened', () => this.loadGifs())
				this.listen(this.gifContent, 'click', e => this.onGifPick(e))
				this.listen(this.gifContent, 'keydown', e =>
				{
					if (e.key === 'Enter' || e.key === ' ')
					{
						this.onGifPick(e)
					}
				})
				this.listen(this.gifContent, 'input', e =>
				{
					if (e.target && e.target.matches && e.target.matches('.js-gifSearch'))
					{
						this.onGifSearch(e.target)
					}
				})
			}

			if (this.cfg.canPost === false)
			{
				form.hidden = true
			}
			this.updateComposer()
		}

		onComposerKey (e)
		{
			if (e.defaultPrevented || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey || e.isComposing || e.keyCode === 229)
			{
				return
			}
			if (e.target !== this.input)
			{
				return
			}
			// an open mention / emoji suggestion list owns Enter and the arrows (each completer has its own list:
			// the first one in the document may be a hidden one)
			if (this.openCompleters().length)
			{
				return
			}
			if (e.key === 'Enter')
			{
				e.preventDefault()
				this.submit()
			}
			else if (e.key === 'Escape' && this.editing)
			{
				e.preventDefault()
				this.cancelEdit()
			}
			else if (e.key === 'ArrowUp' && this.input.value === '' && !this.editing)
			{
				const own = this.list.querySelectorAll(':scope > li.js-ussShout[data-can-edit="1"]:not(.is-stale)')
				const uid = toInt(this.cfg.uid)
				const mine = Array.from(own).filter(li => toInt(li.getAttribute('data-user-id')) === uid)
				const last = mine[mine.length - 1]
				if (last)
				{
					e.preventDefault()
					this.startEdit(shoutId(last))
				}
			}
		}

		/** The mention / emoji suggestion lists (XF.AutoCompleteResults, one per completer, on <body>) shown now. */
		openCompleters ()
		{
			return Array.from(document.querySelectorAll('.autoCompleteList')).filter(l => l.offsetParent !== null)
		}

		/**
		 * XF places a textarea's suggestion list under the caret, with no flip and no viewport clamp: under
		 * this composer, at the bottom of a viewport-filling room or above a phone's bottom bar, it opened off
		 * screen.  While the input has focus, every list XF shows or moves (its style changes) is corrected.
		 */
		watchCompleters ()
		{
			if (!('MutationObserver' in window))
			{
				return
			}
			const watch = new MutationObserver(() =>
			{
				if (this.destroyed || document.activeElement !== this.input)
				{
					return
				}
				for (const list of document.querySelectorAll('body > .autoCompleteList'))
				{
					// observing a node again only refreshes its options
					watch.observe(list, { attributes: true, attributeFilter: ['style'] })
					this.placeCompleter(list)
				}
			})
			const start = () =>
			{
				// a list is created on first use: <body> children arriving, then its style changes
				watch.observe(document.body, { childList: true })
				for (const list of document.querySelectorAll('body > .autoCompleteList'))
				{
					watch.observe(list, { attributes: true, attributeFilter: ['style'] })
				}
			}
			this.listen(this.input, 'focus', start)
			this.listen(this.input, 'blur', () => watch.disconnect())
			this.observers.push(watch)
			if (document.activeElement === this.input)
			{
				start()
			}
		}

		/**
		 * Opens a list that would pass the bottom of the visible area (or a fixed bottom bar) above the input
		 * when it fits there, and pulls one that passes an inline edge back inside.  Idempotent: the style it
		 * writes triggers the observer once more and then changes nothing.
		 */
		placeCompleter (list)
		{
			if (!this.input || list.offsetParent === null)
			{
				return
			}
			const de = document.documentElement
			const vv = window.visualViewport
			const useVv = vv && Math.abs(vv.scale - 1) < 0.01
			const top = useVv ? vv.offsetTop : 0
			let floor = de.clientHeight - bottomInset(this.root, de.clientHeight)
			if (useVv)
			{
				// the on-screen keyboard (iOS) shrinks only the visual viewport
				floor = Math.min(floor, vv.offsetTop + vv.height)
			}
			const ir = this.input.getBoundingClientRect()
			const lr = list.getBoundingClientRect()
			const st = list.style

			if (lr.bottom > floor - COMPLETER_PAD && ir.top - lr.height - COMPLETER_GAP >= top + COMPLETER_PAD)
			{
				st.top = Math.round(ir.top + (window.scrollY || 0) - lr.height - COMPLETER_GAP) + 'px'
			}

			// the body's width, not the layout viewport's: a list past the edge widens that on phones
			const width = Math.min(de.clientWidth, document.body.clientWidth || de.clientWidth)
			let dx = 0
			if (lr.right > width - COMPLETER_PAD)
			{
				dx = width - COMPLETER_PAD - lr.right
			}
			if (lr.left + dx < COMPLETER_PAD)
			{
				dx = COMPLETER_PAD - lr.left
			}
			if (Math.abs(dx) >= 1)
			{
				// XF positions with left, or with right in RTL
				if (st.left && st.left !== 'auto')
				{
					st.left = Math.round(parseFloat(st.left) + dx) + 'px'
				}
				else if (st.right && st.right !== 'auto')
				{
					st.right = Math.round(parseFloat(st.right) - dx) + 'px'
				}
			}
		}

		updateComposer ()
		{
			if (!this.input || !this.sendBtn)
			{
				return
			}
			const value = this.input.value
			const max = toInt(this.cfg.maxLength)
			const length = textLength(value)
			const over = max > 0 && length > max
			// over the limit the server would refuse it: no send until it fits
			this.sendBtn.disabled = !value.trim() || over || Room.writing()
			if (this.countEl)
			{
				const show = max > 0 && length >= 0.9 * max
				const left = max - length
				if (show)
				{
					this.countEl.textContent = left < 0
						? phrase('uss_acc_shout_chars_over', { '{count}': -left })
						: phrase('uss_acc_shout_chars_left', { '{count}': left })
				}
				if (this.countEl.hidden === show)
				{
					this.mutate(() =>
					{
						this.countEl.hidden = !show
					})
				}
				this.countEl.classList.toggle('is-over', show && left < 0)
			}
		}

		setInput (value)
		{
			this.input.value = value
			XF.trigger(this.input, 'autosize')
			this.updateComposer()
		}

		async submit ()
		{
			if (!this.input || this.form.hidden || Room.writing())
			{
				return
			}
			const text = this.input.value
			if (!text.trim())
			{
				return
			}
			const max = toInt(this.cfg.maxLength)
			if (max > 0 && textLength(text) > max)
			{
				// Enter past the limit: the red counter already says by how much; no pending bubble, no request
				this.input.focus({ preventScroll: true })
				return
			}
			this.clearFailNotice()
			if (this.editing)
			{
				this.submitEdit(text)
				return
			}
			if (text.trim().toLowerCase() === '/prune' && this.cfg && this.cfg.canPrune)
			{
				this.prune()
				return
			}

			let pending = null
			if (this.pendingTpl && this.pendingTpl.content && this.pendingTpl.content.firstElementChild)
			{
				pending = this.pendingTpl.content.firstElementChild.cloneNode(true)
				const slot = pending.querySelector('.js-ussShoutPendingText')
				if (slot)
				{
					slot.textContent = text
				}
				this.pinned = true
				this.mutate(() => this.list.appendChild(pending))
			}
			this.setInput('')
			this.input.focus({ preventScroll: true }) // the keyboard stays up on phones

			// a send that failed (timeout, network) may still have been saved: the same text is sent again
			// with the same nonce, so the server returns that shout instead of posting it twice
			const nonce = (this.unsent && this.unsent.text === text) ? this.unsent.nonce : newNonce()
			this.unsent = null
			const r = await Room.post(text, nonce)
			if (this.destroyed)
			{
				return
			}
			if (pending)
			{
				this.mutate(() => removeNodes([pending]))
			}
			if (r && r.ok)
			{
				// the visitor's own shout, sent from this view: always shown
				this.scrollToBottom(false)
				return
			}
			// the text is never lost: anything typed since goes after it
			const typed = this.input.value
			this.setInput(typed ? text + ' ' + typed : text)
			if (r && r.error)
			{
				this.notice(r.error)
			}
			else if (r && r.failed)
			{
				this.unsent = { text, nonce }
				this.noticeNotSent(phrase('uss_acc_shout_not_sent'))
			}
		}

		/** Moderator `/prune`: open XenForo's overlay form; the form's submit performs the clear. */
		prune ()
		{
			if (!this.input || this.form.hidden || Room.writing() || this.pruneOpening)
			{
				return
			}
			if (typeof XF.loadOverlay !== 'function')
			{
				this.notice(phrase('uss_acc_shout_unavailable'))
				return
			}

			this.pruneOpening = true
			const done = () =>
			{
				this.pruneOpening = false
			}
			let req = null
			try
			{
				req = XF.loadOverlay(this.cfg.pruneUrl, {
					cache: false,
					ajaxOptions: { skipDefault: true, skipError: true, global: false },
					init: overlay =>
					{
						done()
						if (this.destroyed)
						{
							overlay.hide()
							return
						}
						const root = overlay.getOverlay()
						const form = root && root.querySelector('form')
						if (!form)
						{
							return
						}
						// the form is only the XF-styled confirmation; the request goes through Room,
						// so the normal window reply and live signals update every view
						form.addEventListener('submit', e =>
						{
							e.preventDefault()
							e.stopImmediatePropagation()
							if (form.getAttribute('data-uss-prune-busy'))
							{
								return
							}
							form.setAttribute('data-uss-prune-busy', '1')
							overlay.hide()
							this.confirmPrune()
						}, true)
					},
				})
			}
			catch (e)
			{
				done()
				this.notice(phrase('uss_acc_shout_unavailable'))
				return
			}
			if (req && typeof req.catch === 'function')
			{
				req.catch(() =>
				{
					done()
					if (!this.destroyed)
					{
						this.notice(phrase('uss_acc_shout_unavailable'))
					}
				})
			}
		}

		/** The confirmed `/prune`: keep the draft unless the server clears the room. */
		async confirmPrune ()
		{
			if (!this.input || this.form.hidden || Room.writing())
			{
				this.pruneOpening = false
				return
			}

			const text = this.input.value
			this.clearFailNotice()
			const r = await Room.pruneAll()
			this.pruneOpening = false
			if (this.destroyed)
			{
				return
			}
			if (r && r.ok)
			{
				this.setInput('')
				this.notice(phrase('uss_acc_shout_pruned'))
				this.scrollToBottom(false)
				return
			}
			if (!this.input.value)
			{
				this.setInput(text)
			}
			if (r && r.error)
			{
				this.notice(r.error)
			}
			else if (r && r.failed)
			{
				this.noticeNotSent(phrase('uss_acc_shout_not_sent'))
			}
		}

		async startEdit (id)
		{
			if (!this.input || this.form.hidden || Room.writing() || !id)
			{
				return
			}
			const li = this.byId(id)
			if (!li || li.getAttribute('data-can-edit') !== '1')
			{
				return
			}
			if (this.editAbort)
			{
				this.editAbort.abort()
			}
			const ctrl = new AbortController()
			this.editAbort = ctrl
			this.aborts.add(ctrl)
			let res = null
			try
			{
				res = await XF.ajax('get', Room.editUrl(id), {}, null, {
					skipDefault: true,
					skipError: true,
					global: false,
					signal: ctrl.signal,
					timeout: REQUEST_TIMEOUT_MS,
				})
			}
			catch (e)
			{
				res = null
			}
			this.aborts.delete(ctrl)
			if (this.destroyed || ctrl.signal.aborted || this.editAbort !== ctrl)
			{
				return
			}
			this.editAbort = null
			const data = res && res.data && typeof res.data === 'object' ? res.data : null
			if (res && res.response && res.response.status === 403 && data && data.banned)
			{
				Room.setBanned(Room.firstError(data))
				return
			}
			if (!data || data.status !== 'ok' || typeof data.message !== 'string')
			{
				this.notice(Room.firstError(data) || phrase('uss_acc_shout_unavailable'))
				return
			}
			const target = this.byId(id)
			if (!target)
			{
				this.notice(phrase('uss_acc_shout_edit_gone'))
				return
			}
			if (!this.editing)
			{
				this.draft = this.input.value
			}
			else
			{
				const prev = this.byId(this.editing)
				if (prev)
				{
					prev.classList.remove('is-editing')
				}
			}
			this.editing = id
			this.closeActions()
			this.mutate(() =>
			{
				if (this.editBar)
				{
					this.editBar.hidden = false
				}
				target.classList.add('is-editing')
			})
			this.setInput(data.message)
			target.scrollIntoView({ block: 'nearest' })
			if (!this.isAtBottom())
			{
				this.pinned = false
				this.rememberAnchor()
			}
			this.input.focus()
			const end = this.input.value.length
			this.input.setSelectionRange(end, end)
		}

		/** Leaves edit mode and restores the draft that was there before. */
		cancelEdit ()
		{
			if (!this.editing)
			{
				return
			}
			const li = this.byId(this.editing)
			this.editing = 0
			if (this.editAbort)
			{
				this.editAbort.abort()
				this.editAbort = null
			}
			this.mutate(() =>
			{
				if (li)
				{
					li.classList.remove('is-editing')
				}
				if (this.editBar)
				{
					this.editBar.hidden = true
				}
			})
			if (this.input)
			{
				this.setInput(this.draft)
			}
			this.draft = ''
		}

		async submitEdit (text)
		{
			const id = this.editing
			const r = await Room.edit(id, text)
			if (this.destroyed)
			{
				return
			}
			if (r && r.ok)
			{
				if (this.editing === id)
				{
					this.cancelEdit()
				}
				return
			}
			if (r && r.error)
			{
				this.notice(r.error)
			}
			else if (r && r.failed)
			{
				this.noticeNotSent(phrase('uss_acc_shout_edit_not_saved'))
			}
		}

		/** After a window reply: an edit whose shout left the window (deleted, aged out) ends. */
		checkEditing ()
		{
			if (!this.editing)
			{
				return
			}
			const li = this.byId(this.editing)
			if (!li || li.classList.contains('is-stale') || Room.tomb.has(this.editing))
			{
				this.cancelEdit()
				this.notice(phrase('uss_acc_shout_edit_gone'))
			}
		}

		// ############################## smilie and GIF menus ##############################

		/** Inserts server HTML into a menu content container and returns its activated nodes. */
		async fillMenu (container, html)
		{
			const parsed = await parseHtml(html)
			if (!parsed || this.destroyed)
			{
				return false
			}
			const old = Array.from(container.children)
			container.replaceChildren(...parsed.nodes)
			releaseRemoved(old)
			parsed.done()
			activateAll(parsed.nodes)
			return true
		}

		/**
		 * Puts a single row into a menu that has not loaded: the tall loading placeholder (which XF measures when
		 * it places the menu) or, after a failed load, the reason in place of a "Loading" that would never end.
		 */
		menuState (container, text, isError)
		{
			const row = document.createElement('div')
			row.className = 'menu-row ' + (isError ? 'ussAccChat-menuError' : 'ussAccChat-menuLoading')
			row.textContent = text
			const old = Array.from(container.children)
			container.replaceChildren(row)
			releaseRemoved(old)
			if (isError)
			{
				this.repositionMenu(container)
			}
		}

		menuFailed (container, data)
		{
			const text = data && data.errors ? Room.firstError(data) : ''
			this.menuState(container, text || XF.phrase('oops_we_ran_into_some_problems'), true)
		}

		repositionMenu (el)
		{
			const menu = el ? el.closest('[data-menu]') : null
			if (menu)
			{
				XF.trigger(menu, 'menu:reposition')
			}
		}

		async loadSmilies ()
		{
			if (this.menusReady.smilies || !this.cfg.smiliesUrl)
			{
				return
			}
			this.menusReady.smilies = true
			if (this.smilieContent.querySelector('.ussAccChat-menuError'))
			{
				this.menuState(this.smilieContent, XF.phrase('loading'))
			}
			const res = await this.ajax('get', this.cfg.smiliesUrl)
			const data = res && res.data
			if (!data || data.status !== 'ok' || !data.html)
			{
				this.menusReady.smilies = false // try again on the next open
				this.menuFailed(this.smilieContent, data)
				return
			}
			if (!await this.fillMenu(this.smilieContent, data.html))
			{
				this.menusReady.smilies = false
				return
			}
			for (const el of this.smilieContent.querySelectorAll('.js-emoji'))
			{
				el.setAttribute('tabindex', '0')
				el.setAttribute('role', 'button')
			}
			this.lazySmilies()
			this.repositionMenu(this.smilieContent)
		}

		/** Smilie images in the menu load as they scroll into view (core editor behaviour). */
		lazySmilies ()
		{
			const lazy = this.smilieContent.querySelectorAll('span.smilie--lazyLoad')
			if (!lazy.length)
			{
				return
			}
			const load = span =>
			{
				const img = document.createElement('img')
				img.className = (span.getAttribute('class') || '').replace(/(\s|^)smilie--lazyLoad(\s|$)/, ' ').trim()
				img.alt = span.getAttribute('data-alt') || ''
				img.title = span.getAttribute('title') || ''
				img.src = span.getAttribute('data-src') || ''
				if (span.dataset.shortname)
				{
					img.dataset.shortname = span.dataset.shortname
				}
				span.replaceWith(img)
			}
			if (!('IntersectionObserver' in window))
			{
				lazy.forEach(load)
				return
			}
			const scroller = this.smilieContent.querySelector('.menu-scroller') || null
			const io = new IntersectionObserver(entries =>
			{
				for (const entry of entries)
				{
					if (entry.isIntersecting)
					{
						io.unobserve(entry.target)
						load(entry.target)
					}
				}
			}, { root: scroller, rootMargin: '0px 0px 100px 0px' })
			lazy.forEach(span => io.observe(span))
			this.observers.push(io)
		}

		onEmojiPick (e)
		{
			const el = e.target && e.target.closest ? e.target.closest('.js-emoji') : null
			if (!el || !this.smilieContent.contains(el) || !this.input)
			{
				return
			}
			e.preventDefault()
			let text = el.getAttribute('data-shortname') || ''
			if (!text)
			{
				const img = el.querySelector('img')
				text = img ? (img.getAttribute('alt') || '') : (el.textContent || '').trim()
			}
			if (!text)
			{
				return
			}
			XF.insertIntoTextBox(this.input, text + ' ')
			this.updateComposer()
			if (typeof XF.logRecentEmojiUsage === 'function' && el.getAttribute('data-shortname'))
			{
				try
				{
					XF.logRecentEmojiUsage(el.getAttribute('data-shortname'))
				}
				catch (err)
				{
					// recent emoji are a convenience
				}
			}
		}

		async loadGifs ()
		{
			if (this.menusReady.gifs || !this.cfg.gifUrl)
			{
				return
			}
			this.menusReady.gifs = true
			if (this.gifContent.querySelector('.ussAccChat-menuError'))
			{
				this.menuState(this.gifContent, XF.phrase('loading'))
			}
			const res = await this.ajax('get', this.cfg.gifUrl)
			const data = res && res.data
			if (!data || data.status !== 'ok' || !data.html)
			{
				this.menusReady.gifs = false // try again on the next open
				this.menuFailed(this.gifContent, data)
				return
			}
			if (!await this.fillMenu(this.gifContent, data.html))
			{
				this.menusReady.gifs = false
				return
			}
			this.initGifContents()
			this.repositionMenu(this.gifContent)
		}

		/**
		 * GIF thumbnails animate (src swap) while visible and the load-more cell fetches the next page
		 * when it scrolls into view: the core editor's xfInsertGif behaviour, without Froala.
		 */
		initGifContents ()
		{
			const scroller = this.gifContent.querySelector('.menu-scroller') || null
			for (const gif of this.gifContent.querySelectorAll('.js-gif'))
			{
				gif.setAttribute('tabindex', '0')
				gif.setAttribute('role', 'button')
			}
			if (!('IntersectionObserver' in window))
			{
				return
			}
			// called again after each page and search: one pair of observers at a time, over what is shown now
			for (const o of this.gifObservers)
			{
				o.disconnect()
			}
			this.gifObservers = []
			this.gifMoreIo = null
			const swap = (img, on) =>
			{
				if (!!img.dataset.loaded === on)
				{
					return
				}
				const dataSrc = img.getAttribute('data-src')
				const src = img.getAttribute('src')
				if (!dataSrc)
				{
					return
				}
				img.setAttribute('src', dataSrc)
				img.setAttribute('data-src', src || '')
				img.dataset.loaded = on ? '1' : ''
			}
			const gifIo = new IntersectionObserver(entries =>
			{
				for (const entry of entries)
				{
					swap(entry.target, entry.isIntersecting)
				}
			}, { root: scroller, rootMargin: '0px 0px 100px 0px' })
			for (const img of this.gifContent.querySelectorAll('.js-gif img'))
			{
				gifIo.observe(img)
			}
			const moreIo = new IntersectionObserver(entries =>
			{
				for (const entry of entries)
				{
					if (entry.isIntersecting)
					{
						moreIo.unobserve(entry.target)
						this.loadMoreGifs(entry.target)
					}
				}
			}, { root: scroller, rootMargin: '0px 0px 50px 0px' })
			for (const more of this.gifContent.querySelectorAll('.js-gifLoadMore'))
			{
				moreIo.observe(more)
			}
			this.gifMoreIo = moreIo
			this.gifObservers.push(gifIo, moreIo)
		}

		async loadMoreGifs (target)
		{
			const href = target.getAttribute('data-href')
			if (!href || target.dataset.loading)
			{
				return
			}
			target.dataset.loading = '1'
			const res = await this.ajax('get', href)
			const data = res && res.data
			if (!data || !data.html || !target.isConnected)
			{
				// a failed load: let the observer try again a little later (not at once, which would loop)
				delete target.dataset.loading
				const io = this.gifMoreIo
				setTimeout(() => { if (target.isConnected && io === this.gifMoreIo && !this.destroyed) io.observe(target) }, 3000)
				return
			}
			const parsed = await parseHtml(data.html)
			if (!parsed || this.destroyed || !target.isConnected)
			{
				return
			}
			let container = null
			for (const n of parsed.nodes)
			{
				container = n.matches('.js-gifContainer') ? n : n.querySelector('.js-gifContainer')
				if (container)
				{
					break
				}
			}
			if (container)
			{
				target.replaceWith(...Array.from(container.childNodes))
				parsed.done()
				this.initGifContents()
			}
			else
			{
				// nothing more to load
				removeNodes([target])
			}
		}

		onGifSearch (input)
		{
			clearTimeout(this.gifTimer)
			this.gifTimer = setTimeout(() => this.runGifSearch(input), GIF_SEARCH_MS)
		}

		async runGifSearch (input)
		{
			const fullList = this.gifContent.querySelector('.js-gifFullRow')
			const results = this.gifContent.querySelector('.js-gifSearchRow')
			const scroller = this.gifContent.querySelector('.menu-scroller')
			if (!fullList || !results)
			{
				return
			}
			const q = input.value
			if (!q || q.length < 2)
			{
				results.style.display = 'none'
				fullList.style.display = ''
				return
			}
			const res = await this.ajax('get', this.cfg.gifSearchUrl, { q })
			const data = res && res.data
			if (this.destroyed || input.value !== q || !data || !data.html)
			{
				return
			}
			const parsed = await parseHtml(data.html)
			if (!parsed || this.destroyed || input.value !== q)
			{
				return
			}
			const old = Array.from(results.children)
			results.replaceChildren(...parsed.nodes)
			releaseRemoved(old)
			parsed.done()
			fullList.style.display = 'none'
			results.style.display = ''
			if (scroller)
			{
				scroller.scrollTop = 0
			}
			this.initGifContents()
		}

		onGifPick (e)
		{
			const gif = e.target && e.target.closest ? e.target.closest('.js-gif') : null
			if (!gif || !this.gifContent.contains(gif) || !this.input)
			{
				return
			}
			const img = gif.querySelector('img')
			const url = img ? img.getAttribute('data-insert') : ''
			if (!url)
			{
				return
			}
			e.preventDefault()
			XF.insertIntoTextBox(this.input, '[IMG]' + url + '[/IMG]')
			this.updateComposer()
			const menu = this.gifContent.closest('[data-menu]')
			if (menu)
			{
				XF.trigger(menu, 'menu:close')
			}
			this.input.focus()
		}
	}

	// ------------------------------------------------------------------ element handler and export

	XF.UssAcc.ShoutRoom = Room

	XF.UssAcc.Shoutbox = XF.Element.newHandler({
		options: {},

		view: null,

		init ()
		{
			const existing = mounted.get(this.target)
			if (existing && !existing.destroyed)
			{
				return
			}
			try
			{
				const view = new ShoutView(this.target)
				if (view.init())
				{
					this.view = view
				}
			}
			catch (e)
			{
				console.error('USS Accelerator shoutbox:', e)
			}
		},

		destroy ()
		{
			if (this.view)
			{
				this.view.destroy()
				this.view = null
			}
		},
	})

	XF.Element.register('uss-acc-shoutbox', 'XF.UssAcc.Shoutbox')
})(window, document)
