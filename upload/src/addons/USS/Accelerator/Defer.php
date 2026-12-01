<?php

namespace USS\Accelerator;

use XF\Http\Response;
use XF\Pub\App as PubApp;

use function function_exists, is_string;

/**
 * Post-response work queue (DESIGN.md A1).
 *
 * Lifecycle of a public FPM request with the early flush on:
 *   1. Code anywhere in the request calls push(); the closure lands in self::$queue.
 *   2. The app_pub_complete listener calls arm(). app_pub_complete fires from Pub\App::complete()
 *      after the session save (src/XF/Pub/App.php:499-524), i.e. after the dispatcher has already
 *      drained XF's own run-once queue before render (src/XF/Mvc/Dispatcher.php:157-164).
 *   3. arm() appends one closure to XF's run-once queue with \XF::runLater(). Nothing drains that
 *      queue again until the shutdown function registered in XF::startSystem() (src/XF.php:637),
 *      which runs after \XF::runApp() has sent the response (src/XF.php:900).
 *   4. At shutdown the closure calls fastcgi_finish_request() (the client gets the complete
 *      response and the connection is closed) and then drains self::$queue.
 *
 * Everywhere else (CLI, jobs, admin, API, no FPM, debug mode, options off) push() hands the closure
 * to \XF::runOnce() / \XF::runLater(), which keeps core semantics: XF drains that queue after each
 * job and at shutdown, after any service transaction has committed.
 */
final class Defer
{
	/**
	 * Closures queued for after the flush. Keyed pushes use "k<key>" so a key never collides with
	 * an auto-increment index.
	 *
	 * @var array<int|string, \Closure>
	 */
	private static array $queue = [];

	private static ?bool $willFlush = null;

	/**
	 * Set by the dispatcher_pre_dispatch listener. Only XF\App::run() creates the dispatcher
	 * (src/XF/App.php:2834-2846), and only run() reaches complete() and app_pub_complete, where
	 * arm() runs. job.php, unfurl.php and the other entry scripts that set up XF\Pub\App without
	 * run() never set it, so their pushes keep core semantics.
	 */
	private static bool $dispatching = false;

	private static bool $armed = false;

	private static bool $shutdownRegistered = false;

	private static bool $draining = false;

	/** True once the final drain has finished: later pushes run immediately. */
	private static bool $finished = false;

	/**
	 * Queue $fn to run after the response is flushed. With $key, a later push with the same key
	 * replaces it (and moves it to the end of the queue, like \XF::runOnce()).
	 */
	public static function push(\Closure $fn, ?string $key = null): void
	{
		if (!self::willFlush())
		{
			if ($key !== null)
			{
				\XF::runOnce($key, $fn);
			}
			else
			{
				\XF::runLater($fn);
			}

			return;
		}

		if (self::$finished)
		{
			// The post-flush drain has already completed (a closure pushed from another shutdown
			// function): there is nothing left to wait for, so run it now.
			self::runOne($fn);

			return;
		}

		if ($key !== null)
		{
			$queueKey = 'k' . $key;
			unset(self::$queue[$queueKey]);
			self::$queue[$queueKey] = $fn;
		}
		else
		{
			self::$queue[] = $fn;
		}

		if (!self::$shutdownRegistered)
		{
			self::$shutdownRegistered = true;
			// Registered after XF's own shutdown functions, so it runs after them. It only has work
			// to do when arm() never ran (an exit or fatal error before app_pub_complete).
			register_shutdown_function([self::class, 'shutdown']);
		}
	}

	/**
	 * True when push() will really run after fastcgi_finish_request(): a public request that went
	 * through the dispatcher (index.php, so app_pub_complete will fire), FPM SAPI, not debug mode,
	 * ussAccEnabled and ussAccEarlyFlush on. Memoised once the dispatcher has started.
	 */
	public static function willFlush(): bool
	{
		if (!self::$dispatching)
		{
			// Not memoised: the answer can still change once the dispatcher starts.
			return false;
		}

		if (self::$willFlush !== null)
		{
			return self::$willFlush;
		}

		$willFlush = false;

		try
		{
			if (
				!\XF::$debugMode
				&& function_exists('fastcgi_finish_request')
				&& \XF::app() instanceof PubApp
			)
			{
				$options = \XF::options();
				$willFlush = !empty($options['ussAccEnabled']) && !empty($options['ussAccEarlyFlush']);
			}
		}
		catch (\Throwable $e)
		{
			$willFlush = false;
		}

		self::$willFlush = $willFlush;

		return $willFlush;
	}

	/**
	 * Called by the dispatcher_pre_dispatch listener only.
	 */
	public static function markDispatching(): void
	{
		self::$dispatching = true;
	}

	/**
	 * Called by the app_pub_complete listener only.
	 */
	public static function arm(PubApp $app, Response $response): void
	{
		if (self::$armed || !self::willFlush())
		{
			return;
		}

		self::$armed = true;

		// Never cut a file or stream response short: those bodies are written by
		// ResponseFile/ResponseStream::output() during send().
		$canFlush = is_string($response->body());

		\XF::runLater(static function () use ($canFlush): void
		{
			if (!self::$queue)
			{
				// Nothing was deferred: leave the request exactly as core would end it.
				self::$finished = true;

				return;
			}

			if ($canFlush)
			{
				fastcgi_finish_request();
			}

			self::drain();
		});
	}

	/**
	 * Run the queue until it is empty (at most 5 passes, like \XF::triggerRunOnce()).
	 */
	public static function drain(): void
	{
		if (self::$draining)
		{
			return;
		}

		self::$draining = true;

		try
		{
			$pass = 0;
			while (self::$queue && $pass < 5)
			{
				$queue = self::$queue;
				self::$queue = [];

				foreach ($queue AS $fn)
				{
					self::runOne($fn);
				}

				$pass++;
			}
		}
		finally
		{
			self::$draining = false;
			self::$finished = true;
		}
	}

	/**
	 * Safety net registered on the first push: drains anything arm() did not get to.
	 *
	 * @internal
	 */
	public static function shutdown(): void
	{
		if (self::$queue)
		{
			self::drain();
		}
	}

	private static function runOne(\Closure $fn): void
	{
		try
		{
			$fn();
		}
		catch (\Throwable $e)
		{
			// Roll back: a deferred write that failed inside a transaction must not leave it open
			// for the closures that follow (core's triggerRunOnce does the same, src/XF.php:699-701).
			\XF::logException($e, true, 'USS Accelerator: ');
		}
	}
}
