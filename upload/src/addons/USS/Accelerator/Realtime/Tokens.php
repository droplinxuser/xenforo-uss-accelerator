<?php

namespace USS\Accelerator\Realtime;

use USS\Accelerator\Repository\ShoutRepository;
use XF\Entity\ConversationMaster;
use XF\Entity\ConversationUser;
use XF\Entity\Forum;
use XF\Entity\Thread;
use XF\Entity\User;

use function in_array, is_string;

/**
 * Centrifugo v6 tokens (https://centrifugal.dev/docs/server/authentication and channel_token_auth).
 *
 * Connection token: sub = user id as a string, exp, iat, channels = [personal channel] (server-side
 * subscription: the only way onto that channel, see Config::personalChannel()), info (+ aud when configured).
 * Subscription token: sub (must equal the connection sub), channel, exp, iat (+ aud); it lives
 * Config::$subTokenTtl (at most Config::SUB_TOKEN_TTL_MAX = 900 s), the connection token the full option.
 *
 * `info` = {u: user id, n: username, a: small avatar URL or null, d: [background, colour, letter] of XF's
 * dynamic default avatar when a is null and the board uses dynamic default avatars}.  Centrifugo attaches it, as signed by
 * this board, to every client-side publication (Publication.info.conn_info) and presence entry
 * (PresenceResult.presence[client].conn_info) of the connection (centrifugal/protocol client.proto:
 * ClientInfo {user, client, conn_info, chan_info}).  Receivers take the typing / viewing identity from
 * there and never from publication data.  It is visible to every subscriber of a channel the member
 * joins, so it holds public profile data only.  Server API publications carry no `info`: clients honour
 * non-typing events only from publications without `info`, so a subscriber cannot forge them.
 *
 * Tokens are only ever built for a member (user_id > 0); guests never get one, so guest HTML stays
 * identical for every guest and cacheable.
 */
final class Tokens
{
	public static function connection(User $user, ?Config $config = null): ?array
	{
		$config = $config ?: Config::get();
		// banned / disabled / rejected members get no token (their 4500 disconnect stays final across page
		// loads, since XF still renders the page container for the error page)
		if (!$config->enabled || !$user->user_id || $user->is_banned
			|| in_array($user->user_state, ['disabled', 'rejected'], true))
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
			'info' => self::info($user),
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
	 * Public identity shown by typing indicators and the Activity block.  Reads columns of the visitor
	 * row only (avatar_date / gravatar): no query.
	 *
	 * @return array{u: int, n: string, a: string|null, d?: array{0: string, 1: string, 2: string}, h?: int}
	 */
	public static function info(User $user): array
	{
		$avatar = null;
		try
		{
			$url = $user->getAvatarUrl('s', null, true);
			$avatar = is_string($url) && $url !== '' ? $url : null;
		}
		catch (\Throwable $e)
		{
			$avatar = null;
		}

		$info = [
			'u' => (int) $user->user_id,
			'n' => (string) $user->username,
			'a' => $avatar,
		];
		if ($avatar === null)
		{
			// XF's letter avatar ([background, colour, letter]), as core renders it for this member
			try
			{
				$templater = \XF::app()->templater();
				if (method_exists($templater, 'ussAccDefaultAvatar'))
				{
					$default = $templater->ussAccDefaultAvatar((string) $user->username);
					if ($default)
					{
						$info['d'] = $default;
					}
				}
			}
			catch (\Throwable $e)
			{
				// the static fallback avatar
			}
		}
		if (!$user->visible)
		{
			// "show online status" off: clients leave this member out of presence lists (Activity block,
			// Messenger online dot); typing indicators still show, like a posted reply would
			$info['h'] = 1;
		}

		return $info;
	}

	/**
	 * Subscription token for the typing channel paired with $channel (same member, same lifetime), or
	 * null when typing is off.  Presence stays off on that namespace.
	 *
	 * @param array<string, mixed> $claims the main channel's claims
	 * @return array{channel: string, token: string}|null
	 */
	private static function typingToken(string $channel, array $claims, Config $config): ?array
	{
		$typingChannel = $config->typing ? $config->typingChannel($channel) : '';
		if ($typingChannel === '')
		{
			return null;
		}
		$claims['channel'] = $typingChannel;
		unset($claims['override']);

		return [
			'channel' => $typingChannel,
			'token' => Jwt::hs256($claims, $config->secret),
		];
	}

	/**
	 * Members who hide their online status, and every member while presence is off, are left out of
	 * the channel's presence by Centrifugo itself (subscription token `override.presence`), so no
	 * subscriber can read them from the raw presence list either.  Typing and every event still work.
	 *
	 * @return array<string, mixed>
	 */
	private static function presenceOverride(User $user, Config $config): array
	{
		if ($config->presence && $user->visible)
		{
			return [];
		}

		return ['override' => ['presence' => ['value' => false]]];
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
		$exp = $now + $config->subTokenTtl;
		$claims = [
			'sub' => (string) $user->user_id,
			'channel' => $channel,
			'iat' => $now,
			'exp' => $exp,
		];
		$claims += self::presenceOverride($user, $config);
		if ($config->audience !== '')
		{
			$claims['aud'] = $config->audience;
		}

		return [
			'channel' => $channel,
			'token' => Jwt::hs256($claims, $config->secret),
			'exp' => $exp,
			// the typing twin is a publish grant (allow_publish_for_subscriber; Centrifugo OSS has no
			// per-token publish control), so only for members who may reply here.  Members who cannot
			// reply (locked, reply-banned, no postReply) therefore do not see typing either.
			'typing' => ($config->typing && $thread->canReply()) ? self::typingToken($channel, $claims, $config) : null,
		];
	}

	/**
	 * Subscription token for the forum channel (1.2.5, live forum activity), only when the current
	 * visitor (a member) can view the forum AND has viewOthers and viewContent there: the `forum` signal
	 * says that someone posted in a thread of this forum, which a member who may only see their own
	 * threads, or only the thread list, could not learn from the forum itself.  Forum::canView() and
	 * hasNodePermission() read the node permission cache, which forum_view and the token route (Node.
	 * Permissions join) have already loaded, so this costs no query.
	 *
	 * No typing twin: nobody types on a forum channel.
	 *
	 * @return array{channel: string, token: string, exp: int}|null
	 */
	public static function forum(Forum $forum, ?Config $config = null): ?array
	{
		$config = $config ?: Config::get();
		$user = \XF::visitor();
		$nodeId = (int) $forum->node_id;
		if (!$config->forums || !$user->user_id || !$nodeId)
		{
			return null;
		}

		if (
			!$forum->canView()
			|| !$user->hasNodePermission($nodeId, 'viewOthers')
			|| !$user->hasNodePermission($nodeId, 'viewContent')
		)
		{
			return null;
		}

		$channel = $config->forumChannel($nodeId);
		$now = \XF::$time;
		$exp = $now + $config->subTokenTtl;
		$claims = [
			'sub' => (string) $user->user_id,
			'channel' => $channel,
			'iat' => $now,
			'exp' => $exp,
			// nothing reads presence on a forum channel: off, so a token holder cannot list who has the forum's
			// thread list open (core's "current visitors" is permission-gated)
			'override' => ['presence' => ['value' => false]],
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

	/**
	 * Subscription token for a direct-message channel, only for a CURRENT recipient (the visitor).
	 *
	 * Accepts the visitor's own ConversationUser row (what conversation_view already has as $userConv:
	 * the core loads it with ConversationUserFinder::forUser($visitor), so it proves current
	 * participation with no extra query) or a ConversationMaster, checked with the core
	 * ConversationMaster::canView() (= the visitor has a ConversationUser row, which exists exactly while
	 * the recipient_state is 'active': ConversationRecipient::_postSave).  When the Recipients relation
	 * for the visitor is already loaded, its state must also be 'active'.
	 *
	 * @param ConversationMaster|ConversationUser|mixed $conversation
	 */
	public static function dm($conversation, ?Config $config = null): ?array
	{
		$config = $config ?: Config::get();
		$user = \XF::visitor();
		$userId = (int) $user->user_id;
		if (!$config->liveDm || !$userId)
		{
			return null;
		}

		$master = null;
		if ($conversation instanceof ConversationUser)
		{
			if ((int) $conversation->owner_user_id !== $userId || !$conversation->conversation_id || !$conversation->exists())
			{
				return null;
			}
			$conversationId = (int) $conversation->conversation_id;
			// only the typing grant reads the master (canReply)
			$master = $config->typing ? $conversation->Master : null;
		}
		else if ($conversation instanceof ConversationMaster)
		{
			if (!$conversation->conversation_id || !$conversation->canView())
			{
				return null;
			}
			if ($conversation->isRelationHydrated('Recipients'))
			{
				$recipient = $conversation->Recipients[$userId] ?? null;
				if ($recipient && $recipient->recipient_state !== 'active')
				{
					return null;
				}
			}
			$conversationId = (int) $conversation->conversation_id;
			$master = $conversation;
		}
		else
		{
			return null;
		}

		$channel = $config->dmChannel($conversationId);
		$now = \XF::$time;
		$exp = $now + $config->subTokenTtl;
		$claims = [
			'sub' => (string) $userId,
			'channel' => $channel,
			'iat' => $now,
			'exp' => $exp,
		];
		$claims += self::presenceOverride($user, $config);
		if ($config->audience !== '')
		{
			$claims['aud'] = $config->audience;
		}

		return [
			'channel' => $channel,
			'token' => Jwt::hs256($claims, $config->secret),
			'exp' => $exp,
			// closed conversation or a member who may not reply (ConversationMaster::canReply): no publish grant
			// (and so no typing display)
			'typing' => ($config->typing && $master instanceof ConversationMaster && $master->canReply())
				? self::typingToken($channel, $claims, $config) : null,
		];
	}

	/**
	 * Subscription token for the shoutbox room channel (1.2.0), only for a member (the visitor) who may
	 * view the shoutbox; ShoutRepository::canView() includes the feature switch and the shout ban, so a
	 * banned member gets none.  Presence is always off on this channel (the shoutbox shows no "who is
	 * here"), whatever the presence option and the member's online-status setting say.
	 *
	 * The typing twin is a publish grant, so it goes only to members who may post shouts.
	 *
	 * Revocation: a ban unsubscribes the member at once (ShoutBan::_postSave); a client keeping this token
	 * can resubscribe (and publish typing frames) until its exp, at most Config::SUB_TOKEN_TTL_MAX seconds.
	 * Payloads are ids only and every shouts/sync re-checks the ban.
	 *
	 * @return array{channel: string, token: string, exp: int, typing: array{channel: string, token: string}|null}|null
	 */
	public static function shout(?Config $config = null): ?array
	{
		$config = $config ?: Config::get();
		$user = \XF::visitor();
		if (!$config->shoutbox || !$user->user_id || !ShoutRepository::canView($user))
		{
			return null;
		}

		$channel = $config->shoutChannel();
		$now = \XF::$time;
		$exp = $now + $config->subTokenTtl;
		$claims = [
			'sub' => (string) $user->user_id,
			'channel' => $channel,
			'iat' => $now,
			'exp' => $exp,
			'override' => ['presence' => ['value' => false]],
		];
		if ($config->audience !== '')
		{
			$claims['aud'] = $config->audience;
		}

		return [
			'channel' => $channel,
			'token' => Jwt::hs256($claims, $config->secret),
			'exp' => $exp,
			'typing' => ($config->typing && ShoutRepository::canPost($user))
				? self::typingToken($channel, $claims, $config) : null,
		];
	}
}
