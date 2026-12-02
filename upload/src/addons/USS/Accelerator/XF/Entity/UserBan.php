<?php

namespace USS\Accelerator\XF\Entity;

use USS\Accelerator\Realtime\Publisher;

/**
 * Realtime revocation (1.1.2): a new ban ends the member's open WebSockets in every tab (terminal code
 * 4500, no reconnect), sent after commit.  Hooked here as well as on User::is_banned so a ban is caught
 * however core flags the user row; both queue the same coalesced event.  Lifting a ban needs nothing:
 * the member's next page load starts the client again.
 */
class UserBan extends XFCP_UserBan
{
	#[\Override]
	protected function _postSave()
	{
		parent::_postSave();

		if ($this->isInsert() && $this->user_id)
		{
			// never throws (Publisher logs its own failures)
			Publisher::queueDisconnect((int) $this->user_id, true);
		}
	}
}
