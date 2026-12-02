<?php

namespace USS\Accelerator\XF\Entity;

use USS\Accelerator\Realtime\Config;
use USS\Accelerator\Realtime\Publisher;

/**
 * Feature C: conversations_unread changes exactly where core changes it (ConversationUser.php:44-73):
 * insert as unread, is_unread flipped, or an unread row deleted.  Covers new direct messages for every
 * recipient (ConversationMaster::messageAdded saves each recipient's ConversationUser) and read/unread.
 * We are inside the save transaction here, so the publisher only records the user id.
 *
 * C2: an inserted row means the member (re)joined a conversation: a new conversation, an invitation, or
 * a new message bringing back a conversation they had left without ignoring it
 * (ConversationRecipient::_postSave 'enter', ConversationMaster::messageAdded).  That publishes
 * `dm_new {conversation_id}` on the member's personal channel, so the conversation list can insert the row.
 * The same event follows a new last message on an existing row: a message to a conversation that is
 * unread already leaves conversations_unread unchanged, so `counts` alone never moved the row.
 */
class ConversationUser extends XFCP_ConversationUser
{
	#[\Override]
	protected function _postSave()
	{
		parent::_postSave();

		if (
			($this->isInsert() && $this->is_unread)
			|| ($this->isUpdate() && $this->isChanged('is_unread'))
		)
		{
			Publisher::queueCounts((int) $this->owner_user_id);
		}

		// a new row, or a new last message (ConversationMaster::messageAdded() saves every active
		// recipient's row with the new last_message_id, also when it was unread already, so the unread
		// count does not change): the list moves or inserts the row
		if ($this->isInsert() || $this->isChanged('last_message_id'))
		{
			try
			{
				$config = Config::get();
				$userId = (int) $this->owner_user_id;
				$conversationId = (int) $this->conversation_id;
				if ($config->liveDm && $config->canPublish() && $userId && $conversationId)
				{
					Publisher::queue('dm_new:' . $userId . ':' . $conversationId, $config->personalChannel($userId), [
						't' => 'dm_new',
						'conversation_id' => $conversationId,
					]);
				}
			}
			catch (\Throwable $e)
			{
				\XF::logException($e, false, 'USS Accelerator: ');
			}
		}
	}

	#[\Override]
	protected function _postDelete()
	{
		parent::_postDelete();

		if ($this->is_unread)
		{
			Publisher::queueCounts((int) $this->owner_user_id);
		}

		// The row exists exactly while the member is an active recipient (ConversationRecipient::
		// _postSave 'leave' deletes it through the entity): end their open dm channel subscriptions now
		// instead of when the subscription token expires.  A deleted conversation removes its rows with
		// raw SQL instead; the ConversationMaster extension covers that path.
		try
		{
			$config = Config::get();
			$userId = (int) $this->owner_user_id;
			$conversationId = (int) $this->conversation_id;
			if ($config->liveDm && $config->canPublish() && $userId && $conversationId)
			{
				Publisher::queueUnsubscribe($userId, $config->dmChannel($conversationId));
				if ($config->typing)
				{
					Publisher::queueUnsubscribe($userId, $config->typingChannel($config->dmChannel($conversationId)));
				}
			}
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
		}
	}
}
