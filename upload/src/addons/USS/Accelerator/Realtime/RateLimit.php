<?php

namespace USS\Accelerator\Realtime;

use function intdiv, max;

/**
 * Fixed one-minute window counters in the XF cache, shared by the live routes (LiveController) and the
 * shoutbox (ShoutController).  No database write, no query: one cache round trip per call.
 *
 * The count is not atomic (read, then write): parallel requests can pass the cap together, so it bounds
 * normal browser load, not a hostile client (nginx limit_req does that, README).  Without a configured
 * XF cache nothing is limited.
 */
final class RateLimit
{
	/**
	 * Count one call for $prefix . $id in the current minute.  Returns 0 when the call may proceed
	 * (or $perMinute is 0 = no cap), else the seconds until the window ends (at least 1).
	 */
	public static function retryAfter(string $prefix, int $id, int $perMinute): int
	{
		if ($perMinute <= 0)
		{
			return 0;
		}

		try
		{
			$cache = \XF::app()->cache('', true, false);
			if (!$cache)
			{
				return 0;
			}

			$now = \XF::$time;
			$window = intdiv($now, 60);
			$key = $prefix . $id . '_' . $window;

			$item = $cache->getItem($key);
			$count = $item->isHit() ? (int) $item->get() : 0;
			if ($count >= $perMinute)
			{
				return max(1, ($window + 1) * 60 - $now);
			}

			// a little longer than the window, so a slow clock edge never resets it early
			$item->set($count + 1);
			$item->expiresAfter(90);
			$cache->save($item);
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
		}

		return 0;
	}
}
