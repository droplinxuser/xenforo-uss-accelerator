<?php

namespace USS\Accelerator\Realtime;

/**
 * HS256 JSON Web Tokens for Centrifugo (client.token.hmac_secret_key).  XF's vendor/web-token ships no
 * HMAC algorithm, and the format is three base64url parts, so this needs no library.
 */
final class Jwt
{
	public static function hs256(array $claims, string $secret): string
	{
		$header = self::b64((string) json_encode(['alg' => 'HS256', 'typ' => 'JWT']));
		$payload = self::b64((string) json_encode($claims, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
		$data = $header . '.' . $payload;

		return $data . '.' . self::b64(hash_hmac('sha256', $data, $secret, true));
	}

	private static function b64(string $raw): string
	{
		return rtrim(strtr(base64_encode($raw), '+/', '-_'), '=');
	}
}
