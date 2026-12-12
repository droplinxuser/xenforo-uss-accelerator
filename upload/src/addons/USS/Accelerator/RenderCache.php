<?php

namespace USS\Accelerator;

use Psr\Cache\CacheItemInterface;
use Symfony\Component\Cache\Adapter\AdapterInterface;
use USS\Accelerator\Entity\Shout;
use USS\Accelerator\XF\Template\Templater as AccTemplater;
use XF\Entity\ConversationMessage;
use XF\Entity\Post;
use XF\Mvc\Entity\Entity;
use XF\Mvc\Reply\AbstractReply;
use XF\Mvc\Reply\View;
use XF\Pub\App as PubApp;

use function array_flip, array_intersect_key, array_keys, array_unique, array_values, count, explode, get_class, hash, is_array, is_bool, is_float, is_int, is_iterable, is_string, json_encode, ksort, microtime, preg_match_all, random_int, sha1, sort, strlen, strpos, strtolower, substr, trim;

/**
 * Post body HTML cache (DESIGN.md A6), extended in 1.1.0 to direct message bodies (C2 Messenger).
 *
 * The Templater class extension (XF/Template/Templater.php) calls lookup() for every
 * bb_code(..., 'post', $post) and bb_code(..., 'conversation_message', $message) in the public app
 * on a GET. On a hit it replays the stored side effects and returns the stored HTML; on a miss it
 * renders through core and calls store().
 *
 * Direct messages (context 'conversation_message', buildKey()): the same viewer-dependent
 * inputs as below apply, with these differences, read from src/XF/Entity/ConversationMessage.php
 * getBbCodeRenderOptions (206-220) and src/XF/Attachment/ConversationMessageHandler.php canView:
 *  - viewAttachments is always true (no "va" part);
 *  - Attachment::canView() = ConversationMessage::canView() = the visitor is a recipient
 *    (ConversationMaster::canView) -> "cv" when the message contains "[attach", as for posts;
 *  - there is no edit date column: the message hash, the attachment rows and embed_metadata cover
 *    edits;
 *  - the key carries the content type ("ct" = "cm") and the conversation id ("cid") next to the
 *    message id, so an entry can never be shared across conversations or with a post of the same
 *    id. Bodies are only rendered after the caller's own recipient check (core conversation view,
 *    Messenger), and the stored HTML holds nothing a non-recipient renderer would see differently
 *    except what "cv" covers;
 *  - the tag whitelist is checked against the 'conversation_message' rule set;
 *  - only in requests whose controller recorded its messages with recordMessages() (the Messenger,
 *    one batched fetch); the core conversation view renders through core as before.
 *
 * Shouts (context 'uss_acc_shout', 1.2.2, C3): the room's initial render (ShoutRepository::
 * getViewParams, widget and shouts/ page) records its window with recordShouts(), one batched fetch.
 * Read from Entity/Shout.php getBbCodeRenderOptions and Listener/Shoutbox.php bbCodeRules:
 *  - attachments are always empty, viewAttachments is always false and unfurls are off
 *    (allowUnfurl false): no "va", "cv" or "uf" parts, and an unfurl="true" option never looks
 *    anything up;
 *  - the rule set is cut to PreparerService::ALLOWED_TAGS (b i u s url img user): no [quote]
 *    ("ig") and no [media] ("tp"); the whitelist is checked against the 'uss_acc_shout' rule set;
 *  - per-shout parts: "ct" = "sh", the shout id, edit_date, the message hash and the author's
 *    isLinkTrusted() ("lt"), as for posts;
 *  - only in requests that called recordShouts(); a sync, post or edit reply (a POST, never
 *    cached) renders through core as before.
 *
 * ======================================================================================
 * Viewer-dependent inputs of the core HTML BB code render, and how the key covers each
 * ======================================================================================
 * Read from: src/XF/Template/Templater.php fnBbCode (2724), src/XF/SubContainer/BbCode.php
 * (render 221-238, getFullRenderOptions, getDefaultRenderOptions), src/XF/Entity/Post.php
 * getBbCodeRenderOptions (524-538) + EmbedRendererTrait, src/XF/BbCode/Renderer/Html.php (all tag
 * callbacks), src/XF/Str/Formatter.php, src/XF/Proxy/Linker.php + SubContainer/Proxy.php, and the
 * templates the renderer calls (bb_code_tag_attach, _quote, _code, _img, _spoiler, _url_unfurl,
 * _embed, _media_site_embed_oembed, the 18 core media-site embed templates in
 * bb_code_media_sites.xml, lightbox_macros, prism_macros, misc_cookies::third_party_consent_form).
 * ProcessorAction/* run when a message is saved, not when it is rendered, so they are not inputs.
 *
 *  1. viewAttachments = Thread::canViewAttachments() (visitor node permission 'viewAttachment',
 *     Post.php:530, Thread.php:511). Decides thumbnails vs links and full images. Only
 *     renderTagAttach reads it (Html.php:530-532).
 *     -> key part "va" when the message contains "[attach".
 *  2. Attachment::getDirectUrl() (video/audio [ATTACH=full], Attachment.php:232-247) calls
 *     Attachment::canView() = Post::canView() && viewAttachments (Attachment/PostHandler.php:32-46).
 *     -> key part "cv" (Post::canView()) when the message contains "[attach".
 *  3. bb_code_tag_quote: $xf.visitor.isIgnoring($attributes.member) (User.php:929-948) switches the
 *     ignored-content notice and the is-ignored class.
 *     -> key part "ig": the sorted list of member ids quoted in the message that the visitor ignores
 *        (computed when the message contains "[quote" and the visitor ignores anyone: every ignored
 *        id found as a digit run anywhere in the message, so spacing variants such as
 *        "member : 123" can never slip past; left out when the list is empty, which renders exactly
 *        as for a visitor who ignores nobody).
 *  4. [MEDIA] with a site that lists cookie_third_parties: CookieConsent::getUnconsentedThirdParties()
 *     (Html.php:1148-1170) depends only on isGroupConsented('_third_party') (CookieConsent.php:366)
 *     plus the cookieConsent option (epoch).
 *     -> key part "tp" when the message contains "[media". The unconsented variant renders an
 *        <xf:form> that carries the visitor's CSRF token, so it is never stored (see 8).
 *  5. noFollowUrl = the AUTHOR's isLinkTrusted() (author permission, Html.php:264-272).
 *     -> key part "lt" (computed for the post author, not the viewer).
 *  6. Formatter::getLinkClassTarget() (internal/external class, target, rel, image proxy bypass)
 *     compares the link host with Request::getHost() and the scheme with Request::isSecure()
 *     (Formatter.php:536-575); smilie and proxy URLs go through request.pather (base URL).
 *     -> global parts "bu" (getFullBasePath) and "sec" (isSecure).
 *  7. Admins with the embedTemplateNames option get template-name comments around every template
 *     (Templater.php:1838-1843). -> global part "etn".
 *  8. CSRF token: any <xf:form> inside a render embeds $xf.csrf. Generic safety net: a render whose
 *     HTML contains the request's CSRF token is never stored.
 *  9. Unfurls ([URL unfurl="true"]): template output depends on the UnfurlResult row (pending,
 *     title, image, ...) and carries a signed token with \XF::$time that is only used while the
 *     result is pending (UnfurlResult.php:48-82, js/xf/core.js UnfurlLoader).
 *     -> key part "uf" (result_id, pending, last_request_date, error_count of every Unfurls entry);
 *        posts with a pending unfurl are never cached; posts whose unfurl="true" links were not all
 *        pre-loaded (the renderer would fall back to a DB lookup, Html.php:1641-1656) are skipped.
 *        Unfurls are keyed by URL hash, so the check counts distinct unfurl="true" link texts.
 * 10. fnOembedHash returns '' for guests on POST (Templater.php:3521-3533): the cache only runs on
 *     GET requests.
 * 11. lightbox_macros::setup reads and writes the page param 'hasLb' (prints the lightbox phrase
 *     JSON only for the first lightbox on a page). -> entry flag "l": an entry rendered with hasLb
 *     unset that set it is only replayed while hasLb is unset; an entry rendered with hasLb already
 *     set is only replayed while it is set. A mismatch re-renders, and the write keeps the other
 *     variant in the same entry ("alt"), so a post shown both first (single-post live fetch) and
 *     further down (thread page) stops overwriting itself. Not a key part: the batch computes the
 *     keys before any post has rendered.
 * 12. unique_id() (Templater.php:4641-4650) numbers ids per request: a render that advanced the
 *     counter is never stored. Template errors: a render that logged one is never stored.
 * 13. Language: phrases (code, spoiler, quote, heading permalink), label_separator, RTL indent
 *     (Html.php:936). -> global parts "lang" (templater language) and "xlang" (\XF::language()).
 * 14. Style: template versions and style properties. -> global parts "st" (style id) and "sm"
 *     (Style::getLastModified()), plus the epoch on Template/StyleProperty/Style saves.
 * 15. Site-wide settings (censor words, smilies, emoji style, image/link proxy, allowed code
 *     languages, urlToRichPreview, cookie consent mode, media sites, custom BB codes, phrases,
 *     templates, add-on state, route filters) -> global part "ep" (render epoch, bumped by
 *     Listener\Perf on saves of those entities and by Setup); JS version -> "js"; XF version -> "xf".
 * 16. Post data: id, message hash, last_edit_date, attach_count, embed_metadata (image dimensions,
 *     unfurl ids), attachment rows (id, data id, temp hash, dimensions, file hash) -> per-post parts.
 * 17. Caller options (bb_code(..., options)) -> part "op" (normalised: scalars as-is, entities as
 *     class#identifier, arrays recursively; anything else makes the call uncacheable).
 *
 * Not covered, by design (documented in the option explain text): third-party add-ons that change
 * BB code rendering through bb_code_renderer / bb_code_rules listeners, Html renderer class
 * extensions, templater_template_post_render listeners on the bb_code_tag_* templates, custom media
 * sites with PHP callbacks or embed templates that read $xf.visitor, and custom BB codes. Custom
 * BB codes and unknown tags are excluded by the tag whitelist (only tags known to the 'post'
 * rule set count, so plain text such as "[sic]" does not disqualify a message).
 * [EMBED] is not in the default whitelist: it renders other content through canViewEmbed() for
 * the visitor (Html.php:1789-1832). sub/sup are not core tags and were dropped from the default.
 */
final class RenderCache
{
	public const string KEY_PREFIX = 'uss_acc_rc_';

	/**
	 * Bump when the stored entry format changes, or when the key recipe changes in a way that could
	 * map an old key to a different meaning (a recipe change that alters every key needs no bump).
	 */
	public const int FORMAT = 2;

	/**
	 * Data-registry key of the render epoch: its own xf_data_registry row, written with a single
	 * INSERT ... ON DUPLICATE KEY UPDATE, so no read-modify-write of a blob shared with other writers.
	 * Preloaded through app_registry_preload (Listener\Perf::appRegistryPreload).
	 */
	public const string EPOCH_REGISTRY_KEY = 'ussAccRenderEpoch';

	/** Where 1.0.0 to 1.1.1 kept the epoch (simpleCache set USS/Accelerator); Setup removes it. */
	public const string LEGACY_SIMPLE_CACHE_ADDON = 'USS/Accelerator';

	public const string LEGACY_SIMPLE_CACHE_KEY = 'renderEpoch';

	/** Cache context an operator may configure in config.php; falls back to the global cache. */
	public const string CACHE_CONTEXT = 'ussAccRender';

	public const string DEFAULT_TAGS = 'b,i,u,s,color,font,size,url,email,img,quote,code,icode,php,html,plain,list,*,left,center,right,justify,indent,user,attach,media,spoiler,ispoiler,heading,table,tr,th,td,hr';

	private static int $hits = 0;

	private static int $misses = 0;

	private static int $skips = 0;

	private static ?bool $enabled = null;

	/** ussAccRenderCacheMaxBytes, read once by isEnabled() (store() runs once per miss). */
	private static int $maxBytes = 0;

	private static ?AdapterInterface $cache = null;

	/**
	 * Set after a thrown cache error, a failed write (save()/commit() returned false) or a lookup
	 * slower than SLOW_LOOKUP: no further cache calls in this request. Symfony adapters swallow I/O
	 * errors on reads and return misses, so a hung Valkey is only detected by the time budget.
	 */
	private static bool $broken = false;

	/** Seconds one getItem()/getItems() may take before the cache is skipped for the request. */
	private const float SLOW_LOOKUP = 0.25;

	/** @var array<string, true>|null */
	private static ?array $whitelist = null;

	/** @var \WeakMap<AccTemplater, array{0: string, 1: string}>|null probe and key per templater */
	private static ?\WeakMap $globalKeys = null;

	private static ?bool $thirdPartyConsent = null;

	/** @var array{0: int, 1: array<int|string, mixed>}|null visitor id and that visitor's ignored users */
	private static ?array $visitorIgnored = null;

	/**
	 * Posts recorded from the thread view reply, fetched with one getItems() on the first lookup.
	 *
	 * @var array<int, Post>
	 */
	private static array $batchPosts = [];

	/**
	 * Direct messages recorded by the Messenger controller (recordMessages()), same batch.
	 *
	 * @var array<int, ConversationMessage>
	 */
	private static array $batchMessages = [];

	/**
	 * Direct message bodies are only cached in requests that called recordMessages() (the
	 * Messenger, which batches them): the core conversation view would otherwise add one cache
	 * round trip per message.
	 */
	private static bool $messagesActive = false;

	/**
	 * Shouts recorded by the room's initial render (recordShouts()), same batch.
	 *
	 * @var array<int, Shout>
	 */
	private static array $batchShouts = [];

	/** Shout bodies are only cached in requests that called recordShouts() (see $messagesActive). */
	private static bool $shoutsActive = false;

	/**
	 * Post bodies are only cached in requests that called recordReply() (thread pages and their replies,
	 * live post renders): elsewhere (a new-posts widget on every page, search, the approval queue) each
	 * body would cost one unbatched lookup and add entries nobody reads again.
	 */
	private static bool $postsActive = false;

	private static bool $batchDone = false;

	/** @var array<string, CacheItemInterface> */
	private static array $prefetched = [];

	/**
	 * Key memo per post id (int) or direct message id ('m' . id), so the batch and the render do
	 * not hash the same message twice. Entry 2 is the visitor id plus the request-wide key, so a
	 * render under \XF::asVisitor() or another templater (style, language) builds its own key.
	 *
	 * @var array<int|string, array{0: string, 1: array, 2: string, 3: string|null}>
	 */
	private static array $keyMemo = [];

	/** @var array<string, array> key => entry, written after the flush */
	private static array $pendingWrites = [];

	private static bool $flushQueued = false;

	/**
	 * @return array{hits: int, misses: int, skips: int}
	 */
	public static function getCounters(): array
	{
		return ['hits' => self::$hits, 'misses' => self::$misses, 'skips' => self::$skips];
	}

	/**
	 * Feature switch for this request: options on, public app, GET, cache configured. Memoised.
	 */
	public static function isEnabled(): bool
	{
		if (self::$enabled !== null)
		{
			return self::$enabled && !self::$broken;
		}

		$enabled = false;

		try
		{
			$options = \XF::options();
			if (!empty($options['ussAccEnabled']) && !empty($options['ussAccRenderCache']))
			{
				$app = \XF::app();
				if ($app instanceof PubApp && $app->request()->isGet())
				{
					$cache = $app->cache(self::CACHE_CONTEXT, true, false);
					if ($cache instanceof AdapterInterface)
					{
						self::$cache = $cache;
						self::$maxBytes = (int) ($options['ussAccRenderCacheMaxBytes'] ?? 65536);
						$enabled = true;
					}
				}
			}
		}
		catch (\Throwable $e)
		{
			self::fail($e);
			$enabled = false;
		}

		self::$enabled = $enabled;

		return $enabled && !self::$broken;
	}

	/**
	 * controller_post_dispatch (hint XF\Pub\Controller\ThreadController): remember the posts of a
	 * thread page so the first post render can fetch every entry with one getItems().
	 */
	public static function recordReply(AbstractReply $reply): void
	{
		if (!$reply instanceof View || !self::isEnabled())
		{
			return;
		}

		self::$postsActive = true;

		$posts = $reply->getParam('posts');
		if (is_iterable($posts))
		{
			foreach ($posts AS $post)
			{
				if ($post instanceof Post && $post->post_id)
				{
					self::$batchPosts[$post->post_id] = $post;
				}
			}
		}

		$pinned = $reply->getParam('pinnedPost');
		if ($pinned instanceof Post && $pinned->post_id)
		{
			self::$batchPosts[$pinned->post_id] = $pinned;
		}

		$single = $reply->getParam('post');
		if ($single instanceof Post && $single->post_id)
		{
			self::$batchPosts[$single->post_id] = $single;
		}

		if (self::$batchPosts)
		{
			self::$batchDone = false;
		}
	}

	/**
	 * Messenger (MessengerController): remember the direct messages about to be rendered so the
	 * first body render fetches every entry with one getItems().
	 *
	 * @param iterable<ConversationMessage> $messages
	 */
	public static function recordMessages(iterable $messages): void
	{
		if (!self::isEnabled())
		{
			return;
		}

		self::$messagesActive = true;

		foreach ($messages AS $message)
		{
			if ($message instanceof ConversationMessage && $message->message_id)
			{
				self::$batchMessages[$message->message_id] = $message;
			}
		}

		if (self::$batchMessages)
		{
			self::$batchDone = false;
		}
	}

	/**
	 * The room's initial render (ShoutRepository::getViewParams): remember the shouts about to be
	 * rendered so the first body render fetches every entry with one getItems().
	 *
	 * @param iterable<Shout> $shouts
	 */
	public static function recordShouts(iterable $shouts): void
	{
		if (!self::isEnabled())
		{
			return;
		}

		self::$shoutsActive = true;

		foreach ($shouts AS $shout)
		{
			if ($shout instanceof Shout && $shout->shout_id)
			{
				self::$batchShouts[$shout->shout_id] = $shout;
			}
		}

		if (self::$batchShouts)
		{
			self::$batchDone = false;
		}
	}

	/**
	 * True once a thread page or live render recorded its posts in this request (see $postsActive).
	 */
	public static function postsActive(): bool
	{
		return self::$postsActive;
	}

	/**
	 * True once the room recorded its shouts in this request (see $shoutsActive).
	 */
	public static function shoutsActive(): bool
	{
		return self::$shoutsActive;
	}

	/**
	 * True once the Messenger recorded its messages in this request (see $messagesActive).
	 */
	public static function messagesActive(): bool
	{
		return self::$messagesActive;
	}

	/**
	 * @param Post|ConversationMessage|Shout $content
	 *
	 * @return array{key: string, entry: array|null, other: array|null}|null null = not cacheable,
	 *         render through core; "other" = a stored entry of the other lightbox variant
	 */
	public static function lookup(AccTemplater $templater, $bbCode, Entity $content, array $options): ?array
	{
		if (!is_string($bbCode))
		{
			self::$skips++;

			return null;
		}

		$key = self::keyFor($templater, $content, $bbCode, $options);
		if ($key === null)
		{
			self::$skips++;

			return null;
		}

		if (!self::$batchDone && (self::$batchPosts || self::$batchMessages || self::$batchShouts))
		{
			self::prefetchBatch($templater);
		}

		if (self::$broken)
		{
			self::$skips++;

			return null;
		}

		// Timed up to and including isHit()/get(): an adapter may return a lazy item that only reads
		// from the server there (SV RedisCache's DeferredCacheItem).
		$start = microtime(true);
		if (isset(self::$prefetched[$key]))
		{
			$item = self::$prefetched[$key];
			unset(self::$prefetched[$key]);
		}
		else
		{
			try
			{
				$item = self::$cache->getItem($key);
			}
			catch (\Throwable $e)
			{
				self::fail($e);
				self::$skips++;

				return null;
			}
		}

		$entry = null;
		$other = null;
		try
		{
			if ($item->isHit())
			{
				$value = $item->get();
				$entry = self::usableVariant($value, $templater);
				if ($entry === null && self::isValidEntry($value))
				{
					// The other lightbox variant: kept next to the new render (see store()).
					$other = $value;
					unset($other['alt']);
				}
			}
			self::checkSlow($start);
		}
		catch (\Throwable $e)
		{
			self::fail($e);
			self::$skips++;

			return null;
		}

		if ($entry !== null)
		{
			self::$hits++;
		}
		else
		{
			self::$misses++;
		}

		return ['key' => $key, 'entry' => $entry, 'other' => $other];
	}

	/**
	 * Queue a freshly rendered entry for writing after the flush.
	 *
	 * @param array{key: string, entry: array|null, other?: array|null} $context
	 * @param array|null $sideEffects from Templater::ussAccDiff(); null = unsafe to store
	 */
	public static function store(array $context, string $html, ?array $sideEffects): void
	{
		if ($sideEffects === null || self::$broken)
		{
			return;
		}

		if (self::$maxBytes > 0 && strlen($html) > self::$maxBytes)
		{
			return;
		}

		if (self::containsCsrfToken($html))
		{
			return;
		}

		$entry = $sideEffects;
		$entry['v'] = self::FORMAT;
		$entry['h'] = $html;

		// The lookup found the other lightbox variant under this key: keep both, so a post that is
		// rendered both first and further down a page stops overwriting itself.
		$other = $context['other'] ?? null;
		$lightbox = (int) ($entry['l'] ?? 0);
		if (
			$other !== null
			&& $lightbox !== 0
			&& (int) ($other['l'] ?? 0) === ($lightbox === 1 ? 2 : 1)
			&& (self::$maxBytes <= 0 || strlen($html) + strlen($other['h']) <= self::$maxBytes)
		)
		{
			$entry['alt'] = $other;
		}

		self::$pendingWrites[$context['key']] = $entry;

		if (!self::$flushQueued)
		{
			self::$flushQueued = true;
			Defer::push(static function (): void
			{
				self::writePending();
			}, 'ussAccRenderCacheWrite');
		}
	}

	/**
	 * Raise the render epoch now. Used by Setup and by the deferred entity listener.
	 *
	 * Only uniqueness matters: two overlapping requests that both start from the same snapshot must
	 * not write the same value (with whole seconds, the second change of the same second was never
	 * invalidated). Microseconds plus a random tail; never lower than the previous value + 1.
	 */
	public static function bumpEpoch(): void
	{
		$old = self::currentEpoch();
		$new = (int) (microtime(true) * 1000000) * 1000 + random_int(0, 999);
		if ($new <= $old)
		{
			$new = $old + 1 + random_int(0, 999);
		}
		\XF::app()->registry()->set(self::EPOCH_REGISTRY_KEY, $new);
	}

	/**
	 * The stored render epoch, 0 when there is none (upgrade step not run yet, key deleted by
	 * uninstall, or a failed bump). Preloaded, so this reads the registry's request-local copy.
	 */
	public static function currentEpoch(): int
	{
		$value = \XF::app()->registry()->get(self::EPOCH_REGISTRY_KEY);

		return is_int($value) ? $value : 0;
	}

	/**
	 * Raise the render epoch once, after the current transaction, however many entities change.
	 * The closure runs from \XF::triggerRunOnce(true), which rethrows: it must fail open itself, or
	 * a failed registry write would turn the admin's (committed) save into an error page.
	 */
	public static function queueEpochBump(): void
	{
		\XF::runOnce('ussAccRenderEpoch', static function (): void
		{
			try
			{
				self::bumpEpoch();
			}
			catch (\Throwable $e)
			{
				\XF::logException($e, false, 'USS Accelerator: ');
			}
		});
	}

	public static function fail(\Throwable $e): void
	{
		if (!self::$broken)
		{
			// Log once per request: a Valkey outage must not write one log entry per post.
			\XF::logException($e, false, 'USS Accelerator: ');
		}

		self::$broken = true;
	}

	private static function writePending(): void
	{
		$writes = self::$pendingWrites;
		self::$pendingWrites = [];

		if (!$writes || self::$broken || !self::$cache)
		{
			return;
		}

		// positive_integer, min 60 (options.xml)
		$ttl = (int) (\XF::options()['ussAccRenderCacheTtl'] ?? 14400);

		$cache = self::$cache;
		try
		{
			foreach ($writes AS $key => $entry)
			{
				// set() before expiresAfter(): SV RedisCache's DeferredCacheItem would otherwise
				// resolve (GET) the item inside expiresAfter() (SV SymfonyCache/DeferredCacheItem.php).
				// getItem() rather than reusing the getItems() item: SV's getItems() returns items
				// whose key lacks the namespace prefix, so saving those would write elsewhere.
				$item = $cache->getItem($key);
				$item->set($entry);
				$item->expiresAfter($ttl);
				if (!$cache->saveDeferred($item))
				{
					throw new \RuntimeException('Render cache write was refused.');
				}
			}

			// One commit: the adapter writes every entry in one pipelined batch. Symfony swallows
			// I/O errors here and returns false, the only error signal it gives.
			if (!$cache->commit())
			{
				throw new \RuntimeException('Render cache write failed.');
			}
		}
		catch (\Throwable $e)
		{
			self::fail($e);
		}
	}

	/**
	 * A lookup that took longer than SLOW_LOOKUP means the cache is hanging (Symfony returns misses
	 * instead of errors): skip it for the rest of the request rather than wait on every post.
	 */
	private static function checkSlow(float $start): void
	{
		if (microtime(true) - $start > self::SLOW_LOOKUP)
		{
			self::fail(new \RuntimeException('Render cache lookup took longer than ' . self::SLOW_LOOKUP . ' s; skipped for the rest of this request.'));
		}
	}

	private static function prefetchBatch(AccTemplater $templater): void
	{
		self::$batchDone = true;
		$posts = self::$batchPosts;
		self::$batchPosts = [];
		if (self::$batchMessages || self::$batchShouts)
		{
			// separate arrays: a post, a direct message and a shout may share an id
			$posts = [...array_values($posts), ...array_values(self::$batchMessages), ...array_values(self::$batchShouts)];
			self::$batchMessages = [];
			self::$batchShouts = [];
		}

		$keys = [];
		foreach ($posts AS $post)
		{
			try
			{
				$message = $post->message;
				if (!is_string($message))
				{
					continue;
				}

				$key = self::keyFor($templater, $post, $message, []);
				if ($key !== null && !isset(self::$prefetched[$key]))
				{
					$keys[] = $key;
				}
			}
			catch (\Throwable $e)
			{
				self::fail($e);

				return;
			}
		}

		if (!$keys)
		{
			return;
		}

		try
		{
			$start = microtime(true);
			foreach (self::$cache->getItems($keys) AS $key => $item)
			{
				self::$prefetched[(string) $key] = $item;
			}
			self::checkSlow($start);
		}
		catch (\Throwable $e)
		{
			self::fail($e);
		}
	}

	private static function isValidEntry($value): bool
	{
		return is_array($value) && ($value['v'] ?? null) === self::FORMAT && isset($value['h']) && is_string($value['h']);
	}

	/**
	 * The stored variant that fits the page's current lightbox state (the entry itself or its "alt"
	 * variant), or null.
	 */
	private static function usableVariant($value, AccTemplater $templater): ?array
	{
		if (!self::isValidEntry($value))
		{
			return null;
		}

		$hasLb = !empty($templater->pageParams['hasLb']);
		foreach ([$value, $value['alt'] ?? null] AS $variant)
		{
			if (!self::isValidEntry($variant))
			{
				continue;
			}

			$lightbox = (int) ($variant['l'] ?? 0);
			if ($lightbox === 0 || ($lightbox === 1 ? $hasLb : !$hasLb))
			{
				return $variant;
			}
		}

		return null;
	}

	private static function containsCsrfToken(string $html): bool
	{
		$container = \XF::app()->container();
		if (!$container->isCached('csrf.token'))
		{
			// Nothing in this request has asked for the token, so no render can contain it.
			return false;
		}

		$token = (string) $container['csrf.token'];
		$comma = strpos($token, ',');
		$secret = $comma === false ? $token : substr($token, $comma + 1);

		return $secret !== '' && strpos($html, $secret) !== false;
	}

	/**
	 * @param Post|ConversationMessage|Shout $post
	 *
	 * @return string|null null = this call is not cacheable
	 */
	private static function keyFor(AccTemplater $templater, Entity $post, string $bbCode, array $options): ?string
	{
		if ($post instanceof ConversationMessage)
		{
			$id = (int) $post->message_id;
			$memoKey = 'm' . $id;
		}
		else if ($post instanceof Post)
		{
			$id = (int) $post->post_id;
			$memoKey = $id;
		}
		else if ($post instanceof Shout)
		{
			$id = (int) $post->shout_id;
			$memoKey = 's' . $id;
		}
		else
		{
			return null;
		}

		if (!$id || !$post->exists() || trim($bbCode) === '')
		{
			return null;
		}

		$global = self::globalKey($templater);
		if ($global === null)
		{
			return null;
		}

		// The per-viewer parts (va, cv, ig, tp) and the request-wide parts both depend on who and
		// what renders: a memo hit must match both, not only the content.
		$context = (int) \XF::visitor()->user_id . '|' . $global;

		$memo = self::$keyMemo[$memoKey] ?? null;
		if ($memo !== null && $memo[0] === $bbCode && $memo[1] === $options && $memo[2] === $context)
		{
			return $memo[3];
		}

		$key = self::buildKey($post, $bbCode, $options, $global);
		self::$keyMemo[$memoKey] = [$bbCode, $options, $context, $key];

		return $key;
	}

	/**
	 * Key for a post body, or a direct message body (see the class docblock for how it differs).
	 *
	 * @param Post|ConversationMessage|Shout $content
	 */
	private static function buildKey(Entity $content, string $bbCode, array $options, string $global): ?string
	{
		if ($content instanceof Shout)
		{
			return self::buildShoutKey($content, $bbCode, $options, $global);
		}

		$isMessage = $content instanceof ConversationMessage;

		if (!self::tagsAllowed($bbCode, $isMessage ? 'conversation_message' : 'post'))
		{
			return null;
		}

		$optionsPart = self::normalise($options);
		if ($optionsPart === false)
		{
			return null;
		}

		$parts = ['g' => $global];
		if ($isMessage)
		{
			$parts['ct'] = 'cm';
			$parts['cid'] = (int) $content->conversation_id;
			$parts['id'] = (int) $content->message_id;
		}
		else
		{
			$parts['id'] = (int) $content->post_id;
			// no edit date column on direct messages: the message hash, the attachment rows and
			// embed_metadata cover edits there
			$parts['ed'] = (int) $content->last_edit_date;
		}

		// xxh128 for the message (the only large input; several times cheaper than sha1). Only the
		// author controls it, and the content id is a separate key part, so a crafted collision could
		// only ever alias two versions of the author's own message. The final key stays sha1 over the
		// small JSON below.
		$parts['m'] = hash('xxh128', $bbCode);
		$parts['ac'] = (int) $content->attach_count;
		$parts['em'] = $content->embed_metadata ? json_encode($content->embed_metadata) : '';
		$parts['op'] = $optionsPart;

		// a caller's own "user" option replaces the entity's (SubContainer\BbCode::getFullRenderOptions), and
		// Html::setupRenderOptions reads its link trust
		$author = ($options['user'] ?? null) instanceof \XF\Entity\User ? $options['user'] : $content->User;
		$parts['lt'] = ($author && $author->isLinkTrusted()) ? 1 : 0;

		$lower = strtolower($bbCode);

		if ($content->attach_count)
		{
			$attachments = [];
			foreach ($content->Attachments AS $attachment)
			{
				$data = $attachment->Data;
				$attachments[] = $attachment->attachment_id . ':' . $attachment->data_id . ':' . $attachment->temp_hash
					. ($data
						? ':' . $data->file_hash . ':' . $data->width . 'x' . $data->height
							. ':' . $data->thumbnail_width . 'x' . $data->thumbnail_height . ':' . ($data->thumbnail_retina ? 1 : 0)
							. ':' . $data->filename . ':' . $data->file_path
						: ''
					);
			}
			sort($attachments);
			$parts['at'] = $attachments;
		}

		if (strpos($lower, '[attach') !== false)
		{
			// Only renderTagAttach reads viewAttachments and Attachment::canView(): keying them for
			// every post would split guest and member entries of identical HTML. Direct messages
			// always render with viewAttachments = true.
			if (!$isMessage)
			{
				$thread = $content->Thread;
				$parts['va'] = ($thread && $thread->canViewAttachments()) ? 1 : 0;
			}
			$parts['cv'] = $content->canView() ? 1 : 0;
		}

		if (strpos($lower, 'unfurl=') !== false)
		{
			// always an array (Post/ConversationMessage::getUnfurls), keyed by URL hash
			$unfurls = $content->Unfurls ?: [];

			$signature = [];
			foreach ($unfurls AS $unfurl)
			{
				if ($unfurl->pending)
				{
					// Its markup carries a 60 s token that the client uses to fetch the preview.
					return null;
				}

				$signature[] = $unfurl->result_id . ':' . $unfurl->last_request_date . ':' . $unfurl->error_count;
			}

			// Every unfurl="true" link must be pre-loaded, or the renderer looks the rest up itself
			// (Html.php getUnfurlResultFromUrl). The same URL twice is one result, and only
			// unfurl="true" unfurls (Html.php renderTagUrl). A tag this pattern cannot read (markup
			// inside the link, the text inside [CODE]) leaves the counts unequal: not cached.
			$wanted = preg_match_all('#unfurl\s*=\s*([\'"]?)true\1#i', $bbCode);
			if ($wanted)
			{
				$found = preg_match_all('#\[url\s+unfurl\s*=\s*([\'"]?)true\1\s*\]([^\[]*)\[/url\]#i', $bbCode, $matches);
				if ($found !== $wanted || count($signature) < count(array_unique($matches[2])))
				{
					return null;
				}
			}

			sort($signature);
			$parts['uf'] = $signature;
		}

		if (strpos($lower, '[media') !== false)
		{
			$parts['tp'] = self::thirdPartyConsent() ? 1 : 0;
		}

		if (strpos($lower, '[quote') !== false)
		{
			$ignored = self::visitorIgnored();
			// Core accepts any spacing around the attribute (Html.php:1235-1243 explodes on ',' and
			// ':' and trims both sides), so do not try to parse it: every ignored id that appears
			// anywhere in the message as a digit run joins the key. That can only over-segment
			// (harmless), never under-segment. isIgnoring() needs the trimmed value to be exactly that
			// id (isset($ignored[$value]), User.php:929-948), which is always a whole digit run in the
			// raw text. No hit renders exactly as for a visitor who ignores nobody: no part.
			if ($ignored && preg_match_all('/\d+/', $bbCode, $matches))
			{
				$hits = array_keys(array_intersect_key($ignored, array_flip($matches[0])));
				if ($hits)
				{
					sort($hits);
					$parts['ig'] = $hits;
				}
			}
		}

		$json = json_encode($parts);
		if ($json === false)
		{
			// Invalid UTF-8 somewhere in the parts: never let two messages share the hash of ''.
			return null;
		}

		return self::KEY_PREFIX . sha1($json);
	}

	/**
	 * Key for a shout body (see the class docblock): no attachments, unfurls, quotes or media in the
	 * shout rule set, so only the content parts and the author's link trust remain.
	 */
	private static function buildShoutKey(Shout $shout, string $bbCode, array $options, string $global): ?string
	{
		if (!self::tagsAllowed($bbCode, 'uss_acc_shout'))
		{
			return null;
		}

		$optionsPart = self::normalise($options);
		if ($optionsPart === false)
		{
			return null;
		}

		$author = ($options['user'] ?? null) instanceof \XF\Entity\User ? $options['user'] : $shout->User;
		$parts = [
			'g' => $global,
			'ct' => 'sh',
			'id' => (int) $shout->shout_id,
			'ed' => (int) $shout->edit_date,
			'm' => hash('xxh128', $bbCode),
			'op' => $optionsPart,
			'lt' => ($author && $author->isLinkTrusted()) ? 1 : 0,
		];

		$json = json_encode($parts);
		if ($json === false)
		{
			// invalid UTF-8 somewhere in the parts: not cached (see buildKey)
			return null;
		}

		return self::KEY_PREFIX . sha1($json);
	}

	/**
	 * Request-wide key parts, computed once per templater (a second templater in the same request
	 * may use another style or language). The probe re-checks the parts a templater or the request
	 * can switch later (setStyle()/setLanguage(), \XF::asVisitor()).
	 *
	 * @return string|null null = this request is not cacheable (parts that cannot be encoded, such as
	 *                     invalid UTF-8 in the Host header)
	 */
	private static function globalKey(AccTemplater $templater): ?string
	{
		$visitor = \XF::visitor();
		$style = $templater->getStyle();
		$language = $templater->getLanguage();
		$probe = (int) $templater->getStyleId() . '|' . ($language ? (int) $language->getId() : 0)
			. '|' . (int) \XF::language()->getId() . '|' . (int) $visitor->user_id;

		self::$globalKeys ??= new \WeakMap();
		$memo = self::$globalKeys[$templater] ?? null;
		if ($memo !== null && $memo[0] === $probe)
		{
			return $memo[1];
		}

		$app = \XF::app();
		$request = $app->request();
		$options = \XF::options();

		// only the board's own host is cached: any other Host header (a random value, an IP, an alias)
		// would otherwise make a fresh set of entries per value in the store shared with sessions
		if (!self::isBoardHost((string) $request->getHost(), (string) ($options->boardUrl ?? '')))
		{
			self::$globalKeys[$templater] = [$probe, null];

			return null;
		}

		// no stored epoch: not cached, so no entry is ever keyed on a value (0) that a later missing
		// epoch would reuse
		$epoch = self::currentEpoch();
		if ($epoch <= 0)
		{
			self::$globalKeys[$templater] = [$probe, null];

			return null;
		}

		$parts = [
			'f' => self::FORMAT,
			'xf' => \XF::$versionId,
			'ep' => $epoch,
			'st' => (int) $templater->getStyleId(),
			'sm' => $style ? (int) $style->getLastModified() : 0,
			'lang' => $language ? (int) $language->getId() : 0,
			'xlang' => (int) \XF::language()->getId(),
			'js' => $templater->ussAccJsVersion(),
			'bu' => $request->getFullBasePath(),
			'sec' => $request->isSecure() ? 1 : 0,
			'etn' => ($visitor->is_admin && !empty($options['embedTemplateNames'])) ? 1 : 0,
		];

		// 'bu' comes from the request's Host header: a request with invalid UTF-8 there is simply
		// not cached (no exception, so no error-log row per request).
		$json = json_encode($parts);
		$key = $json === false ? null : sha1($json);
		self::$globalKeys[$templater] = [$probe, $key];

		return $key;
	}

	/**
	 * Host header against the board URL's host, case-insensitive, default ports ignored.  An empty or
	 * unparsable board URL accepts every host (as before).
	 */
	public static function isBoardHost(string $host, string $boardUrl): bool
	{
		$board = parse_url($boardUrl);
		if (!is_array($board) || empty($board['host']))
		{
			return true;
		}
		$scheme = strtolower($board['scheme'] ?? 'https');
		$want = strtolower($board['host']);
		$port = (int) ($board['port'] ?? 0);
		if ($port && $port !== ($scheme === 'http' ? 80 : 443))
		{
			$want .= ':' . $port;
		}

		$got = strtolower(trim($host));
		$got = preg_replace('/:(80|443)$/', '', $got) ?? $got;
		$got = rtrim($got, '.');

		return $got === $want;
	}

	private static function thirdPartyConsent(): bool
	{
		// Request cookies, not the visitor: one answer per request.
		if (self::$thirdPartyConsent === null)
		{
			self::$thirdPartyConsent = \XF::app()->cookieConsent()->isThirdPartyConsented('');
		}

		return self::$thirdPartyConsent;
	}

	/**
	 * @return array<int|string, mixed> the current visitor's ignored users (user_id => name)
	 */
	private static function visitorIgnored(): array
	{
		$visitor = \XF::visitor();
		$userId = (int) $visitor->user_id;

		// Per visitor: a render under \XF::asVisitor() must not reuse another member's list.
		if (self::$visitorIgnored === null || self::$visitorIgnored[0] !== $userId)
		{
			$ignored = [];
			if ($userId && $visitor->Profile)
			{
				$list = $visitor->Profile->ignored;
				if (is_array($list))
				{
					$ignored = $list;
				}
			}
			self::$visitorIgnored = [$userId, $ignored];
		}

		return self::$visitorIgnored[1];
	}

	/**
	 * Every BB code tag the context's rule set ('post', 'conversation_message' or 'uss_acc_shout')
	 * knows must be in the whitelist.
	 */
	private static function tagsAllowed(string $bbCode, string $context = 'post'): bool
	{
		if (strpos($bbCode, '[') === false)
		{
			return true;
		}

		if (!preg_match_all('#\[/?([a-z0-9_*]+)#i', $bbCode, $matches))
		{
			return true;
		}

		$whitelist = self::whitelist();
		$rules = \XF::app()->bbCode()->rules($context);

		$seen = [];
		foreach ($matches[1] AS $name)
		{
			$name = strtolower($name);
			if (isset($seen[$name]) || isset($whitelist[$name]))
			{
				continue;
			}
			$seen[$name] = true;

			if ($rules->getTag($name) !== null)
			{
				return false;
			}
		}

		return true;
	}

	/**
	 * @return array<string, true>
	 */
	private static function whitelist(): array
	{
		if (self::$whitelist === null)
		{
			$raw = (string) (\XF::options()['ussAccRenderCacheTags'] ?? self::DEFAULT_TAGS);
			$list = [];
			foreach (explode(',', $raw) AS $tag)
			{
				$tag = strtolower(trim($tag));
				if ($tag !== '')
				{
					$list[$tag] = true;
				}
			}
			self::$whitelist = $list;
		}

		return self::$whitelist;
	}

	/**
	 * Normalise render options for hashing: scalars as-is, entities as class#identifier, arrays
	 * recursively (sorted by key). Returns false for anything else.
	 *
	 * @return mixed|false
	 */
	private static function normalise($value)
	{
		if ($value === null || is_bool($value) || is_int($value) || is_float($value) || is_string($value))
		{
			return $value;
		}

		if (is_array($value))
		{
			$out = [];
			foreach ($value AS $k => $v)
			{
				$n = self::normalise($v);
				if ($n === false && $v !== false)
				{
					return false;
				}
				$out[$k] = $n;
			}
			ksort($out);

			return $out;
		}

		if ($value instanceof Entity)
		{
			return get_class($value) . '#' . json_encode($value->getIdentifierValues());
		}

		return false;
	}
}
