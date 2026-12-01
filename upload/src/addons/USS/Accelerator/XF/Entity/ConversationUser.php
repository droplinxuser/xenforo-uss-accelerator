<?php

namespace USS\Accelerator\XF\Entity;

use USS\Accelerator\Realtime\Publisher;

/**
 * Feature C: conversations_unread changes exactly where core changes it (ConversationUser.php:44-73):
 * insert as unread, is_unread flipped, or an unread row deleted.  Covers new direct messages for every
 * recipient (ConversationMaster::messageAdded saves each recipient's ConversationUser) and read/unread.
 * We are inside the save transaction here, so the publisher only records the user id.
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
	}

	#[\Override]
	protected function _postDelete()
	{
		parent::_postDelete();

		if ($this->is_unread)
		{
			Publisher::queueCounts((int) $this->owner_user_id);
		}
	}
}
