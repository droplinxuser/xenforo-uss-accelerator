<?php

namespace USS\Accelerator\Spa;

use XF\Mvc\Renderer\Json;
use XF\Mvc\Reply\AbstractReply;

use function count, is_array, json_encode, reset;

/**
 * Feature B: the renderer for the "ussspa" response type (DESIGN.md B2, CRITICAL correction).
 *
 * The renderer factory (App.php:1863-1890) asks the renderer.unknown callback for every type it does
 * not know; State::registerRenderer() wraps that callback so "ussspa" maps to this class while
 * State::$active is true.  The factory then runs extendClass() on it, so other add-ons can extend it.
 *
 * It is a JSON renderer (application/json, Json::initialize()) with three differences:
 *  - getResponseType() is "ussspa", so AbstractRenderer::renderViewObject() (AbstractRenderer.php:85-95)
 *    looks for renderUssspa(), which no view has: a view's renderJson() never runs.
 *  - View replies always render the HTML output (the view's renderHtml() or its template, exactly
 *    what Html::renderView() renders for the full page), then Frame::build() wraps them in the frame.
 *  - The reply's JSON params (Reply::setJsonParam, meant for XHR callers) are not added: the SPA body
 *    holds only what the HTML page for the URL holds.
 * Redirect replies keep XF's JSON shape; Message and Error replies keep theirs plus the framed page
 * HTML (an Error reply is answered with status "error", its errors and the framed error page).
 */
class Renderer extends Json
{
	/** core encodes with JSON_PRETTY_PRINT (Json.php:12); SPA frames are compact */
	protected $encodeModifiers = JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE;

	#[\Override]
	public function getResponseType()
	{
		return State::RESPONSE_TYPE;
	}

	#[\Override]
	public function renderView($viewName, $templateName, array $params = [])
	{
		if (State::$forceFull !== '')
		{
			// not rendered at all (a raw file view would otherwise stream its body)
			return ['status' => 'ok'];
		}

		return [
			'status' => 'ok',
			'html' => $this->renderHtmlFallback($viewName, $templateName, $params),
		];
	}

	/**
	 * Core returns {status, message} without HTML for a Message reply (Json.php:33-39).  For an SPA
	 * navigation the page needs the message_page body that Html::renderMessage() renders
	 * (Html.php:28-34), so add it in the same html structure a View reply gets.
	 */
	#[\Override]
	public function renderMessage($message)
	{
		$output = parent::renderMessage($message);

		if (State::$forceFull !== '' || !is_array($output) || isset($output['html']))
		{
			return $output;
		}

		try
		{
			$app = \XF::app();
			$output['html'] = $this->renderHtmlFallback(
				'XF:MessagePage',
				$app['app.defaultType'] . ':message_page',
				['message' => $message]
			);
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
		}

		return $output;
	}

	/**
	 * DESIGN.md B3 item 8: an Error reply (404, 403, a validation error on a GET) is rendered the
	 * way Html::renderErrors() renders it for the full page (Html.php:36-43: view XF:Error, template
	 * error, the same params) and framed like a View, so the client shows it in place and keeps the
	 * history entry instead of a second, full request.  The HTTP status stays what the reply set.
	 * `status` stays "error" and `errors` stays as core sends it, for anything reading the JSON.
	 */
	#[\Override]
	public function renderErrors(array $errors)
	{
		if (State::$forceFull !== '')
		{
			return ['status' => 'error'];
		}

		try
		{
			$app = \XF::app();
			$output = $this->renderView('XF:Error', $app['app.defaultType'] . ':error', [
				'errors' => $errors,
				'error' => count($errors) == 1 ? reset($errors) : false,
			]);
			$output['status'] = 'error';
			$output['errors'] = $errors;

			return $output;
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
		}

		return parent::renderErrors($errors);
	}

	/**
	 * The HTML renderer answers a temporary redirect with an uncacheable 303 (Html.php:22-26); as JSON
	 * it is a 200, which the guest fastcgi_cache would store under the "?_ussSpa=1" key and replay
	 * (threads/x/latest, threads/x/unread ...).  X-Accel-Expires: 0 tells nginx not to cache it; nginx
	 * never passes X-Accel-* headers on to the client.  Permanent redirects stay cacheable, like the
	 * 301 of a full page.
	 */
	#[\Override]
	public function renderRedirect($url, $type, $message = '')
	{
		if ($type !== 'permanent')
		{
			$this->response->header('X-Accel-Expires', '0');
		}

		return parent::renderRedirect($url, $type, $message);
	}

	/**
	 * Runs after App::renderPage() (which returns non-HTML content unwrapped, App.php:2566-2583), so
	 * the templater holds every page param the content template set (breadcrumbs, title, sidebar ...).
	 * Frame::build() only frames View / Message replies.
	 */
	#[\Override]
	public function postFilter($content, AbstractReply $reply)
	{
		if (!is_array($content))
		{
			return parent::postFilter($content, $reply); // core logs the error and sends []
		}

		if (State::$forceFull !== '')
		{
			$content = [
				'status' => 'ok',
				'uss' => ['v' => 1, 'forceFull' => State::$forceFull],
			];
			$this->response->header('X-Accel-Expires', '0');
		}
		else
		{
			try
			{
				$content = Frame::build($this, $content, $reply);
			}
			catch (\Throwable $e)
			{
				\XF::logException($e, false, 'USS Accelerator: ');
			}

			if (!$reply->getViewOption('skipDefaultJsonParams'))
			{
				$content = $this->addDefaultJsonParams($content);
			}
		}

		$json = json_encode($this->prepareJsonEncode($content), $this->encodeModifiers);

		return $json === false ? '{"status":"error"}' : $json;
	}

	/**
	 * Guest SPA JSON is stored by nginx and replayed to every guest: drop the job-manager state
	 * (only present when job.manager was instantiated, Json.php:221-240) and debug timings.
	 * `visitor` is only added for members by core (Json.php:209-219).
	 */
	#[\Override]
	protected function addDefaultJsonParams(array $content)
	{
		$content = parent::addDefaultJsonParams($content);

		if (!\XF::visitor()->user_id)
		{
			unset($content['job'], $content['debug']);
		}

		return $content;
	}
}
