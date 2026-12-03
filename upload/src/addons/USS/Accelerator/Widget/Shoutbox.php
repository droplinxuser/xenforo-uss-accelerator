<?php

namespace USS\Accelerator\Widget;

use USS\Accelerator\Repository\ShoutBanRepository;
use USS\Accelerator\Repository\ShoutRepository;
use XF\Http\Request;
use XF\Widget\AbstractWidget;

use function max, min;

/**
 * Widget definition uss_acc_shoutbox: the shoutbox in any widget position or page node
 * (<xf:widget key="…" />).  Option `height` in pixels: 0 = the style default, otherwise 200-1200.
 *
 * Renders nothing when the feature is off or the visitor has no `view` permission, and nothing on the
 * full shoutbox page (one shoutbox per page: ids and handlers are never duplicated).  A shout-banned
 * member sees the ban notice instead.
 */
class Shoutbox extends AbstractWidget
{
	private const int MIN_HEIGHT = 200;
	private const int MAX_HEIGHT = 1200;

	protected $defaultOptions = [
		'height' => 420,
	];

	#[\Override]
	public function render()
	{
		if (!ShoutRepository::isEnabled() || ShoutRepository::$pageView)
		{
			return '';
		}

		$visitor = \XF::visitor();
		if (!$visitor->hasPermission('ussAccShoutbox', 'view'))
		{
			return '';
		}

		$banEnd = $visitor->user_id
			? $this->repository(ShoutBanRepository::class)->getActiveBanEnd((int) $visitor->user_id)
			: null;

		return $this->renderer('uss_acc_shoutbox_widget', [
			'title' => $this->getTitle() ?: \XF::phrase('uss_acc_shoutbox'),
			'params' => $banEnd === null ? $this->repository(ShoutRepository::class)->getViewParams('widget') : null,
			'banEnd' => $banEnd,
			'height' => self::clampHeight((int) ($this->options['height'] ?? 0)),
		]);
	}

	#[\Override]
	public function verifyOptions(Request $request, array &$options, &$error = null)
	{
		$options = $request->filter([
			'height' => 'uint',
		]);
		$options['height'] = self::clampHeight($options['height']);

		return true;
	}

	#[\Override]
	public function getOptionsTemplate()
	{
		return 'admin:widget_def_options_uss_acc_shoutbox';
	}

	private static function clampHeight(int $height): int
	{
		return $height <= 0 ? 0 : max(self::MIN_HEIGHT, min(self::MAX_HEIGHT, $height));
	}
}
