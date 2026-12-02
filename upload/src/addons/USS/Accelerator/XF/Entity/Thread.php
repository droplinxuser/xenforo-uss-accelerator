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
 */
class Thread extends XFCP_Thread
{
	#[\Override]
	protected function _postSave()
	{
		parent::_postSave();

		if ($this->isUpdate() && $this->isStateChanged('discussion_state', 'visible') === 'leave')
		{
			Publisher::queueThreadState((int) $this->thread_id);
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
