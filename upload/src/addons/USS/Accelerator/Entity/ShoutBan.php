<?php

namespace USS\Accelerator\Entity;

use USS\Accelerator\Realtime\Config;
use USS\Accelerator\Realtime\Publisher;
use USS\Accelerator\Repository\ShoutBanRepository;
use XF\Entity\User;
use XF\Mvc\Entity\Entity;
use XF\Mvc\Entity\Structure;

/**
 * A shoutbox ban (1.2.0).  One row per banned member; end_date 0 = permanent.  The active bans are
 * mirrored into the data-registry key ShoutBanRepository::REGISTRY_KEY ([user_id => end_date]) so the
 * shoutbox paths read them without a query and xf_user needs no new column.
 *
 * COLUMNS
 * @property int $user_id
 * @property int $ban_user_id
 * @property int $ban_date
 * @property int $end_date
 * @property string $reason
 *
 * RELATIONS
 * @property-read User|null $User
 * @property-read User|null $BanUser
 */
class ShoutBan extends Entity
{
	public function isActive(): bool
	{
		return $this->end_date == 0 || $this->end_date > \XF::$time;
	}

	#[\Override]
	protected function _postSave()
	{
		$this->rebuildBanCache();

		if ($this->isActive())
		{
			// stop live delivery at once in every open tab of the member (main and typing channel);
			// their next token request gets no shout token (Tokens::shout checks the ban)
			try
			{
				$config = Config::get();
				if ($config->shoutbox)
				{
					$channel = $config->shoutChannel();
					Publisher::queueUnsubscribe((int) $this->user_id, $channel);
					Publisher::queueUnsubscribe((int) $this->user_id, $config->typingChannel($channel));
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
		$this->rebuildBanCache();
	}

	protected function rebuildBanCache(): void
	{
		$this->repository(ShoutBanRepository::class)->rebuildBanCache();
	}

	#[\Override]
	public static function getStructure(Structure $structure)
	{
		$structure->table = 'xf_uss_acc_shout_ban';
		$structure->shortName = 'USS\Accelerator:ShoutBan';
		$structure->primaryKey = 'user_id';
		$structure->columns = [
			'user_id' => ['type' => self::UINT, 'required' => true],
			'ban_user_id' => ['type' => self::UINT, 'default' => 0],
			'ban_date' => ['type' => self::UINT, 'default' => \XF::$time],
			'end_date' => ['type' => self::UINT, 'default' => 0],
			'reason' => ['type' => self::STR, 'maxLength' => 255, 'default' => ''],
		];
		$structure->relations = [
			'User' => [
				'entity' => 'XF:User',
				'type' => self::TO_ONE,
				'conditions' => 'user_id',
				'primary' => true,
			],
			'BanUser' => [
				'entity' => 'XF:User',
				'type' => self::TO_ONE,
				'conditions' => [['user_id', '=', '$ban_user_id']],
				'primary' => true,
			],
		];

		return $structure;
	}
}
