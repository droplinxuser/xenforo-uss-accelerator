<?php

namespace USS\Accelerator\XF\Entity;

use USS\Accelerator\Realtime\Config;
use USS\Accelerator\Realtime\Publisher;

/**
 * C2 read receipts: `dm_read {conversation_id, user_id, last_read_date}` on the dm channel when a
 * recipient's last_read_date moves forward.  Core writes it only through the entity
 * (ConversationRepository::markUserConversationRead / markUserConversationUnread, which save the
 * recipient with save(false, false) inside their own transaction), so _postSave sees every change.
 * Marking unread (last_read_date = 0) is not published: "Seen" never goes backwards on screen.
 *
 * Only with ussAccLiveDm and ussAccLiveDmSeen.  A member who hides their online status ('visible' off) is never shown
 * as having seen anything (1.2.7).  Every subscriber of the channel is a current recipient
 * (Tokens::dm), so read state is shown to the conversation's own participants only.
 */
class ConversationRecipient extends XFCP_ConversationRecipient
{
	#[\Override]
	protected function _postSave()
	{
		parent::_postSave();

		if (!$this->isUpdate() || !$this->isChanged('last_read_date'))
		{
			return;
		}

		try
		{
			$config = Config::get();
			if (!$config->dmSeen || !$config->canPublish())
			{
				return;
			}

			$conversationId = (int) $this->conversation_id;
			$userId = (int) $this->user_id;
			$lastRead = (int) $this->last_read_date;
			if (
				!$conversationId
				|| !$userId
				|| $lastRead <= (int) $this->getExistingValue('last_read_date')
				|| $this->recipient_state !== 'active'
				// hidden online status: no "Seen" (ConversationRecipient has User; one query only when it publishes)
				|| !$this->User
				|| !$this->User->visible
			)
			{
				return;
			}

			Publisher::queue('dm_read:' . $conversationId . ':' . $userId, $config->dmChannel($conversationId), [
				't' => 'dm_read',
				'conversation_id' => $conversationId,
				'user_id' => $userId,
				'last_read_date' => $lastRead,
			]);
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
		}
	}
}
