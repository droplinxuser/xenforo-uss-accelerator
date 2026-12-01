<?php

namespace USS\Accelerator\XF\Str;

use JoyPixels\Ruleset;

use function preg_match;

/**
 * DESIGN.md A5: skip the emoji regex for pure-ASCII text, and build the JoyPixels Ruleset once.
 *
 * Proof that formatEmojiToImage() returns pure-ASCII input unchanged
 * (src/XF/Str/EmojiFormatter.php:30-60, joypixels/emoji-toolkit lib/php/src/Client.php:23-24,
 * lib/php/src/Ruleset.php unicode_replace):
 *   - The callback runs only for matches of  ignoredRegexp | unicodeRegexp  with the /u modifier.
 *     ASCII is valid UTF-8, so preg_replace_callback never fails (returns null) on it.
 *   - unicodeRegexp is one non-capturing group of 54 top-level alternatives. Alternative 1 is
 *     [#*0-9]\x{FE0F}\x{20E3}? : the U+FE0F after the ASCII keycap base is mandatory. Every other
 *     alternative starts with a mandatory atom whose lowest code point is U+00A9 or higher (checked
 *     programmatically for all 54, and by brute force: no ASCII string of length 1-3 matches).
 *     So unicodeRegexp can never match inside pure-ASCII text.
 *   - ignoredRegexp matches HTML tags (<object>, <span>, <img>, ...). For such a match the callback
 *     looks strtoupper($match[0]) up in Ruleset::getUnicodeReplace() and returns $match[0]
 *     unchanged unless found. All 6,548 values of unicode_replace contain bytes >= 0x80, so an
 *     ASCII match is never found and is returned as-is.
 *   - Therefore the output equals the input for every string without a byte >= 0x80, and the
 *     preg_match('/[\x80-\xFF]/') pre-check (byte mode, no /u) is exact.
 * formatShortnameToImage(), formatShortnameToEmoji*() and the :shortname: handling are ASCII
 * conversions and are left untouched. Style 'native' already returns early in core.
 */
class EmojiFormatter extends XFCP_EmojiFormatter
{
	private static ?bool $ussAccFast = null;

	private static ?Ruleset $ussAccRuleset = null;

	#[\Override]
	public function formatEmojiToImage(string $string, array $formatOptions = []): string
	{
		if (self::ussAccFast() && !preg_match('/[\x80-\xFF]/', $string))
		{
			return $string;
		}

		return parent::formatEmojiToImage($string, $formatOptions);
	}

	/**
	 * Core builds a new Ruleset (several thousand-entry arrays) for every emoji it matches
	 * (EmojiFormatter.php:46, 303-306). The Ruleset is read-only, so one instance per request does.
	 */
	#[\Override]
	public function getRuleset()
	{
		if (!self::ussAccFast())
		{
			return parent::getRuleset();
		}

		if (self::$ussAccRuleset === null)
		{
			$ruleset = parent::getRuleset();
			if (!$ruleset instanceof Ruleset)
			{
				return $ruleset;
			}
			self::$ussAccRuleset = $ruleset;
		}

		return self::$ussAccRuleset;
	}

	private static function ussAccFast(): bool
	{
		if (self::$ussAccFast === null)
		{
			try
			{
				$options = \XF::options();
				self::$ussAccFast = !empty($options['ussAccEnabled']) && !empty($options['ussAccEmojiFastPath']);
			}
			catch (\Throwable $e)
			{
				self::$ussAccFast = false;
			}
		}

		return self::$ussAccFast;
	}
}
