<?php

namespace USS\Accelerator\XF\Entity;

use USS\Accelerator\Realtime\Config;
use USS\Accelerator\Realtime\Publisher;

/**
 * Feature C: a post became visible in a thread (Post::_postSave, Post.php:550-600):
 *  - postInsertedVisible(): a new visible reply
 *  - postMadeVisible():     approved or undeleted
 * Only {thread_id, post_id, user_id, post_date} is published, after commit; viewers fetch the posts through
 * threads/new-posts, which applies their own permissions and ignore list.  user_id lets the author's
 * own tabs skip the notice for their own reply (DESIGN.md B3.17).
 */
class Post extends XFCP_Post
{
	#[\Override]
	protected function postInsertedVisible()
	{
		parent::postInsertedVisible();

		$this->ussAccRtQueuePost();
	}

	#[\Override]
	protected function postMadeVisible()
	{
		parent::postMadeVisible();

		$this->ussAccRtQueuePost();
	}

	protected function ussAccRtQueuePost(): void
	{
		try
		{
			// options only: nothing else runs when the feature is off
			$config = Config::get();
			if (!$config->threads || !$config->canPublish())
			{
				return;
			}

			// The first post is inserted while the thread is being created: nobody watches its channel.
			if ($this->isFirstPost())
			{
				return;
			}

			Publisher::queuePost((int) $this->thread_id, (int) $this->post_id, (int) $this->post_date, (int) $this->user_id);
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
		}
	}
}
