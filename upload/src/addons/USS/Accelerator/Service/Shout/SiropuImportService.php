<?php

namespace USS\Accelerator\Service\Shout;

use USS\Accelerator\Repository\ShoutBanRepository;
use USS\Accelerator\Repository\ShoutRepository;
use XF\Finder\WidgetFinder;
use XF\Job\PermissionRebuild;
use XF\Service\AbstractService;

use function array_chunk, count, crc32, in_array, is_array, json_encode, max, preg_replace;

/**
 * One-time import from Siropu Shoutbox (CLI only: uss-acc:shoutbox-import).  Never references Siropu's
 * classes: it reads its table and xf_user column directly, and does nothing when the table is absent.
 *
 * Parts, each run at most once (time stored in the data-registry key REGISTRY_KEY; --force=<part>
 * ignores that marker):
 *   shouts       the newest public-room shouts (max(ussAccShoutboxKeep, window size), within
 *                ussAccShoutboxMaxAge) into an EMPTY xf_uss_acc_shout, oldest first, so ids rise with
 *                time as purge and `shout_trim` require; likes are not imported;
 *   bans         active Siropu bans (xf_user.siropu_shoutbox_ban: -1 none, 0 permanent, > 0 end time);
 *                an existing native ban is never changed (INSERT IGNORE);
 *   permissions  siropuShoutbox entries copied to ussAccShoutbox (use -> post, likeShouts -> react);
 *   widgets      siropu_shoutbox widgets switched to uss_acc_shoutbox in place (keys and positions kept).
 * A dry run executes the reads only and reports the counts.
 */
class SiropuImportService extends AbstractService
{
	public const string REGISTRY_KEY = 'ussAccShoutImport';

	/** @var list<string> */
	public const array PARTS = ['shouts', 'bans', 'permissions', 'widgets'];

	private const string SHOUT_TABLE = 'xf_siropu_shoutbox_shout';
	private const string BAN_COLUMN = 'siropu_shoutbox_ban';
	private const int CHUNK = 500;
	private const string BAN_REASON = 'Imported from Siropu Shoutbox';

	/** Siropu permissions with a native counterpart (renamed in the copy where the name differs). */
	private const array PERMISSIONS = ['view', 'use', 'editOwn', 'deleteOwn', 'likeShouts', 'editAny', 'deleteAny', 'ban', 'prune'];

	/**
	 * @param array{dryRun?: bool, skip?: list<string>, force?: list<string>} $opts
	 *
	 * @return array{shouts: int, bans: int, permissions: int, widgets: int, skipped: list<string>}
	 */
	public function run(array $opts): array
	{
		$result = [
			'shouts' => 0,
			'bans' => 0,
			'permissions' => 0,
			'widgets' => 0,
			'skipped' => [],
		];

		$schema = $this->db()->getSchemaManager();
		if (!$schema->tableExists(self::SHOUT_TABLE))
		{
			$result['skipped'][] = 'siropu_absent';

			return $result;
		}

		$dryRun = !empty($opts['dryRun']);
		$skip = $opts['skip'] ?? [];
		$force = $opts['force'] ?? [];

		$registry = $this->app->registry();
		$markers = $registry->get(self::REGISTRY_KEY);
		if (!is_array($markers))
		{
			$markers = [];
		}

		foreach (self::PARTS AS $part)
		{
			if (in_array($part, $skip, true))
			{
				$result['skipped'][] = $part . '_off';
				continue;
			}

			if (!empty($markers[$part]) && !in_array($part, $force, true))
			{
				$result['skipped'][] = $part . '_done';
				continue;
			}

			$count = match ($part)
			{
				'shouts' => $this->importShouts($dryRun, $result['skipped']),
				'bans' => $this->importBans($dryRun, $result['skipped']),
				'permissions' => $this->importPermissions($dryRun),
				'widgets' => $this->importWidgets($dryRun),
			};
			if ($count === null)
			{
				continue;
			}

			$result[$part] = $count;

			if (!$dryRun)
			{
				$markers[$part] = \XF::$time;
				$registry->set(self::REGISTRY_KEY, $markers);
			}
		}

		return $result;
	}

	/**
	 * @param list<string> $skipped
	 *
	 * @return int|null null = not run (reason added to $skipped)
	 */
	protected function importShouts(bool $dryRun, array &$skipped): ?int
	{
		$db = $this->db();

		// ids must rise with time: only ever into an empty table, even with --force
		if ($db->fetchOne('SELECT shout_id FROM xf_uss_acc_shout LIMIT 1'))
		{
			$skipped[] = 'shouts_exist';

			return null;
		}

		$options = $this->app->options();
		$shoutRepo = $this->repository(ShoutRepository::class);
		$limit = max((int) ($options->ussAccShoutboxKeep ?? 0), $shoutRepo->getWindowSize());

		$where = '';
		$params = [];
		$maxAge = (int) ($options->ussAccShoutboxMaxAge ?? 0);
		if ($maxAge > 0)
		{
			$where = ' AND s.shout_date >= ?';
			$params[] = \XF::$time - $maxAge * 3600;
		}

		$rows = $db->fetchAll(
			'SELECT * FROM (
				SELECT s.shout_id, s.shout_user_id, s.shout_message, s.shout_date, u.username
				FROM ' . self::SHOUT_TABLE . ' AS s
				LEFT JOIN xf_user AS u ON (u.user_id = s.shout_user_id)
				WHERE s.shout_room_id = 0
					AND s.shout_type = \'shout\'
					AND s.shout_user_id > 0' . $where . '
				ORDER BY s.shout_id DESC
				LIMIT ' . $limit . '
			) AS t
			ORDER BY t.shout_date, t.shout_id',
			$params
		);

		if ($dryRun || !$rows)
		{
			return count($rows);
		}

		$insert = [];
		foreach ($rows AS $row)
		{
			// no unfurl here: the native shoutbox never fetches remote pages
			$message = (string) preg_replace('/\[url\s+unfurl=(["\']?)true\1\s*\]/i', '[URL]', (string) $row['shout_message']);

			$insert[] = [
				'user_id' => (int) $row['shout_user_id'],
				'username' => (string) ($row['username'] ?? ''),
				'shout_date' => (int) $row['shout_date'],
				'message' => $message,
				'edit_date' => 0,
				'ver' => crc32((string) json_encode([$message, 0, 0, null, '[]'])),
				'reaction_score' => 0,
				'reactions' => null,
				'reaction_users' => '[]',
			];
		}

		$total = 0;
		foreach (array_chunk($insert, self::CHUNK) AS $chunk)
		{
			$db->beginTransaction();
			try
			{
				$db->insertBulk('xf_uss_acc_shout', $chunk);
				$db->commit();
			}
			catch (\Throwable $e)
			{
				$db->rollback();
				throw $e;
			}

			$total += count($chunk);
		}

		ShoutRepository::bumpRev();
		ShoutRepository::publish('shout_resync', ['t' => 'shout_resync']);

		return $total;
	}

	/**
	 * @param list<string> $skipped
	 *
	 * @return int|null null = not run (reason added to $skipped)
	 */
	protected function importBans(bool $dryRun, array &$skipped): ?int
	{
		$db = $this->db();
		if (!$db->getSchemaManager()->columnExists('xf_user', self::BAN_COLUMN))
		{
			$skipped[] = 'bans_absent';

			return null;
		}

		$now = \XF::$time;
		$bans = $db->fetchPairs(
			'SELECT user_id, ' . self::BAN_COLUMN . '
				FROM xf_user
				WHERE ' . self::BAN_COLUMN . ' = 0 OR ' . self::BAN_COLUMN . ' > ?',
			$now
		);

		if ($dryRun || !$bans)
		{
			return count($bans);
		}

		$rows = [];
		foreach ($bans AS $userId => $end)
		{
			$rows[] = [
				'user_id' => (int) $userId,
				'ban_user_id' => 0,
				'ban_date' => $now,
				'end_date' => (int) $end,
				'reason' => self::BAN_REASON,
			];
		}

		$inserted = 0;
		foreach (array_chunk($rows, self::CHUNK) AS $chunk)
		{
			$inserted += (int) $db->insertBulk('xf_uss_acc_shout_ban', $chunk, false, false, 'IGNORE');
		}

		$this->repository(ShoutBanRepository::class)->rebuildBanCache();

		return $inserted;
	}

	protected function importPermissions(bool $dryRun): int
	{
		$db = $this->db();
		$in = $db->quote(self::PERMISSIONS);

		$count = (int) $db->fetchOne(
			'SELECT COUNT(*)
				FROM xf_permission_entry
				WHERE permission_group_id = \'siropuShoutbox\'
					AND permission_id IN (' . $in . ')'
		);
		if ($dryRun || !$count)
		{
			return $count;
		}

		// group and user entries alike; Siropu uses no content-level entries
		$db->query(
			'REPLACE INTO xf_permission_entry
				(user_group_id, user_id, permission_group_id, permission_id, permission_value, permission_value_int)
			SELECT user_group_id, user_id, \'ussAccShoutbox\',
				CASE permission_id WHEN \'use\' THEN \'post\' WHEN \'likeShouts\' THEN \'react\' ELSE permission_id END,
				permission_value, permission_value_int
			FROM xf_permission_entry
			WHERE permission_group_id = \'siropuShoutbox\'
				AND permission_id IN (' . $in . ')'
		);

		$this->app->jobManager()->enqueueUnique('permissionRebuild', PermissionRebuild::class);

		return $count;
	}

	protected function importWidgets(bool $dryRun): int
	{
		$widgets = $this->finder(WidgetFinder::class)
			->where('definition_id', 'siropu_shoutbox')
			->fetch();

		if ($dryRun)
		{
			return count($widgets);
		}

		$count = 0;
		foreach ($widgets AS $widget)
		{
			$old = $widget->options;

			$widget->definition_id = 'uss_acc_shoutbox';
			$widget->options = ['height' => (int) ($old['height'] ?? 0)];
			// rebuilds the widget cache (Entity\Widget::_postSave)
			$widget->save();

			$count++;
		}

		return $count;
	}
}
