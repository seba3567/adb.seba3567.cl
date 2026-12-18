/**
 * Cache durable de recursos upstream (la API de GitHub, el YAML de
 * AOSP).
 *
 * POR QUE ESTA EN EL SERVIDOR Y NO EN EL BROWSER
 *
 * El cache del cliente (localStorage) tenía tres problemas que no se
 * veían en el código:
 *
 *   1. **Cada visitante tenía su propio cache.** El rate limit de
 *      api.github.com es de 60 requests/hora POR IP: con el cache en
 *      el browser, N visitantes=N presupuestos, y los que comparten
 *      IP (CGNAT de operador móvil, empresa con NAT) comparten el
 *      mismo. El limite lo pagaban los visitantes, no el sitio.
 *
 *   2. **No sobrevivía a nada.** Una limpieza de cache del browser, o
 *      un dispositivo nuevo, volvía a cero.
 *
 *   3. **Un fallo de red lo dejaba viejo para siempre** y cada carga
 *      de pagina reintentaba (el martillo). Con el cache aca, el
 *      backoff es de todo el sitio, no de un visitante.
 *
 * En el servidor el cache es UNO, compartido, y sobrevive reinicios
 * (esta en disco) y deploys (esta fuera de APP_DIR, que el deploy
 * reemplaza entero).
 *
 * MODELO
 *
 * stale-while-revalidate, igual que el que tenia el cliente:
 *
 *   - fresco (dentro del TTL)  → se sirve, no se toca la red
 *   - viejo                      → se sirve YA y se refresca en background
 *   - congelado (fallo previo)  → se sirve y NO se reintenta hasta
 *                                  que venza el backoff
 *   - frío (nunca seTrayó)       → va a la red y espera
 *
 * Y los requests al upstream son CONDICIONALES (If-None-Match): si el
 * origen responde 304, no se transfiere el body.
 *
 * No hay dependencias externas: el server corre en la VPS sin
 * node_modules (el deploy copia solo `build/` y `server/`).
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Backoff por defecto cuando un fetch falla: 5 minutos. */
const BACKOFF_MS = 5 * 60 * 1000;

/** Timeout por defecto del request al origen. */
const DEFAULT_TIMEOUT_MS = 8000;

export type CachedResource = {
	/**
	 * El body ya transformado, listo para servirse.
	 *
	 * `Uint8Array<ArrayBuffer>` y no `Uint8Array<ArrayBufferLike>`: el
	 * primero se puede pasar a `new Response()` (BodyInit), el segundo
	 * no, porque podria estar backed por un SharedArrayBuffer.
	 */
	body: Uint8Array<ArrayBuffer>;
	/** Content-Type del origen. */
	contentType: string;
	/** ETag de NUESTRA respuesta (sobre el body transformado). */
	etag: string;
	/** ETag del ORIGEN, para el próximo request condicional. */
	upstreamEtag?: string;
	/** Epoch ms del último fetch exitoso. */
	fetchedAt: number;
	/** Epoch ms hasta el que NO hay que reintentar. */
	retryAt?: number;
	/** Cuánto presupuesto queda en el origen, si lo dice. */
	rateLimitRemaining?: number;
	/** Epoch ms del reset del rate limit del origen. */
	rateLimitResetAt?: number;
};

export type UpstreamOptions = {
	/** Nombre de la entrada: clave en memoria y nombre del archivo. */
	name: string;
	/** URL del origen. */
	url: string;
	/** Headers del request (Accept, Authorization, ...). */
	headers?: Record<string, string>;
	/** Cuánto tiempo el dato se considera fresco. */
	ttlMs: number;
	/** Timeout del request al origen. */
	timeoutMs?: number;
	/**
	 * Directorio donde se persiste. Tiene que estar FUERA de APP_DIR:
	 * el deploy reemplaza APP_DIR entero.
	 */
	dir: string;
	/**
	 * Transforma el body crudo del origen en el body que se cachea y
	 * se sirve. Corre UNA vez por fetch, no por request.
	 */
	transform?: (raw: Uint8Array<ArrayBuffer>) => Uint8Array<ArrayBuffer>;
	/**
	 * Tope de bytes que se aceptan del origen. Default 2 MB. Evita que
	 * un upstream comprometido o un error de configuración llene disco
	 * y memoria con una respuesta gigante.
	 */
	maxBytes?: number;
};

const DEFAULT_MAX_UPSTREAM_BYTES = 2 * 1024 * 1024;

async function readResponseLimited(
	res: Response,
	maxBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
	const declared = Number(res.headers.get('content-length') ?? Number.NaN);
	if (Number.isFinite(declared) && declared > maxBytes) {
		throw new Error(`Upstream response exceeds the ${maxBytes} byte limit.`);
	}
	if (!res.body) return new Uint8Array();

	const reader = res.body.getReader();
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
				throw new Error(
					`Upstream response exceeds the ${maxBytes} byte limit.`,
				);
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
	return bytes;
}

/** Como se persiste en disco (el body en base64). */
type PersistedResource = {
	bodyB64: string;
	contentType: string;
	etag: string;
	upstreamEtag?: string;
	fetchedAt: number;
	retryAt?: number;
	rateLimitRemaining?: number;
	rateLimitResetAt?: number;
};

const memory = new Map<string, CachedResource>();
const inFlight = new Map<string, Promise<CachedResource>>();

/**
 * ETag fuerte sobre el contenido.
 *
 * `sha256` en base64url, truncado: suficiente para distinguir
 * versiones sin inflar el header.
 */
export function etagFor(body: Uint8Array): string {
	const digest = createHash('sha256').update(body).digest('base64url');
	return `"sha256-${digest.slice(0, 32)}"`;
}

/** El ETag de la respuesta, derivado del body. */
function numHeader(res: Response, name: string): number | undefined {
	const raw = res.headers.get(name);
	if (raw === null) return undefined;
	const n = Number(raw);
	return Number.isFinite(n) ? n : undefined;
}

/**
 * ¿El `If-None-Match` del cliente coincide con el ETag que tenemos?
 *
 * RFC 9110: el cliente puede mandar varios ETags, y `*` significa
 * "cualquiera". Los ETags débiles (`W/"..."`) no matchean con un ETag
 * fuerte en una comparación fuerte.
 */
export function etagMatches(header: string | null, etag: string): boolean {
	if (!header) return false;
	const candidates = header.split(',').map((s) => s.trim());
	if (candidates.includes('*')) return true;
	return candidates.some((c) => c === etag || c === `W/${etag}`);
}

async function load(opts: UpstreamOptions): Promise<CachedResource | null> {
	const inMem = memory.get(opts.name);
	if (inMem) return inMem;

	const file = join(opts.dir, `${opts.name}.json`);
	try {
		const raw = await readFile(file, 'utf8');
		const parsed = JSON.parse(raw) as PersistedResource;
		if (typeof parsed.fetchedAt !== 'number' || !parsed.bodyB64) return null;
		const resource: CachedResource = {
			body: new Uint8Array(Buffer.from(parsed.bodyB64, 'base64')),
			contentType: parsed.contentType,
			etag: parsed.etag,
			upstreamEtag: parsed.upstreamEtag,
			fetchedAt: parsed.fetchedAt,
			retryAt: parsed.retryAt,
			rateLimitRemaining: parsed.rateLimitRemaining,
			rateLimitResetAt: parsed.rateLimitResetAt,
		};
		memory.set(opts.name, resource);
		return resource;
	} catch {
		return null;
	}
}

async function persist(
	opts: UpstreamOptions,
	resource: CachedResource,
): Promise<void> {
	try {
		await mkdir(opts.dir, { recursive: true });
		const file = join(opts.dir, `${opts.name}.json`);
		const payload: PersistedResource = {
			bodyB64: Buffer.from(resource.body).toString('base64'),
			contentType: resource.contentType,
			etag: resource.etag,
			upstreamEtag: resource.upstreamEtag,
			fetchedAt: resource.fetchedAt,
			retryAt: resource.retryAt,
			rateLimitRemaining: resource.rateLimitRemaining,
			rateLimitResetAt: resource.rateLimitResetAt,
		};
		// Escritura atómica: se escribe a un tmp y se renombra. Si el
		// server se muere a mitad de escribir, el archivo viejo sigue
		// entero en vez de quedar truncado.
		const tmp = `${file}.tmp`;
		await writeFile(tmp, JSON.stringify(payload));
		await rename(tmp, file);
	} catch {
		/* Sin disco: el cache sigue funcionando en memoria. */
	}
}

async function refresh(opts: UpstreamOptions): Promise<CachedResource> {
	const existing = inFlight.get(opts.name);
	if (existing) return existing;

	const p = (async () => {
		const previous = await load(opts);
		try {
			const res = await fetch(opts.url, {
				headers: {
					...opts.headers,
					...(previous?.upstreamEtag
						? { 'If-None-Match': previous.upstreamEtag }
						: {}),
				},
				signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
			});

			const remaining = numHeader(res, 'x-ratelimit-remaining');
			const reset = numHeader(res, 'x-ratelimit-reset');
			const resetAt = reset ? reset * 1000 : undefined;

			if (res.status === 304) {
				// No cambió: el body sigue siendo el que ya teníamos.
				const resource: CachedResource = {
					...(previous as CachedResource),
					fetchedAt: Date.now(),
					rateLimitRemaining: remaining ?? previous?.rateLimitRemaining,
					rateLimitResetAt: resetAt ?? previous?.rateLimitResetAt,
				};
				memory.set(opts.name, resource);
				await persist(opts, resource);
				return resource;
			}

			if (!res.ok) {
				// El rate limit agotado es un 403: se propaga el reset
				// para congelar el cache hasta que se libere.
				throw Object.assign(
					new Error(`HTTP ${res.status} ${res.statusText} for ${opts.url}`),
					{ resetAt, remaining },
				);
			}

			const raw = await readResponseLimited(
				res,
				opts.maxBytes ?? DEFAULT_MAX_UPSTREAM_BYTES,
			);
			const body = opts.transform ? opts.transform(raw) : raw;
			const resource: CachedResource = {
				body,
				contentType:
					res.headers.get('content-type') ?? 'application/octet-stream',
				etag: etagFor(body),
				upstreamEtag: res.headers.get('etag') ?? undefined,
				fetchedAt: Date.now(),
				rateLimitRemaining: remaining,
				rateLimitResetAt: resetAt,
			};
			memory.set(opts.name, resource);
			await persist(opts, resource);
			return resource;
		} catch (err) {
			const resetAt = (err as { resetAt?: number }).resetAt;
			const remaining = (err as { remaining?: number }).remaining;
			if (!previous) throw err;
			// Falló el fetch: se conserva lo que hay y se CONGELA el
			// cache, para no reintentar en cada request.
			const frozen: CachedResource = {
				...previous,
				retryAt:
					resetAt && resetAt > Date.now() ? resetAt : Date.now() + BACKOFF_MS,
				rateLimitRemaining: remaining ?? previous.rateLimitRemaining,
				rateLimitResetAt: resetAt ?? previous.rateLimitResetAt,
			};
			memory.set(opts.name, frozen);
			await persist(opts, frozen);
			return frozen;
		}
	})().finally(() => {
		inFlight.delete(opts.name);
	});

	inFlight.set(opts.name, p);
	return p;
}

/**
 * El recurso, fresco si se puede.
 *
 * Nunca tira salvo que no haya NADA cacheado y el origen falle: si
 * hay algo viejo, se sirve viejo y el backoff evita el martillo.
 */
export async function getUpstream(
	opts: UpstreamOptions,
): Promise<CachedResource> {
	const cached = await load(opts);
	if (cached) {
		const now = Date.now();
		if (now - cached.fetchedAt < opts.ttlMs) return cached;
		if (cached.retryAt !== undefined && now < cached.retryAt) {
			// Congelado por un fallo previo: no se reintenta todavía.
			return cached;
		}
		// Viejo: se sirve YA y se refresca en background. El request no
		// espera a la red.
		void refresh(opts).catch(() => {});
		return cached;
	}
	// Frío: no hay nada que servir, hay que ir a la red.
	return refresh(opts);
}

/** Solo para tests: forgets the in-memory copy. */
export function forgetUpstream(name: string): void {
	memory.delete(name);
	inFlight.delete(name);
}
