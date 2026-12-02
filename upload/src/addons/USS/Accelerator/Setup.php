<?php

namespace USS\Accelerator;

use USS\Accelerator\Spa\Frame;
use XF\AddOn\AbstractSetup;
use XF\AddOn\StepRunnerInstallTrait;
use XF\AddOn\StepRunnerUninstallTrait;
use XF\AddOn\StepRunnerUpgradeTrait;

/**
 * No tables, no schema: options, phrases, templates and listeners come from _data. Each install,
 * upgrade and rebuild raises the post render epoch so no HTML rendered by an older build (or before
 * a reinstall) is ever served. Since 1.1.2 the epoch and the SPA frame-region map are data-registry
 * keys of their own (RenderCache::EPOCH_REGISTRY_KEY, Frame::REGISTRY_KEY), seeded on install and
 * upgrade (a missing row is re-read from MySQL on every request, DataRegistry::readFromDb) and
 * deleted on uninstall together with the 1.1.1 simpleCache set; old render entries then expire
 * through their TTL.
 */
class Setup extends AbstractSetup
{
	use StepRunnerInstallTrait;
	use StepRunnerUpgradeTrait;
	use StepRunnerUninstallTrait;

	public function installStep1(): void
	{
		$this->bumpRenderEpoch();
		$this->resetFrameRegion();
	}

	/**
	 * 1.1.2: the render epoch and the frame-region map left the shared simpleCache blob (a whole-blob
	 * read-modify-write could roll the epoch back and clobbered other add-ons' values). postUpgrade()
	 * raises the epoch into its new key right after this step.
	 */
	public function upgrade1010270Step1(): void
	{
		$this->resetFrameRegion();
		$this->deleteLegacySimpleCache();
	}

	public function uninstallStep1(): void
	{
		try
		{
			$this->app->registry()->delete([RenderCache::EPOCH_REGISTRY_KEY, Frame::REGISTRY_KEY, \USS\Accelerator\Realtime\Config::SECRET_LOG_REGISTRY_KEY]);
			$this->deleteLegacySimpleCache();
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
		}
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

	/**
	 * An empty map: every style re-runs its frame check once. Stored (not deleted) so the registry
	 * cache holds the row and requests do not query xf_data_registry for a missing key.
	 */
	protected function resetFrameRegion(): void
	{
		try
		{
			$this->app->registry()->set(Frame::REGISTRY_KEY, []);
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
		}
	}

	/**
	 * 1.0.0 to 1.1.1 kept renderEpoch and frameRegion in the simpleCache set USS/Accelerator, and
	 * nothing else. One deleteSet() is one write of the shared blob; none when the set is gone.
	 */
	protected function deleteLegacySimpleCache(): void
	{
		$simpleCache = $this->app->simpleCache();
		if ($simpleCache->getRawSet(RenderCache::LEGACY_SIMPLE_CACHE_ADDON) !== [])
		{
			$simpleCache->deleteSet(RenderCache::LEGACY_SIMPLE_CACHE_ADDON);
		}
	}
}
