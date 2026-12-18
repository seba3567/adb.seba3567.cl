/**
 * Primitivas de seguridad y límites del daemon.
 *
 * Todo lo que protege al proceso de un cliente hostil (o de un upstream
 * que devuelve algo enorme) vive acá: headers, lectura de bodies con
 * tope real, rate limit por IP y extracción de la IP del cliente.
 */

export class BodyTooLargeError extends Error {
	constructor(readonly maxBytes: number) {
		super(`Request body exceeds the ${maxBytes} byte limit.`);
		this.name = 'BodyTooLargeError';
	}
}

/**
 * Headers de seguridad para respuestas estáticas / HTML.
 *
 * La CSP no se manda acá: si el frontend es SvelteKit, la emite como
 * `<meta http-equiv>` dentro del HTML prerenderizado. Mandar además un
 * header `Content-Security-Policy` intersectaría ambas políticas y
 * rompería los scripts inline con hash.
 */
export function securityHeaders(isHtml: boolean): Record<string, string> {
	return {
		'X-Content-Type-Options': 'nosniff',
		'Referrer-Policy': 'strict-origin-when-cross-origin',
		'X-Frame-Options': 'DENY',
		'Permissions-Policy':
			'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
		'Strict-Transport-Security': 'max-age=31536000',
		'Cross-Origin-Opener-Policy': 'same-origin',
		'Cross-Origin-Resource-Policy': 'same-origin',
		Vary: 'Accept-Encoding',
		...(isHtml ? { 'Cache-Control': 'no-cache' } : {}),
	};
}

/** Headers para respuestas JSON de la API. */
export function apiSecurityHeaders(): Record<string, string> {
	return {
		'X-Content-Type-Options': 'nosniff',
		'Referrer-Policy': 'no-referrer',
		'X-Frame-Options': 'DENY',
		'Cross-Origin-Resource-Policy': 'same-origin',
		'Cache-Control': 'no-store',
	};
}

export function jsonResponse(
	data: unknown,
	status = 200,
	extra: Record<string, string> = {},
): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: {
			'Content-Type': 'application/json; charset=utf-8',
			...apiSecurityHeaders(),
			...extra,
		},
	});
}

export function errorResponse(
	code: string,
	message: string,
	status: number,
	extra: Record<string, string> = {},
): Response {
	return jsonResponse({ ok: false, code, message }, status, extra);
}

function contentLength(req: Request): number | null {
	const raw = req.headers.get('content-length');
	if (raw === null || raw === '') return null;
	const value = Number(raw);
	return Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Lee el body como texto con tope REAL mientras llega.
 *
 * Antes se hacía `await req.text()` y se comparaba el tamaño DESPUÉS:
 * un body de 1 GB se alocaba completo antes de responder 413. Acá se
 * corta el stream en cuanto se cruza el límite.
 */
export async function readTextLimited(
	req: Request,
	maxBytes: number,
): Promise<string> {
	const declared = contentLength(req);
	if (declared !== null && declared > maxBytes) {
		throw new BodyTooLargeError(maxBytes);
	}
	if (!req.body) return '';

	const reader = req.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => undefined);
				throw new BodyTooLargeError(maxBytes);
			}
			chunks.push(value);
		}
	} finally {
		try {
			reader.releaseLock();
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
	return new TextDecoder().decode(bytes);
}

/**
 * Envuelve un Request para que su body falle con `BodyTooLargeError`
 * si supera `maxBytes`. Sirve para multipart/APK: `formData()` lee el
 * stream y el wrapper corta antes de que el archivo entero se aloje
 * en memoria sin control.
 */
export function limitRequestBody(req: Request, maxBytes: number): Request {
	const declared = contentLength(req);
	if (declared !== null && declared > maxBytes) {
		throw new BodyTooLargeError(maxBytes);
	}
	if (!req.body) return req;

	const reader = req.body.getReader();
	let total = 0;
	const stream = new ReadableStream<Uint8Array>({
		async pull(controller) {
			const { done, value } = await reader.read();
			if (done) {
				controller.close();
				return;
			}
			total += value?.byteLength ?? 0;
			if (total > maxBytes) {
				await reader.cancel().catch(() => undefined);
				controller.error(new BodyTooLargeError(maxBytes));
				return;
			}
			if (value) controller.enqueue(value);
		},
		async cancel(reason) {
			await reader.cancel(reason).catch(() => undefined);
		},
	});

	const init = {
		method: req.method,
		headers: req.headers,
		body: stream,
		duplex: 'half',
	} as RequestInit & { duplex: 'half' };
	return new Request(req.url, init);
}

/** IP del cliente. `X-Forwarded-For` solo se cree si `trustProxy` está activo. */
export function clientIp(
	req: Request,
	socketAddress: string | null | undefined,
	trustProxy: boolean,
): string {
	if (trustProxy) {
		const forwarded = req.headers.get('x-forwarded-for');
		if (forwarded) {
			const first = forwarded.split(',')[0]?.trim();
			if (first) return first;
		}
		const real = req.headers.get('x-real-ip')?.trim();
		if (real) return real;
	}
	return socketAddress || 'unknown';
}

export type RateLimitDecision = {
	allowed: boolean;
	retryAfterSec: number;
	remaining: number;
};

/** Fixed-window rate limiter por clave (IP) con limpieza acotada. */
export class RateLimiter {
	private readonly buckets = new Map<
		string,
		{ count: number; resetAt: number }
	>();

	constructor(
		private readonly windowMs: number,
		private readonly max: number,
	) {}

	/** Consulta si la clave ya agotó su cupo, sin incrementar el contador. */
	blocked(key: string, now = Date.now()): RateLimitDecision {
		if (this.max <= 0) {
			return { allowed: true, retryAfterSec: 0, remaining: 0 };
		}
		const bucket = this.buckets.get(key);
		if (!bucket || bucket.resetAt <= now) {
			return { allowed: true, retryAfterSec: 0, remaining: this.max };
		}
		const allowed = bucket.count < this.max;
		return {
			allowed,
			retryAfterSec: allowed
				? 0
				: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
			remaining: Math.max(0, this.max - bucket.count),
		};
	}

	check(key: string, now = Date.now()): RateLimitDecision {
		if (this.max <= 0) {
			return { allowed: true, retryAfterSec: 0, remaining: 0 };
		}
		if (this.buckets.size > 4096) this.prune(now);
		let bucket = this.buckets.get(key);
		if (!bucket || bucket.resetAt <= now) {
			bucket = { count: 0, resetAt: now + this.windowMs };
			this.buckets.set(key, bucket);
		}
		bucket.count += 1;
		const allowed = bucket.count <= this.max;
		return {
			allowed,
			retryAfterSec: allowed
				? 0
				: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
			remaining: Math.max(0, this.max - bucket.count),
		};
	}

	private prune(now: number): void {
		for (const [key, bucket] of this.buckets) {
			if (bucket.resetAt <= now) this.buckets.delete(key);
		}
		// Si siguen entrando IPs nuevas (p. ej. X-Forwarded-For falsificado
		// con trustProxy), no dejamos crecer el Map sin límite.
		while (this.buckets.size > 8192) {
			const first = this.buckets.keys().next().value;
			if (first === undefined) break;
			this.buckets.delete(first);
		}
	}

	reset(): void {
		this.buckets.clear();
	}
}
