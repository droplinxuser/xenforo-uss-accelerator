<?php

namespace USS\Accelerator\Repository;

use USS\Accelerator\Defer;
use USS\Accelerator\Entity\Shout;
use USS\Accelerator\Finder\ShoutFinder;
use USS\Accelerator\Realtime\Config;
use USS\Accelerator\Realtime\Publisher;
use USS\Accelerator\Realtime\Tokens;
use USS\Accelerator\RenderCache;
use XF\Entity\User;
use XF\Mvc\Entity\Repository;
use XF\Repository\ReactionRepository;
use XF\Repository\UserAlertRepository;

use function array_keys, array_map, array_reverse, array_values, count, max, min, random_int;

/**
 * Native shoutbox (1.2.0, DESIGN.md C3): feature gate, permissions, the window, the room revision, the
 * realtime signals and retention.
 *
 * Window: the newest getWindowSize() shouts the viewer can see (members they ignore left out), read
 * with ONE query (author and the visitor's own reaction joined) for the initial render.  A sync reads
 * only its [id, ver] index (getWindowIndex) and fetches entities just for what it renders.  Clients
 * mirror it as {id -> ver}.
 *
 * Room revision (REV_KEY in the XF cache): a random string replaced after every change has committed
 * (bumpRev() runs from Defer, i.e. after the response or at the end of the job), so a sync that
 * sends the revision it last saw gets {same: true} from one cache read, with no query and no render.
 * Without a configured XF cache the revision is '' and every sync answers in full.
 *
 * Signals (ids only, Publisher, after commit): shout, shout_up, shout_del, shout_trim, shout_resync on
 * Config::shoutChannel(); only when Config::$shoutbox and publishing is configured.
 */
class ShoutRepository extends Repository
{
	/** The one room; it only names the realtime channel '<prefix>:shout_1'. */
	public const int ROOM_ID = 1;

	/** Largest window (and so the most ids a client ever mirrors). */
	public const int MAX_WINDOW = 100;

	/** Ids / vers accepted by shouts/sync (= MAX_WINDOW: the client never holds more). */
	public const int SYNC_MAX_IDS = 100;

	/** Ids a sync may ask to have rendered whatever their ver (edit replies, missing items). */
	public const int SYNC_MAX_NEED = 20;

	/** Shouts per DELETE batch (purge, spam clean-up). */
	public const int PURGE_BATCH = 1000;

	public const string REV_KEY = 'uss_acc_shout_rev';

	/** Room revision lifetime: an idle room re-derives a fresh one, never an old value. */
	private const int REV_TTL = 86400;

	/** RateLimit key prefixes: member syncs, member writes (react/edit/delete), guest syncs per IP hash. */
	public const string RATE_SYNC = 'uss_acc_shout_';
	public const string RATE_WRITE = 'uss_acc_shout_w_';
	public const string RATE_GUEST = 'uss_acc_shout_g_';

	public const int WRITE_PER_MIN = 20;
	public const int GUEST_PER_MIN = 30;

	/** Consecutive shouts of one member within this many seconds (same day) form one bubble group. */
	public const int GROUP_GAP = 600;

	/** Placeholder shout id in the client's edit URL template. */
	public const int SENTINEL = 2147483647;

	/**
	 * Phrases the client needs (merged into XF.phrases by shoutbox.js), with the placeholders the client
	 * replaces kept literal.
	 *
	 * @var array<string, array<string, string>>
	 */
	private const array JS_PHRASES = [
		'uss_acc_shout_today' => [],
		'uss_acc_shout_yesterday' => [],
		'uss_acc_shout_editing' => [],
		'uss_acc_shout_x_new' => ['count' => '{count}'],
		'uss_acc_shout_jump_new' => [],
		'uss_acc_shout_paused_resume' => [],
		'uss_acc_shout_you_are_banned' => [],
		'uss_acc_shout_unavailable' => [],
		'uss_acc_shout_connecting' => [],
		'uss_acc_shout_not_in_view' => [],
		'uss_acc_shout_edit_gone' => [],
		'uss_acc_shout_chars_left' => ['count' => '{count}'],
		'uss_acc_shout_chars_over' => ['count' => '{count}'],
		'uss_acc_shout_not_sent' => [],
		'uss_acc_shout_prune_confirm' => [],
		'uss_acc_shout_pruned' => [],
		'uss_acc_shout_edit_not_saved' => [],
		'uss_acc_shout_new_from_x' => ['name' => '{name}', 'message' => '{message}'],
		'uss_acc_shout_sending' => [],
		'uss_acc_shout_slow_down' => [],
		'uss_acc_live_x_is_typing' => ['name' => '{name}'],
		'uss_acc_live_x_and_y_are_typing' => ['name1' => '{name1}', 'name2' => '{name2}'],
		'uss_acc_live_x_y_and_z_are_typing' => ['name1' => '{name1}', 'name2' => '{name2}', 'name3' => '{name3}'],
		'uss_acc_live_x_are_typing' => ['names' => '{names}'],
		'uss_acc_live_several_typing' => [],
	];

	/**
	 * Set by ShoutController::actionIndex: the full page already shows the shoutbox, so a widget on the
	 * same page renders nothing (its template hides itself too; this also skips the window query).
	 */
	public static bool $pageView = false;

	/**
	 * Feature gate from options only (no query): the master switch and ussAccShoutbox.
	 */
	public static function isEnabled(): bool
	{
		$options = \XF::options();

		return !empty($options->ussAccEnabled) && !empty($options->ussAccShoutbox);
	}

	/**
	 * Feature on, `view` permission and, for members, no active shoutbox ban.
	 */
	public static function canView(User $user): bool
	{
		if (!self::isEnabled() || !$user->hasPermission('ussAccShoutbox', 'view'))
		{
			return false;
		}

		if ($user->user_id
			&& \XF::repository(ShoutBanRepository::class)->getActiveBanEnd((int) $user->user_id) !== null
		)
		{
			return false;
		}

		return true;
	}

	/**
	 * Members only (guests never post, D13).
	 */
	public static function canPost(User $user): bool
	{
		return $user->user_id
			&& self::canView($user)
			&& $user->hasPermission('ussAccShoutbox', 'post');
	}

	public function getWindowSize(): int
	{
		$size = (int) ($this->options()->ussAccShoutboxDisplay ?? 50);

		return max(10, min(self::MAX_WINDOW, $size));
	}

	public function findWindow(User $viewer): ShoutFinder
	{
		/** @var ShoutFinder $finder */
		$finder = $this->finder(ShoutFinder::class);

		return $finder->notIgnored($viewer)
			->forViewer()
			->newestFirst()
			->limit($this->getWindowSize());
	}

	/**
	 * The viewer's window, oldest first.
	 *
	 * @return list<Shout>
	 */
	public function getWindow(User $viewer): array
	{
		return array_values(array_reverse($this->findWindow($viewer)->fetch()->toArray()));
	}

	/**
	 * The viewer's window as [id, ver] pairs, oldest first: the same rows as getWindow() (same conditions,
	 * order and size) from two columns of the shout table, no join and no entities.  A sync needs entities
	 * only for the few shouts it renders (getShoutsForRender), so the common sync after a `shout` signal,
	 * which every open shoutbox sends, costs a narrow primary-key scan plus one row instead of hydrating
	 * the whole window with its authors and reactions.
	 *
	 * @return list<array{0: int, 1: int}>
	 */
	public function getWindowIndex(User $viewer): array
	{
		/** @var ShoutFinder $finder */
		$finder = $this->em->getFinder(ShoutFinder::class, false);
		$rows = $finder->notIgnored($viewer)
			->newestFirst()
			->limit($this->getWindowSize())
			->fetchColumns('shout_id', 'ver');

		$index = [];
		foreach (array_reverse($rows) AS $row)
		{
			$index[] = [(int) $row['shout_id'], (int) $row['ver']];
		}

		return $index;
	}

	/**
	 * Shouts to render for the viewer (author and the visitor's own reaction joined), in the order of $ids.
	 * An id that is gone by now is left out: the client asks for it again or drops it with the next index.
	 *
	 * @param list<int> $ids
	 *
	 * @return list<Shout>
	 */
	public function getShoutsForRender(array $ids): array
	{
		if (!$ids)
		{
			return [];
		}

		$shouts = $this->em->findByIds(Shout::class, $ids, 'full');

		$ordered = [];
		foreach ($ids AS $id)
		{
			if (isset($shouts[$id]))
			{
				$ordered[] = $shouts[$id];
			}
		}

		return $ordered;
	}

	/**
	 * Rows for the initial render: grouping and day pills (the client applies the same rule after
	 * every change, shoutbox.js regroup): a shout continues the group of the previous one when it is by
	 * the same member, on the same day (visitor timezone) and less than GROUP_GAP seconds later.
	 *
	 * `day` is that day key (Shout::getDayKey()), so the row macro does not format it again.
	 *
	 * @param list<Shout> $ascending
	 *
	 * @return list<array{shout: Shout, groupStart: bool, groupEnd: bool, dayStart: bool, day: string}>
	 */
	public function decorate(array $ascending): array
	{
		$days = [];
		foreach ($ascending AS $i => $shout)
		{
			$days[$i] = $shout->getDayKey();
		}

		$same = function (int $a, int $b) use ($ascending, $days): bool
		{
			return $ascending[$a]->user_id == $ascending[$b]->user_id
				&& $days[$a] === $days[$b]
				&& ($ascending[$b]->shout_date - $ascending[$a]->shout_date) < self::GROUP_GAP;
		};

		$rows = [];
		$count = count($ascending);
		for ($i = 0; $i < $count; $i++)
		{
			$rows[] = [
				'shout' => $ascending[$i],
				'groupStart' => $i === 0 || !$same($i - 1, $i),
				'groupEnd' => $i === $count - 1 || !$same($i, $i + 1),
				'dayStart' => $i === 0 || $days[$i - 1] !== $days[$i],
				'day' => $days[$i],
			];
		}

		return $rows;
	}

	/**
	 * Adds `author` to the rows (null for the visitor's own shouts): the avatar and the name link exactly as the
	 * shout macro's xf:avatar and xf:username render them (the same template functions and arguments),
	 * rendered once per author and name instead of once per shout.  A window holds dozens of shouts by a
	 * handful of members.  Built right before the room renders (getViewParams), with the templater that
	 * renders it.
	 *
	 * @param list<array{shout: Shout}> $rows
	 *
	 * @return list<array>
	 */
	protected function addAuthorHtml(array $rows): array
	{
		$templater = $this->app()->templater();
		$memo = [];
		foreach ($rows AS &$row)
		{
			/** @var Shout $shout */
			$shout = $row['shout'];
			if ($shout->isOwn())
			{
				// own shouts show neither (the macro's isOwn)
				$row['author'] = null;
				continue;
			}

			$key = $shout->user_id . '|' . $shout->username;
			if (!isset($memo[$key]))
			{
				$user = $shout->User;
				$memo[$key] = [
					'avatar' => $templater->func('avatar', [$user, 'xs', false, ['defaultname' => $shout->username]]),
					'name' => $templater->func('username_link', [$user, true, ['defaultname' => $shout->username]]),
				];
			}
			$row['author'] = $memo[$key];
		}
		unset($row);

		return $rows;
	}

	/**
	 * The room revision, '' when no XF cache is configured (short-circuit off) or the cache fails.  A
	 * missing entry (expired or evicted) is replaced by a fresh random one, never by a fixed value, so a
	 * client can never hold a revision that matches again after a change it has not seen.
	 */
	public function getRev(): string
	{
		try
		{
			$cache = $this->app()->cache('', true, false);
			if (!$cache)
			{
				return '';
			}

			$item = $cache->getItem(self::REV_KEY);
			if ($item->isHit())
			{
				return (string) $item->get();
			}

			$rev = self::newRev();
			$item->set($rev);
			$item->expiresAfter(self::REV_TTL);
			$cache->save($item);

			return $rev;
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');

			return '';
		}
	}

	/**
	 * Replace the room revision after the current transaction has committed (Defer runs after the
	 * response; CLI, jobs and cron fall back to \XF::runOnce).  A bump before the commit would let a
	 * concurrent reader pair the new revision with the old window.  Keyed: one bump per request.
	 */
	public static function bumpRev(): void
	{
		try
		{
			Defer::push(static function (): void
			{
				try
				{
					$cache = \XF::app()->cache('', true, false);
					if (!$cache)
					{
						return;
					}

					$item = $cache->getItem(self::REV_KEY);
					$item->set(self::newRev());
					$item->expiresAfter(self::REV_TTL);
					$cache->save($item);
				}
				catch (\Throwable $e)
				{
					\XF::logException($e, false, 'USS Accelerator: ');
				}
			}, 'ussAccShoutRev');
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
		}
	}

	private static function newRev(): string
	{
		return \XF::$time . '.' . random_int(1, PHP_INT_MAX);
	}

	/**
	 * Queue one shout signal (ids only) on the room channel, when live delivery is on.  Never throws.
	 *
	 * @param array<string, int|string> $data
	 */
	public static function publish(string $key, array $data): void
	{
		try
		{
			$config = Config::get();
			if ($config->shoutbox && $config->canPublish())
			{
				Publisher::queue($key, $config->shoutChannel(), $data);
			}
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
		}
	}

	/**
	 * Everything the shoutbox macro needs for the visitor: rows, the composer flag, the client config
	 * (data-uss-shout) and the default reaction (the room's action controls template, whose reaction
	 * trigger is the one xf:react renders for a shout the visitor has not reacted to).  The revision is
	 * read BEFORE the window, so a change committed in between makes the boot sync answer in full
	 * instead of short-circuiting past it.  Guests get identical output (no token, no user id, no ignore
	 * list).
	 *
	 * @param string $mode 'widget' or 'page'
	 *
	 * @return array{rows: list<array>, canPost: bool, cfg: array<string, mixed>, maxLength: int, reaction: array}
	 */
	public function getViewParams(string $mode): array
	{
		$visitor = \XF::visitor();
		$options = $this->options();
		$language = \XF::language();
		$router = $this->app()->router('public');
		$userId = (int) $visitor->user_id;

		$rev = $this->getRev();
		$shouts = $this->getWindow($visitor);
		// the bodies come from the render cache with one batched fetch (RenderCache, shouts)
		RenderCache::recordShouts($shouts);

		$lastId = 0;
		foreach ($shouts AS $shout)
		{
			$lastId = max($lastId, (int) $shout->shout_id);
		}

		$canPost = self::canPost($visitor);
		$maxLength = (int) ($options->ussAccShoutboxMaxLength ?? 280);
		$poll = max(3, min(300, (int) ($options->ussAccShoutboxPoll ?? 10)));

		$rt = null;
		$ignored = [];
		if ($userId)
		{
			$token = Tokens::shout();
			if ($token)
			{
				$rt = [
					'channel' => $token['channel'],
					'token' => $token['token'],
					'typing' => $token['typing']['token'] ?? null,
				];
			}

			$ignored = array_map('intval', array_keys($visitor->Profile->ignored ?? []));
		}

		// one query for all of them: rendering each right after \XF::phrase() loaded them one by one
		$language->requirePhrases(array_keys(self::JS_PHRASES));
		$phrases = [];
		foreach (self::JS_PHRASES AS $key => $params)
		{
			// text for textContent: raw, the client never inserts it as HTML
			$phrases[$key] = \XF::phrase($key, $params)->render('raw');
		}

		$cfg = [
			'v' => 1,
			'mode' => $mode === 'page' ? 'page' : 'widget',
			'uid' => $userId,
			'guest' => !$userId,
			'banned' => false,
			'canPrune' => $userId > 0 && $visitor->hasPermission('ussAccShoutbox', 'prune'),
			'lastId' => $lastId,
			'rev' => $rev,
			'today' => $language->date(\XF::$time, 'Y-m-d'),
			'yday' => $language->date(\XF::$time - 86400, 'Y-m-d'),
			'now' => \XF::$time,
			'poll' => $poll,
			'maxLength' => $maxLength,
			'gif' => !empty($options->giphy['enabled']),
			'ign' => $ignored,
			'rt' => $rt,
			'syncUrl' => $router->buildLink('shouts/sync'),
			'postUrl' => $router->buildLink('shouts/post'),
			'pruneUrl' => $router->buildLink('shouts/prune'),
			'editUrl' => $router->buildLink('shouts/edit', ['shout_id' => self::SENTINEL]),
			'sentinel' => self::SENTINEL,
			'smiliesUrl' => $router->buildLink('editor/smilies-emoji'),
			'gifUrl' => $router->buildLink('editor/insert-gif'),
			'gifSearchUrl' => $router->buildLink('editor/insert-gif-search'),
			'phrases' => $phrases,
		];

		return [
			'rows' => $this->addAuthorHtml($this->decorate($shouts)),
			'canPost' => $canPost,
			'cfg' => $cfg,
			'maxLength' => $maxLength,
			'reaction' => $this->app()->container('reactionDefault'),
		];
	}

	/**
	 * Retention (cron): delete shouts older than ussAccShoutboxMaxAge hours and all but the newest
	 * ussAccShoutboxKeep, in batches.  Ids rise with time, so both rules reduce to "id at or below
	 * $upTo", which is also what clients drop on the single `shout_trim` signal.  Reports keep their
	 * content_info snapshot.
	 *
	 * @return int shouts deleted
	 */
	public function purge(): int
	{
		$db = $this->db();
		$options = $this->options();

		$upTo = 0;

		$maxAge = (int) ($options->ussAccShoutboxMaxAge ?? 0);
		if ($maxAge > 0)
		{
			$upTo = (int) $db->fetchOne(
				'SELECT MAX(shout_id) FROM xf_uss_acc_shout WHERE shout_date < ?',
				\XF::$time - $maxAge * 3600
			);
		}

		$keep = (int) ($options->ussAccShoutboxKeep ?? 0);
		if ($keep > 0)
		{
			$upTo = max($upTo, (int) $db->fetchOne(
				'SELECT shout_id FROM xf_uss_acc_shout ORDER BY shout_id DESC LIMIT 1 OFFSET ' . $keep
			));
		}

		$total = 0;
		while ($upTo > 0)
		{
			$ids = $db->fetchAllColumn(
				'SELECT shout_id FROM xf_uss_acc_shout WHERE shout_id <= ? ORDER BY shout_id LIMIT ' . self::PURGE_BATCH,
				$upTo
			);
			if (!$ids)
			{
				break;
			}

			$total += $this->deleteIds($ids);

			if (count($ids) < self::PURGE_BATCH)
			{
				break;
			}
		}

		if ($total)
		{
			self::bumpRev();
			self::publish('shout_trim', ['t' => 'shout_trim', 'upTo' => $upTo]);
		}

		return $total;
	}

	/**
	 * Delete every shout in the room (moderator `/prune`).  Ids are captured once so a shout posted
	 * while the batches run is not accidentally removed; the largest captured id is the prune floor the
	 * clients receive, so an in-flight sync cannot bring the old window back.  Reactions and alerts go
	 * with their shouts.
	 *
	 * @return int shouts deleted
	 */
	public function prune(): int
	{
		$db = $this->db();
		$upTo = (int) $db->fetchOne('SELECT MAX(shout_id) FROM xf_uss_acc_shout');
		if ($upTo <= 0)
		{
			return 0;
		}

		$total = 0;
		do
		{
			$ids = $db->fetchAllColumn(
				'SELECT shout_id FROM xf_uss_acc_shout WHERE shout_id <= ? ORDER BY shout_id LIMIT ' . self::PURGE_BATCH,
				$upTo
			);
			if (!$ids)
			{
				break;
			}

			$total += $this->deleteIds($ids);
		}
		while (count($ids) === self::PURGE_BATCH);

		if ($total)
		{
			self::bumpRev();
			self::publish('shout_prune', ['t' => 'shout_prune', 'upTo' => $upTo]);
		}

		return $total;
	}

	/**
	 * Spam clean-up: delete every shout of a member (batched) and send one `shout_resync`.
	 *
	 * @return int shouts deleted
	 */
	public function deleteByUser(int $userId): int
	{
		if ($userId <= 0)
		{
			return 0;
		}

		$db = $this->db();
		$total = 0;
		do
		{
			$ids = $db->fetchAllColumn(
				'SELECT shout_id FROM xf_uss_acc_shout WHERE user_id = ? ORDER BY shout_id LIMIT ' . self::PURGE_BATCH,
				$userId
			);
			if ($ids)
			{
				$total += $this->deleteIds($ids);
			}
		}
		while (count($ids) === self::PURGE_BATCH);

		if ($total)
		{
			self::bumpRev();
			self::publish('shout_resync', ['t' => 'shout_resync']);
		}

		return $total;
	}

	/**
	 * Bulk delete without entities: their reactions (never counted) and alerts first, then the rows.
	 *
	 * @param list<int|string> $ids
	 */
	protected function deleteIds(array $ids): int
	{
		$ids = array_map('intval', $ids);

		$this->repository(ReactionRepository::class)->fastDeleteReactions('uss_acc_shout', $ids, false);
		$this->repository(UserAlertRepository::class)->fastDeleteAlertsForContent('uss_acc_shout', $ids);

		$db = $this->db();

		return (int) $db->delete('xf_uss_acc_shout', 'shout_id IN (' . $db->quote($ids) . ')');
	}
}
