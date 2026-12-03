<?php

namespace USS\Accelerator\Report;

use USS\Accelerator\Entity\Shout;
use XF\Entity\Report;
use XF\Mvc\Entity\Entity;
use XF\Report\AbstractHandler;

/**
 * Reports on shouts.  The report keeps a snapshot (content_info) because shouts are purged after a short
 * time; the report centre renders that snapshot (template report_content_uss_acc_shout).
 *
 * Visibility reads the permissions directly, not Shout::canView(): moderators keep handling reports while
 * the feature is switched off or while they are themselves shout-banned.
 *
 * @extends AbstractHandler<Shout>
 */
class ShoutHandler extends AbstractHandler
{
	#[\Override]
	protected function canViewContent(Report $report)
	{
		return \XF::visitor()->hasPermission('ussAccShoutbox', 'view');
	}

	#[\Override]
	protected function canActionContent(Report $report)
	{
		$visitor = \XF::visitor();

		return $visitor->hasPermission('ussAccShoutbox', 'editAny')
			|| $visitor->hasPermission('ussAccShoutbox', 'deleteAny')
			|| $visitor->hasPermission('ussAccShoutbox', 'ban');
	}

	/**
	 * @param Shout $content
	 */
	#[\Override]
	public function setupReportEntityContent(Report $report, Entity $content)
	{
		$report->content_user_id = $content->user_id;
		$report->content_info = [
			'message' => $content->getValue('message'),
			'shout_id' => $content->shout_id,
			'shout_date' => $content->shout_date,
			'user' => [
				'user_id' => $content->user_id,
				'username' => $content->username,
			],
		];
	}

	#[\Override]
	public function getContentTitle(Report $report)
	{
		return \XF::phrase('uss_acc_shout_by_x', [
			'username' => $report->content_info['user']['username'] ?? '',
		]);
	}

	#[\Override]
	public function getContentMessage(Report $report)
	{
		return (string) ($report->content_info['message'] ?? '');
	}

	#[\Override]
	public function getContentLink(Report $report)
	{
		return \XF::app()->router('public')->buildLink('canonical:shouts') . '#shout-' . $report->content_id;
	}

	#[\Override]
	public function getEntityWith()
	{
		return ['User'];
	}
}
