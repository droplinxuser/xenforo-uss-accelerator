<?php

namespace USS\Accelerator\XF\Service\Post;

use USS\Accelerator\Realtime\Config;
use USS\Accelerator\Realtime\Publisher;

use function count;

/**
 * Feature C2 (1.1.3): moved posts.  Core moves them with a raw UPDATE of xf_post.thread_id, so no Post
 * entity save (and no Post::_postSave signal) happens.  After a successful move:
 *  - the old thread gets `post_state` for each moved post: its viewers re-fetch with thread_id pinned
 *    to the old thread, live/post reports the id gone and the post fades out;
 *  - the target thread gets `post` for each moved visible post: on a live page it is fetched by id when
 *    it falls between the posts shown (it keeps its old post_date, see realtime.js onThread 'post').
 *
 * A move of more than PER_POST_MAX posts sends one `thread_state` per old thread instead (its viewers
 * re-fetch the posts they show, pinned to that thread) and nothing to the target thread, whose viewers
 * see the moved posts on their next load, as after a merge.  That keeps a large move from making every
 * target viewer render hundreds of posts at once, or from filling Publisher's per-request event cap.
 *
 * Moderated posts send nothing (never visible to subscribers, as in XF\Entity\Post).  Everything is
 * queued only; Publisher sends it after the response.
 */
class MoverService extends XFCP_MoverService
{
	/** per-post signals up to this many moved posts (one live/post batch) */
	private const int PER_POST_MAX = 20;

	#[\Override]
	public function move($sourcePostsRaw)
	{
		// post id => [old thread id, state, date, author], read before core's raw UPDATE moves them
		$before = [];
		try
		{
			$config = Config::get();
			if ($config->liveThreads && $config->canPublish())
			{
				$posts = $sourcePostsRaw instanceof \XF\Mvc\Entity\AbstractCollection
					? $sourcePostsRaw->toArray()
					: ($sourcePostsRaw instanceof \XF\Entity\Post ? [$sourcePostsRaw] : (array) $sourcePostsRaw);
				foreach ($posts AS $post)
				{
					if ($post instanceof \XF\Entity\Post && $post->post_id && $post->message_state !== 'moderated')
					{
						$before[(int) $post->post_id] = [
							(int) $post->thread_id,
							(string) $post->message_state,
							(int) $post->post_date,
							(int) $post->user_id,
						];
					}
				}
			}
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
			$before = [];
		}

		$result = parent::move($sourcePostsRaw);

		if ($result && $before)
		{
			try
			{
				$config = Config::get();
				$target = (int) $this->getTarget()->thread_id;
				if (count($before) > self::PER_POST_MAX)
				{
					foreach (array_unique(array_column($before, 0)) AS $oldThreadId)
					{
						if ($oldThreadId && $oldThreadId !== $target)
						{
							Publisher::queueThreadState($oldThreadId);
						}
					}

					return $result;
				}
				foreach ($before AS $postId => [$oldThreadId, $state, $postDate, $userId])
				{
					if (!$oldThreadId || $oldThreadId === $target)
					{
						continue;
					}
					Publisher::queue('post_state:' . $postId . ':' . $oldThreadId, $config->threadChannel($oldThreadId), [
						't' => 'post_state',
						'thread_id' => $oldThreadId,
						'post_id' => $postId,
					]);
					if ($state === 'visible')
					{
						Publisher::queuePost($target, $postId, $postDate, $userId);
					}
				}
			}
			catch (\Throwable $e)
			{
				\XF::logException($e, false, 'USS Accelerator: ');
			}
		}

		return $result;
	}
}
