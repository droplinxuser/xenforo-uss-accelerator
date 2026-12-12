<?php

namespace USS\Accelerator\XF\Entity;

use USS\Accelerator\Realtime\Publisher;

/**
 * Feature C2 (1.1.3): thread-level signal.  A thread that leaves 'visible' (soft-deleted or sent to the
 * approval queue), is hard-deleted, or is merged into another (USS\Accelerator\XF\Service\Thread\MergerService)
 * publishes `thread_state` on its own channel.  No state: subscribers re-fetch the posts their page
 * shows through uss-acc/live/post, whose Post::canView() checks the thread too, so they fade out for
 * viewers who may no longer see them (and for everyone after a merge, the batch being pinned to this
 * thread_id) and re-render for viewers with viewDeleted / viewModerated.
 *
 * Threads that were never visible (moderated, then deleted) send nothing, as for posts.
 *
 * A thread that enters 'visible' (approved or undeleted) sends `forum` on its forum's channel (1.2.5,
 * live forum activity; Publisher::queueForum).
 *
 * A visible thread moved to another forum sends `thread_move` (1.2.7): clients re-check their token for
 * the channel, so viewers who may not see the new forum are dropped at once (thread_state does the same).
 */
class Thread extends XFCP_Thread
{
	#[\Override]
	protected function _postSave()
	{
		parent::_postSave();

		if (!$this->isUpdate())
		{
			return;
		}

		$visibility = $this->isStateChanged('discussion_state', 'visible');
		if ($visibility === 'leave')
		{
			Publisher::queueThreadState((int) $this->thread_id);
		}
		else if ($visibility === 'enter')
		{
			// live forum activity (1.2.5): an approved or undeleted thread appears in the forum's list (its
			// first post stayed 'visible' meanwhile, so Post sends nothing for it); queueForum checks the option
			Publisher::queueForum((int) $this->node_id, (int) $this->user_id);
		}

		// a visible thread moved to another forum (1.2.7): viewers re-check their token for it; one that left
		// 'visible' in the same save already sends thread_state, which re-checks too
		if ($this->isChanged('node_id') && $visibility !== 'leave' && $this->discussion_state === 'visible')
		{
			Publisher::queueThreadMove((int) $this->thread_id);
		}
	}

	#[\Override]
	protected function _postDelete()
	{
		parent::_postDelete();

		if ($this->getExistingValue('discussion_state') !== 'moderated')
		{
			Publisher::queueThreadState((int) $this->thread_id);
		}
	}
}
