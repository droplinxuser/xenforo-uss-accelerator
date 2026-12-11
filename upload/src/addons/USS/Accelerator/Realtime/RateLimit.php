<?php

namespace USS\Accelerator\Realtime;

use function intdiv, is_object, max, method_exists;

/**
 * Fixed one-minute window counters in the XF cache, shared by the live routes (LiveController) and the
 * shoutbox (ShoutController).  No database write, no query.
 *
 * With SV RedisCache the count is one atomic INCR (plus an EXPIRE on a window's first call), so
 * parallel requests cannot pass the cap together.  Other cache providers fall back to read-then-write,
 * which bounds normal browser load but not a hostile client (nginx limit_req does that, README).
 * Without a configured XF cache nothing is limited.
 */
final class RateLimit
{
	/** a little longer than the window, so a slow clock edge never resets it early */
	private const int TTL = 90;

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

			$count = self::increment($cache, $key);
			if ($count === null)
			{
				$item = $cache->getItem($key);
				$count = ($item->isHit() ? (int) $item->get() : 0) + 1;
				if ($count <= $perMinute)
				{
					$item->set($count);
					$item->expiresAfter(self::TTL);
					$cache->save($item);
				}
			}

			if ($count > $perMinute)
			{
				return max(1, ($window + 1) * 60 - $now);
			}
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
		}

		return 0;
	}

	/**
	 * The new count after an atomic increment, or null when the cache gives no Redis client (the caller
	 * then reads and writes the item).  The counter is a plain Redis integer under the cache's
	 * namespace, read by nothing but this class.
	 */
	private static function increment(object $cache, string $key): ?int
	{
		if (!method_exists($cache, 'getCredis') || !method_exists($cache, 'getNamespacedId'))
		{
			return null;
		}

		$redis = $cache->getCredis(false);
		if (!is_object($redis))
		{
			return null;
		}

		$id = $cache->getNamespacedId('ussAccRl_' . $key);
		$count = (int) $redis->incr($id);
		if ($count === 1)
		{
			$redis->expire($id, self::TTL);
		}

		return $count;
	}
}
