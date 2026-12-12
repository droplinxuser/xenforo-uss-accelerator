<?php

namespace USS\Accelerator;

use USS\Accelerator\Realtime\Config;
use USS\Accelerator\Repository\ShoutBanRepository;
use USS\Accelerator\Spa\Frame;
use XF\AddOn\AbstractSetup;
use XF\AddOn\StepRunnerInstallTrait;
use XF\AddOn\StepRunnerUninstallTrait;
use XF\AddOn\StepRunnerUpgradeTrait;
use XF\Db\Schema\Create;
use XF\Entity\User;
use XF\Job\PermissionRebuild;

/**
 * Tables: xf_uss_acc_shout, xf_uss_acc_shout_ban (1.2.0, native shoutbox; DESIGN.md C3). Everything else
 * (options, phrases, templates, listeners, permissions, routes, cron, widget definition) comes from
 * _data, and XF's add-on data removal deletes it with the add-on. Each install,
 * upgrade and rebuild raises the post render epoch so no HTML rendered by an older build (or before
 * a reinstall) is ever served. Since 1.1.2 the epoch and the SPA frame-region map are data-registry
 * keys of their own (RenderCache::EPOCH_REGISTRY_KEY, Frame::REGISTRY_KEY), seeded on install and
 * upgrade (a missing row is re-read from MySQL on every request, DataRegistry::readFromDb) and
 * deleted on uninstall together with the 1.1.1 simpleCache set; old render entries then expire
 * through their TTL.
 */
class Setup extends AbstractSetup
{
	/** the removed Siropu importer's registry key (1.2.0-1.2.6), deleted on upgrade and uninstall */
	private const string LEGACY_IMPORT_REGISTRY_KEY = 'ussAccShoutImport';

	use StepRunnerInstallTrait;
	use StepRunnerUpgradeTrait;
	use StepRunnerUninstallTrait;

	public function installStep1(): void
	{
		// not through bumpRenderEpoch(): a missing epoch row would make every request query
		// xf_data_registry for it (the registry caches only rows it finds), so an install that cannot
		// write it must fail visibly
		RenderCache::bumpEpoch();
		$this->resetFrameRegion();
	}

	public function installStep2(): void
	{
		$this->createShoutTables();
	}

	public function installStep3(): void
	{
		$this->applyShoutboxDefaults();
		$this->seedBanCache();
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

	/**
	 * 1.2.0: the native shoutbox tables.
	 */
	public function upgrade1020070Step1(): void
	{
		$this->createShoutTables();
	}

	/**
	 * 1.2.0: default shoutbox permissions (only when none exist yet) and the empty ban registry.
	 */
	public function upgrade1020070Step2(): void
	{
		$this->applyShoutboxDefaults();
		$this->seedBanCache();
	}

	/**
	 * 1.2.3: the new `prune` moderator permission, granted to the groups and members that may ban
	 * (the destructive command follows the same staff boundary).  Existing installations already have
	 * shoutbox permission entries, so applyShoutboxDefaults() will not run again.
	 */
	public function upgrade1020370Step1(): void
	{
		$this->applyShoutboxPruneDefault();
	}

	/**
	 * 1.2.7 removed the Siropu Shoutbox importer: its record of finished parts is no longer read.
	 */
	public function upgrade1020770Step1(): void
	{
		try
		{
			$this->app->registry()->delete(self::LEGACY_IMPORT_REGISTRY_KEY);
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
		}
	}

	public function uninstallStep1(): void
	{
		try
		{
			$this->app->registry()->delete([
				RenderCache::EPOCH_REGISTRY_KEY,
				Frame::REGISTRY_KEY,
				Config::SECRET_LOG_REGISTRY_KEY,
				ShoutBanRepository::REGISTRY_KEY,
				self::LEGACY_IMPORT_REGISTRY_KEY,
			]);
			$this->deleteLegacySimpleCache();
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
		}
	}

	/**
	 * Not wrapped in try/catch: a schema failure must stop the uninstall visibly.
	 */
	public function uninstallStep2(): void
	{
		$this->dropTable('xf_uss_acc_shout');
		$this->dropTable('xf_uss_acc_shout_ban');
	}

	/**
	 * Alerts, reactions, reports, moderator log, spam and other rows of the shout content type, and the
	 * shoutbox ban / unban entries logged against members.  (The room revision in the XF cache expires
	 * through its TTL.)
	 */
	public function uninstallStep3(): void
	{
		try
		{
			$this->uninstallContentTypeData(['uss_acc_shout']);
			$this->db()->delete(
				'xf_moderator_log',
				'content_type = ? AND action IN (?, ?, ?)',
				['user', 'uss_acc_shout_ban', 'uss_acc_shout_unban', 'uss_acc_shout_prune']
			);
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

	/**
	 * DESIGN.md C3 schema. Each table only when missing, so a re-run (failed upgrade, reinstall over kept
	 * tables) is harmless. Not wrapped in try/catch: a schema failure must fail the step visibly.
	 */
	protected function createShoutTables(): void
	{
		if (!$this->tableExists('xf_uss_acc_shout'))
		{
			$this->createTable('xf_uss_acc_shout', function (Create $table)
			{
				$table->addColumn('shout_id', 'int')->autoIncrement();
				$table->addColumn('user_id', 'int');
				$table->addColumn('username', 'varchar', 50);
				$table->addColumn('shout_date', 'int');
				$table->addColumn('message', 'text');
				$table->addColumn('edit_date', 'int')->setDefault(0);
				$table->addColumn('ver', 'int')->setDefault(0);
				// core reaction trio (Install/Data/MySql.php)
				$table->addColumn('reaction_score', 'int')->unsigned(false)->setDefault(0);
				$table->addColumn('reactions', 'blob')->nullable();
				$table->addColumn('reaction_users', 'blob');
				$table->addKey('shout_date');
				$table->addKey('user_id');
			});
		}

		if (!$this->tableExists('xf_uss_acc_shout_ban'))
		{
			$this->createTable('xf_uss_acc_shout_ban', function (Create $table)
			{
				$table->addColumn('user_id', 'int');
				$table->addColumn('ban_user_id', 'int')->setDefault(0);
				$table->addColumn('ban_date', 'int');
				$table->addColumn('end_date', 'int')->setDefault(0);
				$table->addColumn('reason', 'varchar', 255)->setDefault('');
				$table->addPrimaryKey('user_id');
				$table->addKey('end_date');
			});
		}
	}

	/**
	 * Default shoutbox permissions, copied from the closest core permissions of every user group and
	 * every per-user entry (so per-user moderators are covered), only while no ussAccShoutbox entry
	 * exists (a re-run or an upgrade never overwrites the admin's choices).  Guests get
	 * none (they hold general.viewNode): an admin may grant them `view` (read-only polling).
	 */
	protected function applyShoutboxDefaults(): void
	{
		try
		{
			$db = $this->db();
			if ($db->fetchOne("SELECT 1 FROM xf_permission_entry WHERE permission_group_id = 'ussAccShoutbox' LIMIT 1"))
			{
				return;
			}

			$this->applyGlobalPermission('ussAccShoutbox', 'view', 'general', 'viewNode');
			$this->applyGlobalPermission('ussAccShoutbox', 'post', 'forum', 'postReply');
			$this->applyGlobalPermission('ussAccShoutbox', 'editOwn', 'forum', 'editOwnPost');
			$this->applyGlobalPermission('ussAccShoutbox', 'deleteOwn', 'forum', 'deleteOwnPost');
			$this->applyGlobalPermission('ussAccShoutbox', 'react', 'forum', 'react');
			$this->applyGlobalPermission('ussAccShoutbox', 'editAny', 'forum', 'editAnyPost');
			$this->applyGlobalPermission('ussAccShoutbox', 'deleteAny', 'forum', 'deleteAnyPost');
			$this->applyGlobalPermission('ussAccShoutbox', 'ban', 'general', 'banUser');
			// Copy the native delete-any entries: core's ban permission is often user-level only, while
			// deleteAny covers the moderator group as well.
			$this->applyGlobalPermission('ussAccShoutbox', 'prune', 'ussAccShoutbox', 'deleteAny');

			$db->delete(
				'xf_permission_entry',
				'permission_group_id = ? AND user_group_id = ? AND user_id = 0',
				['ussAccShoutbox', User::GROUP_GUEST]
			);

			$this->app->jobManager()->enqueueUnique('permissionRebuild', PermissionRebuild::class);
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
		}
	}

	/**
	 * Give the new `prune` permission the same groups and members as `ussAccShoutbox.deleteAny`,
	 * but only while no shoutbox `prune` entry exists for any group or member (an administrator's later choices
	 * are never overwritten).  Core's `general.banUser` is often user-level only, so deleteAny is the
	 * source that also covers the moderator group.
	 */
	protected function applyShoutboxPruneDefault(): void
	{
		try
		{
			$db = $this->db();
			if ($db->fetchOne(
				"SELECT 1 FROM xf_permission_entry
					WHERE permission_group_id = 'ussAccShoutbox' AND permission_id = 'prune' LIMIT 1"
			))
			{
				return;
			}

			$this->applyGlobalPermission('ussAccShoutbox', 'prune', 'ussAccShoutbox', 'deleteAny');
			$this->app->jobManager()->enqueueUnique('permissionRebuild', PermissionRebuild::class);
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
		}
	}

	/**
	 * An empty ban map, stored (not missing) so shoutbox requests never re-read a missing registry row
	 * from MySQL. An existing map (reinstall over kept data) is left alone.
	 */
	protected function seedBanCache(): void
	{
		try
		{
			$registry = $this->app->registry();
			if ($registry->get(ShoutBanRepository::REGISTRY_KEY) === null)
			{
				$registry->set(ShoutBanRepository::REGISTRY_KEY, []);
			}
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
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
