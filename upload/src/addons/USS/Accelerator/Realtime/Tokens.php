<?php

namespace USS\Accelerator\Realtime;

use XF\Entity\Thread;
use XF\Entity\User;

/**
 * Centrifugo v6 tokens (https://centrifugal.dev/docs/server/authentication and channel_token_auth).
 *
 * Connection token: sub = user id as a string, exp, iat, channels = [personal channel] (server-side
 * subscription: the only way onto that channel, see Config::personalChannel()) (+ aud when configured).
 * Subscription token: sub (must equal the connection sub), channel, exp, iat (+ aud).
 *
 * Tokens are only ever built for a member (user_id > 0); guests never get one, so guest HTML stays
 * identical for every guest and cacheable.
 */
final class Tokens
{
	public static function connection(User $user, ?Config $config = null): ?array
	{
		$config = $config ?: Config::get();
		if (!$config->enabled || !$user->user_id)
		{
			return null;
		}

		$now = \XF::$time;
		$exp = $now + $config->tokenTtl;
		$claims = [
			'sub' => (string) $user->user_id,
			'iat' => $now,
			'exp' => $exp,
			// read on connect only; a refresh keeps the existing server-side subscription
			'channels' => [$config->personalChannel((int) $user->user_id)],
		];
		if ($config->audience !== '')
		{
			$claims['aud'] = $config->audience;
		}

		return [
			'token' => Jwt::hs256($claims, $config->secret),
			'exp' => $exp,
		];
	}

	/**
	 * Subscription token for the thread channel, only when the current visitor (a member) can view the
	 * thread.  Thread::canView() reads \XF::visitor(), so this is always issued for the visitor.
	 */
	public static function thread(Thread $thread, ?Config $config = null): ?array
	{
		$config = $config ?: Config::get();
		$user = \XF::visitor();
		if (!$config->threads || !$user->user_id || !$thread->thread_id)
		{
			return null;
		}

		if (!$thread->canView())
		{
			return null;
		}

		$channel = $config->threadChannel((int) $thread->thread_id);
		$now = \XF::$time;
		$exp = $now + $config->tokenTtl;
		$claims = [
			'sub' => (string) $user->user_id,
			'channel' => $channel,
			'iat' => $now,
			'exp' => $exp,
		];
		if ($config->audience !== '')
		{
			$claims['aud'] = $config->audience;
		}

		return [
			'channel' => $channel,
			'token' => Jwt::hs256($claims, $config->secret),
			'exp' => $exp,
		];
	}
}
