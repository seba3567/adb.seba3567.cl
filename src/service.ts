/**
 * Servicio ADB: la única puerta entre la API HTTP y el binario `adb`.
 *
 * Cada método valida sus entradas (serial, paquete, host/puerto, nivel
 * de logcat) antes de tocar el runner y devuelve tipos del dominio.
 * El runner es inyectable: los tests corren con un fake y nunca tocan
 * un dispositivo real.
 */

import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { WirelessDriver } from './drivers/wireless.ts';
import {
	parseBattery,
	parseDevicesOutput,
	parseDf,
	parseDisplay,
	parseGetprop,
	parsePackages,
	parsePsOutput,
	parseUptime,
} from './parse.ts';
import { type AdbRunner, createBunRunner, type RunOptions } from './runner.ts';
import { classifyTransport } from './transport.ts';
import type {
	AdbDevice,
	AdbVersionInfo,
	BatteryInfo,
	ConnectResult,
	DeviceInfo,
	DisconnectResult,
	DisplayInfo,
	ExecResult,
	HealthResult,
	InstallResult,
	LogcatLevel,
	LogcatOptions,
	PackageAction,
	PackageInfo,
	ProcessListResult,
	RebootMode,
	StorageInfo,
} from './types.ts';
import {
	AdbError,
	assertPackage,
	assertSerial,
	commandError,
} from './validation.ts';

export { AdbError };

export type AdbServiceOptions = {
	binary?: string;
	runner?: AdbRunner;
	shellTimeoutMs?: number;
	infoTimeoutMs?: number;
	screenshotTimeoutMs?: number;
	installTimeoutMs?: number;
	maxOutputBytes?: number;
	maxApkBytes?: number;
	uploadsDir?: string;
	/** TTL del cache de `adb devices`; 0 lo deshabilita. Default 750 ms. */
	devicesCacheTtlMs?: number;
	/** TTL del cache de `adb version`; 0 lo deshabilita. Default 30 s. */
	versionCacheTtlMs?: number;
	/** Streams logcat concurrentes máximos. Default 16. */
	maxConcurrentLogcat?: number;
};

const TAG_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const LOGCAT_LEVELS: ReadonlySet<string> = new Set([
	'V',
	'D',
	'I',
	'W',
	'E',
	'F',
	'S',
]);

const EMPTY_BATTERY: BatteryInfo = {
	level: null,
	status: 'unknown',
	charging: null,
	temperatureC: null,
	voltageMv: null,
};

const EMPTY_STORAGE: StorageInfo = {
	filesystem: null,
	totalBytes: null,
	usedBytes: null,
	availableBytes: null,
	usePercent: null,
};

export class AdbService {
	private readonly runner: AdbRunner;
	private readonly wireless: WirelessDriver;
	private readonly shellTimeoutMs: number;
	private readonly infoTimeoutMs: number;
	private readonly screenshotTimeoutMs: number;
	private readonly installTimeoutMs: number;
	private readonly maxOutputBytes: number;
	private readonly maxApkBytes: number;
	private readonly uploadsDir: string;
	private readonly devicesCacheTtlMs: number;
	private readonly versionCacheTtlMs: number;
	private readonly maxConcurrentLogcat: number;
	private versionCache: { value: AdbVersionInfo; expiresAt: number } | null =
		null;
	private versionInFlight: Promise<AdbVersionInfo> | null = null;
	private devicesCache: { value: AdbDevice[]; expiresAt: number } | null = null;
	private devicesInFlight: Promise<AdbDevice[]> | null = null;
	private devicesGeneration = 0;
	private activeLogcatStreams = 0;

	constructor(options: AdbServiceOptions = {}) {
		this.runner = options.runner ?? createBunRunner(options.binary);
		this.shellTimeoutMs = options.shellTimeoutMs ?? 10_000;
		this.infoTimeoutMs = options.infoTimeoutMs ?? 8_000;
		this.screenshotTimeoutMs = options.screenshotTimeoutMs ?? 20_000;
		this.installTimeoutMs = options.installTimeoutMs ?? 180_000;
		this.maxOutputBytes = options.maxOutputBytes ?? 256 * 1024;
		this.maxApkBytes = options.maxApkBytes ?? 256 * 1024 * 1024;
		this.uploadsDir =
			options.uploadsDir ?? resolve(process.cwd(), 'var/adb-uploads');
		this.devicesCacheTtlMs = options.devicesCacheTtlMs ?? 750;
		this.versionCacheTtlMs = options.versionCacheTtlMs ?? 30_000;
		this.maxConcurrentLogcat = options.maxConcurrentLogcat ?? 16;
		this.wireless = new WirelessDriver(this.runner, this.shellTimeoutMs);
	}

	/**
	 * `adb version` no cambia entre requests; cachearlo evita un spawn
	 * por cada poll de `/api/adb/health` (cada 5 s por pestaña).
	 */
	async version(): Promise<AdbVersionInfo> {
		const now = Date.now();
		if (this.versionCache && this.versionCache.expiresAt > now) {
			return { ...this.versionCache.value };
		}
		if (this.versionInFlight) {
			return { ...(await this.versionInFlight) };
		}
		const p = this.runner.version().finally(() => {
			if (this.versionInFlight === p) this.versionInFlight = null;
		});
		this.versionInFlight = p;
		const value = await p;
		if (this.versionCacheTtlMs > 0) {
			this.versionCache = {
				value: { ...value },
				expiresAt: Date.now() + this.versionCacheTtlMs,
			};
		}
		return { ...value };
	}

	/**
	 * Invalida el cache de `adb devices`: tras connect/pair/disconnect/
	 * reboot/install la lista cambió y el próximo request debe verla.
	 */
	invalidateDevicesCache(): void {
		this.devicesGeneration += 1;
		this.devicesCache = null;
		this.devicesInFlight = null;
	}

	private shellArgs(
		serial: string,
		command: string | string[],
		opts: RunOptions = {},
	): Promise<ExecResult> {
		const args = [
			'-s',
			serial,
			'shell',
			...(Array.isArray(command) ? command : [command]),
		];
		return this.runner.run(args, opts);
	}

	private async fetchDevices(generation: number): Promise<AdbDevice[]> {
		const result = await this.runner.run(['devices', '-l'], {
			timeoutMs: 8_000,
			maxBytes: 128 * 1024,
		});

		if (result.exitCode !== 0 && result.stdout.trim() === '') {
			throw new AdbError(
				'adb_failed',
				commandError('adb devices failed', result),
				result.exitCode === 127 ? 503 : 502,
			);
		}

		const devices = parseDevicesOutput(result.stdout);
		if (this.devicesCacheTtlMs > 0 && generation === this.devicesGeneration) {
			this.devicesCache = {
				value: devices,
				expiresAt: Date.now() + this.devicesCacheTtlMs,
			};
		}
		return devices;
	}

	/**
	 * Lista de dispositivos con cache corto y single-flight.
	 *
	 * La UI pide `/devices` y `/health` en paralelo, y cada uno podía
	 * lanzar su propio `adb devices -l`. Con esto comparten el spawn:
	 * menos forks y menos carga en el daemon de adb.
	 */
	async listDevices(): Promise<AdbDevice[]> {
		const now = Date.now();
		if (this.devicesCache && this.devicesCache.expiresAt > now) {
			return this.devicesCache.value;
		}
		if (this.devicesInFlight) return this.devicesInFlight;

		const generation = this.devicesGeneration;
		const p = this.fetchDevices(generation).finally(() => {
			if (this.devicesInFlight === p) this.devicesInFlight = null;
		});
		this.devicesInFlight = p;
		return p;
	}

	async health(): Promise<HealthResult> {
		const adb = await this.version();
		const devices = { total: 0, online: 0, unauthorized: 0, offline: 0 };

		if (adb.available) {
			try {
				const list = await this.listDevices();
				devices.total = list.length;
				devices.online = list.filter((d) => d.state === 'device').length;
				devices.unauthorized = list.filter(
					(d) => d.state === 'unauthorized',
				).length;
				devices.offline = list.filter((d) => d.state === 'offline').length;
			} catch {
				// El health sigue diciendo que el servidor está vivo aunque
				// el daemon de adb no responda.
			}
		}

		return {
			ok: true,
			adb,
			devices,
			now: new Date().toISOString(),
		};
	}

	async getDeviceInfo(serialInput: string): Promise<DeviceInfo> {
		const serial = assertSerial(serialInput);
		const opts: RunOptions = {
			timeoutMs: this.infoTimeoutMs,
			maxBytes: 128 * 1024,
		};

		const [
			deviceListResult,
			propsResult,
			batteryResult,
			dfResult,
			sizeResult,
			densityResult,
			uptimeResult,
		] = await Promise.all([
			this.listDevices().catch(() => null),
			this.shellArgs(serial, 'getprop', opts),
			this.shellArgs(serial, 'dumpsys battery', opts),
			this.shellArgs(serial, 'df -k /data', opts),
			this.shellArgs(serial, 'wm size', opts),
			this.shellArgs(serial, 'wm density', opts),
			this.shellArgs(serial, 'cat /proc/uptime', opts),
		]);

		const known = deviceListResult?.find((d) => d.serial === serial) ?? null;
		const warnings = new Set<string>();
		const collectWarning = (label: string, result: ExecResult) => {
			if (result.exitCode !== 0) warnings.add(commandError(label, result));
		};

		collectWarning('getprop', propsResult);
		collectWarning('battery', batteryResult);
		collectWarning('storage', dfResult);
		collectWarning('display', sizeResult);
		collectWarning('density', densityResult);
		collectWarning('uptime', uptimeResult);

		const props =
			propsResult.exitCode === 0 ? parseGetprop(propsResult.stdout) : {};
		const battery =
			batteryResult.exitCode === 0
				? parseBattery(batteryResult.stdout)
				: { ...EMPTY_BATTERY };
		const storage =
			dfResult.exitCode === 0 ? parseDf(dfResult.stdout) : { ...EMPTY_STORAGE };

		let display: DisplayInfo | null = null;
		if (sizeResult.exitCode === 0 || densityResult.exitCode === 0) {
			display = parseDisplay(
				sizeResult.exitCode === 0 ? sizeResult.stdout : '',
				densityResult.exitCode === 0 ? densityResult.stdout : '',
			);
		}

		const sdkRaw = props['ro.build.version.sdk'];
		const sdkParsed = sdkRaw ? Number.parseInt(sdkRaw, 10) : Number.NaN;
		const uptime =
			uptimeResult.exitCode === 0 ? parseUptime(uptimeResult.stdout) : null;

		return {
			serial,
			state:
				known?.state ?? (propsResult.exitCode === 0 ? 'device' : 'unknown'),
			transport: known?.transport ?? classifyTransport(serial),
			model: props['ro.product.model'] ?? known?.model ?? null,
			manufacturer: props['ro.product.manufacturer'] ?? null,
			device: props['ro.product.device'] ?? known?.device ?? null,
			androidRelease: props['ro.build.version.release'] ?? null,
			sdk: Number.isFinite(sdkParsed) ? sdkParsed : null,
			buildId: props['ro.build.display.id'] ?? props['ro.build.id'] ?? null,
			buildFingerprint: props['ro.build.fingerprint'] ?? null,
			abi: props['ro.product.cpu.abi'] ?? null,
			soc:
				props['ro.soc.model'] ??
				props['ro.board.platform'] ??
				props['ro.hardware'] ??
				null,
			battery,
			storage,
			display,
			uptimeSeconds: uptime,
			collectedAt: new Date().toISOString(),
			warnings: [...warnings],
		};
	}

	async shell(
		serialInput: string,
		command: string,
		options: { timeoutMs?: number } = {},
	): Promise<ExecResult> {
		const serial = assertSerial(serialInput);
		const cmd = command.trim();
		if (!cmd) {
			throw new AdbError('empty_command', 'Command cannot be empty.');
		}
		if (cmd.length > 4000) {
			throw new AdbError(
				'command_too_long',
				'Command exceeds 4000 characters.',
			);
		}
		if (cmd.includes('\0')) {
			throw new AdbError('invalid_command', 'Command contains a NUL byte.');
		}

		return this.shellArgs(serial, cmd, {
			timeoutMs: options.timeoutMs ?? this.shellTimeoutMs,
			maxBytes: this.maxOutputBytes,
		});
	}

	async screenshot(serialInput: string): Promise<Uint8Array<ArrayBuffer>> {
		const serial = assertSerial(serialInput);
		const result = await this.runner.capture(
			['-s', serial, 'exec-out', 'screencap', '-p'],
			{
				timeoutMs: this.screenshotTimeoutMs,
				maxBytes: 32 * 1024 * 1024,
			},
		);

		const png =
			result.bytes.length >= 8 &&
			result.bytes[0] === 0x89 &&
			result.bytes[1] === 0x50 &&
			result.bytes[2] === 0x4e &&
			result.bytes[3] === 0x47 &&
			result.bytes[4] === 0x0d &&
			result.bytes[5] === 0x0a &&
			result.bytes[6] === 0x1a &&
			result.bytes[7] === 0x0a;

		if (result.exitCode !== 0 || !png) {
			const stderr = result.stderr.trim();
			const rawText =
				result.bytes.length > 0 && result.bytes.length < 4096
					? new TextDecoder().decode(result.bytes).trim()
					: '';
			throw new AdbError(
				'screenshot_failed',
				stderr || rawText || 'Screencap did not return a PNG image.',
				502,
			);
		}

		return result.bytes;
	}

	async listPackages(
		serialInput: string,
		options: { includeSystem?: boolean } = {},
	): Promise<PackageInfo[]> {
		const serial = assertSerial(serialInput);
		const args = ['-s', serial, 'shell', 'pm', 'list', 'packages', '-f'];
		if (!options.includeSystem) args.push('-3');

		const result = await this.runner.run(args, {
			timeoutMs: this.infoTimeoutMs,
			maxBytes: 1024 * 1024,
		});

		if (result.exitCode !== 0) {
			throw new AdbError(
				'packages_failed',
				commandError('pm list packages failed', result),
				502,
			);
		}

		return parsePackages(result.stdout);
	}

	async listProcesses(serialInput: string): Promise<ProcessListResult> {
		const serial = assertSerial(serialInput);
		const result = await this.runner.run(['-s', serial, 'shell', 'ps', '-A'], {
			timeoutMs: this.infoTimeoutMs,
			maxBytes: 1024 * 1024,
		});

		if (result.exitCode !== 0) {
			throw new AdbError(
				'processes_failed',
				commandError('ps -A failed', result),
				502,
			);
		}

		const processes = parsePsOutput(result.stdout).sort((a, b) => {
			const rssDiff = (b.rssKb ?? -1) - (a.rssKb ?? -1);
			return rssDiff !== 0 ? rssDiff : a.name.localeCompare(b.name);
		});

		return {
			processes,
			total: processes.length,
			collectedAt: new Date().toISOString(),
		};
	}

	async packageAction(
		serialInput: string,
		pkgInput: string,
		action: PackageAction,
	): Promise<ExecResult> {
		const serial = assertSerial(serialInput);
		const pkg = assertPackage(pkgInput);

		const opts: RunOptions = {
			timeoutMs: this.shellTimeoutMs,
			maxBytes: this.maxOutputBytes,
		};

		switch (action) {
			case 'force-stop':
				return this.shellArgs(serial, ['am', 'force-stop', pkg], opts);
			case 'clear':
				return this.shellArgs(serial, ['pm', 'clear', pkg], opts);
			case 'uninstall':
				return this.runner.run(['-s', serial, 'uninstall', pkg], opts);
			default:
				throw new AdbError(
					'invalid_action',
					'Action must be force-stop, clear or uninstall.',
				);
		}
	}

	async reboot(
		serialInput: string,
		mode: RebootMode = 'system',
	): Promise<ExecResult> {
		const serial = assertSerial(serialInput);
		if (mode !== 'system' && mode !== 'recovery' && mode !== 'bootloader') {
			throw new AdbError(
				'invalid_mode',
				'Reboot mode must be system, recovery or bootloader.',
			);
		}

		const args = ['-s', serial, 'reboot'];
		if (mode !== 'system') args.push(mode);

		const result = await this.runner.run(args, {
			timeoutMs: 8_000,
			maxBytes: 32 * 1024,
		});
		if (result.exitCode === 0) this.invalidateDevicesCache();
		return result;
	}

	async tcpip(serialInput: string, portInput = 5555): Promise<ExecResult> {
		const result = await this.wireless.tcpip(serialInput, portInput);
		if (result.exitCode === 0) this.invalidateDevicesCache();
		return result;
	}

	async installApk(
		serialInput: string,
		bytes: Uint8Array,
		filename: string,
	): Promise<InstallResult> {
		const serial = assertSerial(serialInput);
		if (bytes.byteLength === 0) {
			throw new AdbError('empty_file', 'APK file is empty.');
		}
		if (bytes.byteLength > this.maxApkBytes) {
			throw new AdbError(
				'file_too_large',
				`APK exceeds the ${Math.round(this.maxApkBytes / (1024 * 1024))} MB limit.`,
				413,
			);
		}
		if (!filename.toLowerCase().endsWith('.apk')) {
			throw new AdbError('invalid_file', 'Only .apk files can be installed.');
		}

		await mkdir(this.uploadsDir, { recursive: true, mode: 0o700 });
		const path = join(this.uploadsDir, `${randomUUID()}.apk`);

		try {
			await Bun.write(path, bytes);
			const result = await this.runner.run(
				['-s', serial, 'install', '-r', path],
				{
					timeoutMs: this.installTimeoutMs,
					maxBytes: 64 * 1024,
				},
			);
			const output = `${result.stdout}\n${result.stderr}`;
			const success =
				result.exitCode === 0 &&
				/\bSuccess\b/i.test(output) &&
				!/\bFailure\b/i.test(output);
			if (success) this.invalidateDevicesCache();
			return { ...result, success };
		} finally {
			await rm(path, { force: true }).catch(() => undefined);
		}
	}

	async connect(hostInput: string, portInput = 5555): Promise<ConnectResult> {
		const result = await this.wireless.connect(hostInput, portInput);
		if (result.success) this.invalidateDevicesCache();
		return result;
	}

	async pair(
		hostInput: string,
		portInput: number,
		codeInput: string,
	): Promise<ConnectResult> {
		const result = await this.wireless.pair(hostInput, portInput, codeInput);
		if (result.success) this.invalidateDevicesCache();
		return result;
	}

	async disconnect(targetInput?: string): Promise<DisconnectResult> {
		const result = await this.wireless.disconnect(targetInput);
		if (result.success) this.invalidateDevicesCache();
		return result;
	}

	logcat(
		serialInput: string,
		options: LogcatOptions = {},
		signal?: AbortSignal,
	): ReadableStream<Uint8Array> {
		const serial = assertSerial(serialInput);
		const level = (options.level ?? 'V').toUpperCase();
		if (!LOGCAT_LEVELS.has(level)) {
			throw new AdbError(
				'invalid_level',
				'Log level must be one of V, D, I, W, E, F, S.',
			);
		}

		const tag = options.tag?.trim() ?? '';
		if (tag && !TAG_RE.test(tag)) {
			throw new AdbError('invalid_tag', 'Invalid logcat tag.');
		}

		const tailRaw = options.tail ?? 200;
		const tail = Number.isInteger(tailRaw)
			? Math.max(10, Math.min(1000, tailRaw))
			: 200;

		if (this.activeLogcatStreams >= this.maxConcurrentLogcat) {
			throw new AdbError(
				'too_many_streams',
				`Too many concurrent logcat streams (limit ${this.maxConcurrentLogcat}).`,
				429,
			);
		}

		const args = [
			'-s',
			serial,
			'logcat',
			'-v',
			'threadtime',
			'-T',
			String(tail),
			...(tag ? ['*:S', `${tag}:${level}`] : [`*:${level}`]),
		];

		const iterator = this.runner.stream(args, signal);
		this.activeLogcatStreams += 1;
		let released = false;
		const release = () => {
			if (released) return;
			released = true;
			this.activeLogcatStreams = Math.max(0, this.activeLogcatStreams - 1);
		};

		return new ReadableStream<Uint8Array>({
			async pull(controller) {
				try {
					const { value, done } = await iterator.next();
					if (done) {
						release();
						controller.close();
						return;
					}
					if (value) controller.enqueue(value);
				} catch (err) {
					release();
					controller.error(err);
				}
			},
			async cancel() {
				release();
				try {
					await iterator.return(undefined);
				} catch {
					// noop
				}
			},
		});
	}
}

export function createAdbService(options: AdbServiceOptions = {}): AdbService {
	return new AdbService(options);
}

export type { LogcatLevel };
