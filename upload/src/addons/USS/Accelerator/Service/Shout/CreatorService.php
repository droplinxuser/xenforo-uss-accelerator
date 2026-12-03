<?php

namespace USS\Accelerator\Service\Shout;

use USS\Accelerator\Entity\Shout;
use XF\App;
use XF\Entity\User;
use XF\Service\AbstractService;
use XF\Service\ValidateAndSavableTrait;
use XF\Spam\ContentChecker;

use function array_keys;

/**
 * Posts a shout as $user (the visitor).  Flood checking is the controller's job (core pattern:
 * assertNotFlooding after validate()).
 */
class CreatorService extends AbstractService
{
	use ValidateAndSavableTrait;

	protected Shout $shout;

	protected User $user;

	protected PreparerService $preparer;

	/** @var array<int, mixed> mentioned user id => mention data (MentionUsers::getMentionedUsers()) */
	protected array $mentionedUsers = [];

	protected ?ContentChecker $spamChecker = null;

	public function __construct(App $app, User $user)
	{
		parent::__construct($app);

		$this->user = $user;

		/** @var Shout $shout */
		$shout = $this->em()->create(Shout::class);
		$shout->user_id = $user->user_id;
		$shout->username = $user->username;
		$shout->shout_date = \XF::$time;
		$this->shout = $shout;

		$this->preparer = $this->service(PreparerService::class, $shout);
	}

	public function getShout(): Shout
	{
		return $this->shout;
	}

	public function setMessage(string $message): bool
	{
		$valid = $this->preparer->prepareInto($this->shout, $message);
		$this->mentionedUsers = $this->preparer->getMentionedUsers();

		return $valid;
	}

	public function checkForSpam(): void
	{
		$this->spamChecker = $this->preparer->checkShoutForSpam($this->user, $this->shout);
	}

	#[\Override]
	protected function _validate()
	{
		$this->shout->preSave();

		return $this->shout->getErrors();
	}

	#[\Override]
	protected function _save()
	{
		$shout = $this->shout;
		$shout->save();

		if ($this->spamChecker)
		{
			// keeps the check's parameters, so a later spam clean-up can report the shout
			$this->spamChecker->logContentSpamCheck('uss_acc_shout', $shout->shout_id);
		}

		return $shout;
	}

	/**
	 * Mention alerts (create only; edits never alert).  Each receiver must be able to view the shoutbox
	 * themselves; core honours their alert opt-out.
	 */
	public function sendNotifications(): void
	{
		$userIds = array_keys($this->mentionedUsers);
		if (!$userIds)
		{
			return;
		}

		/** @var NotifierService $notifier */
		$notifier = $this->service(NotifierService::class, $this->shout, $this->user);
		$notifier->setMentionedUserIds($userIds);
		$notifier->notify();
	}
}
