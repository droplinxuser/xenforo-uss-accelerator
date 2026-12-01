<?php

namespace USS\Accelerator\XF\Repository;

use USS\Accelerator\Defer;
use XF\Entity\Thread;

/**
 * DESIGN.md A2: on a public GET, run the thread view counter and the read marking after the
 * response has been flushed.
 *
 * Both are raw queries that never touch the entities the page renders from:
 *   - logThreadView(): INSERT ... ON DUPLICATE KEY UPDATE into xf_thread_view
 *     (src/XF/Repository/ThreadRepository.php:183-194);
 *   - markThreadReadByVisitor() -> markThreadReadByUser(): xf_thread_read upsert, and on the last
 *     page a COUNT plus an xf_forum_read upsert in a transaction (ThreadRepository.php:251-335,
 *     ForumRepository.php:35-69).
 * Every public caller ignores the return value of markThreadReadByVisitor (Pub/Controller/
 * ThreadController.php:180, 545, 675, 747; ForumController.php:779), so the deferred call returns
 * true, the value core returns for a completed mark. Only GET requests are deferred: the reply and
 * new-thread paths are POSTs and stay synchronous, as do the API, jobs and the CLI (willFlush() is
 * false outside the public app).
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

		Defer::push(function () use ($thread): void
		{
			$this->ussAccLogThreadView($thread);
		});

		return null;
	}

	#[\Override]
	public function markThreadReadByVisitor(Thread $thread, $newRead = null)
	{
		if (!self::ussAccDefer())
		{
			return parent::markThreadReadByVisitor($thread, $newRead);
		}

		Defer::push(function () use ($thread, $newRead): void
		{
			$this->ussAccMarkThreadReadByVisitor($thread, $newRead);
		});

		return true;
	}

	private function ussAccLogThreadView(Thread $thread): void
	{
		parent::logThreadView($thread);
	}

	private function ussAccMarkThreadReadByVisitor(Thread $thread, $newRead): void
	{
		parent::markThreadReadByVisitor($thread, $newRead);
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
