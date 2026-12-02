<?php

namespace USS\Accelerator\XF\Repository;

use USS\Accelerator\Defer;
use XF\Pub\App as PubApp;

use function intdiv, intval, is_array, max, min;

/**
 * DESIGN.md A3: write a member's xf_session_activity row at most once per ussAccActivityInterval
 * seconds, after the response.
 *
 * Core runs SELECT view_date + UPDATE/REPLACE on every non-XHR member page and only skips a write
 * within the same second (src/XF/Repository/SessionActivityRepository.php:131-177). view_date,
 * xf_user.last_activity (copied from this table by the hourly clean-up) and the "current location"
 * in the online list all lag by up to the effective interval. Online status compares view_date with
 * the onlineStatusTimeout option (minutes, 15 by default), so the effective interval is capped at a
 * tenth of that timeout (onlineStatusTimeout * 60 / 10 seconds, 90 s by default): an active member
 * gets at least ten writes per timeout window and does not drop out of the online list.
 *
 * The time of the last real write is kept in the session as [user_id, time] under "ussAccAct". It
 * changes once per interval, so it does not defeat the session write elision (A4).
 * Guests (user_id 0, including PageCache::setSessionActivity's call) always take the core path:
 * guest sessions must not gain session data.
 */
class SessionActivityRepository extends XFCP_SessionActivityRepository
{
	#[\Override]
	public function updateSessionActivity($userId, $ip, $controller, $action, array $params, $viewState, $robotKey)
	{
		$userId = intval($userId);
		$interval = $userId > 0 ? $this->ussAccInterval() : 0;
		if ($interval <= 0)
		{
			return parent::updateSessionActivity($userId, $ip, $controller, $action, $params, $viewState, $robotKey);
		}

		try
		{
			$app = \XF::app();
			$session = $app->session();
			if (!$session->isStarted())
			{
				return parent::updateSessionActivity($userId, $ip, $controller, $action, $params, $viewState, $robotKey);
			}

			$marker = $session->get('ussAccAct');
			if (
				is_array($marker)
				&& intval($marker[0] ?? 0) === $userId
			)
			{
				$age = \XF::$time - intval($marker[1] ?? 0);
				if ($age >= 0 && $age < $interval)
				{
					return null;
				}
			}

			$session->set('ussAccAct', [$userId, \XF::$time]);
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');

			return parent::updateSessionActivity($userId, $ip, $controller, $action, $params, $viewState, $robotKey);
		}

		// A closure keeps the class scope: parent:: is this extension's parent.
		Defer::push(function () use ($userId, $ip, $controller, $action, $params, $viewState, $robotKey): void
		{
			parent::updateSessionActivity($userId, $ip, $controller, $action, $params, $viewState, $robotKey);
		}, 'ussAccActivity');

		return null;
	}

	private function ussAccInterval(): int
	{
		static $interval = null;

		if ($interval === null)
		{
			$interval = 0;

			try
			{
				if (\XF::app() instanceof PubApp)
				{
					$options = \XF::options();
					if (!empty($options['ussAccEnabled']))
					{
						$interval = max(0, intval($options['ussAccActivityInterval'] ?? 0));

						// At least ten writes per online-status window (onlineStatusTimeout is in minutes),
						// so a throttled member never shows as offline while active.
						$timeout = intval($options['onlineStatusTimeout'] ?? 0);
						if ($interval > 0 && $timeout > 0)
						{
							$interval = min($interval, max(1, intdiv($timeout * 60, 10)));
						}
					}
				}
			}
			catch (\Throwable $e)
			{
				$interval = 0;
			}
		}

		return $interval;
	}
}
