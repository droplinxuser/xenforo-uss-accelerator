<?php

namespace USS\Accelerator\Spa;

use XF\Mvc\Renderer\Json;
use XF\Mvc\Reply\AbstractReply;
use XF\Mvc\Reply\Error;
use XF\Mvc\Reply\Message;
use XF\Mvc\Reply\View;
use XF\Util\Php;

use function html_entity_decode, is_array, is_string, preg_match, strval, trim;

/**
 * Builds the SPA frame for a View / Message / Error reply rendered by Spa\Renderer.
 *
 * It repeats what Pub\App::renderPageHtml() (Pub/App.php:526-613) prepares for PAGE_CONTAINER, minus
 * the notices, and renders public:uss_acc_spa_frame, which is a verbatim copy of PAGE_CONTAINER's
 * .p-body-inner region (container_breadcrumb_top_above ad ... container_breadcrumb_bottom_below ad).
 * Navigation goes through Pub\App::getNavigation() itself (protected, called through a closure bound
 * to the app) so the compiled navigation closure runs and navigation_setup fires exactly as on a full
 * page.  app_pub_render_page is fired too, so add-ons that feed PAGE_CONTAINER params still do.
 *
 * Guest-cache safety (the guest SPA JSON is stored by nginx and replayed to every guest): every value
 * below derives from the URL, the guest visitor and the style/language cookies that are part of the
 * nginx cache key.  No CSRF token, session data or job state is added here; Json::addDefaultJsonParams
 * adds `visitor` only for members (Json.php:209-219) and Spa\Renderer strips `job` / `debug` for
 * guests.
 */
class Frame
{
	public const TEMPLATE = 'public:uss_acc_spa_frame';

	/**
	 * @param array $content the array the JSON renderer built for the reply
	 *
	 * @return array $content with html replaced by the frame and a top-level `uss` block, or $content
	 *               untouched when the reply cannot be framed (the client then does a full load)
	 */
	public static function build(Json $renderer, array $content, AbstractReply $reply): array
	{
		$isError = $reply instanceof Error;
		if (!($reply instanceof View) && !($reply instanceof Message) && !$isError)
		{
			return $content;
		}

		// Spa\Renderer::renderErrors() gives an Error reply the error page HTML (status "error")
		$status = $content['status'] ?? null;
		if (($status !== 'ok' && !($isError && $status === 'error'))
			|| !isset($content['html'])
			|| !is_array($content['html'])
			|| !isset($content['html']['content'])
			|| isset($content['redirect'])
		)
		{
			return $content;
		}

		$app = \XF::app();
		if (!($app instanceof \XF\Pub\App))
		{
			return $content;
		}

		try
		{
			$templater = $renderer->getTemplater();
			$params = $templater->pageParams;
			if (!is_array($params))
			{
				$params = [];
			}

			if (isset($params['template']))
			{
				// the page asked for another container (or none: Pub/App.php:528-532); a frame cut from
				// PAGE_CONTAINER would not match it, so let the client load the page normally
				return self::forceFull('container');
			}

			if (!State::isStyleAllowed((int) $templater->getStyleId()))
			{
				return self::forceFull('style');
			}

			// DESIGN.md B3 item 9: <xf:page option="ussAccForceFull" value="1" /> in a content template
			// (Compiler/Tag/Page.php compiles it to Templater::setPageParam) opts the page out
			if (!empty($params['ussAccForceFull']))
			{
				return self::forceFull('template');
			}

			$frameHtml = strval($content['html']['content']);

			// --- same params as Pub\App::renderPageHtml() ---
			$pageSection = $reply->getSectionContext();
			if (isset($params['section']))
			{
				$pageSection = $params['section'];
				$reply->setSectionContext($pageSection);
			}
			$params['pageSection'] = $pageSection;

			$params['controller'] = $reply->getControllerClass();
			$params['action'] = $reply->getAction();
			$params['actionMethod'] = $reply->getAction()
				? 'action' . Php::camelCase($reply->getAction(), '-')
				: null;

			$params['classType'] = $app->container('app.classType');
			$params['containerKey'] = $reply->getContainerKey();
			$params['contentKey'] = $reply->getContentKey();

			if ($reply instanceof View)
			{
				$params['view'] = $reply->getViewClass();
				$params['template'] = $reply->getTemplateName();
			}
			else if ($isError || $reply->getResponseCode() >= 400)
			{
				$params['template'] = 'error';
			}
			else
			{
				$params['template'] = 'message_page';
			}

			$params['fromSearch'] = $app->request()->getFromSearch();
			$params['pageStyleId'] = $templater->getStyleId();

			$navigation = self::getNavigation($app, $params, $pageSection);
			$navTree = $navigation['tree'] ?? [];
			$params['navTree'] = $navTree;

			if (isset($navTree[$pageSection]))
			{
				$selectedNavId = $pageSection;
			}
			else
			{
				$selectedNavId = $app->get('defaultNavigationId');
			}
			$selectedNavEntry = $navTree[$selectedNavId] ?? null;
			if (!$selectedNavEntry)
			{
				$selectedNavId = null;
			}

			$params['selectedNavEntry'] = $selectedNavEntry;
			$params['selectedNavChildren'] = !empty($selectedNavEntry['children']) ? $selectedNavEntry['children'] : [];

			$params['content'] = $frameHtml;
			$params['notices'] = []; // notices stay as they are on the page (not part of the frame)

			$skipSidebarWidgets = $params['skipSidebarWidgets'] ?? false;
			if (!$skipSidebarWidgets)
			{
				if (!empty(\XF::options()->ussAccSpaSidebarWidgets))
				{
					$topWidgets = $templater->widgetPosition('pub_sidebar_top');
					$bottomWidgets = $templater->widgetPosition('pub_sidebar_bottom');
					$templater->modifySidebarHtml('_xfWidgetPositionPubSidebarTop', $topWidgets, 'prepend');
					$templater->modifySidebarHtml('_xfWidgetPositionPubSidebarBottom', $bottomWidgets, 'append');
				}

				$params['sidebar'] = $templater->getSidebarHtml();
				$params['sideNav'] = $templater->getSideNavHtml();
			}

			$app->fire('app_pub_render_page', [$app, &$params, $reply, $renderer]);

			// --- render: frame, then the pieces of the page chrome the client patches ---
			$html = $templater->renderTemplate(self::TEMPLATE, $params);

			$subNavHtml = $templater->renderMacro(self::TEMPLATE, 'sub_nav', [
				'selectedNavEntry' => $params['selectedNavEntry'],
				'selectedNavChildren' => $params['selectedNavChildren'],
			]);
			$navHtml = $templater->renderMacro(self::TEMPLATE, 'nav_list', [
				'navTree' => $params['navTree'],
				'pageSection' => $pageSection,
			]);
			$headHtml = $templater->renderMacro(self::TEMPLATE, 'head', [
				'head' => (isset($params['head']) && is_array($params['head'])) ? $params['head'] : [],
				'pageDescriptionMeta' => $params['pageDescriptionMeta'] ?? false,
			]);
			// the header quick-search row: its "This forum / This thread" constraints come from the page
			$searchHtml = $templater->renderMacro(self::TEMPLATE, 'search_row', [
				'searchConstraints' => $params['searchConstraints'] ?? null,
			]);

			// css / js / inline js / jsState now include everything the frame render added
			$output = $renderer->getHtmlOutputStructure($html);

			$title = self::getPageTitle($templater, $params);

			$content['html'] = $output;
			$content['uss'] = [
				'v' => 1,
				'template' => strval($params['template'] ?? ''),
				'containerKey' => strval($params['containerKey'] ?? ''),
				'contentKey' => strval($params['contentKey'] ?? ''),
				'section' => strval($pageSection ?? ''),
				'selectedNavId' => strval($selectedNavId ?? ''),
				'title' => $title,
				'canonical' => self::matchAttribute('#<link rel="canonical" href="([^"]*)"#', $headHtml),
				'description' => self::matchAttribute('#<meta name="description" content="([^"]*)"#', $headHtml),
				'styleId' => (int) $templater->getStyleId(),
				'languageId' => (int) ($templater->getLanguage() ? $templater->getLanguage()->getId() : 0),
				'userId' => (int) \XF::visitor()->user_id,
				'headHtml' => trim(strval($headHtml)),
				'navHtml' => trim(strval($navHtml)),
				'subNavHtml' => trim(strval($subNavHtml)),
				'searchHtml' => trim(strval($searchHtml)),
				'hasSidebar' => !empty($params['sidebar']),
				'hasSideNav' => !empty($params['sideNav']),
				// DESIGN.md B3 item 6: JS build + style revision; a mismatch makes the client reload
				'av' => State::assetRevision($templater->getStyle()),
				// DESIGN.md B3 item 8: the client shows error pages in place (0 = not an error)
				'error' => $reply->getResponseCode() >= 400 ? (int) $reply->getResponseCode() : 0,
			];
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
			unset($content['uss']);
		}

		return $content;
	}

	/**
	 * DESIGN.md B2 item 12: the client loads the URL normally and does not guess from the HTML.
	 * The body is the same for every visitor (guest-cache safe).
	 */
	public static function forceFull(string $reason): array
	{
		return [
			'status' => 'ok',
			'uss' => ['v' => 1, 'forceFull' => $reason],
		];
	}

	/**
	 * Pub\App::getNavigation() is protected (Pub/App.php:615-640): it includes the compiled
	 * navigation closure, runs it through Templater::renderNavigationClosure and fires
	 * navigation_setup.  Calling it (reflection invokes protected methods without setAccessible()
	 * since PHP 8.1) keeps the SPA frame identical to a full page.
	 */
	protected static function getNavigation(\XF\Pub\App $app, array $params, $selectedNav): array
	{
		$method = new \ReflectionMethod(\XF\Pub\App::class, 'getNavigation');
		$navigation = $method->invoke($app, $params, $selectedNav ?: '');

		return is_array($navigation) ? $navigation : ['tree' => [], 'flat' => []];
	}

	/**
	 * The exact <title> text of PAGE_CONTAINER:
	 * <title><xf:title formatter="%s | %s" fallback="{$xf.options.boardTitle}" page="{$pageNumber}" /></title>
	 * compiles to func('page_title', [formatter, fallback, page]) (Compiler/Tag/Title.php:43,
	 * Templater::fnPageTitle at Templater.php:3782) and is HTML-escaped; decoded here for document.title.
	 */
	protected static function getPageTitle(\XF\Template\Templater $templater, array $params): string
	{
		$titleHtml = $templater->func('page_title', [
			'%s | %s',
			\XF::options()->boardTitle,
			$params['pageNumber'] ?? null,
		], true);

		return html_entity_decode(strval($titleHtml), ENT_QUOTES | ENT_HTML5, 'UTF-8');
	}

	protected static function matchAttribute(string $regex, $html): string
	{
		if (is_string($html) && preg_match($regex, $html, $match))
		{
			return html_entity_decode($match[1], ENT_QUOTES | ENT_HTML5, 'UTF-8');
		}

		return '';
	}
}
