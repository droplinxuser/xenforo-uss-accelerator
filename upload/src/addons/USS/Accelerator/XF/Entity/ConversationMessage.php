<?php

namespace USS\Accelerator\XF\Entity;

use USS\Accelerator\Realtime\Config;
use USS\Accelerator\Realtime\Publisher;

/**
 * C2: direct-message channel signals (<prefix>:dm_<conversation_id>), queued inside the save
 * transaction and published after the response.  No content: recipients fetch the message HTML through
 * uss-acc/live/dm-message, which re-checks that they are still a recipient.
 *
 *  - insert                                                  -> dm {conversation_id, message_id, message_date, user_id}
 *    (ConversationMessage::_postSave -> ConversationMaster::messageAdded, ConversationMessage.php:232-250)
 *  - message / attach_count changed (MessageEditorService)   -> dm_edit {conversation_id, message_id, user_id}
 *  - reaction_score / reactions / reaction_users changed     -> react {content_type, content_id, conversation_id}
 *    (Reaction\AbstractHandler::updateContentReactions saves the message)
 *
 * XF has no per-message delete for direct messages, so there is no state event.
 */
class ConversationMessage extends XFCP_ConversationMessage
{
	#[\Override]
	protected function _postSave()
	{
		parent::_postSave();

		try
		{
			// options only: nothing else runs when the feature is off
			$config = Config::get();
			if (!$config->liveDm || !$config->canPublish())
			{
				return;
			}

			$conversationId = (int) $this->conversation_id;
			$messageId = (int) $this->message_id;
			if (!$conversationId || !$messageId)
			{
				return;
			}

			$channel = $config->dmChannel($conversationId);

			if ($this->isInsert())
			{
				// The first message is saved while the conversation is being created: nobody watches its
				// channel yet (recipients learn about it through dm_new on their personal channel).
				$conversation = $this->Conversation;
				// (the master is saved before its first message is linked: core's updateConversationRecord()
				// skips a master that does not exist yet, so first_message_id can still be 0 here)
				if (
					!$conversation
					|| !$conversation->exists()
					|| !$conversation->first_message_id
					|| (int) $conversation->first_message_id === $messageId
				)
				{
					return;
				}

				Publisher::queue('dm:' . $messageId, $channel, [
					't' => 'dm',
					'conversation_id' => $conversationId,
					'message_id' => $messageId,
					'message_date' => (int) $this->message_date,
					'user_id' => (int) $this->user_id,
				]);

				return;
			}

			if ($this->isChanged(['message', 'attach_count']))
			{
				Publisher::queue('dm_edit:' . $messageId, $channel, [
					't' => 'dm_edit',
					'conversation_id' => $conversationId,
					'message_id' => $messageId,
					'user_id' => (int) \XF::visitor()->user_id,
				]);
			}

			if ($this->isChanged(['reaction_score', 'reactions', 'reaction_users']))
			{
				Publisher::queue('react:conversation_message:' . $messageId, $channel, [
					't' => 'react',
					'content_type' => 'conversation_message',
					'content_id' => $messageId,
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
