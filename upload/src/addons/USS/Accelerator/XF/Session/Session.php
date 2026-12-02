<?php

namespace USS\Accelerator\XF\Session;

use XF\Pub\App as PubApp;

use function hash, intdiv, serialize;

/**
 * DESIGN.md A4: skip the session write when nothing changed.
 *
 * Core saves a member's session on every public request (Pub\App::complete, src/XF/Pub/App.php
 * 499-512: save() whenever hasData()), and save() always calls the storage
 * (src/XF/Session/Session.php:216-227). For a member the data is normally identical between
 * requests, so the write only refreshes the TTL. This extension skips it when
 *   - the session existed when it was started, under the same id (regenerate(), changeUser() and
 *     logoutUser() all get a new id through expunge() + start(), so they always write),
 *   - the serialised data is unchanged since start(), and
 *   - the last real write ("_ussW") is less than lifetime / 4 old.
 * The TTL is therefore refreshed at least every lifetime / 4 (1 h with the 4 h default): an idle
 * member's session can end up to lifetime / 4 earlier than with core.
 *
 * "_ussW" is only stamped on a session that holds data of its own (besides "_ip"): core stops saving a
 * session once hasData() is false (Pub/App.php:506), and the stamp alone must not keep an otherwise
 * empty guest session (a removed passkey challenge or registration key) alive.
 */
class Session extends XFCP_Session
{
	/** Hash of the data as loaded, or null when elision does not apply to this session. */
	protected ?string $ussAccHash = null;

	protected $ussAccStartId = null;

	#[\Override]
	public function start($ownerIp, $sessionId = null)
	{
		$result = parent::start($ownerIp, $sessionId);

		$this->ussAccHash = null;
		$this->ussAccStartId = null;

		if ($this->exists && self::ussAccIsActive())
		{
			try
			{
				$this->ussAccStartId = $this->sessionId;
				$this->ussAccHash = hash('xxh128', serialize($this->data));
			}
			catch (\Throwable $e)
			{
				$this->ussAccHash = null;
				\XF::logException($e, false, 'USS Accelerator: ');
			}
		}

		return $result;
	}

	/**
	 * Logout (DESIGN.md C2 revocation): end the member's realtime connections with code 4000.  Their
	 * other logged-in devices reconnect with fresh tokens; a tab of this browser that still holds the
	 * member's socket gets 403 from uss-acc/realtime-token and stops, so it no longer receives the
	 * member's personal-channel signals or keeps them in presence.  Sent after the response.  Only a
	 * front-end logout does this; an Admin CP logout leaves the public connections alone.
	 */
	#[\Override]
	public function logoutUser()
	{
		// read before the parent call: it clears userId
		$userId = (int) $this->get('userId');

		$result = parent::logoutUser();

		// front-end logout only: the Admin CP session (session_admin) uses this class too, and leaving
		// it does not end the member's public login
		if ($userId > 0 && \XF::app() instanceof PubApp)
		{
			// never throws (Publisher logs its own failures); options only, no query
			\USS\Accelerator\Realtime\Publisher::queueDisconnect($userId, false);
		}

		return $result;
	}

	#[\Override]
	public function save()
	{
		if ($this->ussAccHash !== null && $this->sessionId)
		{
			try
			{
				if ($this->ussAccCanSkipWrite())
				{
					return true;
				}

				$this->ussAccStamp();
			}
			catch (\Throwable $e)
			{
				\XF::logException($e, false, 'USS Accelerator: ');
			}
		}
		else if ($this->sessionId && self::ussAccIsActive())
		{
			// A new or regenerated session: stamp the write so the next request can elide.
			$this->ussAccStamp();
		}

		return parent::save();
	}

	/**
	 * Record the time of this real write, unless the session holds nothing but "_ip" and the stamp:
	 * then drop the stamp, so hasData() turns false and core stops saving the session.
	 */
	protected function ussAccStamp(): void
	{
		$data = $this->data;
		unset($data['_ip'], $data['_ussW']);

		if ($data)
		{
			$this->data['_ussW'] = \XF::$time;
		}
		else
		{
			unset($this->data['_ussW']);
		}
	}

	protected function ussAccCanSkipWrite(): bool
	{
		if (!$this->exists || $this->sessionId !== $this->ussAccStartId)
		{
			return false;
		}

		$lifetime = (int) ($this->config['lifetime'] ?? 0);
		$lastWrite = (int) ($this->data['_ussW'] ?? 0);
		if ($lifetime <= 0 || $lastWrite <= 0)
		{
			return false;
		}

		$age = \XF::$time - $lastWrite;
		if ($age < 0 || $age >= intdiv($lifetime, 4))
		{
			return false;
		}

		return hash('xxh128', serialize($this->data)) === $this->ussAccHash;
	}

	protected static function ussAccIsActive(): bool
	{
		static $active = null;

		if ($active === null)
		{
			$active = false;

			try
			{
				if (\XF::app() instanceof PubApp)
				{
					$options = \XF::options();
					$active = !empty($options['ussAccEnabled']) && !empty($options['ussAccSessionElision']);
				}
			}
			catch (\Throwable $e)
			{
				$active = false;
			}
		}

		return $active;
	}
}
