<?php

namespace USS\Accelerator\XF\Entity;

use USS\Accelerator\Realtime\Publisher;

use function in_array;

/**
 * Realtime revocation (1.1.2): ends the member's open WebSockets when their access changes, instead of
 * leaving them connected until their tokens expire.  Publisher::queueDisconnect() records the user id;
 * Centrifugo's server API `disconnect` is sent after the response, never from inside the save
 * transaction.
 *
 * - banned (is_banned set), user_state 'disabled' or 'rejected', deleted: terminal (4500), the client
 *   stops in every tab;
 * - user groups or permission combination changed, or user_state left 'valid' for a state that keeps
 *   the member logged in: 4000, the client reconnects with fresh tokens issued under the new permissions.
 *
 * permission_combination_id is only seen here when core changes it through an entity save; group changes
 * always are (user_group_id / secondary_group_ids).  Permission edits that never save the user (group,
 * node or per-member permissions) are bounded by the subscription token lifetime
 * (Config::SUB_TOKEN_TTL_MAX).
 */
class User extends XFCP_User
{
	/** States that end the member's access: no reconnect. */
	private const array TERMINAL_STATES = ['disabled', 'rejected'];

	#[\Override]
	protected function _postSave()
	{
		parent::_postSave();

		if (!$this->isUpdate() || !$this->user_id)
		{
			return;
		}

		try
		{
			$userId = (int) $this->user_id;

			if ($this->isChanged('is_banned') && $this->is_banned)
			{
				Publisher::queueDisconnect($userId, true);
				return;
			}

			if ($this->isChanged('user_state') && $this->user_state !== 'valid')
			{
				Publisher::queueDisconnect($userId, in_array($this->user_state, self::TERMINAL_STATES, true));
				return;
			}

			if (
				$this->isChanged('user_group_id')
				|| $this->isChanged('secondary_group_ids')
				|| $this->isChanged('permission_combination_id')
			)
			{
				Publisher::queueDisconnect($userId, false);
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

		if ($this->user_id)
		{
			// never throws (Publisher logs its own failures)
			Publisher::queueDisconnect((int) $this->user_id, true);
		}
	}
}
