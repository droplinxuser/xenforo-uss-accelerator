<?php

namespace USS\Accelerator\Pub\Controller;

use USS\Accelerator\Realtime\Config;
use XF\ControllerPlugin\ThreadPlugin;
use XF\Entity\ConversationMessage;
use XF\Entity\Post;
use XF\Mvc\ParameterBag;
use XF\Mvc\Reply\AbstractReply;
use XF\Pub\Controller\AbstractController;
use XF\Repository\AttachmentRepository;
use XF\Repository\ConversationRepository;
use XF\Repository\EmbedResolverRepository;
use XF\Repository\UnfurlRepository;
use XF\Repository\UserAlertRepository;

/**
 * C2 live HTML, rendered per viewer.  Route: prefix uss-acc, sub_name live, format "live/", so
 *   POST uss-acc/live/post        (post_id, or post_ids "1,2,3": up to 20 posts of one thread) -> actionPost
 *   POST uss-acc/live/dm-message  (message_id[, mark_read])  -> actionDmMessage
 *   POST uss-acc/live/alert                                  -> actionAlert (toast; marks nothing viewed)
 *
 * Members only.  POST only, and CSRF-checked by Mvc\Controller::checkCsrfIfNeeded() (every non-GET and
 * every js* response type, Controller.php:149-166): the client sends _xfToken through XF.ajax.  A POST is
 * never stored by nginx's fastcgi_cache, and the reply is marked `Cache-control: private, no-store`.
 *
 * Replies (XF JSON renderer):
 *  - visible to this viewer: a normal XF view reply, i.e. {status:'ok', html:{content, css, js, ...}, ...}
 *    with the core single-item templates (post_edit_new_post / conversation_message_edit_new_message,
 *    the same output as an inline edit), so the client inserts it with XF.setupHtmlInsert().
 *    Extra JSON params: post_id + message_state, or message_id + conversation_id.
 *  - not found, or not viewable by this viewer: {status:'ok', gone:true} (never says which, so the
 *    existence of hidden content is not revealed).
 *  - over the per-minute cap: XF error reply with HTTP 429 and `retry_after` seconds.  Clients call with
 *    skipError and back off.
 *
 * Rate limit: ussAccLiveFetchPerMinute fetches per member per minute (both actions together), counted
 * in the XF cache (Valkey) in a fixed one-minute window: one GET and one SET per call, no DB write.
 * Without an XF cache there is no cap (fails open; clients still jitter and coalesce).  The counter is
 * not atomic, so concurrent calls can exceed the cap by a few; it is a cost guard, not a security check.
 */
class LiveController extends AbstractController
{
	private const string RATE_KEY = 'uss_acc_live_';

	/** posts per batched uss-acc/live/post request (realtime.js LIVE_POSTS_MAX) */
	private const int POSTS_MAX = 20;

	public function actionPost(ParameterBag $params)
	{
		$this->assertPostOnly();

		$denied = $this->ussAccPrecheck(Config::get()->liveThreads);
		if ($denied)
		{
			return $denied;
		}

		// a batch (several edits/reactions in one burst) is one request and one rate-limit count
		$batch = $this->filter('post_ids', 'str');
		if ($batch !== '')
		{
			return $this->ussAccPostBatch($batch);
		}

		$postId = $this->filter('post_id', 'uint');
		if (!$postId)
		{
			return $this->ussAccGone();
		}

		$visitor = \XF::visitor();

		/** @var Post|null $post */
		$post = $this->em()->find(Post::class, $postId, [
			'full',
			'Thread',
			'Thread.Forum',
			'Thread.Forum.Node',
			'Thread.Forum.Node.Permissions|' . $visitor->permission_combination_id,
		]);

		// Post::canView() checks Thread::canView() (forum view + thread state) and the post state
		// (moderated: viewModerated or own post; deleted: viewDeleted), Post.php:72-104.
		if (!$post || !$post->Thread || !$post->canView())
		{
			return $this->ussAccGone();
		}

		$thread = $post->Thread;

		$this->plugin(ThreadPlugin::class)->fetchExtraContentForPostsFullView([$post->post_id => $post], $thread);

		$typeHandler = $thread->TypeHandler;

		// Same parameters as PostController::actionEdit()'s inline-edit reply (PostController.php:182-191).
		$viewParams = [
			'post' => $post,
			'thread' => $thread,
			'isPinnedFirstPost' => $post->isFirstPost() && $typeHandler->isFirstPostPinned($thread),
			'templateOverrides' => $typeHandler->getThreadViewTemplateOverrides($thread),
		];

		$reply = $this->view('USS\Accelerator:Live\Post', 'post_edit_new_post', $viewParams);
		$reply->setJsonParams([
			'post_id' => (int) $post->post_id,
			'message_state' => (string) $post->message_state,
		]);

		return $this->ussAccPrivate($reply);
	}

	/**
	 * Several posts of one thread, each checked with Post::canView() for this viewer, rendered with the
	 * same macros as post_edit_new_post (template uss_acc_live_posts).  JSON params: post_ids (rendered)
	 * and gone (requested ids this viewer cannot see, or that are missing or in another thread; never
	 * says which).
	 */
	protected function ussAccPostBatch(string $raw): AbstractReply
	{
		$ids = [];
		foreach (explode(',', $raw) as $part)
		{
			$id = (int) trim($part);
			if ($id > 0)
			{
				$ids[$id] = $id;
				if (count($ids) >= self::POSTS_MAX)
				{
					break;
				}
			}
		}
		if (!$ids)
		{
			return $this->ussAccGone();
		}

		$visitor = \XF::visitor();

		/** @var \XF\Mvc\Entity\AbstractCollection<Post> $found */
		$found = $this->finder(Post::class)
			->whereIds(array_values($ids))
			->with([
				'full',
				'Thread',
				'Thread.Forum',
				'Thread.Forum.Node',
				'Thread.Forum.Node.Permissions|' . $visitor->permission_combination_id,
			])
			->order('position')
			->fetch();

		$thread = null;
		$posts = [];
		foreach ($found as $post)
		{
			// one thread per batch (the client sends the posts of the page it shows)
			if (!$post->Thread || ($thread && $post->thread_id !== $thread->thread_id) || !$post->canView())
			{
				continue;
			}
			$thread = $thread ?: $post->Thread;
			$posts[$post->post_id] = $post;
		}

		$gone = array_values(array_diff_key($ids, $posts));
		if (!$posts)
		{
			$reply = $this->message('');
			$reply->setJsonParam('gone', $gone);

			return $this->ussAccPrivate($reply);
		}

		$this->plugin(ThreadPlugin::class)->fetchExtraContentForPostsFullView($posts, $thread);

		$typeHandler = $thread->TypeHandler;
		$viewParams = [
			'posts' => $posts,
			'thread' => $thread,
			'firstPostPinned' => $typeHandler->isFirstPostPinned($thread),
			'templateOverrides' => $typeHandler->getThreadViewTemplateOverrides($thread),
		];

		$reply = $this->view('USS\Accelerator:Live\Posts', 'uss_acc_live_posts', $viewParams);
		$reply->setJsonParams([
			'post_ids' => array_map('intval', array_keys($posts)),
			'gone' => $gone,
		]);

		return $this->ussAccPrivate($reply);
	}

	public function actionDmMessage(ParameterBag $params)
	{
		$this->assertPostOnly();

		$denied = $this->ussAccPrecheck(Config::get()->liveDm);
		if ($denied)
		{
			return $denied;
		}

		$messageId = $this->filter('message_id', 'uint');
		if (!$messageId)
		{
			return $this->ussAccGone();
		}

		$userId = (int) \XF::visitor()->user_id;

		// The same relations as ConversationController::assertViewableMessage() (ConversationController.php:
		// 1192-1219) plus 'full' for the message macro.
		/** @var ConversationMessage|null $message */
		$message = $this->em()->find(ConversationMessage::class, $messageId, [
			'full',
			'Conversation',
			'Conversation.Recipients|' . $userId,
			'Conversation.Users|' . $userId,
		]);

		// ConversationMessage::canView() = member + ConversationMaster::canView() = the visitor has a
		// ConversationUser row, which exists exactly while they are an active recipient.
		$conversation = $message ? $message->Conversation : null;
		if (!$message || !$conversation || !$message->canView())
		{
			return $this->ussAccGone();
		}

		$recipient = $conversation->Recipients[$userId] ?? null;
		if ($recipient && $recipient->recipient_state !== 'active')
		{
			return $this->ussAccGone();
		}

		$messages = [$message->message_id => $message];

		$this->repository(AttachmentRepository::class)->addAttachmentsToContent($messages, 'conversation_message');
		$this->repository(UnfurlRepository::class)->addUnfurlsToContent($messages, false);
		$this->repository(EmbedResolverRepository::class)->addEmbedsToContent($messages);

		// mark_read=1: the client shows this new message in a visible conversation view (what
		// ConversationController::actionView() does on load, ConversationController.php:226-237).  Moves
		// the visitor's read state forward only; it publishes counts and dm_read ("Seen") after commit.
		if ($this->filter('mark_read', 'bool'))
		{
			$userConv = $conversation->Users[$userId] ?? null;
			if ($userConv)
			{
				$this->repository(UserAlertRepository::class)->markUserAlertsReadForContent('conversation_message', [$message->message_id]);
				$this->repository(ConversationRepository::class)->markUserConversationRead($userConv, $message->message_date);
			}
		}

		$viewParams = [
			'conversation' => $conversation,
			'message' => $message,
		];

		$reply = $this->view('USS\Accelerator:Live\DmMessage', 'conversation_message_edit_new_message', $viewParams);
		$reply->setJsonParams([
			'message_id' => (int) $message->message_id,
			'conversation_id' => (int) $message->conversation_id,
			'message_date' => (int) $message->message_date,
		]);

		return $this->ussAccPrivate($reply);
	}

	/**
	 * The member's newest unviewed alerts for the live toast, rendered with the core alerts-popup
	 * template.  Unlike account/alerts-popup (AccountController::actionAlertsPopup(), which calls
	 * autoMarkUserAlertsRead() and markUserAlertsViewed()), nothing is marked viewed or read: a toast is
	 * not the member opening the alerts menu, so the alerts badge keeps its count.
	 */
	public function actionAlert(ParameterBag $params)
	{
		$this->assertPostOnly();

		$denied = $this->ussAccPrecheck(Config::get()->enabled && $this->options()->ussAccLiveToast);
		if ($denied)
		{
			return $denied;
		}

		$visitor = \XF::visitor();
		$alertRepo = $this->repository(UserAlertRepository::class);

		$cutOff = \XF::$time - $this->options()->alertsPopupExpiryDays * 86400;
		$alerts = $alertRepo->findAlertsForUser($visitor->user_id, $cutOff)
			->where('view_date', 0)
			->fetch(5);
		$alertRepo->addContentToAlerts($alerts);
		$alerts = $alerts->filterViewable();

		$reply = $this->view('USS\Accelerator:Live\Alert', 'account_alerts_popup', [
			'alerts' => $alerts,
		]);

		return $this->ussAccPrivate($reply);
	}

	/**
	 * Member, feature on, under the per-minute cap.  Returns the reply to send instead, or null.
	 */
	protected function ussAccPrecheck(bool $featureOn): ?AbstractReply
	{
		$visitor = \XF::visitor();
		if (!$visitor->user_id)
		{
			return $this->noPermission();
		}

		if (!$featureOn)
		{
			return $this->notFound();
		}

		$retry = $this->ussAccRateLimited((int) $visitor->user_id, Config::get()->fetchPerMinute);
		if ($retry)
		{
			$reply = $this->error(\XF::phrase('uss_acc_live_rate_limited'), 429);
			$reply->setJsonParam('retry_after', $retry);
			$this->app->response()->header('Retry-After', (string) $retry);

			return $this->ussAccPrivate($reply);
		}

		return null;
	}

	/**
	 * Fixed one-minute window counter in the XF cache.  Returns 0 when the call may proceed, else the
	 * seconds until the window ends.
	 */
	protected function ussAccRateLimited(int $userId, int $perMinute): int
	{
		if ($perMinute <= 0)
		{
			return 0;
		}

		try
		{
			$cache = $this->app->cache();
			if (!$cache)
			{
				return 0;
			}

			$now = \XF::$time;
			$window = intdiv($now, 60);
			$key = self::RATE_KEY . $userId . '_' . $window;

			$count = (int) $cache->fetch($key);
			if ($count >= $perMinute)
			{
				return max(1, ($window + 1) * 60 - $now);
			}

			// a little longer than the window, so a slow clock edge never resets it early
			$cache->save($key, $count + 1, 90);
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
		}

		return 0;
	}

	protected function ussAccGone(): AbstractReply
	{
		$reply = $this->message('');
		$reply->setJsonParam('gone', true);

		return $this->ussAccPrivate($reply);
	}

	protected function ussAccPrivate(AbstractReply $reply): AbstractReply
	{
		$this->app->response()->header('Cache-control', 'private, no-store, max-age=0');

		return $reply;
	}

	/**
	 * A live fetch is not a page view: never touch xf_session_activity.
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
