/**
 * USS Accelerator Messenger (DESIGN.md C2): a two-pane, Telegram-like view over XenForo's own direct
 * messages.  Markup comes from the server (templates uss_acc_messenger, uss_acc_messenger_row,
 * uss_acc_messenger_message, rendered per viewer by USS\Accelerator\Pub\Controller\MessengerController);
 * this file only moves server-rendered HTML around.
 *
 * Look (DESIGN.md C4): bubbles, grouping, day pills, meta row, jump button and composer pill come from
 * the shared chat stylesheet uss_acc_chat.less (ussAccChat-* classes, also used by the shoutbox);
 * uss_acc_messenger.less keeps only the Messenger's own layout.  This file only toggles state classes
 * on bubbles: a newly arrived bubble gets is-new (the shared arrival animation), history pages never
 * do.  fadeIn() remains for list rows and the pending bubble, which the shared sheet does not animate.
 *
 * Live updates use the XF.UssAcc.Realtime API from realtime.js when it is present:
 *   on(type, fn) -> off fn, subscribe(channel, token) -> Promise, unsubscribe(channel),
 *   publishTyping(channel), presence(channel) -> Promise<[{u, n, a}]>, isConnected()
 * Without it (realtime off, or an older realtime.js) the Messenger works the same, minus live updates:
 * there is deliberately no polling.
 *
 * Server cost rules (DESIGN.md C2 "Thundering-herd control"):
 *   - an event never carries content; this client fetches HTML with its own session;
 *   - event-driven fetches wait a random 0-1500 ms and are coalesced per second;
 *   - the open chat fetches new messages only while the tab is visible and scrolled to the bottom;
 *     a hidden tab fetches once, when it becomes visible; scrolled up, a "new messages" button counts;
 *   - typing and presence never reach PHP.
 *
 * History: opening a chat pushes messenger/<id>/ with XF.History ({ussMsgr: 1}, no ussSpa flag, so the
 * SPA leaves those entries to this handler); back / forward between Messenger entries switch panes in
 * place.  On phones (one pane at a time) the back gesture therefore returns to the list.  Leaving by
 * an SPA link marks the current entry ussSpa, so Back to it is an SPA swap, not a document reload.
 */
((window, document) =>
{
	'use strict'

	if (!window.XF || !XF.Element || !window.fetch)
	{
		return
	}

	XF.UssAcc = XF.UssAcc || {}

	if (XF.UssAcc.Messenger)
	{
		return
	}

	const JITTER_MS = 1500
	const COALESCE_MS = 1000
	const TYPING_SHOW_MS = 6000
	const BOTTOM_SLACK = 64 // px from the bottom that still counts as "at the bottom"
	const READER_INPUT_MS = 400 // a scroll this soon after reader input (or a reader scroll) is the reader's
	const LAYOUT_SETTLE_MS = 1000 // a scroll without reader input this soon after a resize is the layout's
	const SCROLL_KEYS = new Set(['PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'Home', 'End', ' ', 'Tab'])
	const MAX_SUBSCRIPTIONS = 50 // matches RealtimeController::MAX_DMS (token refresh batch)
	const GET_TIMEOUT = 20000 // a background GET still pending after this is aborted
	const INSERT_TIMEOUT = 20000 // inserted HTML whose CSS / JS has not loaded by then is dropped
	const SEARCH_LOCAL_MS = 120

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
	const SEARCH_SERVER_MS = 400
	const ACTION_TTL_MS = 10 * 60 * 1000
	const SEND_WAIT_MS = 3000 // Enter before XF.AjaxSubmit (lazy xf/form.js) has bound: wait this long at most
	const PROGRESS_DELAY = 300 // XF's global action indicator only for a request slower than this
	const FADE_MS = 150

	const rtApi = () =>
	{
		const rt = XF.UssAcc && XF.UssAcc.Realtime
		return (rt && typeof rt.on === 'function') ? rt : null
	}

	const rtLive = () =>
	{
		const c = XF.config && XF.config.ussAccRt
		return (c && c.live && typeof c.live === 'object') ? c.live : {}
	}

	const visitorId = () => parseInt(XF.config.userId, 10) || 0

	const jitter = () => Math.floor(Math.random() * JITTER_MS)

	const toInt = v => parseInt(v, 10) || 0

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

	/**
	 * Destroys the XF editors (Froala) inside a chat pane that is about to be replaced.  Froala binds
	 * about twenty window / document listeners per instance and removes them only in destroy(), so
	 * every chat switch would otherwise leak them together with the old composer.  The draft has
	 * already been saved by unmountChat() (XF.Draft reads the form synchronously).  The SPA does the
	 * same for the whole page when it navigates away (spa.js beforeSwap).
	 */
	const destroyEditors = container =>
	{
		if (!container || !container.querySelectorAll)
		{
			return
		}
		// the SPA's shared helper when it is loaded; this copy otherwise
		const shared = XF.UssAcc.destroyEditors
		if (typeof shared === 'function')
		{
			try
			{
				shared(container)
				return
			}
			catch (e)
			{
				// fall back to the local loop
			}
		}
		container.querySelectorAll('[data-xf-init~="editor"]').forEach(el =>
		{
			try
			{
				// the stored handler only: XF.Element.getHandler() would initialise an editor that never started
				const handlers = XF.DataStore.get(el, 'xf-element-handlers')
				const handler = handlers ? handlers.editor || null : null
				const ed = handler ? handler.ed : null
				if (!ed || typeof ed.destroy !== 'function' || ed.destrying)
				{
					return
				}
				const active = document.activeElement
				if (active && ed.$box && ed.$box[0] && ed.$box[0].contains(active))
				{
					// fires the editor's blur handlers first (XF's selection watcher stops tracking)
					active.blur()
				}
				ed.destroy()
			}
			catch (e)
			{
				// a half-initialised editor: nothing to release
			}
		})
	}

	/**
	 * Detached nodes stay reachable through XF.eventHandlers and tooltip triggers (core.js keeps a
	 * strong reference to every element): the SPA's shared helper drops them.  Without it (SPA off)
	 * nothing is released, as before.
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
			// a leak is better than a broken pane
		}
	}

	/**
	 * An in-place XF.History push or replace changed the address: the SPA (when it offers the hook)
	 * learns it, so a later link back to the previous URL is not taken for the page on screen.
	 */
	const syncSpaUrl = url =>
	{
		const spa = XF.UssAcc.Spa
		if (!spa || typeof spa.setCurrentUrl !== 'function')
		{
			return
		}
		try
		{
			spa.setCurrentUrl(url)
		}
		catch (e)
		{
			// the SPA keeps its old idea of the URL, as before
		}
	}

	/** Empties a container, releasing what it held. */
	const clearNode = el =>
	{
		const old = Array.from(el.children)
		el.textContent = ''
		releaseRemoved(old)
	}

	/** A short opacity fade for a newly arrived bubble or row; none with reduced motion. */
	const fadeIn = el =>
	{
		try
		{
			if (!el || typeof el.animate !== 'function'
				|| (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches))
			{
				return
			}
			// to the element's own opacity (a pending bubble is dimmed): no snap when the fade ends
			el.animate({ opacity: [0, getComputedStyle(el).opacity || 1] }, { duration: FADE_MS, easing: 'ease-out' })
		}
		catch (e)
		{
			// cosmetic only
		}
	}

	/**
	 * Marks a newly arrived bubble with is-new: uss_acc_chat.less runs its arrival animation
	 * (ussAccChat-in) on that class.  The class goes on animationend (or animationcancel, e.g. the
	 * bubble left the DOM mid-way), so a bubble moved or restyled later never replays it.  Reduced
	 * motion: no class at all (the stylesheet also disables the animation then).
	 */
	const markNew = el =>
	{
		try
		{
			if (!el || !el.classList
				|| (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches))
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
		catch (e)
		{
			// cosmetic only
		}
	}

	/** Phrases are exported as rendered HTML (entities) but shown through textContent: decode once. */
	const decodeHtml = s =>
	{
		const ta = document.createElement('textarea')
		ta.innerHTML = s
		return ta.value
	}

	/**
	 * In this page.  Not isConnected alone: XF.createElementFromString() returns a single top-level
	 * element still inside its DOMParser document, where isConnected is true although it was never
	 * placed (several elements come in a detached wrapper instead).
	 */
	const inPage = n => !!n && n.ownerDocument === document && n.isConnected

	/**
	 * Inserts server HTML through XF's loader (CSS / JS / inline scripts / jsState) and returns the
	 * top-level elements; those placed in the page are activated.
	 */
	const insertHtml = (html, place) => new Promise(resolve =>
	{
		// setupHtmlInsert() never calls back for empty content (an empty list page, a refresh of rows
		// the visitor no longer has)
		const content = typeof html === 'object' && html ? html.content : html
		if (typeof content !== 'string' || !content.trim())
		{
			resolve([])
			return
		}

		// XF.Loader calls back only once every CSS / JS file has loaded: a request that never settles
		// would leave the caller (and every later refresh queued behind it) waiting for good
		let settled = false
		const watchdog = setTimeout(() =>
		{
			settled = true
			resolve([])
		}, INSERT_TIMEOUT)

		XF.setupHtmlInsert(html, (element, container, onComplete) =>
		{
			if (settled)
			{
				return false
			}
			settled = true
			clearTimeout(watchdog)

			let nodes = []
			if (element)
			{
				// several top-level nodes come wrapped in div.js-createdContainer (XF.createElementFromString)
				nodes = (element.classList && element.classList.contains('js-createdContainer'))
					? Array.from(element.children)
					: [element]
			}
			nodes = nodes.filter(n => n.nodeType === Node.ELEMENT_NODE)

			place(nodes)
			onComplete(true)
			nodes.forEach(n =>
			{
				if (inPage(n))
				{
					XF.activate(n)
				}
			})
			resolve(nodes)
			return false
		})
	})

	// ms: MessengerController answered 429 (ussAccMessengerPerMinute); no background GET before this
	let blockedUntil = 0

	// the seconds a 429 reply asks for, or 0 when the reply is not a 429
	const retryAfterOf = res =>
	{
		if (!res || !res.response || res.response.status !== 429)
		{
			return 0
		}
		return Math.min(120, Math.max(1, toInt(res.data && res.data.retry_after) || 60))
	}

	const noteRateLimit = seconds =>
	{
		// a little spread, so the tabs of one member do not all come back in the same second
		blockedUntil = Math.max(blockedUntil, Date.now() + seconds * 1000 + Math.floor(Math.random() * 1000))
	}

	// resolves true once blockedUntil has passed, false when the signal aborts first
	const waitUnblocked = signal => new Promise(resolve =>
	{
		const ms = blockedUntil - Date.now()
		if (ms <= 0)
		{
			resolve(!(signal && signal.aborted))
			return
		}
		const onAbort = () =>
		{
			clearTimeout(timer)
			resolve(false)
		}
		const timer = setTimeout(() =>
		{
			if (signal)
			{
				signal.removeEventListener('abort', onAbort)
			}
			resolve(!(signal && signal.aborted))
		}, ms)
		if (signal)
		{
			signal.addEventListener('abort', onAbort, { once: true })
		}
	})

	/**
	 * Background GET (live refreshes): no alerts, no action indicator.  Resolves to the JSON or null.
	 * Over the server's per-minute cap (429) it waits as long as the reply says and asks again, so a
	 * live update arrives late instead of not at all.
	 */
	const quietGet = async (url, data, signal) =>
	{
		for (let attempt = 0; attempt < 3; attempt++)
		{
			if (!await waitUnblocked(signal))
			{
				return null
			}
			let res
			try
			{
				// a hung request would hold the caller's queue for good: abort it after GET_TIMEOUT
				const controller = new AbortController()
				const forward = () => controller.abort()
				const timer = setTimeout(forward, GET_TIMEOUT)
				if (signal)
				{
					signal.addEventListener('abort', forward, { once: true })
				}
				const options = { skipDefault: true, skipError: true, global: false, signal: controller.signal }
				try
				{
					res = await XF.ajax('get', url, data || {}, null, options)
				}
				finally
				{
					clearTimeout(timer)
					if (signal)
					{
						signal.removeEventListener('abort', forward)
					}
				}
			}
			catch (e)
			{
				return null
			}
			const retry = retryAfterOf(res)
			if (retry)
			{
				noteRateLimit(retry)
				continue
			}
			const json = res && res.data
			return (json && typeof json === 'object' && json.status === 'ok') ? json : null
		}
		return null
	}

	/**
	 * User-initiated GET: XF shows its usual error overlay on failure.  The pane shows its own loading
	 * state, so XF's global action indicator only appears when the request takes longer than
	 * PROGRESS_DELAY (as for SPA navigations): no bar flash on a fast chat open.
	 */
	const loudGet = async (url, data, signal) =>
	{
		const options = { skipDefaultSuccess: true, global: false }
		if (signal)
		{
			options.signal = signal
		}
		let progressShown = false
		const progressTimer = setTimeout(() =>
		{
			progressShown = true
			XF.trigger(document, 'xf:action-start')
		}, PROGRESS_DELAY)
		try
		{
			const res = await XF.ajax('get', url, data || {}, null, options)
			const retry = retryAfterOf(res)
			if (retry)
			{
				noteRateLimit(retry)
			}
			const json = res && res.data
			return (json && typeof json === 'object' && json.status === 'ok') ? json : null
		}
		finally
		{
			clearTimeout(progressTimer)
			if (progressShown)
			{
				XF.trigger(document, 'xf:action-stop')
			}
		}
	}

	const formOf = pairs =>
	{
		const fd = new FormData()
		for (const [k, v] of pairs)
		{
			fd.append(k, String(v))
		}
		return fd
	}

	/** Current instance (one Messenger per page); XF.History handlers cannot be removed. */
	let current = null
	let historyHooked = false

	const hookHistory = () =>
	{
		if (historyHooked || !XF.History || typeof XF.History.handle !== 'function')
		{
			return
		}
		historyHooked = true
		XF.History.handle(() => current ? current.onPopState() : false)
	}

	/** Overlay forms launched from the Messenger (new conversation, edit message, leave, ...). */
	let pendingAction = null

	XF.on(document, 'click', e =>
	{
		const trigger = e.target && e.target.closest ? e.target.closest('.js-ussMsgrOverlay, [data-xf-click~="overlay"]') : null
		if (!trigger)
		{
			return
		}
		if (!current || !trigger.classList.contains('js-ussMsgrOverlay'))
		{
			// another overlay (report, ...): an action from a cancelled Messenger overlay must not apply to it
			pendingAction = null
			return
		}
		pendingAction = {
			type: trigger.getAttribute('data-msgr-action') || '',
			conversationId: toInt(trigger.getAttribute('data-conversation-id')),
			messageId: toInt(trigger.getAttribute('data-message-id')),
			href: trigger.getAttribute('href') || '',
			at: Date.now(),
		}
	}, { capture: true })

	XF.on(document, 'ajax-submit:response', e =>
	{
		if (!current || !pendingAction || Date.now() - pendingAction.at > ACTION_TTL_MS)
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
		// XF's add / edit / invite / leave / replies/edit overlays post back to the link's own route
		if (!samePath(absUrl(form.getAttribute('action') || ''), absUrl(pendingAction.href)))
		{
			return
		}

		const action = pendingAction
		pendingAction = null
		if (current.onOverlayDone(action, data))
		{
			e.preventDefault()
			XF.trigger(overlay, 'overlay:hide')
			if (data.message)
			{
				XF.flashMessage(data.message, 1500)
			}
		}
	})

	class Messenger
	{
		constructor (root, options)
		{
			this.root = root
			// data-uss-msgr, data-cursor-date, data-cursor-id, data-has-more, parsed by XF.applyDataOptions()
			options = options || {}
			this.cfg = (options.ussMsgr && typeof options.ussMsgr === 'object') ? options.ussMsgr : {}
			if (this.cfg.phrases && typeof this.cfg.phrases === 'object')
			{
				const phrases = {}
				for (const [k, v] of Object.entries(this.cfg.phrases))
				{
					if (typeof v === 'string')
					{
						phrases[k] = decodeHtml(v)
					}
				}
				XF.extendObject(XF.phrases, phrases)
			}

			this.me = visitorId()
			this.listEl = root.querySelector('.js-ussMsgrRows')
			this.listScroll = root.querySelector('.js-ussMsgrListScroll') || this.listEl
			this.searchRows = root.querySelector('.js-ussMsgrSearchRows')
			this.searchInput = root.querySelector('.js-ussMsgrSearch')
			this.moreEl = root.querySelector('.js-ussMsgrMore')
			this.chatEl = root.querySelector('.js-ussMsgrChat')

			this.listCursor = {
				date: toInt(options.cursorDate),
				id: toInt(options.cursorId),
				more: !!options.hasMore,
			}

			this.offs = []
			this.timers = new Set()
			this.subscribed = new Map() // channel -> conversation id
			this.rowRefresh = new Set()
			this.rowTimer = null
			this.typing = new Map() // conversation id -> Map(user id -> {n, until})
			this.typingTimer = null
			this.loadingMore = false
			this.searchSeq = 0
			this.searchBusy = false
			this.fitFrame = 0
			this.chat = null
			this.chatAbort = null
			this.destroyed = false
			this.pendingSeq = 0
		}

		// ############################## lifecycle ##############################

		init ()
		{
			current = this
			hookHistory()

			this.listen(window, 'resize', () => this.scheduleFit(), { passive: true })
			if (window.visualViewport)
			{
				// the on-screen keyboard (iOS) shrinks only the visual viewport
				this.listen(window.visualViewport, 'resize', () => this.scheduleFit(), { passive: true })
			}
			this.listen(document, 'xf:layout', () => this.fitHeight())
			this.listen(document, 'visibilitychange', () => this.onVisibility())
			this.listen(document, 'uss-acc:cleanup', e => this.onSpaCleanup(e))
			this.listen(document, 'uss-acc:navigated', e => this.onSpaNavigated(e))
			// MessengerController sends no-store, so a Back to this page normally reloads it; a browser that
			// still keeps it in the back / forward cache restores it as it was
			this.listen(window, 'pageshow', e =>
			{
				if (e.persisted && this.root.isConnected)
				{
					this.catchUp()
				}
			})

			if (this.listEl)
			{
				this.listen(this.listEl, 'click', e => this.onRowClick(e))
			}
			if (this.searchRows)
			{
				this.listen(this.searchRows, 'click', e => this.onRowClick(e))
			}
			if (this.searchInput)
			{
				this.listen(this.searchInput, 'input', () => this.onSearchInput())
				this.listen(this.searchInput, 'keydown', e =>
				{
					if (e.key === 'Escape')
					{
						this.searchInput.value = ''
						this.onSearchInput()
					}
				})
			}
			this.listen(this.root, 'click', e => this.onRootClick(e))

			this.setupMoreObserver()
			this.fitHeight()
			setTimeout(() => this.fitHeight(), 0)
			this.setupFitObserver()

			const rt = rtApi()
			if (rt)
			{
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
						console.error('USS Accelerator Messenger:', e)
					}
				}
				on('dm', (d, m) => this.onDm(d, m))
				on('dm_new', (d, m) => this.onDmNew(d, m))
				on('dm_edit', (d, m) => this.onDmEdit(d, m))
				on('dm_read', (d, m) => this.onDmRead(d, m))
				on('react', (d, m) => this.onReact(d, m))
				on('typing', (d, m) => this.onTyping(d, m))
				on('state', d => this.onRtState(d))
				// the open chat's channel was resubscribed on a live socket: messages sent meanwhile were lost
				on('resync', (d, m) =>
				{
					if (this.chat && this.channelId(m, null) === this.chat.id)
					{
						this.fetchNew(false)
					}
				})
			}

			this.subscribeRows(this.listEl)

			const inner = this.chatEl ? this.chatEl.querySelector('.js-ussMsgrChatInner') : null
			if (inner)
			{
				this.mountChat(inner, { initial: true })
			}

			if (!window.history.state)
			{
				XF.History.replace({ ussMsgr: 1 }, '', window.location.href)
			}
		}

		destroy ()
		{
			if (this.destroyed)
			{
				return
			}
			this.destroyed = true
			if (this.chatAbort)
			{
				// a chat still loading would show XF's error overlay over the next page
				this.chatAbort.abort()
				this.chatAbort = null
			}
			this.unmountChat()

			const rt = rtApi()
			for (const ch of this.subscribed.keys())
			{
				try
				{
					rt && rt.unsubscribe(ch)
				}
				catch (e)
				{
					// ignore
				}
			}
			this.subscribed.clear()

			this.offs.forEach(off =>
			{
				try
				{
					off()
				}
				catch (e)
				{
					// ignore
				}
			})
			this.offs = []
			this.timers.forEach(t => clearTimeout(t))
			this.timers.clear()
			clearTimeout(this.rowTimer)
			clearTimeout(this.typingTimer)
			cancelAnimationFrame(this.fitFrame)
			if (this.moreObserver)
			{
				this.moreObserver.disconnect()
			}
			if (this.fitObserver)
			{
				this.fitObserver.disconnect()
				this.fitObserver = null
			}
			if (current === this)
			{
				current = null
				pendingAction = null
			}
		}

		listen (target, type, fn, options)
		{
			target.addEventListener(type, fn, options)
			this.offs.push(() => target.removeEventListener(type, fn, options))
		}

		later (fn, ms)
		{
			const t = setTimeout(() =>
			{
				this.timers.delete(t)
				if (!this.destroyed)
				{
					fn()
				}
			}, ms)
			this.timers.add(t)
			return t
		}

		onSpaCleanup (e)
		{
			const detail = e.detail || {}
			const nodes = detail.nodes || []
			if (nodes.some(n => n && n.contains && n.contains(this.root)) || !this.root.isConnected)
			{
				this.claimEntryForSpa(detail.url)
				this.destroy()
			}
		}

		/**
		 * Leaving by an SPA link (the address bar still shows this page): an in-place Messenger entry
		 * has no ussSpa flag, so Back to it would find no handler and XF.History would reload the
		 * document.  Flag it so the SPA swaps it in.  On back / forward the address bar already shows
		 * the destination, whose entry is not touched.
		 */
		claimEntryForSpa (url)
		{
			const state = window.history.state
			if (!state || !state.ussMsgr || state.ussSpa || samePath(absUrl(url), absUrl(window.location.href)))
			{
				return
			}
			try
			{
				XF.History.replace(XF.extendObject({}, state, { ussSpa: 1, scrollY: window.scrollY }), '', window.location.href)
			}
			catch (e)
			{
				// replaceState rate limits: Back reloads the document, as before
			}
		}

		onSpaNavigated (e)
		{
			// a page restored from the SPA fragment cache can be minutes old
			if (e.detail && e.detail.fromCache && this.root.isConnected)
			{
				this.catchUp()
			}
		}

		/**
		 * A restored page (SPA fragment cache, back / forward cache) shows what it held when it was left:
		 * newer messages, and the edits and reactions made meanwhile to the newest bubbles shown.  Bounded
		 * to one ids request (20, MessengerController::MAX_IDS); older bubbles refresh on their own events.
		 */
		catchUp ()
		{
			this.refreshTopRows()
			const chat = this.chat
			if (!chat || !chat.inner)
			{
				return
			}
			this.fetchNew(false)
			this.bubbles().slice(-20).forEach(b => this.scheduleIds(b.getAttribute('data-message-id')))
		}

		/**
		 * The panes fill the viewport below the header: the height depends on the theme's header and on
		 * the window, so it is measured, never hard-coded.
		 */
		fitHeight ()
		{
			if (!this.root.isConnected)
			{
				return
			}
			const container = this.root.querySelector('.js-ussMsgrContainer') || this.root
			// the visual viewport excludes an on-screen keyboard; not while pinch-zoomed (the box would
			// shrink and grow with the zoom)
			const vv = window.visualViewport
			const useVv = vv && Math.abs(vv.scale - 1) < 0.01
			const viewport = useVv ? vv.height : (window.innerHeight || document.documentElement.clientHeight)
			// a sticky header (any theme's .p-navSticky) covers the top of the viewport once scrolled
			const sticky = document.querySelector('.p-navSticky')
			const stickyH = sticky && getComputedStyle(sticky).position === 'sticky' ? sticky.getBoundingClientRect().height : 0
			const top = Math.max(container.getBoundingClientRect().top - (useVv ? vv.offsetTop : 0), stickyH)
			const h = Math.floor(viewport - top - bottomInset(this.root, viewport) - 16)
			// short screens (a phone in landscape) get a lower floor, so the composer stays on screen
			const min = viewport < 600 ? 200 : 320
			this.root.style.setProperty('--ussAccMsgr-h', Math.max(min, h) + 'px')
		}

		/**
		 * The pane is sized from its top, so it refits whenever the page above it changes height after
		 * that measurement: an ad slot that fills or collapses a moment after the page (or an SPA swap)
		 * was measured, a dismissed notice, the page title hidden while a chat is open on a phone.  The
		 * region holding them is observed as well as each of them: its own height also follows the
		 * pane's, which only costs one extra (unchanged) fit, since the result depends on the top alone.
		 */
		setupFitObserver ()
		{
			if (!('ResizeObserver' in window))
			{
				return
			}
			const ro = new ResizeObserver(() => this.scheduleFit())
			const region = this.root.closest('.p-body-inner') || this.root.parentElement
			const watched = new Set(region ? [region] : [])
			document.querySelectorAll('[data-uss-ad], .notices, .p-breadcrumbs, .p-body-header')
				.forEach(el => watched.add(el))
			watched.forEach(el =>
			{
				if (!el.contains(this.root) || el === region)
				{
					ro.observe(el)
				}
			})
			this.fitObserver = ro
		}

		scheduleFit ()
		{
			if (!this.fitFrame)
			{
				this.fitFrame = requestAnimationFrame(() =>
				{
					this.fitFrame = 0
					if (!this.destroyed)
					{
						this.fitHeight()
					}
				})
			}
		}

		onVisibility ()
		{
			if (document.visibilityState !== 'visible' || !this.chat)
			{
				return
			}
			if (this.chat.pendingNew)
			{
				this.chat.pendingNew = false
				this.fetchNew(false)
			}
			else if (this.chat.atBottom && this.chat.newCount === 0)
			{
				// the messages arrived while hidden were not marked read
				this.fetchNew(false)
			}
			this.refreshPresence()
		}

		onRtState (data)
		{
			// realtime.js: {connected: bool, mode}
			if (data && data.connected)
			{
				if (this.wasDisconnected)
				{
					this.wasDisconnected = false
					// catch up what the socket missed
					this.later(() =>
					{
						this.refreshTopRows()
						const chat = this.chat
						if (!chat)
						{
							return
						}
						// fetch only once the dm channel is held again, so a message published between the
						// fetch and the resubscribe is either in the fetch or delivered as an event
						const rt = rtApi()
						const wait = (rt && typeof rt.whenSubscribed === 'function' && this.isSubscribed(chat))
							? Promise.resolve(rt.whenSubscribed(chat.channel)).catch(() => false)
							: Promise.resolve(false)
						wait.then(() =>
						{
							// refused / timed out (false) still catches up, only later
							if (!this.destroyed && this.chat === chat)
							{
								this.fetchNew(false)
								this.refreshPresence()
							}
						})
					}, jitter())
				}
			}
			else
			{
				this.wasDisconnected = true
			}
		}

		// ############################## URLs ##############################

		urlFor (template, id)
		{
			const sentinel = String(this.cfg.sentinel || '2147483647')
			return String(template || '').split(sentinel).join(String(id))
		}

		/** null: not a Messenger URL; 0: the list; >0: a conversation. */
		idFromUrl (href)
		{
			const url = absUrl(href)
			if (!url)
			{
				return null
			}
			const base = absUrl(this.cfg.baseUrl)
			if (samePath(url, base))
			{
				return 0
			}
			const sentinel = String(this.cfg.sentinel || '2147483647')
			const tpl = absUrl(this.cfg.pageUrl)
			if (!tpl || tpl.origin !== url.origin)
			{
				return null
			}
			const parts = (tpl.pathname + tpl.search).split(sentinel)
			if (parts.length !== 2)
			{
				return null
			}
			const path = url.pathname + url.search
			if (path.startsWith(parts[0]) && path.endsWith(parts[1]))
			{
				const mid = path.slice(parts[0].length, path.length - parts[1].length)
				if (/^\d+$/.test(mid))
				{
					return toInt(mid)
				}
			}
			return null
		}

		onPopState ()
		{
			if (this.destroyed || !this.root.isConnected)
			{
				return false
			}
			const id = this.idFromUrl(window.location.href)
			if (id === null)
			{
				return false
			}
			if (id)
			{
				this.openChat(id, { push: false })
			}
			else
			{
				this.closeChat({ push: false })
			}
			// Back/Forward moved the address between panes in place: the SPA learns it too
			syncSpaUrl(window.location.href)
			return true
		}

		// ############################## list ##############################

		rowOf (id, container)
		{
			return (container || this.listEl)?.querySelector(`.js-ussMsgrRow[data-conversation-id="${ toInt(id) }"]`) || null
		}

		onRowClick (e)
		{
			if (e.defaultPrevented || e.button > 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey)
			{
				return
			}
			const link = e.target.closest('.js-ussMsgrRowLink')
			if (!link)
			{
				return
			}
			const row = link.closest('.js-ussMsgrRow')
			const id = row ? toInt(row.getAttribute('data-conversation-id')) : 0
			if (!id)
			{
				return
			}
			e.preventDefault()
			this.openChat(id, { push: true, fromList: true })
		}

		onRootClick (e)
		{
			const back = e.target.closest('.js-ussMsgrBack')
			if (back)
			{
				e.preventDefault()
				const state = window.history.state
				if (state && state.ussMsgr && state.fromList)
				{
					window.history.back()
				}
				else
				{
					this.closeChat({ push: true })
				}
				return
			}

			const jump = e.target.closest('.js-ussMsgrJump')
			if (jump && this.chat)
			{
				e.preventDefault()
				this.jumpToBottom()
				return
			}

			const older = e.target.closest('.js-ussMsgrOlderButton')
			if (older && this.chat)
			{
				e.preventDefault()
				this.loadOlder()
			}

			const more = e.target.closest('.js-ussMsgrMoreButton')
			if (more)
			{
				e.preventDefault()
				this.loadMoreRows()
			}
		}

		setupMoreObserver ()
		{
			if (!this.moreEl || !('IntersectionObserver' in window))
			{
				return
			}
			this.moreObserver = new IntersectionObserver(entries =>
			{
				if (entries.some(en => en.isIntersecting))
				{
					this.loadMoreRows()
				}
			}, { root: this.listScroll, rootMargin: '200px 0px' })
			this.moreObserver.observe(this.moreEl)
		}

		updateMoreState ()
		{
			if (this.moreEl)
			{
				this.moreEl.hidden = !this.listCursor.more
			}
		}

		async loadMoreRows ()
		{
			if (this.loadingMore || !this.listCursor.more || this.destroyed)
			{
				return
			}
			this.loadingMore = true
			this.root.classList.add('is-loadingRows')
			try
			{
				const json = await quietGet(this.cfg.listUrl, {
					before_date: this.listCursor.date,
					before_id: this.listCursor.id,
				})
				if (!json || this.destroyed)
				{
					return
				}
				const meta = json.ussMsgr || {}
				const nodes = await insertHtml(json.html, nodes =>
				{
					nodes.forEach(n =>
					{
						const id = toInt(n.getAttribute('data-conversation-id'))
						if (id && !this.rowOf(id))
						{
							this.listEl.append(n)
						}
					})
				})
				this.subscribeRows(nodes)
				if (meta.cursor)
				{
					this.listCursor.date = toInt(meta.cursor.date)
					this.listCursor.id = toInt(meta.cursor.id)
				}
				this.listCursor.more = !!meta.hasMore
				this.markActiveRow()
				this.applyLocalFilter()
			}
			finally
			{
				this.loadingMore = false
				this.root.classList.remove('is-loadingRows')
				this.updateMoreState()
			}
		}

		/**
		 * Refresh rows (live event or catch-up), coalesced, then put each where its date belongs.
		 */
		queueRowRefresh (id)
		{
			id = toInt(id)
			if (!id)
			{
				return
			}
			this.rowRefresh.add(id)
			if (!this.rowTimer)
			{
				this.rowTimer = this.later(() =>
				{
					this.rowTimer = null
					const ids = Array.from(this.rowRefresh).slice(0, 20)
					ids.forEach(i => this.rowRefresh.delete(i))
					this.fetchRows(ids)
					if (this.rowRefresh.size)
					{
						this.queueRowRefresh(Array.from(this.rowRefresh)[0])
					}
				}, COALESCE_MS + jitter())
			}
		}

		refreshTopRows ()
		{
			if (!this.listEl)
			{
				return
			}
			Array.from(this.listEl.querySelectorAll('.js-ussMsgrRow')).slice(0, 20)
				.forEach(r => this.queueRowRefresh(r.getAttribute('data-conversation-id')))
		}

		async fetchRows (ids)
		{
			if (!ids.length || !this.listEl)
			{
				return
			}
			// two refreshes of one row can answer out of order: only the newest request may change a row
			const seq = this.rowSeq = (this.rowSeq || 0) + 1
			const applied = this.rowApplied = this.rowApplied || new Map()
			const newer = id => (applied.get(toInt(id)) || 0) > seq
			const json = await quietGet(this.cfg.listUrl, formOf(ids.map(i => ['ids[]', i])))
			if (!json || this.destroyed)
			{
				return
			}
			const meta = json.ussMsgr || {}
			const found = new Set((meta.ids || []).map(toInt))
			const removed = []
			const nodes = await insertHtml(json.html, nodes =>
			{
				nodes.forEach(n =>
				{
					const id = toInt(n.getAttribute('data-conversation-id'))
					if (newer(id))
					{
						return
					}
					applied.set(id, seq)
					const old = this.rowOf(id)
					if (old)
					{
						old.replaceWith(n)
						removed.push(old)
					}
					this.placeRow(n)
					if (!old && n.isConnected)
					{
						fadeIn(n)
					}
				})
			})
			// rows the visitor no longer has (left the conversation): drop them
			ids.forEach(id =>
			{
				if (!found.has(toInt(id)) && !newer(id))
				{
					const row = this.rowOf(id)
					if (row)
					{
						row.remove()
						removed.push(row)
					}
				}
			})
			releaseRemoved(removed)
			this.subscribeRows(nodes.filter(n => n.isConnected))
			this.markActiveRow()
			this.applyLocalFilter()
			this.renderRowTyping()
		}

		/** Newest first (data-date, then id), like the server's order. */
		placeRow (row)
		{
			const date = toInt(row.getAttribute('data-date'))
			const id = toInt(row.getAttribute('data-conversation-id'))
			const rows = Array.from(this.listEl.querySelectorAll('.js-ussMsgrRow')).filter(r => r !== row)
			const before = rows.find(r =>
			{
				const d = toInt(r.getAttribute('data-date'))
				return d < date || (d === date && toInt(r.getAttribute('data-conversation-id')) < id)
			})
			if (before)
			{
				if (row.nextElementSibling !== before)
				{
					before.before(row)
				}
			}
			else if (!this.listCursor.more || rows.length === 0)
			{
				this.listEl.append(row)
			}
			else if (row.isConnected)
			{
				// older than every loaded row while more exist: paging will bring it back in order
				row.remove()
			}
			if (row.isConnected)
			{
				// the server's "no conversations" note, rendered for an empty list
				this.root.querySelector('.ussAccMsgr-emptyList')?.remove()
			}
		}

		markActiveRow ()
		{
			const id = this.chat ? this.chat.id : 0
			this.root.querySelectorAll('.js-ussMsgrRow.is-active').forEach(r =>
			{
				if (toInt(r.getAttribute('data-conversation-id')) !== id)
				{
					r.classList.remove('is-active')
					r.querySelector('.js-ussMsgrRowLink')?.removeAttribute('aria-current')
				}
			})
			if (id)
			{
				[this.rowOf(id), this.rowOf(id, this.searchRows)].forEach(r =>
				{
					if (r)
					{
						r.classList.add('is-active')
						r.querySelector('.js-ussMsgrRowLink')?.setAttribute('aria-current', 'page')
					}
				})
			}
		}

		/**
		 * The open chat's row follows its newest bubble locally (no row fetch per message): date, order,
		 * snippet text.  Other rows are re-fetched from the server.
		 */
		touchRow (id)
		{
			const row = this.rowOf(id)
			const last = this.bubbles().pop()
			if (!row || !last)
			{
				return
			}
			const date = toInt(last.getAttribute('data-date'))
			if (date < toInt(row.getAttribute('data-date')))
			{
				return
			}
			row.setAttribute('data-date', String(date))
			row.setAttribute('data-last-id', last.getAttribute('data-message-id') || '')
			const snippet = row.querySelector('.js-ussMsgrRowSnippetText')
			const body = last.querySelector('.bbWrapper')
			if (snippet && body)
			{
				const text = (body.textContent || '').replace(/\s+/g, ' ').trim()
				snippet.textContent = text.length > 100 ? text.slice(0, 100) + '\u2026' : text
			}
			const who = row.querySelector('.js-ussMsgrRowWho')
			if (who)
			{
				const own = toInt(last.getAttribute('data-user-id')) === this.me
				who.textContent = own
					? XF.phrase('uss_acc_messenger_you_prefix')
					: XF.phrase('uss_acc_messenger_x_prefix', { '{name}': last.getAttribute('data-author') || '' })
			}
			// <xf:date> output: XF.DynamicDate rewrites the text from data-timestamp (a fresh message reads
			// "A moment ago", which needs neither data-date nor data-time)
			const time = row.querySelector('time[data-timestamp]')
			if (time)
			{
				time.setAttribute('data-timestamp', String(date))
				time.setAttribute('datetime', new Date(date * 1000).toISOString())
				time.xfDynType = null
				if (XF.DynamicDate && typeof XF.DynamicDate.refresh === 'function')
				{
					XF.DynamicDate.refresh(row)
				}
			}
			this.placeRow(row)
		}

		markRowRead (id)
		{
			[this.rowOf(id), this.rowOf(id, this.searchRows)].forEach(r =>
			{
				if (r)
				{
					r.classList.remove('is-unread')
				}
			})
		}

		subscribeRows (scope)
		{
			const rt = rtApi()
			if (!rt || !scope)
			{
				return
			}
			const rows = Array.isArray(scope)
				? scope.filter(n => n.matches && n.matches('.js-ussMsgrRow'))
				: Array.from(scope.querySelectorAll('.js-ussMsgrRow'))
			rows.forEach(row => this.subscribeFrom(row, toInt(row.getAttribute('data-conversation-id'))))
		}

		/** Resolves when the channel is (or already was) subscribed; false when not possible. */
		subscribeFrom (el, id)
		{
			const rt = rtApi()
			const ch = el.getAttribute('data-rt-channel')
			const token = el.getAttribute('data-rt-token')
			// the channel's typing twin (<prefix>_typing namespace); absent when typing is off
			const typingToken = el.getAttribute('data-rt-typing-token') || ''
			if (!rt || !ch || !token || !id)
			{
				return Promise.resolve(false)
			}
			if (this.subscribed.has(ch))
			{
				return this.subscribed.get(ch).ready
			}
			if (this.subscribed.size >= MAX_SUBSCRIPTIONS)
			{
				this.pruneSubscriptions()
			}
			if (this.subscribed.size >= MAX_SUBSCRIPTIONS && !(this.chat && this.chat.id === id))
			{
				return Promise.resolve(false)
			}
			let ready
			try
			{
				ready = Promise.resolve(rt.subscribe(ch, token, typingToken)).then(ok =>
				{
					if (ok === false)
					{
						this.subscribed.delete(ch)
					}
					return ok !== false
				}, () =>
				{
					this.subscribed.delete(ch)
					return false
				})
			}
			catch (e)
			{
				ready = Promise.resolve(false)
			}
			this.subscribed.set(ch, { id, ready })
			return ready
		}

		/**
		 * Drops the channels of conversations no longer on screen (a row gone from the list or the
		 * search results, a chat opened from search and since closed), so opening chats one after
		 * another never fills the cap with channels nothing shows.
		 */
		pruneSubscriptions ()
		{
			const rt = rtApi()
			const shown = new Set()
			this.root.querySelectorAll('.js-ussMsgrRow[data-conversation-id]').forEach(row =>
			{
				shown.add(toInt(row.getAttribute('data-conversation-id')))
			})
			if (this.chat)
			{
				shown.add(this.chat.id)
			}
			for (const [ch, entry] of this.subscribed)
			{
				if (shown.has(entry.id))
				{
					continue
				}
				this.subscribed.delete(ch)
				try
				{
					rt && rt.unsubscribe(ch)
				}
				catch (e)
				{
					// ignore
				}
			}
		}

		/** Event sanity: the channel must be this conversation's dm channel. */
		channelId (meta, data)
		{
			const ch = meta && typeof meta.channel === 'string' ? meta.channel : ''
			const m = /:dm_(\d+)$/.exec(ch)
			const fromChannel = m ? toInt(m[1]) : 0
			const fromData = data ? toInt(data.conversation_id) : 0
			if (fromChannel && fromData && fromChannel !== fromData)
			{
				return 0
			}
			return fromChannel || fromData
		}

		/** The open chat's dm channel is subscribed (or subscribing): its dm events reach this page. */
		isSubscribed (chat)
		{
			return !!(chat && chat.channel && this.subscribed.has(chat.channel))
		}

		// ############################## search ##############################

		onSearchInput ()
		{
			clearTimeout(this.searchLocalTimer)
			clearTimeout(this.searchServerTimer)
			this.searchLocalTimer = this.later(() => this.applyLocalFilter(), SEARCH_LOCAL_MS)

			const q = (this.searchInput.value || '').trim()
			const seq = ++this.searchSeq
			// a server search follows: it decides whether "no results" shows (no flash in between)
			this.searchBusy = q.length >= 2 && !!this.searchRows
			if (!this.searchBusy)
			{
				this.showSearchResults(false)
				return
			}
			this.searchServerTimer = this.later(() => this.serverSearch(q, seq), SEARCH_SERVER_MS)
		}

		applyLocalFilter ()
		{
			if (!this.listEl || !this.searchInput)
			{
				return
			}
			const q = (this.searchInput.value || '').trim().toLocaleLowerCase()
			let shown = 0
			this.listEl.querySelectorAll('.js-ussMsgrRow').forEach(row =>
			{
				const hay = (row.getAttribute('data-search') || '').toLocaleLowerCase()
				const match = !q || hay.includes(q)
				row.hidden = !match
				if (match)
				{
					shown++
				}
			})
			const none = this.root.querySelector('.js-ussMsgrNoRows')
			if (none)
			{
				none.hidden = shown > 0 || !q || this.searchBusy
			}
		}

		async serverSearch (q, seq)
		{
			if (!this.searchRows)
			{
				return
			}
			this.root.classList.add('is-searchLoading')
			const json = await quietGet(this.cfg.listUrl, { q })
			if (seq !== this.searchSeq || this.destroyed)
			{
				return
			}
			this.root.classList.remove('is-searchLoading')
			this.searchBusy = false
			if (!json)
			{
				this.applyLocalFilter()
				return
			}
			const local = new Set(Array.from(this.listEl.querySelectorAll('.js-ussMsgrRow:not([hidden])'))
				.map(r => toInt(r.getAttribute('data-conversation-id'))))
			clearNode(this.searchRows)
			await insertHtml(json.html, nodes =>
			{
				// rows already shown by the local filter stay where they are
				nodes.forEach(n =>
				{
					if (!local.has(toInt(n.getAttribute('data-conversation-id'))))
					{
						this.searchRows.append(n)
					}
				})
			})
			// decided by what was appended: "More results" only heads rows the local filter did not show
			const added = this.searchRows.children.length > 0
			this.showSearchResults(added)
			this.markActiveRow()
			const none = this.root.querySelector('.js-ussMsgrNoRows')
			if (none)
			{
				none.hidden = local.size > 0 || added
			}
		}

		showSearchResults (show)
		{
			if (!this.searchRows)
			{
				return
			}
			if (!show)
			{
				clearNode(this.searchRows)
				this.root.classList.remove('is-searchLoading')
			}
			this.searchRows.hidden = !show
			const head = this.root.querySelector('.js-ussMsgrSearchHead')
			if (head)
			{
				head.hidden = !show
			}
		}

		// ############################## chat pane ##############################

		async openChat (id, options)
		{
			options = options || {}
			id = toInt(id)
			if (!id || this.destroyed)
			{
				return
			}

			if (options.push && this.idFromUrl(window.location.href) !== id)
			{
				XF.History.push({ ussMsgr: 1, id, fromList: !!options.fromList }, '', this.urlFor(this.cfg.pageUrl, id))
				syncSpaUrl(window.location.href)
			}

			this.root.classList.add('is-chatOpen')
			// phones hide the page title and breadcrumb while a chat is open: the pane's top moves
			this.scheduleFit()

			if (this.chat && this.chat.id === id)
			{
				this.chat.scrollEl?.focus({ preventScroll: true })
				return
			}

			if (this.chatAbort)
			{
				this.chatAbort.abort()
			}
			const abort = new AbortController()
			this.chatAbort = abort

			this.unmountChat()
			this.chat = { id }
			this.markActiveRow()
			this.chatEl.classList.add('is-loading')
			this.chatEl.setAttribute('aria-busy', 'true')

			let json = null
			try
			{
				json = await loudGet(this.urlFor(this.cfg.chatUrl, id), {}, abort.signal)
			}
			catch (e)
			{
				json = null
			}

			if (abort.signal.aborted || this.destroyed || !this.chat || this.chat.id !== id)
			{
				return
			}
			// chatAbort is kept until the pane is mounted: insertHtml may wait for the editor JS/CSS, and
			// a newer openChat / closeChat / destroy must be able to cancel this one meanwhile
			this.chatEl.classList.remove('is-loading')
			this.chatEl.removeAttribute('aria-busy')

			if (!json || !json.html)
			{
				// XF has shown the error (gone, no permission): back to the list, URL included
				this.chat = null
				this.closeChat({ push: false })
				if (this.idFromUrl(window.location.href) === id)
				{
					XF.History.replace({ ussMsgr: 1, id: 0 }, '', this.cfg.baseUrl)
					syncSpaUrl(window.location.href)
				}
				return
			}

			const nodes = await insertHtml(json.html, nodes =>
			{
				if (abort.signal.aborted || this.destroyed)
				{
					return // superseded: leave the newer pane alone (nodes stay detached, not activated)
				}
				destroyEditors(this.chatEl)
				clearNode(this.chatEl)
				nodes.forEach(n => this.chatEl.append(n))
			})
			if (abort.signal.aborted || this.destroyed)
			{
				return
			}
			if (this.chatAbort === abort)
			{
				this.chatAbort = null
			}
			const inner = nodes.find(n => n.matches && n.matches('.js-ussMsgrChatInner'))
			if (inner && inner.isConnected)
			{
				const loading = this.chat && !this.chat.inner ? this.chat : null
				this.unmountChat()
				this.chat = null
				this.mountChat(inner, { initial: false })
				// live events that arrived while the pane was loading
				if (loading && this.chat && this.chat.id === loading.id)
				{
					if (loading.missed)
					{
						this.fetchNew(false)
					}
					for (const mid of loading.missedIds || [])
					{
						this.scheduleIds(mid)
					}
				}
			}
		}

		closeChat (options)
		{
			options = options || {}
			// the pane holding focus (Back, the composer) is emptied: focus goes to the closed chat's row
			const closedId = this.chat ? this.chat.id : 0
			const hadFocus = this.chatEl.contains(document.activeElement)
			if (this.chatAbort)
			{
				this.chatAbort.abort()
				this.chatAbort = null
			}
			this.unmountChat()
			this.chat = null
			this.root.classList.remove('is-chatOpen')
			this.scheduleFit() // the page title and breadcrumb come back on phones
			this.chatEl.classList.remove('is-loading')
			this.chatEl.removeAttribute('aria-busy')
			const tpl = this.root.querySelector('.js-ussMsgrEmptyTpl')
			destroyEditors(this.chatEl)
			clearNode(this.chatEl)
			if (tpl && tpl.content)
			{
				this.chatEl.append(tpl.content.cloneNode(true))
			}
			this.markActiveRow()
			if (hadFocus)
			{
				const link = this.rowOf(closedId)?.querySelector('.js-ussMsgrRowLink') || this.searchInput
				link?.focus({ preventScroll: true })
			}
			if (options.push)
			{
				XF.History.push({ ussMsgr: 1, id: 0 }, '', this.cfg.baseUrl)
				syncSpaUrl(window.location.href)
			}
		}

		mountChat (inner, options)
		{
			const id = toInt(inner.getAttribute('data-conversation-id'))
			const chat = {
				id,
				inner,
				scrollEl: inner.querySelector('.js-ussMsgrScroll'),
				msgsEl: inner.querySelector('.js-ussMsgrMsgs'),
				olderEl: inner.querySelector('.js-ussMsgrOlder'),
				jumpEl: inner.querySelector('.js-ussMsgrJump'),
				typingEl: inner.querySelector('.js-ussMsgrTyping'),
				subEl: inner.querySelector('.js-ussMsgrSub'),
				form: inner.querySelector('.js-ussMsgrComposer'),
				channel: inner.getAttribute('data-rt-channel') || '',
				hasOlder: inner.getAttribute('data-has-older') === '1',
				seenDate: toInt(inner.getAttribute('data-seen-date')),
				lastRead: toInt(inner.getAttribute('data-last-read')),
				atBottom: true,
				// pinned: stay at the bottom while the layout changes (editor init, images, composer
				// growth) until the reader scrolls away; anchorEl: the first-unread marker kept in view
				pinned: true,
				anchorEl: null,
				lastCH: 0,
				lastSH: 0,
				progTop: -1, // scrollTop we set ourselves: its scroll event is not the reader's
				// last real reader input (wheel, touch, pointer, scroll keys) and last resize of the chat:
				// a scroll without input right after a resize (a clamp, editor init) never unpins
				userInputAt: 0,
				layoutAt: Date.now(),
				newCount: 0,
				pendingNew: false,
				loadingOlder: false,
				fetchingNew: false,
				refetchNew: false,
				fetchTimer: null,
				idsTimer: null,
				idsWanted: new Set(),
				idsLate: new Set(), // ids changed while fetchNew was bringing them: refreshed once it is done
				// peers whose dot presence (or a live event) has confirmed: presence may turn these off
				presenceKnown: new Set(),
				sendQueued: false,
				sendNative: false,
				offs: [],
				sending: null,
			}
			this.chat = chat
			this.root.classList.add('is-chatOpen')
			this.markActiveRow()
			this.markRowRead(id)

			const on = (target, type, fn, opts) =>
			{
				if (!target)
				{
					return
				}
				target.addEventListener(type, fn, opts)
				chat.offs.push(() => target.removeEventListener(type, fn, opts))
			}

			if (chat.scrollEl)
			{
				on(chat.scrollEl, 'scroll', () => this.onChatScroll(), { passive: true })
				const input = () =>
				{
					chat.userInputAt = Date.now()
				}
				// pointerdown also covers the scrollbar (thumb drag, track click) and middle-click autoscroll
				for (const type of ['wheel', 'touchstart', 'touchmove', 'pointerdown'])
				{
					on(chat.scrollEl, type, input, { passive: true })
				}
				on(document, 'keydown', e =>
				{
					const t = e.target
					if (SCROLL_KEYS.has(e.key) && !(t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))))
					{
						input()
					}
				}, { passive: true })
				if ('IntersectionObserver' in window && chat.olderEl)
				{
					chat.olderObserver = new IntersectionObserver(entries =>
					{
						if (entries.some(en => en.isIntersecting))
						{
							this.loadOlder()
						}
					}, { root: chat.scrollEl, rootMargin: '300px 0px 0px 0px' })
					chat.olderObserver.observe(chat.olderEl)
				}
				// images above the bottom finish loading after the first scroll: stay at the bottom
				on(chat.scrollEl, 'load', () =>
				{
					if (this.chat === chat)
					{
						chat.layoutAt = Date.now()
						this.repin(chat)
					}
				}, true)
			}

			if (chat.form)
			{
				this.setupComposer(chat)
			}

			this.regroup()
			this.applySeen()

			if (chat.scrollEl)
			{
				const firstUnread = this.insertUnreadMarker(chat)
				if (firstUnread)
				{
					chat.pinned = false
					chat.anchorEl = firstUnread
					this.repin(chat)
				}
				else
				{
					this.scrollToBottom()
				}
				this.rememberLayout(chat)
				// the chat macro keeps the box hidden until it is positioned: its inline script reveals it at
				// the bottom on a full page load, but leaves a chat with an unread marker (and any pane
				// inserted by script, whose inline script has no currentScript) to this point
				chat.scrollEl.classList.remove('is-unpositioned')

				// the composer (Froala) and late images resize the scroll box after this first
				// positioning, without a reader scroll: keep the bottom (or the marker) in place
				if ('ResizeObserver' in window)
				{
					const ro = new ResizeObserver(() =>
					{
						if (this.chat === chat)
						{
							chat.layoutAt = Date.now()
							this.repin(chat)
						}
					})
					ro.observe(chat.scrollEl)
					if (chat.msgsEl)
					{
						ro.observe(chat.msgsEl)
					}
					chat.offs.push(() => ro.disconnect())
				}
			}

			// live: presence once subscribed (the row may have subscribed already)
			if (rtApi() && chat.channel)
			{
				// a channel first subscribed now missed whatever committed after the server rendered the pane
				const wasLive = this.isSubscribed(chat)
				this.subscribeFrom(inner, id).then(ok =>
				{
					if (ok && this.chat === chat)
					{
						this.refreshPresence()
						if (!wasLive)
						{
							this.fetchNew(false)
						}
					}
				})
			}
			this.renderTyping()

			if (!options.initial)
			{
				chat.scrollEl?.focus({ preventScroll: true })
			}
		}

		unmountChat ()
		{
			const chat = this.chat
			if (!chat || !chat.inner)
			{
				return
			}
			clearTimeout(chat.fetchTimer)
			clearTimeout(chat.idsTimer)
			if (chat.olderObserver)
			{
				chat.olderObserver.disconnect()
			}
			chat.offs.forEach(off => off())
			chat.offs = []

			const form = chat.form
			if (form)
			{
				// no sends from the old composer while the next pane loads (a reply already in flight is
				// answered by setupComposer's per-form response handler)
				form.inert = true
				try
				{
					const draft = XF.Element.getHandler(form, 'draft')
					if (draft && typeof draft.triggerSave === 'function')
					{
						// save the draft now (XF.Draft skips unchanged content); not while a reply is in
						// flight: that text is being sent, it must not come back as a draft
						if (!chat.sending)
						{
							draft.triggerSave()
						}
						else
						{
							// kept until the reply answers: saved as the draft if the server rejects it after
							// this composer is gone (flood check, permission, validation)
							try
							{
								XF.trigger(form, XF.customEvent('draft:beforesave')) // lets the editor sync its HTML
								const url = (draft.options && draft.options.draftUrl) || form.getAttribute('data-draft-url')
								chat.unsent = url ? { url, data: typeof XF.getDefaultFormData === 'function' ? XF.getDefaultFormData(form) : new FormData(form) } : null
							}
							catch (e)
							{
								chat.unsent = null
							}
						}
						// XF.Draft's interval can never be cleared (action.js): point it at an empty stub
						// form so it neither saves again nor keeps this form, its editor and attachments alive
						const stub = document.createElement('form')
						const stop = e => e.preventDefault()
						stub.addEventListener('draft:beforesave', stop)
						stub.addEventListener('draft:complete', stop) // the save just started finishes quietly
						draft.target = stub
					}
				}
				catch (e)
				{
					// ignore
				}
			}
			this.chat = null
		}

		isAtBottom ()
		{
			const s = this.chat && this.chat.scrollEl
			if (!s)
			{
				return true
			}
			return s.scrollHeight - s.scrollTop - s.clientHeight <= BOTTOM_SLACK
		}

		scrollToBottom ()
		{
			const chat = this.chat
			const s = chat && chat.scrollEl
			if (s)
			{
				this.setScrollTop(chat, s.scrollHeight)
				chat.atBottom = true
				chat.pinned = true
				chat.anchorEl = null
				this.rememberLayout(chat)
			}
		}

		setScrollTop (chat, top)
		{
			const s = chat.scrollEl
			const before = s.scrollTop
			s.scrollTop = top
			chat.progTop = s.scrollTop !== before ? s.scrollTop : -1
		}

		rememberLayout (chat)
		{
			const s = chat.scrollEl
			if (s)
			{
				chat.lastCH = s.clientHeight
				chat.lastSH = s.scrollHeight
			}
		}

		/** After a layout change: back to the bottom (pinned) or to the first-unread marker. */
		repin (chat)
		{
			const s = chat.scrollEl
			if (!s)
			{
				return
			}
			if (chat.pinned)
			{
				this.scrollToBottom()
			}
			else if (chat.anchorEl && chat.anchorEl.isConnected)
			{
				this.setScrollTop(chat, s.scrollTop + chat.anchorEl.getBoundingClientRect().top - s.getBoundingClientRect().top)
				chat.atBottom = this.isAtBottom()
				this.rememberLayout(chat)
			}
			else
			{
				this.rememberLayout(chat)
				return
			}
			this.updateJump()
		}

		onChatScroll ()
		{
			const chat = this.chat
			if (!chat)
			{
				return
			}
			const s = chat.scrollEl
			if (s && (s.clientHeight !== chat.lastCH || s.scrollHeight !== chat.lastSH))
			{
				// the box or its content changed size: not the reader scrolling, unless the reader also
				// scrolled in the same frame (scroll events run before ResizeObserver callbacks): a size
				// change alone leaves a pinned box at most that change away from the bottom
				const delta = Math.abs(s.clientHeight - chat.lastCH) + Math.abs(s.scrollHeight - chat.lastSH)
				const gap = s.scrollHeight - s.scrollTop - s.clientHeight
				const readerMoved = chat.pinned && gap > BOTTOM_SLACK + delta
					&& Date.now() - chat.userInputAt <= READER_INPUT_MS
					&& !(chat.progTop >= 0 && Math.abs(s.scrollTop - chat.progTop) < 1)
				if (!readerMoved && (chat.pinned || (chat.anchorEl && chat.anchorEl.isConnected)))
				{
					this.repin(chat)
					return
				}
				this.rememberLayout(chat)
			}
			if (s && chat.progTop >= 0 && Math.abs(s.scrollTop - chat.progTop) < 1)
			{
				// our own scrollTop change (re-pin, history restore): keeps pinned / anchor as they are
				chat.progTop = -1
				chat.atBottom = this.isAtBottom()
				this.updateJump()
				return
			}
			chat.progTop = -1
			const now = Date.now()
			if ((chat.pinned || (chat.anchorEl && chat.anchorEl.isConnected))
				&& now - chat.userInputAt > READER_INPUT_MS && now - chat.layoutAt < LAYOUT_SETTLE_MS)
			{
				// no reader input behind this scroll right after a resize (a clamp whose new sizes were
				// already remembered, e.g. in the same frame as an editor resize): keep the bottom / marker.
				// Input-less scrolls away from layout changes (find in page) still count as the reader's
				this.repin(chat)
				return
			}
			// momentum and smooth scrolling keep emitting scroll events after the last input
			chat.userInputAt = now
			const was = chat.atBottom
			chat.atBottom = this.isAtBottom()
			chat.pinned = chat.atBottom
			chat.anchorEl = null
			if (chat.atBottom && !was && (chat.newCount || chat.pendingNew))
			{
				chat.newCount = 0
				chat.pendingNew = false
				this.updateJump()
				this.fetchNew(false)
			}
			this.updateJump()
		}

		updateJump ()
		{
			const chat = this.chat
			if (!chat || !chat.jumpEl)
			{
				return
			}
			chat.jumpEl.hidden = chat.atBottom && !chat.newCount
			const count = chat.jumpEl.querySelector('.js-ussMsgrJumpCount')
			if (count)
			{
				count.textContent = chat.newCount ? String(chat.newCount) : ''
				count.hidden = !chat.newCount
			}
		}

		jumpToBottom ()
		{
			const chat = this.chat
			if (!chat)
			{
				return
			}
			const had = chat.newCount || chat.pendingNew
			chat.newCount = 0
			chat.pendingNew = false
			this.scrollToBottom()
			this.updateJump()
			if (had)
			{
				this.fetchNew(false)
			}
		}

		insertUnreadMarker (chat)
		{
			if (!chat.lastRead || !chat.msgsEl)
			{
				return null
			}
			const first = Array.from(chat.msgsEl.querySelectorAll('.js-ussMsgrMsg')).find(m =>
				toInt(m.getAttribute('data-date')) > chat.lastRead && toInt(m.getAttribute('data-user-id')) !== this.me)
			if (!first)
			{
				return null
			}
			const tpl = this.root.querySelector('.js-ussMsgrUnreadTpl')
			if (!tpl || !tpl.content)
			{
				return first
			}
			const marker = tpl.content.firstElementChild.cloneNode(true)
			first.before(marker)
			return marker
		}

		bubbles ()
		{
			return this.chat && this.chat.msgsEl
				? Array.from(this.chat.msgsEl.querySelectorAll('.js-ussMsgrMsg:not(.is-pending)'))
				: []
		}

		bubbleOf (id)
		{
			return this.chat && this.chat.msgsEl
				? this.chat.msgsEl.querySelector(`.js-ussMsgrMsg[data-message-id="${ toInt(id) }"]`)
				: null
		}

		/**
		 * Date separators and sender grouping, recomputed over the whole list after any insert (the
		 * server renders bubbles one by one, so a page boundary never breaks a group).  Separators that
		 * are still right are kept as they are: the list is a role="log" live region, and a re-inserted
		 * separator would be announced again.
		 */
		regroup ()
		{
			const chat = this.chat
			if (!chat || !chat.msgsEl)
			{
				return
			}

			const keep = new Set()
			const all = Array.from(chat.msgsEl.querySelectorAll('.js-ussMsgrMsg'))
			const dayTpl = this.root.querySelector('.js-ussMsgrDayTpl')
			const time = XF.config.time || {}
			const today = toInt(time.today)
			const yesterday = toInt(time.yesterday)
			let prev = null
			let prevDay = null

			all.forEach((m, i) =>
			{
				const date = toInt(m.getAttribute('data-date')) || Math.floor(Date.now() / 1000)
				const day = m.getAttribute('data-day') || ''
				if (day !== prevDay && dayTpl && dayTpl.content)
				{
					// this day's separator already sits before the bubble (the unread marker may be between)
					let sep = null
					for (let p = m.previousElementSibling; p && !p.matches('.js-ussMsgrMsg'); p = p.previousElementSibling)
					{
						if (p.matches('.js-ussMsgrDay'))
						{
							sep = p.getAttribute('data-day') === day && !keep.has(p) ? p : null
							break
						}
					}
					if (!sep)
					{
						sep = dayTpl.content.firstElementChild.cloneNode(true)
						sep.setAttribute('data-day', day)
						m.before(sep)
					}
					keep.add(sep)
					let label = day
					if (today && date >= today)
					{
						label = XF.phrase('uss_acc_messenger_today', null, day)
					}
					else if (yesterday && date >= yesterday && date < today)
					{
						label = XF.phrase('uss_acc_messenger_yesterday', null, day)
					}
					const text = sep.querySelector('.js-ussMsgrDayText') || sep
					if (text.textContent !== label)
					{
						text.textContent = label
					}
					prev = null
				}
				prevDay = day

				const user = m.getAttribute('data-user-id')
				const next = all[i + 1]
				const sameAsPrev = prev && prev.getAttribute('data-user-id') === user
					&& date - toInt(prev.getAttribute('data-date')) < 600
				const nextDay = next ? next.getAttribute('data-day') : null
				const sameAsNext = next && next.getAttribute('data-user-id') === user && nextDay === day
					&& toInt(next.getAttribute('data-date')) - date < 600

				m.classList.toggle('is-groupStart', !sameAsPrev)
				m.classList.toggle('is-groupEnd', !sameAsNext)
				prev = m
			})

			chat.msgsEl.querySelectorAll('.js-ussMsgrDay').forEach(d =>
			{
				if (!keep.has(d))
				{
					d.remove()
				}
			})
		}

		applySeen ()
		{
			const chat = this.chat
			if (!chat || !chat.msgsEl)
			{
				return
			}
			chat.msgsEl.querySelectorAll('.js-ussMsgrMsg.is-own').forEach(m =>
			{
				const seen = chat.seenDate > 0 && toInt(m.getAttribute('data-date')) <= chat.seenDate
				m.classList.toggle('is-seen', seen)
				const tick = m.querySelector('.js-ussMsgrTicks')
				if (tick)
				{
					tick.setAttribute('title', XF.phrase(seen ? 'uss_acc_messenger_seen' : 'uss_acc_messenger_sent'))
				}
			})
		}

		/**
		 * Puts server bubbles in place: replaces bubbles already shown (edits, reactions), appends new
		 * ones in date order, drops pending ones the server version now stands for.
		 */
		async placeBubbles (json, mode)
		{
			const chat = this.chat
			if (!chat || !chat.msgsEl || !json || !json.html)
			{
				return []
			}
			const s = chat.scrollEl
			const fromBottom = s ? s.scrollHeight - s.scrollTop : 0
			const wasAtBottom = chat.pinned || this.isAtBottom()

			// scrolled up (and not held on the unread marker): the first bubble in view stays where it
			// is when bubbles above it change height (edits, reactions) or arrive out of order
			let anchorId = 0
			let anchorTop = 0
			if (s && !wasAtBottom && mode !== 'before' && !(chat.anchorEl && chat.anchorEl.isConnected))
			{
				const boxTop = s.getBoundingClientRect().top
				const anchor = this.bubbles().find(b => b.getBoundingClientRect().bottom > boxTop)
				if (anchor)
				{
					anchorId = toInt(anchor.getAttribute('data-message-id'))
					anchorTop = anchor.getBoundingClientRect().top
				}
			}

			const replaced = []
			const nodes = await insertHtml(json.html, nodes =>
			{
				if (this.chat !== chat)
				{
					return
				}
				// older history goes above everything shown (the first day separator included, so it
				// stays in place for regroup())
				const top = chat.msgsEl.firstElementChild
				nodes.forEach(n =>
				{
					if (!n.matches || !n.matches('.js-ussMsgrMsg'))
					{
						return
					}
					const id = toInt(n.getAttribute('data-message-id'))
					const old = this.bubbleOf(id)
					if (old)
					{
						old.replaceWith(n)
						replaced.push(old)
						return
					}
					if (mode === 'before')
					{
						if (top)
						{
							top.before(n)
						}
						else
						{
							chat.msgsEl.append(n)
						}
						return
					}
					if (mode === 'ids')
					{
						return // a refresh of a bubble that is not shown: nothing to do
					}
					const pending = chat.msgsEl.querySelector('.js-ussMsgrMsg.is-pending')
					if (pending && toInt(n.getAttribute('data-user-id')) === this.me)
					{
						// pending -> sent in place, no fade: the bubble is already on screen
						pending.replaceWith(n)
						return
					}
					// arrival motion comes from the shared chat stylesheet (is-new), not fadeIn()
					this.appendInOrder(n)
				})
			})
			releaseRemoved(replaced)

			if (this.chat !== chat)
			{
				return nodes
			}

			this.regroup()
			if (mode === 'after')
			{
				this.touchRow(chat.id)
			}
			const meta = json.ussMsgr || {}
			if (meta.seenDate !== undefined)
			{
				chat.seenDate = Math.max(chat.seenDate, toInt(meta.seenDate))
			}
			this.applySeen()

			if (s)
			{
				if (mode === 'before')
				{
					// keep what the reader was looking at in place
					this.setScrollTop(chat, s.scrollHeight - fromBottom)
					this.rememberLayout(chat)
				}
				else if (wasAtBottom)
				{
					this.scrollToBottom()
				}
				else if (anchorId)
				{
					// a browser with scroll anchoring has already compensated: the delta is then 0
					const now = this.bubbleOf(anchorId)
					const delta = now ? now.getBoundingClientRect().top - anchorTop : 0
					if (Math.abs(delta) >= 1)
					{
						this.setScrollTop(chat, s.scrollTop + delta)
					}
					this.rememberLayout(chat)
				}
			}
			return nodes
		}

		/**
		 * Appends a live (new) bubble in date order.  Only the 'after' path calls this: history pages go
		 * above everything in placeBubbles() and never get here, so they never animate.
		 */
		appendInOrder (n)
		{
			markNew(n)
			const msgs = this.chat.msgsEl
			const date = toInt(n.getAttribute('data-date'))
			const id = toInt(n.getAttribute('data-message-id'))
			const later = Array.from(msgs.querySelectorAll('.js-ussMsgrMsg:not(.is-pending)')).find(m =>
			{
				const d = toInt(m.getAttribute('data-date'))
				return d > date || (d === date && toInt(m.getAttribute('data-message-id')) > id)
			})
			if (later)
			{
				later.before(n)
			}
			else
			{
				const pending = msgs.querySelector('.js-ussMsgrMsg.is-pending')
				if (pending)
				{
					pending.before(n)
				}
				else
				{
					msgs.append(n)
				}
			}
		}

		async loadOlder ()
		{
			const chat = this.chat
			if (!chat || chat.loadingOlder || !chat.hasOlder)
			{
				return
			}
			const first = this.bubbles()[0]
			if (!first)
			{
				return
			}
			chat.loadingOlder = true
			chat.olderEl?.classList.add('is-loading')
			try
			{
				const json = await quietGet(this.urlFor(this.cfg.messagesUrl, chat.id), {
					before_date: toInt(first.getAttribute('data-date')),
					before_id: toInt(first.getAttribute('data-message-id')),
				})
				if (!json || this.chat !== chat)
				{
					return
				}
				const meta = json.ussMsgr || {}
				chat.hasOlder = !!meta.hasOlder
				await this.placeBubbles(json, 'before')
			}
			finally
			{
				chat.loadingOlder = false
				if (chat.olderEl)
				{
					// the "load older" / "start of conversation" swap sits above the messages: keep the
					// distance from the bottom so what the reader sees does not move
					const s = this.chat === chat ? chat.scrollEl : null
					const fromBottom = s ? s.scrollHeight - s.scrollTop : 0
					chat.olderEl.classList.remove('is-loading')
					chat.olderEl.classList.toggle('is-start', !chat.hasOlder)
					if (s)
					{
						this.setScrollTop(chat, s.scrollHeight - fromBottom)
						this.rememberLayout(chat)
					}
				}
			}
		}

		/**
		 * Messages newer than the newest shown.  "read" only while the chat is visible at the bottom,
		 * which is what lets the server mark the conversation read.
		 */
		async fetchNew (own)
		{
			const chat = this.chat
			if (!chat || this.destroyed)
			{
				return
			}
			if (chat.fetchingNew)
			{
				chat.refetchNew = true
				return
			}
			chat.fetchingNew = true
			chat.refetchNew = false // this run queries from the last bubble anyway: a stale flag adds nothing
			try
			{
				for (let round = 0; round < 5 && this.chat === chat; round++)
				{
					const last = this.bubbles().pop()
					const visible = document.visibilityState === 'visible'
					const json = await quietGet(this.urlFor(this.cfg.messagesUrl, chat.id), {
						after_date: last ? toInt(last.getAttribute('data-date')) : 0,
						after_id: last ? toInt(last.getAttribute('data-message-id')) : 0,
						read: (visible && (chat.atBottom || own)) ? 1 : 0,
					})
					if (!json || this.chat !== chat)
					{
						break
					}
					chat.refetchTries = 0
					await this.placeBubbles(json, 'after')
					const meta = json.ussMsgr || {}
					if (visible)
					{
						this.markRowRead(chat.id)
					}
					if (!meta.hasNewer && !chat.refetchNew)
					{
						break
					}
					chat.refetchNew = false
				}
			}
			finally
			{
				chat.fetchingNew = false
				// a round asked for (own message from another device) that a failed request or the round cap
				// cut off: try again later, a few times at most
				if (chat.refetchNew && this.chat === chat && (chat.refetchTries = (chat.refetchTries || 0) + 1) <= 3)
				{
					this.scheduleFetchNew()
				}
				if (chat.idsLate && chat.idsLate.size && this.chat === chat)
				{
					const late = Array.from(chat.idsLate)
					chat.idsLate.clear()
					late.forEach(i => this.scheduleIds(i))
				}
				if (own && chat.sending === null)
				{
					// anything still pending did not come back (should not happen): drop it
					chat.msgsEl?.querySelectorAll('.js-ussMsgrMsg.is-pending:not(.is-sendingNow)').forEach(p => p.remove())
				}
			}
		}

		scheduleFetchNew ()
		{
			const chat = this.chat
			if (!chat || chat.fetchTimer)
			{
				return
			}
			chat.fetchTimer = this.later(() =>
			{
				chat.fetchTimer = null
				if (this.chat === chat)
				{
					this.fetchNew(false)
				}
			}, jitter())
		}

		scheduleIds (id)
		{
			const chat = this.chat
			if (!chat)
			{
				return
			}
			if (!chat.inner)
			{
				// the pane is still loading: refreshed once it is mounted
				if (toInt(id))
				{
					chat.missedIds = chat.missedIds || new Set()
					chat.missedIds.add(toInt(id))
				}
				return
			}
			if (!this.bubbleOf(id))
			{
				// fetchNew may be bringing it with a render from before this change
				if (chat.fetchingNew && chat.idsLate && toInt(id))
				{
					chat.idsLate.add(toInt(id))
				}
				return
			}
			chat.idsWanted.add(toInt(id))
			if (chat.idsTimer)
			{
				return
			}
			chat.idsTimer = this.later(async () =>
			{
				// idsTimer stays set until the answer is placed: ids wanted meanwhile wait in idsWanted for
				// the run below, so an older render never lands after a newer one
				if (this.chat !== chat)
				{
					chat.idsTimer = null
					return
				}
				const ids = Array.from(chat.idsWanted).slice(0, 20)
				ids.forEach(i => chat.idsWanted.delete(i))
				try
				{
					const json = await quietGet(this.urlFor(this.cfg.messagesUrl, chat.id), formOf(ids.map(i => ['ids[]', i])))
					if (json && this.chat === chat)
					{
						await this.placeBubbles(json, 'ids')
					}
				}
				finally
				{
					chat.idsTimer = null
				}
				if (chat.idsWanted.size && this.chat === chat)
				{
					this.scheduleIds(Array.from(chat.idsWanted)[0])
				}
			}, COALESCE_MS + jitter())
		}

		// ############################## composer ##############################

		setupComposer (chat)
		{
			const form = chat.form
			const on = (type, fn, opts) =>
			{
				form.addEventListener(type, fn, opts)
				chat.offs.push(() => form.removeEventListener(type, fn, opts))
			}

			const enterBox = form.querySelector('.js-ussMsgrEnterSend')
			if (enterBox)
			{
				let stored = null
				try
				{
					stored = window.localStorage.getItem('ussAccMsgrEnterSend')
				}
				catch (e)
				{
					stored = null
				}
				if (stored === '0' || stored === '1')
				{
					enterBox.checked = stored === '1'
				}
				on('change', e =>
				{
					if (e.target === enterBox)
					{
						try
						{
							window.localStorage.setItem('ussAccMsgrEnterSend', enterBox.checked ? '1' : '0')
						}
						catch (err)
						{
							// ignore
						}
					}
				})
			}

			// Enter sends, Shift+Enter (or the box unticked) inserts a newline.  Capture phase on the
			// form: runs before the editor's own key handling on the element inside it.
			on('keydown', e =>
			{
				if (e.key !== 'Enter' || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey || e.isComposing || e.keyCode === 229)
				{
					return
				}
				if (!enterBox || !enterBox.checked)
				{
					return
				}
				const t = e.target
				const inEditor = t && t.closest && (t.closest('.fr-element') || (t.matches && t.matches('textarea')))
				if (!inEditor)
				{
					return
				}
				const ac = Array.from(document.querySelectorAll('.autoCompleteList'))
					.some(l => l.offsetParent !== null)
				if (ac)
				{
					return // Enter picks the mention / emoji suggestion
				}
				e.preventDefault()
				e.stopPropagation()
				// what XF.Editor does for Ctrl+Enter: XF.AjaxSubmit handles the event (the submit
				// listener below holds it until XF.AjaxSubmit exists)
				XF.trigger(form, 'submit')
			}, true)

			// XF.AjaxSubmit comes with the lazily loaded xf/form.js: a submit before it has bound (Enter or
			// the Send button right after the pane opened) would do nothing, or post the whole page and
			// leave the Messenger.  Hold it until the handler exists.
			on('submit', e =>
			{
				if (!chat.sendNative && !XF.Element.getHandler(form, 'ajax-submit'))
				{
					e.preventDefault()
					e.stopImmediatePropagation()
					this.queueSend(chat)
				}
			}, true)

			on('input', () => this.sendTyping())
			on('ajax-submit:before', e => this.onSendBefore(e))
			on('ajax-submit:always', () => this.onSendAlways())
			// not in chat.offs: a reply still in flight when this pane is replaced must be answered here
			// too, or XF follows its redirect to the classic conversation page
			form.addEventListener('ajax-submit:response', e => this.onSendResponse(e, chat))

			// the built composer's height, which uss_acc_messenger.less reserves while the next pane's
			// editor is being built (so the pinned messages do not jump): measured once Froala has its
			// box, and only while empty (a draft or attachments make it taller than a fresh composer)
			const measure = () => requestAnimationFrame(() =>
			{
				if (this.chat !== chat || !form.querySelector('.fr-box') || this.composerText(form)
					|| form.querySelector('.js-attachmentFiles > li'))
				{
					return
				}
				const h = Math.round(form.getBoundingClientRect().height)
				if (h > 0)
				{
					this.root.style.setProperty('--ussAccMsgr-composerH', h + 'px')
				}
			})
			// uss_acc_messenger.less holds the composer at its reserved height from the moment Froala adds its
			// box until this class: while XF builds the editor, the toolbar is in before the textarea is
			// hidden, and the composer would be ~45px taller for a frame (the pane shrinks, its scroll is
			// clamped and the newest message drops out of view until repin).  Fails open after 5 s
			const ready = () =>
			{
				if (!form.classList.contains('is-editorReady'))
				{
					form.classList.add('is-editorReady')
					measure()
				}
			}
			if (form.querySelector('.fr-box') && XF.getEditorInContainer && XF.getEditorInContainer(form))
			{
				ready()
			}
			else
			{
				on('editor:init', ready)
				setTimeout(ready, 5000)
			}
		}

		/**
		 * Submits the composer once XF.AjaxSubmit has bound.  If it never does (xf/form.js failed to
		 * load), the form is posted normally after SEND_WAIT_MS: leaving the Messenger beats a reply
		 * that can never be sent.
		 */
		queueSend (chat)
		{
			if (chat.sendQueued)
			{
				return
			}
			chat.sendQueued = true
			const started = Date.now()
			const tick = () =>
			{
				if (this.chat !== chat || !chat.form.isConnected)
				{
					chat.sendQueued = false
					return
				}
				if (XF.Element.getHandler(chat.form, 'ajax-submit'))
				{
					chat.sendQueued = false
					XF.trigger(chat.form, 'submit')
					return
				}
				if (Date.now() - started > SEND_WAIT_MS)
				{
					chat.sendQueued = false
					// fail open: the guard in setupComposer lets this one through to the browser
					chat.sendNative = true
					try
					{
						if (typeof chat.form.requestSubmit === 'function')
						{
							chat.form.requestSubmit()
						}
						else
						{
							chat.form.submit()
						}
					}
					catch (e)
					{
						chat.sendNative = false
					}
					return
				}
				this.later(tick, 50)
			}
			this.later(tick, 50)
		}

		composerText (form)
		{
			const editor = XF.getEditorInContainer(form)
			let text = ''
			try
			{
				if (editor && editor.ed)
				{
					if (editor.isBbCodeView && editor.isBbCodeView())
					{
						text = editor.ed.bbCode.getTextArea().value || ''
					}
					else
					{
						const doc = new DOMParser().parseFromString(editor.ed.html.get(), 'text/html')
						text = (doc.body && doc.body.innerText !== undefined ? doc.body.innerText : doc.body.textContent) || ''
					}
				}
				else if (editor && editor.nodeName === 'TEXTAREA')
				{
					text = editor.value || ''
				}
			}
			catch (e)
			{
				text = ''
			}
			return text.trim()
		}

		/** Smilies, images or embeds in the rich editor: content composerText()'s innerText cannot see. */
		composerHasMedia (form)
		{
			const editor = XF.getEditorInContainer(form)
			if (!editor)
			{
				return true // no editor found: cannot tell, the server decides as before
			}
			try
			{
				return !!(editor.ed && !(editor.isBbCodeView && editor.isBbCodeView())
					&& /<(img|iframe|video|audio)\b/i.test(editor.ed.html.get()))
			}
			catch (e)
			{
				return true // cannot tell: let the server decide, as before
			}
		}

		onSendBefore (e)
		{
			const chat = this.chat
			if (!chat || e.defaultPrevented || e.preventSubmit)
			{
				return
			}
			const text = this.composerText(chat.form)
			const hasFiles = !!chat.form.querySelector('.js-attachmentFiles > li')
			if (!text && !hasFiles && !this.composerHasMedia(chat.form))
			{
				// nothing to send (Enter or Send on an empty editor): no request, so no error overlay;
				// preventSubmit, not preventDefault, which would let the browser post the form itself
				e.preventSubmit = true
				try
				{
					const editor = XF.getEditorInContainer(chat.form)
					if (editor && editor.ed)
					{
						editor.ed.events.focus()
					}
				}
				catch (err)
				{
					// ignore
				}
				return
			}
			const tpl = this.root.querySelector('.js-ussMsgrPendingTpl')
			if (!tpl || !tpl.content || !chat.msgsEl)
			{
				return
			}
			if (!text && !hasFiles)
			{
				return // smilies / images only: sent without a pending bubble (it would have no text to show)
			}
			const pending = tpl.content.firstElementChild.cloneNode(true)
			pending.setAttribute('data-pending', String(++this.pendingSeq))
			pending.setAttribute('data-user-id', String(this.me))
			pending.setAttribute('data-date', String(Math.floor(Date.now() / 1000)))
			const day = this.bubbles().pop()
			pending.setAttribute('data-day', this.todayLabel(day))
			pending.classList.add('is-sendingNow')
			const body = pending.querySelector('.js-ussMsgrPendingText')
			if (body)
			{
				body.textContent = text || XF.phrase('uss_acc_messenger_sending')
			}
			// the pending bubble is this send's progress: no global action bar flash per message
			if (e.ajaxOptions)
			{
				e.ajaxOptions.global = false
			}
			chat.msgsEl.append(pending)
			chat.sending = pending
			this.regroup()
			this.scrollToBottom()
			this.updateJump()
			fadeIn(pending)
		}

		/** Day key for a pending bubble: today's label as the server would print it. */
		todayLabel (lastBubble)
		{
			const today = toInt((XF.config.time || {}).today)
			if (lastBubble && today && toInt(lastBubble.getAttribute('data-date')) >= today)
			{
				return lastBubble.getAttribute('data-day') || ''
			}
			return XF.phrase('uss_acc_messenger_today')
		}

		onSendResponse (e, chat)
		{
			const data = e.data
			const ok = data && !data.errors && !data.exception && !data.errorHtml && data.status === 'ok'
			if (this.chat !== chat)
			{
				const unsent = chat.unsent
				chat.unsent = null
				if (!ok)
				{
					// XF shows the error, but the composer holding this text has been replaced: keep the
					// text as the conversation's draft so it is there when the member comes back
					if (unsent)
					{
						XF.ajax('post', unsent.url, unsent.data, () => {}, { skipDefault: true, skipError: true, global: false })
					}
					return
				}
				// the pane this reply was sent from has been replaced (another chat, a reload, another
				// page): the reply is saved, so stay where the member is
				e.preventDefault()
				if (this.destroyed)
				{
					return // the Messenger has gone (SPA navigation): nothing to refresh
				}
				const open = this.chat
				if (open && open.inner && open.id === chat.id)
				{
					this.fetchNew(false)
				}
				else
				{
					this.queueRowRefresh(chat.id)
				}
				return
			}
			if (!ok)
			{
				this.dropPending(chat)
				return // XF shows the error and keeps the editor content
			}

			e.preventDefault() // no redirect to the classic conversation page

			XF.clearEditorContent(chat.form)
			XF.trigger(chat.form, XF.customEvent('preview:hide'))
			XF.trigger(chat.form, 'attachment-manager:reset')

			const pending = chat.sending
			chat.sending = null
			if (pending)
			{
				pending.classList.remove('is-sendingNow')
			}
			chat.atBottom = true
			chat.pinned = true
			this.fetchNew(true) // also moves this conversation's row to the top (touchRow)
		}

		onSendAlways ()
		{
			const chat = this.chat
			if (chat && chat.sending)
			{
				// the request failed before a response (network, timeout): XF already told the user
				this.dropPending(chat)
			}
		}

		dropPending (chat)
		{
			if (chat.sending)
			{
				chat.sending.remove()
				chat.sending = null
				this.regroup()
			}
		}

		sendTyping ()
		{
			const chat = this.chat
			const rt = rtApi()
			if (!chat || !rt || !chat.channel || rtLive().typing === false)
			{
				return
			}
			try
			{
				// realtime.js throttles per channel and drops it for a channel it has not subscribed
				rt.publishTyping(chat.channel)
			}
			catch (e)
			{
				// ignore
			}
		}

		// ############################## realtime events ##############################

		onDm (data, meta)
		{
			if (!data)
			{
				return
			}
			const id = this.channelId(meta, data)
			if (!id)
			{
				return
			}
			const author = toInt(data.user_id)
			this.clearTyping(id, author)

			const chat = this.chat
			if (!chat || chat.id !== id || !this.rowOf(id))
			{
				this.queueRowRefresh(id)
			}
			if (!chat || chat.id !== id)
			{
				return
			}
			if (!chat.inner)
			{
				// the pane is still loading: its render may predate this message, so fetch once it is mounted
				chat.missed = true
				return
			}
			if (this.bubbleOf(data.message_id))
			{
				return // already here (our own send fetched it)
			}
			if (author && author !== this.me)
			{
				this.markOnline(author, true)
			}
			if (author === this.me && chat.fetchingNew)
			{
				// the running fetch may have queried before this message committed (a send from another
				// device or tab has no onSendResponse refetch): have it run one more round
				chat.refetchNew = true
				return
			}
			if (document.visibilityState !== 'visible')
			{
				chat.pendingNew = true
				return
			}
			if (!chat.atBottom)
			{
				// the reader keeps their place: the jump button counts, and the row is refreshed from
				// the server because no fetch (touchRow) follows until they come back down
				if (author !== this.me)
				{
					chat.newCount++
					this.updateJump()
				}
				else
				{
					// own message from another device or tab: nothing to count, but it is still missing
					// here, so the way back to the bottom fetches it (jumpToBottom, onChatScroll)
					chat.pendingNew = true
				}
				this.queueRowRefresh(id)
				return
			}
			this.scheduleFetchNew()
		}

		onDmNew (data)
		{
			const id = data ? toInt(data.conversation_id) : 0
			if (!id)
			{
				return
			}
			// the open chat's row follows its bubbles locally (touchRow), and onDm refreshes it when no
			// fetch follows; only without its dm events (no subscription) does dm_new refresh it
			const chat = this.chat
			if (chat && chat.inner && chat.id === id && this.rowOf(id) && this.isSubscribed(chat))
			{
				return
			}
			this.queueRowRefresh(id)
		}

		onDmEdit (data, meta)
		{
			if (!data)
			{
				return
			}
			const id = this.channelId(meta, data)
			const chat = this.chat
			if (chat && chat.id === id)
			{
				this.scheduleIds(data.message_id)
			}
			const row = this.rowOf(id)
			if (row && toInt(row.getAttribute('data-last-id')) === toInt(data.message_id))
			{
				this.queueRowRefresh(id)
			}
		}

		onReact (data, meta)
		{
			if (!data || data.content_type !== 'conversation_message')
			{
				return
			}
			const id = this.channelId(meta, data)
			const chat = this.chat
			if (chat && chat.id === id && id)
			{
				this.scheduleIds(data.content_id)
			}
		}

		onDmRead (data, meta)
		{
			if (!data)
			{
				return
			}
			const id = this.channelId(meta, data)
			const chat = this.chat
			const user = toInt(data.user_id)
			if (!chat || chat.id !== id || !user || user === this.me)
			{
				return
			}
			this.markOnline(user, true)
			const date = toInt(data.last_read_date)
			if (date > chat.seenDate)
			{
				chat.seenDate = date
				this.applySeen()
			}
		}

		onTyping (data, meta)
		{
			// identity only from Centrifugo's trusted connection info, never from the data
			if (!data || data.t !== 'typing' || !meta || !meta.info || rtLive().typing === false)
			{
				return
			}
			const info = meta.info
			const user = toInt(info.u)
			if (!user || user === this.me)
			{
				return
			}
			const id = this.channelId(meta, null)
			if (!id)
			{
				return
			}
			let map = this.typing.get(id)
			if (!map)
			{
				map = new Map()
				this.typing.set(id, map)
			}
			map.set(user, { n: String(info.n || ''), until: Date.now() + TYPING_SHOW_MS })
			if (!info.h)
			{
				this.markOnline(user, true)
			}
			this.renderTyping()
			this.renderRowTyping()
			this.scheduleTypingExpiry()
		}

		clearTyping (id, user)
		{
			const map = this.typing.get(id)
			if (map && map.delete(user))
			{
				this.renderTyping()
				this.renderRowTyping()
			}
		}

		scheduleTypingExpiry ()
		{
			if (this.typingTimer)
			{
				return
			}
			this.typingTimer = this.later(() =>
			{
				this.typingTimer = null
				const now = Date.now()
				let left = false
				for (const [id, map] of this.typing)
				{
					for (const [u, v] of map)
					{
						if (v.until <= now)
						{
							map.delete(u)
						}
					}
					if (!map.size)
					{
						this.typing.delete(id)
					}
					else
					{
						left = true
					}
				}
				this.renderTyping()
				this.renderRowTyping()
				if (left)
				{
					this.scheduleTypingExpiry()
				}
			}, 1000)
		}

		typingText (id)
		{
			const map = this.typing.get(id)
			if (!map || !map.size)
			{
				return ''
			}
			const names = Array.from(map.values()).map(v => v.n).filter(Boolean)
			if (names.length === 1)
			{
				return XF.phrase('uss_acc_messenger_x_is_typing', { '{name}': names[0] })
			}
			return XF.phrase('uss_acc_messenger_several_typing')
		}

		renderTyping ()
		{
			const chat = this.chat
			if (!chat || !chat.typingEl)
			{
				return
			}
			const text = this.typingText(chat.id)
			chat.typingEl.textContent = text
			chat.typingEl.hidden = !text
			if (chat.subEl)
			{
				chat.subEl.hidden = !!text
			}
		}

		renderRowTyping ()
		{
			if (!this.listEl)
			{
				return
			}
			this.root.querySelectorAll('.js-ussMsgrRow').forEach(row =>
			{
				const id = toInt(row.getAttribute('data-conversation-id'))
				const el = row.querySelector('.js-ussMsgrRowTyping')
				const snippet = row.querySelector('.js-ussMsgrRowSnippet')
				if (!el)
				{
					return
				}
				const text = this.typingText(id)
				el.textContent = text
				el.hidden = !text
				if (snippet)
				{
					snippet.hidden = !!text
				}
			})
		}

		async refreshPresence ()
		{
			const chat = this.chat
			const rt = rtApi()
			if (!chat || !rt || !chat.channel || rtLive().presence === false || document.visibilityState !== 'visible')
			{
				return
			}
			try
			{
				if (!rt.isConnected())
				{
					return
				}
				const list = await rt.presence(chat.channel)
				if (this.chat !== chat || !Array.isArray(list))
				{
					return
				}
				// h: the member hides their online status (connection info)
				const here = new Set(list.filter(p => p && !p.h).map(p => toInt(p.u)).filter(u => u && u !== this.me))
				// a peer seen live (here, or by a message / read / typing event) who has left is offline
				// now; peers only the server's render marked online keep that (they may be on the forum
				// without this conversation open)
				for (const u of chat.presenceKnown)
				{
					if (!here.has(u))
					{
						this.markOnline(u, false)
					}
				}
				here.forEach(u => this.markOnline(u, true))
			}
			catch (e)
			{
				// presence disabled on the namespace, or not subscribed yet: keep the server's state
			}
		}

		markOnline (userId, online)
		{
			const chat = this.chat
			userId = toInt(userId)
			if (!chat || !chat.inner || !userId)
			{
				return
			}
			if (online)
			{
				chat.presenceKnown.add(userId)
			}
			else
			{
				chat.presenceKnown.delete(userId)
			}
			chat.inner.querySelectorAll(`.js-ussMsgrPeer[data-user-id="${ userId }"]`).forEach(el =>
			{
				el.classList.toggle('is-online', online)
			})
		}

		// ############################## overlays ##############################

		/**
		 * An overlay form launched from the Messenger finished.  Returns true when handled here (the
		 * redirect to the classic page is then skipped).
		 */
		onOverlayDone (action, data)
		{
			switch (action.type)
			{
				case 'add':
				{
					const id = this.conversationIdFromRedirect(data.redirect)
					if (!id)
					{
						return false
					}
					this.queueRowRefresh(id)
					this.openChat(id, { push: true, fromList: !this.chat })
					return true
				}

				case 'edit-message':
					if (this.chat && action.messageId)
					{
						this.scheduleIds(action.messageId)
						return true
					}
					return false

				case 'leave':
				{
					const id = action.conversationId
					const row = this.rowOf(id)
					if (row)
					{
						row.remove()
						releaseRemoved([row])
					}
					if (this.chat && this.chat.id === id)
					{
						this.closeChat({ push: true })
					}
					return true
				}

				case 'conversation':
				{
					// title edit, invite: reload the pane and the row
					const id = action.conversationId
					if (!id)
					{
						return false
					}
					this.queueRowRefresh(id)
					if (this.chat && this.chat.id === id)
					{
						const keep = this.chat.id
						this.unmountChat()
						this.chat = null
						this.openChat(keep, { push: false })
					}
					return true
				}
			}
			return false
		}

		conversationIdFromRedirect (redirect)
		{
			const url = absUrl(redirect)
			if (!url)
			{
				return 0
			}
			// direct-messages/<title>.<id>/ or direct-messages/<id>/ (route format :int<conversation_id,title>)
			const m = /(?:^|[./])(\d+)\/?$/.exec(url.pathname) || /(?:^|[./?])(\d+)\/?$/.exec(url.search)
			return m ? toInt(m[1]) : 0
		}
	}

	XF.UssAcc.Messenger = XF.Element.newHandler({
		options: {
			ussMsgr: {},
			cursorDate: 0,
			cursorId: 0,
			hasMore: false,
		},

		init ()
		{
			if (current && current.root !== this.target)
			{
				current.destroy()
			}
			try
			{
				this.messenger = new Messenger(this.target, this.options)
				this.messenger.init()
			}
			catch (e)
			{
				console.error('USS Accelerator Messenger:', e)
			}
		},
	})

	XF.Element.register('uss-acc-messenger', 'XF.UssAcc.Messenger')
})(window, document)
