/**
 * Runner real sobre el binario `adb`.
 *
 * Usa `Bun.spawn` con argumentos en array (nunca un string de shell del
 * host): el serial, el comando y los paquetes viajan como argv, así que
 * no hay inyección de comandos locales. Los timeouts y el tope de
 * bytes evitan que un `shell` colgado o un `logcat` infinito tumben al
 * servidor.
 */

import type { AdbVersionInfo, CaptureResult, ExecResult } from './types.ts';

export type RunOptions = {
	timeoutMs?: number;
	maxBytes?: number;
	stdin?: string;
	env?: Record<string, string | undefined>;
};

export type SpawnedAdb = {
	stdout: ReadableStream<Uint8Array>;
	stderr: ReadableStream<Uint8Array>;
	exited: Promise<number>;
	kill: () => void;
};

export interface AdbRunner {
	readonly binary: string;
	version(): Promise<AdbVersionInfo>;
	run(args: string[], opts?: RunOptions): Promise<ExecResult>;
	capture(args: string[], opts?: RunOptions): Promise<CaptureResult>;
	spawn(args: string[]): SpawnedAdb;
	stream(
		args: string[],
		signal?: AbortSignal,
	): AsyncGenerator<Uint8Array, void, void>;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BYTES = 256 * 1024;

const decoder = new TextDecoder('utf-8', { fatal: false });

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

async function readLimited(
	stream: ReadableStream<Uint8Array<ArrayBuffer>>,
	maxBytes: number,
	onOverflow: () => void,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; truncated: boolean }> {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	let truncated = false;

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;

			if (total + value.byteLength > maxBytes) {
				const remaining = Math.max(0, maxBytes - total);
				if (remaining > 0) chunks.push(value.subarray(0, remaining));
				total += remaining;
				truncated = true;
				onOverflow();
				break;
			}

			chunks.push(value);
			total += value.byteLength;
		}
	} catch {
		// El proceso fue matado (timeout / overflow) o el stream se cerró.
	} finally {
		try {
			await reader.cancel();
		} catch {
			// noop
		}
	}

	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return { bytes, truncated };
}

export class BunAdbRunner implements AdbRunner {
	readonly binary: string;

	constructor(binary = Bun.env.ADB_BIN || 'adb') {
		this.binary = binary;
	}

	private env(opts?: RunOptions): Record<string, string | undefined> {
		return opts?.env ?? Bun.env;
	}

	async run(args: string[], opts: RunOptions = {}): Promise<ExecResult> {
		const started = performance.now();
		const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
		let timer: ReturnType<typeof setTimeout> | undefined;

		try {
			const proc = Bun.spawn([this.binary, ...args], {
				stdout: 'pipe',
				stderr: 'pipe',
				stdin: 'pipe',
				env: this.env(opts),
			});

			let timedOut = false;
			timer = setTimeout(() => {
				timedOut = true;
				try {
					proc.kill();
				} catch {
					// noop
				}
			}, timeoutMs);

			const onOverflow = () => {
				try {
					proc.kill();
				} catch {
					// noop
				}
			};

			if (opts.stdin !== undefined) {
				proc.stdin.write(opts.stdin);
			}
			await proc.stdin.end();

			const [stdout, stderr, exitCode] = await Promise.all([
				readLimited(proc.stdout, maxBytes, onOverflow),
				readLimited(proc.stderr, Math.min(maxBytes, 64 * 1024), onOverflow),
				proc.exited,
			]);

			const durationMs = Math.round(performance.now() - started);
			const stderrText = decoder.decode(stderr.bytes);
			const timeoutNote = timedOut
				? `\n[adb] timed out after ${timeoutMs} ms`
				: '';

			return {
				stdout: decoder.decode(stdout.bytes),
				stderr: `${stderrText}${timeoutNote}`.trim(),
				exitCode: timedOut ? 124 : exitCode,
				durationMs,
				truncated: stdout.truncated || stderr.truncated,
			};
		} catch (err) {
			return {
				stdout: '',
				stderr: errorMessage(err),
				exitCode: 127,
				durationMs: Math.round(performance.now() - started),
				truncated: false,
			};
		} finally {
			if (timer) clearTimeout(timer);
		}
	}

	async capture(args: string[], opts: RunOptions = {}): Promise<CaptureResult> {
		const timeoutMs = opts.timeoutMs ?? 20_000;
		const maxBytes = opts.maxBytes ?? 32 * 1024 * 1024;
		let timer: ReturnType<typeof setTimeout> | undefined;

		try {
			const proc = Bun.spawn([this.binary, ...args], {
				stdout: 'pipe',
				stderr: 'pipe',
				stdin: 'pipe',
				env: this.env(opts),
			});
			await proc.stdin.end();

			let timedOut = false;
			timer = setTimeout(() => {
				timedOut = true;
				try {
					proc.kill();
				} catch {
					// noop
				}
			}, timeoutMs);

			const onOverflow = () => {
				try {
					proc.kill();
				} catch {
					// noop
				}
			};

			const [captured, stderr, exitCode] = await Promise.all([
				readLimited(proc.stdout, maxBytes, onOverflow),
				readLimited(proc.stderr, 64 * 1024, onOverflow),
				proc.exited,
			]);

			const stderrText = decoder.decode(stderr.bytes);
			return {
				bytes: captured.bytes,
				stderr:
					`${stderrText}${timedOut ? `\n[adb] timed out after ${timeoutMs} ms` : ''}`.trim(),
				exitCode: timedOut ? 124 : exitCode,
				truncated: captured.truncated,
			};
		} catch (err) {
			return {
				bytes: new Uint8Array(),
				stderr: errorMessage(err),
				exitCode: 127,
				truncated: false,
			};
		} finally {
			if (timer) clearTimeout(timer);
		}
	}

	spawn(args: string[]): SpawnedAdb {
		const proc = Bun.spawn([this.binary, ...args], {
			stdout: 'pipe',
			stderr: 'pipe',
			stdin: 'ignore',
			env: Bun.env,
		});

		return {
			stdout: proc.stdout,
			stderr: proc.stderr,
			exited: proc.exited,
			kill: () => {
				try {
					proc.kill();
				} catch {
					// noop
				}
			},
		};
	}

	async *stream(
		args: string[],
		signal?: AbortSignal,
	): AsyncGenerator<Uint8Array, void, void> {
		const proc = this.spawn(args);
		const onAbort = () => {
			proc.kill();
		};

		if (signal?.aborted) proc.kill();
		else signal?.addEventListener('abort', onAbort, { once: true });

		const reader = proc.stdout.getReader();
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				if (value && value.byteLength > 0) yield value;
			}
		} finally {
			signal?.removeEventListener('abort', onAbort);
			try {
				await reader.cancel();
			} catch {
				// noop
			}
			proc.kill();
			await proc.exited.catch(() => undefined);
		}
	}

	async version(): Promise<AdbVersionInfo> {
		const result = await this.run(['version'], {
			timeoutMs: 5_000,
			maxBytes: 16 * 1024,
		});
		const text = `${result.stdout}\n${result.stderr}`;
		const first = text.match(/Android Debug Bridge version\s+([^\r\n]+)/i);
		const build = text.match(/^Version\s+([^\r\n]+)$/im);
		const installed = text.match(/^Installed as\s+([^\r\n]+)$/im);

		if (result.exitCode !== 0 || !first) {
			return {
				available: false,
				version: null,
				binary: this.binary,
				error: result.stderr.trim() || 'adb binary not found or not executable',
			};
		}

		const version = build
			? `${first[1].trim()} (${build[1].trim()})`
			: first[1].trim();

		return {
			available: true,
			version: installed ? `${version} · ${installed[1].trim()}` : version,
			binary: this.binary,
			error: null,
		};
	}
}

export function createBunRunner(binary?: string): AdbRunner {
	return new BunAdbRunner(binary);
}
