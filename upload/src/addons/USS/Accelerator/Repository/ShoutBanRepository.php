<?php

namespace USS\Accelerator\Repository;

use XF\Mvc\Entity\Repository;

use function is_array;

/**
 * Shoutbox bans (1.2.0).  The table xf_uss_acc_shout_ban is the record; the data-registry key
 * REGISTRY_KEY mirrors the active ones as [user_id => end_date] (0 = permanent).  Only shoutbox paths
 * read it (shoutbox render, shouts/*, the shout token), so other pages never load it.  The registry is
 * rebuilt on every ban save and delete, and by the purge cron (expiries, bans removed with a deleted
 * member).
 */
class ShoutBanRepository extends Repository
{
	public const string REGISTRY_KEY = 'ussAccShoutBans';

	/**
	 * @return array<int, int> user id => end date (0 = permanent); may hold expired entries until the cron
	 */
	public function getBans(): array
	{
		$bans = $this->app()->registry()->get(self::REGISTRY_KEY);

		return is_array($bans) ? $bans : [];
	}

	/**
	 * null = not banned (or the ban has expired); 0 = banned permanently; otherwise the end time.
	 */
	public function getActiveBanEnd(int $userId): ?int
	{
		if ($userId <= 0)
		{
			return null;
		}

		$bans = $this->getBans();
		if (!isset($bans[$userId]))
		{
			return null;
		}

		$end = (int) $bans[$userId];
		if ($end === 0)
		{
			return 0;
		}

		return $end > \XF::$time ? $end : null;
	}

	/**
	 * @return array<int, int> the active bans just stored
	 */
	public function rebuildBanCache(): array
	{
		$rows = $this->db()->fetchPairs(
			'SELECT user_id, end_date
				FROM xf_uss_acc_shout_ban
				WHERE end_date = 0 OR end_date > ?',
			\XF::$time
		);

		$bans = [];
		foreach ($rows AS $userId => $endDate)
		{
			$bans[(int) $userId] = (int) $endDate;
		}

		// always stored, also when empty: a missing key would be re-read from MySQL on every request
		// (written only when it changed: the cron runs this every 15 minutes, a DB and cache write each time)
		$registry = $this->app()->registry();
		$current = $registry->get(self::REGISTRY_KEY);
		if (!is_array($current) || $current != $bans)
		{
			$registry->set(self::REGISTRY_KEY, $bans);
		}

		return $bans;
	}

	/**
	 * Delete expired bans.  The caller rebuilds the registry.
	 *
	 * @return int rows deleted
	 */
	public function liftExpired(): int
	{
		return (int) $this->db()->delete(
			'xf_uss_acc_shout_ban',
			'end_date > 0 AND end_date <= ?',
			\XF::$time
		);
	}
}
