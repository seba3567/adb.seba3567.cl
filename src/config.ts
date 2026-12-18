/**
 * Configuración del daemon, leída del entorno una sola vez.
 *
 * Los valores numéricos se validan y acotan para que un typo o un env
 * hostil no deje al proceso con 0 MB de APK, timeouts negativos o un
 * body sin límite. El binding seguro se valida aparte en
 * `assertSafeBinding`.
 */

import { resolve } from 'node:path';

export type RateLimitConfig = {
	windowMs: number;
	max: number;
};

export type DaemonConfig = {
	port: number;
	host: string;
	staticDir: string;
	spaFallback: string;
	apiOnly: boolean;
	token: string;
	binary: string;
	maxApkBytes: number;
	maxJsonBytes: number;
	maxOutputBytes: number;
	uploadsDir: string;
	cacheDir: string;
	aospUrl: string;
	aospTtlMs: number;
	rateLimit: RateLimitConfig;
	protectReads: boolean;
	trustProxy: boolean;
	allowOpenControl: boolean;
	logRequests: boolean;
	idleTimeout: number;
	maxConcurrentLogcat: number;
	devicesCacheTtlMs: number;
	versionCacheTtlMs: number;
	readOnly: boolean;
	maxBackupBytes: number;
	backupTimeoutMs: number;
	maxConcurrentCommands: number;
	infoCacheTtlMs: number;
	queryCacheTtlMs: number;
	authFailMax: number;
};

type Env = Record<string, string | undefined>;

function str(env: Env, key: string, fallback: string): string {
	const value = env[key];
	return value === undefined || value.trim() === '' ? fallback : value.trim();
}

function int(
	env: Env,
	key: string,
	fallback: number,
	min: number,
	max: number,
): number {
	const raw = env[key];
	if (raw === undefined || raw.trim() === '') return fallback;
	const value = Number.parseInt(raw, 10);
	if (!Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(min, value));
}

function bool(env: Env, key: string, fallback: boolean): boolean {
	const raw = env[key];
	if (raw === undefined || raw.trim() === '') return fallback;
	return raw === '1' || raw.toLowerCase() === 'true';
}

export function loadConfig(
	env: Env = Bun.env,
	cwd = process.cwd(),
): DaemonConfig {
	const maxApkMb = int(env, 'ADB_MAX_APK_MB', 256, 1, 2048);
	const maxJsonKb = int(env, 'ADB_MAX_JSON_KB', 64, 4, 1024);
	const maxOutputKb = int(env, 'ADB_MAX_OUTPUT_KB', 256, 16, 4096);
	const maxBackupMb = int(env, 'ADB_MAX_BACKUP_MB', 2048, 1, 16384);

	return {
		port: int(env, 'ADB_PORT', 3002, 1, 65535),
		host: str(env, 'ADB_HOST', '127.0.0.1'),
		staticDir: resolve(cwd, str(env, 'ADB_STATIC_DIR', 'public')),
		spaFallback: str(env, 'ADB_SPA_FALLBACK', '404.html'),
		apiOnly:
			bool(env, 'ADB_API_ONLY', false) || !bool(env, 'ADB_SERVE_STATIC', true),
		token: (env.ADB_ACCESS_TOKEN ?? '').trim(),
		binary: str(env, 'ADB_BIN', 'adb'),
		maxApkBytes: maxApkMb * 1024 * 1024,
		maxJsonBytes: maxJsonKb * 1024,
		maxOutputBytes: maxOutputKb * 1024,
		uploadsDir: resolve(cwd, str(env, 'ADB_UPLOADS_DIR', 'var/adb-uploads')),
		cacheDir: resolve(cwd, str(env, 'ADB_CACHE_DIR', 'var/cache')),
		aospUrl: str(env, 'ADB_AOSP_URL', ''),
		aospTtlMs: int(env, 'ADB_AOSP_TTL_MS', 15 * 60_000, 10_000, 86_400_000),
		rateLimit: {
			windowMs: int(env, 'ADB_RATE_LIMIT_WINDOW_MS', 60_000, 1_000, 86_400_000),
			max: int(env, 'ADB_RATE_LIMIT_MAX', 180, 0, 100_000),
		},
		protectReads: bool(env, 'ADB_PROTECT_READS', false),
		trustProxy: bool(env, 'ADB_TRUST_PROXY', false),
		allowOpenControl: bool(env, 'ADB_ALLOW_OPEN_CONTROL', false),
		logRequests: bool(env, 'ADB_LOG_REQUESTS', true),
		idleTimeout: int(env, 'ADB_IDLE_TIMEOUT', 60, 5, 255),
		maxConcurrentLogcat: int(env, 'ADB_MAX_LOGCAT_STREAMS', 16, 1, 512),
		devicesCacheTtlMs: int(env, 'ADB_DEVICES_TTL_MS', 750, 0, 10_000),
		versionCacheTtlMs: int(env, 'ADB_VERSION_TTL_MS', 30_000, 0, 300_000),
		readOnly: bool(env, 'ADB_READ_ONLY', false),
		maxBackupBytes: maxBackupMb * 1024 * 1024,
		backupTimeoutMs: int(
			env,
			'ADB_BACKUP_TIMEOUT_MS',
			10 * 60_000,
			10_000,
			3_600_000,
		),
		maxConcurrentCommands: int(env, 'ADB_MAX_CONCURRENT_COMMANDS', 8, 1, 128),
		infoCacheTtlMs: int(env, 'ADB_INFO_TTL_MS', 1500, 0, 60_000),
		queryCacheTtlMs: int(env, 'ADB_QUERY_TTL_MS', 1500, 0, 60_000),
		authFailMax: int(env, 'ADB_AUTH_FAIL_MAX', 12, 0, 10_000),
	};
}

export function isLoopbackHost(host: string): boolean {
	const value = host
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/g, '');
	return (
		value === 'localhost' ||
		value === '::1' ||
		value === '0:0:0:0:0:0:0:1' ||
		/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value)
	);
}

/**
 * Sin token, el daemon solo puede escuchar en loopback.
 *
 * Antes, un `ADB_HOST=0.0.0.0` con `ADB_ACCESS_TOKEN` vacío dejaba
 * shell/reboot/install abiertos en toda la red con apenas un warning en
 * el log. Ahora el arranque falla salvo que se pida explícitamente
 * `ADB_ALLOW_OPEN_CONTROL=1` (pensado solo para desarrollo aislado).
 */
export function assertSafeBinding(config: DaemonConfig): void {
	if (
		!config.token &&
		!config.allowOpenControl &&
		!isLoopbackHost(config.host)
	) {
		throw new Error(
			`Refusing to listen on ${config.host} without ADB_ACCESS_TOKEN. ` +
				'Set ADB_ACCESS_TOKEN (recommended) or ADB_ALLOW_OPEN_CONTROL=1 for a local-only test.',
		);
	}
}
