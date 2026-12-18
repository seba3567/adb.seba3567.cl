import { describe, expect, test } from 'bun:test';
import { assertSafeBinding, isLoopbackHost, loadConfig } from './config.ts';

describe('config', () => {
	test('valores por defecto seguros', () => {
		const cfg = loadConfig({}, '/tmp/adb-daemon');
		expect(cfg.host).toBe('127.0.0.1');
		expect(cfg.port).toBe(3002);
		expect(cfg.staticDir).toEndWith('public');
		expect(cfg.aospUrl).toBe('');
		expect(cfg.rateLimit.max).toBe(180);
		expect(cfg.maxApkBytes).toBe(256 * 1024 * 1024);
		expect(cfg.readOnly).toBe(false);
		expect(cfg.maxBackupBytes).toBe(2048 * 1024 * 1024);
		expect(cfg.maxConcurrentCommands).toBe(8);
		expect(cfg.infoCacheTtlMs).toBe(1500);
		expect(cfg.authFailMax).toBe(12);
	});

	test('lee ADB_READ_ONLY, límites de backup, concurrencia y caches', () => {
		const cfg = loadConfig(
			{
				ADB_READ_ONLY: '1',
				ADB_MAX_BACKUP_MB: '999999',
				ADB_BACKUP_TIMEOUT_MS: '1',
				ADB_MAX_CONCURRENT_COMMANDS: '0',
				ADB_INFO_TTL_MS: '-5',
				ADB_QUERY_TTL_MS: '999999',
				ADB_AUTH_FAIL_MAX: '-1',
			},
			'/tmp',
		);
		expect(cfg.readOnly).toBe(true);
		expect(cfg.maxBackupBytes).toBe(16384 * 1024 * 1024);
		expect(cfg.backupTimeoutMs).toBe(10_000);
		expect(cfg.maxConcurrentCommands).toBe(1);
		expect(cfg.infoCacheTtlMs).toBe(0);
		expect(cfg.queryCacheTtlMs).toBe(60_000);
		expect(cfg.authFailMax).toBe(0);
	});

	test('acota valores fuera de rango en vez de aceptar basura', () => {
		const cfg = loadConfig(
			{
				ADB_PORT: '99999',
				ADB_MAX_APK_MB: '-5',
				ADB_MAX_JSON_KB: '999999',
				ADB_RATE_LIMIT_MAX: '-1',
			},
			'/tmp/adb-daemon',
		);
		expect(cfg.port).toBe(65535);
		expect(cfg.maxApkBytes).toBe(1 * 1024 * 1024);
		expect(cfg.maxJsonBytes).toBe(1024 * 1024);
		expect(cfg.rateLimit.max).toBe(0);
	});

	test('ADB_SERVE_STATIC=false y ADB_API_ONLY activan apiOnly', () => {
		expect(loadConfig({ ADB_SERVE_STATIC: 'false' }, '/tmp').apiOnly).toBe(
			true,
		);
		expect(loadConfig({ ADB_API_ONLY: '1' }, '/tmp').apiOnly).toBe(true);
		expect(loadConfig({}, '/tmp').apiOnly).toBe(false);
	});

	test('binding sin token solo se permite en loopback o con flag explícito', () => {
		const loopback = loadConfig({ ADB_HOST: '127.0.0.1' }, '/tmp');
		expect(isLoopbackHost(loopback.host)).toBe(true);
		expect(() => assertSafeBinding(loopback)).not.toThrow();

		const lan = loadConfig({ ADB_HOST: '0.0.0.0' }, '/tmp');
		expect(isLoopbackHost(lan.host)).toBe(false);
		expect(() => assertSafeBinding(lan)).toThrow(/ADB_ACCESS_TOKEN/);

		expect(() =>
			assertSafeBinding({ ...lan, allowOpenControl: true }),
		).not.toThrow();
		expect(() => assertSafeBinding({ ...lan, token: 'secret' })).not.toThrow();
	});
});
