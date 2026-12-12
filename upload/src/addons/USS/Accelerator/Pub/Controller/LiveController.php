<?php

namespace USS\Accelerator\Pub\Controller;

use USS\Accelerator\Defer;
use USS\Accelerator\Realtime\Config;
use USS\Accelerator\Realtime\RateLimit;
use USS\Accelerator\RenderCache;
use XF\ControllerPlugin\ThreadPlugin;
use XF\Entity\ConversationMaster;
use XF\Entity\ConversationMessage;
use XF\Entity\Post;
use XF\Entity\Thread;
use XF\Mvc\ParameterBag;
use XF\Mvc\Reply\AbstractReply;
use XF\Pub\Controller\AbstractController;
use XF\Repository\AttachmentRepository;
use XF\Repository\ConversationRepository;
use XF\Repository\EmbedResolverRepository;
use XF\Repository\ThreadRepository;
use XF\Repository\UnfurlRepository;
use XF\Repository\UserAlertRepository;

use function count;

/**
 * C2 live HTML, rendered per viewer.  Route: prefix uss-acc, sub_name live, format "live/", so
 *   POST uss-acc/live/post        (post_id or post_ids "1,2,3" [+ thread_id, mark_read, page_last]: up to 20 posts
 *                                 of one thread, or thread_id + after_date [+ after_id]: catch-up
 *                                 ids) -> actionPost
 *   POST uss-acc/live/dm-message  (message_id[, mark_read], or conversation_id + after_date
 *                                 [+ after_id]: catch-up ids) -> actionDmMessage
 *   POST uss-acc/live/alert                                  -> actionAlert (toast; marks nothing viewed)
 *
 * Members only.  POST only, and CSRF-checked by Mvc\Controller::checkCsrfIfNeeded() (every non-GET and
 * every js* response type, Controller.php:149-166): the client sends _xfToken through XF.ajax.  A POST is
 * never stored by nginx's fastcgi_cache, and the reply is marked `Cache-control: private, no-store`.
 *
 * Replies (XF JSON renderer):
 *  - visible to this viewer: a normal XF view reply, i.e. {status:'ok', html:{content, css, js, ...}, ...}
 *    with the core single-item templates (post_edit_new_post / conversation_message_edit_new_message,
 *    the same output as an inline edit), so the client inserts it with XF.setupHtmlInsert().  A
 *    soft-deleted post (viewDeleted viewers) is the post_deleted placeholder, as thread_view renders it.
 *    Extra JSON params: post_id + message_state, or message_id + conversation_id.
 *  - not found, or not viewable by this viewer: {status:'ok', gone:true} (never says which, so the
 *    existence of hidden content is not revealed).
 *  - over the per-minute cap: XF error reply with HTTP 429 and `retry_after` seconds.  Clients call with
 *    skipError and back off.
 *
 * Rate limit: ussAccLiveFetchPerMinute calls per member per minute (post, dm-message and alert
 * together, all tabs), counted in the XF cache (Valkey) in a fixed one-minute window: one GET and one
 * SET per call, no DB write.  Messenger requests and core new-posts are not counted.
 * Without an XF cache there is no cap (fails open; clients still jitter and coalesce).  The counter is a
 * non-atomic read then write: parallel requests can each read the same count and pass, so the overshoot
 * can reach the server's request concurrency (PHP-FPM workers), and the fixed window allows up to twice
 * the cap across a minute boundary.  It bounds normal client polling, not an abusive client: each call
 * costs no more than a thread page view, and the real guard is an nginx limit_req zone on
 * location /uss-acc/live/.
 */
class LiveController extends AbstractController
{
	private const string RATE_KEY = 'uss_acc_live_';

	/** posts per batched uss-acc/live/post request (realtime.js LIVE_POSTS_MAX) */
	private const int POSTS_MAX = 20;

	/** message ids per dm-message catch-up reply */
	private const int DM_AFTER_MAX = 20;

	/** post ids per post catch-up reply (ids only, no HTML) */
	private const int POSTS_AFTER_MAX = 50;

	/** seconds: a live read mark this soon after the last one skips core's forum-read check */
	private const int READ_FORUM_GAP = 60;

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
			$threadId = $this->filter('thread_id', 'uint');

			return $threadId ? $this->ussAccPostsAfter($threadId) : $this->ussAccGone();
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

		// thread_id (the thread the page shows) pins the post like the batch does: a post moved to
		// another thread is gone for this page
		$pinned = $this->filter('thread_id', 'uint');
		if ($pinned && (int) $post->thread_id !== $pinned)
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

		if ($post->message_state === 'deleted')
		{
			// post_edit_new_post always renders post_macros::post; thread_view shows a soft-deleted post to
			// viewDeleted viewers as the post_deleted placeholder, and so does uss_acc_live_posts
			$reply = $this->view('USS\Accelerator:Live\Post', 'uss_acc_live_posts', [
				'posts' => [$post->post_id => $post],
				'thread' => $thread,
				'firstPostPinned' => $viewParams['isPinnedFirstPost'],
				'templateOverrides' => $viewParams['templateOverrides'],
			]);
		}
		else
		{
			$reply = $this->view('USS\Accelerator:Live\Post', 'post_edit_new_post', $viewParams);
		}
		// the body from the render cache: a live post is fetched by every viewer of the thread
		RenderCache::recordReply($reply);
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
	 *
	 * thread_id (the thread the page shows) pins the batch to that thread, so a post moved elsewhere is
	 * reported gone and never displaces the page's own posts.  Without it (older clients) the thread of
	 * the first visible post by position wins.
	 *
	 * mark_read=1 (the client shows these posts as new in a visible thread view, what core's
	 * threads/new-posts did): the thread is marked read up to the newest rendered post's date, never
	 * backwards, and alerts about the rendered posts are marked read (ThreadController::
	 * getNewPostsReplyInternal()).  JSON param mark_read:true when the read date moved.
	 *
	 * page_last (1.2.2, live inserts): posts on a later page than that post are left out; JSON param
	 * beyond lists their ids (ussAccBeyondPage()).
	 */
	protected function ussAccPostBatch(string $raw): AbstractReply
	{
		$ids = [];
		foreach (explode(',', $raw) AS $part)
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
		$userId = (int) $visitor->user_id;
		$markRead = $this->filter('mark_read', 'bool');

		$with = [
			'full',
			'Thread',
			'Thread.Forum',
			'Thread.Forum.Node',
			'Thread.Forum.Node.Permissions|' . $visitor->permission_combination_id,
		];
		if ($markRead)
		{
			// Thread::getUserReadDate() reads both; joined here instead of two lazy queries
			$with[] = 'Thread.Read|' . $userId;
			$with[] = 'Thread.Forum.Read|' . $userId;
		}

		$finder = $this->finder(Post::class)
			->whereIds(array_values($ids))
			->with($with)
			->order('position');

		$threadId = $this->filter('thread_id', 'uint');
		if ($threadId)
		{
			$finder->where('thread_id', $threadId);
		}

		/** @var \XF\Mvc\Entity\AbstractCollection<Post> $found */
		$found = $finder->fetch();

		$thread = null;
		$posts = [];
		foreach ($found AS $post)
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
		$beyond = $thread ? $this->ussAccBeyondPage($posts, $thread, $this->filter('page_last', 'uint')) : [];
		if (!$posts)
		{
			$reply = $this->message('');
			$reply->setJsonParam('gone', $gone);
			if ($beyond)
			{
				$reply->setJsonParam('beyond', $beyond);
			}

			return $this->ussAccPrivate($reply);
		}

		$this->plugin(ThreadPlugin::class)->fetchExtraContentForPostsFullView($posts, $thread);

		$marked = false;
		if ($markRead)
		{
			$newest = 0;
			foreach ($posts AS $post)
			{
				$newest = max($newest, (int) $post->post_date);
			}

			// alerts change the badge this reply carries, so they stay in the request; a member with no
			// unread alert has none to mark (the common case: no UPDATE per viewer per new post)
			if (\XF::visitor()->alerts_unread)
			{
				$this->repository(UserAlertRepository::class)->markUserAlertsReadForContent('post', array_keys($posts));
			}

			// markThreadReadByVisitor() skips a date at or below the current read date, so it is only
			// called when the date moves; the write (thread read row, possibly the forum's) shows nowhere
			// in this reply, so it runs after the response is sent (every viewer of a busy thread
			// fetches each new post)
			$readDate = (int) $thread->getVisitorReadDate();
			if ($newest > $readDate)
			{
				$marked = true;
				$threadRepo = $this->repository(ThreadRepository::class);
				// core's full mark also counts the forum's unread threads (to mark the forum read) whenever the
				// new post is the thread's last: a COUNT per viewer per post on a busy thread.  A viewer who was
				// marked read within READ_FORUM_GAP only moves the thread's own row; the forum check runs again
				// on the next mark after a quieter gap, or the next page view.
				$quick = $readDate > 0 && $newest - $readDate < self::READ_FORUM_GAP;
				$userId = (int) \XF::visitor()->user_id;
				$threadId = (int) $thread->thread_id;
				$db = $this->app()->db();
				Defer::push(static function () use ($threadRepo, $thread, $newest, $quick, $userId, $threadId, $db)
				{
					if ($quick && $db->update(
						'xf_thread_read',
						['thread_read_date' => $newest],
						'user_id = ? AND thread_id = ? AND thread_read_date < ?',
						[$userId, $threadId, $newest]
					))
					{
						return;
					}
					$threadRepo->markThreadReadByVisitor($thread, $newest);
				});
			}
		}

		$typeHandler = $thread->TypeHandler;
		$viewParams = [
			'posts' => $posts,
			'thread' => $thread,
			'firstPostPinned' => $typeHandler->isFirstPostPinned($thread),
			'templateOverrides' => $typeHandler->getThreadViewTemplateOverrides($thread),
		];

		$reply = $this->view('USS\Accelerator:Live\Posts', 'uss_acc_live_posts', $viewParams);
		RenderCache::recordReply($reply);
		$reply->setJsonParams([
			'post_ids' => array_map('intval', array_keys($posts)),
			'gone' => $gone,
		]);
		if ($beyond)
		{
			$reply->setJsonParam('beyond', $beyond);
		}
		if ($marked)
		{
			$reply->setJsonParam('mark_read', true);
		}

		return $this->ussAccPrivate($reply);
	}

	/**
	 * page_last (a live insert: the newest post the page shows): the posts that belong to a later page
	 * than that one by XF's own paging (position / messagesPerPage, as thread_view pages them) are taken
	 * out of $posts, so they are neither rendered nor marked read, and their ids are returned.  The client
	 * then stops growing the page past its size and shows XF's notice linking them.  One primary-key read
	 * at most (none when the anchor is in the batch); nothing without page_last (re-renders, older clients).
	 *
	 * @param array<int, Post> $posts
	 *
	 * @return list<int>
	 */
	protected function ussAccBeyondPage(array &$posts, Thread $thread, int $pageLast): array
	{
		if (!$pageLast || !$posts)
		{
			return [];
		}

		// a post outside the batch counts only if the visitor may see it: otherwise whether "beyond"
		// comes back would tell a probing client that a hidden post exists, and roughly where
		/** @var Post|null $anchor */
		$anchor = $posts[$pageLast] ?? $this->em()->find(Post::class, $pageLast);
		if (!$anchor || (int) $anchor->thread_id !== (int) $thread->thread_id
			|| (!isset($posts[$pageLast]) && !$anchor->canView()))
		{
			return [];
		}

		$perPage = max(1, (int) $this->options()->messagesPerPage);
		$lastPage = intdiv((int) $anchor->position, $perPage);

		$beyond = [];
		foreach ($posts AS $id => $post)
		{
			if (intdiv((int) $post->position, $perPage) > $lastPage)
			{
				$beyond[] = (int) $id;
				unset($posts[$id]);
			}
		}

		return $beyond;
	}

	/**
	 * Catch-up for a live thread page whose subscription missed publications (first subscribe after the
	 * render, reconnect, resubscribe, a back/forward frame): [post_id, post_date] of up to 50 posts of
	 * the thread after (after_date, after_id), in (post_date, post_id) order, as JSON param `posts`, plus
	 * `next` [date, id] when the page is full.  The client asks from some time before the newest date it
	 * shows (post_date is the request start, not the commit order), skips the ids it has, and renders the
	 * rest through post_ids.  No HTML.  Only states this viewer may see (Thread::canViewModeratedPosts()
	 * or own, canViewDeletedPosts()); the batch re-checks Post::canView() anyway.  {gone:true} when the
	 * thread is not viewable.  One Thread load (with forum permissions) and one indexed range read on
	 * (thread_id, post_date).  Counted by the rate limit in ussAccPrecheck() (one cache fetch and save).
	 */
	protected function ussAccPostsAfter(int $threadId): AbstractReply
	{
		$visitor = \XF::visitor();

		/** @var Thread|null $thread */
		$thread = $this->em()->find(Thread::class, $threadId, [
			'Forum',
			'Forum.Node',
			'Forum.Node.Permissions|' . $visitor->permission_combination_id,
		]);
		if (!$thread || !$thread->canView())
		{
			return $this->ussAccGone();
		}

		$afterDate = $this->filter('after_date', 'uint');
		$afterId = $this->filter('after_id', 'uint');

		$db = \XF::db();
		$rows = $db->fetchAll($db->limit(
			'SELECT post_id, post_date, message_state, user_id
				FROM xf_post
				WHERE thread_id = ?
					AND (post_date > ? OR (post_date = ? AND post_id > ?))
				ORDER BY post_date, post_id',
			self::POSTS_AFTER_MAX
		), [$threadId, $afterDate, $afterDate, $afterId]);

		$userId = (int) $visitor->user_id;
		$moderated = null;
		$deleted = null;
		$posts = [];
		foreach ($rows AS $row)
		{
			$state = $row['message_state'];
			if ($state === 'moderated')
			{
				$moderated ??= (bool) $thread->canViewModeratedPosts();
				if (!$moderated && (int) $row['user_id'] !== $userId)
				{
					continue;
				}
			}
			else if ($state === 'deleted')
			{
				$deleted ??= (bool) $thread->canViewDeletedPosts();
				if (!$deleted)
				{
					continue;
				}
			}
			else if ($state !== 'visible')
			{
				continue;
			}
			$posts[] = [(int) $row['post_id'], (int) $row['post_date']];
		}

		$reply = $this->message('');
		$reply->setJsonParam('posts', $posts);
		if (count($rows) >= self::POSTS_AFTER_MAX)
		{
			$last = end($rows);
			$reply->setJsonParam('next', [(int) $last['post_date'], (int) $last['post_id']]);
		}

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
			$conversationId = $this->filter('conversation_id', 'uint');

			return $conversationId ? $this->ussAccDmAfter($conversationId) : $this->ussAccGone();
		}

		$userId = (int) \XF::visitor()->user_id;

		// The relations ConversationMessage::canView() reads, plus 'full' for the message macro.
		/** @var ConversationMessage|null $message */
		$message = $this->em()->find(ConversationMessage::class, $messageId, [
			'full',
			'Conversation',
			'Conversation.Users|' . $userId,
			'Conversation.Users|' . $userId . '.Recipient', // mark_read reads it (one join, no lazy query)
		]);

		// ConversationMessage::canView() = member + ConversationMaster::canView() = the visitor has a
		// ConversationUser row, which exists exactly while they are an active recipient (core creates it
		// on 'enter' and deletes it on 'leave', ConversationRecipient.php:22-58), as in core's
		// assertViewableMessage().
		$conversation = $message ? $message->Conversation : null;
		if (!$message || !$conversation || !$message->canView())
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
		$marked = false;
		if ($this->filter('mark_read', 'bool'))
		{
			$userConv = $conversation->Users[$userId] ?? null;
			if ($userConv)
			{
				$newRead = (int) $message->message_date;

				// the conditions under which markUserConversationRead() writes (it returns nothing)
				$marked = $userConv->Master && (
					($userConv->Recipient && $newRead > $userConv->Recipient->last_read_date)
					|| ($userConv->is_unread && $newRead >= $userConv->Master->last_message_date)
				);

				if (\XF::visitor()->alerts_unread)
				{
					$this->repository(UserAlertRepository::class)->markUserAlertsReadForContent('conversation_message', [$message->message_id]);
				}
				if ($marked)
				{
					$this->repository(ConversationRepository::class)->markUserConversationRead($userConv, $newRead);
				}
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
		if ($marked)
		{
			$reply->setJsonParam('mark_read', true);
		}

		return $this->ussAccPrivate($reply);
	}

	/**
	 * Catch-up after a lost connection: the ids of up to 20 messages of one conversation after
	 * (after_date, after_id), oldest first, so the client renders them through the message_id path,
	 * plus `next` [date, id] when the page is full (the client asks from before its newest date and
	 * skips the ids it has, so it pages by this cursor, not by what it renders).  No HTML.  {gone:true} when the visitor is not an active recipient (no ConversationUser row, the
	 * same check as ConversationMaster::canView()).  Counted by the rate limit in ussAccPrecheck().
	 */
	protected function ussAccDmAfter(int $conversationId): AbstractReply
	{
		$userId = (int) \XF::visitor()->user_id;

		/** @var ConversationMaster|null $conversation */
		$conversation = $this->em()->find(ConversationMaster::class, $conversationId, ['Users|' . $userId]);
		if (!$conversation || !$conversation->canView())
		{
			return $this->ussAccGone();
		}

		$afterDate = $this->filter('after_date', 'uint');
		$afterId = $this->filter('after_id', 'uint');

		$db = \XF::db();
		$rows = $db->fetchAll($db->limit(
			'SELECT message_id, message_date
				FROM xf_conversation_message
				WHERE conversation_id = ?
					AND (message_date > ? OR (message_date = ? AND message_id > ?))
				ORDER BY message_date, message_id',
			self::DM_AFTER_MAX
		), [$conversationId, $afterDate, $afterDate, $afterId]);

		$reply = $this->message('');
		$reply->setJsonParam('message_ids', array_map('intval', array_column($rows, 'message_id')));
		if (count($rows) >= self::DM_AFTER_MAX)
		{
			$last = end($rows);
			$reply->setJsonParam('next', [(int) $last['message_date'], (int) $last['message_id']]);
		}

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
	 * Fixed one-minute window counter in the XF cache (Realtime\RateLimit, shared with the shoutbox; same
	 * cache keys as before 1.2.0).  Returns 0 when the call may proceed, else the seconds until the window ends.
	 */
	protected function ussAccRateLimited(int $userId, int $perMinute): int
	{
		return RateLimit::retryAfter(self::RATE_KEY, $userId, $perMinute);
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
	 * A live fetch is not a page view: never touch xf_session_activity.  A deliberate full override of a
	 * boolean policy hook (an exception to "always call parent::"): no parent result could change the
	 * answer, and core already skips XHR requests.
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
