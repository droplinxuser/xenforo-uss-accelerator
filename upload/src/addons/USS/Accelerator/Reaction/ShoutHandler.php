<?php

namespace USS\Accelerator\Reaction;

use USS\Accelerator\Entity\Shout;
use XF\Entity\ReactionContent;
use XF\Entity\User;
use XF\Mvc\Entity\Entity;
use XF\Reaction\AbstractHandler;

/**
 * Reactions ("likes") on shouts through XF's reaction system: toggle, list overlay, alert with opt-out.
 * updateContentReactions() saves the shout, so Shout::_postSave() publishes `shout_up` with the new ver.
 *
 * Not counted: shouts are short-lived chat and never change a member's reaction score.  No news feed.
 *
 * @extends AbstractHandler<Shout>
 */
class ShoutHandler extends AbstractHandler
{
	#[\Override]
	public function reactionsCounted(Entity $entity)
	{
		return false;
	}

	#[\Override]
	public function getEntityWith()
	{
		return ['User'];
	}

	#[\Override]
	public function publishReactionNewsFeed(User $sender, $contentId, Entity $content, $reactionId)
	{
	}

	#[\Override]
	public function unpublishReactionNewsFeed(ReactionContent $reactionContent)
	{
	}
}
