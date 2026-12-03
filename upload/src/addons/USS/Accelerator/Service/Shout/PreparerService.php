<?php

namespace USS\Accelerator\Service\Shout;

use USS\Accelerator\Entity\Shout;
use XF\App;
use XF\Entity\User;
use XF\Service\Message\PreparerService AS MessagePreparerService;
use XF\Spam\ContentChecker;

use function array_diff, array_keys, array_values, trim;

/**
 * Shout message preparation: XF's message preparer (length, image count, mentions, empty check) with a
 * small, fixed BB code subset.
 *
 * Two layers keep shouts to ALLOWED_TAGS (DESIGN.md C3, security H5):
 *   1. here, at save: every other tag known to the prepare rule set is stripped (children kept, core
 *      LimitTags), and autolink runs with page titles, rich previews (unfurl), embed resolvers and media
 *      auto-embed all off, so a shout never makes the server fetch a remote URL;
 *   2. at render: Listener\Shoutbox::bbCodeRules removes every other tag from the 'uss_acc_shout' rule
 *      set, so imported or foreign rows show disallowed tags as plain text.
 * The render listener leaves the prepare sub-context ('uss_acc_shout:prepare') alone, so layer 1 sees the
 * full tag list and can strip it.
 *
 * No markdown and no structured text: shouts are short and `*` / `_` stay literal.
 */
class PreparerService extends MessagePreparerService
{
	public const array ALLOWED_TAGS = ['b', 'i', 'u', 's', 'url', 'img', 'user'];

	public function __construct(App $app, Shout $shout)
	{
		parent::__construct($app, 'uss_acc_shout', $shout);
	}

	#[\Override]
	protected function setup()
	{
		parent::setup();

		$this->setConstraint('maxLength', (int) ($this->app->options()->ussAccShoutboxMaxLength ?? 280));
		$this->setConstraint('maxImages', 3);
		// media tags are stripped anyway (not in ALLOWED_TAGS); 0 = no separate media limit
		$this->setConstraint('maxMedia', 0);
	}

	#[\Override]
	protected function getBbCodeProcessor()
	{
		$bbCode = $this->app->bbCode();

		$processor = $bbCode->processor();
		$processor->addProcessorAction('usage', $bbCode->processorAction('usage'));
		$processor->addProcessorAction('mentions', $bbCode->processorAction('mentions'));
		// embedSites: only read for media auto-embed (off here); an explicit list skips the factory's
		// active media site query on every shout
		$processor->addProcessorAction('autolink', $bbCode->processorAction('autolink', [
			'autoEmbed' => false,
			'embedSites' => [],
			'urlToPageTitle' => false,
			'urlToRichPreview' => false,
			'urlToEmbedResolver' => false,
		]));
		$processor->addProcessorAction('shortToEmoji', $bbCode->processorAction('shortToEmoji'));

		$limit = $bbCode->processorAction('limit');
		$tags = array_keys($bbCode->rules($this->context . ':prepare')->getTags());
		$limit->disableTag(array_values(array_diff($tags, self::ALLOWED_TAGS)));
		$limit->setStripDisabled(true);
		$processor->addProcessorAction('limit', $limit);

		return $processor;
	}

	/**
	 * Prepare $message for $shout: trimmed, processed, validated.  Errors are pushed onto the entity
	 * (field 'message'), so the service's validate() reports them.
	 */
	public function prepareInto(Shout $shout, string $message): bool
	{
		$shout->message = trim($this->prepare(trim($message)));

		return $this->pushEntityErrorIfInvalid($shout);
	}

	/**
	 * Core content spam check for members who still need one (User::isSpamCheckRequired()).  A shout
	 * cannot wait in a moderation queue, so "moderated" refuses it like "denied".  Returns the checker
	 * when a check ran, so the caller can store its parameters once the shout has an id.
	 */
	public function checkShoutForSpam(User $user, Shout $shout): ?ContentChecker
	{
		if (!$user->isSpamCheckRequired())
		{
			return null;
		}

		$checker = $this->app->spam()->contentChecker();
		$checker->check($user, (string) $shout->getValue('message'), [
			'content_type' => 'uss_acc_shout',
			'content_id' => $shout->shout_id,
		]);

		$decision = $checker->getFinalDecision();
		if ($decision === 'denied' || $decision === 'moderated')
		{
			$checker->logSpamTrigger('uss_acc_shout', $shout->shout_id ?: null);
			$shout->error(\XF::phrase('your_content_cannot_be_submitted_try_later'));
		}

		return $checker;
	}
}
