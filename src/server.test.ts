import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AdbRunner, RunOptions, SpawnedAdb } from './runner.ts';
import { createAdbServer } from './server.ts';
import { AdbService } from './service.ts';
import type { AdbVersionInfo, CaptureResult, ExecResult } from './types.ts';

class ServerFakeRunner implements AdbRunner {
	readonly binary = 'adb-fake';
	readonly calls: string[][] = [];

	async version(): Promise<AdbVersionInfo> {
		return {
			available: true,
			version: '1.0.41 (37.0.3)',
			binary: this.binary,
			error: null,
		};
	}

	async run(args: string[], _opts?: RunOptions): Promise<ExecResult> {
		this.calls.push(args);
		if (args[0] === 'devices') {
			return {
				stdout:
					'List of devices attached\nABC123 device product:a model:Pixel_5 device:redfin transport_id:1\n',
				stderr: '',
				exitCode: 0,
				durationMs: 1,
				truncated: false,
			};
		}
		return {
			stdout: args.includes('shell') ? 'okay\n' : 'Success\n',
			stderr: '',
			exitCode: 0,
			durationMs: 1,
			truncated: false,
		};
	}

	async capture(): Promise<CaptureResult> {
		return {
			bytes: new Uint8Array(),
			stderr: '',
			exitCode: 1,
			truncated: false,
		};
	}

	spawn(): SpawnedAdb {
		throw new Error('not implemented');
	}

	async *stream(): AsyncGenerator<Uint8Array, void, void> {
		yield new TextEncoder().encode('I/x: hola\n');
	}
}

function makeService(): AdbService {
	return new AdbService({ runner: new ServerFakeRunner() });
}

const servers: Array<ReturnType<typeof createAdbServer>> = [];

function start(options: Parameters<typeof createAdbServer>[0] = {}) {
	const server = createAdbServer({
		port: 0,
		host: '127.0.0.1',
		apiOnly: true,
		logRequests: false,
		rateLimit: { windowMs: 60_000, max: 10_000 },
		service: makeService(),
		...options,
	});
	servers.push(server);
	return server;
}

afterEach(() => {
	for (const server of servers.splice(0)) {
		void server.stop(true);
	}
});

describe('createAdbServer', () => {
	test('health responde JSON con headers de seguridad y rechaza POST', async () => {
		const server = start({ token: 'secret' });
		const base = `http://127.0.0.1:${server.port}`;

		const res = await fetch(`${base}/api/health`);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true });
		expect(res.headers.get('x-content-type-options')).toBe('nosniff');
		expect(res.headers.get('cache-control')).toBe('no-store');
		expect(res.headers.get('x-frame-options')).toBe('DENY');

		const post = await fetch(`${base}/api/health`, { method: 'POST' });
		expect(post.status).toBe(405);
		expect(await post.json()).toMatchObject({
			ok: false,
			code: 'method_not_allowed',
		});
	});

	test('endpoint desconocido bajo /api devuelve 404 JSON', async () => {
		const server = start();
		const res = await fetch(`http://127.0.0.1:${server.port}/api/nope`);
		expect(res.status).toBe(404);
		expect(await res.json()).toMatchObject({ code: 'not_found' });
	});

	test('token protege control y las lecturas siguen públicas por defecto', async () => {
		const server = start({ token: 'secret' });
		const base = `http://127.0.0.1:${server.port}`;

		const read = await fetch(`${base}/api/adb/devices`);
		expect(read.status).toBe(200);
		expect(await read.json()).toMatchObject({ ok: true });

		const denied = await fetch(`${base}/api/adb/devices/ABC123/shell`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ command: 'echo hola' }),
		});
		expect(denied.status).toBe(403);
		expect(await denied.json()).toMatchObject({ code: 'unauthorized' });

		const allowed = await fetch(`${base}/api/adb/devices/ABC123/shell`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'x-adb-token': 'secret',
			},
			body: JSON.stringify({ command: 'echo hola' }),
		});
		expect(allowed.status).toBe(200);
		expect(await allowed.json()).toMatchObject({ ok: true, stdout: 'okay\n' });
	});

	test('protectReads exige token también en lecturas', async () => {
		const server = start({ token: 'secret', protectReads: true });
		const base = `http://127.0.0.1:${server.port}`;

		const denied = await fetch(`${base}/api/adb/devices`);
		expect(denied.status).toBe(403);

		const allowed = await fetch(`${base}/api/adb/devices`, {
			headers: { Authorization: 'Bearer secret' },
		});
		expect(allowed.status).toBe(200);
	});

	test('sin token, rechaza control cross-origin (CSRF) y acepta mismo origen', async () => {
		const server = start({ token: '' });
		const base = `http://127.0.0.1:${server.port}`;
		const payload = JSON.stringify({ command: 'echo hola' });

		const evil = await fetch(`${base}/api/adb/devices/ABC123/shell`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Origin: 'http://evil.example',
			},
			body: payload,
		});
		expect(evil.status).toBe(403);
		expect(await evil.json()).toMatchObject({
			code: 'cross_origin_forbidden',
		});

		const same = await fetch(`${base}/api/adb/devices/ABC123/shell`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Origin: base,
			},
			body: payload,
		});
		expect(same.status).toBe(200);
	});

	test('rate limit por IP devuelve 429 con Retry-After', async () => {
		const server = start({
			token: 'secret',
			rateLimit: { windowMs: 60_000, max: 2 },
		});
		const base = `http://127.0.0.1:${server.port}`;

		expect((await fetch(`${base}/api/adb/auth`)).status).toBe(200);
		expect((await fetch(`${base}/api/adb/auth`)).status).toBe(200);
		const blocked = await fetch(`${base}/api/adb/auth`);
		expect(blocked.status).toBe(429);
		expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThanOrEqual(
			1,
		);
		expect(await blocked.json()).toMatchObject({ code: 'rate_limited' });
	});

	test('rechaza bodies JSON enormes mientras se leen (413)', async () => {
		const server = start({ token: 'secret', maxJsonBytes: 32 });
		const base = `http://127.0.0.1:${server.port}`;
		const huge = JSON.stringify({ command: 'x'.repeat(200) });

		const res = await fetch(`${base}/api/adb/devices/ABC123/shell`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'x-adb-token': 'secret',
			},
			body: huge,
		});
		expect(res.status).toBe(413);
		expect(await res.json()).toMatchObject({ code: 'body_too_large' });
	});

	test('sirve el catálogo AOSP fallback con ETag y 304', async () => {
		const server = start();
		const base = `http://127.0.0.1:${server.port}`;

		const res = await fetch(`${base}/api/aosp/devices`);
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			devices: unknown[];
			_about: { source: string };
		};
		expect(Array.isArray(body.devices)).toBe(true);
		expect(body._about).toBeTruthy();
		const etag = res.headers.get('etag');
		expect(etag).toBeTruthy();

		const cached = await fetch(`${base}/api/aosp/devices`, {
			headers: { 'if-none-match': etag as string },
		});
		expect(cached.status).toBe(304);

		const post = await fetch(`${base}/api/aosp/devices`, { method: 'POST' });
		expect(post.status).toBe(405);
	});

	test('se niega a escuchar fuera de loopback sin token', () => {
		expect(() =>
			createAdbServer({
				port: 0,
				host: '0.0.0.0',
				apiOnly: true,
				logRequests: false,
				service: makeService(),
			}),
		).toThrow(/ADB_ACCESS_TOKEN/);
	});

	test('rate limit específico para intentos de token inválidos', async () => {
		const server = start({ token: 'secret', authFailMax: 2 });
		const base = `http://127.0.0.1:${server.port}`;
		const payload = JSON.stringify({ command: 'echo hola' });
		for (let attempt = 0; attempt < 2; attempt++) {
			const denied = await fetch(`${base}/api/adb/devices/ABC123/shell`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'x-adb-token': 'wrong',
				},
				body: payload,
			});
			expect(denied.status).toBe(403);
		}
		const blocked = await fetch(`${base}/api/adb/devices/ABC123/shell`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'x-adb-token': 'secret',
			},
			body: payload,
		});
		expect(blocked.status).toBe(429);
		expect(await blocked.json()).toMatchObject({
			code: 'too_many_auth_failures',
		});
		expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThanOrEqual(
			1,
		);
		expect(blocked.headers.get('x-request-id')).toBeTruthy();
	});

	test('readOnly bloquea control con 403 read_only sin afectar lecturas', async () => {
		const server = start({
			readOnly: true,
			service: new AdbService({
				runner: new ServerFakeRunner(),
				readOnly: true,
			}),
		});
		const base = `http://127.0.0.1:${server.port}`;
		const res = await fetch(`${base}/api/adb/devices/ABC123/shell`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ command: 'id' }),
		});
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ code: 'read_only' });
		const read = await fetch(`${base}/api/adb/devices`);
		expect(read.status).toBe(200);
	});

	test('sirve estáticos con fallback SPA y headers', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'adb-daemon-srv-'));
		try {
			writeFileSync(join(dir, 'index.html'), '<title>home</title>');
			writeFileSync(join(dir, '404.html'), '<title>spa</title>');
			mkdirSync(join(dir, 'assets'), { recursive: true });
			writeFileSync(join(dir, 'assets', 'app.js'), 'console.log(1)');

			const server = start({
				token: 'secret',
				apiOnly: false,
				staticDir: dir,
				spaFallback: '404.html',
			});
			const base = `http://127.0.0.1:${server.port}`;

			const home = await fetch(`${base}/`);
			expect(home.status).toBe(200);
			expect(await home.text()).toContain('home');
			expect(home.headers.get('x-frame-options')).toBe('DENY');

			const spa = await fetch(`${base}/devices/ABC123`);
			expect(spa.status).toBe(200);
			expect(await spa.text()).toContain('spa');
			expect(spa.headers.get('x-robots-tag')).toBe('noindex');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
