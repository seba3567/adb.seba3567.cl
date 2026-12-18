/**
 * Validación de entradas del dominio ADB.
 *
 * Centralizada acá para que service, HTTP y los drivers (USB /
 * inalámbrico) rechacen exactamente los mismos valores antes de tocar
 * `adb`. Los mensajes son códigos estables para que el front los mapee.
 */

export class AdbError extends Error {
	readonly code: string;
	readonly status: number;

	constructor(code: string, message: string, status = 400) {
		super(message);
		this.name = 'AdbError';
		this.code = code;
		this.status = status;
	}
}

const SERIAL_RE = /^[A-Za-z0-9._:%-]{1,128}$/;
const PACKAGE_RE = /^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+$/;
const HOST_RE =
	/^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?|\[[0-9A-Fa-f:.]+\])$/;
const TARGET_RE = /^[A-Za-z0-9.\-[\]:]{1,128}$/;
const CODE_RE = /^\d{6}$/;

export function assertSerial(serial: string): string {
	const value = serial.trim();
	if (!SERIAL_RE.test(value)) {
		throw new AdbError(
			'invalid_serial',
			'Invalid device serial. Expected letters, digits, ".", "_", ":", "%" or "-".',
		);
	}
	return value;
}

export function assertPackage(pkg: string): string {
	const value = pkg.trim();
	if (!PACKAGE_RE.test(value)) {
		throw new AdbError('invalid_package', 'Invalid Android package name.');
	}
	return value;
}

export function assertHost(host: string): string {
	const value = host.trim();
	if (!HOST_RE.test(value)) {
		throw new AdbError('invalid_host', 'Invalid host or IP address.');
	}
	return value;
}

export function assertPort(port: number): number {
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		throw new AdbError(
			'invalid_port',
			'Port must be an integer between 1 and 65535.',
		);
	}
	return port;
}

export function assertTarget(target: string): string {
	const value = target.trim();
	if (!TARGET_RE.test(value) || !value.includes(':')) {
		throw new AdbError(
			'invalid_target',
			'Invalid target. Expected host:port (for example 192.168.1.20:5555).',
		);
	}
	return value;
}

export function assertPairingCode(codeInput: string): string {
	const code = codeInput.trim();
	if (!CODE_RE.test(code)) {
		throw new AdbError('invalid_code', 'Pairing code must be 6 digits.');
	}
	return code;
}

export function commandError(
	prefix: string,
	result: { stderr: string; exitCode: number },
): string {
	const detail = result.stderr.trim() || `exit code ${result.exitCode}`;
	return `${prefix}: ${detail}`;
}
