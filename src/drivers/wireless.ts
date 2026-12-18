/**
 * Driver inalámbrico de ADB (Wi-Fi).
 *
 * Aislado del driver USB/conectado: agrupa las operaciones que solo
 * existen para dispositivos de red — `adb connect`, `adb pair`,
 * `adb disconnect` y `adb tcpip` — con su propia validación de host,
 * puerto, target y código de 6 dígitos.
 */

import { parseConnectOutput } from '../parse.ts';
import type { AdbRunner } from '../runner.ts';
import type { ConnectResult, DisconnectResult, ExecResult } from '../types.ts';
import {
	assertHost,
	assertPairingCode,
	assertPort,
	assertSerial,
	assertTarget,
} from '../validation.ts';

type WirelessExecutor = (
	args: string[],
	opts?: { timeoutMs?: number; maxBytes?: number },
) => Promise<ExecResult>;

export class WirelessDriver {
	private readonly execute: WirelessExecutor;

	constructor(
		runner: AdbRunner,
		private readonly tcpipTimeoutMs = 10_000,
		execute?: WirelessExecutor,
	) {
		this.execute = execute ?? ((args, opts) => runner.run(args, opts));
	}

	async connect(hostInput: string, portInput = 5555): Promise<ConnectResult> {
		const host = assertHost(hostInput);
		const port = assertPort(portInput);
		const target = `${host}:${port}`;

		const result = await this.execute(['connect', target], {
			timeoutMs: 15_000,
			maxBytes: 32 * 1024,
		});
		const output = `${result.stdout}\n${result.stderr}`.trim();
		const parsed = parseConnectOutput(output);
		return {
			target,
			success: parsed.success && result.exitCode === 0,
			output,
		};
	}

	async pair(
		hostInput: string,
		portInput: number,
		codeInput: string,
	): Promise<ConnectResult> {
		const host = assertHost(hostInput);
		const port = assertPort(portInput);
		const code = assertPairingCode(codeInput);
		const target = `${host}:${port}`;

		const result = await this.execute(['pair', target, code], {
			timeoutMs: 20_000,
			maxBytes: 32 * 1024,
		});
		const output = `${result.stdout}\n${result.stderr}`.trim();
		return {
			target,
			success: result.exitCode === 0 && /Successfully paired/i.test(output),
			output,
		};
	}

	async disconnect(targetInput?: string): Promise<DisconnectResult> {
		const target = targetInput ? assertTarget(targetInput) : null;
		const args = target ? ['disconnect', target] : ['disconnect'];
		const result = await this.execute(args, {
			timeoutMs: 8_000,
			maxBytes: 32 * 1024,
		});
		const output = `${result.stdout}\n${result.stderr}`.trim();
		const failed = /error|no such device|failed/i.test(output);
		return {
			target,
			success: result.exitCode === 0 && !failed,
			output,
		};
	}

	async tcpip(serialInput: string, portInput = 5555): Promise<ExecResult> {
		const serial = assertSerial(serialInput);
		const port = assertPort(portInput);

		return this.execute(['-s', serial, 'tcpip', String(port)], {
			timeoutMs: this.tcpipTimeoutMs,
			maxBytes: 32 * 1024,
		});
	}
}
