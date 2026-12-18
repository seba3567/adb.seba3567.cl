/**
 * Transporte de cada dispositivo ADB.
 *
 * `adb devices -l` mezcla en la misma lista dispositivos USB,
 * inalámbricos (IP:puerto / mDNS) y emuladores. El módulo los clasifica
 * explícitamente en vez de que la UI adivine por el formato del serial:
 * la lista se puede separar en "ADB conectado" (USB) y "Wi-Fi".
 */

import type { AdbDevice, AdbTransport, DeviceGroups } from './types.ts';

export function classifyTransport(
	serial: string,
	usbField?: string | null,
): AdbTransport {
	const value = serial.trim();
	if (!value) return 'unknown';
	if (value.startsWith('emulator-')) return 'emulator';
	if (value.includes(':') || value.includes('_adb-tls-connect._tcp')) {
		return 'wireless';
	}
	if (usbField && usbField.trim() !== '') return 'usb';
	// Serial clásico de teléfono USB (R5CT..., ABC123...).
	if (/^[A-Za-z0-9._-]+$/.test(value)) return 'usb';
	return 'unknown';
}

export function isWirelessSerial(serial: string): boolean {
	return classifyTransport(serial) === 'wireless';
}

export function groupDevicesByTransport(devices: AdbDevice[]): DeviceGroups {
	const groups: DeviceGroups = {
		usb: [],
		wireless: [],
		emulator: [],
		unknown: [],
	};
	for (const device of devices) {
		groups[device.transport].push(device);
	}
	return groups;
}

export function transportLabel(transport: AdbTransport | string): string {
	switch (transport) {
		case 'usb':
			return 'USB';
		case 'wireless':
			return 'Wi-Fi';
		case 'emulator':
			return 'Emulador';
		default:
			return 'Desconocido';
	}
}
