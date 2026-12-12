<?php

namespace USS\Accelerator\Realtime;

use USS\Accelerator\Defer;

use function count, defined, is_array;

/**
 * Collects realtime events during the request and publishes them with ONE Centrifugo server API call
 * (POST {apiUrl}/batch) after the response has been flushed (Defer, key 'ussAccRealtimeFlush').
 *
 * Entity _postSave and repository hooks run inside the save transaction (Entity.php:1336 fires before
 * the commit at :1350, services wrap saves in an outer transaction), so nothing is sent from there:
 * the hooks only record user / post ids.  The flush runs after the request, whether the transaction
 * committed or rolled back.  Counts are safe either way: the flush re-reads them from xf_user, so a
 * rolled-back write publishes the correct (unchanged) numbers.  The other events are not re-checked: after
 * a rollback a `post`, `dm` or `alert_id` signal names a row that does not exist (clients fetch it with
 * their own permissions and get nothing back), and an unsubscribe ends a subscription whose recipient row
 * still exists (live updates for that direct message stop in the member's open tabs until a reload).
 *
 * Unsubscribes and disconnects (queueDisconnect) are revocations: they are exempt from MAX_EVENTS, sent
 * first in the batch, and still attempted while the breaker is open (they are rare; everything else is
 * dropped then).
 *
 * Never throws into the request; failures are logged at most once per minute.
 */
final class Publisher
{
	public const string DEFER_KEY = 'ussAccRealtimeFlush';

	/** Users per SELECT / publishes per HTTP call. */
	private const int CHUNK = 500;

	/** @var array<int, int> user id => newest alert id inserted in this request (0 = none) */
	private static $countUsers = [];

	/**
	 * Coalesced channel events, keyed so that repeated changes to one item in one request publish once
	 * (the last state wins, e.g. 'post_state:12' or 'react:post:12').
	 *
	 * @var array<string, array{channel: string, data?: array, unsubscribe?: int, disconnect?: array{user: int, code: int, reason: string}}>
	 */
	private static $events = [];

	/** Most events one request may queue (a mass moderation action publishes the first N only). */
	private const int MAX_EVENTS = 2000;

	/** @var bool */
	private static $queued = false;

	/** @var int */
	private static $lastLogTime = 0;

	/** Seconds the breaker stays open after a failed API call. */
	private const int BREAKER_SECONDS = 30;

	/** Shared across requests and FPM workers through the XF cache (statics only live for one request). */
	private const string BREAKER_CACHE_KEY = 'uss_acc_rt_down';

	/** @var int unix time until which this request skips the API (circuit breaker) */
	private static $downUntil = 0;

	/**
	 * Queue a badge-count publish for these users (alerts or conversations changed).  $alertId is the
	 * id of an unviewed alert just inserted for them (sent as `alert_id`, so the leader tab knows a toast
	 * is due); the newest one per user wins.
	 *
	 * @param int|int[] $userIds
	 */
	public static function queueCounts($userIds, int $alertId = 0): void
	{
		try
		{
			if (!self::isPublishable(Config::get()))
			{
				return;
			}

			foreach ((array) $userIds AS $userId)
			{
				$userId = (int) $userId;
				if ($userId > 0)
				{
					self::$countUsers[$userId] = max(self::$countUsers[$userId] ?? 0, max(0, $alertId));
				}
			}

			self::schedule();
		}
		catch (\Throwable $e)
		{
			self::logFailure($e);
		}
	}

	/**
	 * Queue a "new visible post" signal for the thread channel.  No content, no HTML: clients fetch the
	 * posts by id through uss-acc/live/post, which applies the viewer's permissions.  The author id lets the
	 * author's own tabs ignore their own reply (DESIGN.md B3.17); it is no more than the thread page
	 * already shows every subscriber once the post is visible.
	 */
	public static function queuePost(int $threadId, int $postId, int $postDate, int $userId = 0): void
	{
		try
		{
			$config = Config::get();
			if (!$config->threads || $threadId <= 0 || $postId <= 0 || !self::isPublishable($config))
			{
				return;
			}

			self::add('post:' . $postId, $config->threadChannel($threadId), [
				't' => 'post',
				'thread_id' => $threadId,
				'post_id' => $postId,
				'user_id' => max(0, $userId),
				'post_date' => $postDate,
			]);
		}
		catch (\Throwable $e)
		{
			self::logFailure($e);
		}
	}

	/**
	 * Queue a `forum` signal (1.2.5, live forum activity): a post or thread became visible in this forum.
	 * Ids only; the thread list's bar just counts them and the member reloads the list when they choose.
	 * The author id lets the author's own tabs skip their own post; every holder of the forum token may
	 * see that post anyway (Tokens::forum: viewOthers and viewContent).  Coalesced per forum, so one
	 * request (a mass approval included) publishes one signal per forum.
	 */
	public static function queueForum(int $nodeId, int $userId = 0): void
	{
		try
		{
			$config = Config::get();
			if (!$config->forums || $nodeId <= 0 || !self::isPublishable($config))
			{
				return;
			}

			self::add('forum:' . $nodeId, $config->forumChannel($nodeId), [
				't' => 'forum',
				'node_id' => $nodeId,
				'user_id' => max(0, $userId),
			]);
		}
		catch (\Throwable $e)
		{
			self::logFailure($e);
		}
	}

	/**
	 * Queue `thread_state` (1.1.3, live threads): the thread left 'visible', was hard-deleted or merged
	 * away.  No state; subscribers re-fetch the posts they show through uss-acc/live/post.  Coalesced per
	 * thread, so a merge that also deletes the source thread publishes once.
	 */
	public static function queueThreadState(int $threadId): void
	{
		try
		{
			$config = Config::get();
			if (!$config->liveThreads || $threadId <= 0 || !self::isPublishable($config))
			{
				return;
			}

			self::add('thread_state:' . $threadId, $config->threadChannel($threadId), [
				't' => 'thread_state',
				'thread_id' => $threadId,
			]);
		}
		catch (\Throwable $e)
		{
			self::logFailure($e);
		}
	}

	/**
	 * Queue `thread_move` (1.2.7): the thread moved to another forum.  Viewers' clients re-check their
	 * token for it at once (the token route refuses one they may no longer see, and the channel is
	 * dropped), instead of keeping post signals, typing and presence until the token expires.  The posts
	 * shown are not re-fetched (a move changes no post).  A client that ignores it is bounded by the
	 * token TTL (Centrifugo OSS cannot revoke a token).
	 */
	public static function queueThreadMove(int $threadId): void
	{
		try
		{
			$config = Config::get();
			if (!$config->liveThreads || $threadId <= 0 || !self::isPublishable($config))
			{
				return;
			}

			self::add('thread_move:' . $threadId, $config->threadChannel($threadId), [
				't' => 'thread_move',
				'thread_id' => $threadId,
			]);
		}
		catch (\Throwable $e)
		{
			self::logFailure($e);
		}
	}

	/**
	 * Queue one signal (1.1.0 live events).  The caller has checked the feature option; $data must hold
	 * ids and dates only, never content: every viewer fetches HTML with their own permissions.
	 * $key coalesces repeated changes of one item within the request (the last call wins and moves to
	 * the end, so the published order follows the last change).
	 */
	public static function queue(string $key, string $channel, array $data): void
	{
		try
		{
			if (!self::isPublishable(Config::get()))
			{
				return;
			}

			self::add($key, $channel, $data);
		}
		catch (\Throwable $e)
		{
			self::logFailure($e);
		}
	}

	/**
	 * Queue a server-side unsubscribe of every connection of $userId from $channel (Centrifugo server
	 * API `unsubscribe`, sent in the same batch after commit).  Used when a member stops being a
	 * recipient of a direct message: their open subscription would otherwise keep receiving the
	 * conversation's signals (and its typing / presence) until the subscription token expires.  The
	 * client treats the push (code 2000, final) as the end of that channel; its next token request no
	 * longer gets a token for it (Tokens::dm), so the channel is revoked in every tab.
	 */
	public static function queueUnsubscribe(int $userId, string $channel): void
	{
		try
		{
			if ($userId <= 0 || $channel === '' || !self::isPublishable(Config::get()))
			{
				return;
			}

			self::add('unsub:' . $userId . ':' . $channel, $channel, [], $userId);
		}
		catch (\Throwable $e)
		{
			self::logFailure($e);
		}
	}

	/** Centrifugo v6 custom disconnect code: the client may reconnect (4000-4499). realtime.js DISCONNECT_RECHECK */
	public const int DISCONNECT_RECHECK = 4000;

	/** Centrifugo v6 custom disconnect code: the client must not reconnect (4500-4999). realtime.js DISCONNECT_REVOKED */
	public const int DISCONNECT_REVOKED = 4500;

	/**
	 * Queue a server-side disconnect of every connection of $userId (Centrifugo server API `disconnect`,
	 * sent with the revocations at the head of the batch after commit).
	 *
	 * $terminal (banned, account disabled or rejected, deleted): code 4500; the client stops in every tab
	 * and does not reconnect before a page load.  Otherwise (user groups or permission combination
	 * changed, or a state other than 'valid' that keeps the member logged in): code 4000; the client
	 * reconnects at once and first fetches fresh connection and subscription tokens, which the token
	 * endpoint issues under the member's new permissions.  A terminal disconnect queued for the same member
	 * in the same request wins over a reconnecting one.
	 */
	public static function queueDisconnect(int $userId, bool $terminal): void
	{
		try
		{
			if ($userId <= 0 || !self::isPublishable(Config::get()))
			{
				return;
			}

			$key = 'disc:' . $userId;
			if (!$terminal && (self::$events[$key]['disconnect']['code'] ?? 0) === self::DISCONNECT_REVOKED)
			{
				return;
			}

			self::put($key, [
				'channel' => '',
				'disconnect' => [
					'user' => $userId,
					'code' => $terminal ? self::DISCONNECT_REVOKED : self::DISCONNECT_RECHECK,
					'reason' => $terminal ? 'access revoked' : 'permissions changed',
				],
			]);
		}
		catch (\Throwable $e)
		{
			self::logFailure($e);
		}
	}

	private static function add(string $key, string $channel, array $data, int $unsubscribeUser = 0): void
	{
		self::put($key, $unsubscribeUser
			? ['channel' => $channel, 'unsubscribe' => $unsubscribeUser]
			: ['channel' => $channel, 'data' => $data]);
	}

	/**
	 * @param array{channel: string, data?: array, unsubscribe?: int, disconnect?: array{user: int, code: int, reason: string}} $event
	 */
	private static function put(string $key, array $event): void
	{
		$revocation = !empty($event['unsubscribe']) || !empty($event['disconnect']);
		if (isset(self::$events[$key]))
		{
			unset(self::$events[$key]);
		}
		else if (!$revocation && count(self::$events) >= self::MAX_EVENTS)
		{
			// a revocation is never dropped by the cap
			return;
		}

		self::$events[$key] = $event;

		self::schedule();
	}

	private static function isPublishable(Config $config): bool
	{
		if ($config->enabled && $config->apiUrlError !== '')
		{
			self::logFailure(new \RuntimeException($config->apiUrlError));

			return false;
		}

		return $config->canPublish();
	}

	private static function schedule(): void
	{
		if (self::$queued)
		{
			return;
		}

		self::$queued = true;

		Defer::push(self::flush(...), self::DEFER_KEY);
	}

	/**
	 * Runs after the response (or after the job / at shutdown).  Public only so the deferred closure can
	 * reach it; do not call it from request code.
	 */
	public static function flush(): void
	{
		$alertIds = self::$countUsers;
		$userIds = array_keys($alertIds);
		$events = array_values(self::$events);
		self::$countUsers = [];
		self::$events = [];
		self::$queued = false;

		if (!$userIds && !$events)
		{
			return;
		}

		try
		{
			$config = Config::get();
			if (!$config->canPublish())
			{
				return;
			}

			// Revocations (unsubscribes, disconnects) first, so a failing later chunk must not take them
			// with it.
			$commands = [];
			$publishes = [];
			foreach ($events AS $event)
			{
				if (!empty($event['disconnect']))
				{
					// https://centrifugal.dev/docs/server/server_api#disconnect
					$commands[] = ['disconnect' => [
						'user' => (string) $event['disconnect']['user'],
						'disconnect' => [
							'code' => $event['disconnect']['code'],
							'reason' => $event['disconnect']['reason'],
						],
					]];
				}
				else if (!empty($event['unsubscribe']))
				{
					$commands[] = ['unsubscribe' => [
						'user' => (string) $event['unsubscribe'],
						'channel' => $event['channel'],
					]];
				}
				else
				{
					$publishes[] = ['publish' => [
						'channel' => $event['channel'],
						'data' => $event['data'],
					]];
				}
			}

			if (self::breakerOpen())
			{
				// Centrifugo failed within the last BREAKER_SECONDS: drop the signals instead of
				// paying the timeout again (counts are re-sent on the next change and on page loads).
				// Revocations have no second chance, and are rare: still try those.
				if (!$commands)
				{
					return;
				}
				$userIds = [];
				$publishes = [];
			}

			if ($userIds)
			{
				$db = \XF::db();
				foreach (array_chunk($userIds, self::CHUNK) AS $chunk)
				{
					// read time in ms, taken before the SELECT (its snapshot starts with the statement):
					// separate requests reach Centrifugo in no fixed order, so a client drops a counts
					// publication stamped older than one it already applied
					$readAt = (int) floor(microtime(true) * 1000);
					$rows = $db->fetchAll(
						'SELECT user_id, alerts_unviewed, conversations_unread
							FROM xf_user
							WHERE user_id IN (' . $db->quote($chunk) . ')'
					);
					foreach ($rows AS $row)
					{
						$conversations = (int) $row['conversations_unread'];
						$alerts = (int) $row['alerts_unviewed'];

						// Same keys as Mvc\Renderer\Json::addDefaultJsonParams() 'visitor'.  Raw integers:
						// the client formats them with the page language's thousands separator (the
						// receiver's language is not the publishing request's language).
						$userId = (int) $row['user_id'];
						$data = [
							't' => 'counts',
							'at' => $readAt,
							'conversations_unread' => $conversations,
							'alerts_unviewed' => $alerts,
							'total_unread' => $conversations + $alerts,
						];
						if (!empty($alertIds[$userId]) && $alerts > 0)
						{
							// a new unviewed alert (still unviewed after commit): the leader tab may toast it
							$data['alert_id'] = $alertIds[$userId];
						}

						$commands[] = ['publish' => [
							'channel' => $config->personalChannel($userId),
							'data' => $data,
						]];
					}
				}
			}

			foreach ($publishes AS $publish)
			{
				$commands[] = $publish;
			}

			try
			{
				foreach (array_chunk($commands, self::CHUNK) AS $chunk)
				{
					self::send($config, $chunk);
				}
			}
			catch (\Throwable $e)
			{
				self::tripBreaker();
				throw $e;
			}
		}
		catch (\Throwable $e)
		{
			self::logFailure($e);
		}
	}

	/**
	 * POST {apiUrl}/batch with X-API-Key (https://centrifugal.dev/docs/server/server_api) over a
	 * persistent loopback connection (postCurl), or XF's HTTP client when ext/curl is missing.
	 * HTTP 200 does not mean success: each reply carries its own optional error object.
	 */
	private static function send(Config $config, array $commands): void
	{
		if (!$commands)
		{
			return;
		}

		$body = json_encode(['commands' => $commands], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
		if ($body === false)
		{
			throw new \RuntimeException('Realtime: could not encode the publish batch');
		}

		// Without the early flush (debug mode, option off, admin/API app) a web request drains XF's
		// run-once queue before render (Mvc/Dispatcher.php:157-164), so the wait lands on the response:
		// keep it shorter there.  CLI and jobs keep the normal limits.
		$inline = !Defer::willFlush() && PHP_SAPI !== 'cli';
		$timeoutMs = $inline ? 250 : 500;
		$connectMs = $inline ? 100 : 200;

		[$status, $responseBody] = function_exists('curl_share_init_persistent')
			? self::postCurl($config, $body, $timeoutMs, $connectMs)
			: self::postGuzzle($config, $body, $timeoutMs, $connectMs);

		if ($status !== 200)
		{
			// 401 = wrong/missing key, 404 = wrong apiUrl, 400 = bad JSON, 413 = body too large
			throw new \RuntimeException('Realtime: Centrifugo API returned HTTP ' . $status);
		}

		$json = json_decode($responseBody, true);
		if (!is_array($json))
		{
			throw new \RuntimeException('Realtime: Centrifugo API returned a non-JSON body');
		}

		if (isset($json['error']) && is_array($json['error']))
		{
			throw new \RuntimeException(self::describeError($json['error']));
		}

		$replies = isset($json['replies']) && is_array($json['replies']) ? $json['replies'] : [];
		$failed = 0;
		$first = null;
		foreach ($replies AS $reply)
		{
			if (is_array($reply) && isset($reply['error']) && is_array($reply['error']))
			{
				$failed++;
				if ($first === null)
				{
					$first = $reply['error'];
				}
			}
		}

		if ($failed)
		{
			// 102 unknown channel = the namespace (channel prefix) is not configured in Centrifugo
			throw new \RuntimeException(
				self::describeError($first) . " ({$failed} of " . count($commands) . ' publishes failed)'
			);
		}
	}

	/**
	 * PHP 8.5 path: libcurl with a persistent share handle (https://www.php.net/curl_share_init_persistent).
	 * The share handle is not destroyed at the end of the request and is found again by its set of
	 * CURL_LOCK_DATA_* options, so each FPM worker keeps its keep-alive connection (and DNS entry) to
	 * Centrifugo across requests instead of a TCP handshake per flush.  It lives in the worker's
	 * memory: one idle loopback connection per worker at most, and libcurl checks a pooled connection
	 * before reusing it (an idle close by Centrifugo just costs a new connect).  Cookies are never
	 * shared (the function refuses CURL_LOCK_DATA_COOKIE).  The easy handle is per call and is freed
	 * when it goes out of scope (curl_close() is a no-op since 8.0 and deprecated in 8.5).
	 *
	 * @return array{0: int, 1: string} [HTTP status, body]
	 */
	private static function postCurl(Config $config, string $body, int $timeoutMs, int $connectMs): array
	{
		// null = not tried yet in this request, false = unavailable (send without sharing)
		static $share = null;
		if ($share === null)
		{
			try
			{
				// same options in the same order every time, so every request finds the same handle
				$share = curl_share_init_persistent([CURL_LOCK_DATA_DNS, CURL_LOCK_DATA_CONNECT]);
			}
			catch (\Throwable $e)
			{
				$share = false;
				self::logFailure($e);
			}
		}

		$ch = curl_init($config->apiUrl . '/batch');
		if ($ch === false)
		{
			throw new \RuntimeException('Realtime: curl_init failed');
		}

		$options = [
			CURLOPT_POST => true,
			CURLOPT_POSTFIELDS => $body,
			CURLOPT_HTTPHEADER => [
				'Content-Type: application/json',
				'X-API-Key: ' . $config->apiKey,
				// no "Expect: 100-continue" round trip for bodies over 1 KB
				'Expect:',
			],
			CURLOPT_RETURNTRANSFER => true,
			CURLOPT_FOLLOWLOCATION => false,
			CURLOPT_HTTP_VERSION => CURL_HTTP_VERSION_1_1,
			CURLOPT_TIMEOUT_MS => $timeoutMs,
			CURLOPT_CONNECTTIMEOUT_MS => $connectMs,
			// sub-second timeouts need NOSIGNAL with the synchronous resolver
			CURLOPT_NOSIGNAL => true,
			// never send the API key through an http_proxy from the environment
			CURLOPT_NOPROXY => '*',
		];
		if ($share)
		{
			$options[CURLOPT_SHARE] = $share;
		}
		if (defined('CURLOPT_PROTOCOLS_STR'))
		{
			$options[CURLOPT_PROTOCOLS_STR] = 'http,https';
		}

		if (!curl_setopt_array($ch, $options))
		{
			throw new \RuntimeException('Realtime: curl_setopt_array failed');
		}

		$response = curl_exec($ch);
		if ($response === false)
		{
			// connect refused / timeout: the caller trips the 30 s breaker
			throw new \RuntimeException('Realtime: Centrifugo API request failed: ' . curl_error($ch));
		}

		return [(int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE), (string) $response];
	}

	/**
	 * Fallback without ext/curl: a Guzzle client (stream handler) with XF's default options (TLS
	 * verification, User-Agent), a new connection per call.  Built directly rather than through XF's
	 * createClient(), whose http_client_config event hands the client to other add-ons, and with the
	 * 'proxy' option set last: an add-on's http_client_options proxy and Guzzle's HTTPS_PROXY (and
	 * HTTP_PROXY under CLI) environment defaults are replaced by a proxy setting without http/https
	 * entries, which selects no proxy.  The API key only ever goes straight to Centrifugo, as on the curl
	 * path (CURLOPT_NOPROXY '*').
	 *
	 * @return array{0: int, 1: string} [HTTP status, body]
	 */
	private static function postGuzzle(Config $config, string $body, int $timeoutMs, int $connectMs): array
	{
		$client = new \GuzzleHttp\Client(array_replace(\XF::app()->http()->getDefaultClientOptions(), [
			'timeout' => $timeoutMs / 1000,
			'connect_timeout' => $connectMs / 1000,
			'http_errors' => false,
			'allow_redirects' => false,
			'proxy' => ['no' => ['*']],
		]));

		$response = $client->post($config->apiUrl . '/batch', [
			'headers' => [
				'Content-Type' => 'application/json',
				'X-API-Key' => $config->apiKey,
			],
			'body' => $body,
		]);

		return [$response->getStatusCode(), (string) $response->getBody()];
	}

	private static function describeError(array $error): string
	{
		$code = isset($error['code']) ? (int) $error['code'] : 0;
		$message = isset($error['message']) ? (string) $error['message'] : '';

		return 'Realtime: Centrifugo API error ' . $code . ($message !== '' ? ' ' . $message : '');
	}

	/**
	 * Open while any request saw a failed API call in the last BREAKER_SECONDS.  PHP statics do not
	 * survive the request, so the shared state lives in the XF cache (one cheap read per flushing
	 * request, normally after the response has been sent).  Without a configured XF cache the breaker
	 * only covers the rest of the failing request.
	 */
	private static function breakerOpen(): bool
	{
		$now = time();
		if (self::$downUntil > $now)
		{
			return true;
		}

		try
		{
			$cache = \XF::app()->cache('', true, false);
			if ($cache && $cache->hasItem(self::BREAKER_CACHE_KEY))
			{
				self::$downUntil = $now + self::BREAKER_SECONDS;
				return true;
			}
		}
		catch (\Throwable $ignored)
		{
		}

		return false;
	}

	private static function tripBreaker(): void
	{
		$now = time();
		self::$downUntil = $now + self::BREAKER_SECONDS;

		try
		{
			$cache = \XF::app()->cache('', true, false);
			if ($cache)
			{
				$item = $cache->getItem(self::BREAKER_CACHE_KEY);
				$item->set($now);
				$item->expiresAfter(self::BREAKER_SECONDS);
				$cache->save($item);
			}
		}
		catch (\Throwable $ignored)
		{
		}
	}

	/**
	 * At most one log entry per minute: per request (static), and across requests and workers through the
	 * XF cache when one is configured.
	 */
	private static function logFailure(\Throwable $e): void
	{
		try
		{
			$now = time();
			if ($now - self::$lastLogTime < 60)
			{
				return;
			}
			self::$lastLogTime = $now;

			$cache = \XF::app()->cache('', true, false);
			if ($cache)
			{
				$key = 'uss_acc_rt_errlog';
				if ($cache->hasItem($key))
				{
					return;
				}
				$item = $cache->getItem($key);
				$item->set($now);
				$item->expiresAfter(60);
				$cache->save($item);
			}

			\XF::logException($e, false, 'USS Accelerator: ');
		}
		catch (\Throwable $ignored)
		{
		}
	}
}
