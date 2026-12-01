<?php

namespace USS\Accelerator\Listener;

use USS\Accelerator\Spa\State;
use XF\Http\Response;
use XF\Mvc\Dispatcher;
use XF\Mvc\Reply\AbstractReply;
use XF\Mvc\RouteMatch;
use XF\Pub\App;

use function is_string, preg_match, rtrim, strtolower, strval;

/**
 * Feature B (SPA navigation) listeners.
 *
 * app_pub_start_end fires at the end of Pub\App::start() (Pub/App.php:255), args (\XF\Pub\App $app):
 *  - after the visitor and language are set (Pub/App.php:186-251), so the guest / member decision is
 *    possible here and nowhere earlier;
 *  - after XF's own guest page-cache lookup (Pub/App.php:174-198), whose cache id was therefore
 *    computed with the parameter still in the URI (and JSON is never saved by it: PageCache.php:246);
 *  - before routing: App::run() calls the dispatcher after start() (App.php:2834-2841);
 *  - before App::preRender() builds $xf.uri / $xf.fullUri from REQUEST_URI (App.php:2439-2440).
 * The response type is NOT changed here: the controller runs as "html" (canonical URL and page range
 * redirects, no CSRF check) and dispatcherPostDispatch() switches only the rendering.
 * No hint: both events fire once per public request.
 */
class Spa
{
	public static function appPubStartEnd(App $app)
	{
		try
		{
			// the session's own value, the one appPubComplete() compares with: the visitor can be a
			// guest while the session still names a user that no longer loads (App.php:2332-2349)
			$session = $app->session();
			State::$startUserId = $session->isStarted()
				? (int) $session->get('userId')
				: (int) \XF::visitor()->user_id;

			$request = $app->request();
			$value = $request->get(State::PARAM, null);
			if ($value === null)
			{
				return;
			}

			// always remove it, even when this request is not served as an SPA frame
			State::stripFromRequest($request);

			if ($value !== '1' || !$request->isGet())
			{
				return;
			}

			if (!State::isAllowedFor(\XF::visitor()))
			{
				return; // normal HTML; the client falls back to a full load
			}

			State::registerRenderer($app);
			State::$active = true;
		}
		catch (\Throwable $e)
		{
			State::$active = false;
			\XF::logException($e, false, 'USS Accelerator: ');
		}
	}

	/**
	 * dispatcher_post_dispatch, args (\XF\Mvc\Dispatcher $dispatcher, &$reply, $routeMatch,
	 * $originalMatch), fired once at the end of Dispatcher::dispatchLoop() (Mvc/Dispatcher.php:221) with
	 * the final (non-Reroute) reply.  Dispatcher::run() then renders with
	 * $reply->getResponseType() ?: $match->getResponseType() (Mvc/Dispatcher.php:65).
	 *
	 * An "html" reply (the controller default, applied by Controller::applyReplyChanges,
	 * Mvc/Controller.php:404-406) is switched to the SPA type.  Any other type (a raw attachment or
	 * download, XML, RSS, or a hand-made _xfResponseType) is switched too, but marked forceFull: the
	 * SPA renderer then answers with a small {uss:{forceFull}} JSON body instead of rendering (or
	 * streaming) it, and the client loads the URL normally.
	 */
	public static function dispatcherPostDispatch(Dispatcher $dispatcher, &$reply, $routeMatch, $originalMatch)
	{
		if (!State::$active || !($reply instanceof AbstractReply))
		{
			return;
		}

		try
		{
			$type = $reply->getResponseType();
			if (!$type && $routeMatch instanceof RouteMatch)
			{
				$type = $routeMatch->getResponseType();
			}
			$type = strtolower(strval($type));
			if ($type !== 'html' && $type !== '')
			{
				State::$forceFull = 'type:' . $type;
			}

			$reply->setResponseType(State::RESPONSE_TYPE);
		}
		catch (\Throwable $e)
		{
			State::$active = false;
			\XF::logException($e, false, 'USS Accelerator: ');
		}
	}

	/**
	 * app_pub_complete, args (\XF\Pub\App $app, \XF\Http\Response &$response), fired at the end of
	 * Pub\App::complete() (Pub/App.php:523), after the session was saved and applied to the response
	 * and after XF's own guest page cache saved the response.  Headers added here still go out:
	 * App::run() sends the response after complete() returns.  No hint: fires once per request.
	 *
	 *  - Clear-Site-Data "prefetchCache" (DESIGN.md B3 item 4) whenever the session's user changed in
	 *    this request: login, two-step completion, registration, connected-account login, logout,
	 *    password reset with login.  Session::changeUser() / logoutUser() set the session's userId
	 *    (Session/Session.php:268-292), so one comparison covers every controller that logs a user
	 *    in or out.  Chrome then drops speculation-rule prefetches made as the previous visitor
	 *    (guest pages prefetched before login must not be shown after it).
	 *  - Speculation-Rules for guests (DESIGN.md B3 item 4).
	 */
	public static function appPubComplete(App $app, Response &$response)
	{
		try
		{
			if (State::$startUserId === null || empty(\XF::options()->ussAccEnabled))
			{
				return;
			}

			if ($app->container()->isCached('session'))
			{
				$session = $app->session();
				if ($session->isStarted() && (int) $session->get('userId') !== State::$startUserId)
				{
					// prerenderCache too: Chromium treats the two as separate (we never prerender,
					// but third-party rules or Cloudflare Speed Brain might)
					$response->header('Clear-Site-Data', '"prefetchCache", "prerenderCache"');

					return;
				}
			}

			self::addSpeculationRules($app, $response);
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
		}
	}

	/**
	 * Guest-only `Speculation-Rules` header pointing at a static rule set (prefetch, document rules,
	 * conservative or moderate eagerness), DESIGN.md B3 item 4.  The value is the same for every
	 * guest, so the response stays guest-cacheable; nginx serves the JSON file without PHP.
	 *
	 * Sent only on 200 text/html pages, never to members (a member prefetch is a full authenticated
	 * render, and XF skips read marking for prefetches: Http/Request.php isPrefetch), never on SPA
	 * frames, and never when the SPA handles guests (its own warm fetch would duplicate it).
	 *
	 * The header is a structured-field string, so the URL must be quoted.  Chrome requires the rule
	 * set to be served as application/speculationrules+json and, when cross-origin, with CORS; a
	 * javaScriptUrl on another host (a CDN) is therefore skipped.
	 */
	protected static function addSpeculationRules(App $app, Response $response): void
	{
		$mode = strval(\XF::options()->ussAccSpeculation ?? 'off');
		$file = State::SPECULATION_FILES[$mode] ?? null;
		if ($file === null
			|| State::$active
			|| \XF::visitor()->user_id
			|| State::spaHandlesGuests()
			|| $response->httpCode() !== 200
			|| $response->contentType() !== 'text/html'
			|| $response->headerExists('Speculation-Rules')
		)
		{
			return;
		}

		$jsBase = rtrim(strval(\XF::config('javaScriptUrl') ?: 'js'), '/');
		if (preg_match('#^([a-z][a-z0-9+.-]*:|//)#i', $jsBase))
		{
			return; // another origin: would need CORS on the rule set
		}

		$pather = $app->container('request.pather');
		$url = $pather($jsBase . '/' . $file, 'base');
		if (!is_string($url) || $url === '' || preg_match('/["\\\\\x00-\x1f\x7f]/', $url))
		{
			return;
		}

		$response->header('Speculation-Rules', '"' . $url . '"');
	}
}
