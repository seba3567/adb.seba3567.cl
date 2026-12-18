/**
 * Parser puro de las salidas de `adb`.
 *
 * Todo lo que se puede testear sin un teléfono conectado vive acá:
 * `parseDevicesOutput`, `parseBattery`, `parseDf`, `parsePackages`, etc.
 * Los formatos varían entre versiones de Android y de platform-tools,
 * así que los parsers son tolerantes a líneas de ruido y campos
 * faltantes. Nunca tiran: devuelven null/valores vacíos cuando no hay
 * datos.
 */

import { classifyTransport } from './transport.ts';
import type {
	AdbDevice,
	BatteryInfo,
	BatteryStatus,
	DeviceState,
	DisplayInfo,
	PackageInfo,
	ProcessInfo,
	StorageInfo,
} from './types.ts';

const KNOWN_STATES: ReadonlySet<string> = new Set([
	'device',
	'unauthorized',
	'offline',
	'recovery',
	'sideload',
	'bootloader',
	'connecting',
]);

export function normalizeState(raw: string): DeviceState {
	const trimmed = raw.trim().toLowerCase();
	if (trimmed.startsWith('no permissions')) return 'no_permissions';
	if (KNOWN_STATES.has(trimmed)) return trimmed as DeviceState;
	// `fastboot` / `host` no son estados de adb, pero si llegan
	// prefijados por una versión nueva, no queremos romper la UI.
	if (trimmed.includes('unauthorized')) return 'unauthorized';
	if (trimmed.includes('offline')) return 'offline';
	return 'unknown';
}

/**
 * Parsea `adb devices -l`.
 *
 * Formato de cada línea:
 *   <serial> <state> [key:value ...]
 *
 * `no permissions` es el único estado con espacios: viene seguido de
 * un mensaje entre paréntesis y la URL de las udev rules.
 */
export function parseDevicesOutput(output: string): AdbDevice[] {
	const devices: AdbDevice[] = [];

	for (const rawLine of output.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		if (line.startsWith('*')) continue;
		if (line.startsWith('List of devices attached')) continue;
		if (line === 'adb server version' || line.startsWith('adb server'))
			continue;

		const tokens = line.split(/\s+/);
		if (tokens.length < 2) continue;

		const serial = tokens[0];
		let rawState: string;
		let rest: string;

		if (
			tokens[1].toLowerCase() === 'no' &&
			tokens[2]?.startsWith('permissions')
		) {
			rawState = 'no permissions';
			rest = tokens.slice(3).join(' ');
		} else {
			rawState = tokens[1];
			rest = tokens.slice(2).join(' ');
		}

		const state = normalizeState(rawState);
		const fields = new Map<string, string>();
		for (const match of rest.matchAll(/([a-z_]+):(\S+)/gi)) {
			fields.set(match[1].toLowerCase(), match[2]);
		}

		const usb = fields.get('usb') ?? null;
		devices.push({
			serial,
			state,
			rawState,
			transport: classifyTransport(serial, usb),
			model: fields.get('model')?.replaceAll('_', ' ') ?? null,
			product: fields.get('product') ?? null,
			device: fields.get('device') ?? null,
			transportId: fields.get('transport_id') ?? null,
			usb,
			description: rest,
		});
	}

	return devices;
}

/** Parsea `getprop`: cada línea es `[clave]: [valor]`. */
export function parseGetprop(output: string): Record<string, string> {
	const props: Record<string, string> = {};
	for (const rawLine of output.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		const match = line.match(/^\[([^\]]+)\]:\s*\[(.*)\]$/);
		if (!match) continue;
		props[match[1]] = match[2];
	}
	return props;
}

function parseKeyValues(output: string): Map<string, string> {
	const values = new Map<string, string>();
	for (const rawLine of output.split(/\r?\n/)) {
		const match = rawLine.match(/^\s*([A-Za-z][A-Za-z0-9 _-]*?):\s*(.*?)\s*$/);
		if (!match) continue;
		values.set(match[1].trim().toLowerCase(), match[2]);
	}
	return values;
}

function toNumber(raw: string | undefined | null): number | null {
	if (raw === undefined || raw === null) return null;
	const cleaned = raw.replace(/[^0-9.+-]/g, '');
	if (cleaned === '' || cleaned === '-' || cleaned === '+') return null;
	const value = Number(cleaned);
	return Number.isFinite(value) ? value : null;
}

function batteryStatusFrom(raw: string | undefined): BatteryStatus {
	switch (raw?.trim()) {
		case '1':
			return 'unknown';
		case '2':
			return 'charging';
		case '3':
			return 'discharging';
		case '4':
			return 'not_charging';
		case '5':
			return 'full';
		default:
			return 'unknown';
	}
}

/** Parsea la salida de `dumpsys battery`. */
export function parseBattery(output: string): BatteryInfo {
	const kv = parseKeyValues(output);
	const status = batteryStatusFrom(kv.get('status'));

	const rawLevel = toNumber(kv.get('level'));
	const scale = toNumber(kv.get('scale')) ?? 100;
	let level: number | null = null;
	if (rawLevel !== null && scale > 0) {
		level = Math.max(0, Math.min(100, Math.round((rawLevel * 100) / scale)));
	}

	const powered =
		kv.get('ac powered') === 'true' ||
		kv.get('usb powered') === 'true' ||
		kv.get('wireless powered') === 'true';
	const charging =
		status === 'charging' || status === 'full'
			? true
			: powered
				? true
				: status === 'unknown' && !kv.has('status')
					? null
					: false;

	const rawTemp = toNumber(kv.get('temperature'));
	const temperatureC =
		rawTemp === null
			? null
			: Math.abs(rawTemp) > 100
				? Math.round(rawTemp) / 10
				: rawTemp;

	return {
		level,
		status,
		charging,
		temperatureC,
		voltageMv: toNumber(kv.get('voltage')),
	};
}

/** Parsea `df -k /data` (toybox y coreutils comparten las columnas). */
export function parseDf(output: string): StorageInfo {
	const empty: StorageInfo = {
		filesystem: null,
		totalBytes: null,
		usedBytes: null,
		availableBytes: null,
		usePercent: null,
	};

	for (const rawLine of output.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line.toLowerCase().startsWith('/dev/')) continue;
		const match = line.match(/^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+(\S+)/);
		if (!match) continue;
		const totalKb = Number(match[2]);
		const usedKb = Number(match[3]);
		const availableKb = Number(match[4]);
		return {
			filesystem: match[1],
			totalBytes: totalKb * 1024,
			usedBytes: usedKb * 1024,
			availableBytes: availableKb * 1024,
			usePercent: Number(match[5]),
		};
	}

	return empty;
}

export function parseWmSize(output: string): {
	width: number | null;
	height: number | null;
} {
	// "Physical size: 1080x2400" — si hay Override size, ese es el que
	// el usuario ve, así que preferimos el último que aparezca.
	const matches = [
		...output.matchAll(/(?:Physical|Override) size:\s*(\d+)x(\d+)/gi),
	];
	const last = matches.at(-1);
	if (!last) return { width: null, height: null };
	return { width: Number(last[1]), height: Number(last[2]) };
}

export function parseWmDensity(output: string): number | null {
	const matches = [
		...output.matchAll(/(?:Physical|Override) density:\s*(\d+)/gi),
	];
	const last = matches.at(-1);
	return last ? Number(last[1]) : null;
}

export function parseDisplay(
	sizeOut: string,
	densityOut: string,
): DisplayInfo | null {
	const size = parseWmSize(sizeOut);
	const density = parseWmDensity(densityOut);
	if (size.width === null && size.height === null && density === null)
		return null;
	return { width: size.width, height: size.height, density };
}

export function parseUptime(output: string): number | null {
	const first = output.trim().split(/\s+/)[0];
	if (!first) return null;
	const value = Number(first);
	return Number.isFinite(value) ? Math.floor(value) : null;
}

/**
 * Parsea `pm list packages [-f]`.
 *
 * Con `-f`: `package:/data/app/.../base.apk=com.pkg`.
 * Sin `-f`: `package:com.pkg`.
 */
export function parsePackages(output: string): PackageInfo[] {
	const byName = new Map<string, PackageInfo>();

	for (const rawLine of output.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line.startsWith('package:')) continue;
		const body = line.slice('package:'.length);
		const eq = body.lastIndexOf('=');
		if (eq > 0) {
			const name = body.slice(eq + 1).trim();
			const apkPath = body.slice(0, eq).trim();
			if (name) byName.set(name, { name, apkPath: apkPath || null });
		} else {
			const name = body.trim();
			if (name) byName.set(name, { name, apkPath: null });
		}
	}

	return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Parsea `ps -A` de Android (toybox y toolbox viejo).
 *
 * Toybox imprime un header con columnas variables:
 *   USER PID PPID VSZ RSS WCHAN ADDR S NAME
 * El parser ubica las columnas por nombre en el header y usa NAME como
 * el resto de la línea (los nombres de proceso pueden tener espacios).
 */
export function parsePsOutput(output: string): ProcessInfo[] {
	const lines = output
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	if (lines.length === 0) return [];

	const headerIndex = lines.findIndex((line) => {
		const upper = line.toUpperCase().split(/\s+/);
		return (
			upper.includes('PID') &&
			(upper.includes('NAME') ||
				upper.includes('CMD') ||
				upper.includes('ARGS'))
		);
	});

	let headerMap: {
		pid: number;
		ppid: number;
		user: number;
		rss: number;
		state: number;
		name: number;
	} | null = null;

	let dataStart = 0;
	if (headerIndex >= 0) {
		const cols = lines[headerIndex].toUpperCase().split(/\s+/);
		const find = (...names: string[]) => {
			for (const name of names) {
				const idx = cols.indexOf(name);
				if (idx >= 0) return idx;
			}
			return -1;
		};
		headerMap = {
			pid: find('PID'),
			ppid: find('PPID'),
			user: find('USER', 'UID'),
			rss: find('RSS'),
			state: find('S', 'STAT', 'STATE'),
			name: find('NAME', 'CMD', 'ARGS'),
		};
		dataStart = headerIndex + 1;
	}

	const processes: ProcessInfo[] = [];
	const seen = new Set<number>();

	for (let i = dataStart; i < lines.length; i++) {
		const line = lines[i];
		if (!headerMap) {
			// Fallback para salidas sin header (algunos `ps` viejos):
			// USER PID PPID VSIZE RSS WCHAN PC NAME
			const tokens = line.split(/\s+/);
			if (tokens.length < 8 || !/^\d+$/.test(tokens[1])) continue;
			const hasState = tokens.length >= 9 && /^[A-Za-z]$/.test(tokens[7]);
			const name = tokens.slice(hasState ? 8 : 7).join(' ');
			addProcess(processes, seen, {
				pid: Number(tokens[1]),
				ppid: /^\d+$/.test(tokens[2]) ? Number(tokens[2]) : null,
				user: tokens[0],
				rssKb: /^\d+$/.test(tokens[4]) ? Number(tokens[4]) : null,
				state: hasState ? tokens[7] : null,
				name,
			});
			continue;
		}

		const tokens = line.split(/\s+/);
		if (tokens.length <= headerMap.pid) continue;
		const pidRaw = tokens[headerMap.pid];
		if (!/^\d+$/.test(pidRaw)) continue;

		const nameIdx = headerMap.name >= 0 ? headerMap.name : tokens.length - 1;
		const name = tokens.slice(nameIdx).join(' ') || '?';
		const ppidRaw = tokens[headerMap.ppid];
		const rssRaw = tokens[headerMap.rss];
		const stateRaw = headerMap.state >= 0 ? tokens[headerMap.state] : undefined;

		addProcess(processes, seen, {
			pid: Number(pidRaw),
			ppid:
				ppidRaw !== undefined && /^\d+$/.test(ppidRaw) ? Number(ppidRaw) : null,
			user: headerMap.user >= 0 ? (tokens[headerMap.user] ?? null) : null,
			rssKb:
				rssRaw !== undefined && /^\d+$/.test(rssRaw) ? Number(rssRaw) : null,
			state: stateRaw ?? null,
			name,
		});
	}

	return processes;
}

function addProcess(
	list: ProcessInfo[],
	seen: Set<number>,
	process: ProcessInfo,
): boolean {
	if (seen.has(process.pid)) return false;
	seen.add(process.pid);
	list.push(process);
	return true;
}

export function parseConnectOutput(output: string): {
	success: boolean;
	alreadyConnected: boolean;
} {
	const text = output.toLowerCase();
	const alreadyConnected = text.includes('already connected');
	const success =
		text.includes('connected to') ||
		alreadyConnected ||
		text.includes('already paired');
	const failure =
		!success &&
		(text.includes('failed') ||
			text.includes('unable') ||
			text.includes('cannot') ||
			text.includes('refused') ||
			text.includes('error'));
	return { success: success && !(failure && !success), alreadyConnected };
}
