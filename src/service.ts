/**
 * Servicio ADB: la única puerta entre la API HTTP y el binario `adb`.
 *
 * Cada método valida sus entradas (serial, paquete, host/puerto, nivel
 * de logcat) antes de tocar el runner y devuelve tipos del dominio.
 * El runner es inyectable: los tests corren con un fake y nunca tocan
 * un dispositivo real.
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { WirelessDriver } from './drivers/wireless.ts';
import {
	parseBattery,
	parseBootloader,
	parseBranding,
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
	BackupKind,
	BackupResult,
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
	/** `true` bloquea shell/reboot/install/package actions/wireless (solo lectura + backups). */
	readOnly?: boolean;
	/** Tamaño máximo de un backup .ab. Default 2 GiB. */
	maxBackupBytes?: number;
	/** Timeout de `adb backup` (requiere confirmación en pantalla). Default 10 min. */
	backupTimeoutMs?: number;
	/** Procesos `adb` de un solo comando concurrentes máximos. Default 8. */
	maxConcurrentCommands?: number;
	/** TTL del cache de ficha (getprop/battery/etc). Default 1500 ms. */
	infoCacheTtlMs?: number;
	/** TTL del cache de paquetes/procesos. Default 1500 ms. */
	queryCacheTtlMs?: number;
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
	readonly readOnly: boolean;
	private readonly maxBackupBytes: number;
	private readonly backupTimeoutMs: number;
	private readonly maxConcurrentCommands: number;
	private readonly infoCacheTtlMs: number;
	private readonly queryCacheTtlMs: number;
	private versionCache: { value: AdbVersionInfo; expiresAt: number } | null =
		null;
	private versionInFlight: Promise<AdbVersionInfo> | null = null;
	private devicesCache: { value: AdbDevice[]; expiresAt: number } | null = null;
	private devicesInFlight: Promise<AdbDevice[]> | null = null;
	private devicesGeneration = 0;
	private activeLogcatStreams = 0;
	private activeCommands = 0;
	private readonly commandWaiters: Array<() => void> = [];
	private readonly infoCache = new Map<
		string,
		{ value: DeviceInfo; expiresAt: number }
	>();
	private readonly infoInFlight = new Map<string, Promise<DeviceInfo>>();
	private readonly packagesCache = new Map<
		string,
		{ value: PackageInfo[]; expiresAt: number }
	>();
	private readonly packagesInFlight = new Map<string, Promise<PackageInfo[]>>();
	private readonly processesCache = new Map<
		string,
		{ value: ProcessListResult; expiresAt: number }
	>();
	private readonly processesInFlight = new Map<
		string,
		Promise<ProcessListResult>
	>();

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
		this.readOnly = options.readOnly ?? false;
		// (wireless se construye al final, después de los campos de cache)
		this.maxBackupBytes = options.maxBackupBytes ?? 2 * 1024 * 1024 * 1024;
		this.backupTimeoutMs = options.backupTimeoutMs ?? 10 * 60_000;
		this.maxConcurrentCommands = Math.max(
			1,
			options.maxConcurrentCommands ?? 8,
		);
		this.infoCacheTtlMs = options.infoCacheTtlMs ?? 1500;
		this.queryCacheTtlMs = options.queryCacheTtlMs ?? 1500;
		this.wireless = new WirelessDriver(
			this.runner,
			this.shellTimeoutMs,
			(args, opts) => this.runAdb(args, opts),
		);
	}

	/** Semáforo global: evita que N requests abran decenas de procesos `adb`. */
	private async withCommandSlot<T>(fn: () => Promise<T>): Promise<T> {
		if (this.activeCommands >= this.maxConcurrentCommands) {
			await new Promise<void>((resolveWaiter) => {
				this.commandWaiters.push(resolveWaiter);
			});
		} else {
			this.activeCommands += 1;
		}
		try {
			return await fn();
		} finally {
			const next = this.commandWaiters.shift();
			if (next) next();
			else this.activeCommands = Math.max(0, this.activeCommands - 1);
		}
	}

	private runAdb(args: string[], opts?: RunOptions): Promise<ExecResult> {
		return this.withCommandSlot(() => this.runner.run(args, opts));
	}

	private captureAdb(
		args: string[],
		opts?: RunOptions,
	): ReturnType<AdbRunner['capture']> {
		return this.withCommandSlot(() => this.runner.capture(args, opts));
	}

	private assertWritable(action: string): void {
		if (!this.readOnly) return;
		throw new AdbError(
			'read_only',
			`ADB_READ_ONLY está activo: ${action} está bloqueado.`,
			403,
		);
	}

	private invalidateDeviceCaches(serial?: string): void {
		if (serial) {
			this.infoCache.delete(serial);
			this.processesCache.delete(serial);
			for (const key of [...this.packagesCache.keys()]) {
				if (key.startsWith(`${serial}:`)) this.packagesCache.delete(key);
			}
		} else {
			this.infoCache.clear();
			this.packagesCache.clear();
			this.processesCache.clear();
		}
	}

	/** Reserva un path temporal para un upload en streaming. */
	async createUploadPath(extension = 'apk'): Promise<string> {
		const ext = extension.replace(/[^a-z0-9]/gi, '').slice(0, 8) || 'tmp';
		await mkdir(this.uploadsDir, { recursive: true, mode: 0o700 });
		return join(this.uploadsDir, `${randomUUID()}.${ext}`);
	}

	/** Borra temporales viejos de uploads/backups (se llama al arrancar). */
	async cleanupTempUploads(maxAgeMs = 6 * 60 * 60_000): Promise<number> {
		let names: string[];
		try {
			names = await readdir(this.uploadsDir);
		} catch {
			return 0;
		}
		const cutoff = Date.now() - maxAgeMs;
		let removed = 0;
		for (const name of names) {
			if (!/\.(apk|ab|part)$/i.test(name)) continue;
			const path = join(this.uploadsDir, name);
			try {
				const info = await stat(path);
				if (info.isFile() && info.mtimeMs < cutoff) {
					await rm(path, { force: true });
					removed += 1;
				}
			} catch {
				// archivo removido en paralelo o sin permisos: seguir
			}
		}
		return removed;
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
		return this.runAdb(args, opts);
	}

	private async fetchDevices(generation: number): Promise<AdbDevice[]> {
		const result = await this.runAdb(['devices', '-l'], {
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

	/**
	 * Ficha del dispositivo con cache corto + single-flight. `getprop`,
	 * battery, df, wm y uptime son 7 comandos: sin cache, navegar entre
	 * fichas o refrescar la UI los repetía todos.
	 */
	async getDeviceInfo(serialInput: string): Promise<DeviceInfo> {
		const serial = assertSerial(serialInput);
		const cached = this.infoCache.get(serial);
		if (cached && cached.expiresAt > Date.now()) return cached.value;
		const flight = this.infoInFlight.get(serial);
		if (flight) return flight;
		const request = this.collectDeviceInfo(serial)
			.then((value) => {
				if (this.infoCacheTtlMs > 0) {
					this.infoCache.set(serial, {
						value,
						expiresAt: Date.now() + this.infoCacheTtlMs,
					});
				}
				return value;
			})
			.finally(() => {
				if (this.infoInFlight.get(serial) === request) {
					this.infoInFlight.delete(serial);
				}
			});
		this.infoInFlight.set(serial, request);
		return request;
	}

	private async collectDeviceInfo(serial: string): Promise<DeviceInfo> {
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
		const branding = parseBranding(props);
		const bootloader = parseBootloader(props);

		return {
			serial,
			state:
				known?.state ?? (propsResult.exitCode === 0 ? 'device' : 'unknown'),
			transport: known?.transport ?? classifyTransport(serial),
			model: props['ro.product.model'] ?? known?.model ?? null,
			manufacturer: props['ro.product.manufacturer'] ?? null,
			device: props['ro.product.device'] ?? known?.device ?? null,
			branding,
			bootloader,
			aospUnlocked: bootloader.state === 'unlocked',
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
		this.assertWritable('ejecutar comandos shell');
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
		const result = await this.captureAdb(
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
		const key = `${serial}:${options.includeSystem ? 'all' : 'user'}`;
		const cached = this.packagesCache.get(key);
		if (cached && cached.expiresAt > Date.now()) return cached.value;
		const flight = this.packagesInFlight.get(key);
		if (flight) return flight;
		const request = this.collectPackages(serial, options.includeSystem)
			.then((value) => {
				if (this.queryCacheTtlMs > 0) {
					this.packagesCache.set(key, {
						value,
						expiresAt: Date.now() + this.queryCacheTtlMs,
					});
				}
				return value;
			})
			.finally(() => {
				if (this.packagesInFlight.get(key) === request) {
					this.packagesInFlight.delete(key);
				}
			});
		this.packagesInFlight.set(key, request);
		return request;
	}

	private async collectPackages(
		serial: string,
		includeSystem = false,
	): Promise<PackageInfo[]> {
		const args = ['-s', serial, 'shell', 'pm', 'list', 'packages', '-f'];
		if (!includeSystem) args.push('-3');

		const result = await this.runAdb(args, {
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
		const cached = this.processesCache.get(serial);
		if (cached && cached.expiresAt > Date.now()) return cached.value;
		const flight = this.processesInFlight.get(serial);
		if (flight) return flight;
		const request = this.collectProcesses(serial)
			.then((value) => {
				if (this.queryCacheTtlMs > 0) {
					this.processesCache.set(serial, {
						value,
						expiresAt: Date.now() + this.queryCacheTtlMs,
					});
				}
				return value;
			})
			.finally(() => {
				if (this.processesInFlight.get(serial) === request) {
					this.processesInFlight.delete(serial);
				}
			});
		this.processesInFlight.set(serial, request);
		return request;
	}

	private async collectProcesses(serial: string): Promise<ProcessListResult> {
		const result = await this.runAdb(['-s', serial, 'shell', 'ps', '-A'], {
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
		this.assertWritable('modificar paquetes');
		const serial = assertSerial(serialInput);
		const pkg = assertPackage(pkgInput);

		const opts: RunOptions = {
			timeoutMs: this.shellTimeoutMs,
			maxBytes: this.maxOutputBytes,
		};

		let result: ExecResult;
		switch (action) {
			case 'force-stop':
				result = await this.shellArgs(serial, ['am', 'force-stop', pkg], opts);
				break;
			case 'clear':
				result = await this.shellArgs(serial, ['pm', 'clear', pkg], opts);
				break;
			case 'uninstall':
				result = await this.runAdb(['-s', serial, 'uninstall', pkg], opts);
				break;
			default:
				throw new AdbError(
					'invalid_action',
					'Action must be force-stop, clear or uninstall.',
				);
		}
		this.invalidateDeviceCaches(serial);
		return result;
	}

	async reboot(
		serialInput: string,
		mode: RebootMode = 'system',
	): Promise<ExecResult> {
		this.assertWritable('reiniciar el dispositivo');
		const serial = assertSerial(serialInput);
		if (mode !== 'system' && mode !== 'recovery' && mode !== 'bootloader') {
			throw new AdbError(
				'invalid_mode',
				'Reboot mode must be system, recovery or bootloader.',
			);
		}

		const args = ['-s', serial, 'reboot'];
		if (mode !== 'system') args.push(mode);

		const result = await this.runAdb(args, {
			timeoutMs: 8_000,
			maxBytes: 32 * 1024,
		});
		if (result.exitCode === 0) {
			this.invalidateDevicesCache();
			this.invalidateDeviceCaches(serial);
		}
		return result;
	}

	async tcpip(serialInput: string, portInput = 5555): Promise<ExecResult> {
		this.assertWritable('activar TCP/IP');
		const result = await this.wireless.tcpip(serialInput, portInput);
		if (result.exitCode === 0) this.invalidateDevicesCache();
		return result;
	}

	/**
	 * Instala un APK que ya está en disco (el handler HTTP lo escribe en
	 * streaming). El caller es dueño de borrar `path`.
	 */
	async installApkPath(
		serialInput: string,
		path: string,
		filename: string,
		size: number,
	): Promise<InstallResult> {
		this.assertWritable('instalar APKs');
		const serial = assertSerial(serialInput);
		if (size <= 0) {
			throw new AdbError('empty_file', 'APK file is empty.');
		}
		if (size > this.maxApkBytes) {
			throw new AdbError(
				'file_too_large',
				`APK exceeds the ${Math.round(this.maxApkBytes / (1024 * 1024))} MB limit.`,
				413,
			);
		}
		if (!filename.toLowerCase().endsWith('.apk')) {
			throw new AdbError('invalid_file', 'Only .apk files can be installed.');
		}

		const result = await this.runAdb(['-s', serial, 'install', '-r', path], {
			timeoutMs: this.installTimeoutMs,
			maxBytes: 64 * 1024,
		});
		const output = `${result.stdout}\n${result.stderr}`;
		const success =
			result.exitCode === 0 &&
			/\bSuccess\b/i.test(output) &&
			!/\bFailure\b/i.test(output);
		if (success) {
			this.invalidateDevicesCache();
			this.invalidateDeviceCaches(serial);
		}
		return { ...result, success };
	}

	async installApk(
		serialInput: string,
		bytes: Uint8Array,
		filename: string,
	): Promise<InstallResult> {
		this.assertWritable('instalar APKs');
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
			return await this.installApkPath(
				serial,
				path,
				filename,
				bytes.byteLength,
			);
		} finally {
			await rm(path, { force: true }).catch(() => undefined);
		}
	}

	async connect(hostInput: string, portInput = 5555): Promise<ConnectResult> {
		this.assertWritable('conectar por ADB inalámbrico');
		const result = await this.wireless.connect(hostInput, portInput);
		if (result.success) {
			this.invalidateDevicesCache();
			this.invalidateDeviceCaches();
		}
		return result;
	}

	async pair(
		hostInput: string,
		portInput: number,
		codeInput: string,
	): Promise<ConnectResult> {
		this.assertWritable('emparejar por ADB inalámbrico');
		const result = await this.wireless.pair(hostInput, portInput, codeInput);
		if (result.success) this.invalidateDevicesCache();
		return result;
	}

	async disconnect(targetInput?: string): Promise<DisconnectResult> {
		this.assertWritable('desconectar ADB inalámbrico');
		const result = await this.wireless.disconnect(targetInput);
		if (result.success) {
			this.invalidateDevicesCache();
			this.invalidateDeviceCaches();
		}
		return result;
	}

	/**
	 * Backup del dispositivo:
	 *  - `apps`   -> `adb backup -apk -shared -all` (.ab)
	 *  - `system` -> igual + `-system` (incluye apps de sistema) (.ab)
	 *  - `config` -> ajustes global/secure/system, getprop, paquetes,
	 *                batería, pantalla, storage y red en JSON gzip.
	 *
	 * `adb backup` requiere confirmación en la pantalla del teléfono y
	 * puede no estar disponible en Android 12+ según OEM. El archivo se
	 * escribe a un temporal con nombre aleatorio y se borra al cerrar el
	 * stream de respuesta.
	 */
	async backup(serialInput: string, kindInput: string): Promise<BackupResult> {
		const serial = assertSerial(serialInput);
		const kind = kindInput.trim().toLowerCase() as BackupKind;
		if (kind !== 'apps' && kind !== 'system' && kind !== 'config') {
			throw new AdbError(
				'invalid_backup_kind',
				'Backup kind must be apps, system or config.',
			);
		}
		return kind === 'config'
			? this.backupConfig(serial)
			: this.backupAb(serial, kind);
	}

	private async backupAb(
		serial: string,
		kind: 'apps' | 'system',
	): Promise<BackupResult> {
		await mkdir(this.uploadsDir, { recursive: true, mode: 0o700 });
		const id = randomUUID();
		const path = join(this.uploadsDir, `${id}.ab`);
		const flags =
			kind === 'system'
				? ['-apk', '-shared', '-all', '-system']
				: ['-apk', '-shared', '-all'];

		try {
			const result = await this.runAdb(
				['-s', serial, 'backup', '-f', path, ...flags],
				{ timeoutMs: this.backupTimeoutMs, maxBytes: 64 * 1024 },
			);
			const file = Bun.file(path);
			let size = 0;
			try {
				size = file.size;
			} catch {
				size = 0;
			}
			if (result.exitCode !== 0 || size <= 0) {
				const detail =
					result.stderr.trim() ||
					'El dispositivo no generó el archivo de backup (¿confirmaste en la pantalla?).';
				throw new AdbError('backup_failed', detail, 502);
			}
			if (size > this.maxBackupBytes) {
				throw new AdbError(
					'backup_too_large',
					`Backup exceeds the ${Math.round(this.maxBackupBytes / (1024 * 1024))} MB limit.`,
					413,
				);
			}
			const header = new TextDecoder().decode(
				new Uint8Array(await file.slice(0, 32).arrayBuffer()),
			);
			if (!header.startsWith('ANDROID BACKUP')) {
				throw new AdbError(
					'backup_failed',
					'El archivo generado no tiene cabecera ANDROID BACKUP.',
					502,
				);
			}

			const reader = file.stream().getReader();
			const cleanup = () => {
				rm(path, { force: true }).catch(() => undefined);
			};
			const stream = new ReadableStream<Uint8Array>({
				async pull(controller) {
					try {
						const { done, value } = await reader.read();
						if (done) {
							cleanup();
							controller.close();
							return;
						}
						if (value) controller.enqueue(value);
					} catch (err) {
						cleanup();
						controller.error(err);
					}
				},
				async cancel() {
					await reader.cancel().catch(() => undefined);
					cleanup();
				},
			});
			const stamp = new Date().toISOString().replace(/[:.]/g, '-');
			return {
				kind,
				filename: `backup-${safeFileToken(serial)}-${kind}-${stamp}.ab`,
				contentType: 'application/octet-stream',
				size,
				stream,
				notes: [
					'Confirma “Hacer copia de seguridad de mis datos” en la pantalla del teléfono.',
					kind === 'system'
						? 'Incluye apps de sistema, APKs, datos de apps y almacenamiento compartido.'
						: 'Incluye APKs, datos de apps y almacenamiento compartido; no incluye apps de sistema.',
					'Android 12+ puede limitar adb backup según el fabricante.',
				],
			};
		} catch (err) {
			await rm(path, { force: true }).catch(() => undefined);
			throw err;
		}
	}

	private async backupConfig(serial: string): Promise<BackupResult> {
		const commands: Array<[string, string]> = [
			['settingsGlobal', 'settings list global'],
			['settingsSecure', 'settings list secure'],
			['settingsSystem', 'settings list system'],
			['props', 'getprop'],
			['packages', 'pm list packages -f'],
			['battery', 'dumpsys battery'],
			['displaySize', 'wm size'],
			['displayDensity', 'wm density'],
			['storage', 'df -k /data'],
			['network', 'ip addr'],
		];
		const opts: RunOptions = {
			timeoutMs: this.infoTimeoutMs,
			maxBytes: this.maxOutputBytes,
		};
		const results = await Promise.all(
			commands.map(async ([key, command]) => {
				const result = await this.shellArgs(serial, command, opts);
				return [key, result] as const;
			}),
		);
		const sections: Record<
			string,
			{
				command: string;
				stdout: string;
				stderr: string;
				exitCode: number;
				truncated: boolean;
			}
		> = {};
		for (const [index, [key]] of results.entries()) {
			const result = results[index][1];
			sections[key] = {
				command: commands[index][1],
				stdout: result.stdout,
				stderr: result.stderr,
				exitCode: result.exitCode,
				truncated: result.truncated,
			};
		}
		const payload = {
			schema: 'adb-workbench-config-backup/1',
			serial,
			generatedAt: new Date().toISOString(),
			format: 'json+gzip',
			sections,
		};
		const gz = new Uint8Array(gzipSync(JSON.stringify(payload, null, 2)));
		const stamp = new Date().toISOString().replace(/[:.]/g, '-');
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(gz);
				controller.close();
			},
		});
		return {
			kind: 'config',
			filename: `config-${safeFileToken(serial)}-${stamp}.json.gz`,
			contentType: 'application/gzip',
			size: gz.byteLength,
			stream,
			notes: [
				'Exporta ajustes global/secure/system, getprop, paquetes, batería, pantalla, almacenamiento y red.',
				'No requiere confirmación en el teléfono; se genera en el daemon.',
			],
		};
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

function safeFileToken(value: string): string {
	return value.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 64) || 'device';
}

export function createAdbService(options: AdbServiceOptions = {}): AdbService {
	return new AdbService(options);
}

export type { LogcatLevel };
