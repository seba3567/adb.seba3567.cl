#!/usr/bin/env bun
/**
 * Entrypoint del daemon ADB Workbench.
 *
 * Uso:
 *   bun run src/cli.ts [--api-only] [--static-dir <dir>] [--port <n>] [--host <host>]
 *
 * Variables de entorno: ver `.env.example` y `README.md`.
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { assertSafeBinding, loadConfig } from './config.ts';
import { createAdbServer } from './server.ts';
import { createAdbService } from './service.ts';

type CliArgs = {
	apiOnly: boolean;
	staticDir?: string;
	port?: number;
	host?: string;
	help: boolean;
	version: boolean;
};

const VERSION = '0.3.0';

function parseArgs(argv: string[]): CliArgs {
	const args: CliArgs = {
		apiOnly: false,
		help: false,
		version: false,
	};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--api-only') args.apiOnly = true;
		else if (arg === '--help' || arg === '-h') args.help = true;
		else if (arg === '--version' || arg === '-v') args.version = true;
		else if (arg === '--static-dir') {
			args.staticDir = argv[++i];
		} else if (arg.startsWith('--static-dir=')) {
			args.staticDir = arg.slice('--static-dir='.length);
		} else if (arg === '--port') {
			args.port = Number.parseInt(argv[++i] ?? '', 10);
		} else if (arg.startsWith('--port=')) {
			args.port = Number.parseInt(arg.slice('--port='.length), 10);
		} else if (arg === '--host') {
			args.host = argv[++i];
		} else if (arg.startsWith('--host=')) {
			args.host = arg.slice('--host='.length);
		} else {
			throw new Error(`Unknown argument: ${arg}`);
		}
	}
	return args;
}

function printHelp(): void {
	console.log(`adb-workbench-daemon ${VERSION}

Usage:
  bun run src/cli.ts [options]

Options:
  --api-only            Do not serve static files (API only)
  --static-dir <dir>    Directory with the built frontend (default: public)
  --port <n>            TCP port (default: 3002, env ADB_PORT)
  --host <host>         Bind address (default: 127.0.0.1, env ADB_HOST)
  --version, -v         Print version
  --help, -h            Show this help

Environment:
  ADB_ACCESS_TOKEN      Token for control endpoints (x-adb-token or Bearer)
  ADB_BIN               Path to adb (default: adb)
  ADB_HOST              Bind address (keep 127.0.0.1 behind a reverse proxy)
  ADB_PORT              TCP port (default: 3002)
  ADB_ALLOW_OPEN_CONTROL=1  Allow a non-loopback bind without token (unsafe)
`);
}

async function main(): Promise<void> {
	let args: CliArgs;
	try {
		args = parseArgs(Bun.argv.slice(2));
	} catch (err) {
		console.error(`[adb-daemon] ${err instanceof Error ? err.message : err}`);
		process.exit(2);
	}
	if (args.help) {
		printHelp();
		return;
	}
	if (args.version) {
		console.log(VERSION);
		return;
	}

	const config = loadConfig();
	if (args.apiOnly) config.apiOnly = true;
	if (args.staticDir) {
		config.staticDir = resolve(process.cwd(), args.staticDir);
	}
	if (args.port !== undefined) {
		if (!Number.isInteger(args.port) || args.port < 1 || args.port > 65535) {
			console.error(
				'[adb-daemon] --port must be an integer between 1 and 65535',
			);
			process.exit(2);
		}
		config.port = args.port;
	}
	if (args.host) config.host = args.host;
	assertSafeBinding(config);

	const service = createAdbService({
		binary: config.binary,
		maxApkBytes: config.maxApkBytes,
		maxOutputBytes: config.maxOutputBytes,
		uploadsDir: config.uploadsDir,
		devicesCacheTtlMs: config.devicesCacheTtlMs,
		versionCacheTtlMs: config.versionCacheTtlMs,
		maxConcurrentLogcat: config.maxConcurrentLogcat,
		readOnly: config.readOnly,
		maxBackupBytes: config.maxBackupBytes,
		backupTimeoutMs: config.backupTimeoutMs,
		maxConcurrentCommands: config.maxConcurrentCommands,
		infoCacheTtlMs: config.infoCacheTtlMs,
		queryCacheTtlMs: config.queryCacheTtlMs,
	});

	const server = createAdbServer({ ...config, service });
	const version = await service.version();

	console.log(
		`[adb-daemon] v${VERSION} listening on http://${config.host}:${server.port}`,
	);
	console.log(
		`[adb-daemon] static: ${config.apiOnly ? 'disabled' : config.staticDir}`,
	);
	console.log(
		`[adb-daemon] adb: ${version.available ? version.version : `NOT AVAILABLE (${version.error})`}`,
	);
	if (!config.apiOnly && !existsSync(config.staticDir)) {
		console.warn(
			`[adb-daemon] static dir does not exist yet: ${config.staticDir}`,
		);
	}
	if (config.readOnly) {
		console.log(
			'[adb-daemon] ADB_READ_ONLY=1: shell, reboot, install, package actions y wireless bloqueados; lectura y backups permitidos.',
		);
	}
	if (!config.token) {
		console.warn(
			'[adb-daemon] ADB_ACCESS_TOKEN is empty: control endpoints are OPEN. ' +
				(config.allowOpenControl
					? 'ADB_ALLOW_OPEN_CONTROL is set; do not expose this instance.'
					: 'Set ADB_ACCESS_TOKEN before exposing the daemon publicly.'),
		);
	} else {
		console.log(
			`[adb-daemon] control endpoints require x-adb-token (reads ${config.protectReads ? 'also protected' : 'public'})`,
		);
	}
	if (config.aospUrl) {
		console.log(`[adb-daemon] AOSP catalog: ${config.aospUrl}`);
	} else {
		console.log(
			'[adb-daemon] AOSP catalog: bundled fallback (ADB_AOSP_URL empty)',
		);
	}

	for (const signal of ['SIGINT', 'SIGTERM'] as const) {
		process.on(signal, () => {
			console.log(`\n[adb-daemon] ${signal} received, closing`);
			void server.stop();
			process.exit(0);
		});
	}
}

if (import.meta.main) {
	void main();
}
