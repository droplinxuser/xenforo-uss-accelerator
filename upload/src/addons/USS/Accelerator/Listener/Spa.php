<?php

namespace USS\Accelerator\Listener;

use USS\Accelerator\Spa\State;
use XF\Http\Response;
use XF\Mvc\Dispatcher;
use XF\Mvc\Reply\AbstractReply;
use XF\Mvc\RouteMatch;
use XF\Pub\App;

use function array_map, in_array, json_encode, preg_replace, strtolower, strval;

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
	 * The guest speculation rules themselves are inline (renderSpeculationRules()).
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
				// a logout leaves the session not started (XF 2.3 LoginPlugin::logoutVisitor()), so a
				// member's request whose session is gone by now changed the user too
				$userId = $session->isStarted() ? (int) $session->get('userId') : 0;
				if ($userId !== State::$startUserId)
				{
					// prerenderCache too: Chromium treats the two as separate (we never prerender,
					// but third-party rules or Cloudflare Speed Brain might).  Merged with what is
					// already there: XF's logout sends "cache" (LoginPlugin::clearSiteData()).
					$have = (string) $response->header('Clear-Site-Data');
					$want = $have === '' ? [] : array_map('trim', explode(',', $have));
					foreach (['"prefetchCache"', '"prerenderCache"'] AS $type)
					{
						if (!in_array($type, $want, true))
						{
							$want[] = $type;
						}
					}
					$response->header('Clear-Site-Data', implode(', ', $want));

					return;
				}
			}
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
		}
	}

	/**
	 * Guest-only inline speculation rules (prefetch, document rules, conservative or moderate
	 * eagerness), DESIGN.md B3 item 4, printed by
	 * <xf:callback class="USS\Accelerator\Listener\Spa" method="renderSpeculationRules" /> in
	 * uss_acc_page_js (part of PAGE_CONTAINER).  Inline rather than a Speculation-Rules header: a
	 * header rule set is ignored unless the web server sends it as application/speculationrules+json,
	 * which stock nginx configs do not, and the paths can carry the forum's base path here.
	 *
	 * The output is the same for every guest, so the page stays guest-cacheable (XF's page cache and
	 * nginx's).  Printed only on 200 pages, never to members (a member prefetch is a full
	 * authenticated render, and XF skips read marking for prefetches: Http/Request.php isPrefetch),
	 * never in SPA frames (they use uss_acc_spa_frame), and never when the SPA handles guests (its own
	 * warm fetch would duplicate it).  Needs friendly URLs: the patterns match /threads/... paths.
	 * Template callbacks run as callback($contents, $params, $templater) (Templater.php callback()).
	 */
	public static function renderSpeculationRules($contents = '', $params = [], $templater = null): string
	{
		try
		{
			$options = \XF::options();
			$mode = strval($options->ussAccSpeculation ?? 'off');
			if (($mode !== 'conservative' && $mode !== 'moderate')
				|| empty($options->ussAccEnabled)
				|| empty($options->useFriendlyUrls)
				|| State::$active
				|| \XF::visitor()->user_id
				|| State::spaHandlesGuests()
				|| \XF::app()->response()->httpCode() !== 200
			)
			{
				return '';
			}

			$pather = \XF::app()->container('request.pather');
			$base = strval($pather('', 'base'));
			if ($base === '' || $base[0] !== '/')
			{
				$base = '/';
			}
			// URL pattern syntax characters in the base path are matched literally
			$base = strval(preg_replace('/[\\\\*+?(){}:]/', '\\\\$0', $base));

			$path = static function (string $suffix) use ($base): string
			{
				return $base . $suffix;
			};

			$rules = [
				'prefetch' => [[
					'source' => 'document',
					'where' => [
						'and' => [
							['href_matches' => array_map($path, [
								'', 'forums/*', 'threads/*', 'categories/*', 'tags/*', 'whats-new/',
							])],
							['not' => ['href_matches' => array_map($path, [
								'threads/*/reply', 'threads/*/watch', 'threads/*/report', 'threads/*/edit',
								'threads/*/delete', 'forums/*/post-thread', 'forums/*/watch',
								'forums/*/mark-read', 'tags/*/edit',
							])]],
							['not' => ['href_matches' => ['pathname' => $base . '*', 'search' => '*_xfToken=*']]],
							['not' => ['selector_matches' => '[data-xf-click], [data-uss-spa="false"], [rel~="nofollow"], '
								. '[download], [target="_blank"], [href*="?t="], [href*="&t="], .js-noSpeculate']],
						],
					],
					'eagerness' => $mode,
				]],
			];

			$json = json_encode($rules, JSON_UNESCAPED_SLASHES | JSON_HEX_TAG | JSON_HEX_AMP | JSON_THROW_ON_ERROR);

			return '<script type="speculationrules">' . $json . '</script>';
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');

			return '';
		}
	}
}
