<?php

namespace USS\Accelerator\Pub\Controller;

use USS\Accelerator\Realtime\Config;
use USS\Accelerator\Realtime\Tokens;
use USS\Accelerator\Repository\ShoutRepository;
use XF\Entity\ConversationMaster;
use XF\Entity\Forum;
use XF\Entity\Thread;
use XF\Mvc\ParameterBag;
use XF\Mvc\Reply\AbstractReply;
use XF\Pub\Controller\AbstractController;

use function array_slice, count, in_array;

/**
 * POST uss-acc/realtime-token/  (route: prefix uss-acc, sub_name realtime-token, action_prefix token)
 *
 * Members only.  CSRF is enforced by Mvc\Controller::preDispatch() -> checkCsrfIfNeeded() for every
 * non-GET request (Controller.php:137-166); the client sends _xfToken through XF.ajax.
 *
 * Input:  thread_ids[] (optional, max 20) - threads whose subscription token should be renewed;
 *         forum_ids[] (optional, max 5, 1.2.5) - forums (node ids) whose live forum activity token should be
 *         renewed (Tokens::forum: view, viewOthers and viewContent);
 *         dm_ids[] (optional, max 50) - conversations whose dm channel token should be renewed or issued
 *         (only for current recipients, Tokens::dm);
 *         shout_ids[] (optional, 1.2.0) - only ShoutRepository::ROOM_ID is honoured: the shoutbox room token
 *         (Tokens::shout: feature on, view permission, not shout-banned).
 * Output: {status:'ok', ussRt:{tok, exp, now, threads:{<id>:{channel, token, exp, typing}},
 *         forums:{<node id>:{channel, token, exp}}, dms:{<id>:{…}}, shouts:{'1':{channel, token, exp, typing}}}};
 *         threads, forums, dms and shouts are always JSON objects
 *         (empty when nothing was issued, so a banned member simply gets no `shouts` entry)
 *         (+ XF's visitor counts,
 * Mvc\Renderer\Json::addDefaultJsonParams; the client applies them as a catch-up after a reconnect).
 *
 * Rate limit (DESIGN.md B3.17): done in nginx with limit_req before PHP, keyed per session cookie
 * (README "Token route rate limit"),
 * not here: XF's flood check would add a query and a write to every refresh.  The client calls this
 * about once per token lifetime per browser, plus once on a reconnect after a long idle or a
 * back/forward restore, and backs off 15 s doubling to 10 min on any failure (429 included).
 */
class RealtimeController extends AbstractController
{
	private const int MAX_THREADS = 20;

	/** A page shows one forum's thread list; a few more cover tabs left open on other forums. */
	private const int MAX_FORUMS = 5;

	/** The Messenger list subscribes to the dm channels of its loaded rows. */
	private const int MAX_DMS = 50;

	public function actionToken(ParameterBag $params)
	{
		$this->assertPostOnly();

		$visitor = \XF::visitor();
		if (!$visitor->user_id)
		{
			return $this->noPermission();
		}

		$config = Config::get();
		if (!$config->enabled)
		{
			return $this->notFound();
		}

		$conn = Tokens::connection($visitor, $config);
		if (!$conn)
		{
			return $this->notFound();
		}

		$threads = [];
		if ($config->threads)
		{
			$threadIds = $this->filter('thread_ids', 'array-uint');
			$threadIds = array_slice(array_values(array_unique(array_filter($threadIds))), 0, self::MAX_THREADS);

			if (count($threadIds))
			{
				$with = [
					'Forum',
					'Forum.Node',
					'Forum.Node.Permissions|' . $visitor->permission_combination_id,
				];
				if ($config->typing)
				{
					// Thread::canReply() (typing twin) reads ReplyBans[visitor]: one join, not a query per thread
					$with[] = 'ReplyBans|' . $visitor->user_id;
				}

				/** @var \XF\Mvc\Entity\AbstractCollection<Thread> $found */
				$found = $this->em()->findByIds(Thread::class, $threadIds, $with);
				foreach ($found AS $thread)
				{
					$sub = Tokens::thread($thread, $config);
					if ($sub)
					{
						$threads[(string) $thread->thread_id] = [
							'channel' => $sub['channel'],
							'token' => $sub['token'],
							'exp' => $sub['exp'],
							'typing' => $sub['typing'] ?? null,
						];
					}
				}
			}
		}

		$forums = [];
		if ($config->forums)
		{
			$forumIds = $this->filter('forum_ids', 'array-uint');
			$forumIds = array_slice(array_values(array_unique(array_filter($forumIds))), 0, self::MAX_FORUMS);

			if (count($forumIds))
			{
				// One query: the forums with their nodes and the visitor's node permissions, which
				// Tokens::forum() reads (canView, viewOthers, viewContent)
				$with = [
					'Node',
					'Node.Permissions|' . $visitor->permission_combination_id,
				];

				/** @var \XF\Mvc\Entity\AbstractCollection<Forum> $found */
				$found = $this->em()->findByIds(Forum::class, $forumIds, $with);
				foreach ($found AS $forum)
				{
					$sub = Tokens::forum($forum, $config);
					if ($sub)
					{
						$forums[(string) $forum->node_id] = [
							'channel' => $sub['channel'],
							'token' => $sub['token'],
							'exp' => $sub['exp'],
						];
					}
				}
			}
		}

		$dms = [];
		if ($config->liveDm)
		{
			$dmIds = $this->filter('dm_ids', 'array-uint');
			$dmIds = array_slice(array_values(array_unique(array_filter($dmIds))), 0, self::MAX_DMS);

			if (count($dmIds))
			{
				// One query: the masters with the visitor's own ConversationUser and recipient rows, so
				// ConversationMaster::canView() (isset(Users[visitor])) needs no further query.
				$with = [
					'Users|' . $visitor->user_id,
					'Recipients|' . $visitor->user_id,
				];

				/** @var \XF\Mvc\Entity\AbstractCollection<ConversationMaster> $found */
				$found = $this->em()->findByIds(ConversationMaster::class, $dmIds, $with);
				foreach ($found AS $conversation)
				{
					$sub = Tokens::dm($conversation, $config);
					if ($sub)
					{
						$dms[(string) $conversation->conversation_id] = [
							'channel' => $sub['channel'],
							'token' => $sub['token'],
							'exp' => $sub['exp'],
							'typing' => $sub['typing'] ?? null,
						];
					}
				}
			}
		}

		$shouts = [];
		if ($config->shoutbox)
		{
			$shoutIds = $this->filter('shout_ids', 'array-uint');
			if (in_array(ShoutRepository::ROOM_ID, $shoutIds, true))
			{
				$sub = Tokens::shout($config);
				if ($sub)
				{
					$shouts[(string) ShoutRepository::ROOM_ID] = [
						'channel' => $sub['channel'],
						'token' => $sub['token'],
						'exp' => $sub['exp'],
						'typing' => $sub['typing'] ?? null,
					];
				}
			}
		}

		$reply = $this->message('');
		$reply->setJsonParam('ussRt', [
			'tok' => $conn['token'],
			'exp' => $conn['exp'],
			'now' => \XF::$time,
			// a JSON object even when empty, so the client can always index it
			'threads' => $threads ?: new \stdClass(),
			'forums' => $forums ?: new \stdClass(),
			'dms' => $dms ?: new \stdClass(),
			'shouts' => $shouts ?: new \stdClass(),
		]);

		return $reply;
	}

	/**
	 * A token refresh is not a page view: never touch xf_session_activity.
	 */
	#[\Override]
	protected function canUpdateSessionActivity($action, ParameterBag $params, AbstractReply &$reply, &$viewState)
	{
		return false;
	}

	#[\Override]
	public static function getActivityDetails(array $activities)
	{
		return false;
	}
}
