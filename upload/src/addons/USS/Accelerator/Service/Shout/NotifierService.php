<?php

namespace USS\Accelerator\Service\Shout;

use USS\Accelerator\Entity\Shout;
use XF\App;
use XF\Entity\User;
use XF\Repository\UserAlertRepository;
use XF\Service\AbstractService;

use function array_slice, array_unique, array_values;

/**
 * Mention alerts for a new shout.  A receiver gets the alert only when they can view the shoutbox
 * (feature, permission, not shout-banned), checked as that member; UserAlertRepository::alertFromUser()
 * applies their opt-out ('alert_opt_out.uss_acc_shout_mention') and ignore list.
 */
class NotifierService extends AbstractService
{
	/** Shouts are short; this only bounds a crafted message. */
	private const int MAX_MENTIONS = 50;

	protected Shout $shout;

	protected User $author;

	/** @var list<int> */
	protected array $mentionedUserIds = [];

	public function __construct(App $app, Shout $shout, User $author)
	{
		parent::__construct($app);

		$this->shout = $shout;
		$this->author = $author;
	}

	/**
	 * @param list<int> $userIds
	 */
	public function setMentionedUserIds(array $userIds): void
	{
		$this->mentionedUserIds = array_slice(array_values(array_unique($userIds)), 0, self::MAX_MENTIONS);
	}

	public function notify(): int
	{
		$authorId = (int) $this->author->user_id;
		$ids = [];
		foreach ($this->mentionedUserIds AS $userId)
		{
			$userId = (int) $userId;
			if ($userId > 0 && $userId !== $authorId)
			{
				$ids[] = $userId;
			}
		}
		if (!$ids)
		{
			return 0;
		}

		$users = $this->em()->findByIds(User::class, $ids, ['Profile', 'Option', 'PermissionCombination']);
		$alertRepo = $this->repository(UserAlertRepository::class);
		$shout = $this->shout;
		$sent = 0;

		foreach ($users AS $user)
		{
			$canView = \XF::asVisitor($user, function () use ($shout): bool
			{
				return $shout->canView();
			});
			if (!$canView)
			{
				continue;
			}

			if ($alertRepo->alertFromUser($user, $this->author, 'uss_acc_shout', $shout->shout_id, 'mention'))
			{
				$sent++;
			}
		}

		return $sent;
	}
}
