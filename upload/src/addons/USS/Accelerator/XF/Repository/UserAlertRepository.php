<?php

namespace USS\Accelerator\XF\Repository;

use USS\Accelerator\Realtime\Config;
use USS\Accelerator\Realtime\Publisher;
use XF\Entity\User;
use XF\Mvc\Entity\Finder;

/**
 * Feature C: queue a badge-count publish whenever a user's alerts_unviewed can change.
 *
 * The badge shows alerts_unviewed (Mvc\Renderer\Json::addDefaultJsonParams, core.js updateVisitorCounts),
 * so only paths that change it are hooked:
 *  - insertAlert()                      (UserAlert::_postSave bumps the counters with raw SQL)
 *  - markAllUserAlertsViewedOrRead()    (alerts popup / alerts page / mark all read)
 *  - markUserAlertsViewedOrRead()       (single alert, alerts for content, specific alerts)
 *  - deleteAlertsInternal()             (unreact / unlike / unfollow / prune remove unviewed alerts)
 * markUserAlertsUnread() only changes alerts_unread, which no badge shows, so it is left alone.
 *
 * Publisher only records the user id here (we may be inside a transaction); it re-reads the counters
 * after the response.
 */
class UserAlertRepository extends XFCP_UserAlertRepository
{
	#[\Override]
	public function insertAlert(
		$receiverId,
		$senderId,
		$senderName,
		$contentType,
		$contentId,
		$action,
		array $extra = [],
		array $options = []
	)
	{
		$result = parent::insertAlert(
			$receiverId,
			$senderId,
			$senderName,
			$contentType,
			$contentId,
			$action,
			$extra,
			$options
		);

		if ($result)
		{
			Publisher::queueCounts((int) $receiverId);
		}

		return $result;
	}

	#[\Override]
	protected function markAllUserAlertsViewedOrRead(
		User $user,
		?int $viewDate = null,
		bool $markRead = false
	): void
	{
		$before = (int) $user->alerts_unviewed;

		parent::markAllUserAlertsViewedOrRead($user, $viewDate, $markRead);

		// parent returns early for prefetch requests without touching the counters
		if ($user->user_id && $before !== (int) $user->alerts_unviewed)
		{
			Publisher::queueCounts((int) $user->user_id);
		}
	}

	#[\Override]
	protected function markUserAlertsViewedOrRead(
		User $user,
		array $alertIds,
		?int $viewDate = null,
		bool $markRead = false,
		bool $updateAlertEntities = false
	): void
	{
		$before = (int) $user->alerts_unviewed;

		parent::markUserAlertsViewedOrRead($user, $alertIds, $viewDate, $markRead, $updateAlertEntities);

		if ($user->user_id && $before !== (int) $user->alerts_unviewed)
		{
			Publisher::queueCounts((int) $user->user_id);
		}
	}

	#[\Override]
	protected function deleteAlertsInternal(Finder $matches)
	{
		$affected = [];

		// The receivers are only known from the rows being deleted.  This repeats the parent's own
		// SELECT (fetchColumns does not modify the finder) and only when publishing is configured,
		// so the default path is unchanged.
		if (Config::get()->canPublish())
		{
			try
			{
				$rows = $matches->fetchColumns('alerted_user_id', 'view_date');
				foreach ($rows AS $row)
				{
					if (empty($row['view_date']))
					{
						$affected[(int) $row['alerted_user_id']] = true;
					}
				}
			}
			catch (\Throwable $e)
			{
				\XF::logException($e, false, 'USS Accelerator: ');
				$affected = [];
			}
		}

		$deleted = parent::deleteAlertsInternal($matches);

		if ($deleted && $affected)
		{
			Publisher::queueCounts(array_keys($affected));
		}

		return $deleted;
	}
}
