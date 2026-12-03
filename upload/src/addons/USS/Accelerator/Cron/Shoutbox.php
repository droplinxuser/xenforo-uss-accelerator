<?php

namespace USS\Accelerator\Cron;

use USS\Accelerator\Repository\ShoutBanRepository;
use USS\Accelerator\Repository\ShoutRepository;

/**
 * Cron entry ussAccShoutboxPurge (four times an hour).
 */
class Shoutbox
{
	/**
	 * Retention (only while the shoutbox is on), then the bans: expired rows are deleted and the ban
	 * registry is rebuilt every run, which also heals it after bans were removed with a deleted member
	 * (user_delete_clean_init) or edited outside the entity.
	 */
	public static function purge(): void
	{
		try
		{
			if (ShoutRepository::isEnabled())
			{
				\XF::repository(ShoutRepository::class)->purge();
			}

			$banRepo = \XF::repository(ShoutBanRepository::class);
			$banRepo->liftExpired();
			$banRepo->rebuildBanCache();
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
		}
	}
}
