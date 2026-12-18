/**
 * Static file serving opcional para el frontend del daemon.
 *
 * Entiende el output de SvelteKit `adapter-static` (o cualquier SPA):
 *
 *   - páginas prerenderizadas planas `<route>.html`
 *   - fallback SPA (`404.html` o `index.html`) para rutas sin extensión
 *   - variantes `.br`/`.gz` precomprimidas
 *
 * También aplica la política de cache y headers de seguridad. El daemon
 * puede correr en modo `--api-only` (static handler deshabilitado).
 */

import { extname, join, normalize, resolve, sep } from 'node:path';
import type { BunFile } from 'bun';
import { securityHeaders } from './security.ts';

const MIME: Record<string, string> = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.mjs': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.gif': 'image/gif',
	'.webp': 'image/webp',
	'.avif': 'image/avif',
	'.ico': 'image/x-icon',
	'.woff': 'font/woff',
	'.woff2': 'font/woff2',
	'.wasm': 'application/wasm',
	'.ttf': 'font/ttf',
	'.txt': 'text/plain; charset=utf-8',
	'.xml': 'application/xml; charset=utf-8',
	'.webmanifest': 'application/manifest+json',
	'.map': 'application/json; charset=utf-8',
};

function mimeFor(path: string): string {
	return MIME[extname(path).toLowerCase()] ?? 'application/octet-stream';
}

/**
 * Resolves a URL pathname to a file inside `root`, or null.
 *
 * Traversal guard: the resolved path must stay under the root, checked
 * with a separator boundary so `/static-evil` can't pass as `/static`.
 */
function safeResolve(rootDir: string, pathname: string): string | null {
	let decoded: string;
	try {
		decoded = decodeURIComponent(pathname);
	} catch {
		return null;
	}
	if (decoded.includes('\0')) return null;

	const root = resolve(rootDir);
	// `normalize` collapses `..` before the prefix test.
	const candidate = resolve(join(root, normalize(decoded)));
	if (candidate !== root && !candidate.startsWith(root + sep)) return null;
	return candidate;
}

/** Reads a file if it exists, else null. */
async function read(path: string): Promise<BunFile | null> {
	const file = Bun.file(path);
	return (await file.exists()) && file.type !== 'directory' ? file : null;
}

/** true si el cliente acepta la codificación con q > 0. */
function acceptsEncoding(header: string, encoding: string): boolean {
	if (!header) return false;
	for (const part of header.toLowerCase().split(',')) {
		const [rawName, ...params] = part.trim().split(';');
		if (rawName?.trim() !== encoding) continue;
		const q = params
			.map((p) => p.trim())
			.find((p) => p.startsWith('q='))
			?.slice(2);
		return q === undefined || Number(q) > 0;
	}
	return false;
}

/** Picks the best encoding the client accepts, if a variant exists. */
async function readPrecompressed(
	path: string,
	req: Request,
): Promise<{ file: BunFile; encoding: string } | null> {
	const accept = (req.headers.get('accept-encoding') ?? '').toLowerCase();
	// [token que busca el cliente, extension del archivo, header que se manda]
	const order: Array<[string, string, string]> = [
		['br', 'br', 'br'],
		['gzip', 'gz', 'gzip'],
		['deflate', 'deflate', 'deflate'],
	];
	for (const [token, ext, encoding] of order) {
		if (!acceptsEncoding(accept, token)) continue;
		const variant = await read(`${path}.${ext}`);
		if (variant) return { file: variant, encoding };
	}
	return null;
}

/**
 * ETag fuerte derivado de tamaño + mtime, con la codificación dentro.
 *
 * La codificación va en el ETag a propósito: el mismo archivo se sirve
 * como `.br` o como `.gz` según el `Accept-Encoding`, así que sin esto
 * un cliente que acepta solo brotli podría recibir el cuerpo gzip con
 * el ETag de la variante brotli y cachear bytes que no puede leer.
 */
function etagFor(file: BunFile, encoding: string | null): string {
	const s = file.size.toString(16);
	const m = file.lastModified.toString(16);
	return `"${s}-${m}-${encoding ?? 'id'}"`;
}

/** `If-None-Match` es una lista separada por comas; `*` matchea todo. */
function etagMatches(header: string | null, etag: string): boolean {
	if (!header) return false;
	if (header.trim() === '*') return true;
	return header
		.split(',')
		.map((s) => s.trim())
		.some((candidate) => candidate === etag || candidate === `W/${etag}`);
}

function sendFile(
	file: BunFile,
	path: string,
	encoding: string | null,
	req: Request,
	extra: Record<string, string> = {},
	status = 200,
): Response {
	const isHtml = path.endsWith('.html');
	const etag = etagFor(file, encoding);
	const headers: Record<string, string> = {
		'Content-Type': mimeFor(path),
		...securityHeaders(isHtml),
		...extra,
		ETag: etag,
	};
	if (encoding) headers['Content-Encoding'] = encoding;

	// 304: el cliente ya tiene esta version. Cuesta 0 bytes de cuerpo.
	if (etagMatches(req.headers.get('if-none-match'), etag)) {
		return new Response(null, { status: 304, headers });
	}

	return new Response(file, { status, headers });
}

/** Sirve a file, preferiendo una variante precomprimida si existe. */
async function sendBest(
	path: string,
	req: Request,
	extra: Record<string, string> = {},
	status = 200,
): Promise<Response | null> {
	const pre = await readPrecompressed(path, req);
	if (pre) return sendFile(pre.file, path, pre.encoding, req, extra, status);
	const plain = await read(path);
	if (plain) return sendFile(plain, path, null, req, extra, status);
	return null;
}

export type StaticHandlerOptions = {
	/** Directory with the adapter-static output. */
	root: string;
	/** SPA fallback filename inside root (`404.html`). */
	spaFallback: string;
	/**
	 * Status used when serving the SPA fallback. The main site returns
	 * 404 (a soft-404 with 200 gets indexed as a valid page); the ADB
	 * app returns 200 for client-side device routes.
	 */
	fallbackStatus?: number;
	/** Extra headers on the SPA fallback response. */
	fallbackHeaders?: Record<string, string>;
};

export type StaticHandler = (req: Request) => Promise<Response>;

export function createStaticHandler(
	options: StaticHandlerOptions,
): StaticHandler {
	const root = resolve(options.root);
	const spaFallback = options.spaFallback;
	const fallbackStatus = options.fallbackStatus ?? 404;
	const fallbackHeaders = options.fallbackHeaders ?? {
		'X-Robots-Tag': 'noindex',
	};

	return async function handleStatic(req: Request): Promise<Response> {
		const url = new URL(req.url);
		const pathname = url.pathname;

		// Politica de cache.
		//
		// `/_app/**` lleva hash de contenido en el nombre: si cambia el
		// contenido, cambia la URL. Se puede cachear para siempre.
		//
		// El resto (fuentes, favicons, imagenes) no lleva hash, asi que
		// `immutable` serviria una version vieja del ano si el dueno
		// cambia una fuente. Una semana + revalidacion con ETag.
		const cacheControl = pathname.startsWith('/_app/')
			? 'public, max-age=31536000, immutable'
			: extname(pathname)
				? 'public, max-age=604800, stale-while-revalidate=86400'
				: 'no-cache';

		// 1. Exact file, e.g. /favicon.svg, /_app/immutable/entry/x.js
		const direct = safeResolve(root, pathname);
		if (direct) {
			const hit = await sendBest(direct, req, {
				'Cache-Control': cacheControl,
			});
			if (hit) return hit;
		}

		// 2. Prerendered page for a route. `/proyectos` and `/proyectos/`
		//    both map to `proyectos.html`.
		if (!extname(pathname)) {
			const route = pathname.replace(/^\/+|\/+$/g, '');
			const pagePath = safeResolve(
				root,
				route ? `/${route}.html` : '/index.html',
			);
			if (pagePath) {
				const hit = await sendBest(pagePath, req);
				if (hit) return hit;
			}
		}

		// 3. Unknown route with a file extension -> a real 404, not the
		//    SPA shell.
		if (extname(pathname)) {
			return new Response('Not found', {
				status: 404,
				headers: securityHeaders(false),
			});
		}

		// 4. Extensionless unknown route -> SPA fallback.
		const fallback = safeResolve(root, `/${spaFallback}`);
		if (fallback) {
			const hit = await sendBest(
				fallback,
				req,
				fallbackHeaders,
				fallbackStatus,
			);
			if (hit) return hit;
		}

		return new Response('Not found', {
			status: 404,
			headers: securityHeaders(false),
		});
	};
}
