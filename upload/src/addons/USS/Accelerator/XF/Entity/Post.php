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
 *  - postInsertedVisible(): a new visible reply                    -> post
 *  - postMadeVisible():     approved or undeleted                  -> post (+ post_state visible)
 *  - message_state entered or left 'visible' on update             -> post_state {state}
 *  - message / attach_count / last_edit_date changed while visible -> post_edit
 *  - reaction_score / reactions / reaction_users changed, visible  -> react
 *    (ReactionRepository::rebuildContentReactionCache -> Reaction\AbstractHandler::updateContentReactions
 *    saves the post, AbstractHandler.php:135-178)
 * Post::_postDelete (hard delete of a visible post)                 -> post_state {state: 'deleted'}
 *
 * Posts that were never visible (moderated -> deleted, a rejected or hard-deleted moderated post) send
 * nothing: every subscriber would otherwise learn of a post id they never saw and fetch it for nothing.
 *
 * `user_id` is the post author on `post` (DESIGN.md B3.17) and the acting visitor on post_edit, so the
 * tab that saved the edit can skip what quick edit already shows (the actor's other tabs still apply it).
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
					'state' => (string) $this->message_state,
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
					'user_id' => (int) \XF::visitor()->user_id,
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
				|| $this->getExistingValue('message_state') !== 'visible'
			)
			{
				return;
			}

			$postId = (int) $this->post_id;
			Publisher::queue('post_state:' . $postId, $config->threadChannel((int) $this->thread_id), [
				't' => 'post_state',
				'thread_id' => (int) $this->thread_id,
				'post_id' => $postId,
				// hard delete: the live/post route answers {gone:true} for everyone
				'state' => 'deleted',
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
