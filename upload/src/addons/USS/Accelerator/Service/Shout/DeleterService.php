<?php

namespace USS\Accelerator\Service\Shout;

use USS\Accelerator\Entity\Shout;
use XF\App;
use XF\Service\AbstractService;

/**
 * Hard-deletes a shout.  Everything else (reactions, alerts, moderator log, room revision, the
 * `shout_del` signal) happens in Shout::_postDelete().
 */
class DeleterService extends AbstractService
{
	protected Shout $shout;

	public function __construct(App $app, Shout $shout)
	{
		parent::__construct($app);

		$this->shout = $shout;
	}

	public function setLogModerator(bool $log): void
	{
		$this->shout->setOption('log_moderator', $log);
	}

	public function delete(): bool
	{
		return (bool) $this->shout->delete();
	}
}
