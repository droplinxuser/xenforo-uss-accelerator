<?php

namespace USS\Accelerator\XF\Entity;

use USS\Accelerator\Realtime\Config;
use USS\Accelerator\Realtime\Publisher;

/**
 * Feature C / C2: a deleted conversation (the spam cleaner, XF/Spam/Cleaner/Conversation.php:21, while
 * its recipients are still active).  Core's _postDelete lowers xf_user.conversations_unread and removes
 * the xf_conversation_user rows with raw SQL (ConversationMaster.php:372-384), so the ConversationUser
 * extension never sees those rows go: this queues the same `counts` (for each recipient whose row was
 * unread) and server unsubscribes (every recipient) that ConversationUser::_postDelete would.
 *
 * When the last recipient leaves, core deletes the conversation only after every row was deleted through
 * the entity (ConversationMaster::recipientRemoved), so the SELECT finds nothing then.
 *
 * One SELECT per conversation delete, only while realtime publishing is on.
 */
class ConversationMaster extends XFCP_ConversationMaster
{
	#[\Override]
	protected function _postDelete()
	{
		$rows = [];
		$config = null;
		$conversationId = (int) $this->conversation_id;

		try
		{
			$config = Config::get();
			if ($config->canPublish() && $conversationId)
			{
				// Still inside the delete transaction: the rows exist until parent::_postDelete().
				$rows = $this->db()->fetchPairs(
					'SELECT owner_user_id, is_unread
						FROM xf_conversation_user
						WHERE conversation_id = ?',
					$conversationId
				);
			}
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
			$rows = [];
		}

		parent::_postDelete();

		if (!$rows || !$config)
		{
			return;
		}

		try
		{
			$unread = [];
			foreach ($rows AS $userId => $isUnread)
			{
				$userId = (int) $userId;
				if ($userId && $isUnread)
				{
					$unread[] = $userId;
				}
			}
			if ($unread)
			{
				Publisher::queueCounts($unread);
			}

			if ($config->liveDm)
			{
				$channel = $config->dmChannel($conversationId);
				foreach ($rows AS $userId => $isUnread)
				{
					Publisher::queueUnsubscribe((int) $userId, $channel);
					if ($config->typing)
					{
						Publisher::queueUnsubscribe((int) $userId, $config->typingChannel($channel));
					}
				}
			}
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
		}
	}
}
