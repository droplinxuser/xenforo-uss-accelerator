<?php

namespace USS\Accelerator\XF\Repository;

use USS\Accelerator\Defer;
use XF\Entity\Thread;

/**
 * DESIGN.md A2: on a public GET, run the thread view counter after the response has been flushed.
 *
 * logThreadView() is a raw INSERT ... ON DUPLICATE KEY UPDATE into xf_thread_view
 * (src/XF/Repository/ThreadRepository.php:183-194) that never touches the entities the page renders
 * from, and nothing reads it back on the next request (the hourly cron folds it into view_count).
 *
 * The read marking (markThreadReadByVisitor) stays synchronous, as in core: deferred, it committed
 * after the response, and the next request of a fast reader (an SPA click or hover warm on the
 * breadcrumb, tens of milliseconds later) could still render the thread and forum as unread.
 *
 * Only GET requests are deferred: the reply and new-thread paths are POSTs and stay synchronous, as do
 * the API, jobs and the CLI (willFlush() is false outside the public app).
 */
class ThreadRepository extends XFCP_ThreadRepository
{
	#[\Override]
	public function logThreadView(Thread $thread)
	{
		if (!self::ussAccDefer())
		{
			return parent::logThreadView($thread);
		}

		// A closure keeps the class scope: parent:: is this extension's parent.
		Defer::push(function () use ($thread): void
		{
			parent::logThreadView($thread);
		});

		return null;
	}

	private static function ussAccDefer(): bool
	{
		static $defer = null;

		if ($defer === null)
		{
			$defer = false;

			try
			{
				$options = \XF::options();
				$defer = !empty($options['ussAccEnabled'])
					&& !empty($options['ussAccDeferThreadWrites'])
					&& Defer::willFlush()
					&& \XF::app()->request()->isGet();
			}
			catch (\Throwable $e)
			{
				$defer = false;
			}
		}

		return $defer;
	}
}
