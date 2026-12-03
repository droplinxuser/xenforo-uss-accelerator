<?php

namespace USS\Accelerator\Listener;

use USS\Accelerator\Service\Shout\PreparerService;
use XF\BbCode\RuleSet;
use XF\Service\User\ContentChangeService;
use XF\Service\User\DeleteCleanUpService;

use function array_keys, in_array;

/**
 * Native shoutbox listeners (1.2.0).  None of them runs on the default path: bb_code_rules is hinted
 * with the shout context, and the other two only fire inside XF's user rename / merge / delete services.
 */
class Shoutbox
{
	/**
	 * bb_code_rules, hint uss_acc_shout (SubContainer/BbCode.php fires it with the context part before
	 * ':' as hint): rendering a shout knows only PreparerService::ALLOWED_TAGS, so a row with any other
	 * tag (imported, or written before a rule change) shows it as plain text.
	 *
	 * The prepare sub-context ('uss_acc_shout:prepare') keeps the full tag list: the preparer must see
	 * every tag to strip it (LimitTags) instead of storing it as literal text.
	 */
	public static function bbCodeRules(RuleSet $ruleSet, $context, $subContext)
	{
		if ($subContext === 'prepare')
		{
			return;
		}

		foreach (array_keys($ruleSet->getTags()) AS $tag)
		{
			if (!in_array($tag, PreparerService::ALLOWED_TAGS, true))
			{
				$ruleSet->removeTag($tag);
			}
		}
	}

	/**
	 * user_content_change_init (rename, merge, delete): shout authors follow the member; the banning
	 * moderator of a shout ban too.  A ban row's user_id is its primary key and is not moved on a merge
	 * (it could collide): the merged-away member is deleted and userDeleteCleanInit removes its row.
	 */
	public static function userContentChangeInit(ContentChangeService $changeService, array &$updates)
	{
		$updates['xf_uss_acc_shout'] = ['user_id', 'username'];
		$updates['xf_uss_acc_shout_ban'] = ['ban_user_id'];
	}

	/**
	 * user_delete_clean_init: a deleted member's shout ban goes with them.  The ban registry heals at the
	 * next purge cron run.
	 */
	public static function userDeleteCleanInit(DeleteCleanUpService $deleteService, array &$deletes)
	{
		$deletes['xf_uss_acc_shout_ban'] = 'user_id = ?';
	}
}
