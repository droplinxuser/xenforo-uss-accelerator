/**
 * USS Accelerator, Feature B: SPA navigation for XenForo 2.3 (XF.UssAcc.Spa).
 *
 * A same-site link click (or a GET form submit) fetches "<url>?_ussSpa=1" (plain fetch, same-origin
 * credentials, no X-Requested-With, no _xfToken, no purpose header).  The server answers with XF's
 * JSON page structure whose html.content is the PAGE_CONTAINER .p-body-inner region (minus notices)
 * plus a `uss` block with the page chrome data.  The region is swapped through XF.setupHtmlInsert,
 * so CSS, JS, inline scripts and jsState go through XenForo's normal loader.
 *
 * Theme mode (uss.mode = "theme", DESIGN.md C2 "Style auto-adaptation" item 5): for a style whose own
 * PAGE_CONTAINER changes the body region, html.content is the style's own full page.  The client cuts
 * the ussAccSpaRegion region (XF.config.ussAcc.spaRegion, first line, default .p-body-inner; further
 * lines are extra elements swapped whole), the title, the head tags, the navigation and the
 * quick-search row out of it and then swaps exactly like a frame.  A selector found in only one of
 * the two pages makes that navigation a normal page load.
 *
 * Every failure (unexpected status, non-JSON, unexpected shape, other user / style / language /
 * asset revision, exception, timeout) falls back to a normal navigation, so the worst case is the
 * page load the click would have caused anyway.  Error pages (404, 403 ...) are shown in place, a
 * 502 / 504 is retried once, and a network failure while offline keeps the page with a notice.
 *
 * Warm fetches (DESIGN.md B2 item 1 as amended by B3 item 2): members on mousedown / touchstart
 * only, guests (when the SPA handles guests) also on a 75 ms hover.  A member warm fetch IS the
 * navigation request (no prefetch marker exists or is honoured), so the server marks the thread and
 * its alerts read exactly as for the click that nearly always follows.
 *
 * Events on document (each also carries its data as event.detail):
 *  - uss-acc:start      {url, mode, popstate}, cancelable: preventDefault() or detail.url = null
 *                       makes this navigation a normal page load
 *  - uss-acc:cleanup    {url, nodes}  old frame nodes, just before they are removed
 *  - uss-acc:loaded     {url, nodes}  new frame nodes inserted and activated
 *  - uss-acc:navigated  {url, title, template, cold, popstate, fromCache, adSlots, uss}, also once
 *                       for the first (cold) page load with cold: true
 * XF.UssAcc.Spa.onPage(target, type, fn) adds a listener for the current page only: it still gets
 * the next uss-acc:cleanup and is removed right after it.
 * XF.UssAcc.Spa.replaceUrl(url) changes the address bar of the page on screen (realtime URL follow)
 * and keeps the SPA's own idea of the current URL, scroll position and anchor in step.
 * XF.UssAcc.Spa.setCurrentUrl(url) is called after the page pushes its own XF.History entry (the
 * Messenger's messenger/<id>/).  XF.UssAcc.Spa.go(url) navigates as a click would.
 * XF.UssAcc.destroyEditors(root) and XF.UssAcc.releaseRemoved(nodes) are shared with the Messenger.
 */
((window, document) =>
{
	'use strict'

	if (!window.XF || !XF.History)
	{
		return
	}

	XF.UssAcc = XF.UssAcc || {}

	// ################################ shared teardown helpers ################################

	const selfAndDescendants = (node, selector) =>
	{
		if (!node || node.nodeType !== 1)
		{
			return []
		}

		const found = Array.from(node.querySelectorAll(selector))
		if (node.matches(selector))
		{
			found.unshift(node)
		}

		return found
	}

	/** An element's XF handler without XF.Element.getHandler(), which initialises missing ones. */
	const handlerOf = (el, id) =>
	{
		const handlers = XF.DataStore.get(el, 'xf-element-handlers')
		return handlers ? handlers[id] || null : null
	}

	/**
	 * XF handlers that bind listeners on window, document or body and never remove them (a full page
	 * load ends them with the page): per handler id, the methods whose XF.on() calls on those targets
	 * are recorded on the instance (ussAccGlobals), so releaseGlobals() removes exactly these once the
	 * instance's page is gone.  Removing everything bound since the last navigation instead would
	 * also drop XF's own one-off and singleton listeners.
	 * - XF.Draft (action.js:656) also starts its autosave interval without keeping the id: that id
	 *   is recorded as well (ussAccIntervals);
	 * - XF.HScroller: window resize and body xf:layout (core_handlers.js:2419-2422);
	 * - XF.SelectToQuote: document selectionchange (message.js:852);
	 * - XF.MultiQuote: a delegated document click (message.js:627);
	 * - XF.Lightbox: document xf:reinit and a delegated closer click (lightbox.js:38-43);
	 * - XF.Editor: window resize (watchEditorHeight) and document mousedown / keydown
	 *   (XF.EditorHelpers.setupBlurSelectionWatcher, called from editorInit once Froala is up); only
	 *   these two are recorded, not all of editorInit, whose editor:init event runs other add-ons' code.
	 */
	const TRACKED_HANDLERS = {
		'draft': ['init'],
		'h-scroller': ['init'],
		'select-to-quote': ['init'],
		'multi-quote': ['init'],
		'lightbox': ['init'],
		'editor': ['watchEditorHeight'],
	}
	const TRACKED_SELECTOR = Object.keys(TRACKED_HANDLERS).map(id => '[data-xf-init~="' + id + '"]').join(', ')

	const isGlobalTarget = element => element === window || element === document || element === document.body

	/**
	 * Runs fn with XF.on (and, for intervals, window.setInterval) wrapped, recording on `owner` the
	 * listeners bound on window / document / body and the intervals started.  Both are put back
	 * however fn ends; calls nest last-in first-out.
	 */
	const recordGlobals = (owner, fn, thisArg, args, intervals) =>
	{
		if (typeof fn !== 'function')
		{
			return undefined // a method this XF version does not have
		}

		const on = XF.on
		const startInterval = window.setInterval
		const globals = owner.ussAccGlobals || (owner.ussAccGlobals = [])

		XF.on = function (element, events, listener, options)
		{
			if (isGlobalTarget(element) && typeof events === 'string' && typeof listener === 'function')
			{
				globals.push({ element, events, listener, options })
			}
			return on.apply(this, arguments)
		}
		if (intervals)
		{
			window.setInterval = function ()
			{
				const id = startInterval.apply(window, arguments)
				;(owner.ussAccIntervals || (owner.ussAccIntervals = [])).push(id)
				return id
			}
		}

		try
		{
			return fn.apply(thisArg, args)
		}
		finally
		{
			XF.on = on
			if (intervals)
			{
				window.setInterval = startInterval
			}
		}
	}

	/** Removes the window / document / body listeners and intervals recorded on a handler. */
	const releaseGlobals = handler =>
	{
		const globals = handler.ussAccGlobals
		if (globals && globals.length)
		{
			handler.ussAccGlobals = []
			globals.forEach(entry =>
			{
				entry.events.split(' ').forEach(name =>
				{
					if (!name)
					{
						return
					}
					try
					{
						XF.off(entry.element, name, entry.listener, entry.options || false)
					}
					catch (e)
					{
						// ignore
					}
				})
			})
		}

		const intervals = handler.ussAccIntervals
		if (intervals && intervals.length)
		{
			handler.ussAccIntervals = []
			intervals.forEach(id => clearInterval(id))
		}
	}

	/**
	 * Wraps the TRACKED_HANDLERS methods through XF.Element.extend() (XF's own handler extension:
	 * applied when a lazily loaded handler registers, so before any of its instances exist).  Loaded
	 * with the page, this script runs before XF activates it (XF.ready); an instance created before
	 * it ran is only not tracked, as before.
	 */
	const trackHandlerGlobals = () =>
	{
		if (XF.UssAcc.globalsTracked || !XF.Element || typeof XF.Element.extend !== 'function')
		{
			return
		}
		XF.UssAcc.globalsTracked = true

		Object.keys(TRACKED_HANDLERS).forEach(id =>
		{
			const extension = { __backup: {} }
			TRACKED_HANDLERS[id].forEach(method =>
			{
				const alias = 'ussAccUntracked_' + method
				extension.__backup[method] = alias
				extension[method] = function (...args)
				{
					return recordGlobals(this, this[alias], this, args, id === 'draft')
				}
			})

			if (id === 'editor')
			{
				// setupBlurSelectionWatcher is a shared helper called with the Froala instance: it is
				// recorded on this handler only while this handler's editorInit() runs
				extension.__backup.editorInit = 'ussAccUntracked_editorInit'
				extension.editorInit = function (...args)
				{
					const helpers = XF.EditorHelpers
					const watcher = helpers ? helpers.setupBlurSelectionWatcher : null
					if (typeof watcher !== 'function')
					{
						return this.ussAccUntracked_editorInit(...args)
					}

					const handler = this
					helpers.setupBlurSelectionWatcher = function (...watcherArgs)
					{
						return recordGlobals(handler, watcher, this, watcherArgs, false)
					}
					try
					{
						return this.ussAccUntracked_editorInit(...args)
					}
					finally
					{
						helpers.setupBlurSelectionWatcher = watcher
					}
				}
			}

			try
			{
				XF.Element.extend(id, extension)
			}
			catch (e)
			{
				console.error('USS Accelerator SPA:', e)
			}
		})
	}

	/**
	 * Disarms the XF handlers of a page being removed that stay reachable after it is gone:
	 * - XF.Draft autosaves on an interval that is never cleared (action.js:656): its target becomes
	 *   a stub form that refuses saves and save completions, so it neither posts the old content nor
	 *   keeps the old form (and through it the old page) alive, and the interval is cleared when
	 *   trackHandlerGlobals() recorded it;
	 * - XF.MultiQuote binds a delegated click on document per instance (message.js:627): a removed
	 *   instance would still toggle each "+ Quote" click, cancelling the live instance's toggle;
	 * - XF.SelectToQuote listens to selectionchange on document (message.js:852);
	 * - Siropu Shoutbox (a third-party add-on, often a home page widget) never clears its refresh
	 *   interval, its window resize listener or its 500 ms adjustContentHeight() timer, which reads
	 *   target.querySelector('.siropuShoutboxShouts').offsetHeight: once releaseRemoved() has emptied
	 *   the old page that is null and throws on every later call;
	 * - XF.TokenInput (Tagify, tags and labels fields) polls its original input every 500 ms and
	 *   calls destroy() once that input has no parent: after releaseRemoved()'s cut() its wrapper has
	 *   no parent either, so destroy() throws before it clears the poll, which then throws twice a
	 *   second for the rest of the visit.  It is destroyed here, while the old subtree is intact;
	 * - the window / document / body listeners (and the draft interval) recorded by
	 *   trackHandlerGlobals() are removed.
	 */
	const retireHandlers = roots =>
	{
		roots.forEach(root =>
		{
			selfAndDescendants(root, '[data-xf-init~="token-input"]').forEach(input =>
			{
				// Tagify keeps itself on the original input and deletes that reference in destroy()
				const tagify = input.__tagify
				if (!tagify)
				{
					return
				}
				const handler = handlerOf(input, 'token-input')
				if (handler)
				{
					clearTimeout(handler.loadTimer)
					if (handler.abortController && typeof handler.abortController.abort === 'function')
					{
						handler.abortController.abort()
					}
				}
				try
				{
					// first, in case destroy() throws on a half-built instance
					clearInterval(tagify.listeners.main.originalInputValueObserverInterval)
				}
				catch (e)
				{
					// ignore
				}
				try
				{
					tagify.destroy()
				}
				catch (e)
				{
					// already half torn down
				}
			})

			selfAndDescendants(root, TRACKED_SELECTOR).forEach(el =>
			{
				Object.keys(TRACKED_HANDLERS).forEach(id =>
				{
					const handler = handlerOf(el, id)
					if (handler)
					{
						releaseGlobals(handler)
					}
				})
			})

			selfAndDescendants(root, '[data-xf-init~="draft"]').forEach(form =>
			{
				const draft = handlerOf(form, 'draft')
				if (draft && draft.target === form)
				{
					const stub = document.createElement('form')
					stub.addEventListener('draft:beforesave', e => e.preventDefault())
					stub.addEventListener('draft:complete', e => e.preventDefault())
					draft.target = stub
				}
			})

			selfAndDescendants(root, '[data-xf-init~="multi-quote"]').forEach(el =>
			{
				const handler = handlerOf(el, 'multi-quote')
				if (handler)
				{
					handler.addToMultiQuote = () => {}
					handler.removeFromMultiQuote = () => {}
				}
			})

			selfAndDescendants(root, '[data-xf-init~="select-to-quote"]').forEach(el =>
			{
				const handler = handlerOf(el, 'select-to-quote')
				if (handler)
				{
					handler.trigger = () => {}
				}
			})

			selfAndDescendants(root, '[data-xf-init~="siropu-shoutbox"]').forEach(el =>
			{
				const handler = handlerOf(el, 'siropu-shoutbox')
				if (handler)
				{
					if (typeof handler.stopRefreshInterval === 'function')
					{
						handler.stopRefreshInterval()
					}
					handler.refresh = () => {}
					handler.adjustContentHeight = () => {}
					handler.autoScroll = () => {}
				}
			})
		})
	}

	/**
	 * XF.Editor (Froala) binds about twenty window / document listeners per instance (events.$on)
	 * and removes them only in destroy() (XF's own reInit() calls it too): every editor in `root`
	 * that is going away is destroyed, or it leaks them and keeps its page alive.
	 */
	const destroyEditors = root =>
	{
		selfAndDescendants(root, '[data-xf-init~="editor"]').forEach(el =>
		{
			try
			{
				const handler = handlerOf(el, 'editor')
				const ed = handler ? handler.ed : null
				if (!ed || typeof ed.destroy !== 'function' || ed.destrying)
				{
					return
				}
				const active = document.activeElement
				if (active && ed.$box && ed.$box[0] && ed.$box[0].contains(active))
				{
					// the editor's blur handlers run first (XF's selection watcher stops tracking)
					active.blur()
				}
				ed.destroy()
				// Froala's destroy() leaves the XF.Editor wrapper's own window / document listeners
				releaseGlobals(handler)
			}
			catch (e)
			{
				// a half-initialised editor: nothing to release
			}
		})
	}

	/**
	 * For nodes already removed from the document (and never reused): disarms their handlers, drops
	 * XF.eventHandlers entries (core.js:405-444 keeps a strong reference to every element) and
	 * tooltip triggers inside them, then, when the browser is idle, detaches every descendant from
	 * its parent, so a handler that is still referenced elsewhere keeps only its own empty element
	 * instead of the whole old page.
	 */
	const releaseRemoved = nodes =>
	{
		const roots = Array.from(nodes || []).filter(node => node && node.nodeType === 1 && !node.isConnected)
		if (!roots.length)
		{
			return
		}

		retireHandlers(roots)

		const isRemoved = element => element instanceof Element && !element.isConnected
			&& roots.some(root => root === element || root.contains(element))

		const all = XF.eventHandlers
		if (all)
		{
			Object.keys(all).forEach(namespace =>
			{
				const events = all[namespace]
				Object.keys(events).forEach(eventName =>
				{
					const list = events[eventName]
					if (Array.isArray(list))
					{
						events[eventName] = list.filter(entry => !(entry && isRemoved(entry.element)))
					}
				})
			})
		}

		const triggers = XF.TooltipTrigger ? XF.TooltipTrigger.cache : null
		if (triggers)
		{
			Object.keys(triggers).forEach(id =>
			{
				const trigger = triggers[id]
				if (trigger && trigger.target && isRemoved(trigger.target))
				{
					try
					{
						if (trigger.tooltip && typeof trigger.tooltip.destroy === 'function')
						{
							trigger.tooltip.destroy()
						}
					}
					catch (e)
					{
						// ignore
					}
					delete triggers[id]
				}
			})
		}

		const cut = () =>
		{
			roots.forEach(root =>
			{
				if (root.isConnected)
				{
					return // put back by someone: not ours to empty
				}

				const descendants = root.querySelectorAll('*')
				for (let i = descendants.length - 1; i >= 0; i--)
				{
					descendants[i].replaceChildren()
				}
				root.replaceChildren()
			})
		}

		if (typeof window.requestIdleCallback === 'function')
		{
			window.requestIdleCallback(cut, { timeout: 3000 })
		}
		else
		{
			setTimeout(cut, 300)
		}
	}

	XF.UssAcc.destroyEditors = XF.UssAcc.destroyEditors || destroyEditors
	XF.UssAcc.releaseRemoved = XF.UssAcc.releaseRemoved || releaseRemoved
	trackHandlerGlobals()

	if (XF.UssAcc.Spa)
	{
		return
	}

	XF.UssAcc.Spa = (() =>
	{
		const PARAM = '_ussSpa'
		// DESIGN.md B3 item 3: a fragment fetched by a warm or a navigation is reused by a link click
		// for WARM_TTL, and by back / forward only for RESTORE_TTL; memory only, never Web Storage
		const WARM_TTL = 10000
		const RESTORE_TTL = 600000
		const CACHE_MAX_ENTRIES = 20
		const CACHE_MAX_CHARS = 4 * 1024 * 1024
		// frames that are never kept for back / forward (private, change often); XF 2.3 links direct
		// messages as direct-messages/ (routes.xml keeps conversations/ as the older prefix)
		const NO_CACHE_ROUTE = /^(?:conversations|direct-messages|messenger|account)(?:\/|$)/
		const WARM_MAX_IN_FLIGHT = 2
		const WARM_MAX_ENTRIES = 6
		const HOVER_DELAY = 75
		const TOUCH_HOLD = 60
		const PROGRESS_DELAY = 300
		const SAME_URL_WINDOW = 500
		const RETRY_MIN = 300
		const RETRY_MAX = 800
		const ANCHOR_THROTTLE = 1500 // WebKit limits history.replaceState() calls per 30 s
		// back / forward: how long the restored message / row is kept in place while the page settles
		const ANCHOR_HOLD = 5000
		// back / forward: positions of entries left by back / forward, kept in memory (see leaveEntry)
		const LEFT_POSITIONS_MAX = 50
		const MAX_REDIRECTS = 3
		const REQUEST_TIMEOUT = 20000
		// CSS / JS loading before the swap; XF.Loader never reports a failed css.php fetch
		// (core.js:5638-5677), so a failure only shows up as this timeout
		const RENDER_TIMEOUT = 6000
		// page scripts in the frame without async: how long inline code waits for them
		const BLOCKING_SCRIPT_WAIT = 5000
		// how long DOMContentLoaded / load listeners added by frame scripts run at once
		const LATE_LISTENER_WINDOW = 10000
		const FRAME_START = 'ussAcc:frame'
		const FRAME_END = '/ussAcc:frame'
		// theme mode: the standard body region, and the separators of the extra regions in html.content
		const DEFAULT_REGION = '.p-body-inner'
		const EXTRA_MARKER = /^ussAcc:extra:(\d+)$/
		const SCRIPT_PLACEHOLDER = /^ussAcc:script:(\d+)$/
		// same tokenisation as XF.scriptMatchRegex (core.js:2337)
		const SCRIPT_TAG = /<script([^>]*)>([\s\S]*?)<\/script>/gi
		const SCRIPT_SRC = /(?:^|\s)src\s*=/i
		const SCRIPT_TYPE = /(?:^|\s)type\s*=\s*("|'|)([^"' ;>]+)/i
		const JS_TYPE = /^(?:text\/javascript|text\/ecmascript|application\/javascript|application\/ecmascript|module)$/i
		const OPT_OUT = '[data-uss-spa="false"], [data-uss-spa="off"]'
		const AD_SLOT = '[data-uss-ad]'
		const PAGE_CSS = 'data-uss-page-css'

		// route prefixes (relative to the board root) that are never SPA navigations: auth, state
		// changes, the ACP, choosers that need a full reload, payments and non-page resources
		const ALWAYS_EXCLUDED = [
			'admin.php', 'install/', 'job.php', 'css.php',
			'login', 'logout', 'register', 'lost-password',
			'misc/style', 'misc/language', 'misc/cookies',
			'account/security', 'account/two-step', 'account/delete', 'account/connected-accounts',
			'connected-account', 'purchase',
			'attachments/', 'data/', 'internal_data/', 'uss-acc/',
		]
		// file downloads behind extensionless URLs (XFRM resources/x.1/download, XFMG media/x.1/full):
		// the request itself counts the download, so it must only ever be made once
		const ALWAYS_EXCLUDED_ROUTES = [
			/(?:^|\/)download(?:\/|$)/i,
			/^media\/[^/]+\/full(?:\/|$)/i,
		]
		const FILE_EXTENSION = /\.(?:jpe?g|png|gif|webp|avif|bmp|svg|ico|pdf|zip|rar|7z|gz|tgz|bz2|xz|tar|mp3|m4a|ogg|oga|wav|flac|mp4|m4v|webm|mov|avi|mkv|txt|csv|xml|json|rss|css|js|map|woff2?|ttf|otf|eot)$/i
		// _xfToken anywhere; t= only with XF's CSRF token value ("<time>,<hash>"), so search filters such
		// as t=post / t=thread stay SPA navigations
		const TOKEN_PARAM = /(?:^|[?&])(?:_xfToken=|t=\d+(?:,|%2C)[0-9a-f])/i
		const REGEX_META = /[\\^$*+?()[\]{}|]/
		// DESIGN.md B3 item 12: every head element PAGE_CONTAINER prints from the page's `head`
		// params and metadata macros (uss.headHtml is rendered from the same params)
		const HEAD_SELECTOR = [
			'link[rel="canonical"]', 'link[rel="alternate"]', 'link[rel="prev"]', 'link[rel="next"]',
			'meta[name="description"]', 'meta[name="robots"]', 'meta[name="referrer"]',
			'meta[property^="og:"]', 'meta[property^="twitter:"]', 'meta[name^="twitter:"]',
		].join(', ')

		let enabled = false
		let config = {}
		let basePath = '/'
		let excludePrefixes = []
		let excludeRegexes = []
		let navCount = 0
		let seq = 0
		let pageSeq = 0
		let activeRequest = null
		let currentUrl = ''
		let pageUrls = new Set() // the other URLs the page on screen took in place (setCurrentUrl)
		let currentSection = ''
		let originalRedirect = null
		let pageChangeFn // undefined: not compiled yet, null: none
		let lateDepth = 0
		let lateUninstall = null
		let lastStart = { url: '', time: 0 }
		let hoverTimer = null
		let hoverLink = null
		let touchTimer = null
		let anchorTimer = null
		let activeTransition = null
		let stopProgress = null
		let pageListeners = []
		let entryKey = '' // history.state.ussKey of the entry the page on screen belongs to
		let keySeq = 0
		const leftPositions = new Map()
		const cache = new Map()
		const warms = new Map()

		// ################################ helpers ################################

		const stripHash = url => String(url).split('#')[0]

		/** Ends the current task: scheduler.yield() where there is one (keeps priority), else a timeout. */
		const yieldToMain = () => (window.scheduler && typeof window.scheduler.yield === 'function')
			? window.scheduler.yield()
			: new Promise(resolve => setTimeout(resolve, 0))

		/** Runs fn after the next paint (a frame callback, then a task), so it reads a settled layout. */
		const afterPaint = fn => requestAnimationFrame(() => setTimeout(fn, 0))

		/**
		 * Moves keyboard / screen reader focus to el without scrolling.  An element that is not focusable
		 * gets tabindex -1 and data-uss-spa-focus (no focus ring after keyboard input, uss_acc_compat.less).
		 */
		const focusQuiet = el =>
		{
			if (!el)
			{
				return
			}
			if (!el.hasAttribute('tabindex') && !el.matches('a[href], button, input, select, textarea'))
			{
				el.setAttribute('tabindex', '-1')
				el.setAttribute('data-uss-spa-focus', '')
			}
			try
			{
				el.focus({ preventScroll: true })
			}
			catch (e)
			{
				// ignore
			}
		}

		/** The post (or other block) a hash target belongs to: where keyboard focus goes after a jump. */
		const focusTarget = anchor => anchor.closest('.message, .block-row, article') || anchor

		const toUrl = href =>
		{
			try
			{
				return new URL(href, window.location.href)
			}
			catch (e)
			{
				return null
			}
		}

		const safeDecode = value =>
		{
			try
			{
				return decodeURIComponent(value)
			}
			catch (e)
			{
				return value
			}
		}

		const stripParam = url => String(url).replace(
			new RegExp('([?&])' + PARAM + '=[^&#]*(&|(?=#)|$)'),
			(match, lead, tail) => (tail === '&' ? lead : '')
		)

		/** querySelector that answers null for an invalid (admin-written) selector. */
		const safeQuery = (root, selector) =>
		{
			try
			{
				return root.querySelector(selector)
			}
			catch (e)
			{
				return null
			}
		}

		/** ussAccSpaRegion: one selector per line; the first is the theme-mode body region. */
		const regionSelectors = () =>
		{
			const list = String(config.spaRegion || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean)
			return list.length ? list : [DEFAULT_REGION]
		}

		/** The page body: .p-body-inner, or the theme-mode region of a style that renamed it. */
		const pageBody = () => document.querySelector(DEFAULT_REGION) || safeQuery(document, regionSelectors()[0])

		const isThemeFrame = json => !!(json && json.uss && json.uss.mode === 'theme')

		/** ussAccSpaExclude, plus the built-in ALWAYS_EXCLUDED prefixes (excludePrefixes holds both). */
		const parseExcludes = text =>
		{
			excludePrefixes = ALWAYS_EXCLUDED.slice()
			excludeRegexes = []

			String(text || '').split(/\r?\n/).forEach(line =>
			{
				line = line.trim()
				if (!line)
				{
					return
				}

				// "/.../flags" with at least one regex metacharacter is a regular expression;
				// anything else ("/attachments/", "misc/contact") is a route prefix
				const match = line.match(/^\/(.+)\/([a-z]*)$/)
				if (match && REGEX_META.test(match[1]))
				{
					try
					{
						excludeRegexes.push(new RegExp(match[1], match[2].replace(/[gy]/g, '')))
					}
					catch (e)
					{
						console.warn('USS Accelerator: invalid SPA exclude pattern', line)
					}
					return
				}

				excludePrefixes.push(line.replace(/^\/+/, ''))
			})
		}

		/**
		 * Route path relative to the board root: "threads/a.1/" for friendly URLs,
		 * the first query segment for "index.php?threads/a.1/", null outside the board.
		 */
		const routeOf = url =>
		{
			const path = url.pathname
			if (path.indexOf(basePath) !== 0)
			{
				return (path + '/' === basePath) ? '' : null
			}

			let route = path.substring(basePath.length)
			if (route === 'index.php')
			{
				const first = url.search.replace(/^\?/, '').split('&')[0]
				route = first.indexOf('=') === -1 ? safeDecode(first) : ''
			}

			return route.replace(/^\/+/, '')
		}

		const isExcluded = (route, url) =>
		{
			for (const prefix of excludePrefixes)
			{
				if (prefix && route.indexOf(prefix) === 0)
				{
					return true
				}
			}
			for (const regex of ALWAYS_EXCLUDED_ROUTES)
			{
				if (regex.test(route))
				{
					return true
				}
			}

			const pathAndQuery = url.pathname + url.search
			for (const regex of excludeRegexes)
			{
				regex.lastIndex = 0
				if (regex.test(pathAndQuery))
				{
					return true
				}
			}

			return false
		}

		const canHandle = url =>
		{
			if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:'))
			{
				return false
			}
			if (url.origin !== window.location.origin)
			{
				return false
			}

			const route = routeOf(url)
			if (route === null)
			{
				return false
			}

			if (/\.php$/i.test(url.pathname) && url.pathname !== basePath + 'index.php')
			{
				return false
			}
			if (FILE_EXTENSION.test(url.pathname))
			{
				return false
			}
			if (TOKEN_PARAM.test(url.search))
			{
				return false
			}

			return !isExcluded(route, url)
		}

		const isHashOnlyChange = url => !!url.hash && stripHash(url.href) === stripHash(window.location.href)

		const isEligibleLink = link =>
		{
			const href = link.getAttribute('href') || ''
			if (!href || href.charAt(0) === '#' || /^\s*javascript:/i.test(href))
			{
				return false
			}

			const target = link.getAttribute('target')
			if (target && target !== '_self')
			{
				return false
			}
			if (link.hasAttribute('download'))
			{
				return false
			}

			const rel = (link.getAttribute('rel') || '').toLowerCase().split(/\s+/)
			if (rel.indexOf('external') !== -1)
			{
				return false
			}

			// data-uss-spa="false" on the link or an ancestor opts out (DESIGN.md B3 item 9)
			if (link.closest('[data-xf-click], [data-fancybox], .js-skipPwaNavIndicator, ' + OPT_OUT))
			{
				return false
			}

			// a lightbox image link belongs to XF.Lightbox only inside a lightbox container: XFMG keeps
			// js-lbImage on its grid thumbnails also when its lightbox is off (data-xf-init=""), where
			// the click is a plain link to the media page
			if (link.closest('.js-lbImage') && link.closest('[data-xf-init~="lightbox"]'))
			{
				return false
			}

			const editable = link.closest('[contenteditable]')
			if (editable && editable.getAttribute('contenteditable') !== 'false')
			{
				return false
			}

			return true
		}

		/**
		 * For a form with an XF.Draft handler: true when its content differs from what the handler
		 * last loaded or saved (lastActionContent, action.js:742-747), so a draft XF prefilled and
		 * left unchanged is not "typed input"; null when the form has no usable draft handler.
		 */
		const isDraftFormChanged = form =>
		{
			try
			{
				const draft = handlerOf(form, 'draft')
				if (!draft || typeof draft.getSaveData !== 'function' || typeof draft.lastActionContent !== 'string')
				{
					return null
				}

				return new URLSearchParams(draft.getSaveData()).toString() !== draft.lastActionContent
			}
			catch (e)
			{
				return null
			}
		}

		/**
		 * True when leaving would lose typed input: an editor with content or a changed field of a
		 * POST form in the page body.  Such clicks are left to the browser (and XF's own handlers).
		 * A draft form counts only when changed since its draft was loaded or saved.
		 */
		const isPageDirty = () =>
		{
			const scope = pageBody() || document.body
			if (!scope)
			{
				return false
			}

			const draftForms = []
			for (const form of scope.querySelectorAll('form[data-draft-url]'))
			{
				const changed = isDraftFormChanged(form)
				if (changed === true)
				{
					return true
				}
				if (changed === false)
				{
					draftForms.push(form)
				}
			}
			const inDraftForm = el => draftForms.some(form => form.contains(el))

			for (const editor of scope.querySelectorAll('.fr-element'))
			{
				if (inDraftForm(editor))
				{
					continue
				}
				if (editor.textContent.trim() !== '' || editor.querySelector('img, video, iframe'))
				{
					return true
				}
			}

			for (const form of scope.querySelectorAll('form'))
			{
				if ((form.getAttribute('method') || 'get').toLowerCase() !== 'post' || draftForms.indexOf(form) !== -1)
				{
					continue
				}

				for (const field of Array.from(form.elements))
				{
					if (!field.name || field.disabled)
					{
						continue
					}

					const isText = field.tagName === 'TEXTAREA'
						|| (field.tagName === 'INPUT' && /^(?:text|search|email|url|tel|number)$/.test(field.type))
					if (isText && field.value !== field.defaultValue)
					{
						return true
					}
				}
			}

			return false
		}

		/** Runs XF.Draft.triggerSave() (action.js:659) for every draft form in the page body. */
		const saveDrafts = () =>
		{
			const scope = pageBody() || document.body
			if (!scope)
			{
				return
			}

			scope.querySelectorAll('form[data-draft-url]').forEach(form =>
			{
				try
				{
					const draft = handlerOf(form, 'draft')
					if (draft && typeof draft.triggerSave === 'function')
					{
						draft.triggerSave()
					}
				}
				catch (e)
				{
					console.error('USS Accelerator SPA:', e)
				}
			})
		}

		const readCurrentSection = () =>
		{
			const link = document.querySelector('.p-nav-list .p-navEl.is-selected [data-nav-id]')
			return link ? (link.getAttribute('data-nav-id') || '') : ''
		}

		// ################################ events ################################

		/** XF_CustomEvent copies its options onto the event (core.js XF_CustomEvent); `detail` is the shared object. */
		const makeEvent = (type, detail) => XF.customEvent(type, XF.extendObject({}, detail, { detail }))

		/** Dispatches on document; a throwing listener is reported by the browser and never stops navigation. */
		const fire = (type, detail) =>
		{
			try
			{
				return XF.trigger(document, makeEvent(type, detail))
			}
			catch (e)
			{
				console.error('USS Accelerator SPA:', e)
				return true
			}
		}

		/**
		 * DESIGN.md B3 item 9: a listener for the current page only.  It is removed when the next SPA
		 * page replaces this one (just before uss-acc:cleanup), or by calling the returned function.
		 */
		const onPage = (target, type, fn) =>
		{
			if (!target || typeof type !== 'string' || typeof fn !== 'function')
			{
				return () => {}
			}

			XF.on(target, type, fn)
			const entry = [target, type, fn]
			pageListeners.push(entry)

			return () =>
			{
				const index = pageListeners.indexOf(entry)
				if (index !== -1)
				{
					pageListeners.splice(index, 1)
					XF.off(target, type, fn)
				}
			}
		}

		const removePageListeners = () =>
		{
			const list = pageListeners
			pageListeners = []
			list.forEach(([target, type, fn]) =>
			{
				try
				{
					XF.off(target, type, fn)
				}
				catch (e)
				{
					// ignore
				}
			})
		}

		// ################################ fragment cache ################################

		const isCacheableRoute = url =>
		{
			const parsed = toUrl(url)
			const route = parsed ? routeOf(parsed) : null
			return route !== null && !NO_CACHE_ROUTE.test(route)
		}

		const cacheGet = (key, maxAge) =>
		{
			const entry = cache.get(key)
			if (!entry)
			{
				return null
			}
			if (Date.now() - entry.time > RESTORE_TTL)
			{
				cache.delete(key)
				return null
			}

			return (Date.now() - entry.time <= maxAge) ? entry : null
		}

		const cacheSet = (key, json, size, time) =>
		{
			if (!isCacheableRoute(key))
			{
				return
			}

			cache.delete(key)
			cache.set(key, { json, time: time || Date.now(), size: Number(size) || 0 })

			let total = 0
			cache.forEach(entry => { total += entry.size })
			while (cache.size > CACHE_MAX_ENTRIES || (total > CACHE_MAX_CHARS && cache.size > 1))
			{
				const oldest = cache.keys().next().value
				total -= cache.get(oldest).size
				cache.delete(oldest)
			}
		}

		const clearCache = () =>
		{
			cache.clear()
			abortWarms(null)
			warms.clear()
		}

		// the add-on's own POSTs that change no page: the realtime token refresh, the live alert
		// render and the shoutbox sync (it only reads the room); the live post / direct-message
		// renders change a page only when the server answers mark_read (it marked the thread or conversation read)
		const READ_ONLY_POST = /(?:uss-acc\/(?:realtime-token|live\/alert)|(?:^|[/?])shouts\/sync)(?:[/?&]|$)/
		const LIVE_RENDER_POST = /uss-acc\/live\/(?:post|dm-message)(?:[/?&]|$)/

		/**
		 * A successful XF.ajax POST (quick reply, conversation reply, edit, reaction, draft save...)
		 * can change any page: frames fetched before it must not be shown again by back / forward or
		 * a quick re-click.  XF.ajax fires 'ajax:before-success' with the Request (core.js:1834), also
		 * for a non-2xx JSON reply (a failed validation), which changed nothing.  A live post or direct-
		 * message fetch only changes a page when the server says it marked something read (mark_read).
		 */
		const onAjaxSuccess = e =>
		{
			const request = e && e.request
			const method = request && typeof request.method === 'string' ? request.method.toUpperCase() : 'GET'
			if (method === 'GET' || method === 'HEAD')
			{
				return
			}
			// a failed validation: XF answers it with status "error", mostly as HTTP 200
			if ((e.response && !e.response.ok) || (e.data && e.data.status === 'error'))
			{
				return
			}

			const url = typeof request.url === 'string' ? request.url : ''
			if (READ_ONLY_POST.test(url) || (LIVE_RENDER_POST.test(url) && !(e.data && e.data.mark_read)))
			{
				return
			}

			clearCache()
		}

		// ################################ editor height hold ################################

		/*
		 * XF.activate() hides an editor's textarea and puts Froala's empty box before it at once, but
		 * Froala fills the box a frame or two later (editor:init). On a full load that happens before
		 * the first paint; after a swap the page paints in between: the reply box collapses for a frame
		 * (and the margin of what follows it collapses through its parent), then grows, and everything
		 * below it jumps. The new box is held at the height the same editor's box had at its last init
		 * (learnt from every editor:init, the full load included), else at the textarea's height, until
		 * its own editor:init.
		 */
		const EDITOR_HOLD_MAX = 3000
		const editorHeights = new Map()
		const editorHolds = new WeakMap()
		const editorKey = ta => ta.name + '|' + (ta.getAttribute('data-min-height') || '') + '|' + ta.parentElement.className + '|' + Math.round(ta.parentElement.clientWidth)

		const releaseEditorHold = box =>
		{
			if (editorHolds.has(box))
			{
				clearTimeout(editorHolds.get(box))
				editorHolds.delete(box)
				box.style.minHeight = ''
			}
		}

		document.addEventListener('editor:init', e =>
		{
			const ta = e.target
			const box = ta instanceof HTMLTextAreaElement && ta.parentElement ? ta.previousElementSibling : null
			if (!box)
			{
				return
			}
			requestAnimationFrame(() =>
			{
				releaseEditorHold(box)
				const body = box.querySelector('.fr-element')
				// a restored draft makes the box taller than the next empty one
				if (box.isConnected && body && !body.textContent.trim())
				{
					editorHeights.set(editorKey(ta), box.getBoundingClientRect().height)
				}
			})
		}, true)

		/**
		 * Before activation: the editors in `nodes` with the height each box will need. Returns the
		 * function that, after activation, holds the boxes Froala has put in place but not yet filled.
		 */
		const holdEditors = nodes =>
		{
			const found = []
			nodes.forEach(node =>
			{
				selfAndDescendants(node, 'textarea[data-xf-init~="editor"]').forEach(ta =>
				{
					if (ta.parentElement && !XF.toBoolean(ta.getAttribute('data-deferred')))
					{
						found.push([ta, ta.previousElementSibling, editorHeights.get(editorKey(ta)) || ta.getBoundingClientRect().height])
					}
				})
			})
			return () => found.forEach(([ta, before, height]) =>
			{
				const box = ta.previousElementSibling
				if (box && box !== before && height > 0 && !box.classList.contains('fr-box') && !editorHolds.has(box))
				{
					box.style.minHeight = height + 'px'
					editorHolds.set(box, setTimeout(() => releaseEditorHold(box), EDITOR_HOLD_MAX))
				}
			})
		}

		// ################################ navigation ################################

		const isHttp = url => !!url && (url.protocol === 'http:' || url.protocol === 'https:')

		/**
		 * A normal page load.  DESIGN.md B3 item 7: only http(s) URLs are ever loaded; anything else
		 * (javascript:, data:, a malformed redirect target) is dropped.
		 */
		const fullLoad = (url, mode) =>
		{
			const parsed = toUrl(stripParam(url))
			if (!isHttp(parsed))
			{
				console.warn('USS Accelerator SPA: ignored a non-http navigation target')
				return
			}

			const href = parsed.href
			if (stripHash(href) === stripHash(window.location.href) && href.indexOf('#') !== -1)
			{
				// assigning a URL that differs only in its hash would not load anything: reload at the
				// new hash, without the saved position (restoreOnLoad) that would override it
				try
				{
					window.history.replaceState(null, '', href)
				}
				catch (e)
				{
					// ignore
				}
				window.location.reload()
			}
			else if (mode === 'pop' || mode === 'replace')
			{
				window.location.replace(href)
			}
			else
			{
				window.location.assign(href)
			}
		}

		const sleep = (ms, signal) => new Promise((resolve, reject) =>
		{
			if (signal.aborted)
			{
				reject(new DOMException('Aborted', 'AbortError'))
				return
			}

			const timer = setTimeout(resolve, ms)
			signal.addEventListener('abort', () =>
			{
				clearTimeout(timer)
				reject(new DOMException('Aborted', 'AbortError'))
			}, { once: true })
		})

		/**
		 * One fetch.  Resolves to {json, status, size, finalUrl}, to {retry: true} for a 502 / 504,
		 * or to null when the reply is not an SPA frame (the caller then loads the page normally).
		 * 4xx JSON replies are frames too: Spa\Renderer frames XF's error pages (DESIGN.md B3 item 8).
		 */
		const requestOnce = async (url, abortController) =>
		{
			const requestUrl = url + (url.indexOf('?') === -1 ? '?' : '&') + PARAM + '=1'
			const timer = setTimeout(() => abortController.abort(), REQUEST_TIMEOUT)

			try
			{
				const response = await fetch(requestUrl, {
					method: 'GET',
					credentials: 'same-origin',
					headers: { Accept: 'application/json' },
					signal: abortController.signal,
				})

				const status = response.status
				if (status === 502 || status === 504)
				{
					try
					{
						if (response.body)
						{
							response.body.cancel()
						}
					}
					catch (e)
					{
						// ignore
					}
					return { retry: true }
				}

				const type = response.headers.get('Content-Type') || ''
				const isFrameStatus = status === 200 || (status >= 400 && status < 500)
				if (!isFrameStatus || type.indexOf('application/json') === -1)
				{
					// stop the transfer (a file or a full HTML page): the fallback loads it again
					abortController.abort()
					return null
				}

				const text = await response.text()
				let json = null
				try
				{
					json = JSON.parse(text)
				}
				catch (e)
				{
					return null
				}
				if (!json || typeof json !== 'object')
				{
					return null
				}

				return {
					json,
					status,
					size: text.length,
					finalUrl: (response.redirected && response.url) ? stripParam(response.url) : null,
				}
			}
			finally
			{
				clearTimeout(timer)
			}
		}

		/** DESIGN.md B3 item 8: one retry after 300-800 ms of jitter on a 502 / 504, then a normal load. */
		const request = async (url, abortController) =>
		{
			for (let attempt = 0; ; attempt++)
			{
				const result = await requestOnce(url, abortController)
				if (!result || !result.retry)
				{
					return result
				}
				if (attempt > 0)
				{
					return null
				}

				await sleep(RETRY_MIN + Math.random() * (RETRY_MAX - RETRY_MIN), abortController.signal)
			}
		}

		// ################################ warm fetches (intent) ################################

		const isConstrainedNetwork = () =>
		{
			const connection = navigator.connection
			return !!connection && (!!connection.saveData || /(?:^|-)2g$/.test(String(connection.effectiveType || '')))
		}

		/** A finished warm is dropped once older than WARM_TTL, or at once when it failed. */
		const isSpentWarm = entry => entry.done && (entry.failed || Date.now() - entry.time > WARM_TTL)

		const abortWarms = exceptKey =>
		{
			warms.forEach((warm, key) =>
			{
				if (key !== exceptKey && !warm.done)
				{
					warm.controller.abort()
					warms.delete(key)
				}
				else if (isSpentWarm(warm))
				{
					warms.delete(key)
				}
			})
		}

		/**
		 * Starts a warm fetch for a link the visitor is about to follow (DESIGN.md B2 item 1, B3 items
		 * 2-3).  At most WARM_MAX_IN_FLIGHT run at once (the oldest is aborted); a finished warm is
		 * kept for WARM_TTL and used by the click.  No header or parameter marks it as a prefetch.
		 */
		const warm = link =>
		{
			if (!enabled || isConstrainedNetwork() || XF.isRedirecting || !link || !isEligibleLink(link))
			{
				return
			}

			const reloadAfter = Number(config.reloadAfter || 0)
			if (reloadAfter > 0 && navCount >= reloadAfter)
			{
				return // the click becomes a full load: a warm would be a wasted render
			}

			const url = toUrl(typeof link.href === 'string' ? link.href : link.getAttribute('href'))
			if (!url || !canHandle(url) || isHashOnlyChange(url) || findSamePagePost(url))
			{
				return
			}

			const key = stripHash(url.href)
			const existing = warms.get(key)
			if (existing && isSpentWarm(existing))
			{
				warms.delete(key) // stale or failed: this hover / press may warm it again
			}
			if (key === currentUrl || warms.has(key) || cacheGet(key, WARM_TTL))
			{
				return
			}
			if (Number(XF.config.userId || 0) && isPageDirty())
			{
				return // the click will be a normal navigation (or no navigation): no member render
			}

			const inFlight = Array.from(warms.entries()).filter(([, entry]) => !entry.done)
			if (inFlight.length >= WARM_MAX_IN_FLIGHT)
			{
				inFlight[0][1].controller.abort()
				warms.delete(inFlight[0][0])
			}

			const controller = new AbortController()
			const entry = { controller, time: Date.now(), done: false, failed: false, promise: null }
			entry.promise = request(key, controller)
				.catch(error =>
				{
					// kept, not swallowed: a click that takes this warm handles it like its own
					// request's error (offline notice, DESIGN.md B3 item 8)
					entry.failed = true
					return { error }
				})
				.then(result =>
				{
					entry.done = true
					entry.time = Date.now()
					return result
				})
			warms.set(key, entry)

			while (warms.size > WARM_MAX_ENTRIES)
			{
				const oldest = warms.keys().next().value
				warms.get(oldest).controller.abort()
				warms.delete(oldest)
			}
		}

		/**
		 * The warm fetch for `key` (in flight, or finished less than WARM_TTL ago), used once.  The
		 * navigation's abort aborts it too.
		 */
		const takeWarm = (key, abortController) =>
		{
			const entry = warms.get(key)
			if (!entry)
			{
				return null
			}

			warms.delete(key)
			if (isSpentWarm(entry))
			{
				return null // the click makes its own request
			}

			abortController.signal.addEventListener('abort', () => entry.controller.abort(), { once: true })
			return entry.promise
		}

		// ################################ frame checks ################################

		const isRenderable = json =>
		{
			if (json && json.uss && json.uss.forceFull)
			{
				return false // the server asks for a normal page load (DESIGN.md B2 item 12)
			}
			if (!json || !json.html || typeof json.html.content !== 'string' || !json.uss || json.uss.v !== 1)
			{
				return false
			}
			if (json.status !== 'ok' && json.status !== 'error')
			{
				return false
			}

			const uss = json.uss
			if (Number(uss.userId || 0) !== Number(XF.config.userId || 0)
				|| (config.styleId && Number(uss.styleId) !== Number(config.styleId))
				|| (config.languageId && Number(uss.languageId) !== Number(config.languageId))
			)
			{
				clearCache() // another visitor, style or language: nothing kept is valid any more
				return false
			}

			// DESIGN.md B3 item 6: new JS or style revision since this page loaded
			if (config.av && uss.av && String(uss.av) !== String(config.av))
			{
				clearCache()
				return false
			}

			return true
		}

		const isErrorFrame = json => json.status === 'error' || Number(json.uss.error || 0) >= 400

		/**
		 * Resolves redirects and loads the frame.  Resolves to null when done (or superseded, or a
		 * target was dropped), or to the URL that must be loaded normally instead.
		 */
		const navigate = async (href, mode, abortController, token, options) =>
		{
			let url = href
			let json = null
			let fromCache = false
			let size = 0
			let fetchedAt = 0

			for (let hop = 0; ; hop++)
			{
				json = null
				fromCache = false
				let pending = null

				if (hop === 0 && !options.bypassCache)
				{
					const entry = cacheGet(stripHash(url), mode === 'pop' ? RESTORE_TTL : WARM_TTL)
					if (entry)
					{
						json = entry.json
						size = entry.size
						fetchedAt = entry.time
						fromCache = true
					}
					else if (mode !== 'pop')
					{
						pending = takeWarm(stripHash(url), abortController)
					}
				}

				if (!json)
				{
					const result = await (pending || request(stripHash(url), abortController))
					if (token !== seq)
					{
						return null
					}
					if (result && result.error)
					{
						throw result.error // a failed warm: go() handles it as its own request's error
					}
					if (!result || !result.json)
					{
						return url
					}

					json = result.json
					size = result.size
					fetchedAt = Date.now()

					if (result.finalUrl && stripHash(result.finalUrl) !== stripHash(url))
					{
						const parsed = toUrl(result.finalUrl)
						if (!isHttp(parsed))
						{
							return null
						}
						if (!canHandle(parsed))
						{
							return parsed.href
						}
						url = parsed.href
					}
				}

				if (json.status === 'ok' && json.redirect && !json.html)
				{
					// DESIGN.md B3 item 7: same origin and http(s) only; javascript: / data: are dropped
					const next = toUrl(String(json.redirect))
					if (!isHttp(next))
					{
						console.warn('USS Accelerator SPA: ignored a non-http redirect target')
						return null
					}
					if (hop >= MAX_REDIRECTS || !canHandle(next))
					{
						return next.href
					}

					url = next.href
					continue
				}

				break
			}

			if (!isRenderable(json))
			{
				return url
			}

			if (isThemeFrame(json) && !json.uss.themeRegion)
			{
				json = prepareThemeFrame(json)
				if (!json)
				{
					return url // the region is missing from the style's page: a normal load
				}
				size = json.html.content.length

				// the full-page parse is its own task: the swap that follows is a long one on a phone,
				// and input and the progress bar get a turn in between
				await yieldToMain()
				if (token !== seq)
				{
					return null
				}
			}

			const isError = isErrorFrame(json)
			if (!fromCache && !isError && json.status === 'ok')
			{
				cacheSet(stripHash(url), json, size, fetchedAt)
			}

			await render(json, url, mode, options, fromCache, token)

			return null
		}

		const isOfflineError = error => !!error && error.name !== 'AbortError'
			&& typeof navigator.onLine === 'boolean' && navigator.onLine === false

		const showOffline = () =>
		{
			try
			{
				XF.flashMessage(XF.phrase('uss_acc_offline'), 3000)
			}
			catch (e)
			{
				// ignore
			}
		}

		const go = (href, options) =>
		{
			options = options || {}
			let mode = options.mode || 'push'
			const fail = typeof options.onFail === 'function' ? options.onFail : (url => fullLoad(url, mode))

			if (!enabled)
			{
				fail(href)
				return Promise.resolve(false)
			}

			// the planned full load waits for the next link: back / forward stay SPA, so the entry's saved
			// scroll position is restored exactly (a full load of a popped entry starts without it)
			const reloadAfter = Number(config.reloadAfter || 0)
			if (reloadAfter > 0 && navCount >= reloadAfter && mode !== 'pop')
			{
				fail(href)
				return Promise.resolve(false)
			}

			// DESIGN.md B3 item 7: a repeat of the same URL within 500 ms is a double click / tap
			const key = stripHash(href)
			const now = Date.now()
			if (mode !== 'pop' && lastStart.url === key && now - lastStart.time < SAME_URL_WINDOW)
			{
				return Promise.resolve(false)
			}
			lastStart = { url: key, time: now }

			// the same URL again: replace the entry and fetch it fresh
			if (mode !== 'pop' && key === currentUrl)
			{
				mode = 'replace'
				options.bypassCache = true
			}

			const startDetail = { url: href, mode, popstate: mode === 'pop' }
			if (!fire('uss-acc:start', startDetail) || startDetail.url === null)
			{
				fail(href) // vetoed by a listener: a normal page load
				return Promise.resolve(false)
			}

			abortWarms(key)
			// a hover or touch-hold warm still waiting on its timer would fire after this navigation took
			// the press warm, and fetch the same frame a second time
			clearTimeout(hoverTimer)
			hoverTimer = null
			hoverLink = null
			clearTimeout(touchTimer)
			touchTimer = null
			if (activeRequest)
			{
				activeRequest.abort()
			}

			const abortController = new AbortController()
			activeRequest = abortController
			const token = ++seq

			// DESIGN.md B3 item 10: progress only when the navigation takes a while; one show / hide
			// pair, ended at once when a newer navigation or a back / forward supersedes this one (a
			// superseded navigation may settle only after its CSS loads, which would keep XF's
			// counted indicator on over the newer page)
			if (stopProgress)
			{
				stopProgress()
			}
			let progressShown = false
			const progressTimer = setTimeout(() =>
			{
				progressShown = true
				XF.trigger(document, 'xf:action-start')
			}, PROGRESS_DELAY)
			const endProgress = () =>
			{
				clearTimeout(progressTimer)
				if (progressShown)
				{
					progressShown = false
					XF.trigger(document, 'xf:action-stop')
				}
				if (stopProgress === endProgress)
				{
					stopProgress = null
				}
			}
			stopProgress = endProgress
			document.documentElement.setAttribute('aria-busy', 'true')

			return navigate(href, mode, abortController, token, options)
				.then(failUrl =>
				{
					if (failUrl && token === seq)
					{
						fail(failUrl)
						return false
					}

					return !failUrl
				})
				.catch(error =>
				{
					if (token !== seq)
					{
						return false // superseded by a newer navigation
					}

					if (isOfflineError(error))
					{
						showOffline() // DESIGN.md B3 item 8: keep the page, no reload while offline
						return false
					}

					console.error('USS Accelerator SPA:', error)
					fail(href)
					return false
				})
				.finally(() =>
				{
					endProgress()
					if (token === seq)
					{
						document.documentElement.removeAttribute('aria-busy')
					}
					if (activeRequest === abortController)
					{
						activeRequest = null
					}
				})
		}

		/**
		 * Back / forward to an entry of the page on screen while a navigation is still loading: that
		 * navigation is dropped (it would otherwise swap in and push its entry over the forward one).
		 */
		const cancelPending = () =>
		{
			if (!activeRequest)
			{
				return
			}

			activeRequest.abort()
			activeRequest = null
			seq++
			if (stopProgress)
			{
				stopProgress()
			}
			document.documentElement.removeAttribute('aria-busy')
		}

		// ################################ rendering ################################

		const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key)

		/** Resolves when every promise has settled or after `ms`, whichever comes first. */
		const settleWithin = (promises, ms) => new Promise(resolve =>
		{
			const timer = setTimeout(resolve, ms)
			Promise.all(promises).then(() =>
			{
				clearTimeout(timer)
				resolve()
			}, resolve)
		})

		/** Runs fn while document.querySelectorAll only returns matches inside `nodes`. */
		const withScopedDocumentQuery = (nodes, fn) =>
		{
			const hadOwn = hasOwn(document, 'querySelectorAll')
			const previous = document.querySelectorAll

			document.querySelectorAll = selector =>
			{
				const found = []
				nodes.forEach(node =>
				{
					selfAndDescendants(node, selector).forEach(element => found.push(element))
				})
				return found
			}

			try
			{
				fn()
			}
			catch (e)
			{
				console.error('USS Accelerator SPA:', e)
			}
			finally
			{
				if (hadOwn)
				{
					document.querySelectorAll = previous
				}
				else
				{
					delete document.querySelectorAll
				}
			}
		}

		/**
		 * ussAccSpaPageChangeJs (DESIGN.md B2 item 8): an admin-written function body, compiled once,
		 * run after every SPA navigation with the uss-acc:navigated detail as `event`.
		 */
		const runPageChangeJs = detail =>
		{
			if (pageChangeFn === undefined)
			{
				pageChangeFn = null

				const code = String(config.pageChangeJs || '').trim()
				if (code)
				{
					try
					{
						pageChangeFn = new Function('event', code) // eslint-disable-line no-new-func
					}
					catch (e)
					{
						console.error('USS Accelerator SPA: ussAccSpaPageChangeJs', e)
					}
				}
			}

			if (pageChangeFn)
			{
				try
				{
					pageChangeFn.call(window, detail)
				}
				catch (e)
				{
					console.error('USS Accelerator SPA: ussAccSpaPageChangeJs', e)
				}
			}
		}

		/**
		 * XF.Loader appends <style> at the end of <head> (core.js:5663-5666, and cssInline at
		 * core.js:2385-2393), after the public:extra.less link, so a style's extra.less overrides would
		 * lose to template CSS first needed on an SPA page.  While a navigation loads its CSS, new
		 * stylesheets are moved before that link, keeping a full page load's cascade order
		 * (DESIGN.md B2 item 7).  Returns the function that stops watching.
		 */
		const watchHeadStyles = () =>
		{
			const head = document.head
			if (!head)
			{
				return () => {}
			}

			const isStylesheet = node => node.nodeName === 'STYLE'
				|| (node.nodeName === 'LINK' && /(?:^|\s)stylesheet(?:\s|$)/i.test(node.getAttribute('rel') || ''))

			const fix = records =>
			{
				const extra = head.querySelector('link[rel="stylesheet"][href*="extra.less"]')
				if (!extra)
				{
					return
				}

				records.forEach(record =>
				{
					Array.from(record.addedNodes).forEach(node =>
					{
						if (node !== extra && node.parentNode === head && isStylesheet(node)
							&& !node.hasAttribute(PAGE_CSS)
							&& (extra.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING))
						{
							head.insertBefore(node, extra)
						}
					})
				})
			}

			const observer = new MutationObserver(fix)
			observer.observe(head, { childList: true })

			return () =>
			{
				fix(observer.takeRecords())
				observer.disconnect()
			}
		}

		/**
		 * A page's inline CSS (<xf:css> bodies) belongs to that page only.  A full load puts it in
		 * <style> elements right after the last CSS link (Mvc/Renderer/Html.php:128-135); setupHtmlInsert
		 * would append a frame's cssInline to <head> for good (core.js:2385-2393), so one page's
		 * overrides (e.g. a page node hiding .p-description) applied to every later SPA page.  The cold
		 * page's run is marked here, a frame's is added marked, and the swap removes the page left's.
		 */
		const lastCssLink = () =>
		{
			const links = document.head ? document.head.querySelectorAll('link[rel="stylesheet"][href*="css.php"]') : []
			return links.length ? links[links.length - 1] : null
		}

		const markColdPageCss = () =>
		{
			const link = lastCssLink()
			let node = link ? link.nextElementSibling : null
			while (node && node.nodeName === 'STYLE' && !node.attributes.length)
			{
				node.setAttribute(PAGE_CSS, '')
				node = node.nextElementSibling
			}
		}

		const addPageCss = cssInline =>
		{
			if (!Array.isArray(cssInline) || !cssInline.length || !document.head)
			{
				return []
			}

			let after = lastCssLink()
			return cssInline.map(css =>
			{
				const style = document.createElement('style')
				style.setAttribute(PAGE_CSS, '')
				style.textContent = css
				document.head.insertBefore(style, after ? after.nextSibling : null)
				after = style
				return style
			})
		}

		const removeStalePageCss = keep =>
		{
			document.head.querySelectorAll('style[' + PAGE_CSS + ']').forEach(style =>
			{
				if (keep.indexOf(style) === -1)
				{
					style.remove()
				}
			})
		}

		/**
		 * setupHtmlInsert strips every <script> from the HTML and evals its body (core.js:2400-2427),
		 * so a <script src> (ad code in <xf:ad> positions, embeds) would never load.  Each one is
		 * replaced by a placeholder comment here and recreated as a live script after the swap.
		 */
		const extractExternalScripts = html =>
		{
			const scripts = []
			if (typeof html !== 'string' || !/<script/i.test(html))
			{
				return { content: html, scripts }
			}

			const content = html.replace(SCRIPT_TAG, (match, attributes) =>
			{
				if (!SCRIPT_SRC.test(attributes))
				{
					return match
				}

				const type = attributes.match(SCRIPT_TYPE)
				if (type && !JS_TYPE.test(type[2]))
				{
					return match
				}

				scripts.push(attributes)
				return '<!--ussAcc:script:' + (scripts.length - 1) + '-->'
			})

			return { content, scripts }
		}

		const createScript = attributes =>
		{
			// DOMParser scripts are inert: only read the attributes from it
			const parsed = new DOMParser()
				.parseFromString('<script' + attributes + '></script>', 'text/html')
				.querySelector('script')
			if (!parsed || !parsed.getAttribute('src'))
			{
				return null
			}

			const script = document.createElement('script')
			Array.from(parsed.attributes).forEach(attribute =>
			{
				try
				{
					script.setAttribute(attribute.name, attribute.value)
				}
				catch (e)
				{
					// ignore an attribute name the DOM refuses
				}
			})

			// inserted scripts are async by default; without async they keep their order
			const ordered = !parsed.hasAttribute('async')
			if (ordered)
			{
				script.async = false
			}

			const done = new Promise(resolve =>
			{
				script.addEventListener('load', resolve)
				script.addEventListener('error', resolve)
			})

			return { script, ordered, done }
		}

		/** Turns the placeholders inside the (already inserted) nodes into live scripts, in order. */
		const insertExternalScripts = (nodes, scripts) =>
		{
			const result = { blocking: [], all: [] }
			if (!scripts.length)
			{
				return result
			}

			const placeholders = []
			nodes.forEach(root =>
			{
				if (root.nodeType === 8)
				{
					placeholders.push(root)
				}
				else if (root.nodeType === 1)
				{
					const walker = document.createTreeWalker(root, NodeFilter.SHOW_COMMENT)
					while (walker.nextNode())
					{
						placeholders.push(walker.currentNode)
					}
				}
			})

			placeholders.forEach(comment =>
			{
				const match = SCRIPT_PLACEHOLDER.exec((comment.nodeValue || '').trim())
				if (!match || !comment.parentNode)
				{
					return
				}

				const created = createScript(scripts[Number(match[1])] || '')
				if (!created)
				{
					comment.parentNode.removeChild(comment)
					return
				}

				comment.parentNode.replaceChild(created.script, comment)
				result.all.push(created.done)
				if (created.ordered)
				{
					result.blocking.push(created.done)
				}
			})

			return result
		}

		/**
		 * Late listener patch (DESIGN.md B2 item 6): DOMContentLoaded / readystatechange / load fired
		 * long ago, so a listener for them that frame scripts register while the patch is active is
		 * called at once (asynchronously) instead.  The wrappers are own properties of document and
		 * window and are removed when the last navigation using them ends; if another script wrapped
		 * addEventListener after us, ours stays as a pass-through.  Returns the function that ends
		 * this use of the patch.
		 */
		const LATE_EVENTS = [
			[document, ['DOMContentLoaded', 'readystatechange']],
			[window, ['DOMContentLoaded', 'load']],
		]

		const patchLateListeners = (target, types) =>
		{
			const hadOwn = hasOwn(target, 'addEventListener')
			const previous = target.addEventListener

			const wrapper = function (type, listener)
			{
				if (lateDepth > 0 && listener && types.indexOf(type) !== -1)
				{
					const event = new Event(type)
					setTimeout(() =>
					{
						try
						{
							if (typeof listener === 'function')
							{
								listener.call(target, event)
							}
							else if (typeof listener.handleEvent === 'function')
							{
								listener.handleEvent(event)
							}
						}
						catch (e)
						{
							console.error('USS Accelerator SPA:', e)
						}
					}, 0)
					return undefined
				}

				return previous.apply(this, arguments)
			}

			target.addEventListener = wrapper

			return () =>
			{
				if (target.addEventListener !== wrapper)
				{
					return
				}
				if (hadOwn)
				{
					target.addEventListener = previous
				}
				else
				{
					delete target.addEventListener
				}
			}
		}

		const beginLateListeners = () =>
		{
			if (lateDepth++ === 0)
			{
				const uninstall = LATE_EVENTS.map(([target, types]) => patchLateListeners(target, types))
				lateUninstall = () => uninstall.forEach(fn => fn())
			}

			let ended = false
			return () =>
			{
				if (ended)
				{
					return
				}
				ended = true

				if (--lateDepth === 0 && lateUninstall)
				{
					lateUninstall()
					lateUninstall = null
				}
			}
		}

		/**
		 * XF.setupHtmlInsert runs a frame's inline scripts with a direct eval() inside strict-mode
		 * core.js, so sloppy page code throws there: AdSense's `(adsbygoogle = window.adsbygoogle ||
		 * []).push({})` is a ReferenceError until adsbygoogle.js has loaded, and that error, after
		 * the swap, ended the navigation in a full reload.  As on a full load, run each one as a
		 * non-strict global script (indirect eval) and do not let an error in one stop the others.
		 */
		const runInlineScripts = scripts =>
		{
			for (const code of scripts)
			{
				try
				{
					(0, eval)(String(code)) // eslint-disable-line no-eval
				}
				catch (e)
				{
					console.error(e)
				}
			}
		}

		/** document.write after load replaces the whole page: ignore it while frame scripts run. */
		const withoutDocumentWrite = fn =>
		{
			const restore = ['write', 'writeln'].map(name =>
			{
				const hadOwn = hasOwn(document, name)
				const previous = document[name]

				document[name] = () =>
				{
					console.warn('USS Accelerator SPA: document.' + name + '() ignored after page load')
				}

				return () =>
				{
					if (hadOwn)
					{
						document[name] = previous
					}
					else
					{
						delete document[name]
					}
				}
			})

			try
			{
				fn()
			}
			finally
			{
				restore.forEach(undo => undo())
			}
		}

		const findFrameRegion = inner =>
		{
			let start = null
			let end = null

			for (const node of Array.from(inner.childNodes))
			{
				if (node.nodeType !== 8)
				{
					continue
				}

				const value = (node.nodeValue || '').trim()
				if (value === FRAME_START && !start)
				{
					start = node
				}
				else if (value === FRAME_END && start)
				{
					end = node
				}
			}

			if (start && end)
			{
				const nodes = []
				for (let node = start.nextSibling; node && node !== end; node = node.nextSibling)
				{
					nodes.push(node)
				}

				return { nodes, before: end }
			}

			// markers missing (template modification not applied): everything but the notices
			const nodes = Array.from(inner.childNodes).filter(node =>
				!(node.nodeType === 1 && node.matches('.notices, .js-notices'))
			)

			return { nodes, before: null }
		}

		/**
		 * The nodes' HTML as innerHTML would give it for a parent holding them (the HTML serialisation
		 * of elements, text and comments), without cloning them: a clone of a media element would
		 * keep the parsed page alive (releaseParsedPage) and cloning is half the cost on a phone.
		 */
		const serializeNodes = nodes => nodes.map(node =>
		{
			if (node.nodeType === 1)
			{
				return node.outerHTML
			}
			if (node.nodeType === 3)
			{
				return node.data.replace(/&/g, '&amp;').replace(/\u00a0/g, '&nbsp;')
					.replace(/</g, '&lt;').replace(/>/g, '&gt;')
			}
			if (node.nodeType === 8)
			{
				return '<!--' + node.data + '-->'
			}
			return ''
		}).join('')

		/**
		 * Lets an inert page parsed by DOMParser be collected.  Blink keeps a media element alive in a
		 * document without a browsing context (its RemotePlayback has pending activity), and the
		 * element keeps its whole owner document: a style's persistent <audio> player or a video embed
		 * in the parsed page retained a full copy of the page per SPA navigation.  Everything needed
		 * from the page has been read out as strings by now.
		 */
		const releaseParsedPage = doc =>
		{
			try
			{
				doc.querySelectorAll('audio, video').forEach(el => el.remove())
				if (doc.documentElement)
				{
					doc.documentElement.replaceChildren()
				}
			}
			catch (e)
			{
				// ignore
			}
		}

		/**
		 * Theme mode (DESIGN.md C2 "Style auto-adaptation" item 5): html.content is the style's own full
		 * page.  Returns a frame-shaped copy of the reply: html.content becomes the region's content (the
		 * nodes between the frame markers when the style kept them, else every child but the notices,
		 * the same cut findFrameRegion() makes in the open page) followed by each extra region's element
		 * after an <!--ussAcc:extra:N--> separator, and the chrome pieces the frame macros would give
		 * (title, head tags, navigation, section links, quick-search row) are taken from the page.
		 * The parsed document is inert (DOMParser): no script in it runs and nothing loads.  css, js,
		 * jsInline and jsState are the server's lists.  null when the region is missing or empty.
		 */
		const prepareThemeFrame = json =>
		{
			const doc = new DOMParser().parseFromString(String(json.html.content || ''), 'text/html')
			try
			{
				// DOMParser parses with scripting off, so <noscript> content becomes elements; serialised
				// and parsed again by the live (scripting on) page, an attribute holding "</noscript>"
				// would end the element early and turn the rest into live markup.  A page with scripting
				// on never shows <noscript> content, so dropping it changes nothing visible.
				doc.querySelectorAll('noscript').forEach(el => el.remove())

				const selectors = regionSelectors()
				const region = safeQuery(doc, selectors[0])
				if (!region)
				{
					return null
				}

				let content = serializeNodes(findFrameRegion(region).nodes)
				if (!content.trim())
				{
					return null
				}

				const extras = []
				selectors.slice(1).forEach(selector =>
				{
					const element = safeQuery(doc, selector)
					if (element && (region.contains(element) || element.contains(region)))
					{
						return // swapped with the region, or encloses it: not an extra region
					}

					extras.push({ selector, present: !!element })
					if (element)
					{
						content += '<!--ussAcc:extra:' + (extras.length - 1) + '-->' + element.outerHTML
					}
				})

				const head = doc.head
					? Array.from(doc.head.querySelectorAll(HEAD_SELECTOR)).map(el => el.outerHTML).join('\n')
					: ''
				const navList = doc.querySelector('.p-nav-list')
				const sectionLinks = doc.querySelector('.p-sectionLinks')
				const keywords = doc.querySelector('form[data-xf-init~="quick-search"] [name="keywords"]')
				const searchRow = keywords ? keywords.closest('.menu-row') : null

				return XF.extendObject({}, json, {
					html: XF.extendObject({}, json.html, { content }),
					uss: XF.extendObject({}, json.uss, {
						title: (doc.title || '').trim() || json.uss.title,
						headHtml: head,
						navHtml: navList ? navList.innerHTML.trim() : '',
						subNavHtml: sectionLinks ? sectionLinks.outerHTML : '',
						searchHtml: searchRow ? searchRow.outerHTML : '',
						themeRegion: {
							extras,
							className: region.getAttribute('class'),
						},
					}),
				})
			}
			finally
			{
				releaseParsedPage(doc)
			}
		}

		/**
		 * The extra regions of a theme frame: the first-level nodes after <!--ussAcc:extra:N--> belong
		 * to extra region N (its one element); the nodes before the first separator are the region.
		 */
		const splitExtras = nodes =>
		{
			const main = []
			const extras = []
			let current = -1

			nodes.forEach(node =>
			{
				if (node.nodeType === 8)
				{
					const match = EXTRA_MARKER.exec((node.nodeValue || '').trim())
					if (match)
					{
						current = Number(match[1])
						return
					}
				}

				if (current < 0)
				{
					main.push(node)
				}
				else if (node.nodeType === 1 && !extras[current])
				{
					extras[current] = node
				}
			})

			return { main, extras }
		}

		const collectOrphanMenus = nodes =>
		{
			const menus = []

			nodes.forEach(node =>
			{
				selfAndDescendants(node, '[data-xf-click~="menu"]').forEach(trigger =>
				{
					const handlers = XF.DataStore.get(trigger, 'xf-click-handlers')
					const menu = handlers && handlers.menu ? handlers.menu.menu : null
					if (menu && menu.parentNode === document.body)
					{
						menus.push(menu)
					}
				})
			})

			return menus
		}

		const beforeSwap = oldNodes =>
		{
			const inner = pageBody()

			try
			{
				XF.hideOverlays()
				XF.hideTooltips()
				XF.MenuWatcher.closeAll()
			}
			catch (e)
			{
				console.error(e)
			}

			// off-canvas drawers (the header navigation menu, the side-nav drawer in the frame) are
			// XF.OffCanvasClick menus, not overlays: close each through its own handler so it runs
			// XF.Modal.close() (core_handlers.js OffCanvasClick, 'off-canvas:close'), or the page
			// stays scroll-locked behind a drawer that hides the new content
			document.querySelectorAll('.offCanvasMenu.is-active').forEach(menu =>
			{
				try
				{
					XF.trigger(menu, 'off-canvas:close')
				}
				catch (e)
				{
					console.error(e)
				}
			})

			// DESIGN.md B2 item 11: the inline moderation bar lives outside the frame (XF.bottomFix,
			// core.js:3351) and belongs to the old page's handler; a full load would not have it either.
			// The new page's XF.InlineMod handler shows it again from the inlinemod_* cookie when items
			// are selected there.  Multi-quote state is in LocalStorage and its button is in the frame.
			document.querySelectorAll('.inlineModBar, .inlineModBarCover').forEach(bar =>
			{
				if (!inner || !inner.contains(bar))
				{
					bar.remove()
				}
			})

			// drafts are disarmed before the editors go (the uss-acc:cleanup listeners, the Messenger,
			// have saved theirs): a detached form must not save content that was just posted or left
			retireHandlers(oldNodes)
			oldNodes.forEach(destroyEditors)

			return collectOrphanMenus(oldNodes)
		}

		const refreshTokens = nodes =>
		{
			// guest frames come from a shared cache: forms must carry this browser's token
			const csrf = XF.config.csrf
			if (!csrf)
			{
				return
			}

			nodes.forEach(node =>
			{
				selfAndDescendants(node, 'input[name="_xfToken"]').forEach(input =>
				{
					input.value = csrf
				})
			})
		}

		const replaceHead = headHtml =>
		{
			if (typeof headHtml !== 'string')
			{
				return
			}

			const parsed = new DOMParser().parseFromString(
				'<!DOCTYPE html><html><head>' + headHtml + '</head><body></body></html>',
				'text/html'
			)
			const incoming = Array.from(parsed.head.children).filter(el => el.matches(HEAD_SELECTOR))

			document.head.querySelectorAll(HEAD_SELECTOR).forEach(el => el.remove())
			incoming.forEach(el => document.head.appendChild(document.importNode(el, true)))
		}

		const patchOffCanvasNav = section =>
		{
			const list = document.querySelector('.js-headerOffCanvasMenu .offCanvasMenu-list')
			if (!list)
			{
				return // not built yet: the builder copies the live nav on first open
			}

			Array.from(list.children).forEach(entry =>
			{
				const link = entry.querySelector('[data-nav-id]')
				const selected = !!link && link.getAttribute('data-nav-id') === section

				entry.classList.toggle('is-selected', selected)
				Array.from(entry.children).forEach(child =>
				{
					if (child.classList.contains('offCanvasMenu-linkHolder'))
					{
						child.classList.toggle('is-selected', selected)
						const toggle = child.querySelector('.offCanvasMenu-link--splitToggle')
						if (toggle)
						{
							toggle.classList.toggle('is-active', selected)
						}
					}
					else if (child.classList.contains('offCanvasMenu-subList'))
					{
						child.classList.toggle('is-active', selected)
					}
				})
			})
		}

		const updateNav = (uss, removed) =>
		{
			const section = uss.section || ''
			const list = document.querySelector('.p-nav-list')
			if (!list)
			{
				return
			}

			if (typeof uss.navHtml === 'string' && uss.navHtml !== '')
			{
				const oldEntries = Array.from(list.childNodes)
				collectOrphanMenus(oldEntries).forEach(menu => menu.remove())

				list.innerHTML = uss.navHtml
				oldEntries.forEach(node => removed.push(node))
				XF.activate(list)
			}
			else
			{
				list.querySelectorAll('.p-navEl').forEach(el =>
				{
					const own = el.querySelector('[data-nav-id]')
					el.classList.toggle('is-selected', !!own && own.getAttribute('data-nav-id') === section)
				})
			}

			patchOffCanvasNav(section)
		}

		const updateSubNav = (subNavHtml, removed) =>
		{
			if (typeof subNavHtml !== 'string')
			{
				return
			}

			const existing = document.querySelector('.p-sectionLinks')
			const html = subNavHtml.trim()
			const fresh = html ? XF.createElementFromString(html) : null

			if (existing)
			{
				collectOrphanMenus([existing]).forEach(menu => menu.remove())
				removed.push(existing)

				if (fresh)
				{
					existing.replaceWith(fresh)
				}
				else
				{
					existing.remove()
				}
			}
			else if (fresh)
			{
				const stickyAll = document.querySelector('.p-navSticky--all')
				if (stickyAll)
				{
					stickyAll.appendChild(fresh)
				}
				else
				{
					const anchor = document.querySelector('.p-navSticky--primary') || document.querySelector('.p-nav')
					if (!anchor)
					{
						return
					}
					anchor.after(fresh)
				}
			}

			if (fresh && fresh.nodeType === 1)
			{
				// after the paint: XF.HScroller's init measures the scroller (normalizedScrollLeft), which
				// in the swap task forced a layout of the whole new page before it was even activated
				// (about 120 ms on a phone); its arrows appear a frame later, links work before that
				afterPaint(() =>
				{
					if (fresh.isConnected)
					{
						XF.activate(fresh)
					}
				})
			}
		}

		/**
		 * The header quick-search form is outside the frame; its "This forum / This thread" select is
		 * built from the page's searchConstraints (PAGE_CONTAINER quick-search .menu-row), so it is
		 * patched from uss.searchHtml (DESIGN.md B2 item 13).  XF.QuickSearch keeps a reference to the
		 * select (core_handlers.js:3019-3037), so the select is kept and only its options change when
		 * both pages have one.
		 */
		const updateQuickSearch = (searchHtml, removed) =>
		{
			if (typeof searchHtml !== 'string' || !searchHtml.trim())
			{
				return
			}

			const form = document.querySelector('form[data-xf-init~="quick-search"]')
			const keywords = form ? form.querySelector('[name="keywords"]') : null
			const row = keywords ? keywords.closest('.menu-row') : null
			if (!row || !form.contains(row))
			{
				return
			}

			const fresh = XF.createElementFromString(searchHtml.trim())
			if (!fresh || fresh.nodeType !== 1 || !fresh.matches('.menu-row'))
			{
				return
			}

			const oldSelect = row.querySelector('select.js-quickSearch-constraint')
			const newSelect = fresh.querySelector('select.js-quickSearch-constraint')

			if (oldSelect && newSelect)
			{
				if (oldSelect.innerHTML !== newSelect.innerHTML)
				{
					oldSelect.innerHTML = newSelect.innerHTML
					oldSelect.selectedIndex = 0
					XF.trigger(oldSelect, 'change') // XF.QuickSearch resizes the select on change
				}
				return
			}
			if (!oldSelect && !newSelect)
			{
				return
			}

			const newKeywords = fresh.querySelector('[name="keywords"]')
			if (newKeywords && keywords.value)
			{
				newKeywords.value = keywords.value
			}

			collectOrphanMenus([row]).forEach(menu => menu.remove())
			row.replaceWith(fresh)
			removed.push(row)
			XF.activate(fresh)

			if (newSelect)
			{
				const handler = XF.Element.getHandler(form, 'quick-search')
				if (handler && typeof handler.updateSelectWidth === 'function')
				{
					handler.select = newSelect
					XF.on(newSelect, 'change', handler.updateSelectWidth.bind(handler))
					handler.updateSelectWidth()
				}
			}
		}

		const applyPageState = (uss, removed) =>
		{
			const counterMatch = document.title.match(/^\(([^)]+)\) /)

			document.title = uss.title || document.title
			XF.pageTitleCache = ''

			const root = document.documentElement
			const template = String(uss.template || '')
			root.setAttribute('data-template', template)
			root.setAttribute('data-container-key', String(uss.containerKey || ''))
			root.setAttribute('data-content-key', String(uss.contentKey || ''))
			Array.from(root.classList).forEach(className =>
			{
				if (className.indexOf('template-') === 0)
				{
					root.classList.remove(className)
				}
			})
			if (template && !/\s/.test(template))
			{
				root.classList.add('template-' + template)
			}
			if (document.body)
			{
				document.body.setAttribute('data-template', template)
			}

			replaceHead(uss.headHtml)

			const section = uss.section || ''
			if (section !== currentSection)
			{
				updateNav(uss, removed)
				updateSubNav(uss.subNavHtml, removed)
				currentSection = section
			}

			try
			{
				updateQuickSearch(uss.searchHtml, removed)
			}
			catch (e)
			{
				console.error('USS Accelerator SPA:', e)
			}

			return counterMatch ? counterMatch[1] : null
		}

		// ################################ history and scroll memory ################################

		/** Bottom edge of the sticky navigation bar while it is stuck, else 0. */
		const stickyOffset = () =>
		{
			const sticky = document.querySelector('.p-navSticky.is-sticky')
			return sticky ? Math.max(0, sticky.getBoundingClientRect().bottom) : 0
		}

		/** The stable class of a list row (js-threadListItem-N ...) or forum list node (node--idN). */
		const ROW_ANCHOR = /^(?:js-[A-Za-z]+ListItem-\d+|node--id\d+)$/

		const rowAnchorOf = row =>
		{
			for (const name of row.classList)
			{
				if (ROW_ANCHOR.test(name))
				{
					return name
				}
			}

			return null
		}

		/**
		 * DESIGN.md B3 item 11: the first message whose bottom is below the sticky header, with its
		 * distance from the viewport top.  Late images and embeds above it then cannot move the
		 * restored position.  Pages without messages (thread and forum lists) anchor to the first
		 * such row instead: an ad slot above the list (an AdSense unit is empty in the cached frame
		 * and gets its height only when filled) or a widget has another height on return, so the
		 * absolute position would land that far off.  null when there is neither.
		 */
		const computeAnchor = () =>
		{
			const inner = pageBody()
			if (!inner)
			{
				return null
			}

			const top = stickyOffset()
			for (const message of inner.querySelectorAll('.message[data-content]'))
			{
				const rect = message.getBoundingClientRect()
				if (rect.bottom > top)
				{
					return { id: message.getAttribute('data-content'), dy: Math.round(rect.top) }
				}
			}

			for (const row of inner.querySelectorAll('.structItem, .node'))
			{
				const rect = row.getBoundingClientRect()
				const key = rect.bottom > top ? rowAnchorOf(row) : null
				if (key)
				{
					return { row: key, dy: Math.round(rect.top) }
				}
			}

			return null
		}

		const findMessage = id =>
		{
			if (!id)
			{
				return null
			}

			const inner = pageBody()
			return inner ? inner.querySelector('.message[data-content="' + CSS.escape(String(id)) + '"]') : null
		}

		/** The row computeAnchor() named; the key is checked, as history.state is page-writable. */
		const findRow = key =>
		{
			if (typeof key !== 'string' || !ROW_ANCHOR.test(key))
			{
				return null
			}

			const inner = pageBody()
			return inner ? inner.querySelector('.structItem.' + key + ', .node.' + key) : null
		}

		/** The list row (thread list item ...) a link is in, as its js-...ListItem-N class. */
		const rowKeyOf = link =>
		{
			const row = link ? link.closest('.structItem') : null
			if (!row)
			{
				return null
			}

			const match = /(?:^|\s)(js-[A-Za-z]+ListItem-\d+)(?:\s|$)/.exec(row.className || '')
			return match ? match[1] : null
		}

		const currentState = () => XF.extendObject({}, window.history.state || {})

		/**
		 * False while the address bar shows another URL than the page on screen (a back / forward
		 * that ended offline or on a dropped redirect target): the entry is not this page's, so no
		 * scroll position or anchor of this page may be written into it.
		 */
		const entryMatchesPage = () => stripHash(window.location.href) === currentUrl

		/** Saves scroll position, message anchor and (when leaving a list) the clicked row. */
		const rememberScroll = extra =>
		{
			if (!entryMatchesPage())
			{
				return
			}

			try
			{
				if ('scrollRestoration' in window.history)
				{
					window.history.scrollRestoration = 'manual'
				}

				XF.History.replace(
					XF.extendObject(currentState(), { ussSpa: 1, scrollY: window.scrollY, anchor: computeAnchor() }, extra || {}),
					'',
					window.location.href
				)
			}
			catch (e)
			{
				// ignore
			}
		}

		/**
		 * Keeps the anchor of the current entry up to date while reading (throttled, trailing), so
		 * a back navigation that loads the entry as a new document restores it (restoreOnLoad).
		 * The visible URL never changes.  A pending update is dropped if the page was swapped in the
		 * meantime or the entry is not this page's.
		 */
		const onScroll = () =>
		{
			if (anchorTimer || !enabled)
			{
				return
			}

			const href = window.location.href
			const page = pageSeq
			anchorTimer = setTimeout(() =>
			{
				anchorTimer = null
				if (page !== pageSeq || href !== window.location.href || !entryMatchesPage()
					|| !window.history.state || !window.history.state.ussSpa)
				{
					return
				}

				const anchor = computeAnchor()
				const state = window.history.state
				if (!anchor && !state.anchor && state.scrollY === window.scrollY)
				{
					return
				}

				try
				{
					XF.History.replace(
						XF.extendObject(currentState(), { scrollY: window.scrollY, anchor }),
						'',
						href
					)
				}
				catch (e)
				{
					// ignore (rate limits on replaceState)
				}
			}, ANCHOR_THROTTLE)
		}

		/** A key for a new history entry; random too, as entries of earlier documents keep theirs. */
		const newEntryKey = () => Date.now().toString(36) + '.' + (++keySeq) + '.' + Math.random().toString(36).slice(2, 8)

		const keyOf = state => (state && typeof state.ussKey === 'string') ? state.ussKey : ''

		/**
		 * Back / forward: the entry being left can no longer be written (history.state is the new
		 * entry's by the time popstate fires), and onScroll() writes the position only on its
		 * ANCHOR_THROTTLE trailing timer, so a quick scroll then back would bring the page back at the
		 * old position on forward.  Its position is kept here instead, under its key, and taken (once)
		 * when back / forward returns to it; any other way of leaving writes history.state directly
		 * (rememberScroll, jumpToPost).  The page on screen is still the entry's own here.
		 */
		const leaveEntry = () =>
		{
			if (!entryKey)
			{
				return
			}

			leftPositions.delete(entryKey)
			leftPositions.set(entryKey, { scrollY: window.scrollY, anchor: computeAnchor() })
			while (leftPositions.size > LEFT_POSITIONS_MAX)
			{
				leftPositions.delete(leftPositions.keys().next().value)
			}
		}

		/** The position to restore for a popped entry: the one kept by leaveEntry(), else its state. */
		const takeEntryPosition = state =>
		{
			const key = keyOf(state)
			const kept = key ? leftPositions.get(key) : null
			if (kept)
			{
				leftPositions.delete(key)
				return kept
			}

			return {
				scrollY: state.scrollY || 0,
				anchor: (state.anchor && typeof state.anchor === 'object') ? state.anchor : null,
			}
		}

		const updateHistory = (url, mode) =>
		{
			const state = { ussSpa: 1, scrollY: 0, ussKey: newEntryKey() }

			if (mode === 'push')
			{
				XF.History.push(state, '', url)
				entryKey = state.ussKey
			}
			else if (mode === 'replace')
			{
				XF.History.replace(state, '', url)
				entryKey = state.ussKey
			}
			else
			{
				if (stripHash(url) !== stripHash(window.location.href))
				{
					// back / forward that ended on a redirect: show where the content came from
					XF.History.replace(XF.extendObject(currentState(), { ussSpa: 1 }), '', url)
				}
				entryKey = keyOf(window.history.state)
			}
		}

		/**
		 * The page on screen gets another address (realtime.js follows the newest live post): the
		 * entry keeps its SPA state with this page's current position and anchor, XF.History learns
		 * the URL (its popstate check compares against it) and currentUrl follows, so scroll saving,
		 * same-page post jumps and back / forward keep treating the entry as this page's.  Same
		 * origin only; returns false when nothing was changed.
		 */
		const replaceUrl = url =>
		{
			const target = toUrl(url)
			if (!target || target.origin !== window.location.origin)
			{
				return false
			}

			try
			{
				const state = enabled
					? XF.extendObject(currentState(), { ussSpa: 1, scrollY: window.scrollY, anchor: computeAnchor() })
					: window.history.state
				XF.History.replace(state, '', target.href)
			}
			catch (e)
			{
				return false
			}

			if (enabled)
			{
				currentUrl = stripHash(target.href)
			}
			return true
		}

		/**
		 * The page on screen pushed its own XF.History entry for another URL (messenger/<id>/): the
		 * SPA takes that as this page's URL, so a link back to the old one is a navigation and not a
		 * same-URL refresh, and back / forward between the two stays a same-page change.  Call it
		 * after the push; same origin only, returns false when nothing was changed.
		 */
		const setCurrentUrl = url =>
		{
			const target = toUrl(url)
			if (!enabled || !target || target.origin !== window.location.origin)
			{
				return false
			}

			pageUrls.add(currentUrl)
			currentUrl = stripHash(target.href)
			pageUrls.add(currentUrl)
			entryKey = keyOf(window.history.state) // the page's own entry: none unless it kept the state
			return true
		}

		/** Jumps without animating, also under a style's `scroll-behavior: smooth`. */
		const scrollToY = y =>
		{
			try
			{
				window.scrollTo({ top: y, left: 0, behavior: 'instant' })
			}
			catch (e)
			{
				window.scrollTo(0, y)
			}
		}

		/** scrollIntoView() without animating, also under a style's `scroll-behavior: smooth`. */
		const jumpToElement = el =>
		{
			try
			{
				el.scrollIntoView({ block: 'start', behavior: 'instant' })
			}
			catch (e)
			{
				el.scrollIntoView()
			}
		}

		/** Back / forward: restore the message / row anchor, else the scroll position; then the clicked row. */
		const restoreScroll = options =>
		{
			const anchor = options.anchor
			const message = anchor ? findMessage(anchor.id) : null
			const row = (anchor && !message) ? findRow(anchor.row) : null
			if (message)
			{
				scrollToY(window.scrollY + message.getBoundingClientRect().top - Number(anchor.dy || 0))
			}
			else if (row)
			{
				// a list fetched again (cache expired, reload) may have bumped that row to the top:
				// follow it only within a screen of the saved position, else keep the position
				const y = Number(options.scrollY || 0)
				const rowY = window.scrollY + row.getBoundingClientRect().top - Number(anchor.dy || 0)
				scrollToY(Math.abs(rowY - y) < window.innerHeight ? rowY : y)
			}
			else
			{
				scrollToY(Number(options.scrollY || 0))
			}

			if (typeof options.lastRow === 'string' && /^js-[A-Za-z]+ListItem-\d+$/.test(options.lastRow))
			{
				const body = pageBody()
				const row = body ? body.querySelector('.structItem.' + options.lastRow) : null
				if (row)
				{
					const rect = row.getBoundingClientRect()
					if (rect.bottom < stickyOffset() || rect.top > window.innerHeight)
					{
						row.scrollIntoView({ block: 'nearest' })
					}
				}
			}
		}

		/**
		 * Keeps a back / forward position on its saved message / row while the page settles.  Ad
		 * slots (AdSense opens a slot to ~280 px, then collapses it when unfilled), widgets, images
		 * and embeds above it change its offset after the swap, and the browser's own scroll
		 * anchoring moves scrollY by itself, choosing its own node (often inside the message above),
		 * so a scrollY that moved is no sign that the visitor scrolled.  Applies the position again
		 * after every size change of the page for ANCHOR_HOLD ms (in the same frame as the change,
		 * before paint); stops at the visitor's first wheel / touch / key / mouse press (a scrollbar
		 * drag starts with mousedown) or once another page is swapped in.
		 */
		const holdAnchor = options =>
		{
			const page = pageSeq
			const inputs = ['wheel', 'touchstart', 'keydown', 'mousedown']
			let stopped = false
			let observer = null
			let timer = null
			// a scrollbar drag sends no mousedown in some browsers (Firefox): a scroll well away from the
			// position last applied, with no layout change just before it, is the reader's and ends the hold
			let lastY = -1
			let layoutAt = 0

			const apply = () =>
			{
				if (stopped)
				{
					return
				}
				if (page !== pageSeq)
				{
					stop()
					return
				}
				layoutAt = Date.now()
				restoreScroll(options)
				lastY = window.scrollY
			}

			const stop = () =>
			{
				if (stopped)
				{
					return
				}
				stopped = true
				clearTimeout(timer)
				if (observer)
				{
					observer.disconnect()
				}
				inputs.forEach(name => window.removeEventListener(name, stop, true))
				window.removeEventListener('scroll', onHoldScroll)
				document.body.removeEventListener('xf:layout', apply)
				window.removeEventListener('load', onLoad)
			}

			// a document still loading (restoreOnLoad) is held until ANCHOR_HOLD after its load event
			const onLoad = () =>
			{
				apply()
				if (!stopped)
				{
					clearTimeout(timer)
					timer = setTimeout(stop, ANCHOR_HOLD)
				}
			}

			// checked a frame later: scroll events run before resize observers in a frame, so a layout
			// shift has been re-applied (lastY updated) by then and only the reader's own scroll remains
			const onHoldScroll = () => requestAnimationFrame(() =>
			{
				if (!stopped && lastY >= 0 && Date.now() - layoutAt > 150 && Math.abs(window.scrollY - lastY) > 40)
				{
					stop()
				}
			})

			inputs.forEach(name => window.addEventListener(name, stop, { capture: true, passive: true }))
			window.addEventListener('scroll', onHoldScroll, { passive: true })
			document.body.addEventListener('xf:layout', apply)
			if (typeof ResizeObserver === 'function')
			{
				observer = new ResizeObserver(apply)
				observer.observe(document.documentElement)
				const body = pageBody()
				if (body)
				{
					observer.observe(body)
				}
			}
			if (document.readyState === 'complete')
			{
				timer = setTimeout(stop, ANCHOR_HOLD)
			}
			else
			{
				window.addEventListener('load', onLoad, { once: true })
				timer = setTimeout(stop, REQUEST_TIMEOUT)
			}

			return { apply, stop }
		}

		/**
		 * rememberScroll() sets history.scrollRestoration to "manual" (per entry, and copied to every
		 * entry pushed from it).  When the document goes away (reload, a normal link, closing the tab)
		 * the entry on screen gets "auto" back, so a reload or a cross-document back / forward to it
		 * uses the browser's own restoration; a bfcache restore sets "manual" again, because SPA
		 * back / forward inside the document restores the position itself.
		 */
		const onPageHide = () =>
		{
			try
			{
				if ('scrollRestoration' in window.history)
				{
					window.history.scrollRestoration = 'auto'
				}
			}
			catch (e)
			{
				// ignore
			}
		}

		/**
		 * A document restored from the back / forward cache may belong to a visitor who has since
		 * logged out or in (XF pages are "private, no-cache", not no-store, so Chromium keeps them):
		 * nothing kept in memory may be shown again, and the page itself is reloaded when the
		 * server's visitor differs from XF.config.userId.  Asked through XF's own keep-alive
		 * (LoginPlugin::actionKeepAlive(): user_id and a fresh CSRF token, no page render, so
		 * nothing is marked read or counted as a view), sent the way XF.KeepAlive sends it.
		 */
		const checkRestoredVisitor = async () =>
		{
			const keepAlive = XF.config.url && XF.config.url.keepAlive
			if (!keepAlive)
			{
				return
			}

			let data = null
			try
			{
				const response = await fetch(XF.canonicalizeUrl(keepAlive), {
					method: 'POST',
					credentials: 'same-origin',
					headers: {
						Accept: 'application/json',
						'Content-Type': 'application/json',
						'X-Requested-With': 'XMLHttpRequest',
					},
					body: JSON.stringify({ _xfResponseType: 'json', _xfToken: XF.config.csrf }),
					cache: 'no-store',
				})
				if ((response.headers.get('Content-Type') || '').indexOf('application/json') === -1)
				{
					return // a proxy or maintenance page: the next navigation checks again (isRenderable)
				}
				data = await response.json()
			}
			catch (err)
			{
				return // offline: the next navigation checks the visitor again (isRenderable)
			}

			if (data && data.status === 'ok' && data.user_id !== undefined
				&& Number(data.user_id || 0) === Number(XF.config.userId || 0))
			{
				if (typeof data.csrf === 'string' && data.csrf)
				{
					XF.config.csrf = data.csrf
					document.querySelectorAll('input[name="_xfToken"]').forEach(input =>
					{
						input.value = data.csrf
					})
				}
				return
			}

			// another visitor, or an error reply (a CSRF failure after a login change elsewhere)
			clearCache()
			window.location.reload()
		}

		const onPageShow = e =>
		{
			if (!e.persisted)
			{
				return
			}

			clearCache()
			if (Number(XF.config.userId || 0))
			{
				checkRestoredVisitor() // a guest page shown after a login is caught by the next navigation
			}

			if (!window.history.state || !window.history.state.ussSpa)
			{
				return
			}

			try
			{
				if ('scrollRestoration' in window.history)
				{
					window.history.scrollRestoration = 'manual'
				}
			}
			catch (err)
			{
				// ignore
			}
		}

		/**
		 * A reload or a back / forward that loads an SPA-created entry as a new document (no bfcache
		 * hit, or an entry the visitor left by an SPA navigation, whose mode is still "manual"): the
		 * browser restores nothing, so restore the saved anchor / scroll position here, and once more
		 * after the load event (images above the anchor) unless the visitor scrolled meanwhile.
		 */
		const restoreOnLoad = () =>
		{
			const state = window.history.state
			if (!state || !state.ussSpa || !('scrollRestoration' in window.history)
				|| window.history.scrollRestoration !== 'manual')
			{
				return
			}

			let type = ''
			try
			{
				const entry = performance.getEntriesByType('navigation')[0]
				type = entry ? String(entry.type || '') : ''
			}
			catch (e)
			{
				return
			}
			if (type !== 'reload' && type !== 'back_forward')
			{
				return
			}

			const options = {
				scrollY: Number(state.scrollY || 0),
				anchor: (state.anchor && typeof state.anchor === 'object') ? state.anchor : null,
				lastRow: typeof state.lastRow === 'string' ? state.lastRow : null,
			}
			if (!options.anchor && !options.scrollY && !options.lastRow)
			{
				return
			}

			// holdAnchor() also re-applies at the load event (images above the anchor) unless the
			// visitor scrolled; a scrollY compare would mistake the browser's scroll anchoring for that
			restoreScroll(options)
			holdAnchor(options)
		}

		/**
		 * DESIGN.md B3 item 14: lazily registered handlers activate the document ~50 ms after their
		 * script loads (core.js checkLazyRegistration) and may change the layout above the target,
		 * so scroll to the #hash target (or the back / forward position) once more after the next
		 * layout change (or 400 ms), unless the visitor scrolled in the meantime.
		 */
		const rescrollAfterLayout = scroll =>
		{
			const y = window.scrollY
			const page = pageSeq
			let done = false
			let fallback = null

			const run = () =>
			{
				if (done)
				{
					return
				}
				done = true
				clearTimeout(fallback)
				document.body.removeEventListener('xf:layout', run)

				if (page === pageSeq && Math.abs(window.scrollY - y) < 2)
				{
					scroll()
				}
			}

			// after our own XF.layoutChange() (next tick) and the lazy activation timer
			setTimeout(() =>
			{
				if (!done)
				{
					document.body.addEventListener('xf:layout', run, { once: true })
				}
			}, 60)
			fallback = setTimeout(run, 400)
		}

		const rescrollToHash = target => rescrollAfterLayout(() =>
		{
			if (target.isConnected)
			{
				jumpToElement(target)
			}
		})

		const findAnchor = hash =>
		{
			const id = safeDecode(String(hash).replace(/^#/, ''))
			if (!id)
			{
				return null
			}

			return document.getElementById(id) || document.getElementsByName(id)[0] || null
		}

		const collectAdSlots = nodes =>
		{
			const slots = []
			nodes.forEach(node =>
			{
				selfAndDescendants(node, AD_SLOT).forEach(slot => slots.push(slot))
			})
			return slots
		}

		/**
		 * DESIGN.md B3 item 5 (ussAccSpaAnalytics): "history" (default) and "off" send nothing (GA4
		 * enhanced measurement and GTM history triggers already count XF.History.push, and the title
		 * is set before the push); "gtag" sends a page_view, "datalayer" a GTM virtualPageView.
		 * Replace-only and same-URL navigations are not page views.
		 */
		const sendPageView = (mode, previousUrl) =>
		{
			const analytics = String(config.analytics || 'history')
			if ((analytics !== 'gtag' && analytics !== 'datalayer') || mode === 'replace'
				|| stripHash(window.location.href) === stripHash(previousUrl))
			{
				return
			}

			const send = () =>
			{
				try
				{
					const data = { page_location: window.location.href, page_title: document.title }
					if (analytics === 'gtag' && typeof window.gtag === 'function')
					{
						window.gtag('event', 'page_view', data)
					}
					else if (analytics === 'datalayer' && Array.isArray(window.dataLayer))
					{
						window.dataLayer.push(XF.extendObject({ event: 'virtualPageView' }, data))
					}
				}
				catch (e)
				{
					// ignore
				}
			}

			if (document.prerendering)
			{
				document.addEventListener('prerenderingchange', send, { once: true })
			}
			else
			{
				send()
			}
		}

		/**
		 * Puts the new page at its position in the same task as the swap, so the browser never paints
		 * it at the old page's offset: the saved position on back / forward, else the #hash target,
		 * else the top.  Returns {target, y, hold} for afterSwap(); on back / forward, hold keeps the
		 * position (holdAnchor) from here on, so a visitor's scroll while page scripts load counts.
		 */
		const placeScroll = (url, mode, options) =>
		{
			let target = null
			let hold = null
			if (mode === 'pop')
			{
				restoreScroll(options)
				hold = holdAnchor(options)
			}
			else
			{
				const parsed = toUrl(url)
				target = parsed && parsed.hash ? findAnchor(parsed.hash) : null
				if (target)
				{
					jumpToElement(target)
				}
				else
				{
					scrollToY(0)
				}
			}

			return { target, y: window.scrollY, hold }
		}

		const afterSwap = (json, url, mode, options, fromCache, newNodes, previousCounter, previousUrl, placed) =>
		{
			const visitorCounts = XF.config.visitorCounts || {}

			if (json.visitor && !fromCache)
			{
				XF.updateVisitorCounts(json.visitor, true)
			}
			else if (previousCounter && visitorCounts.title_count)
			{
				XF.pageTitleCounterUpdate(previousCounter)
			}

			if (json.job && !fromCache)
			{
				const job = json.job
				if (job.manual)
				{
					XF.JobRunner.runManual(job.manual)
				}

				if (job.autoBlocking)
				{
					XF.JobRunner.runAutoBlocking(job.autoBlocking, job.autoBlockingMessage)
				}
				else if (job.auto)
				{
					setTimeout(XF.JobRunner.runAuto, 0)
				}
			}

			// LinkWatcher binds per element at page load only (core.js:7096-7113, 7251-7270) and walks
			// document.querySelectorAll: scope that walk to the new nodes, or every link outside the
			// frame would get one more click handler per navigation
			const has = selector => newNodes.some(node => selfAndDescendants(node, selector).length > 0)
			if (has('a[data-proxy-href]'))
			{
				withScopedDocumentQuery(newNodes, XF.LinkWatcher.initLinkProxy)
			}
			if (has('a[target=_blank]'))
			{
				withScopedDocumentQuery(newNodes, XF.LinkWatcher.initExternalWatcher)
			}

			XF.layoutChange()

			// activation may have changed the layout above the position placed at the swap: place it
			// again unless the visitor scrolled meanwhile (page scripts can delay activation)
			const untouched = Math.abs(window.scrollY - placed.y) < 2
			let anchor = placed.target && placed.target.isConnected ? placed.target : null
			if (!anchor && mode !== 'pop' && untouched)
			{
				// a #hash target that the page's own scripts created
				const parsed = toUrl(url)
				anchor = parsed && parsed.hash ? findAnchor(parsed.hash) : null
			}
			if (mode === 'pop')
			{
				// scrollY alone cannot tell (the browser's scroll anchoring moves it): holdAnchor()
				// re-applies until the visitor's own input, also when the page still grows (editor,
				// lazy handlers, ad slots) and a target near the end was clamped
				if (placed.hold)
				{
					placed.hold.apply()
				}
			}
			else if (anchor)
			{
				if (untouched)
				{
					jumpToElement(anchor)
				}
				rescrollToHash(anchor)
			}

			// move focus to the new page heading for keyboard and screen reader users (on back /
			// forward only when focus was lost with the old page)
			const active = document.activeElement
			if (!anchor && (mode !== 'pop' || !active || active === document.body || !active.isConnected))
			{
				const heading = document.querySelector('.p-body-header .p-title-value')
					|| (pageBody() ? pageBody().querySelector('h1') : null)
				focusQuiet(heading)
			}
			else if (anchor && (mode !== 'pop' || !active || active === document.body || !active.isConnected))
			{
				// a jump to a post: focus goes there, so the next Tab continues from it, not the page top
				focusQuiet(focusTarget(anchor))
			}

			// like XF core: take this page's element now, click it only while this page is still shown
			const autoClickPage = pageSeq
			const autoClickInner = pageBody()
			const autoClick = autoClickInner ? autoClickInner.querySelector('[data-load-auto-click]') : null
			if (autoClick)
			{
				setTimeout(() =>
				{
					if (autoClickPage === pageSeq && autoClick.isConnected)
					{
						autoClick.click()
					}
				}, 100)
			}

			navCount++

			const detail = {
				url: window.location.href,
				title: document.title,
				template: String(json.uss.template || ''),
				cold: false,
				popstate: mode === 'pop',
				fromCache,
				adSlots: collectAdSlots(newNodes),
				uss: json.uss,
			}

			XF.trigger(document, 'xf:page-load-complete')
			fire('uss-acc:navigated', detail)
			runPageChangeJs(detail)
			sendPageView(mode, previousUrl)
		}

		/**
		 * DESIGN.md B3 item 16 (ussAccViewTransitions = spa / all): a same-document view transition
		 * around the swap, for link clicks only (never back / forward), never under reduced motion
		 * and never while one is running.
		 */
		const useViewTransition = mode =>
		{
			const setting = String(config.viewTransitions || 'off')
			if ((setting !== 'spa' && setting !== 'all') || mode === 'pop' || activeTransition
				|| typeof document.startViewTransition !== 'function')
			{
				return false
			}

			try
			{
				return !window.matchMedia('(prefers-reduced-motion: reduce)').matches
			}
			catch (e)
			{
				return false
			}
		}

		const render = (json, url, mode, options, fromCache, token) => new Promise((resolve, reject) =>
		{
			const theme = isThemeFrame(json) ? json.uss.themeRegion : null
			const inner = theme ? safeQuery(document, regionSelectors()[0]) : document.querySelector(DEFAULT_REGION)
			if (!inner)
			{
				reject(new Error((theme ? regionSelectors()[0] : DEFAULT_REGION) + ' not found'))
				return
			}
			if (!theme && !document.querySelector('.p-nav-list'))
			{
				reject(new Error('.p-nav-list not found')) // a frame patches the standard navigation
				return
			}

			// theme mode: each extra region must be on both pages or on neither
			const extraTargets = []
			if (theme)
			{
				for (const extra of theme.extras || [])
				{
					let target = safeQuery(document, extra.selector)
					if (target && (inner.contains(target) || target.contains(inner)))
					{
						target = null
					}
					if (!!target !== !!extra.present)
					{
						reject(new Error('region ' + extra.selector + ' is on one page only'))
						return
					}
					extraTargets.push(target)
				}
			}

			let settled = false
			let stopStyleWatch = watchHeadStyles()
			const stopWatchingStyles = () =>
			{
				if (stopStyleWatch)
				{
					const stop = stopStyleWatch
					stopStyleWatch = null
					stop()
				}
			}

			const watchdog = setTimeout(() =>
			{
				if (!settled)
				{
					settled = true
					stopWatchingStyles()
					reject(new Error('render timeout'))
				}
			}, RENDER_TIMEOUT)

			const finish = error =>
			{
				if (settled)
				{
					return
				}
				settled = true
				clearTimeout(watchdog)
				stopWatchingStyles()
				if (error)
				{
					reject(error)
				}
				else
				{
					resolve()
				}
			}

			// setupHtmlInsert appends extracted <script> bodies to container.jsInline: work on a copy
			// so a cached frame can be rendered again
			const container = XF.extendObject({}, json.html)
			container.jsInline = Array.isArray(json.html.jsInline) ? json.html.jsInline.slice() : []
			// added by the swap rather than by setupHtmlInsert: marked, so the next swap can remove it, and
			// only in the task that swaps, so the new page's overrides never restyle the page still shown
			const pageCssText = container.cssInline
			container.cssInline = []

			const external = extractExternalScripts(container.content)
			container.content = external.content

			XF.setupHtmlInsert(container, (element, insertContainer, onComplete) =>
			{
				if (settled)
				{
					return false
				}
				if (token !== seq)
				{
					finish(null) // a newer navigation started while CSS / JS were loading
					return false
				}

				// every CSS file and inline style is in <head> by now (XF.Loader runs this callback
				// after them); the swap below is the point of no return, so the watchdog stops too
				clearTimeout(watchdog)
				stopWatchingStyles()

				const swap = () =>
				{
					if (token !== seq)
					{
						finish(null)
						return
					}

					try
					{
						const region = findFrameRegion(inner)
						// the page being left: on back / forward the address bar already shows the new URL
						const previousUrl = currentUrl

						if (mode === 'push')
						{
							rememberScroll(options.lastRow ? { lastRow: options.lastRow } : null)
						}

						const oldExtras = extraTargets.filter(Boolean)
						const oldNodes = region.nodes.concat(oldExtras)

						// listeners added with onPage() still receive this cleanup event
						fire('uss-acc:cleanup', { url, nodes: oldNodes.slice() })
						removePageListeners()
						const orphanMenus = beforeSwap(oldNodes)

						const isWrapper = element.nodeType === 1 && element.classList.contains('js-createdContainer')
						let regionNodes = isWrapper ? Array.from(element.childNodes) : [element]
						let freshExtras = []
						if (theme && extraTargets.length)
						{
							const split = splitExtras(regionNodes)
							regionNodes = split.main
							freshExtras = split.extras
						}

						region.nodes.forEach(node =>
						{
							if (node.parentNode === inner)
							{
								inner.removeChild(node)
							}
						})
						orphanMenus.forEach(menu => menu.remove())

						const fragment = document.createDocumentFragment()
						regionNodes.forEach(node => fragment.appendChild(node))
						inner.insertBefore(fragment, region.before)

						// theme mode: the region element takes the new page's classes, extra regions are
						// replaced whole (a target without a fresh element stays as it is)
						const newNodes = regionNodes.slice()
						if (theme)
						{
							if (typeof theme.className === 'string' && inner.getAttribute('class') !== theme.className)
							{
								inner.setAttribute('class', theme.className)
							}
							extraTargets.forEach((target, index) =>
							{
								const fresh = freshExtras[index]
								if (target && fresh && target.parentNode)
								{
									target.replaceWith(fresh)
									newNodes.push(fresh)
								}
							})
						}
						const swappedPage = ++pageSeq

						refreshTokens(newNodes)

						const removed = region.nodes.concat(oldExtras.filter(node => !node.isConnected), orphanMenus)
						const previousCounter = applyPageState(json.uss, removed)
						removeStalePageCss(addPageCss(pageCssText))

						updateHistory(url, mode)
						currentUrl = stripHash(url)
						pageUrls = new Set()
						const placed = placeScroll(url, mode, options)

						// inserted scripts run in a later task, so the patch below is active by then
						const scripts = insertExternalScripts(newNodes, external.scripts)
						const endLateListeners = beginLateListeners()

						const complete = () =>
						{
							try
							{
								releaseRemoved(removed)

								// activate while this page is still the one on screen, even when a newer
								// navigation started during the wait for page scripts (it may still end
								// without rendering: offline, dropped redirect); once a newer one has
								// swapped, these nodes are gone and nothing of them may run
								if (swappedPage === pageSeq)
								{
									// inline scripts + jsState, without activating the wrapper
									// (container.jsInline is the array onComplete would eval: empty it first)
									withoutDocumentWrite(() =>
									{
										runInlineScripts(container.jsInline.splice(0))
										onComplete(true)
									})

									const holdBoxes = holdEditors(newNodes)
									newNodes.forEach(node =>
									{
										if (node.nodeType === 1)
										{
											XF.activate(node)
										}
									})
									holdBoxes()

									fire('uss-acc:loaded', { url: window.location.href, nodes: newNodes.slice() })
									afterSwap(json, url, mode, options, fromCache, newNodes, previousCounter, previousUrl, placed)
								}

								finish(null)
							}
							catch (e)
							{
								finish(e)
							}
							finally
							{
								settleWithin(scripts.all, LATE_LISTENER_WINDOW).then(endLateListeners)
							}
						}

						if (scripts.blocking.length)
						{
							// inline code after a classic <script src> expects it to have run, as on a full load
							settleWithin(scripts.blocking, BLOCKING_SCRIPT_WAIT).then(complete)
						}
						else
						{
							complete()
						}
					}
					catch (e)
					{
						finish(e)
					}
				}

				if (useViewTransition(mode))
				{
					try
					{
						const transition = document.startViewTransition(swap)
						activeTransition = transition
						transition.finished.catch(() => {}).then(() =>
						{
							if (activeTransition === transition)
							{
								activeTransition = null
							}
						})
						// ready rejects when the transition is skipped or aborted (invalid state, a
						// hidden document, another transition): the swap still runs, only the
						// animation is dropped, so it must not surface as an unhandled rejection
						transition.ready.catch(() => {})
						transition.updateCallbackDone.catch(e => finish(e))
					}
					catch (e)
					{
						activeTransition = null
						swap()
					}
				}
				else
				{
					// the frame's parse (above, in XF.setupHtmlInsert) and the swap with its activation
					// are separate tasks: one long task less on a phone; swap() checks the token again
					yieldToMain().then(swap, swap)
				}

				return false
			})
		})

		// ################################ entry points ################################

		/**
		 * DESIGN.md B2 item 4: a link to a post that is already on this page (posts/N/,
		 * threads/x.1/post-N, goto/post?id=N) scrolls to it without a fetch.  Returns the anchor or null.
		 */
		const findSamePagePost = url =>
		{
			const route = routeOf(url)
			if (!route)
			{
				return null
			}

			let match = /^posts\/(\d+)\/?$/.exec(route) || /^threads\/[^/]+\/post-(\d+)\/?$/.exec(route)
			let postId = match ? match[1] : null
			if (!postId && /^goto\/post\/?$/.test(route))
			{
				match = /(?:^|[?&])id=(\d+)(?:&|$)/.exec(url.search)
				postId = match ? match[1] : null
			}
			if (!postId)
			{
				return null
			}

			const inner = pageBody()
			const post = document.getElementById('js-post-' + postId)
			if (!inner || !post || !inner.contains(post))
			{
				return null
			}

			return document.getElementById('post-' + postId) || post
		}

		const jumpToPost = anchor =>
		{
			try
			{
				XF.History.replace(
					XF.extendObject(currentState(), { ussSpa: 1, scrollY: window.scrollY, anchor: computeAnchor() }),
					'',
					window.location.href
				)
				const ussKey = newEntryKey()
				XF.History.push({ ussSpa: 1, scrollY: 0, ussKey }, '', stripHash(currentUrl) + '#' + (anchor.id || ''))
				entryKey = ussKey
			}
			catch (e)
			{
				console.error('USS Accelerator SPA:', e)
			}

			anchor.scrollIntoView()
			focusQuiet(focusTarget(anchor))
		}

		const onClick = e =>
		{
			if (!enabled || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
			{
				return
			}

			const target = e.target
			if (!(target instanceof Element))
			{
				return
			}

			const link = target.closest('a[href]')
			if (!link || !isEligibleLink(link))
			{
				return
			}

			const url = toUrl(typeof link.href === 'string' ? link.href : link.getAttribute('href'))
			if (!url || !canHandle(url) || isHashOnlyChange(url))
			{
				return
			}

			const postAnchor = findSamePagePost(url)
			if (postAnchor)
			{
				e.preventDefault()
				jumpToPost(postAnchor)
				return
			}

			if (XF.isRedirecting || isPageDirty())
			{
				return
			}

			e.preventDefault()
			go(url.href, {
				mode: stripHash(url.href) === currentUrl ? 'replace' : 'push',
				lastRow: rowKeyOf(link),
			})
		}

		/**
		 * Press on a link: warm fetch, members and guests (DESIGN.md B3 item 2).  A touch that starts on
		 * a link is often the start of a scroll, and a member warm is a full render, so for members a
		 * touch warms only once it has stayed put for TOUCH_HOLD ms (a touchmove or touchend first
		 * cancels it; after a quick tap the click follows at once anyway).
		 */
		const onPress = e =>
		{
			clearTimeout(touchTimer)
			touchTimer = null

			if (!enabled || (e.type === 'mousedown' && (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)))
			{
				return
			}

			const link = e.target instanceof Element ? e.target.closest('a[href]') : null
			if (!link)
			{
				return
			}

			// the press warms now: a pending hover warm for the same pointer would only duplicate it
			clearTimeout(hoverTimer)
			hoverTimer = null

			if (e.type === 'touchstart' && Number(XF.config.userId || 0))
			{
				touchTimer = setTimeout(() =>
				{
					touchTimer = null
					warm(link)
				}, TOUCH_HOLD)
				return
			}

			warm(link)
		}

		const cancelTouchWarm = () =>
		{
			clearTimeout(touchTimer)
			touchTimer = null
		}

		/**
		 * Guests only (SPA for guests on): hover warm after 75 ms, started when the pointer enters a
		 * link from outside it.  Guest frames are nginx cache hits; members never warm on hover (each
		 * abandoned hover would be a full PHP render).
		 */
		const onHoverOver = e =>
		{
			const link = e.target instanceof Element ? e.target.closest('a[href]') : null
			if (!link || link === hoverLink || (e.relatedTarget instanceof Node && link.contains(e.relatedTarget)))
			{
				return
			}

			clearTimeout(hoverTimer)
			hoverLink = link
			hoverTimer = setTimeout(() =>
			{
				hoverTimer = null
				if (hoverLink === link)
				{
					warm(link)
				}
			}, HOVER_DELAY)
		}

		const onHoverOut = e =>
		{
			if (!hoverLink || (e.relatedTarget instanceof Node && hoverLink.contains(e.relatedTarget)))
			{
				return
			}

			clearTimeout(hoverTimer)
			hoverTimer = null
			hoverLink = null
		}

		/**
		 * DESIGN.md B2 item 10: GET forms (search filters, member lists, add-on filters) navigate like
		 * a link to the URL the browser would build.  POST forms never do (XF submits those itself and
		 * the XF.redirect wrapper below picks up the redirect).
		 */
		const onSubmit = e =>
		{
			if (!enabled || e.defaultPrevented)
			{
				return
			}

			const form = e.target
			if (!(form instanceof HTMLFormElement) || form.closest(OPT_OUT))
			{
				return
			}

			const submitter = e.submitter instanceof Element ? e.submitter : null
			const method = ((submitter && submitter.getAttribute('formmethod')) || form.getAttribute('method') || 'get').toLowerCase()
			const target = (submitter && submitter.getAttribute('formtarget')) || form.getAttribute('target')
			if (method !== 'get' || (target && target !== '_self') || XF.isRedirecting)
			{
				return
			}

			// the attributes, not form.action: a control named "action" shadows that property; an
			// empty or missing action submits to the document's own URL
			const actionAttr = (((submitter && submitter.hasAttribute('formaction'))
				? submitter.getAttribute('formaction') : form.getAttribute('action')) || '').trim()
			let action = null
			try
			{
				action = new URL(actionAttr || window.location.href, document.baseURI)
			}
			catch (error)
			{
				return
			}
			if (!canHandle(action))
			{
				return
			}

			let data
			try
			{
				data = new FormData(form, submitter || undefined)
			}
			catch (error)
			{
				data = new FormData(form)
			}
			// browsers without FormData's submitter argument ignore it without throwing
			if (submitter && submitter.name && submitter.type !== 'image' && !data.has(submitter.name))
			{
				data.append(submitter.name, submitter.value || '')
			}

			const params = new URLSearchParams()
			data.forEach((value, name) =>
			{
				params.append(name, typeof value === 'string' ? value : (value && value.name) || '')
			})

			action.search = params.toString()
			action.hash = ''
			if (!canHandle(action))
			{
				return
			}

			e.preventDefault()
			go(action.href, { mode: stripHash(action.href) === currentUrl ? 'replace' : 'push' })
		}

		const onPopState = state =>
		{
			if (!enabled)
			{
				return false
			}

			const href = window.location.href
			const isOwn = !!(state && state.ussSpa)
			// the page on screen is still the one being left (on any entry, ours or not)
			leaveEntry()

			if (stripHash(href) === currentUrl || pageUrls.has(stripHash(href)))
			{
				currentUrl = stripHash(href) // an in-place entry (Messenger chat) of this same page
				entryKey = keyOf(state)
				// same document, only the hash changed: back / forward over a same-page post jump or
				// a native #hash link (whose entry has no state).  scrollRestoration is "manual", so
				// the browser restores nothing: the #target, else the entry's saved position.
				cancelPending()
				const anchor = window.location.hash ? findAnchor(window.location.hash) : null
				if (anchor)
				{
					anchor.scrollIntoView()
					focusQuiet(focusTarget(anchor))
				}
				else if (isOwn && (typeof state.scrollY === 'number' || state.anchor))
				{
					restoreScroll(takeEntryPosition(state))
				}
				return isOwn
			}

			if (!isOwn)
			{
				return false
			}

			// back / forward cannot be refused like a click on a dirty page (the URL has already
			// changed): save each XF.Draft form now, before beforeSwap() blocks the removed forms'
			// draft saves, so typed text comes back with the page (the save's POST also clears the
			// fragment cache, so the page is fetched again with its draft)
			if (isPageDirty())
			{
				saveDrafts()
			}

			const position = takeEntryPosition(state)
			go(href, {
				mode: 'pop',
				scrollY: position.scrollY || 0,
				anchor: position.anchor || null,
				lastRow: state.lastRow || null,
			})
			return true
		}

		const wrapRedirect = () =>
		{
			if (typeof XF.redirect !== 'function' || XF.redirect.ussAccWrapped)
			{
				return
			}

			originalRedirect = XF.redirect

			const redirect = url =>
			{
				try
				{
					const blocking = XF.JobRunner.isBlockingJobRunning()
					const reloadAfter = Number(config.reloadAfter || 0)

					if (enabled && typeof url === 'string' && !blocking && !XF.isRedirecting
						&& !(reloadAfter > 0 && navCount >= reloadAfter))
					{
						const target = toUrl(XF.canonicalizeUrl(url))
						if (target && canHandle(target) && !isHashOnlyChange(target))
						{
							go(target.href, {
								mode: stripHash(target.href) === currentUrl ? 'replace' : 'push',
								onFail: failUrl => originalRedirect(failUrl),
							})
							return true
						}
					}
				}
				catch (e)
				{
					console.error('USS Accelerator SPA:', e)
				}

				return originalRedirect(url)
			}

			redirect.ussAccWrapped = true
			XF.redirect = redirect
		}

		/** DESIGN.md B3 item 9: uss-acc:navigated for the first, normal page load (cold: true). */
		const fireColdNavigated = () =>
		{
			fire('uss-acc:navigated', {
				url: window.location.href,
				title: document.title,
				template: document.documentElement.getAttribute('data-template') || '',
				cold: true,
				popstate: false,
				fromCache: false,
				adSlots: Array.from(document.querySelectorAll(AD_SLOT)),
				uss: null,
			})
		}

		const init = () =>
		{
			if (enabled)
			{
				return
			}

			config = (XF.config && XF.config.ussAcc) || {}
			if (!config.spa || XF.getApp() !== 'public')
			{
				return
			}

			// ussAccSpaStyleIds (DESIGN.md B2 item 9): staged rollout on some styles only; the server
			// answers forceFull for any other style as well
			const styleIds = String(config.spaStyleIds || '').split(/[\s,]+/).filter(Boolean).map(Number)
			if (styleIds.length && styleIds.indexOf(Number(config.styleId || 0)) === -1)
			{
				return
			}

			// a page without a body region cannot be patched: stay on full loads (a style that renamed
			// .p-body-inner works through theme mode and ussAccSpaRegion; a standard frame also needs
			// .p-nav-list, checked per navigation in render())
			if (!pageBody())
			{
				return
			}

			basePath = (XF.config.url && XF.config.url.basePath) || '/'
			if (basePath.slice(-1) !== '/')
			{
				basePath += '/'
			}

			parseExcludes(config.spaExclude)

			currentUrl = stripHash(window.location.href)
			currentSection = readCurrentSection()

			if (!window.history.state)
			{
				// claim the entry the page was loaded with, so "back" to it is an SPA navigation too
				entryKey = newEntryKey()
				XF.History.replace({ ussSpa: 1, scrollY: window.scrollY, ussKey: entryKey }, '', window.location.href)
			}
			else
			{
				restoreOnLoad()
				entryKey = keyOf(window.history.state)
				if (!entryKey && window.history.state.ussSpa)
				{
					// an entry made before entries had keys
					entryKey = newEntryKey()
					XF.History.replace(XF.extendObject(currentState(), { ussKey: entryKey }), '', window.location.href)
				}
			}
			XF.on(window, 'pagehide', onPageHide)
			XF.on(window, 'pageshow', onPageShow)
			XF.on(document, 'ajax:before-success', onAjaxSuccess)

			XF.History.handle(onPopState)

			// on window, not document: runs after every delegated XF handler and sees defaultPrevented
			XF.on(window, 'click', onClick)
			XF.on(window, 'submit', onSubmit)
			XF.on(document, 'mousedown', onPress, { passive: true })
			XF.on(document, 'touchstart', onPress, { passive: true })
			XF.on(document, 'touchmove', cancelTouchWarm, { passive: true })
			XF.on(document, 'touchend', cancelTouchWarm, { passive: true })
			XF.on(document, 'touchcancel', cancelTouchWarm, { passive: true })
			if (!Number(XF.config.userId || 0))
			{
				XF.on(document, 'mouseover', onHoverOver, { passive: true })
				XF.on(document, 'mouseout', onHoverOut, { passive: true })
			}
			XF.on(window, 'scroll', onScroll, { passive: true })

			wrapRedirect()

			enabled = true

			markColdPageCss()
			fireColdNavigated()
		}

		return {
			init,
			onPage,
			replaceUrl,
			setCurrentUrl,
			// public (test harnesses, other add-ons): the same gate as a link click or XF.redirect, so an
			// excluded route, a token URL or another origin is a normal page load, never an SPA fetch
			go: (url, options) =>
			{
				const target = toUrl(XF.canonicalizeUrl(String(url)))
				if (!target || !canHandle(target) || isHashOnlyChange(target))
				{
					if (target)
					{
						fullLoad(target.href, 'push')
					}
					return Promise.resolve(false)
				}
				return go(target.href, XF.extendObject(
					{ mode: stripHash(target.href) === currentUrl ? 'replace' : 'push' }, options || {}))
			},
		}
	})()

	XF.ready(() =>
	{
		try
		{
			XF.UssAcc.Spa.init()
		}
		catch (e)
		{
			console.error('USS Accelerator SPA:', e)
		}
	})
})(window, document)
