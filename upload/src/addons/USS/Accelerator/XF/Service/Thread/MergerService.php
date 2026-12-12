<?php

namespace USS\Accelerator\XF\Service\Thread;

use USS\Accelerator\Realtime\Publisher;

/**
 * Feature C2 (1.1.3): merged threads.  Core moves the source threads' posts with raw UPDATEs and then
 * deletes the source threads or turns them into redirects, so one `thread_state` per source thread is
 * queued (not one signal per post): its viewers re-fetch the posts they show with thread_id pinned to
 * the source thread, live/post reports them gone and they fade out.  The target thread's viewers see
 * the merged posts on their next page load.  Queued only; Publisher sends it after the response, and
 * coalesces it with the one a deleted source thread queues itself (XF\Entity\Thread).  Moderated source
 * threads are included (1.2.7): their moderators and author may have them open.
 */
class MergerService extends XFCP_MergerService
{
	#[\Override]
	public function merge($sourceThreadsRaw)
	{
		$threadIds = [];
		$threads = $sourceThreadsRaw instanceof \XF\Mvc\Entity\AbstractCollection
			? $sourceThreadsRaw->toArray()
			: ($sourceThreadsRaw instanceof \XF\Entity\Thread ? [$sourceThreadsRaw] : (array) $sourceThreadsRaw);
		foreach ($threads AS $thread)
		{
			if ($thread instanceof \XF\Entity\Thread && $thread->thread_id)
			{
				$threadIds[] = (int) $thread->thread_id;
			}
		}

		$result = parent::merge($sourceThreadsRaw);

		if ($result)
		{
			$target = (int) $this->getTarget()->thread_id;
			foreach ($threadIds AS $threadId)
			{
				if ($threadId !== $target)
				{
					// never throws (Publisher logs its own failures)
					Publisher::queueThreadState($threadId);
				}
			}
		}

		return $result;
	}
}
