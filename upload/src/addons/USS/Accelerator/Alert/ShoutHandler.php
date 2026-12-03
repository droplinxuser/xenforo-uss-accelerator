<?php

namespace USS\Accelerator\Alert;

use USS\Accelerator\Entity\Shout;
use USS\Accelerator\Repository\ShoutRepository;
use XF\Alert\AbstractHandler;
use XF\Mvc\Entity\Entity;

/**
 * Alerts on shouts: 'mention' (Service\Shout\NotifierService) and 'reaction' (core reaction system).
 * Templates alert_uss_acc_shout_{action} and push_uss_acc_shout_{action}.
 *
 * @extends AbstractHandler<Shout>
 */
class ShoutHandler extends AbstractHandler
{
	#[\Override]
	public function getEntityWith()
	{
		return ['User'];
	}

	/**
	 * @param Shout $entity
	 */
	#[\Override]
	public function canViewContent(Entity $entity, &$error = null)
	{
		return $entity->canView($error);
	}

	/**
	 * Shown on the alert preferences page only to members who may use the shoutbox (feature on, view
	 * permission), like core hides profile post options from members who cannot view profile posts.
	 */
	#[\Override]
	public function getOptOutActions()
	{
		if (!ShoutRepository::isEnabled() || !\XF::visitor()->hasPermission('ussAccShoutbox', 'view'))
		{
			return [];
		}

		return ['mention', 'reaction'];
	}

	#[\Override]
	public function getOptOutDisplayOrder()
	{
		return 31000;
	}
}
