<?php

namespace USS\Accelerator\Pub\Controller;

use USS\Accelerator\Realtime\Config;
use USS\Accelerator\Realtime\Tokens;
use XF\Entity\Thread;
use XF\Mvc\ParameterBag;
use XF\Mvc\Reply\AbstractReply;
use XF\Pub\Controller\AbstractController;

use function array_slice, count;

/**
 * POST uss-acc/realtime-token/  (route: prefix uss-acc, sub_name realtime-token, action_prefix token)
 *
 * Members only.  CSRF is enforced by Mvc\Controller::preDispatch() -> checkCsrfIfNeeded() for every
 * non-GET request (Controller.php:137-166); the client sends _xfToken through XF.ajax.
 *
 * Input:  thread_ids[] (optional, max 20) - threads whose subscription token should be renewed.
 * Output: {status:'ok', ussRt:{tok, exp, now, threads:{<id>:{channel, token, exp}}}} (+ XF's visitor counts,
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
	private const MAX_THREADS = 20;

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
						];
					}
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
