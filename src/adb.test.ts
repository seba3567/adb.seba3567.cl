import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAdbHandler } from './http.ts';
import {
	parseBattery,
	parseConnectOutput,
	parseDevicesOutput,
	parseDf,
	parseDisplay,
	parseGetprop,
	parsePackages,
	parsePsOutput,
} from './parse.ts';
import type { AdbRunner, RunOptions, SpawnedAdb } from './runner.ts';
import { AdbService } from './service.ts';
import { classifyTransport, groupDevicesByTransport } from './transport.ts';
import type { AdbVersionInfo, CaptureResult, ExecResult } from './types.ts';

class FakeRunner implements AdbRunner {
	readonly binary = 'adb-fake';
	readonly calls: string[][] = [];
	versionCalls = 0;
	private readonly handler: (
		args: string[],
		opts?: RunOptions,
	) => ExecResult | Promise<ExecResult>;
	private readonly captureHandler?: (args: string[]) => CaptureResult;
	private readonly streamHandler?: (
		args: string[],
	) => AsyncIterable<Uint8Array>;
	private readonly versionInfo: AdbVersionInfo;

	constructor(
		handler: (
			args: string[],
			opts?: RunOptions,
		) => ExecResult | Promise<ExecResult>,
		extras: {
			capture?: (args: string[]) => CaptureResult;
			stream?: (args: string[]) => AsyncIterable<Uint8Array>;
			version?: AdbVersionInfo;
		} = {},
	) {
		this.handler = handler;
		this.captureHandler = extras.capture;
		this.streamHandler = extras.stream;
		this.versionInfo = extras.version ?? {
			available: true,
			version: '1.0.41 (37.0.3)',
			binary: this.binary,
			error: null,
		};
	}

	async version(): Promise<AdbVersionInfo> {
		this.versionCalls += 1;
		return { ...this.versionInfo };
	}

	async run(args: string[], opts?: RunOptions): Promise<ExecResult> {
		this.calls.push(args);
		return this.handler(args, opts);
	}

	async capture(args: string[]): Promise<CaptureResult> {
		this.calls.push(args);
		if (this.captureHandler) return this.captureHandler(args);
		return {
			bytes: new Uint8Array(),
			stderr: '',
			exitCode: 1,
			truncated: false,
		};
	}

	spawn(): SpawnedAdb {
		throw new Error('spawn not implemented in FakeRunner');
	}

	async *stream(
		args: string[],
		_signal?: AbortSignal,
	): AsyncGenerator<Uint8Array, void, void> {
		this.calls.push(args);
		if (this.streamHandler) {
			yield* this.streamHandler(args);
			return;
		}
		yield new TextEncoder().encode('I/line one\n');
		yield new TextEncoder().encode('I/line two\n');
	}
}

function ok(stdout: string, exitCode = 0): ExecResult {
	return { stdout, stderr: '', exitCode, durationMs: 1, truncated: false };
}

const PNG = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00,
]);

describe('parseDevicesOutput', () => {
	test('parsea devices, unauthorized, offline y wireless', () => {
		const output = `* daemon not running; starting now at tcp:5037
* daemon started successfully
List of devices attached
R5CT1234ABCD          device product:beyond1q model:SM_G973F device:beyond1q transport_id:3 usb:1-1
192.168.1.50:5555     device product:redfin model:Pixel_5 device:redfin transport_id:4
emulator-5554         offline
ABC123                unauthorized usb:1-2 transport_id:2
????????????          no permissions (user in plugdev group; are your udev rules wrong?); see [http://developer.android.com/tools/device.html]

`;
		const devices = parseDevicesOutput(output);
		expect(devices).toHaveLength(5);
		expect(devices[0]).toMatchObject({
			serial: 'R5CT1234ABCD',
			state: 'device',
			transport: 'usb',
			model: 'SM G973F',
			product: 'beyond1q',
			device: 'beyond1q',
			transportId: '3',
			usb: '1-1',
		});
		expect(devices[1]).toMatchObject({
			serial: '192.168.1.50:5555',
			state: 'device',
			transport: 'wireless',
			model: 'Pixel 5',
		});
		expect(devices[2].state).toBe('offline');
		expect(devices[3].state).toBe('unauthorized');
		expect(devices[4].state).toBe('no_permissions');
	});

	test('separa USB, Wi-Fi, emulador y desconocidos en grupos', () => {
		const devices = parseDevicesOutput(`List of devices attached
R5CT1234ABCD device product:beyond1q model:SM_G973F device:beyond1q transport_id:3 usb:1-1
192.168.1.50:5555 device product:redfin model:Pixel_5 device:redfin transport_id:4
emulator-5554 device product:sdk_gphone64 model:sdk_gphone64 device:emu64xa transport_id:5
adb-R5CT1234-xyz._adb-tls-connect._tcp device product:redfin model:Pixel_5 device:redfin transport_id:6
`);
		const groups = groupDevicesByTransport(devices);
		expect(groups.usb.map((d) => d.serial)).toEqual(['R5CT1234ABCD']);
		expect(groups.wireless.map((d) => d.serial)).toEqual([
			'192.168.1.50:5555',
			'adb-R5CT1234-xyz._adb-tls-connect._tcp',
		]);
		expect(groups.emulator.map((d) => d.serial)).toEqual(['emulator-5554']);
		expect(groups.unknown).toEqual([]);
		expect(classifyTransport('192.168.0.2:5555')).toBe('wireless');
		expect(classifyTransport('emulator-5554')).toBe('emulator');
		expect(classifyTransport('R5CT', null)).toBe('usb');
	});

	test('devuelve lista vacía si no hay dispositivos', () => {
		expect(parseDevicesOutput('List of devices attached\n\n')).toEqual([]);
	});
});

describe('parsers de dispositivo', () => {
	test('battery: level, scale, status, temperatura y voltaje', () => {
		const battery = parseBattery(`Current Battery Service state:
  AC powered: true
  USB powered: false
  Wireless powered: false
  status: 2
  health: 2
  present: true
  level: 78
  scale: 100
  voltage: 4312
  temperature: 302
`);
		expect(battery).toEqual({
			level: 78,
			status: 'charging',
			charging: true,
			temperatureC: 30.2,
			voltageMv: 4312,
		});
	});

	test('getprop, df y display', () => {
		const props = parseGetprop(
			`[ro.product.model]: [Pixel 5]\n[ro.build.version.sdk]: [34]\n`,
		);
		expect(props['ro.product.model']).toBe('Pixel 5');
		expect(props['ro.build.version.sdk']).toBe('34');

		const storage =
			parseDf(`Filesystem     1K-blocks     Used Available Use% Mounted on
/dev/block/dm-8   115450880 52345678  63105152  46% /data
`);
		expect(storage).toEqual({
			filesystem: '/dev/block/dm-8',
			totalBytes: 115450880 * 1024,
			usedBytes: 52345678 * 1024,
			availableBytes: 63105152 * 1024,
			usePercent: 46,
		});

		const display = parseDisplay(
			'Physical size: 1080x2340\nOverride size: 1080x2160\n',
			'Physical density: 440\n',
		);
		expect(display).toEqual({ width: 1080, height: 2160, density: 440 });
	});

	test('packages con -f y sin -f', () => {
		const packages =
			parsePackages(`package:/data/app/~~abc==/com.foo-xyz/base.apk=com.foo
package:com.bar
package:/system/app/Chrome/Chrome.apk=com.android.chrome
`);
		expect(packages.map((p) => p.name)).toEqual([
			'com.android.chrome',
			'com.bar',
			'com.foo',
		]);
		expect(packages.find((p) => p.name === 'com.foo')?.apkPath).toBe(
			'/data/app/~~abc==/com.foo-xyz/base.apk',
		);
		expect(packages.find((p) => p.name === 'com.bar')?.apkPath).toBeNull();
	});

	test('connect output', () => {
		expect(parseConnectOutput('connected to 192.168.1.5:5555').success).toBe(
			true,
		);
		expect(
			parseConnectOutput('already connected to 192.168.1.5:5555')
				.alreadyConnected,
		).toBe(true);
		expect(
			parseConnectOutput('failed to connect to 192.168.1.5:5555').success,
		).toBe(false);
	});

	test('parsePsOutput: toybox con header y nombres con espacios', () => {
		const processes =
			parsePsOutput(`USER           PID  PPID     VSZ    RSS WCHAN            ADDR S NAME
root             1     0   12345   4567 do_epoll_wait      0 S init
system        1234   200 1234567  89012 SyS_epoll_wait      0 S system_server
u0_a123       4321  1234 2345678 123456 0                   0 R com.whatsapp
u0_a45        5500     1       0      0 0                   0 Z webview zygote helper
`);
		expect(processes).toHaveLength(4);
		expect(processes[0]).toEqual({
			pid: 1,
			ppid: 0,
			user: 'root',
			rssKb: 4567,
			state: 'S',
			name: 'init',
		});
		expect(processes[3].name).toBe('webview zygote helper');
		expect(processes[3].state).toBe('Z');
	});

	test('parsePsOutput: fallback sin header y salida vacía', () => {
		const legacy = parsePsOutput(
			'root 1 0 1024 512 ffffffff 00000000 S init\nuser 42 1 2048 1024 0 0 R app',
		);
		expect(legacy[0]).toMatchObject({ pid: 1, rssKb: 512, name: 'init' });
		expect(parsePsOutput('')).toEqual([]);
	});
});

describe('AdbService', () => {
	test('shell valida serial y comando', async () => {
		const runner = new FakeRunner(() => ok('hola\n'));
		const service = new AdbService({ runner });

		await expect(service.shell('serial uno', 'getprop')).rejects.toMatchObject({
			code: 'invalid_serial',
		});
		await expect(service.shell('ABC', '   ')).rejects.toMatchObject({
			code: 'empty_command',
		});

		const result = await service.shell('ABC123', 'echo hola');
		expect(result.stdout).toBe('hola\n');
		expect(runner.calls[0]).toEqual(['-s', 'ABC123', 'shell', 'echo hola']);
	});

	test('getDeviceInfo arma el dominio desde las salidas', async () => {
		const runner = new FakeRunner((args) => {
			const cmd = args.slice(3).join(' ');
			if (args[0] === 'devices') {
				return ok(
					'List of devices attached\nR5CT device product:a model:SM_G973F device:b transport_id:1\n',
				);
			}
			if (cmd === 'getprop') {
				return ok(`[ro.product.model]: [SM-G973F]
[ro.product.manufacturer]: [samsung]
[ro.product.device]: [beyond1q]
[ro.build.version.release]: [12]
[ro.build.version.sdk]: [31]
[ro.build.display.id]: [SP1A.210812.016]
[ro.product.cpu.abi]: [arm64-v8a]
[ro.soc.model]: [SM8250]
`);
			}
			if (cmd === 'dumpsys battery') {
				return ok(
					'  status: 3\n  level: 64\n  scale: 100\n  voltage: 4100\n  temperature: 295\n',
				);
			}
			if (cmd === 'df -k /data') {
				return ok(
					'Filesystem 1K-blocks Used Available Use% Mounted on\n/dev/block/dm-8 1000 400 600 40% /data\n',
				);
			}
			if (cmd === 'wm size') return ok('Physical size: 1440x3040\n');
			if (cmd === 'wm density') return ok('Physical density: 560\n');
			if (cmd === 'cat /proc/uptime') return ok('12345.67 456.78\n');
			return ok('');
		});

		const service = new AdbService({ runner });
		const info = await service.getDeviceInfo('R5CT');
		expect(info).toMatchObject({
			serial: 'R5CT',
			state: 'device',
			model: 'SM-G973F',
			manufacturer: 'samsung',
			androidRelease: '12',
			sdk: 31,
			abi: 'arm64-v8a',
			soc: 'SM8250',
			uptimeSeconds: 12345,
		});
		expect(info.battery.level).toBe(64);
		expect(info.storage.usePercent).toBe(40);
		expect(info.display).toEqual({ width: 1440, height: 3040, density: 560 });
		expect(info.warnings).toEqual([]);
	});

	test('screenshot devuelve los bytes PNG y falla si no es PNG', async () => {
		const good = new FakeRunner(() => ok(''), {
			capture: () => ({
				bytes: PNG,
				stderr: '',
				exitCode: 0,
				truncated: false,
			}),
		});
		const service = new AdbService({ runner: good });
		const bytes = await service.screenshot('ABC');
		expect(bytes[0]).toBe(0x89);

		const bad = new FakeRunner(() => ok(''), {
			capture: () => ({
				bytes: new TextEncoder().encode('error: device offline'),
				stderr: '',
				exitCode: 0,
				truncated: false,
			}),
		});
		await expect(
			new AdbService({ runner: bad }).screenshot('ABC'),
		).rejects.toMatchObject({
			code: 'screenshot_failed',
		});
	});

	test('installApk escribe, instala con -r y borra el temporal', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'adb-uploads-'));
		try {
			const runner = new FakeRunner(() =>
				ok('Performing Streamed Install\nSuccess\n'),
			);
			const service = new AdbService({ runner, uploadsDir: dir });
			const result = await service.installApk(
				'ABC',
				new Uint8Array([1, 2, 3]),
				'app.apk',
			);
			expect(result.success).toBe(true);
			expect(runner.calls[0].slice(0, 3)).toEqual(['-s', 'ABC', 'install']);
			expect(runner.calls[0][3]).toBe('-r');
			expect(runner.calls[0][4]).toEndWith('.apk');

			await expect(
				service.installApk('ABC', new Uint8Array([1]), 'app.txt'),
			).rejects.toMatchObject({ code: 'invalid_file' });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('wireless valida host/puerto/codigo', async () => {
		const runner = new FakeRunner((args) => {
			if (args[0] === 'connect') return ok(`connected to ${args[1]}`);
			if (args[0] === 'pair')
				return ok('Successfully paired to 192.168.1.9:37123');
			return ok('disconnected');
		});
		const service = new AdbService({ runner });

		const connected = await service.connect('192.168.1.9', 5555);
		expect(connected).toMatchObject({
			target: '192.168.1.9:5555',
			success: true,
		});

		const paired = await service.pair('192.168.1.9', 37123, '123456');
		expect(paired.success).toBe(true);

		await expect(
			service.pair('192.168.1.9', 37123, '12'),
		).rejects.toMatchObject({
			code: 'invalid_code',
		});
		await expect(service.connect('bad host', 5555)).rejects.toMatchObject({
			code: 'invalid_host',
		});
	});

	test('listProcesses ordena por RSS y expone total', async () => {
		const runner = new FakeRunner((args) => {
			if (args.includes('ps')) {
				return ok(`USER PID PPID VSZ RSS WCHAN ADDR S NAME
root 1 0 12345 4567 0 0 S init
system 1234 200 1234567 89012 0 0 S system_server
u0_a1 4321 1234 2345678 123456 0 0 R com.foo
`);
			}
			return ok('');
		});
		const service = new AdbService({ runner });
		const result = await service.listProcesses('ABC123');
		expect(result.total).toBe(3);
		expect(result.processes.map((p) => p.name)).toEqual([
			'com.foo',
			'system_server',
			'init',
		]);
		expect(result.collectedAt).toBeTruthy();
	});

	test('logcat arma filterspec y streamea', async () => {
		const runner = new FakeRunner(() => ok(''), {
			stream: async function* () {
				yield new TextEncoder().encode('I/foo: hola\n');
			},
		});
		const service = new AdbService({ runner });
		const stream = service.logcat('ABC', {
			level: 'I',
			tag: 'ActivityManager',
			tail: 50,
		});
		const text = await new Response(stream).text();
		expect(text).toContain('I/foo: hola');
		expect(runner.calls[0]).toEqual([
			'-s',
			'ABC',
			'logcat',
			'-v',
			'threadtime',
			'-T',
			'50',
			'*:S',
			'ActivityManager:I',
		]);
	});

	test('cachea version (single-flight) y respeta TTL=0', async () => {
		const runner = new FakeRunner(() => ok(''));
		const cached = new AdbService({ runner, versionCacheTtlMs: 30_000 });
		const [a, b] = await Promise.all([cached.version(), cached.version()]);
		expect(a.available).toBe(true);
		expect(b.available).toBe(true);
		expect(runner.versionCalls).toBe(1);
		await cached.version();
		expect(runner.versionCalls).toBe(1);

		const uncached = new AdbService({ runner, versionCacheTtlMs: 0 });
		await uncached.version();
		await uncached.version();
		expect(runner.versionCalls).toBe(3);
	});

	test('cachea devices, comparte in-flight e invalida tras connect', async () => {
		const runner = new FakeRunner((args) => {
			if (args[0] === 'devices') {
				return ok(
					'List of devices attached\nABC123 device product:a model:Pixel_5 device:redfin transport_id:1\n',
				);
			}
			if (args[0] === 'connect') return ok('connected to 192.168.1.20:5555');
			return ok('');
		});
		const service = new AdbService({ runner, devicesCacheTtlMs: 60_000 });

		const [a, b] = await Promise.all([
			service.listDevices(),
			service.listDevices(),
		]);
		expect(a).toHaveLength(1);
		expect(b).toHaveLength(1);
		expect(runner.calls.filter((c) => c[0] === 'devices')).toHaveLength(1);

		await service.listDevices();
		expect(runner.calls.filter((c) => c[0] === 'devices')).toHaveLength(1);

		await service.connect('192.168.1.20', 5555);
		await service.listDevices();
		expect(runner.calls.filter((c) => c[0] === 'devices')).toHaveLength(2);
	});

	test('limita streams logcat concurrentes y libera al cancelar', async () => {
		const runner = new FakeRunner(() => ok(''), {
			stream: async function* () {
				yield new TextEncoder().encode('I/foo: hola\n');
			},
		});
		const service = new AdbService({ runner, maxConcurrentLogcat: 1 });
		const first = service.logcat('ABC');
		expect(() => service.logcat('ABC')).toThrow(/Too many concurrent/);
		await first.cancel();
		const third = service.logcat('ABC');
		expect(await new Response(third).text()).toContain('I/foo: hola');
	});
});

describe('createAdbHandler', () => {
	function build(token = '') {
		const runner = new FakeRunner(
			(args) => {
				if (args[0] === 'devices') {
					return ok(
						'List of devices attached\nABC123 device product:a model:Pixel_5 device:redfin transport_id:1\n',
					);
				}
				if (args.includes('shell')) return ok('okay\n');
				if (args.includes('exec-out')) return ok('');
				if (args.includes('screenshot')) return ok('');
				return ok('Success\n');
			},
			{
				capture: () => ({
					bytes: PNG,
					stderr: '',
					exitCode: 0,
					truncated: false,
				}),
			},
		);
		const service = new AdbService({ runner });
		const handler = createAdbHandler(service, { token });
		return { handler, runner };
	}

	test('devuelve null fuera de /api/adb', async () => {
		const { handler } = build();
		expect(await handler(new Request('http://x/api/other'))).toBeNull();
	});

	test('lista devices y health', async () => {
		const { handler } = build();
		const devicesRes = await handler(new Request('http://x/api/adb/devices'));
		expect(devicesRes?.status).toBe(200);
		const body = (await devicesRes!.json()) as {
			devices: Array<{ serial: string }>;
		};
		expect(body.devices[0].serial).toBe('ABC123');

		const healthRes = await handler(new Request('http://x/api/adb/health'));
		const health = (await healthRes!.json()) as {
			ok: boolean;
			devices: { total: number; online: number };
		};
		expect(health.ok).toBe(true);
		expect(health.devices.total).toBe(1);
		expect(health.devices.online).toBe(1);
	});

	test('con token configurado, shell exige token y lo acepta', async () => {
		const { handler } = build('secret');
		const payload = JSON.stringify({ command: 'uname -a' });
		const headers = { 'Content-Type': 'application/json' };

		const denied = await handler(
			new Request('http://x/api/adb/devices/ABC123/shell', {
				method: 'POST',
				headers,
				body: payload,
			}),
		);
		expect(denied?.status).toBe(403);
		expect(await denied!.json()).toMatchObject({ code: 'unauthorized' });

		const allowed = await handler(
			new Request('http://x/api/adb/devices/ABC123/shell', {
				method: 'POST',
				headers: { ...headers, 'x-adb-token': 'secret' },
				body: payload,
			}),
		);
		expect(allowed?.status).toBe(200);
		expect(await allowed!.json()).toMatchObject({ ok: true, stdout: 'okay\n' });

		const auth = await handler(
			new Request('http://x/api/adb/auth', {
				headers: { Authorization: 'Bearer secret' },
			}),
		);
		expect(await auth!.json()).toEqual({
			ok: true,
			tokenRequired: true,
			authorized: true,
		});
	});

	test('rechaza JSON inválido, content-type incorrecto y métodos equivocados', async () => {
		const { handler } = build();
		const badJson = await handler(
			new Request('http://x/api/adb/devices/ABC/shell', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: '{nope',
			}),
		);
		expect(badJson?.status).toBe(400);
		expect(await badJson!.json()).toMatchObject({ code: 'invalid_json' });

		const badType = await handler(
			new Request('http://x/api/adb/devices/ABC/shell', {
				method: 'POST',
				headers: { 'Content-Type': 'text/plain' },
				body: 'x',
			}),
		);
		expect(badType?.status).toBe(415);

		const wrongMethod = await handler(
			new Request('http://x/api/adb/devices/ABC/shell', { method: 'GET' }),
		);
		expect(wrongMethod?.status).toBe(405);
	});

	test('screenshot responde image/png', async () => {
		const { handler } = build();
		const res = await handler(
			new Request('http://x/api/adb/devices/ABC123/screenshot'),
		);
		expect(res?.status).toBe(200);
		expect(res?.headers.get('Content-Type')).toBe('image/png');
		const bytes = new Uint8Array(await res!.arrayBuffer());
		expect(bytes[0]).toBe(0x89);
	});

	test('logcat devuelve text/plain sin buffer', async () => {
		const runner = new FakeRunner(() => ok(''), {
			stream: async function* () {
				yield new TextEncoder().encode('I/x: hola\n');
			},
		});
		const handler = createAdbHandler(new AdbService({ runner }));
		const res = await handler(
			new Request(
				'http://x/api/adb/devices/ABC123/logcat?level=I&tag=ActivityManager',
			),
		);
		expect(res?.status).toBe(200);
		expect(res?.headers.get('X-Accel-Buffering')).toBe('no');
		expect(await res!.text()).toContain('I/x: hola');
	});

	test('protectReads exige token en endpoints de lectura', async () => {
		const guarded = createAdbHandler(
			new AdbService({
				runner: new FakeRunner((args) => {
					if (args[0] === 'devices') {
						return ok(
							'List of devices attached\nABC123 device product:a model:Pixel_5 device:redfin transport_id:1\n',
						);
					}
					return ok('okay\n');
				}),
			}),
			{ token: 'secret', protectReads: true },
		);
		expect(
			(await guarded(new Request('http://x/api/adb/devices')))?.status,
		).toBe(403);
		expect(
			(
				await guarded(
					new Request('http://x/api/adb/devices', {
						headers: { 'x-adb-token': 'secret' },
					}),
				)
			)?.status,
		).toBe(200);
	});

	test('rechaza control cross-origin cuando no hay token (CSRF)', async () => {
		const { handler } = build();
		const payload = JSON.stringify({ command: 'uname' });
		const evil = await handler(
			new Request('http://x/api/adb/devices/ABC123/shell', {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Origin: 'http://evil.example',
				},
				body: payload,
			}),
		);
		expect(evil?.status).toBe(403);
		expect(await evil!.json()).toMatchObject({
			code: 'cross_origin_forbidden',
		});
		const same = await handler(
			new Request('http://x/api/adb/devices/ABC123/shell', {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Origin: 'http://x',
				},
				body: payload,
			}),
		);
		expect(same?.status).toBe(200);
	});

	test('corta bodies JSON gigantes sin leerlos completos', async () => {
		const guarded = createAdbHandler(
			new AdbService({
				runner: new FakeRunner(() => ok('okay\n')),
			}),
			{ maxJsonBytes: 16 },
		);
		const res = await guarded(
			new Request('http://x/api/adb/devices/ABC123/shell', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ command: 'x'.repeat(256) }),
			}),
		);
		expect(res?.status).toBe(413);
		expect(await res!.json()).toMatchObject({ code: 'body_too_large' });
	});

	test('rechaza segmentos de path codificados con slash o traversal', async () => {
		const { handler } = build();
		const res = await handler(
			new Request('http://x/api/adb/devices/ABC%2F123'),
		);
		expect(res?.status).toBe(400);
		expect(await res!.json()).toMatchObject({ code: 'invalid_path' });
	});

	test('corta uploads multipart que exceden el límite (413)', async () => {
		const runner = new FakeRunner(() => ok('Success\n'));
		const service = new AdbService({
			runner,
			maxApkBytes: 1024,
			uploadsDir: mkdtempSync(join(tmpdir(), 'adb-upload-limit-')),
		});
		const handler = createAdbHandler(service, {
			token: 'secret',
			maxApkBytes: 1024,
		});
		const form = new FormData();
		form.set(
			'apk',
			new File([new Uint8Array(300_000)], 'huge.apk', {
				type: 'application/vnd.android.package-archive',
			}),
		);
		const res = await handler(
			new Request('http://x/api/adb/devices/ABC123/install', {
				method: 'POST',
				headers: { 'x-adb-token': 'secret' },
				body: form,
			}),
		);
		expect(res?.status).toBe(413);
		expect(await res!.json()).toMatchObject({ code: 'file_too_large' });
	});
});
