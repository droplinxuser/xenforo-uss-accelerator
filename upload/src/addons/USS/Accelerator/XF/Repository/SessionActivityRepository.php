<?php

namespace USS\Accelerator\XF\Repository;

use USS\Accelerator\Defer;
use XF\Pub\App as PubApp;

use function intval, is_array;

/**
 * DESIGN.md A3: write a member's xf_session_activity row at most once per ussAccActivityInterval
 * seconds, after the response.
 *
 * Core runs SELECT view_date + UPDATE/REPLACE on every non-XHR member page and only skips a write
 * within the same second (src/XF/Repository/SessionActivityRepository.php:131-177). view_date,
 * xf_user.last_activity (copied from this table by the hourly clean-up) and the "current location"
 * in the online list all lag by up to the interval. Online status compares view_date with the
 * onlineStatusTimeout option (15 minutes by default), so it is unaffected only while the interval
 * stays well below that timeout: with a short timeout, an active member can show as offline for up
 * to the interval.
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
