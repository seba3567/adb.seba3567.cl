/**
 * Handler HTTP del módulo ADB.
 *
 * Se monta en cualquier `Bun.serve` (daemon standalone o embebido) y
 * atiende solo paths `/api/adb/*`; para cualquier otro devuelve `null`
 * para que el host siga con estáticos / otras rutas.
 *
 * Seguridad:
 *   - si `token` está configurado, TODOS los endpoints de control
 *     (shell, reboot, install, package actions, wireless) exigen
 *     `x-adb-token` o `Authorization: Bearer`.
 *   - con `protectReads`, los endpoints de lectura también exigen token.
 *   - sin token, las operaciones de control siguen aceptando requests
 *     sin `Origin` (curl/local) pero rechazan `Origin` de otro host
 *     (CSRF desde una página abierta en el navegador).
 *   - el token se compara en tiempo constante.
 *   - bodies JSON y uploads tienen tope real mientras se leen.
 */

import { timingSafeEqual } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { MultipartError, streamMultipartFile } from './multipart.ts';
import {
	BodyTooLargeError,
	errorResponse,
	jsonResponse as json,
	readTextLimited,
} from './security.ts';
import type { AdbService } from './service.ts';
import { groupDevicesByTransport } from './transport.ts';
import type { LogcatLevel, PackageAction, RebootMode } from './types.ts';
import { AdbError } from './validation.ts';

export type AdbHandlerOptions = {
	/** Vacío/undefined = control abierto (modo local). */
	token?: string;
	/** Exigir token también en endpoints de lectura (devices, screenshot, logcat, etc.). */
	protectReads?: boolean;
	/** Límite de JSON para los bodies de control. */
	maxJsonBytes?: number;
	/** Límite del upload de APK. */
	maxApkBytes?: number;
};

type JsonObject = Record<string, unknown>;

class HttpError extends Error {
	readonly code: string;
	readonly status: number;

	constructor(code: string, message: string, status = 400) {
		super(message);
		this.name = 'HttpError';
		this.code = code;
		this.status = status;
	}
}

function safeEqual(a: string, b: string): boolean {
	const left = Buffer.from(a);
	const right = Buffer.from(b);
	if (left.length !== right.length) {
		timingSafeEqual(left, Buffer.alloc(left.length));
		return false;
	}
	return timingSafeEqual(left, right);
}

async function readJson(req: Request, maxBytes: number): Promise<JsonObject> {
	const contentType = req.headers.get('content-type') ?? '';
	if (!contentType.toLowerCase().includes('application/json')) {
		throw new HttpError(
			'invalid_content_type',
			'Content-Type must be application/json.',
			415,
		);
	}

	let text: string;
	try {
		text = await readTextLimited(req, maxBytes);
	} catch (err) {
		if (err instanceof BodyTooLargeError) {
			throw new HttpError('body_too_large', 'JSON body is too large.', 413);
		}
		throw err;
	}

	let parsed: unknown;
	try {
		parsed = text.trim() === '' ? {} : JSON.parse(text);
	} catch {
		throw new HttpError('invalid_json', 'Request body is not valid JSON.', 400);
	}

	if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new HttpError(
			'invalid_json',
			'Request body must be a JSON object.',
			400,
		);
	}

	return parsed as JsonObject;
}

function strField(body: JsonObject, key: string, fallback?: string): string {
	const value = body[key];
	if (typeof value === 'string') return value;
	if (value === undefined && fallback !== undefined) return fallback;
	throw new HttpError('invalid_body', `Field "${key}" must be a string.`, 400);
}

function intField(body: JsonObject, key: string, fallback: number): number {
	const value = body[key];
	if (value === undefined) return fallback;
	if (typeof value === 'number' && Number.isInteger(value)) return value;
	if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value);
	throw new HttpError(
		'invalid_body',
		`Field "${key}" must be an integer.`,
		400,
	);
}

function providedToken(req: Request): string {
	const direct = req.headers.get('x-adb-token');
	if (direct) return direct;
	const auth = req.headers.get('authorization') ?? '';
	return auth.replace(/^Bearer\s+/i, '');
}

function decodeSegments(path: string): string[] {
	return path
		.split('/')
		.filter(Boolean)
		.map((segment) => {
			let decoded: string;
			try {
				decoded = decodeURIComponent(segment);
			} catch {
				throw new HttpError('invalid_path', 'Malformed URL encoding.', 400);
			}
			if (
				decoded === '.' ||
				decoded === '..' ||
				decoded.includes('/') ||
				decoded.includes('\\') ||
				decoded.includes('\0')
			) {
				throw new HttpError('invalid_path', 'Malformed URL path segment.', 400);
			}
			return decoded;
		});
}

function sameOrigin(req: Request): boolean {
	const origin = req.headers.get('origin');
	if (!origin) return true;
	try {
		return new URL(origin).host === new URL(req.url).host;
	} catch {
		return false;
	}
}

export type AdbHandler = (req: Request) => Promise<Response | null>;

export function createAdbHandler(
	service: AdbService,
	options: AdbHandlerOptions = {},
): AdbHandler {
	const token = options.token?.trim() ?? '';
	const protectReads = options.protectReads ?? false;
	const maxJsonBytes = options.maxJsonBytes ?? 64 * 1024;
	const maxApkBytes = options.maxApkBytes ?? 256 * 1024 * 1024;

	function authorized(req: Request): boolean {
		if (!token) return true;
		const provided = providedToken(req);
		return provided !== '' && safeEqual(provided, token);
	}

	function requireControl(req: Request): void {
		if (!authorized(req)) {
			throw new HttpError(
				'unauthorized',
				'Control endpoint requires a valid ADB access token.',
				403,
			);
		}
		// Cuando el token está vacío (modo local), un formulario o fetch
		// cross-origin con multipart podría intentar ejecutar control
		// (p. ej. instalar un APK) sin preflight. Sin Origin (curl, CLI)
		// se permite; con Origin distinto al del daemon se rechaza.
		if (!token && !sameOrigin(req)) {
			throw new HttpError(
				'cross_origin_forbidden',
				'Cross-origin control requests require a configured ADB access token.',
				403,
			);
		}
	}

	function requireWritable(): void {
		if (!service.readOnly) return;
		throw new HttpError(
			'read_only',
			'ADB_READ_ONLY is active: control operations are blocked.',
			403,
		);
	}

	function requireRead(req: Request): void {
		if (protectReads) requireControl(req);
	}

	return async function handleAdb(req: Request): Promise<Response | null> {
		const url = new URL(req.url);
		if (url.pathname !== '/api/adb' && !url.pathname.startsWith('/api/adb/')) {
			return null;
		}

		try {
			const segments = decodeSegments(url.pathname.slice('/api/adb'.length));
			const method = req.method.toUpperCase();

			if (segments.length === 0) {
				if (method !== 'GET') {
					throw new HttpError('method_not_allowed', 'Use GET.', 405);
				}
				return json({
					ok: true,
					service: 'adb',
					tokenRequired: token !== '',
					endpoints: [
						'GET /api/adb/health',
						'GET /api/adb/auth',
						'GET /api/adb/devices',
						'GET /api/adb/devices/:serial',
						'GET /api/adb/devices/:serial/screenshot',
						'GET /api/adb/devices/:serial/packages',
						'GET /api/adb/devices/:serial/processes',
						'GET /api/adb/devices/:serial/logcat',
						'POST /api/adb/devices/:serial/backup',
						'POST /api/adb/devices/:serial/shell',
						'POST /api/adb/devices/:serial/reboot',
						'POST /api/adb/devices/:serial/install',
						'POST /api/adb/devices/:serial/packages/action',
						'POST /api/adb/devices/:serial/tcpip',
						'POST /api/adb/connect',
						'POST /api/adb/pair',
						'POST /api/adb/disconnect',
					],
				});
			}

			if (segments.length === 1 && segments[0] === 'health') {
				if (method !== 'GET')
					throw new HttpError('method_not_allowed', 'Use GET.', 405);
				return json(await service.health());
			}

			if (segments.length === 1 && segments[0] === 'auth') {
				if (method !== 'GET')
					throw new HttpError('method_not_allowed', 'Use GET.', 405);
				return json({
					ok: true,
					tokenRequired: token !== '',
					authorized: authorized(req),
				});
			}

			if (segments[0] === 'devices') {
				if (segments.length === 1) {
					if (method !== 'GET')
						throw new HttpError('method_not_allowed', 'Use GET.', 405);
					requireRead(req);
					const devices = await service.listDevices();
					return json({
						ok: true,
						devices,
						groups: groupDevicesByTransport(devices),
						scannedAt: new Date().toISOString(),
					});
				}

				const serial = segments[1];

				if (segments.length === 2) {
					if (method !== 'GET')
						throw new HttpError('method_not_allowed', 'Use GET.', 405);
					requireRead(req);
					return json({
						ok: true,
						device: await service.getDeviceInfo(serial),
					});
				}

				const leaf = segments[2];

				if (segments.length === 3 && leaf === 'screenshot') {
					if (method !== 'GET')
						throw new HttpError('method_not_allowed', 'Use GET.', 405);
					requireRead(req);
					const bytes = await service.screenshot(serial);
					return new Response(bytes, {
						status: 200,
						headers: {
							'Content-Type': 'image/png',
							'Cache-Control': 'no-store',
							'X-Content-Type-Options': 'nosniff',
						},
					});
				}

				if (segments.length === 3 && leaf === 'packages') {
					if (method !== 'GET')
						throw new HttpError('method_not_allowed', 'Use GET.', 405);
					requireRead(req);
					const scope =
						url.searchParams.get('scope') === 'all' ? 'all' : 'user';
					const packages = await service.listPackages(serial, {
						includeSystem: scope === 'all',
					});
					return json({ ok: true, scope, packages, count: packages.length });
				}

				if (segments.length === 3 && leaf === 'processes') {
					if (method !== 'GET')
						throw new HttpError('method_not_allowed', 'Use GET.', 405);
					requireRead(req);
					const result = await service.listProcesses(serial);
					return json({ ok: true, ...result });
				}

				if (segments.length === 3 && leaf === 'logcat') {
					if (method !== 'GET')
						throw new HttpError('method_not_allowed', 'Use GET.', 405);
					requireRead(req);
					const level = (
						url.searchParams.get('level') ?? 'V'
					).toUpperCase() as LogcatLevel;
					const tag = url.searchParams.get('tag');
					const tailRaw = url.searchParams.get('tail');
					const stream = service.logcat(
						serial,
						{
							level,
							tag,
							tail: tailRaw ? Number(tailRaw) : undefined,
						},
						req.signal,
					);
					return new Response(stream, {
						status: 200,
						headers: {
							'Content-Type': 'text/plain; charset=utf-8',
							'Cache-Control': 'no-store',
							'X-Content-Type-Options': 'nosniff',
							// nginx no debe bufferizar un stream infinito.
							'X-Accel-Buffering': 'no',
						},
					});
				}

				if (segments.length === 3 && leaf === 'shell') {
					if (method !== 'POST')
						throw new HttpError('method_not_allowed', 'Use POST.', 405);
					requireControl(req);
					requireWritable();
					const body = await readJson(req, maxJsonBytes);
					const command = strField(body, 'command');
					const result = await service.shell(serial, command);
					return json({ ok: true, ...result });
				}

				if (segments.length === 3 && leaf === 'reboot') {
					if (method !== 'POST')
						throw new HttpError('method_not_allowed', 'Use POST.', 405);
					requireControl(req);
					requireWritable();
					const body = await readJson(req, maxJsonBytes);
					const mode = strField(body, 'mode', 'system') as RebootMode;
					const result = await service.reboot(serial, mode);
					return json({ ok: result.exitCode === 0, ...result });
				}

				if (segments.length === 3 && leaf === 'tcpip') {
					if (method !== 'POST')
						throw new HttpError('method_not_allowed', 'Use POST.', 405);
					requireControl(req);
					requireWritable();
					const body = await readJson(req, maxJsonBytes);
					const port = intField(body, 'port', 5555);
					const result = await service.tcpip(serial, port);
					return json({ ok: result.exitCode === 0, ...result });
				}

				if (segments.length === 3 && leaf === 'install') {
					if (method !== 'POST')
						throw new HttpError('method_not_allowed', 'Use POST.', 405);
					requireControl(req);
					requireWritable();
					const contentType = req.headers.get('content-type') ?? '';
					if (!contentType.toLowerCase().includes('multipart/form-data')) {
						throw new HttpError(
							'invalid_content_type',
							'Content-Type must be multipart/form-data.',
							415,
						);
					}
					// El APK se escribe directo a disco mientras llega: no se
					// junta en memoria aunque pese cientos de MB.
					const uploadPath = await service.createUploadPath('apk');
					try {
						const file = await streamMultipartFile(req, {
							fields: ['apk', 'file'],
							destPath: uploadPath,
							maxBytes: maxApkBytes,
						});
						const result = await service.installApkPath(
							serial,
							uploadPath,
							file.filename,
							file.size,
						);
						return json({ ...result, ok: result.success });
					} catch (err) {
						if (err instanceof BodyTooLargeError) {
							throw new HttpError(
								'file_too_large',
								`APK upload exceeds the ${Math.round(maxApkBytes / (1024 * 1024))} MB limit.`,
								413,
							);
						}
						if (err instanceof MultipartError) {
							throw new HttpError(
								err.code,
								err.message,
								err.code === 'invalid_content_type' ? 415 : 400,
							);
						}
						throw err;
					} finally {
						await rm(uploadPath, { force: true }).catch(() => undefined);
					}
				}

				if (segments.length === 3 && leaf === 'backup') {
					if (method !== 'POST')
						throw new HttpError('method_not_allowed', 'Use POST.', 405);
					requireControl(req);
					const body = await readJson(req, maxJsonBytes);
					const kind = strField(body, 'kind', 'config');
					const backup = await service.backup(serial, kind);
					return new Response(backup.stream, {
						status: 200,
						headers: {
							'Content-Type': backup.contentType,
							'Content-Length': String(backup.size),
							'Content-Disposition': `attachment; filename="${backup.filename}"`,
							'Cache-Control': 'no-store',
							'X-Content-Type-Options': 'nosniff',
							'X-Backup-Notes': encodeURIComponent(
								JSON.stringify(backup.notes),
							),
						},
					});
				}

				if (
					segments.length === 4 &&
					leaf === 'packages' &&
					segments[3] === 'action'
				) {
					if (method !== 'POST')
						throw new HttpError('method_not_allowed', 'Use POST.', 405);
					requireControl(req);
					requireWritable();
					const body = await readJson(req, maxJsonBytes);
					const pkg = strField(body, 'package');
					const action = strField(body, 'action') as PackageAction;
					const result = await service.packageAction(serial, pkg, action);
					return json({ ok: result.exitCode === 0, ...result });
				}
			}

			if (segments.length === 1 && segments[0] === 'connect') {
				if (method !== 'POST')
					throw new HttpError('method_not_allowed', 'Use POST.', 405);
				requireControl(req);
				requireWritable();
				const body = await readJson(req, maxJsonBytes);
				const host = strField(body, 'host');
				const port = intField(body, 'port', 5555);
				const result = await service.connect(host, port);
				return json({ ok: result.success, ...result });
			}

			if (segments.length === 1 && segments[0] === 'pair') {
				if (method !== 'POST')
					throw new HttpError('method_not_allowed', 'Use POST.', 405);
				requireControl(req);
				requireWritable();
				const body = await readJson(req, maxJsonBytes);
				const host = strField(body, 'host');
				const port = intField(body, 'port', 0);
				const code = strField(body, 'code');
				const result = await service.pair(host, port, code);
				return json({ ok: result.success, ...result });
			}

			if (segments.length === 1 && segments[0] === 'disconnect') {
				if (method !== 'POST')
					throw new HttpError('method_not_allowed', 'Use POST.', 405);
				requireControl(req);
				requireWritable();
				const body = await readJson(req, maxJsonBytes);
				const target =
					typeof body.target === 'string' && body.target.trim() !== ''
						? body.target
						: undefined;
				const result = await service.disconnect(target);
				return json({ ok: result.success, ...result });
			}

			return errorResponse('not_found', 'Unknown ADB endpoint.', 404);
		} catch (err) {
			if (err instanceof HttpError) {
				const headers: Record<string, string> =
					err.code === 'unauthorized' ? { 'X-Auth-Failed': '1' } : {};
				return errorResponse(err.code, err.message, err.status, headers);
			}
			if (err instanceof AdbError) {
				return errorResponse(err.code, err.message, err.status);
			}
			console.error('[adb] unhandled error', err);
			return errorResponse('internal', 'Internal error.', 500);
		}
	};
}
