<?php

namespace USS\Accelerator\Realtime;

/**
 * Feature C settings.  src/config.php wins over the options so secrets can stay out of the database:
 *
 *   $config['ussAccelerator']['realtime'] = [
 *       'apiUrl'   => 'http://127.0.0.1:8000/api',
 *       'apiKey'   => '...',
 *       'secret'   => '...',      // client.token.hmac_secret_key
 *       'wsUrl'    => '',         // '' = same origin /connection/websocket
 *       'audience' => '',         // optional: must equal client.token.audience when that is set
 *   ];
 *
 * Everything is read from \XF::options() (preloaded) and \XF::config(): no query, no cache round trip.
 */
final class Config
{
	/** @var self|null */
	private static $instance;

	/** @var bool */
	public $enabled = false;

	/** @var bool */
	public $threads = false;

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

	/** @var int */
	public $tokenTtl = 3600;

	/** @var string */
	public $prefix = 'xf';

	/** @var string why publishing is refused although apiUrl and apiKey are set ('' = no problem) */
	public $apiUrlError = '';

	public static function get(): self
	{
		if (self::$instance === null)
		{
			self::$instance = self::build();
		}

		return self::$instance;
	}

	/**
	 * For tests and for the options cache being rebuilt mid-request (ACP save).
	 */
	public static function reset(): void
	{
		self::$instance = null;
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
				$c->apiUrlError = 'Realtime: the Centrifugo API URL must be http:// on 127.0.0.1, ::1 or localhost, or https://; publishing is off';
			}
			$c->apiKey = $pick('apiKey', 'ussAccRealtimeApiKey');
			$c->secret = $pick('secret', 'ussAccRealtimeSecret');
			$c->audience = (isset($override['audience']) && is_string($override['audience']))
				? trim($override['audience'])
				: '';

			$ttl = isset($options->ussAccRealtimeTokenTtl) ? (int) $options->ussAccRealtimeTokenTtl : 3600;
			// Centrifugo refuses an already-expired token and the client refreshes 10% before expiry,
			// so keep the lifetime between 5 minutes and 1 day.
			$c->tokenTtl = max(300, min(86400, $ttl ?: 3600));

			$prefix = isset($options->ussAccRealtimeChannelPrefix) ? trim((string) $options->ussAccRealtimeChannelPrefix) : '';
			// Centrifugo namespace names: ^[-a-zA-Z0-9_.]{2,}$
			$c->prefix = preg_match('/^[-a-zA-Z0-9_.]{2,64}$/', $prefix) ? $prefix : 'xf';

			$master = !isset($options->ussAccEnabled) || !empty($options->ussAccEnabled);
			$c->enabled = $master
				&& !empty($options->ussAccRealtime)
				&& $c->secret !== '';
			$c->threads = $c->enabled && !empty($options->ussAccRealtimeThreads);
		}
		catch (\Throwable $e)
		{
			$c->enabled = false;
			$c->threads = false;
			\XF::logException($e, false, 'USS Accelerator: ');
		}

		return $c;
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
}
