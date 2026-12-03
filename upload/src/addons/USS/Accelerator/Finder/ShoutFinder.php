<?php

namespace USS\Accelerator\Finder;

use USS\Accelerator\Entity\Shout;
use XF\Entity\User;
use XF\Mvc\Entity\AbstractCollection;
use XF\Mvc\Entity\Finder;

use function array_keys, array_map;

/**
 * @method AbstractCollection<Shout> fetch(?int $limit = null, ?int $offset = null)
 * @method Shout|null fetchOne(?int $offset = null)
 * @extends Finder<Shout>
 */
class ShoutFinder extends Finder
{
	/**
	 * Ids rise with time (inserts use \XF::$time and the importer fills an empty table in date order),
	 * so the primary key is the time order and needs no extra index.
	 */
	public function newestFirst(): static
	{
		$this->order('shout_id', 'DESC');

		return $this;
	}

	/**
	 * Leave out members the viewer ignores.  The visitor row is loaded with its Profile
	 * (UserRepository::getVisitor), so this reads no extra row; guests ignore nobody.
	 */
	public function notIgnored(User $user): static
	{
		if (!$user->user_id)
		{
			return $this;
		}

		$ignored = $user->Profile->ignored ?? [];
		if ($ignored)
		{
			$this->where('user_id', '<>', array_map('intval', array_keys($ignored)));
		}

		return $this;
	}

	/**
	 * The author and the visitor's own reaction in the same query (the 'full' alias).
	 */
	public function forViewer(): static
	{
		$this->with('full');

		return $this;
	}
}
