<?php

namespace USS\Accelerator\Entity;

use USS\Accelerator\Repository\ShoutRepository;
use XF\BbCode\RenderableContentInterface;
use XF\Entity\LinkableInterface;
use XF\Entity\ReactionContent;
use XF\Entity\ReactionTrait;
use XF\Entity\User;
use XF\Mvc\Entity\AbstractCollection;
use XF\Mvc\Entity\Entity;
use XF\Mvc\Entity\Structure;
use XF\Repository\ReactionRepository;
use XF\Repository\UserAlertRepository;

use function crc32, json_encode;

/**
 * One shout of the native shoutbox (1.2.0, DESIGN.md C3).  One public room: there is no room column
 * (ShoutRepository::ROOM_ID only names the realtime channel).
 *
 * `ver` is a content hash (crc32) of everything a viewer sees change after posting: the message, its edit
 * time and the reaction caches.  Clients mirror the server window as {id -> ver} and every sync reply
 * carries the full window index, so any difference (an edit, a reaction, a lost signal) heals with one
 * sync; a hash, unlike a counter, cannot lose one of two concurrent updates.
 *
 * Deletes are hard.  A moderator acting on someone else's shout is written to XF's moderator log through
 * the entity option `log_moderator` (the ModeratorLog handler skips a member's own shouts).
 *
 * COLUMNS
 * @property int|null $shout_id
 * @property int $user_id
 * @property string $username
 * @property int $shout_date
 * @property string $message
 * @property int $edit_date
 * @property int $ver
 * @property int $reaction_score
 * @property array|null $reactions_
 * @property array|null $reaction_users_
 *
 * GETTERS
 * @property mixed $reactions
 * @property mixed $reaction_users
 *
 * RELATIONS
 * @property-read User|null $User
 * @property-read AbstractCollection<ReactionContent> $Reactions
 */
class Shout extends Entity implements LinkableInterface, RenderableContentInterface
{
	use ReactionTrait;

	public function canView(&$error = null): bool
	{
		return ShoutRepository::canView(\XF::visitor());
	}

	public function isOwn(): bool
	{
		$userId = (int) \XF::visitor()->user_id;

		return $this->user_id && $userId && $this->user_id == $userId;
	}

	public function canEdit(&$error = null): bool
	{
		$visitor = \XF::visitor();
		if (!$visitor->user_id || !$this->canView($error))
		{
			return false;
		}

		if ($visitor->hasPermission('ussAccShoutbox', 'editAny'))
		{
			return true;
		}

		return $this->isOwn()
			&& $visitor->hasPermission('ussAccShoutbox', 'editOwn')
			&& $this->isInEditWindow();
	}

	public function canDelete(&$error = null): bool
	{
		$visitor = \XF::visitor();
		if (!$visitor->user_id || !$this->canView($error))
		{
			return false;
		}

		if ($visitor->hasPermission('ussAccShoutbox', 'deleteAny'))
		{
			return true;
		}

		return $this->isOwn()
			&& $visitor->hasPermission('ussAccShoutbox', 'deleteOwn')
			&& $this->isInEditWindow();
	}

	/**
	 * ReactionTrait / ReactionPlugin: members only, never on an own shout.
	 */
	public function canReact(&$error = null): bool
	{
		$visitor = \XF::visitor();
		if (!$visitor->user_id || !$this->canView($error))
		{
			return false;
		}

		if ($this->isOwn())
		{
			$error = \XF::phraseDeferred('reacting_to_your_own_content_is_considered_cheating');

			return false;
		}

		return $visitor->hasPermission('ussAccShoutbox', 'react');
	}

	/**
	 * Core rule (general.report through User::canReport()); a member never reports their own shout.
	 */
	public function canReport(&$error = null, ?User $asUser = null): bool
	{
		$asUser = $asUser ?: \XF::visitor();
		if (!$asUser->user_id || ($this->user_id && $this->user_id == $asUser->user_id))
		{
			return false;
		}

		return $asUser->canReport($error);
	}

	/**
	 * Shoutbox ban from a shout.  Admins, moderators and staff cannot be banned (the core rule of
	 * User::canBan()), so a moderator can never lock another moderator out.
	 */
	public function canBan(&$error = null): bool
	{
		$visitor = \XF::visitor();
		if (!$visitor->user_id
			|| !ShoutRepository::isEnabled()
			|| !$visitor->hasPermission('ussAccShoutbox', 'ban')
			|| $this->isOwn()
		)
		{
			return false;
		}

		$user = $this->User;
		if (!$user)
		{
			return false;
		}

		return !($user->is_admin || $user->is_moderator || $user->is_staff);
	}

	/**
	 * The reply (mention) action fills the visitor's own composer, so it needs the post permission.
	 */
	public function canMention(): bool
	{
		return ShoutRepository::canPost(\XF::visitor());
	}

	/**
	 * Own edits and deletes: ussAccShoutboxEditWindow minutes after posting (0 = no limit).
	 */
	public function isInEditWindow(): bool
	{
		$minutes = (int) (\XF::options()->ussAccShoutboxEditWindow ?? 0);

		return $minutes <= 0 || (\XF::$time - $this->shout_date) < $minutes * 60;
	}

	/**
	 * 'Y-m-d' of the shout in the visitor's timezone: day pills and grouping (ShoutRepository::decorate()).
	 */
	public function getDayKey(): string
	{
		return \XF::language()->date($this->shout_date, 'Y-m-d');
	}

	/**
	 * allowUnfurl is off: a shout typed as [URL unfurl="true"]…[/URL] keeps that option through the
	 * preparer (the url tag is allowed), and with the core default (urlToRichPreview) the renderer would
	 * look the URL up and queue an unfurl, i.e. make the server fetch a remote page for a shout.
	 */
	#[\Override]
	public function getBbCodeRenderOptions($context, $type)
	{
		return [
			'entity' => $this,
			'user' => $this->User,
			'attachments' => [],
			'viewAttachments' => false,
			'unfurls' => [],
			'allowUnfurl' => false,
		];
	}

	/**
	 * There is no per-shout page: the link opens the shoutbox page at the shout's anchor (rendered only
	 * while the shout is in the window).
	 */
	#[\Override]
	public function getContentUrl(bool $canonical = false, array $extraParams = [], $hash = null)
	{
		$route = ($canonical ? 'canonical:' : '') . 'shouts';

		return $this->app()->router('public')->buildLink($route, null, $extraParams) . '#shout-' . $this->shout_id;
	}

	#[\Override]
	public function getContentPublicRoute()
	{
		return 'shouts';
	}

	#[\Override]
	public function getContentTitle(string $context = '')
	{
		return \XF::phrase('uss_acc_shout_by_x', ['username' => $this->username]);
	}

	#[\Override]
	protected function _preSave()
	{
		if ($this->isUpdate() && $this->isChanged('message'))
		{
			$this->edit_date = \XF::$time;
		}

		// raw values (not the censoring / reaction-cache getters), so the hash only follows stored data
		$this->ver = crc32((string) json_encode([
			$this->getValue('message'),
			$this->edit_date,
			$this->reaction_score,
			$this->getValue('reactions'),
			$this->getValue('reaction_users'),
		]));
	}

	#[\Override]
	protected function _postSave()
	{
		if ($this->isUpdate() && $this->getOption('log_moderator'))
		{
			$this->app()->logger()->logModeratorChanges('uss_acc_shout', $this);
		}

		$id = (int) $this->shout_id;
		if ($this->isInsert())
		{
			ShoutRepository::bumpRev();
			ShoutRepository::publish('shout:' . $id, ['t' => 'shout', 'id' => $id, 'u' => (int) $this->user_id]);
		}
		else if ($this->isChanged('ver'))
		{
			ShoutRepository::bumpRev();
			ShoutRepository::publish('shout_up:' . $id, ['t' => 'shout_up', 'id' => $id, 'v' => (int) $this->ver]);
		}
	}

	#[\Override]
	protected function _postDelete()
	{
		$id = (int) $this->shout_id;

		// reactions on shouts are never counted (Reaction\ShoutHandler::reactionsCounted())
		$this->repository(ReactionRepository::class)->fastDeleteReactions('uss_acc_shout', $id, false);
		$this->repository(UserAlertRepository::class)->fastDeleteAlertsForContent('uss_acc_shout', $id);

		if ($this->getOption('log_moderator'))
		{
			$this->app()->logger()->logModeratorAction('uss_acc_shout', $this, 'delete_hard');
		}

		ShoutRepository::bumpRev();
		ShoutRepository::publish('shout_del:' . $id, ['t' => 'shout_del', 'id' => $id]);
	}

	#[\Override]
	public static function getStructure(Structure $structure)
	{
		$structure->table = 'xf_uss_acc_shout';
		$structure->shortName = 'USS\Accelerator:Shout';
		$structure->contentType = 'uss_acc_shout';
		$structure->primaryKey = 'shout_id';
		$structure->columns = [
			'shout_id' => ['type' => self::UINT, 'autoIncrement' => true, 'nullable' => true],
			'user_id' => ['type' => self::UINT, 'required' => true],
			'username' => ['type' => self::STR, 'maxLength' => 50,
				'required' => 'please_enter_valid_name',
			],
			'shout_date' => ['type' => self::UINT, 'default' => \XF::$time],
			'message' => ['type' => self::STR,
				'required' => 'please_enter_valid_message',
				'censor' => true,
			],
			'edit_date' => ['type' => self::UINT, 'default' => 0],
			'ver' => ['type' => self::UINT, 'default' => 0],
		];
		$structure->relations = [
			'User' => [
				'entity' => 'XF:User',
				'type' => self::TO_ONE,
				'conditions' => 'user_id',
				'primary' => true,
			],
		];
		$structure->defaultWith = ['User'];
		$structure->options = [
			'log_moderator' => true,
		];
		$structure->withAliases = [
			'full' => [
				'User',
				function ()
				{
					$userId = \XF::visitor()->user_id;

					return $userId ? 'Reactions|' . $userId : null;
				},
			],
		];

		static::addReactableStructureElements($structure);

		return $structure;
	}
}
