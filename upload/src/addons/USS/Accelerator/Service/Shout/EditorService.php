<?php

namespace USS\Accelerator\Service\Shout;

use USS\Accelerator\Entity\Shout;
use XF\App;
use XF\Service\AbstractService;
use XF\Service\ValidateAndSavableTrait;
use XF\Spam\ContentChecker;

/**
 * Edits a shout's message with the same preparer as a new shout.  Edits send no new mention alerts.
 * Shout::_preSave() sets edit_date; a moderator's edit of someone else's shout is logged (option
 * log_moderator, set by the controller).
 */
class EditorService extends AbstractService
{
	use ValidateAndSavableTrait;

	protected Shout $shout;

	protected PreparerService $preparer;

	protected ?ContentChecker $spamChecker = null;

	public function __construct(App $app, Shout $shout)
	{
		parent::__construct($app);

		$this->shout = $shout;
		$this->preparer = $this->service(PreparerService::class, $shout);
	}

	public function getShout(): Shout
	{
		return $this->shout;
	}

	public function setLogModerator(bool $log): void
	{
		$this->shout->setOption('log_moderator', $log);
	}

	public function setMessage(string $message): bool
	{
		return $this->preparer->prepareInto($this->shout, $message);
	}

	/**
	 * Same check as a new shout (core editors check too), so a harmless shout cannot be edited into spam.
	 * Only the author's own edits are checked: moderators edit to clean up.
	 */
	public function checkForSpam(): void
	{
		$visitor = \XF::visitor();
		if ($visitor->user_id && $visitor->user_id == $this->shout->user_id)
		{
			$this->spamChecker = $this->preparer->checkShoutForSpam($visitor, $this->shout);
		}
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
			$this->spamChecker->logContentSpamCheck('uss_acc_shout', $shout->shout_id);
		}

		return $shout;
	}
}
