<?php

namespace USS\Accelerator\Spa;

use XF\Entity\User;
use XF\Http\Request;

use function array_key_exists, explode, implode, is_array, is_string, preg_split, rawurldecode, strpos, strstr, strval, substr, trim;

/**
 * Feature B request state.
 *
 * The SPA client asks for "<page url>?_ussSpa=1" (or "&_ussSpa=1").  The app_pub_start_end listener
 * (Listener\Spa) removes the parameter from the request input, from REQUEST_URI and from the
 * superglobals before the router runs, so routing, $xf.uri / $xf.fullUri (App::getGlobalTemplateData,
 * App.php:2439-2440), breadcrumbs (PAGE_CONTAINER::breadcrumbs compares hrefs with $xf.uri), canonical
 * redirects and every link built from the request never carry it.
 *
 * The controller runs with the normal "html" response type, so assertCanonicalUrl()
 * (Mvc/Controller.php:650-655), assertValidPage() (:740) and every other HTML-only check behave as for
 * a full page, and no CSRF check applies (Mvc/Controller.php:149-166 only checks "js*" types).  Only
 * the rendering changes: the dispatcher_post_dispatch listener switches an "html" reply to
 * RESPONSE_TYPE, Dispatcher::run() renders with that type (Mvc/Dispatcher.php:65-66) and the renderer
 * factory maps it to Spa\Renderer through the renderer.unknown callback (App.php:1863-1898), only
 * while self::$active is true.  A reply of another type (raw file, XML, RSS) is answered with a
 * forceFull marker instead of being rendered.
 */
final class State
{
	public const PARAM = '_ussSpa';

	/** must be lower case: the renderer factory lower-cases the type (App.php:1865) */
	public const RESPONSE_TYPE = 'ussspa';

	/** True for this request when it is an SPA navigation the visitor class is allowed to use. */
	public static $active = false;

	/** fully qualified, so the renderer factory does not prefix XF\Mvc\Renderer\ (App.php:1881-1884) */
	public const RENDERER_CLASS = 'USS\Accelerator\Spa\Renderer';

	/**
	 * Non-empty when this SPA request must be loaded normally (the reason is sent to the client as
	 * uss.forceFull): "type:<reply type>" for a non-HTML reply, "style" for a style outside
	 * ussAccSpaStyleIds, "container" for a page that uses another page container.
	 */
	public static $forceFull = '';

	/** True once the renderer.unknown callback has been wrapped (once per request). */
	protected static $rendererRegistered = false;

	/**
	 * The visitor's user id when Pub\App::start() ended (app_pub_start_end), null before that.
	 * app_pub_complete compares it with the session's user id to detect a login or logout in this
	 * request (DESIGN.md B3 item 4: Clear-Site-Data).
	 */
	public static ?int $startUserId = null;

	/** Guest speculation rule sets (DESIGN.md B3 item 4), relative to the JavaScript base URL. */
	public const SPECULATION_FILES = [
		'conservative' => 'uss/accelerator/speculation-guest.json',
		'moderate' => 'uss/accelerator/speculation-guest-moderate.json',
	];

	/**
	 * True when guests get SPA navigation (ussAccSpa = all).  The guest Speculation-Rules header is
	 * only sent when this is false: SPA warms and speculation would fetch every page twice.
	 */
	public static function spaHandlesGuests(): bool
	{
		$options = \XF::options();

		return !empty($options->ussAccEnabled) && ($options->ussAccSpa ?? 'off') === 'all';
	}

	/**
	 * Asset revision (DESIGN.md B3 item 6): the JS build (jsLastUpdate, bumped by XF whenever JS
	 * changes, App.php:317-320) plus the style's last-modified time (Style::getLastModified()).  The
	 * same value is printed into XF.config.ussAcc.av by the helper_js_global modification; an SPA
	 * frame whose value differs from the open page's makes the client load the page normally.  Both
	 * come from preloaded data: no query.
	 */
	public static function assetRevision(?\XF\Style $style): string
	{
		return \XF::options()->jsLastUpdate . '-' . ($style ? (int) $style->getLastModified() : 0);
	}

	public static function isAllowedFor(User $visitor): bool
	{
		$options = \XF::options();
		if (empty($options->ussAccEnabled))
		{
			return false;
		}

		$mode = $options->ussAccSpa ?? 'off';
		if ($mode === 'all')
		{
			return true;
		}
		if ($mode === 'members')
		{
			return $visitor->user_id > 0;
		}

		return false;
	}

	/**
	 * ussAccSpaStyleIds (staged rollout, DESIGN.md B2 item 9): a comma / space separated list of style
	 * IDs; empty allows every style.  Checked against the style the page is rendered with
	 * (Templater::getStyleId(), set in Pub\App::preRender, Pub/App.php:457-485).
	 */
	public static function isStyleAllowed(int $styleId): bool
	{
		$list = trim(strval(\XF::options()->ussAccSpaStyleIds ?? ''));
		if ($list === '')
		{
			return true;
		}

		foreach (preg_split('/[\s,]+/', $list, -1, PREG_SPLIT_NO_EMPTY) AS $id)
		{
			if ((int) $id === $styleId)
			{
				return true;
			}
		}

		return false;
	}

	/**
	 * Removes the SPA parameter from the request input, the request's server copy of REQUEST_URI /
	 * QUERY_STRING / UNENCODED_URL and the PHP superglobals.  XF\Http\Request has no unset method and
	 * keeps $input / $server protected (Http/Request.php:23-26); since PHP 8.1 reflection reads and
	 * writes protected properties without setAccessible().  Only runs when the parameter is present.
	 * The request is built once per request with "new Request" (App.php:341-345).
	 */
	public static function stripFromRequest(Request $request): void
	{
		$param = self::PARAM;

		$inputProperty = new \ReflectionProperty(Request::class, 'input');
		$input = $inputProperty->getValue($request);
		if (is_array($input) && array_key_exists($param, $input))
		{
			unset($input[$param]);
			$inputProperty->setValue($request, $input);
		}

		$serverProperty = new \ReflectionProperty(Request::class, 'server');
		$server = $serverProperty->getValue($request);
		if (is_array($server))
		{
			$server = self::stripFromServer($server);
			$serverProperty->setValue($request, $server);
		}

		unset($_GET[$param], $_REQUEST[$param]);
		if (isset($_SERVER) && is_array($_SERVER))
		{
			$_SERVER = self::stripFromServer($_SERVER);
		}
	}

	protected static function stripFromServer(array $server): array
	{
		foreach (['REQUEST_URI', 'UNENCODED_URL'] AS $key)
		{
			if (isset($server[$key]) && is_string($server[$key]))
			{
				$server[$key] = self::stripFromUri($server[$key]);
			}
		}

		if (isset($server['QUERY_STRING']) && is_string($server['QUERY_STRING']))
		{
			$server['QUERY_STRING'] = self::stripFromQuery($server['QUERY_STRING']);
		}

		return $server;
	}

	/**
	 * "/threads/a.1/?_ussSpa=1" -> "/threads/a.1/", "/x/?page=2&_ussSpa=1" -> "/x/?page=2",
	 * "/index.php?threads/a.1/&_ussSpa=1" -> "/index.php?threads/a.1/".  Every other byte is kept as
	 * sent (no re-encoding), so the URI still matches what the router and the page cache key see.
	 */
	public static function stripFromUri(string $uri): string
	{
		$queryStart = strpos($uri, '?');
		if ($queryStart === false)
		{
			return $uri;
		}

		$path = substr($uri, 0, $queryStart);
		$query = self::stripFromQuery(substr($uri, $queryStart + 1));

		return $query === '' ? $path : $path . '?' . $query;
	}

	public static function stripFromQuery(string $query): string
	{
		if ($query === '' || strpos($query, self::PARAM) === false)
		{
			return $query;
		}

		$keep = [];
		foreach (explode('&', $query) AS $part)
		{
			$name = strstr($part, '=', true);
			if ($name === false)
			{
				$name = $part;
			}

			if (rawurldecode($name) === self::PARAM)
			{
				continue;
			}

			$keep[] = $part;
		}

		return implode('&', $keep);
	}

	/**
	 * Maps RESPONSE_TYPE to Spa\Renderer (the factory runs extendClass() on it).  Container::extend()
	 * wraps the renderer.unknown service (Container.php:157-184); the default callback returns 'Html' for every
	 * unknown type (App.php:1892-1898), which is kept for every other type and whenever the SPA flag
	 * is off, so a hand-made "?_xfResponseType=ussspa" request without the SPA flag renders HTML.
	 */
	public static function registerRenderer(\XF\App $app): void
	{
		if (self::$rendererRegistered)
		{
			return;
		}

		$app->container()->extend('renderer.unknown', function ($callback)
		{
			return function ($rendererType) use ($callback)
			{
				if ($rendererType === State::RESPONSE_TYPE && State::$active)
				{
					return State::RENDERER_CLASS;
				}

				return $callback($rendererType);
			};
		});

		self::$rendererRegistered = true;
	}
}
