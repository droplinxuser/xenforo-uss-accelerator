<?php

namespace USS\Accelerator\Listener;

use USS\Accelerator\Realtime\Config;
use USS\Accelerator\Realtime\Publisher;
use USS\Accelerator\Realtime\Tokens;
use XF\Container;
use XF\Entity\Forum;
use XF\Entity\Thread;
use XF\Entity\UserAlert;
use XF\Mvc\Entity\Entity;
use XF\Template\Templater;

/**
 * Feature C listeners.
 *
 * templater_setup (App.php:2237, args (\XF\Container $container, \XF\Template\Templater &$templater))
 * registers four template functions.  Templater::func() calls them as fn($templater, &$escape, ...$args)
 * (Templater.php:1213-1243).  All are only reached from template code that is already wrapped in
 * <xf:if is="$xf.visitor.user_id ..."> so guest output never contains a token.
 */
class Realtime
{
	public static function templaterSetup(Container $container, Templater &$templater)
	{
		$templater->addFunction('uss_acc_rt_config', [self::class, 'fnConfig']);
		$templater->addFunction('uss_acc_rt_thread_token', [self::class, 'fnThreadToken']);
		$templater->addFunction('uss_acc_rt_forum_token', [self::class, 'fnForumToken']);
		$templater->addFunction('uss_acc_rt_dm_token', [self::class, 'fnDmToken']);
	}

	/**
	 * entity_post_save, hint XF\Entity\UserAlert (code_events.xml: fn(\XF\Mvc\Entity\Entity $entity)).
	 * A new unviewed alert: queue the `counts` publish for its receiver with its id (`alert_id`), so the
	 * leader tab knows a toast is due.  The only place new alerts are counted (every UserAlert insert,
	 * whether or not it came through UserAlertRepository::insertAlert()).
	 */
	public static function alertPostSave(Entity $entity)
	{
		try
		{
			if (!($entity instanceof UserAlert) || !$entity->isInsert() || $entity->view_date)
			{
				return;
			}

			$config = Config::get();
			if (!$config->canPublish())
			{
				return;
			}

			Publisher::queueCounts((int) $entity->alerted_user_id, (int) $entity->alert_id);
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
		}
	}

	/**
	 * {{ uss_acc_rt_config()|raw }} inside XF.extendObject(true, XF.config, {...}) of helper_js_global.
	 * Returns a JS object literal (JSON), or 'null' when the feature is off or the visitor is a guest.
	 */
	public static function fnConfig($templater, &$escape)
	{
		$escape = false;

		try
		{
			$visitor = \XF::visitor();
			$config = Config::get();
			if (!$visitor->user_id || !$config->enabled)
			{
				return 'null';
			}

			$conn = Tokens::connection($visitor, $config);
			if (!$conn)
			{
				return 'null';
			}

			/** @var Templater $templater */
			$language = $templater->getLanguage();
			$data = [
				'ws' => $config->wsUrl,
				'uid' => (int) $visitor->user_id,
				'ch' => $config->personalChannel((int) $visitor->user_id),
				'tok' => $conn['token'],
				'exp' => $conn['exp'],
				'now' => \XF::$time,
				'tokenUrl' => $templater->getRouter()->buildLink('uss-acc/realtime-token'),
				'ts' => $language ? (string) $language['thousands_separator'] : ',',
				// C2 (1.1.0): what the live client may do; all from options, no query
				'live' => [
					'threads' => $config->liveThreads,
					'dm' => $config->liveDm,
					'seen' => $config->dmSeen,
					'typing' => $config->typing,
					// typing frames go to '<tns>:thread_N' / '<tns>:dm_N', never to the main channels
					'tns' => $config->typing ? $config->typingNamespace() : '',
					'presence' => $config->presence,
					'perMin' => $config->fetchPerMinute,
					'postUrl' => $templater->getRouter()->buildLink('uss-acc/live/post'),
					'dmUrl' => $templater->getRouter()->buildLink('uss-acc/live/dm-message'),
				],
			];

			// JSON_HEX_* keep '</script>' and quotes harmless inside the inline <script>.
			return json_encode(
				$data,
				JSON_UNESCAPED_SLASHES | JSON_HEX_TAG | JSON_HEX_AMP | JSON_HEX_APOS | JSON_HEX_QUOT
			) ?: 'null';
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');

			return 'null';
		}
	}

	/**
	 * <xf:set var="$x" value="{{ uss_acc_rt_thread_token($thread) }}" /> in thread_view.
	 * Returns ['channel' => ..., 'token' => ..., 'exp' => ...] or [] (no permission / feature off / guest).
	 */
	public static function fnThreadToken($templater, &$escape, $thread = null)
	{
		$escape = false;

		try
		{
			if (!($thread instanceof Thread))
			{
				return [];
			}

			$sub = Tokens::thread($thread);
			if (!$sub)
			{
				return [];
			}

			return [
				'channel' => $sub['channel'],
				'token' => $sub['token'],
				'exp' => $sub['exp'],
				'typing' => $sub['typing'] ?? null,
			];
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');

			return [];
		}
	}

	/**
	 * <xf:set var="$x" value="{{ uss_acc_rt_forum_token($forum) }}" /> in forum_view (1.2.5, live forum
	 * activity).  Returns ['channel' => ..., 'token' => ..., 'exp' => ...] or [] (no permission / feature
	 * off / guest).  See Tokens::forum().
	 */
	public static function fnForumToken($templater, &$escape, $forum = null)
	{
		$escape = false;

		try
		{
			if (!($forum instanceof Forum))
			{
				return [];
			}

			$sub = Tokens::forum($forum);
			if (!$sub)
			{
				return [];
			}

			return [
				'channel' => $sub['channel'],
				'token' => $sub['token'],
				'exp' => $sub['exp'],
			];
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');

			return [];
		}
	}

	/**
	 * <xf:set var="$x" value="{{ uss_acc_rt_dm_token($userConv) }}" /> in conversation_view (or with a
	 * ConversationMaster).  Returns ['channel', 'token', 'exp'] or [] (not a current recipient / feature
	 * off / guest).  See Tokens::dm().
	 */
	public static function fnDmToken($templater, &$escape, $conversation = null)
	{
		$escape = false;

		try
		{
			$sub = Tokens::dm($conversation);
			if (!$sub)
			{
				return [];
			}

			return [
				'channel' => $sub['channel'],
				'token' => $sub['token'],
				'exp' => $sub['exp'],
				'typing' => $sub['typing'] ?? null,
			];
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');

			return [];
		}
	}
}
