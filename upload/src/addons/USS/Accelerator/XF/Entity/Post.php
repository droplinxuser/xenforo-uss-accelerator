<?php

namespace USS\Accelerator\XF\Entity;

use USS\Accelerator\Realtime\Config;
use USS\Accelerator\Realtime\Publisher;

/**
 * Feature C / C2: thread channel signals.  All of them are queued here (inside the save transaction) and
 * published after the response by Publisher; none carries content, every viewer fetches HTML with
 * their own permissions (threads/new-posts or uss-acc/live/post).
 *
 * Post::_postSave (Post.php:550-600):
 *  - postInsertedVisible(): a new visible reply                    -> post (+ forum)
 *  - postMadeVisible():     approved or undeleted                  -> post (+ post_state visible, + forum)
 *  - message_state entered or left 'visible' on update             -> post_state
 *  - message / attach_count / last_edit_date changed while visible -> post_edit
 *  - reaction_score / reactions / reaction_users changed, visible  -> react
 *    (ReactionRepository::rebuildContentReactionCache -> Reaction\AbstractHandler::updateContentReactions
 *    saves the post, AbstractHandler.php:135-178)
 * Post::_postDelete (hard delete of a visible or soft-deleted post) -> post_state
 *   (viewDeleted viewers drop the deleted stub; for everyone else live/post answers gone, and a post
 *   already faded out stays faded)
 *
 * Posts that were never visible (moderated -> deleted, a rejected or hard-deleted moderated post) send
 * nothing: every subscriber would otherwise learn of a post id they never saw and fetch it for nothing.
 *
 * `forum` (1.2.5, live forum activity, Config::$forums) goes to the forum channel for a new visible post
 * in a visible thread, the first post of a new thread included; see Publisher::queueForum().
 *
 * `user_id` is the post author on `post` and `forum` (DESIGN.md B3.17).  post_edit and post_state carry no editor id
 * and no state: every thread subscriber gets the frame, while core shows who edited only with the
 * edit-history permission (and nothing for a silent edit), and which moderation action hid a post only
 * with viewDeleted / viewModerated.  Each viewer's outcome comes from uss-acc/live/post; the tab that
 * saved an edit recognises it from its own form submit.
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

	#[\Override]
	protected function _postSave()
	{
		parent::_postSave();

		if (!$this->isUpdate())
		{
			return;
		}

		try
		{
			// options only: nothing else runs when the feature is off
			$config = Config::get();
			if (!$config->liveThreads || !$config->canPublish() || !$this->thread_id || !$this->post_id)
			{
				return;
			}

			$threadId = (int) $this->thread_id;
			$postId = (int) $this->post_id;
			$channel = $config->threadChannel($threadId);

			if ($this->isStateChanged('message_state', 'visible'))
			{
				Publisher::queue('post_state:' . $postId, $channel, [
					't' => 'post_state',
					'thread_id' => $threadId,
					'post_id' => $postId,
				]);
			}
			else if (
				$this->message_state === 'visible'
				&& $this->isChanged(['message', 'attach_count', 'last_edit_date'])
			)
			{
				Publisher::queue('post_edit:' . $postId, $channel, [
					't' => 'post_edit',
					'thread_id' => $threadId,
					'post_id' => $postId,
					'last_edit_date' => (int) $this->last_edit_date,
				]);
			}

			if (
				$this->message_state === 'visible'
				&& $this->isChanged(['reaction_score', 'reactions', 'reaction_users'])
			)
			{
				Publisher::queue('react:post:' . $postId, $channel, [
					't' => 'react',
					'content_type' => 'post',
					'content_id' => $postId,
					'thread_id' => $threadId,
				]);
			}
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
		}
	}

	#[\Override]
	protected function _postDelete()
	{
		parent::_postDelete();

		try
		{
			$config = Config::get();
			if (
				!$config->liveThreads
				|| !$config->canPublish()
				|| !$this->thread_id
				|| !$this->post_id
				// only never-visible moderated posts are skipped (see the class doc): a soft-deleted post is
				// still a stub for viewDeleted viewers
				|| $this->getExistingValue('message_state') === 'moderated'
			)
			{
				return;
			}

			$postId = (int) $this->post_id;
			Publisher::queue('post_state:' . $postId, $config->threadChannel((int) $this->thread_id), [
				't' => 'post_state',
				'thread_id' => (int) $this->thread_id,
				// hard delete: the live/post route answers {gone:true} for everyone
				'post_id' => $postId,
			]);
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
		}
	}

	protected function ussAccRtQueuePost(): void
	{
		try
		{
			// options only: nothing else runs when the feature is off
			$config = Config::get();
			if (!$config->canPublish())
			{
				return;
			}

			// Live forum activity (1.2.5): a new thread's first post counts too (the thread appears in the
			// list), but only once the thread itself is visible; a moderated thread's first post is visible
			// while the thread waits in the queue (its approval signals through Thread::_postSave).
			if ($config->forums)
			{
				$thread = $this->Thread;
				if ($thread && $thread->discussion_state === 'visible')
				{
					Publisher::queueForum((int) $thread->node_id, (int) $this->user_id);
				}
			}

			if (!$config->threads)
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
