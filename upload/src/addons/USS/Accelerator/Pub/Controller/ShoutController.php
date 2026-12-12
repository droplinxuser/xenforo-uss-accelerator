<?php

namespace USS\Accelerator\Pub\Controller;

use USS\Accelerator\Entity\Shout;
use USS\Accelerator\Entity\ShoutBan;
use USS\Accelerator\Realtime\Config;
use USS\Accelerator\Realtime\RateLimit;
use USS\Accelerator\Repository\ShoutBanRepository;
use USS\Accelerator\Repository\ShoutRepository;
use USS\Accelerator\Service\Shout\BanService;
use USS\Accelerator\Service\Shout\CreatorService;
use USS\Accelerator\Service\Shout\DeleterService;
use USS\Accelerator\Service\Shout\EditorService;
use XF\ControllerPlugin\ReactionPlugin;
use XF\ControllerPlugin\ReportPlugin;
use XF\Entity\User;
use XF\Mvc\ParameterBag;
use XF\Mvc\Reply\AbstractReply;
use XF\Pub\Controller\AbstractController;

use function array_combine, array_flip, array_map, array_slice, array_unique, array_values, count, crc32, hash_equals, ltrim, max, mb_strtolower, min, preg_match, preg_match_all, preg_replace_callback, stripos, strlen, strtolower, substr;

/**
 * Native shoutbox (1.2.0, DESIGN.md C3).  Route prefix `shouts` (format ":int<shout_id>/", context
 * ussAccShoutbox); `shoutbox` stays free for another shoutbox add-on installed alongside.
 *
 *   GET  shouts/                  full page (uss_acc_shoutbox_page)
 *   POST shouts/sync              WindowReply: the visitor's window index + HTML of new/changed/needed shouts
 *   POST shouts/post              new shout, then a WindowReply (+ posted)
 *   POST shouts/prune             moderator `/prune`: hard-delete every shout (empty window reply)
 *   GET  shouts/<id>/edit         {shout_id, message: raw BB code, mentions as @name}
 *   POST shouts/<id>/edit         save, then a WindowReply rendering <id> (+ edited)
 *   GET|POST shouts/<id>/delete   overlay / hard delete
 *   GET|POST shouts/<id>/react    core ReactionPlugin;  GET shouts/<id>/reactions: core list overlay
 *   GET|POST shouts/<id>/report   core ReportPlugin
 *   GET|POST shouts/<id>/ban      overlay / save a shoutbox ban;  GET shouts/bans;  POST shouts/lift-ban
 *
 * Access: feature off -> 404; no `view` -> no-permission (403); a shout-banned member gets 403 with
 * JSON `banned: true` on every action except the page, which shows the ban notice.  Every reply is
 * `Cache-control: private, no-store`.  CSRF: core checks _xfToken on every POST and on every js*
 * response type.
 *
 * Load: sync is the one endpoint for live updates, polling, guests and catch-up.  A sync that sends the
 * room revision it last saw and finds it unchanged answers from one cache read (no query, no render);
 * otherwise a two-column window index query plus entities for the shouts it renders.  Per-minute caps (Realtime\RateLimit, XF cache): member syncs, guest syncs
 * per IP hash, member react/edit/delete writes; posting uses the flood check (ussAccShoutboxFlood).
 */
class ShoutController extends AbstractController
{
	public const int BANS_PER_PAGE = 25;

	/** Longest room revision accepted from a client. */
	private const int MAX_REV_LENGTH = 40;
	/** seconds a send nonce maps to its shout: longer than any client retry */
	private const int NONCE_TTL = 600;

	#[\Override]
	protected function preDispatchController($action, ParameterBag $params)
	{
		parent::preDispatchController($action, $params);

		// set before any check, so error replies carry it too (App::preRender only adds a default)
		$this->app->response()->header('Cache-control', 'private, no-store, max-age=0');

		if (!ShoutRepository::isEnabled())
		{
			throw $this->exception($this->notFound());
		}

		$visitor = \XF::visitor();
		if (!$visitor->hasPermission('ussAccShoutbox', 'view'))
		{
			throw $this->exception($this->noPermission());
		}

		if ($visitor->user_id && strtolower((string) $action) !== 'index')
		{
			$banEnd = $this->getBanRepo()->getActiveBanEnd((int) $visitor->user_id);
			if ($banEnd !== null)
			{
				throw $this->exception($this->bannedReply($banEnd));
			}
		}
	}

	public function actionIndex(ParameterBag $params)
	{
		$this->assertNotEmbeddedImageRequest();

		$visitor = \XF::visitor();
		$banEnd = $visitor->user_id ? $this->getBanRepo()->getActiveBanEnd((int) $visitor->user_id) : null;

		ShoutRepository::$pageView = true;

		$viewParams = [
			'params' => $banEnd === null ? $this->getShoutRepo()->getViewParams('page') : null,
			'banEnd' => $banEnd,
			'canManageBans' => $visitor->user_id && $visitor->hasPermission('ussAccShoutbox', 'ban'),
		];

		return $this->view('USS\Accelerator:Shout\Index', 'uss_acc_shoutbox_page', $viewParams);
	}

	public function actionSync(ParameterBag $params)
	{
		$this->assertPostOnly();

		$limited = $this->checkSyncRate();
		if ($limited)
		{
			return $limited;
		}

		$rev = $this->filter('rev', 'str');
		if (strlen($rev) > self::MAX_REV_LENGTH)
		{
			$rev = '';
		}

		return $this->syncReply(
			$this->filter('ids', 'array-uint'),
			$this->filter('vers', 'array-uint'),
			$this->filter('need', 'array-uint'),
			$rev
		);
	}

	public function actionPost(ParameterBag $params)
	{
		$this->assertPostOnly();

		$visitor = \XF::visitor();
		if (!ShoutRepository::canPost($visitor))
		{
			return $this->noPermission();
		}

		// a send that timed out may have been saved: the client sends the same nonce again with the same
		// text, and gets the first shout back instead of a second one
		$nonceItem = $this->shoutNonceItem((int) $visitor->user_id, $this->filter('nonce', 'str'));
		if ($nonceItem && $nonceItem->isHit())
		{
			$sentId = (int) $nonceItem->get();
			if ($sentId && $this->em()->find(Shout::class, $sentId))
			{
				return $this->syncReply(
					$this->filter('ids', 'array-uint'),
					$this->filter('vers', 'array-uint'),
					[],
					'',
					['posted' => $sentId]
				);
			}
		}

		// counted with edits and deletes: the flood check alone is off for members who bypass it (or at 0),
		// and every shout makes each open room sync
		$limited = $this->checkWriteRate();
		if ($limited)
		{
			return $limited;
		}

		/** @var CreatorService $creator */
		$creator = $this->service(CreatorService::class, $visitor);
		$creator->setMessage($this->filter('message', 'str'));
		$creator->checkForSpam();
		if (!$creator->validate($errors))
		{
			return $this->error($errors);
		}

		// after validation (core order): a refused shout does not start the flood interval
		$flood = (int) ($this->options()->ussAccShoutboxFlood ?? 0);
		if ($flood > 0)
		{
			$this->assertNotFlooding('uss_acc_shout', $flood);
		}

		/** @var Shout $shout */
		$shout = $creator->save();
		$creator->sendNotifications();

		if ($nonceItem)
		{
			try
			{
				$nonceItem->set((int) $shout->shout_id);
				$nonceItem->expiresAfter(self::NONCE_TTL);
				$this->app()->cache('', true, false)->save($nonceItem);
			}
			catch (\Throwable $e)
			{
				\XF::logException($e, false, 'USS Accelerator: ');
			}
		}

		return $this->syncReply(
			$this->filter('ids', 'array-uint'),
			$this->filter('vers', 'array-uint'),
			[],
			'',
			['posted' => (int) $shout->shout_id]
		);
	}

	/**
	 * Moderator `/prune`: delete every shout in the room.  Returns the normal window reply (empty), so
	 * every mounted view clears through the same sync contract; other clients get the coarse
	 * `shout_prune` signal and their own empty sync.
	 */
	public function actionPrune(ParameterBag $params)
	{
		$visitor = \XF::visitor();
		if (!$visitor->user_id || !$visitor->hasPermission('ussAccShoutbox', 'prune'))
		{
			return $this->noPermission();
		}

		if (!$this->isPost())
		{
			return $this->view('USS\Accelerator:Shout\Prune', 'uss_acc_shout_prune', []);
		}

		$count = $this->getShoutRepo()->prune();
		if ($count)
		{
			// a single delete is logged against the shout; a prune leaves no shout, so it is logged against
			// the member who ran it (XF logs only actions by moderators)
			$this->app()->logger()->logModeratorAction('user', $visitor, 'uss_acc_shout_prune', ['count' => $count]);
		}

		return $this->syncReply([], [], [], '', ['pruned' => $count]);
	}

	public function actionEdit(ParameterBag $params)
	{
		$shout = $this->assertViewableShout((int) $params->shout_id);
		if (!$shout->canEdit($error))
		{
			return $this->noPermission($error);
		}

		if (!$this->isPost())
		{
			// the stored BB code (not the censored getter), with mentions as the member typed them (below),
			// so saving it back changes nothing
			$reply = $this->message($this->mentionsAsTyped((string) $shout->getValue('message')));
			$reply->setJsonParam('shout_id', (int) $shout->shout_id);

			return $reply;
		}

		$limited = $this->checkWriteRate();
		if ($limited)
		{
			return $limited;
		}

		/** @var EditorService $editor */
		$editor = $this->service(EditorService::class, $shout);
		$editor->setLogModerator(!$shout->isOwn());
		$editor->setMessage($this->filter('message', 'str'));
		$editor->checkForSpam();
		if (!$editor->validate($errors))
		{
			return $this->error($errors);
		}
		$editor->save();

		$shoutId = (int) $shout->shout_id;

		return $this->syncReply(
			$this->filter('ids', 'array-uint'),
			$this->filter('vers', 'array-uint'),
			[$shoutId],
			'',
			['edited' => $shoutId]
		);
	}

	public function actionDelete(ParameterBag $params)
	{
		$shout = $this->assertViewableShout((int) $params->shout_id);
		if (!$shout->canDelete($error))
		{
			return $this->noPermission($error);
		}

		if (!$this->isPost())
		{
			return $this->view('USS\Accelerator:Shout\Delete', 'uss_acc_shout_delete', [
				'shout' => $shout,
			]);
		}

		$limited = $this->checkWriteRate();
		if ($limited)
		{
			return $limited;
		}

		$shoutId = (int) $shout->shout_id;

		/** @var DeleterService $deleter */
		$deleter = $this->service(DeleterService::class, $shout);
		$deleter->setLogModerator(!$shout->isOwn());
		$deleter->delete();

		// back to the page the overlay was opened on (a widget on a thread keeps the member there)
		$reply = $this->redirect(
			$this->getDynamicRedirect($this->buildLink('shouts')),
			\XF::phrase('uss_acc_shout_deleted')
		);
		$reply->setJsonParam('deleted', $shoutId);

		return $reply;
	}

	public function actionReact(ParameterBag $params)
	{
		$shout = $this->assertViewableShout((int) $params->shout_id);

		if ($this->isPost())
		{
			$limited = $this->checkWriteRate();
			if ($limited)
			{
				return $limited;
			}
		}

		// a reaction re-saves the shout through the reaction handler: nothing there for the moderator log
		$shout->setOption('log_moderator', false);

		return $this->plugin(ReactionPlugin::class)->actionReactSimple($shout, 'shouts');
	}

	public function actionReactions(ParameterBag $params)
	{
		$shout = $this->assertViewableShout((int) $params->shout_id);

		$breadcrumbs = [[
			'href' => $this->buildLink('shouts'),
			'value' => \XF::phrase('uss_acc_shoutbox'),
		]];
		$title = \XF::phrase('uss_acc_members_who_reacted_to_shout_by_x', ['username' => $shout->username]);

		return $this->plugin(ReactionPlugin::class)->actionReactions($shout, 'shouts/reactions', $title, $breadcrumbs);
	}

	public function actionReport(ParameterBag $params)
	{
		$shout = $this->assertViewableShout((int) $params->shout_id);
		if (!$shout->canReport($error))
		{
			return $this->noPermission($error);
		}

		return $this->plugin(ReportPlugin::class)->actionReport(
			'uss_acc_shout',
			$shout,
			$this->buildLink('shouts/report', $shout),
			$this->getDynamicRedirect($this->buildLink('shouts'))
		);
	}

	public function actionBan(ParameterBag $params)
	{
		$shout = $this->assertViewableShout((int) $params->shout_id);
		if (!$shout->canBan($error))
		{
			return $this->noPermission($error);
		}

		$user = $shout->User;

		if (!$this->isPost())
		{
			return $this->view('USS\Accelerator:Shout\Ban', 'uss_acc_shout_ban', [
				'shout' => $shout,
				'user' => $user,
				'ban' => $this->em()->find(ShoutBan::class, (int) $user->user_id),
			]);
		}

		$end = 0;
		if ($this->filter('length', 'str') !== 'permanent')
		{
			$end = (int) $this->filter('end_date', 'datetime,end');
			if ($end <= 0)
			{
				return $this->error(\XF::phrase('uss_acc_shout_ban_end_must_be_future'));
			}
		}

		/** @var BanService $banService */
		$banService = $this->service(BanService::class, $user);
		$banService->setEnd($end);
		$banService->setReason($this->filter('reason', 'str'));
		if (!$banService->validate($errors))
		{
			return $this->error($errors);
		}
		$banService->save();

		$reply = $this->redirect(
			$this->getDynamicRedirect($this->buildLink('shouts')),
			\XF::phrase('uss_acc_shout_ban_saved')
		);
		$reply->setJsonParam('banned_user_id', (int) $user->user_id);

		return $reply;
	}

	public function actionBans(ParameterBag $params)
	{
		$this->assertCanManageBans();

		$page = $this->filterPage();
		$perPage = self::BANS_PER_PAGE;

		$finder = $this->finder(ShoutBan::class)
			->with(['User', 'BanUser'])
			->order('ban_date', 'DESC')
			->limitByPage($page, $perPage);

		$total = $finder->total();
		$this->assertValidPage($page, $perPage, $total, 'shouts/bans');

		return $this->view('USS\Accelerator:Shout\Bans', 'uss_acc_shout_bans', [
			'bans' => $finder->fetch(),
			'total' => $total,
			'page' => $page,
			'perPage' => $perPage,
		]);
	}

	public function actionLiftBan(ParameterBag $params)
	{
		$this->assertPostOnly();
		$this->assertCanManageBans();

		/** @var ShoutBan|null $ban */
		$ban = $this->em()->find(ShoutBan::class, $this->filter('user_id', 'uint'), ['User']);
		if ($ban)
		{
			if ($ban->User)
			{
				/** @var BanService $banService */
				$banService = $this->service(BanService::class, $ban->User);
				$banService->lift();
			}
			else
			{
				// the member is gone: nothing to log against, just drop the row
				$ban->delete();
			}
		}

		return $this->redirect($this->buildLink('shouts/bans'), \XF::phrase('uss_acc_shout_ban_lifted'));
	}

	/**
	 * The window reply shared by sync, post and edit (DESIGN.md C3 "sync protocol").
	 *
	 * @param array<int|string, int> $ids  shout ids the client holds (parallel to $vers)
	 * @param array<int|string, int> $vers their versions
	 * @param array<int|string, int> $need ids to render whatever their version
	 * @param string $rev the room revision the client last saw ('' = always answer in full)
	 * @param array<string, int> $extra extra JSON params (posted, edited)
	 */
	protected function syncReply(array $ids, array $vers, array $need, string $rev, array $extra = []): AbstractReply
	{
		$repo = $this->getShoutRepo();
		$language = \XF::language();
		$visitor = \XF::visitor();

		$cur = $repo->getRev();
		$state = [
			'rev' => $cur,
			'now' => \XF::$time,
			'today' => $language->date(\XF::$time, 'Y-m-d'),
			'yday' => $language->date(\XF::$time - 86400, 'Y-m-d'),
		];

		if ($rev !== '' && $cur !== '' && hash_equals($cur, $rev))
		{
			// nothing changed: no template render and no html block (the common reply of an idle poll)
			$reply = $this->message('');
			$reply->setJsonParam('ussShout', ['same' => true] + $state);

			return $this->addJsonParams($reply, $extra);
		}

		// the index from two columns; entities only for what this viewer is missing (usually the one new
		// shout of a signal sync).  A row changed between the two reads renders at its newer ver: the
		// client sees the mismatch against the index and asks for it again (need), so it still converges.
		$index = $repo->getWindowIndex($visitor);

		$ids = array_values($ids);
		$vers = array_values($vers);
		$n = min(count($ids), count($vers), ShoutRepository::SYNC_MAX_IDS);
		$known = $n ? array_combine(array_slice($ids, 0, $n), array_slice($vers, 0, $n)) : [];
		$needSet = array_flip(array_slice(array_values(array_unique($need)), 0, ShoutRepository::SYNC_MAX_NEED));

		$renderIds = [];
		foreach ($index AS [$id, $ver])
		{
			if (!isset($known[$id]) || (int) $known[$id] !== $ver || isset($needSet[$id]))
			{
				$renderIds[] = $id;
			}
		}
		$render = $repo->getShoutsForRender($renderIds);

		$reply = $this->view('USS\Accelerator:Shout\Sync', 'uss_acc_shoutbox_items', ['shouts' => $render]);
		$reply->setJsonParam('ussShout', ['same' => false] + $state + [
			'win' => $index,
			'canPost' => ShoutRepository::canPost($visitor),
		]);

		return $this->addJsonParams($reply, $extra);
	}

	/**
	 * The edit composer is a plain textarea, and a mention is stored as [USER=id]name[/USER] (the preparer's
	 * mentions processor), which the member never typed: it goes back to "@name", and saving turns it into
	 * the same tag again (edits send no mention alerts).  A tag whose member was renamed or deleted since
	 * stays as stored, because "@old name" would no longer resolve and the link would be lost.
	 */
	protected function mentionsAsTyped(string $message): string
	{
		$pattern = '#\[user=(\d+)\](.*?)\[/user\]#is';
		if (stripos($message, '[user=') === false || !preg_match_all($pattern, $message, $matches))
		{
			return $message;
		}

		$users = $this->em()->findByIds(User::class, array_map('intval', $matches[1]));

		return (string) preg_replace_callback($pattern, function (array $m) use ($users): string
		{
			$name = ltrim($m[2], '@');
			$user = $users[(int) $m[1]] ?? null;
			if (!$user || $name === '' || mb_strtolower((string) $user->username) !== mb_strtolower($name))
			{
				return $m[0];
			}

			return '@' . $name;
		}, $message);
	}

	/**
	 * @param array<string, mixed> $params
	 */
	protected function addJsonParams(AbstractReply $reply, array $params): AbstractReply
	{
		foreach ($params AS $key => $value)
		{
			$reply->setJsonParam($key, $value);
		}

		return $reply;
	}

	/**
	 * Members: twice the live fetch cap per minute, at least 120 (0 = the live cap is off: no cap).
	 * Guests: GUEST_PER_MIN per IPv4 address or IPv6 /64 (crc32, the address is never stored in a key).
	 */
	protected function checkSyncRate(): ?AbstractReply
	{
		$visitor = \XF::visitor();
		if ($visitor->user_id)
		{
			$fetchPerMinute = Config::get()->fetchPerMinute;
			$perMinute = $fetchPerMinute > 0 ? max(120, 2 * $fetchPerMinute) : 0;
			$retry = RateLimit::retryAfter(ShoutRepository::RATE_SYNC, (int) $visitor->user_id, $perMinute);
		}
		else
		{
			$retry = RateLimit::retryAfter(
				ShoutRepository::RATE_GUEST,
				crc32(self::guestRateId((string) $this->request->getIp())),
				ShoutRepository::GUEST_PER_MIN
			);
		}

		return $retry ? $this->rateLimitedReply($retry) : null;
	}

	/**
	 * The cache item that remembers which shout a client nonce produced, or null (no nonce, a malformed
	 * one, no cache: every send is then a new shout, as before).
	 */
	protected function shoutNonceItem(int $userId, string $nonce): ?\Psr\Cache\CacheItemInterface
	{
		if (!$userId || !preg_match('/^[A-Za-z0-9_-]{12,40}$/', $nonce))
		{
			return null;
		}

		try
		{
			$cache = $this->app()->cache('', true, false);

			return $cache ? $cache->getItem('ussAccShoutNonce_' . $userId . '_' . $nonce) : null;
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');

			return null;
		}
	}

	/**
	 * An IPv6 client usually holds a whole /64 and can rotate through it, so its guest counter is the
	 * network's, not the address's.
	 */
	protected static function guestRateId(string $ip): string
	{
		$packed = @inet_pton($ip);
		if ($packed !== false && strlen($packed) === 16 && substr($packed, 0, 12) !== "\0\0\0\0\0\0\0\0\0\0\xff\xff")
		{
			return substr($packed, 0, 8);
		}

		return $ip;
	}

	/**
	 * React, edit and delete POSTs; moderators (editAny / deleteAny / prune) are never capped.
	 */
	protected function checkWriteRate(): ?AbstractReply
	{
		$visitor = \XF::visitor();
		if ($visitor->hasPermission('ussAccShoutbox', 'editAny')
			|| $visitor->hasPermission('ussAccShoutbox', 'deleteAny')
			|| $visitor->hasPermission('ussAccShoutbox', 'prune'))
		{
			return null;
		}

		$retry = RateLimit::retryAfter(ShoutRepository::RATE_WRITE, (int) $visitor->user_id, ShoutRepository::WRITE_PER_MIN);

		return $retry ? $this->rateLimitedReply($retry) : null;
	}

	protected function rateLimitedReply(int $retry): AbstractReply
	{
		$reply = $this->error(\XF::phrase('uss_acc_shout_slow_down'), 429);
		$reply->setJsonParam('retry_after', $retry);
		$this->app->response()->header('Retry-After', (string) $retry);

		return $reply;
	}

	protected function bannedReply(int $banEnd): AbstractReply
	{
		$message = $banEnd
			? \XF::phrase('uss_acc_shout_you_are_banned_until_x', ['date' => \XF::language()->dateTime($banEnd)])
			: \XF::phrase('uss_acc_shout_you_are_banned');

		$reply = $this->error($message, 403);
		$reply->setJsonParam('banned', true);

		return $reply;
	}

	protected function assertViewableShout(int $shoutId): Shout
	{
		/** @var Shout|null $shout */
		$shout = $this->em()->find(Shout::class, $shoutId, 'full');
		if (!$shout || !$shout->canView($error))
		{
			throw $this->exception($this->notFound(\XF::phrase('uss_acc_shout_not_in_view')));
		}

		return $shout;
	}

	protected function assertCanManageBans(): void
	{
		$visitor = \XF::visitor();
		if (!$visitor->user_id || !$visitor->hasPermission('ussAccShoutbox', 'ban'))
		{
			throw $this->exception($this->noPermission());
		}
	}

	protected function getShoutRepo(): ShoutRepository
	{
		return $this->repository(ShoutRepository::class);
	}

	protected function getBanRepo(): ShoutBanRepository
	{
		return $this->repository(ShoutBanRepository::class);
	}

	/**
	 * Only the full page is a page view; sync, post and the overlays never touch xf_session_activity.
	 */
	#[\Override]
	protected function canUpdateSessionActivity($action, ParameterBag $params, AbstractReply &$reply, &$viewState)
	{
		if (strtolower((string) $action) !== 'index')
		{
			return false;
		}

		return parent::canUpdateSessionActivity($action, $params, $reply, $viewState);
	}

	#[\Override]
	public static function getActivityDetails(array $activities)
	{
		return \XF::phrase('uss_acc_viewing_shoutbox');
	}
}
