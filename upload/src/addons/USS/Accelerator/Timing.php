<?php

namespace USS\Accelerator;

use XF\Http\Response;
use XF\Pub\App as PubApp;

use function microtime, round, sprintf;

/**
 * Server-Timing collector (DESIGN.md A7).
 *
 * dispatcher_pre_render / dispatcher_post_render (src/XF/Mvc/Dispatcher.php:405-426) bracket the
 * render; app_pub_complete adds the headers. With ussAccServerTiming = off (the default) the two
 * render hooks return after one memoised option check and no header is added.
 */
final class Timing
{
	private static ?bool $active = null;

	/** ussAccServerTiming = 'admin', read once by isActive(). */
	private static bool $adminOnly = false;

	private static ?float $renderStart = null;

	private static ?float $renderEnd = null;

	/**
	 * Whether timing is collected for this request. Memoised; the visitor check for the "admin"
	 * mode happens in apply(), because the visitor may not be known on the first call.
	 */
	public static function isActive(): bool
	{
		if (self::$active !== null)
		{
			return self::$active;
		}

		$active = false;

		try
		{
			$options = \XF::options();
			$mode = (string) ($options['ussAccServerTiming'] ?? '');
			$active = !empty($options['ussAccEnabled']) && ($mode === 'admin' || $mode === 'all');
			self::$adminOnly = $mode === 'admin';
		}
		catch (\Throwable $e)
		{
			$active = false;
		}

		self::$active = $active;

		return $active;
	}

	public static function renderStart(): void
	{
		if (self::isActive())
		{
			self::$renderStart = microtime(true);
		}
	}

	public static function renderEnd(): void
	{
		if (self::isActive())
		{
			self::$renderEnd = microtime(true);
		}
	}

	/**
	 * Adds Server-Timing and X-USS-Acc to the response.
	 */
	public static function apply(PubApp $app, Response $response): void
	{
		if (!self::isActive())
		{
			return;
		}

		$visitor = \XF::visitor();
		if (!$visitor->user_id)
		{
			// Never on guest responses, in either mode: the nginx guest cache stores headers with the
			// body (app_pub_complete fires before send(), src/XF.php:900) and would replay one
			// request's timings and query count to every guest for the cache lifetime.
			return;
		}

		if (self::$adminOnly && !$visitor->is_admin)
		{
			return;
		}

		$now = microtime(true);
		$start = (float) $app->container('time.granular');

		$parts = [];
		$parts[] = sprintf('app;dur=%.1f', ($now - $start) * 1000);

		if (self::$renderStart !== null)
		{
			$parts[] = sprintf('dispatch;dur=%.1f', (self::$renderStart - $start) * 1000);

			if (self::$renderEnd !== null)
			{
				$parts[] = sprintf('render;dur=%.1f', (self::$renderEnd - self::$renderStart) * 1000);
			}
		}

		$container = $app->container();
		if ($container->isCached('db'))
		{
			// The counter is incremented for every query, debug mode or not
			// (src/XF/Db/AbstractAdapter.php:599-601).
			$parts[] = sprintf('db;desc="%d queries"', \XF::db()->getQueryCount());
		}

		$rc = RenderCache::getCounters();
		$parts[] = sprintf('rc;desc="hit %d miss %d skip %d"', $rc['hits'], $rc['misses'], $rc['skips']);

		$response->header('Server-Timing', implode(', ', $parts));
		$response->header('X-USS-Acc', sprintf('rc=%d/%d/%d', $rc['hits'], $rc['misses'], $rc['skips']));
	}

	/**
	 * Milliseconds, for callers that want to log the numbers.
	 */
	public static function getRenderMs(): ?float
	{
		if (self::$renderStart === null || self::$renderEnd === null)
		{
			return null;
		}

		return round((self::$renderEnd - self::$renderStart) * 1000, 1);
	}
}
