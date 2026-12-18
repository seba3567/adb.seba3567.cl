/**
 * Servidor HTTP del daemon ADB Workbench.
 *
 * Un solo proceso Bun que puede:
 *   1. exponer la API `/api/adb/*` y `/api/aosp/devices`,
 *   2. servir el build estático opcional del frontend (`ADB_STATIC_DIR`),
 *   3. aplicar rate limit por IP, headers de seguridad y logs básicos.
 *
 * Es autocontenido: no importa nada del sitio seba3567.cl, así que este
 * paquete puede publicarse como repositorio aparte.
 */

import { randomUUID } from 'node:crypto';
import { parseAospCatalogYaml } from './aosp-catalog.ts';
import {
	assertSafeBinding,
	type DaemonConfig,
	loadConfig,
	type RateLimitConfig,
} from './config.ts';
import fallbackCatalog from './data/aosp-fallback.json';
import { createAdbHandler } from './http.ts';
import {
	apiSecurityHeaders,
	clientIp,
	errorResponse,
	RateLimiter,
	securityHeaders,
} from './security.ts';
import { type AdbService, createAdbService } from './service.ts';
import { createStaticHandler } from './static.ts';
import {
	type CachedResource,
	etagFor,
	etagMatches,
	getUpstream,
} from './upstream-cache.ts';

export type AdbServerOptions = Partial<Omit<DaemonConfig, 'rateLimit'>> & {
	rateLimit?: Partial<RateLimitConfig>;
	/** Servicio inyectable (tests / embebido). */
	service?: AdbService;
};

const AOSP_MAX_BYTES = 2 * 1024 * 1024;
const AOSP_CACHE_CONTROL = 'public, max-age=60, stale-while-revalidate=3600';
const AOSP_FALLBACK_BYTES = new TextEncoder().encode(
	JSON.stringify(fallbackCatalog),
);
const AOSP_FALLBACK_RESOURCE: CachedResource = {
	body: AOSP_FALLBACK_BYTES,
	contentType: 'application/json; charset=utf-8',
	etag: etagFor(AOSP_FALLBACK_BYTES),
	fetchedAt: 0,
};

function cachedJsonResponse(
	req: Request,
	resource: CachedResource,
	extra: Record<string, string> = {},
): Response {
	const headers: Record<string, string> = {
		'Content-Type': 'application/json; charset=utf-8',
		'Cache-Control': AOSP_CACHE_CONTROL,
		ETag: resource.etag,
		Vary: 'Accept-Encoding',
		...securityHeaders(false),
		...extra,
	};
	if (etagMatches(req.headers.get('if-none-match'), resource.etag)) {
		return new Response(null, { status: 304, headers });
	}
	if (req.method.toUpperCase() === 'HEAD') {
		return new Response(null, { status: 200, headers });
	}
	return new Response(resource.body, { headers });
}

function transformAospYaml(
	raw: Uint8Array<ArrayBuffer>,
	source: string,
): Uint8Array<ArrayBuffer> {
	const text = new TextDecoder().decode(raw);
	const bundle = parseAospCatalogYaml(text, source);
	return new TextEncoder().encode(JSON.stringify(bundle));
}

function mergeConfig(
	base: DaemonConfig,
	options: AdbServerOptions,
): DaemonConfig {
	const { service: _service, rateLimit, ...rest } = options;
	const defined = Object.fromEntries(
		Object.entries(rest).filter(([, value]) => value !== undefined),
	);
	return {
		...base,
		...defined,
		rateLimit: { ...base.rateLimit, ...rateLimit },
	} as DaemonConfig;
}

export function createAdbServer(options: AdbServerOptions = {}) {
	const cfg = mergeConfig(loadConfig(), options);
	assertSafeBinding(cfg);

	const service =
		options.service ??
		createAdbService({
			binary: cfg.binary,
			maxApkBytes: cfg.maxApkBytes,
			maxOutputBytes: cfg.maxOutputBytes,
			uploadsDir: cfg.uploadsDir,
			devicesCacheTtlMs: cfg.devicesCacheTtlMs,
			versionCacheTtlMs: cfg.versionCacheTtlMs,
			maxConcurrentLogcat: cfg.maxConcurrentLogcat,
			readOnly: cfg.readOnly,
			maxBackupBytes: cfg.maxBackupBytes,
			backupTimeoutMs: cfg.backupTimeoutMs,
			maxConcurrentCommands: cfg.maxConcurrentCommands,
			infoCacheTtlMs: cfg.infoCacheTtlMs,
			queryCacheTtlMs: cfg.queryCacheTtlMs,
		});
	void service.cleanupTempUploads().catch(() => undefined);

	const adbHandler = createAdbHandler(service, {
		token: cfg.token,
		protectReads: cfg.protectReads,
		maxApkBytes: cfg.maxApkBytes,
		maxJsonBytes: cfg.maxJsonBytes,
	});

	const staticHandler = cfg.apiOnly
		? null
		: createStaticHandler({
				root: cfg.staticDir,
				spaFallback: cfg.spaFallback,
				fallbackStatus: 200,
				fallbackHeaders: { 'X-Robots-Tag': 'noindex' },
			});

	const limiter = new RateLimiter(cfg.rateLimit.windowMs, cfg.rateLimit.max);
	const authFailLimiter = new RateLimiter(
		cfg.rateLimit.windowMs,
		cfg.authFailMax,
	);

	return Bun.serve({
		port: cfg.port,
		hostname: cfg.host,
		idleTimeout: cfg.idleTimeout,
		async fetch(req, server) {
			const started = performance.now();
			const url = new URL(req.url);
			const method = req.method.toUpperCase();
			const requestId =
				req.headers.get('x-request-id')?.slice(0, 64) || randomUUID();
			let response: Response;
			let ip = 'unknown';

			try {
				if (url.pathname.startsWith('/api/')) {
					ip = clientIp(
						req,
						server.requestIP(req)?.address ?? null,
						cfg.trustProxy,
					);
					const decision = limiter.check(ip);
					const authBlocked =
						url.pathname.startsWith('/api/adb') &&
						cfg.authFailMax > 0 &&
						!authFailLimiter.blocked(ip).allowed;
					if (!decision.allowed) {
						response = errorResponse(
							'rate_limited',
							'Too many requests.',
							429,
							{ 'Retry-After': String(decision.retryAfterSec) },
						);
					} else if (authBlocked) {
						const retry = authFailLimiter.blocked(ip).retryAfterSec;
						response = errorResponse(
							'too_many_auth_failures',
							'Too many failed authentication attempts. Try again later.',
							429,
							{ 'Retry-After': String(retry) },
						);
					} else if (url.pathname === '/api/health') {
						if (method !== 'GET' && method !== 'HEAD') {
							response = errorResponse('method_not_allowed', 'Use GET.', 405);
						} else if (method === 'HEAD') {
							response = new Response(null, {
								status: 200,
								headers: {
									'Content-Type': 'application/json; charset=utf-8',
									...apiSecurityHeaders(),
								},
							});
						} else {
							response = new Response(JSON.stringify({ ok: true }), {
								status: 200,
								headers: {
									'Content-Type': 'application/json; charset=utf-8',
									...apiSecurityHeaders(),
								},
							});
						}
					} else if (url.pathname === '/api/aosp/devices') {
						if (method !== 'GET' && method !== 'HEAD') {
							response = errorResponse('method_not_allowed', 'Use GET.', 405);
						} else if (!cfg.aospUrl) {
							response = cachedJsonResponse(req, AOSP_FALLBACK_RESOURCE);
						} else {
							try {
								const resource = await getUpstream({
									name: 'aosp-devices-catalog',
									url: cfg.aospUrl,
									headers: { Accept: 'text/plain' },
									ttlMs: cfg.aospTtlMs,
									dir: cfg.cacheDir,
									maxBytes: AOSP_MAX_BYTES,
									transform: (raw) => transformAospYaml(raw, cfg.aospUrl),
								});
								response = cachedJsonResponse(req, resource);
							} catch (err) {
								console.warn(
									'[adb-daemon] AOSP upstream failed, using bundled catalog',
									err,
								);
								response = cachedJsonResponse(req, AOSP_FALLBACK_RESOURCE, {
									'X-Aosp-Fallback': '1',
									'Cache-Control': 'no-cache',
								});
							}
						}
					} else {
						const adbResponse = await adbHandler(req);
						if (
							adbResponse?.headers.get('x-auth-failed') === '1' &&
							cfg.token
						) {
							// Solo los fallos reales de token cuentan para el limiter;
							// un 403 por read_only o CSRF no bloquea al usuario legítimo.
							authFailLimiter.check(ip);
							adbResponse.headers.delete('x-auth-failed');
						}
						response =
							adbResponse ??
							errorResponse('not_found', 'Unknown endpoint.', 404);
					}
				} else if (method !== 'GET' && method !== 'HEAD') {
					response = new Response('Method not allowed', {
						status: 405,
						headers: securityHeaders(false),
					});
				} else if (!staticHandler) {
					response = new Response(
						'Static serving is disabled on this process.',
						{
							status: 404,
							headers: securityHeaders(false),
						},
					);
				} else {
					response = await staticHandler(req);
				}
			} catch (err) {
				console.error('[adb-daemon] unhandled error', err);
				response = errorResponse('internal', 'Internal error.', 500);
			}

			try {
				response.headers.set('X-Request-Id', requestId);
			} catch {
				// headers inmutables (p. ej. Response de un fetch upstream)
			}

			if (
				cfg.logRequests &&
				!(url.pathname === '/api/health' && response.status === 200)
			) {
				const duration = Math.round(performance.now() - started);
				const isControl =
					url.pathname.startsWith('/api/adb') && method !== 'GET';
				const prefix = isControl
					? `[adb-daemon] audit requestId=${requestId}`
					: '[adb-daemon]';
				console.log(
					`${prefix} ${method} ${url.pathname} ${response.status} ${duration}ms`,
				);
			}

			return response;
		},
	});
}
