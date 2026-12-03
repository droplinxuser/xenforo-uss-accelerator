<?php

namespace USS\Accelerator\Service\Shout;

use USS\Accelerator\Entity\ShoutBan;
use XF\App;
use XF\Entity\User;
use XF\Service\AbstractService;
use XF\Service\ValidateAndSavableTrait;
use XF\Util\Str;

use function trim;

/**
 * Bans a member from the shoutbox (or lifts the ban), as the visitor.  Saving a ban rebuilds the ban
 * registry and unsubscribes the member from the room in every open tab (ShoutBan::_postSave).  Both
 * actions go to the moderator log as actions on the member ('user' content type).
 */
class BanService extends AbstractService
{
	use ValidateAndSavableTrait;

	protected User $target;

	/** 0 = permanent */
	protected int $end = 0;

	protected string $reason = '';

	public function __construct(App $app, User $target)
	{
		parent::__construct($app);

		$this->target = $target;
	}

	public function setEnd(int $end): void
	{
		$this->end = $end;
	}

	public function setReason(string $reason): void
	{
		$this->reason = Str::substr(trim($reason), 0, 255);
	}

	#[\Override]
	protected function _validate()
	{
		$errors = [];
		$visitor = \XF::visitor();
		$target = $this->target;

		if (!$target->user_id || $target->user_id == $visitor->user_id)
		{
			$errors[] = \XF::phrase('uss_acc_shout_cannot_ban_self');
		}
		else if ($target->is_admin || $target->is_moderator || $target->is_staff)
		{
			$errors[] = \XF::phrase('this_user_is_an_admin_or_moderator_choose_another');
		}

		if ($this->end !== 0 && $this->end <= \XF::$time)
		{
			$errors[] = \XF::phrase('uss_acc_shout_ban_end_must_be_future');
		}

		return $errors;
	}

	#[\Override]
	protected function _save()
	{
		$userId = (int) $this->target->user_id;

		/** @var ShoutBan|null $ban */
		$ban = $this->em()->find(ShoutBan::class, $userId);
		if (!$ban)
		{
			/** @var ShoutBan $ban */
			$ban = $this->em()->create(ShoutBan::class);
			$ban->user_id = $userId;
		}

		$ban->ban_user_id = (int) \XF::visitor()->user_id;
		$ban->ban_date = \XF::$time;
		$ban->end_date = $this->end;
		$ban->reason = $this->reason;
		$ban->save();

		$this->app->logger()->logModeratorAction('user', $this->target, 'uss_acc_shout_ban', [
			'end' => $this->end,
			'reason' => $this->reason,
		]);

		return $ban;
	}

	/**
	 * @return bool false when the member was not banned
	 */
	public function lift(): bool
	{
		/** @var ShoutBan|null $ban */
		$ban = $this->em()->find(ShoutBan::class, (int) $this->target->user_id);
		if (!$ban)
		{
			return false;
		}

		$ban->delete();

		$this->app->logger()->logModeratorAction('user', $this->target, 'uss_acc_shout_unban');

		return true;
	}
}
