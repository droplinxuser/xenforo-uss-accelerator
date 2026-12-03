<?php

namespace USS\Accelerator\ModeratorLog;

use USS\Accelerator\Entity\Shout;
use XF\Entity\ModeratorLog;
use XF\Entity\User;
use XF\ModeratorLog\AbstractHandler;
use XF\Mvc\Entity\Entity;

/**
 * Moderator log entries for shouts: 'edit' (message change) and 'delete_hard'.  A member acting on their
 * own shout is never logged.  Phrases mod_log.uss_acc_shout_{action}.
 *
 * @extends AbstractHandler<Shout>
 */
class ShoutHandler extends AbstractHandler
{
	#[\Override]
	public function isLoggable(Entity $content, $action, User $actor)
	{
		if ($actor->user_id && $actor->user_id == $content->user_id)
		{
			return false;
		}

		return parent::isLoggable($content, $action, $actor);
	}

	#[\Override]
	protected function getLogActionForChange(Entity $content, $field, $newValue, $oldValue)
	{
		return $field === 'message' ? 'edit' : false;
	}

	/**
	 * @param Shout $content
	 */
	#[\Override]
	protected function setupLogEntityContent(ModeratorLog $log, Entity $content)
	{
		$log->content_user_id = $content->user_id;
		$log->content_username = $content->username;
		$log->content_title = '';
		$log->content_url = \XF::app()->router('public')->buildLink('nopath:shouts') . '#shout-' . $content->shout_id;

		// XenForo 2.3 requires both discussion columns on every moderator log row. A shout has no
		// thread or profile to point at, so the shout itself is the discussion: this keeps each
		// shout's entries together and findable by ModeratorLogRepository::findLogsForDiscussion().
		$log->discussion_content_type = 'uss_acc_shout';
		$log->discussion_content_id = (int) $content->shout_id;
	}

	#[\Override]
	public function getContentTitle(ModeratorLog $log)
	{
		return \XF::phrase('uss_acc_shout_by_x', [
			'username' => $log->content_username,
		])->render('raw');
	}
}
