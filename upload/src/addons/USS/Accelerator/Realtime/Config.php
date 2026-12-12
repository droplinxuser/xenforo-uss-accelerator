<?php

namespace USS\Accelerator\Realtime;

use USS\Accelerator\Repository\ShoutRepository;

use function is_array, is_string, strlen;

/**
 * Feature C settings.  src/config.php wins over the options so secrets can stay out of the database:
 *
 *   $config['ussAccelerator']['realtime'] = [
 *       'apiUrl'   => 'http://127.0.0.1:8001/api', // http_server.internal_port (API); the WebSocket is on 8000
 *       'apiKey'   => '...',
 *       'secret'   => '...',      // client.token.hmac_secret_key, at least 32 characters (64+ random advised)
 *       'wsUrl'    => '',         // '' = same origin /connection/websocket
 *       'audience' => '',         // optional: must equal client.token.audience when that is set
 *   ];
 *
 * Everything is read from \XF::options() (preloaded) and \XF::config(): no query, no cache round trip.
 */
final class Config
{
	/** A shorter HMAC secret counts as unset: realtime stays off (and an error is logged). */
	public const int MIN_SECRET_LENGTH = 32;

	/** How often (seconds) a too-short secret is written to the server error log. */
	private const int SECRET_LOG_SECONDS = 3600;
	public const string SECRET_LOG_REGISTRY_KEY = 'ussAccSecretErrLog';

	/** @var self|null */
	private static $instance;

	/** @var bool */
	public $enabled = false;

	/**
	 * Thread channel in use at all: the new-replies notice (ussAccRealtimeThreads) or live threads
	 * (ussAccLiveThreads).  Gates thread subscription tokens and the `post` event.
	 *
	 * @var bool
	 */
	public $threads = false;

	/** @var bool live threads (1.1.0): post_edit, post_state and react events, the live/post route */
	public $liveThreads = false;

	/**
	 * Live forum activity (1.2.5, ussAccLiveForums, off by default): forum channel tokens on a forum's
	 * thread list and the `forum` event queued next to a thread's `post` event.
	 *
	 * @var bool
	 */
	public $forums = false;

	/** @var bool live direct messages (1.1.0): dm channel tokens, dm / dm_edit / react / dm_new events */
	public $liveDm = false;

	/** @var bool dm_read events ("Seen" receipts); only with $liveDm */
	public $dmSeen = false;

	/** @var bool clients may publish {t:'typing'} (client-side only, no PHP) */
	public $typing = false;

	/** @var bool the Activity block reads Centrifugo presence (client-side only, no PHP) */
	public $presence = false;

	/**
	 * Live shoutbox (1.2.0): realtime on, the shoutbox feature on (ussAccEnabled, ussAccShoutbox) and
	 * ussAccShoutboxLive.  Gates the shout channel token and every shout signal; when off, browsers poll.
	 *
	 * @var bool
	 */
	public $shoutbox = false;

	/** @var int live HTML fetches per member per minute (uss-acc/live/*); 0 = no limit */
	public $fetchPerMinute = 60;

	/** @var string */
	public $wsUrl = '';

	/** @var string */
	public $apiUrl = '';

	/** @var string */
	public $apiKey = '';

	/** @var string */
	public $secret = '';

	/** @var string */
	public $audience = '';

	/** @var int connection token lifetime (ussAccRealtimeTokenTtl) */
	public $tokenTtl = 3600;

	/** Subscription tokens (thread, dm and their typing twins) never live longer than this (seconds). */
	public const int SUB_TOKEN_TTL_MAX = 900;

	/** @var int subscription token lifetime: min(tokenTtl, SUB_TOKEN_TTL_MAX) */
	public $subTokenTtl = 900;

	/** @var string */
	public $prefix = 'xf';

	/** @var string why publishing is refused although apiUrl and apiKey are set ('' = no problem) */
	public $apiUrlError = '';

	/** @var string why realtime is off although a secret is set ('' = no problem) */
	public $secretError = '';

	public static function get(): self
	{
		if (self::$instance === null)
		{
			self::$instance = self::build();
		}

		return self::$instance;
	}

	private static function build(): self
	{
		$c = new self();

		try
		{
			$options = \XF::options();
			$override = \XF::config('ussAccelerator');
			$override = (is_array($override) && isset($override['realtime']) && is_array($override['realtime']))
				? $override['realtime']
				: [];

			$pick = function (string $configKey, string $optionId) use ($override, $options): string
			{
				if (isset($override[$configKey]) && is_string($override[$configKey]) && $override[$configKey] !== '')
				{
					return trim($override[$configKey]);
				}

				return isset($options->{$optionId}) ? trim((string) $options->{$optionId}) : '';
			};

			$c->wsUrl = $pick('wsUrl', 'ussAccRealtimeWsUrl');
			$c->apiUrl = rtrim($pick('apiUrl', 'ussAccRealtimeApiUrl'), '/');
			if ($c->apiUrl !== '' && !self::isSafeApiUrl($c->apiUrl))
			{
				$c->apiUrlError = 'Realtime: the Centrifugo API URL must be http:// on 127.0.0.1, ::1 or localhost, or https://, with no user:password@; publishing is off';
			}
			else
			{
				// plain-HTTP "localhost" is sent to 127.0.0.1 itself: the name goes through the resolver
				// (an /etc/hosts entry, a container's DNS), and the API key must never leave loopback
				$c->apiUrl = preg_replace('#^(http://)localhost(?=[:/]|$)#i', '${1}127.0.0.1', $c->apiUrl);
			}
			$c->apiKey = $pick('apiKey', 'ussAccRealtimeApiKey');
			$secret = $pick('secret', 'ussAccRealtimeSecret');
			if ($secret !== '' && strlen($secret) < self::MIN_SECRET_LENGTH)
			{
				// a src/config.php value still wins over the option, so a short one there does not fall back
				$c->secretError = 'Realtime: the token secret is shorter than ' . self::MIN_SECRET_LENGTH
					. ' characters, so it counts as unset; realtime is off';
				$secret = '';
			}
			$c->secret = $secret;
			$c->audience = (isset($override['audience']) && is_string($override['audience']))
				? trim($override['audience'])
				: '';

			$ttl = isset($options->ussAccRealtimeTokenTtl) ? (int) $options->ussAccRealtimeTokenTtl : 3600;
			// Centrifugo refuses an already-expired token and the client refreshes 10% before expiry,
			// so keep the lifetime between 5 minutes and 1 day.
			$c->tokenTtl = max(300, min(86400, $ttl ?: 3600));
			// a member who loses a thread or conversation stops reaching it within 15 minutes, whatever the
			// option says (Centrifugo OSS cannot revoke a token before its exp)
			$c->subTokenTtl = min($c->tokenTtl, self::SUB_TOKEN_TTL_MAX);

			$prefix = isset($options->ussAccRealtimeChannelPrefix) ? trim((string) $options->ussAccRealtimeChannelPrefix) : '';
			// Centrifugo v6 namespace names: ^[-a-zA-Z0-9_]{2,}$ (no dot, docs: server/channels)
			$c->prefix = preg_match('/^[-a-zA-Z0-9_]{2,64}$/', $prefix) ? $prefix : 'xf';

			$master = !isset($options->ussAccEnabled) || !empty($options->ussAccEnabled);
			$c->enabled = $master
				&& !empty($options->ussAccRealtime)
				&& $c->secret !== '';
			if ($c->secretError !== '' && $master && !empty($options->ussAccRealtime))
			{
				self::logSecretError($c->secretError);
			}
			$c->liveThreads = $c->enabled && !empty($options->ussAccLiveThreads);
			$c->threads = $c->enabled && (!empty($options->ussAccRealtimeThreads) || $c->liveThreads);
			// a missing row (upgrade in progress) means off, like the option's default
			$c->forums = $c->enabled && !empty($options->ussAccLiveForums);
			$c->liveDm = $c->enabled && !empty($options->ussAccLiveDm);
			// options added in 1.1.0 default to on when the option row is missing (upgrade in progress)
			$c->dmSeen = $c->liveDm && (!isset($options->ussAccLiveDmSeen) || !empty($options->ussAccLiveDmSeen));
			$c->typing = $c->enabled && (!isset($options->ussAccLiveTyping) || !empty($options->ussAccLiveTyping));
			$c->presence = $c->enabled && (!isset($options->ussAccLivePresence) || !empty($options->ussAccLivePresence));
			// ussAccShoutboxLive (1.2.0) defaults to on when its row is missing (upgrade in progress); the
			// feature switch itself does not, so the shoutbox stays off until its options exist
			$c->shoutbox = $c->enabled
				&& !empty($options->ussAccEnabled)
				&& !empty($options->ussAccShoutbox)
				&& (!isset($options->ussAccShoutboxLive) || !empty($options->ussAccShoutboxLive));
			$perMinute = isset($options->ussAccLiveFetchPerMinute) ? (int) $options->ussAccLiveFetchPerMinute : 60;
			$c->fetchPerMinute = max(0, min(600, $perMinute));
		}
		catch (\Throwable $e)
		{
			$c->enabled = false;
			$c->threads = false;
			$c->liveThreads = false;
			$c->forums = false;
			$c->liveDm = false;
			$c->dmSeen = false;
			$c->typing = false;
			$c->presence = false;
			$c->shoutbox = false;
			\XF::logException($e, false, 'USS Accelerator: ');
		}

		return $c;
	}

	/**
	 * The admin turned realtime on but the secret is too short: tell them in the server error log, at
	 * most once per SECRET_LOG_SECONDS across all requests (global cache, or its own data-registry key without
	 * one), never per request.
	 */
	private static function logSecretError(string $message): void
	{
		try
		{
			$now = time();
			$cache = \XF::app()->cache('', true, false);
			if ($cache)
			{
				$key = 'uss_acc_rt_secret_errlog';
				if ($cache->hasItem($key))
				{
					return;
				}
				$item = $cache->getItem($key);
				$item->set($now);
				$item->expiresAfter(self::SECRET_LOG_SECONDS);
				$cache->save($item);
			}
			else
			{
				// its own data-registry row, never the shared simple-cache blob
				$registry = \XF::app()->registry();
				$last = (int) $registry->get(self::SECRET_LOG_REGISTRY_KEY);
				if ($now - $last < self::SECRET_LOG_SECONDS)
				{
					return;
				}
				$registry->set(self::SECRET_LOG_REGISTRY_KEY, $now);
			}

			\XF::logError('USS Accelerator: ' . $message);
		}
		catch (\Throwable $ignored)
		{
		}
	}

	/**
	 * Server API publishing needs the feature on plus an API URL and key.
	 */
	public function canPublish(): bool
	{
		return $this->enabled && $this->apiUrl !== '' && $this->apiKey !== '' && $this->apiUrlError === '';
	}

	/**
	 * The API key grants publish rights on every channel, so it is only sent to loopback, or over TLS.
	 */
	public static function isSafeApiUrl(string $url): bool
	{
		$parts = parse_url($url);
		if (!is_array($parts) || empty($parts['scheme']) || empty($parts['host']))
		{
			return false;
		}
		// no user:password@ part: the key goes in a header, and with one the localhost pin below would not
		// match (the name would go through the resolver)
		if (isset($parts['user']) || isset($parts['pass']))
		{
			return false;
		}

		$scheme = strtolower($parts['scheme']);
		if ($scheme === 'https')
		{
			return true;
		}
		if ($scheme !== 'http')
		{
			return false;
		}

		$host = strtolower(trim($parts['host'], '[]'));

		return $host === '127.0.0.1' || $host === '::1' || $host === 'localhost';
	}

	/**
	 * Option validation callback for ussAccRealtimeApiUrl (Entity\Option::verifyOptionValue() calls it
	 * as fn(&$value, Option $option, $optionId)).  Empty is allowed: src/config.php may set the URL.
	 */
	public static function verifyApiUrlOption(&$value, \XF\Entity\Option $option): bool
	{
		$value = trim((string) $value);
		if ($value === '' || self::isSafeApiUrl($value))
		{
			return true;
		}

		$option->error(\XF::phrase('uss_acc_rt_api_url_not_loopback'), $option->option_id);

		return false;
	}

	/**
	 * Option validation callback for ussAccRealtimeSecret.  Empty is allowed (realtime stays off, or
	 * src/config.php sets the secret); 1 to MIN_SECRET_LENGTH - 1 characters is refused, because
	 * build() would treat it as unset anyway.
	 */
	public static function verifySecretOption(&$value, \XF\Entity\Option $option): bool
	{
		$value = trim((string) $value);
		if ($value === '' || strlen($value) >= self::MIN_SECRET_LENGTH)
		{
			return true;
		}

		$option->error(\XF::phrase('uss_acc_rt_secret_too_short', ['min' => self::MIN_SECRET_LENGTH]), $option->option_id);

		return false;
	}

	/**
	 * Personal channel.  The member is subscribed to it server-side through the connection token's
	 * `channels` claim (Tokens::connection), so the namespace needs no allow_user_limited_channels and
	 * no client can ever join it without a token this board signed: boards that share one Centrifugo
	 * and one secret stay apart even when their user ids overlap.
	 */
	public function personalChannel(int $userId): string
	{
		return $this->prefix . ':user_' . $userId;
	}

	public function threadChannel(int $threadId): string
	{
		// Needs a subscription token (no allow_subscribe_* option on the namespace).
		return $this->prefix . ':thread_' . $threadId;
	}

	/**
	 * Forum channel (1.2.5, live forum activity).  Needs a subscription token (Tokens::forum), issued
	 * only to members who can view the forum and the threads in it; carries the `forum` signal only.
	 */
	public function forumChannel(int $nodeId): string
	{
		return $this->prefix . ':forum_' . $nodeId;
	}

	/**
	 * Direct-message channel.  Needs a subscription token, issued only to a current recipient
	 * (Tokens::dm); every subscriber can see the others' read state and typing on it.
	 */
	public function dmChannel(int $conversationId): string
	{
		return $this->prefix . ':dm_' . $conversationId;
	}

	/**
	 * Shoutbox room channel (1.2.0; one room, ShoutRepository::ROOM_ID).  Needs a subscription token
	 * (Tokens::shout), issued to members who may view the shoutbox and are not shout-banned; presence is
	 * always off on it.  Carries ids only: every viewer fetches the HTML through shouts/sync.
	 */
	public function shoutChannel(): string
	{
		return $this->prefix . ':shout_' . ShoutRepository::ROOM_ID;
	}

	/**
	 * Typing namespace: '<prefix>_typing'.  The only namespace browsers may publish to (allow_publish_
	 * for_subscriber), so a member can only ever send small typing frames there; the thread, dm and
	 * personal channels of '<prefix>' carry server publications only.
	 */
	public function typingNamespace(): string
	{
		return $this->prefix . '_typing';
	}

	/**
	 * The typing channel paired with a thread, dm or shout channel: '<prefix>:thread_5' -> '<prefix>_typing:thread_5'.
	 * Needs its own subscription token (Tokens::thread / Tokens::dm / Tokens::shout issue it with the main one).
	 */
	public function typingChannel(string $channel): string
	{
		$head = $this->prefix . ':';
		if (strpos($channel, $head) !== 0)
		{
			return '';
		}

		return $this->typingNamespace() . ':' . substr($channel, strlen($head));
	}
}
