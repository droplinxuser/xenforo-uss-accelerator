<?php

namespace USS\Accelerator\Listener;

use USS\Accelerator\Defer;
use USS\Accelerator\RenderCache;
use USS\Accelerator\Spa\Frame;
use USS\Accelerator\Timing;
use XF\App;
use XF\Entity\Option;
use XF\Http\Response;
use XF\Mvc\Controller;
use XF\Mvc\Dispatcher;
use XF\Mvc\Entity\Entity;
use XF\Mvc\ParameterBag;
use XF\Mvc\Renderer\AbstractRenderer;
use XF\Mvc\Reply\AbstractReply;
use XF\Mvc\RouteMatch;
use XF\Pub\App as PubApp;

/**
 * Code event listeners for Feature A (DESIGN.md A1, A6, A7). Every method fails open.
 */
class Perf
{
	/**
	 * app_pub_complete (src/XF/Pub/App.php:523), after the session save: Server-Timing headers,
	 * then register the post-response flush.
	 */
	public static function appPubComplete(PubApp $app, Response &$response): void
	{
		try
		{
			Timing::apply($app, $response);
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
		}

		try
		{
			Defer::arm($app, $response);
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
		}
	}

	/**
	 * app_registry_preload (src/XF/App.php getPreloadExtraKeys(), fired from App::setup() for every
	 * app type, after the core registry preload and before app_setup): the render epoch and the SPA
	 * frame-region map come in the same registry read as the other add-ons' extra keys.
	 *
	 * @param list<string> $keys
	 */
	public static function appRegistryPreload(App $app, array &$keys): void
	{
		$keys[] = RenderCache::EPOCH_REGISTRY_KEY;
		$keys[] = Frame::REGISTRY_KEY;
	}

	/**
	 * dispatcher_pre_dispatch (src/XF/Mvc/Dispatcher.php:96, fired only from Dispatcher::run(),
	 * which only XF\App::run() calls): this request will reach app_pub_complete, so Defer may hold
	 * closures for the post-response flush.
	 */
	public static function dispatcherPreDispatch(Dispatcher $dispatcher, RouteMatch $routeMatch): void
	{
		Defer::markDispatching();
	}

	/**
	 * dispatcher_pre_render (src/XF/Mvc/Dispatcher.php:407). No hint exists for this event; it
	 * fires once per request and returns after one memoised option check when timing is off.
	 */
	public static function dispatcherPreRender(Dispatcher $dispatcher, AbstractReply $reply, $responseType): void
	{
		Timing::renderStart();
	}

	/**
	 * dispatcher_post_render (src/XF/Mvc/Dispatcher.php:421).
	 */
	public static function dispatcherPostRender(Dispatcher $dispatcher, &$content, AbstractReply $reply, AbstractRenderer $renderer, Response $response): void
	{
		Timing::renderEnd();
	}

	/**
	 * controller_post_dispatch, hint XF\Pub\Controller\ThreadController (Mvc/Controller.php:390):
	 * record the page's posts for the batched render-cache fetch.
	 */
	public static function threadPostDispatch(Controller $controller, $action, ParameterBag $params, AbstractReply &$reply): void
	{
		try
		{
			RenderCache::recordReply($reply);
		}
		catch (\Throwable $e)
		{
			RenderCache::fail($e);
		}
	}

	/**
	 * entity_post_save, hinted once per entity class whose changes can alter rendered post HTML
	 * (BbCode, BbCodeMediaSite, Smilie, Option, Phrase, Style, StyleProperty, Template,
	 * TemplateModification, Language, AddOn, RouteFilter, Route: bodies hold router output such as
	 * attachment, member and quote links, Mvc/Router.php routeFiltersOut). Fires inside the save transaction
	 * (Mvc/Entity/Entity.php:1336, commit at 1348-1351), so the bump is queued with \XF::runOnce()
	 * under one key: a style import that saves thousands of templates bumps the epoch once.
	 */
	public static function renderEpochSave(Entity $entity): void
	{
		try
		{
			if ($entity instanceof Option && !$entity->isChanged('option_value'))
			{
				return;
			}
			// our own add-on row: uninstall marks it in progress after uninstallStep1 removed the epoch, and a
			// bump would re-create it. Turning the add-on on still bumps (edits made while it was off were not
			// seen); install and upgrade bump in Setup.
			if ($entity instanceof \XF\Entity\AddOn && $entity->addon_id === 'USS/Accelerator' && !$entity->isChanged('active'))
			{
				return;
			}

			RenderCache::queueEpochBump();
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
		}
	}

	/**
	 * entity_post_delete, same hints as renderEpochSave (Mvc/Entity/Entity.php:1733).
	 */
	public static function renderEpochDelete(Entity $entity): void
	{
		try
		{
			// uninstall: its data clean-up deletes our own xf_addon row, options, phrases, templates and routes
			// with our listeners still loaded; a bump here would re-create the registry key uninstallStep1
			// removed. An upgrade that drops one of our own rows is covered by postUpgrade's bump.
			if ($entity->isValidColumn('addon_id') && $entity->get('addon_id') === 'USS/Accelerator')
			{
				return;
			}

			RenderCache::queueEpochBump();
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
		}
	}
}
