<?php

namespace USS\Accelerator;

use XF\AddOn\AbstractSetup;
use XF\AddOn\StepRunnerInstallTrait;
use XF\AddOn\StepRunnerUninstallTrait;
use XF\AddOn\StepRunnerUpgradeTrait;

/**
 * No tables, no schema: options, phrases, templates and listeners come from _data. Each install,
 * upgrade and rebuild raises the post render epoch so no HTML rendered by an older build (or before
 * a reinstall) is ever served. XF removes the add-on's simpleCache set on uninstall
 * (src/XF/AddOn/DataManager.php:280-281); old render entries then expire through their TTL.
 */
class Setup extends AbstractSetup
{
	use StepRunnerInstallTrait;
	use StepRunnerUpgradeTrait;
	use StepRunnerUninstallTrait;

	public function installStep1(): void
	{
		$this->bumpRenderEpoch();
	}

	#[\Override]
	public function postUpgrade($previousVersion, array &$stateChanges)
	{
		parent::postUpgrade($previousVersion, $stateChanges);

		$this->bumpRenderEpoch();
	}

	#[\Override]
	public function postRebuild()
	{
		parent::postRebuild();

		$this->bumpRenderEpoch();
	}

	/**
	 * While the add-on is disabled its entity_post_save/delete listeners do not run, so template,
	 * smilie, censor or media site changes made in that window never raised the epoch. The save that
	 * re-enables it still runs with the old listener set (src/XF/AddOn/DataManager.php:203-206 calls
	 * this from the same request), so raise it here.
	 */
	#[\Override]
	public function onActiveChange($newActive, array &$jobList)
	{
		parent::onActiveChange($newActive, $jobList);

		if ($newActive)
		{
			$this->bumpRenderEpoch();
		}
	}

	protected function bumpRenderEpoch(): void
	{
		try
		{
			RenderCache::bumpEpoch();
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
		}
	}
}
