<?php

namespace USS\Accelerator\Pub\Controller;

use USS\Accelerator\Realtime\RateLimit;
use USS\Accelerator\RenderCache;
use XF\Entity\ConversationMaster;
use XF\Entity\ConversationMessage;
use XF\Entity\ConversationUser;
use XF\Entity\User;
use XF\Finder\ConversationMessageFinder;
use XF\Finder\ConversationUserFinder;
use XF\Mvc\Entity\AbstractCollection;
use XF\Mvc\Entity\ArrayCollection;
use XF\Mvc\ParameterBag;
use XF\Mvc\Reply\AbstractReply;
use XF\Pub\Controller\AbstractController;
use XF\Repository\AttachmentRepository;
use XF\Repository\ConversationRepository;
use XF\Repository\EmbedResolverRepository;
use XF\Repository\UnfurlRepository;
use XF\Repository\UserAlertRepository;

use function array_filter, array_keys, array_map, array_slice, array_unique, array_values, count, implode, in_array, is_array, is_string, json_encode, max, mb_strlen, mb_substr, strlen, strtolower, substr, trim;

/**
 * DESIGN.md C2 "Messenger": a two-pane, Telegram-like view over XenForo's own direct messages
 * (conversations).  No new tables, no data import; every access check is the core one.
 *
 * Routes (prefix "messenger", format ":int<conversation_id>/", _data/routes.xml):
 *   GET  messenger/                        full page: the list (and no open chat)
 *   GET  messenger/<id>/                   full page with that conversation open (deep link)
 *   GET  messenger/list                    JSON: more rows (keyset: before_date + before_id), search (q),
 *                                          or given rows (ids[], live row refresh)
 *   GET  messenger/<id>/chat               JSON: the chat pane (header, latest messages, composer)
 *   GET  messenger/<id>/messages           JSON: bubbles before (before_date + before_id), after
 *                                          (after_date + after_id) or by id (ids[], live edit/react)
 *
 * Access:
 *   - members only (assertRegistrationRequired, like XF\Pub\Controller\ConversationController);
 *   - a member who can neither start nor receive direct messages (permissions conversation.start,
 *     conversation.receive) gets the core no-permission reply;
 *   - a conversation is reachable only through the visitor's own ConversationUser row, fetched with the
 *     core ConversationUserFinder::forUser($visitor) exactly like ConversationController::
 *     assertViewableUserConversation() (that row exists only while the visitor is an active recipient);
 *   - replying goes to the core direct-messages/add-reply (ConversationMaster::canReply(), flood check,
 *     attachments, drafts all apply); the composer is only rendered when canReply().
 *
 * The JSON actions are GET so the post/message render cache applies (RenderCache only works on GET);
 * XF.ajax sends _xfToken with every request and XF checks it for every js* response type
 * (Mvc/Controller.php:149-166), so cross-site reads are refused.  Reads that mark the conversation read
 * do what the core conversation view does on a GET (markUserConversationRead).  Every reply is
 * `Cache-control: private, no-store` (a live page: Back must not rebuild it from the HTTP cache).
 *
 * Performance: one request opens a chat (latest PER_CHAT messages, bodies through the render cache with
 * one batched fetch); live updates fetch only what changed (after / ids), driven by realtime events with
 * client-side jitter.  Nothing here runs on any other page.
 *
 * Rate limit: ussAccMessengerPerMinute JSON requests (list, chat, messages) per member per minute, all
 * tabs together (Realtime\RateLimit, XF cache; the full page is not counted).  Over the cap: HTTP 429
 * with retry_after; messenger.js waits that long before its next background request.
 */
class MessengerController extends AbstractController
{
	/** Rows per list page. */
	public const int PER_LIST = 30;

	/** Messages in a freshly opened chat and per history page. */
	public const int PER_CHAT = 30;

	/** Messages per "after" fetch; when more are new the client fetches again. */
	public const int PER_AFTER = 50;

	/** Row / message ids per live refresh request. */
	public const int MAX_IDS = 20;

	/** RateLimit key prefix (own counter, not shared with the live routes). */
	private const string RATE_KEY = 'uss_acc_msgr_';

	/** Avatars per group row. */
	private const int ROW_AVATARS = 2;

	public static function isEnabledByOptions(): bool
	{
		$options = \XF::options();
		if (empty($options->ussAccEnabled))
		{
			return false;
		}

		$mode = (string) ($options->ussAccMessenger ?? 'realtime');

		return $mode === 'always' || ($mode === 'realtime' && !empty($options->ussAccRealtime));
	}

	#[\Override]
	protected function preDispatchController($action, ParameterBag $params)
	{
		// a live page: core's "private, no-cache" lets a browser rebuild it from its HTTP cache on Back,
		// with old bubbles (edits, reactions) and an old XF.config.time.now (relative times in the
		// future).  Set before any check, so error replies carry it too (App::preRender only adds a
		// default), as ShoutController does
		$this->app->response()->header('Cache-control', 'private, no-store, max-age=0');

		$this->assertRegistrationRequired();

		if (!self::isEnabledByOptions())
		{
			throw $this->exception($this->notFound());
		}

		$visitor = \XF::visitor();
		if (!$visitor->canStartConversation() && !$visitor->canReceiveConversation())
		{
			throw $this->exception($this->noPermission());
		}

		// the JSON actions only: the full page is an ordinary page view
		if (strtolower((string) $action) !== 'index' && (string) $action !== '')
		{
			$perMinute = (int) ($this->options()->ussAccMessengerPerMinute ?? 180);
			$retry = RateLimit::retryAfter(self::RATE_KEY, (int) $visitor->user_id, $perMinute);
			if ($retry)
			{
				$reply = $this->error(\XF::phrase('uss_acc_messenger_rate_limited', ['seconds' => $retry]), 429);
				$reply->setJsonParam('retry_after', $retry);
				$this->app->response()->header('Retry-After', (string) $retry);

				throw $this->exception($reply);
			}
		}
	}

	public function actionIndex(ParameterBag $params)
	{
		$this->assertNotEmbeddedImageRequest();

		$visitor = \XF::visitor();
		$conversationId = (int) $params->conversation_id;

		$chat = null;
		if ($conversationId)
		{
			$userConv = $this->assertViewableUserConversation($conversationId, true);
			$this->assertCanonicalUrl($this->buildLink('messenger', $userConv->Master));
			$chat = $this->getChatParams($userConv, true);
		}
		else
		{
			$this->assertCanonicalUrl($this->buildLink('messenger'));
		}

		$list = $this->getListParams($visitor, 0, 0, '', null);

		$viewParams = [
			'mode' => 'page',
			'list' => $list,
			'chat' => $chat,
			'activeId' => $conversationId,
			'enterSend' => !empty($this->options()->ussAccMessengerEnterSend),
			'canStart' => $visitor->canStartConversation(),
		];

		return $this->view('USS\Accelerator:Messenger\Index', 'uss_acc_messenger', $viewParams);
	}

	/**
	 * More rows (keyset), a server-side search, or a refresh of given rows (live events).
	 */
	public function actionList()
	{
		$this->assertNotEmbeddedImageRequest();

		$visitor = \XF::visitor();
		$input = $this->filter([
			'before_date' => 'uint',
			'before_id' => 'uint',
			'q' => 'str',
			'ids' => 'array-uint',
		]);

		$ids = null;
		if ($input['ids'])
		{
			$ids = array_slice(array_values(array_unique(array_filter($input['ids']))), 0, self::MAX_IDS);
		}

		$list = $this->getListParams($visitor, $input['before_date'], $input['before_id'], $input['q'], $ids);

		$view = $this->view('USS\Accelerator:Messenger\List', 'uss_acc_messenger_row', [
			'list' => $list,
			'activeId' => 0,
		]);
		$view->setJsonParam('ussMsgr', [
			'hasMore' => $list['hasMore'],
			'cursor' => $list['cursor'],
			// ConversationUser has a composite key: list the conversation ids themselves
			'ids' => array_values(array_map(static fn (ConversationUser $userConv): int => (int) $userConv->conversation_id, $list['userConvs']->toArray())),
			'q' => $list['q'],
		]);

		return $view;
	}

	public function actionChat(ParameterBag $params)
	{
		$this->assertNotEmbeddedImageRequest();

		$userConv = $this->assertViewableUserConversation((int) $params->conversation_id, true);
		$chat = $this->getChatParams($userConv, true);

		$view = $this->view('USS\Accelerator:Messenger\Chat', 'uss_acc_messenger', [
			'mode' => 'chat',
			'chat' => $chat,
			'activeId' => (int) $userConv->conversation_id,
			'enterSend' => !empty($this->options()->ussAccMessengerEnterSend),
			'canStart' => \XF::visitor()->canStartConversation(),
		]);
		$view->setJsonParam('ussMsgr', [
			'conversationId' => (int) $userConv->conversation_id,
			'url' => $this->buildLink('messenger', $userConv->Master),
			'title' => $userConv->Master->title,
		]);

		return $view;
	}

	/**
	 * Bubbles: older (history), newer (live / after sending) or given ids (edit / reaction refresh).
	 */
	public function actionMessages(ParameterBag $params)
	{
		$this->assertNotEmbeddedImageRequest();

		$userConv = $this->assertViewableUserConversation((int) $params->conversation_id, false);
		$conversation = $userConv->Master;

		$input = $this->filter([
			'before_date' => 'uint',
			'before_id' => 'uint',
			'after_date' => 'uint',
			'after_id' => 'uint',
			'ids' => 'array-uint',
			'read' => 'bool',
		]);

		$finder = $this->finder(ConversationMessageFinder::class)
			->inConversation($conversation)
			->with('full');

		$hasOlder = false;
		$hasNewer = false;
		$mode = 'ids';

		if ($input['ids'])
		{
			$ids = array_slice(array_values(array_unique(array_filter($input['ids']))), 0, self::MAX_IDS);
			$messages = $ids ? $finder->where('message_id', $ids)->order('message_date')->order('message_id')->fetch() : new ArrayCollection([]);
		}
		else if ($input['after_date'] || $input['after_id'])
		{
			$mode = 'after';
			$date = $input['after_date'];
			$finder->whereOr([
				['message_date', '>', $date],
				[['message_date', '=', $date], ['message_id', '>', $input['after_id']]],
			]);
			$finder->order('message_date', 'ASC')->order('message_id', 'ASC');

			$messages = $finder->fetch(self::PER_AFTER + 1);
			if ($messages->count() > self::PER_AFTER)
			{
				$hasNewer = true;
				$messages = $messages->slice(0, self::PER_AFTER);
			}
		}
		else
		{
			$mode = 'before';
			if ($input['before_date'] || $input['before_id'])
			{
				$date = $input['before_date'];
				$finder->whereOr([
					['message_date', '<', $date],
					[['message_date', '=', $date], ['message_id', '<', $input['before_id']]],
				]);
			}
			$finder->order('message_date', 'DESC')->order('message_id', 'DESC');

			$messages = $finder->fetch(self::PER_CHAT + 1);
			if ($messages->count() > self::PER_CHAT)
			{
				$hasOlder = true;
				$messages = $messages->slice(0, self::PER_CHAT);
			}
			$messages = $messages->reverse(true);
		}

		$this->prepareMessages($messages);

		if ($mode === 'after' && $input['read'])
		{
			// the client asks for this only while the chat is visible and scrolled to the bottom
			if ($messages->count())
			{
				$this->markRead($userConv, $messages);
			}
			else if ($input['after_id'] && $userConv->is_unread)
			{
				// Nothing newer, but the conversation is still unread: the bubbles on screen were
				// fetched while the tab was hidden (read=0), and the visible-again catch-up names the
				// newest of them.  Mark read up to that boundary, once it is checked to be a message of
				// this conversation at the date the client sent (only when the row is unread, so a
				// normal empty catch-up costs nothing).
				/** @var ConversationMessage|null $boundary */
				$boundary = $this->em()->find(ConversationMessage::class, $input['after_id']);
				if (
					$boundary
					&& (int) $boundary->conversation_id === (int) $conversation->conversation_id
					&& (int) $boundary->message_date === (int) $input['after_date']
				)
				{
					$this->markRead($userConv, new ArrayCollection([$boundary->message_id => $boundary]));
				}
			}
		}

		$seenDate = $this->getSeenDate($conversation, null);

		$view = $this->view('USS\Accelerator:Messenger\Messages', 'uss_acc_messenger_message', [
			'conversation' => $conversation,
			'userConv' => $userConv,
			'messages' => $messages,
			'seenDate' => $seenDate,
		]);
		$view->setJsonParam('ussMsgr', [
			'conversationId' => (int) $conversation->conversation_id,
			'mode' => $mode,
			'hasOlder' => $hasOlder,
			'hasNewer' => $hasNewer,
			'ids' => array_keys($messages->toArray()),
			// recipients' read state for the "seen" ticks on bubbles that were just added
			'seenDate' => $seenDate,
		]);

		return $view;
	}

	/**
	 * @return array{userConvs: AbstractCollection<ConversationUser>, rows: list<array{userConv: ConversationUser, users: list<User>, names: string}>, hasMore: bool, cursor: array{date: int, id: int}|null, q: string}
	 */
	protected function getListParams(User $visitor, int $beforeDate, int $beforeId, string $q, ?array $ids): array
	{
		$finder = $this->finder(ConversationUserFinder::class)
			->forUser($visitor, true)
			->with('Master.LastMessage');

		$q = trim($q);
		if (mb_strlen($q) > 50)
		{
			$q = mb_substr($q, 0, 50);
		}
		if (mb_strlen($q) < 2)
		{
			$q = '';
		}

		$limit = self::PER_LIST;

		if ($ids !== null)
		{
			if (!$ids)
			{
				return $this->emptyList($q);
			}
			$finder->where('conversation_id', $ids);
			$limit = count($ids);
		}
		else
		{
			if ($q !== '')
			{
				$this->applySearch($finder, $q);
			}

			if ($beforeDate || $beforeId)
			{
				$finder->whereOr([
					['last_message_date', '<', $beforeDate],
					[['last_message_date', '=', $beforeDate], ['conversation_id', '<', $beforeId]],
				]);
			}
		}

		// xf_conversation_user key (owner_user_id, last_message_date) + the primary key columns
		$finder->order('last_message_date', 'DESC')->order('conversation_id', 'DESC');

		$userConvs = $finder->fetch($limit + 1);
		$hasMore = false;
		if ($userConvs->count() > $limit)
		{
			$hasMore = true;
			$userConvs = $userConvs->slice(0, $limit);
		}

		$cursor = null;
		$last = $userConvs->last();
		if ($last)
		{
			$cursor = ['date' => (int) $last->last_message_date, 'id' => (int) $last->conversation_id];
		}

		return [
			'userConvs' => $userConvs,
			'rows' => $this->getRows($userConvs, $visitor),
			'hasMore' => $hasMore && $ids === null,
			'cursor' => $cursor,
			'q' => $q,
		];
	}

	protected function emptyList(string $q): array
	{
		return [
			'userConvs' => new ArrayCollection([]),
			'rows' => [],
			'hasMore' => false,
			'cursor' => null,
			'q' => $q,
		];
	}

	/**
	 * Title or participant name.  Uses only xf_conversation_master columns through the core finder
	 * (no new index): the title, the starter's name, and the recipients cache (a JSON object
	 * {"<id>":{"user_id":<id>,"username":"<name>"}}, written by ConversationRepository::
	 * rebuildConversationRecipientCache() through the JSON_ARRAY formatter with
	 * json_encode(..., JSON_PARTIAL_OUTPUT_ON_ERROR), so the search term is encoded the same way and the
	 * name must start with it).  Non-ASCII names match case-sensitively there (\u escapes).
	 */
	protected function applySearch(ConversationUserFinder $finder, string $q): void
	{
		$encoded = json_encode($q, JSON_PARTIAL_OUTPUT_ON_ERROR);
		$encoded = is_string($encoded) && strlen($encoded) >= 2 ? substr($encoded, 1, -1) : '';

		$conditions = [
			['Master.title', 'LIKE', $finder->escapeLike($q, '%?%')],
			['Master.username', 'LIKE', $finder->escapeLike($q, '?%')],
		];
		if ($encoded !== '')
		{
			$conditions[] = ['Master.recipients', 'LIKE', $finder->escapeLike('"username":"' . $encoded, '%?%')];
		}

		$finder->whereOr($conditions);
	}

	/**
	 * One entry per row: the ConversationUser, the other participants shown as avatars (one query for
	 * every row) and the participant names the client-side filter matches.
	 *
	 * @param AbstractCollection<ConversationUser> $userConvs
	 *
	 * @return list<array{userConv: ConversationUser, users: list<User>, names: string}>
	 */
	protected function getRows(AbstractCollection $userConvs, User $visitor): array
	{
		$want = [];
		$rowIds = [];
		foreach ($userConvs AS $userConv)
		{
			$ids = $this->getRowUserIds($userConv, $visitor);
			$rowIds[$userConv->conversation_id] = $ids;
			foreach ($ids AS $userId)
			{
				$want[$userId] = true;
			}
		}

		$users = $want ? $this->em()->findByIds(User::class, array_keys($want))->toArray() : [];

		$rows = [];
		foreach ($userConvs AS $userConv)
		{
			$rowUsers = [];
			foreach ($rowIds[$userConv->conversation_id] ?? [] AS $userId)
			{
				if (isset($users[$userId]))
				{
					$rowUsers[] = $users[$userId];
				}
			}

			$rows[] = [
				'userConv' => $userConv,
				'users' => $rowUsers,
				'names' => $this->getRowNames($userConv),
			];
		}

		return $rows;
	}

	/**
	 * Starter and recipient names from the conversation's own columns (no query).
	 */
	protected function getRowNames(ConversationUser $userConv): string
	{
		$master = $userConv->Master;
		if (!$master)
		{
			return '';
		}

		$names = [(string) $master->username];
		if (is_array($master->recipients))
		{
			foreach ($master->recipients AS $recipient)
			{
				if (!empty($recipient['username']))
				{
					$names[] = (string) $recipient['username'];
				}
			}
		}

		return implode(' ', array_unique($names));
	}

	/**
	 * @return list<int> up to ROW_AVATARS participants other than the visitor (starter first)
	 */
	public function getRowUserIds(ConversationUser $userConv, User $visitor): array
	{
		$master = $userConv->Master;
		if (!$master)
		{
			return [];
		}

		$ids = [];
		if ($master->user_id && $master->user_id != $visitor->user_id)
		{
			$ids[] = (int) $master->user_id;
		}

		$recipients = $master->recipients;
		if (is_array($recipients))
		{
			foreach ($recipients AS $recipient)
			{
				$id = (int) ($recipient['user_id'] ?? 0);
				if ($id && $id != $visitor->user_id && !in_array($id, $ids, true))
				{
					$ids[] = $id;
				}
				if (count($ids) >= self::ROW_AVATARS)
				{
					break;
				}
			}
		}

		return array_slice($ids, 0, self::ROW_AVATARS);
	}

	/**
	 * Everything the chat pane needs: the latest messages, recipients for the header and the seen
	 * ticks, the composer's attachment data.  Marks the conversation read like the core view.
	 */
	protected function getChatParams(ConversationUser $userConv, bool $markRead): array
	{
		$conversation = $userConv->Master;

		$messages = $this->finder(ConversationMessageFinder::class)
			->inConversation($conversation)
			->with('full')
			->order('message_date', 'DESC')
			->order('message_id', 'DESC')
			->fetch(self::PER_CHAT + 1);

		$hasOlder = false;
		if ($messages->count() > self::PER_CHAT)
		{
			$hasOlder = true;
			$messages = $messages->slice(0, self::PER_CHAT);
		}
		$messages = $messages->reverse(true);

		$this->prepareMessages($messages);

		$recipients = $this->repository(ConversationRepository::class)
			->findRecipientsForList($conversation)
			->with('User.Activity')
			->fetch();

		$lastRead = $userConv->Recipient ? (int) $userConv->Recipient->last_read_date : 0;

		if ($markRead && $messages->count())
		{
			$this->markRead($userConv, $messages);
		}

		$visitor = \XF::visitor();
		$others = [];
		foreach ($recipients AS $recipient)
		{
			if ($recipient->user_id != $visitor->user_id && $recipient->recipient_state === 'active' && $recipient->User)
			{
				$others[$recipient->user_id] = $recipient->User;
			}
		}

		return [
			'userConv' => $userConv,
			'conversation' => $conversation,
			'messages' => $messages,
			'groups' => $this->groupMessages($messages),
			'hasOlder' => $hasOlder,
			'recipients' => $recipients,
			'others' => $others,
			'lastRead' => $lastRead,
			'seenDate' => $this->getSeenDate($conversation, $recipients),
			'attachmentData' => $this->getReplyAttachmentData($conversation),
		];
	}

	/**
	 * Day separators and sender grouping for the first render, by the same rule as messenger.js regroup()
	 * (one sender, under 600 s apart, same day), so the page paints in its final shape: computed only in
	 * the browser, every bubble grew by the sender's name and the separators arrived a moment after the
	 * first paint.  Bubbles inserted later (live, history) are grouped by regroup() as before.
	 *
	 * @param AbstractCollection<ConversationMessage> $messages oldest first
	 *
	 * @return array<int, array{start: bool, end: bool, day: string, label: string}> by message id; day and
	 *         label are '' unless a separator goes before that message
	 */
	protected function groupMessages(AbstractCollection $messages): array
	{
		$language = \XF::language();
		$days = $language->getDayStartTimestamps();
		$today = (int) ($days['today'] ?? 0);
		$yesterday = (int) ($days['yesterday'] ?? 0);

		$list = array_values($messages->toArray());
		$dayOf = [];
		foreach ($list AS $i => $message)
		{
			// the bubble's data-day: the template's date() (Templater::fnDate) is Language::date()
			$dayOf[$i] = $language->date((int) $message->message_date);
		}

		$groups = [];
		$prev = null;
		$prevDay = null;
		foreach ($list AS $i => $message)
		{
			$date = (int) $message->message_date;
			$day = $dayOf[$i];
			$sepDay = '';
			$label = '';
			if ($day !== $prevDay)
			{
				$sepDay = $day;
				if ($today && $date >= $today)
				{
					$label = (string) \XF::phrase('uss_acc_messenger_today');
				}
				else if ($yesterday && $date >= $yesterday && $date < $today)
				{
					$label = (string) \XF::phrase('uss_acc_messenger_yesterday');
				}
				else
				{
					$label = $day;
				}
				$prev = null;
			}
			$prevDay = $day;

			$next = $list[$i + 1] ?? null;
			$sameAsPrev = $prev
				&& (int) $prev->user_id === (int) $message->user_id
				&& $date - (int) $prev->message_date < 600;
			$sameAsNext = $next
				&& (int) $next->user_id === (int) $message->user_id
				&& $dayOf[$i + 1] === $day
				&& (int) $next->message_date - $date < 600;

			$groups[(int) $message->message_id] = [
				'start' => !$sameAsPrev,
				'end' => !$sameAsNext,
				'day' => $sepDay,
				'label' => $label,
			];
			$prev = $message;
		}

		return $groups;
	}

	/**
	 * Attachments, unfurls and embeds exactly like ConversationController::actionView(), then one batched
	 * render-cache fetch for the bodies.
	 *
	 * @param AbstractCollection<ConversationMessage> $messages
	 */
	protected function prepareMessages(AbstractCollection $messages): void
	{
		if (!$messages->count())
		{
			return;
		}

		$this->repository(AttachmentRepository::class)->addAttachmentsToContent($messages, 'conversation_message');
		$this->repository(UnfurlRepository::class)->addUnfurlsToContent($messages, false);
		$this->repository(EmbedResolverRepository::class)->addEmbedsToContent($messages);

		try
		{
			RenderCache::recordMessages($messages);
		}
		catch (\Throwable $e)
		{
			RenderCache::fail($e);
		}
	}

	/**
	 * @param AbstractCollection<ConversationMessage> $messages
	 */
	protected function markRead(ConversationUser $userConv, AbstractCollection $messages): void
	{
		$this->repository(UserAlertRepository::class)
			->markUserAlertsReadForContent('conversation_message', $messages->keys());

		$lastMessage = $messages->last();
		if ($lastMessage)
		{
			$this->repository(ConversationRepository::class)
				->markUserConversationRead($userConv, $lastMessage->message_date);
		}
	}

	/**
	 * Newest last_read_date of the other active recipients: own messages up to it are "seen".
	 *
	 * @param AbstractCollection<\XF\Entity\ConversationRecipient>|null $recipients null = query them
	 */
	protected function getSeenDate(ConversationMaster $conversation, ?AbstractCollection $recipients): int
	{
		$config = \USS\Accelerator\Realtime\Config::get();
		if (!$config->dmSeen)
		{
			return 0;
		}

		if ($recipients === null)
		{
			// with User: hidden members (below) cost no query each
			$recipients = $this->finder(\XF\Entity\ConversationRecipient::class)
				->where('conversation_id', $conversation->conversation_id)
				->with('User')
				->fetch();
		}

		$visitorId = (int) \XF::visitor()->user_id;
		$seen = 0;
		foreach ($recipients AS $recipient)
		{
			if ((int) $recipient->user_id !== $visitorId && $recipient->recipient_state === 'active'
				// a member who hides their online status shows no "Seen" (core shows no read times at all)
				&& $recipient->User && $recipient->User->visible)
			{
				$seen = max($seen, (int) $recipient->last_read_date);
			}
		}

		return $seen;
	}

	protected function getReplyAttachmentData(ConversationMaster $conversation)
	{
		if (!$conversation->canReply() || !$conversation->canUploadAndManageAttachments())
		{
			return null;
		}

		return $this->repository(AttachmentRepository::class)
			->getEditorData('conversation_message', $conversation, $conversation->draft_reply->attachment_hash);
	}

	/**
	 * Same lookup as ConversationController::assertViewableUserConversation(): the visitor's own
	 * ConversationUser row (exists only while the visitor is an active recipient).
	 */
	protected function assertViewableUserConversation(int $conversationId, bool $withDraft): ConversationUser
	{
		$visitor = \XF::visitor();

		$finder = $this->finder(ConversationUserFinder::class);
		$finder->forUser($visitor, false);
		$finder->where('conversation_id', $conversationId);
		if ($withDraft)
		{
			$finder->with('Master.DraftReplies|' . $visitor->user_id);
		}

		/** @var ConversationUser|null $userConv */
		$userConv = $conversationId ? $finder->fetchOne() : null;
		// ConversationMaster::canView() is isset($this->Users[visitor]): this row is that very record,
		// so it is not called again (it would load every participant row).
		if (!$userConv || !$userConv->Master)
		{
			throw $this->exception($this->notFound(\XF::phrase('requested_direct_message_not_found')));
		}

		$this->setContentKey('conversation-' . $userConv->conversation_id);

		return $userConv;
	}

	#[\Override]
	protected function canUpdateSessionActivity($action, ParameterBag $params, AbstractReply &$reply, &$viewState)
	{
		// the JSON actions are XHR (core skips them already); only the full page is a page view
		return strtolower($action) === 'index'
			&& parent::canUpdateSessionActivity($action, $params, $reply, $viewState);
	}

	#[\Override]
	public static function getActivityDetails(array $activities)
	{
		return \XF::phrase('viewing_direct_messages');
	}
}
