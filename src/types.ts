/**
 * Tipos públicos del módulo ADB.
 *
 * El módulo no depende de Svelte, de Bun.serve ni del sitio: solo del
 * runner que ejecuta el binario `adb`. Eso permite testearlo con un
 * runner falso y reusarlo desde cualquier proceso.
 */

export type DeviceState =
	| 'device'
	| 'unauthorized'
	| 'offline'
	| 'recovery'
	| 'sideload'
	| 'bootloader'
	| 'no_permissions'
	| 'connecting'
	| 'unknown';

export type AdbTransport = 'usb' | 'wireless' | 'emulator' | 'unknown';

export type AdbDevice = {
	serial: string;
	state: DeviceState;
	rawState: string;
	transport: AdbTransport;
	model: string | null;
	product: string | null;
	device: string | null;
	transportId: string | null;
	usb: string | null;
	description: string;
};

export type DeviceGroups = {
	usb: AdbDevice[];
	wireless: AdbDevice[];
	emulator: AdbDevice[];
	unknown: AdbDevice[];
};

export type ExecResult = {
	stdout: string;
	stderr: string;
	exitCode: number;
	durationMs: number;
	truncated: boolean;
};

export type CaptureResult = {
	bytes: Uint8Array<ArrayBuffer>;
	stderr: string;
	exitCode: number;
	truncated: boolean;
};

export type BatteryStatus =
	'charging' | 'discharging' | 'full' | 'not_charging' | 'unknown';

export type BatteryInfo = {
	level: number | null;
	status: BatteryStatus;
	charging: boolean | null;
	temperatureC: number | null;
	voltageMv: number | null;
};

export type StorageInfo = {
	filesystem: string | null;
	totalBytes: number | null;
	usedBytes: number | null;
	availableBytes: number | null;
	usePercent: number | null;
};

export type DisplayInfo = {
	width: number | null;
	height: number | null;
	density: number | null;
};

export type BrandingInfo = {
	/** Clave estable para que la UI elija tratamiento visual (samsung, google, xiaomi...). */
	key: string;
	name: string;
	family: string | null;
	manufacturer: string | null;
	rawBrand: string | null;
};

export type BootloaderState = 'locked' | 'unlocked' | 'unknown';

export type BootloaderInfo = {
	state: BootloaderState;
	locked: boolean | null;
	unlockSupported: boolean | null;
	unlockAllowed: boolean | null;
	verifiedBoot: string | null;
	deviceState: string | null;
	/** Propiedad que decidió el estado (diagnóstico). */
	evidence: string | null;
};

export type DeviceInfo = {
	serial: string;
	state: DeviceState;
	transport: AdbTransport;
	model: string | null;
	manufacturer: string | null;
	device: string | null;
	branding: BrandingInfo;
	bootloader: BootloaderInfo;
	/** Atajo: `bootloader.state === 'unlocked'`. Habilita las herramientas AOSP. */
	aospUnlocked: boolean;
	androidRelease: string | null;
	sdk: number | null;
	buildId: string | null;
	buildFingerprint: string | null;
	abi: string | null;
	soc: string | null;
	battery: BatteryInfo;
	storage: StorageInfo;
	display: DisplayInfo | null;
	uptimeSeconds: number | null;
	collectedAt: string;
	warnings: string[];
};

export type AdbVersionInfo = {
	available: boolean;
	version: string | null;
	binary: string;
	error: string | null;
};

export type PackageInfo = {
	name: string;
	apkPath: string | null;
};

export type ProcessInfo = {
	pid: number;
	ppid: number | null;
	user: string | null;
	rssKb: number | null;
	state: string | null;
	name: string;
};

export type ProcessListResult = {
	processes: ProcessInfo[];
	total: number;
	collectedAt: string;
};

export type PackageAction = 'force-stop' | 'clear' | 'uninstall';

export type RebootMode = 'system' | 'recovery' | 'bootloader';

export type LogcatLevel = 'V' | 'D' | 'I' | 'W' | 'E' | 'F' | 'S';

export type LogcatOptions = {
	level?: LogcatLevel;
	tag?: string | null;
	tail?: number;
};

export type ConnectResult = {
	target: string;
	success: boolean;
	output: string;
};

export type DisconnectResult = {
	target: string | null;
	success: boolean;
	output: string;
};

export type HealthResult = {
	ok: true;
	adb: AdbVersionInfo;
	devices: {
		total: number;
		online: number;
		unauthorized: number;
		offline: number;
	};
	now: string;
};

export type ShellOptions = {
	timeoutMs?: number;
};

export type InstallResult = ExecResult & {
	success: boolean;
};

export type BackupKind = 'apps' | 'system' | 'config';

export type BackupResult = {
	kind: BackupKind;
	filename: string;
	contentType: string;
	/** Tamaño en bytes del archivo a descargar. */
	size: number;
	stream: ReadableStream<Uint8Array>;
	/** Avisos para el usuario (p. ej. confirmación en pantalla). */
	notes: string[];
};
