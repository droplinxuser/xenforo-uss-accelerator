<?php

namespace USS\Accelerator\XF\Template;

use USS\Accelerator\Entity\Shout;
use USS\Accelerator\RenderCache;
use XF\Entity\ConversationMessage;
use XF\Entity\Post;
use XF\Util\Arr;

use function array_diff_key, array_key_exists, array_keys, array_merge, array_replace, array_slice, count, html_entity_decode, is_array, is_scalar, is_string;

/**
 * DESIGN.md A6: post body render cache hook (and, since 1.1.0, direct message bodies in the
 * 'conversation_message' context, C2, and since 1.2.2 shout bodies in the 'uss_acc_shout' context,
 * C3). See USS\Accelerator\RenderCache for the key recipe and the list of viewer-dependent inputs.
 *
 * Side effects are captured as everything the render requested, not as the change against what was
 * already on the page: includeCss/includeJs are cleared for the render and merged back afterwards,
 * and every setPageParam() call is logged. A post rendered below another post that already pulled in
 * bb_code.less, the code block JS or a jsState flag therefore still carries them, so its entry is
 * complete on a page where that earlier post is absent (deleted, moved, other page).
 *
 * @extends \XF\Template\Templater
 */
class Templater extends XFCP_Templater
{
	/**
	 * setPageParam() calls made while a render is being recorded; null = not recording.
	 *
	 * @var array<int, array{0: string, 1: mixed}>|null
	 */
	protected ?array $ussAccPageWrites = null;

	#[\Override]
	public function fnBbCode($templater, &$escape, $bbCode, $context, $content, array $options = [], $type = 'html')
	{
		if (
			!(
				($context === 'post' && $content instanceof Post && RenderCache::postsActive())
				|| (
					$context === 'conversation_message'
					&& $content instanceof ConversationMessage
					&& RenderCache::messagesActive()
				)
				|| (
					$context === 'uss_acc_shout'
					&& $content instanceof Shout
					&& RenderCache::shoutsActive()
				)
			)
			|| $type !== 'html'
			|| !RenderCache::isEnabled()
		)
		{
			return parent::fnBbCode($templater, $escape, $bbCode, $context, $content, $options, $type);
		}

		try
		{
			$cached = RenderCache::lookup($this, $bbCode, $content, $options);
		}
		catch (\Throwable $e)
		{
			RenderCache::fail($e);
			$cached = null;
		}

		if ($cached === null)
		{
			return parent::fnBbCode($templater, $escape, $bbCode, $context, $content, $options, $type);
		}

		if ($cached['entry'] !== null)
		{
			$this->ussAccReplay($cached['entry']);
			$escape = false;

			return $cached['entry']['h'];
		}

		// Record the render in isolation. Templates never read includeCss/includeJs (only the page
		// container does, through getIncludedCss()/getIncludedJs(), after the content is rendered),
		// so clearing them for the duration does not change the output.
		$savedCss = $this->includeCss;
		$savedJs = $this->includeJs;
		$savedWrites = $this->ussAccPageWrites;
		$this->includeCss = [];
		$this->includeJs = [];
		$this->ussAccPageWrites = [];

		$sideEffects = null;
		$recorded = false;

		try
		{
			$before = $this->ussAccSnapshot();

			$html = parent::fnBbCode($templater, $escape, $bbCode, $context, $content, $options, $type);

			try
			{
				$sideEffects = $this->ussAccDiff($before);
				$recorded = true;
			}
			catch (\Throwable $e)
			{
				RenderCache::fail($e);
			}
		}
		finally
		{
			$renderWrites = $this->ussAccPageWrites ?? [];

			// Same result as core's sequential assignments: keys already present keep their
			// position, later values win, new keys are appended.
			$this->includeCss = array_replace($savedCss, $this->includeCss);
			$this->includeJs = array_replace($savedJs, $this->includeJs);
			// An enclosing recording (nested render) sees this render's writes as its own.
			$this->ussAccPageWrites = $savedWrites === null ? null : array_merge($savedWrites, $renderWrites);
		}

		if ($recorded)
		{
			try
			{
				if (is_scalar($html))
				{
					RenderCache::store($cached, (string) $html, $sideEffects);
				}
			}
			catch (\Throwable $e)
			{
				RenderCache::fail($e);
			}
		}

		return $html;
	}

	#[\Override]
	public function setPageParam($name, $value)
	{
		parent::setPageParam($name, $value);

		if ($this->ussAccPageWrites !== null)
		{
			$this->ussAccPageWrites[] = [(string) $name, $value];
		}
	}

	/**
	 * XF's dynamic default avatar for a member without one (getDefaultAvatarStyling(): letter and the
	 * colour pair derived from the username), or null when the board uses the static fallback.  Used by
	 * the realtime connection `info` claim (key `d`) so live avatars match core.  CPU only, no query.
	 *
	 * @return array{0: string, 1: string, 2: string}|null [background, colour, letter]
	 */
	public function ussAccDefaultAvatar(string $username): ?array
	{
		if ($username === '' || !$this->dynamicDefaultAvatars)
		{
			return null;
		}

		$styling = $this->getDefaultAvatarStyling($username);

		return [
			(string) $styling['bgColor'],
			(string) $styling['color'],
			html_entity_decode((string) $styling['innerContent'], ENT_QUOTES | ENT_HTML5, 'UTF-8'),
		];
	}

	/**
	 * @internal used by RenderCache for the request-wide key
	 */
	public function ussAccJsVersion(): string
	{
		return (string) $this->jsVersion;
	}

	/**
	 * State the HTML BB code render can change besides includeCss/includeJs (which fnBbCode clears
	 * for the render): inlineJs/inlineCss, page params, unique_id(), template errors.
	 */
	protected function ussAccSnapshot(): array
	{
		return [
			'ijs' => count($this->inlineJs),
			'icss' => count($this->inlineCss),
			'pp' => $this->pageParams,
			'uid' => $this->uniqueIdCounter,
			'err' => count($this->templateErrors),
		];
	}

	/**
	 * What one render requested. Called while includeCss/includeJs/ussAccPageWrites hold only this
	 * render's requests. null = the render did something a replay cannot reproduce.
	 */
	protected function ussAccDiff(array $before): ?array
	{
		if ($this->uniqueIdCounter !== $before['uid'] || count($this->templateErrors) !== $before['err'])
		{
			return null;
		}

		if (array_diff_key($before['pp'], $this->pageParams))
		{
			// A page param was removed: never seen from BB code templates, not replayable.
			return null;
		}

		// Direct pageParams writes (title, description, breadcrumbs) only show up as changes;
		// setPageParam() calls (<xf:page>, e.g. jsState.* from media embeds) are logged in full,
		// even when they re-set a value that was already there.
		$pageParams = Arr::mapDiff($this->pageParams, $before['pp']);
		if ($pageParams && !self::ussAccIsPlain($pageParams))
		{
			return null;
		}

		$pageWrites = $this->ussAccPageWrites ?? [];
		if ($pageWrites && !self::ussAccIsPlain($pageWrites))
		{
			return null;
		}

		$inlineJs = array_slice($this->inlineJs, $before['ijs']);
		$inlineCss = array_slice($this->inlineCss, $before['icss']);
		if (($inlineJs && !self::ussAccIsPlain($inlineJs)) || ($inlineCss && !self::ussAccIsPlain($inlineCss)))
		{
			return null;
		}

		// lightbox_macros::setup is the only reader of page_param('hasLb'), and it always ends with
		// <xf:page option="hasLb"> (a setPageParam() call, logged in $pageWrites). A render that did
		// not write hasLb never read it either, so its HTML fits any position (0). Otherwise remember
		// which state it was rendered in: 1 = hasLb already set, 2 = it was not.
		$wroteLb = array_key_exists('hasLb', $pageParams);
		if (!$wroteLb)
		{
			foreach ($pageWrites AS [$name])
			{
				if ($name === 'hasLb')
				{
					$wroteLb = true;
					break;
				}
			}
		}
		$lightbox = !$wroteLb ? 0 : (empty($before['pp']['hasLb']) ? 2 : 1);

		return [
			'c' => array_keys($this->includeCss),
			'j' => $this->includeJs,
			'i' => $inlineJs,
			'ic' => $inlineCss,
			'p' => $pageParams,
			'w' => $pageWrites,
			'l' => $lightbox,
		];
	}

	/**
	 * Re-apply the side effects of a cached render, exactly as the core calls would have.
	 */
	protected function ussAccReplay(array $entry): void
	{
		foreach ($entry['c'] ?? [] AS $css)
		{
			$this->includeCss[$css] = true;
		}

		foreach ($entry['j'] ?? [] AS $url => $defer)
		{
			$this->includeJs[$url] = $defer;
		}

		foreach ($entry['i'] ?? [] AS $inlineJs)
		{
			$this->inlineJs[] = $inlineJs;
		}

		foreach ($entry['ic'] ?? [] AS $inlineCss)
		{
			$this->inlineCss[] = $inlineCss;
		}

		if (!empty($entry['p']) && is_array($entry['p']))
		{
			$this->setPageParams($entry['p']);
		}

		foreach ($entry['w'] ?? [] AS $write)
		{
			if (is_array($write) && isset($write[0]) && is_string($write[0]) && array_key_exists(1, $write))
			{
				$this->setPageParam($write[0], $write[1]);
			}
		}
	}

	/**
	 * True when the value holds only scalars, nulls and arrays (safe to serialise and replay).
	 */
	protected static function ussAccIsPlain($value): bool
	{
		if (is_array($value))
		{
			foreach ($value AS $v)
			{
				if (!self::ussAccIsPlain($v))
				{
					return false;
				}
			}

			return true;
		}

		return $value === null || is_scalar($value);
	}
}
