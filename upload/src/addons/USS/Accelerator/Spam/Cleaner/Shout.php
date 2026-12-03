<?php

namespace USS\Accelerator\Spam\Cleaner;

use USS\Accelerator\Repository\ShoutRepository;
use XF\Spam\Cleaner\AbstractHandler;

/**
 * Spam cleaner: deletes all shouts of the member (hard delete in batches; shouts have no soft-delete
 * state to restore) and tells open shoutboxes to resync once.
 */
class Shout extends AbstractHandler
{
	/**
	 * Like the core message handlers: only when the moderator chose to delete the member's messages.
	 */
	#[\Override]
	public function canCleanUp(array $options = [])
	{
		return !empty($options['delete_messages']);
	}

	#[\Override]
	public function cleanUp(array &$log, &$error = null)
	{
		$count = \XF::repository(ShoutRepository::class)->deleteByUser((int) $this->user->user_id);
		if ($count)
		{
			$log['uss_acc_shout'] = ['count' => $count];
		}

		return true;
	}

	/**
	 * Deleted shouts cannot come back; nothing to restore.
	 */
	#[\Override]
	public function restore(array $log, &$error = null)
	{
		return true;
	}
}
