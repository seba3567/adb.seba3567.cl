import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib';
import { createStaticHandler } from './static.ts';

const dir = mkdtempSync(join(tmpdir(), 'adb-daemon-static-'));

function put(name: string, body: string): void {
	const path = join(dir, name);
	mkdirSync(join(path, '..'), { recursive: true });
	writeFileSync(path, body);
}

put('index.html', '<title>home</title>');
put('index.html.br', 'BR-VARIANT');
put('index.html.gz', 'GZIP-VARIANT');
put('devices.html', '<title>devices</title>');
put('404.html', '<title>404</title>');
writeFileSync(
	join(dir, '404.html.br'),
	brotliCompressSync(Buffer.from('<!doctype html><title>404</title>')),
);
put('sitemap.xml', '<urlset></urlset>');
mkdirSync(join(dir, '_app/immutable/assets'), { recursive: true });
put('_app/immutable/assets/app.abc123.js', 'console.log(1)');

const handler = createStaticHandler({
	root: dir,
	spaFallback: '404.html',
	fallbackStatus: 200,
	fallbackHeaders: { 'X-Robots-Tag': 'noindex' },
});

const strictHandler = createStaticHandler({
	root: dir,
	spaFallback: '404.html',
	fallbackStatus: 404,
});

const get = (path: string, headers: Record<string, string> = {}) =>
	handler(new Request(`http://x${path}`, { headers }));

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('createStaticHandler', () => {
	test('sirve la home', async () => {
		const res = await get('/');
		expect(res.status).toBe(200);
		expect(await res.text()).toContain('home');
	});

	test('mapea /devices a devices.html', async () => {
		const res = await get('/devices');
		expect(res.status).toBe(200);
		expect(await res.text()).toContain('devices');
	});

	test('una ruta con extension y sin archivo es 404 real, no el shell', async () => {
		const res = await get('/no-existe.js');
		expect(res.status).toBe(404);
	});

	test('ruta desconocida sirve el fallback SPA con el status configurado', async () => {
		const res = await get('/devices/R5CT123');
		expect(res.status).toBe(200);
		expect(res.headers.get('X-Robots-Tag')).toBe('noindex');
	});

	test('el fallback SPA precomprimido (br) se sirve completo', async () => {
		const res = await handler(
			new Request('http://x/devices/R5CT123', {
				headers: { 'accept-encoding': 'br' },
			}),
		);
		expect(res.status).toBe(200);
		expect(res.headers.get('Content-Encoding')).toBe('br');
		const raw = new Uint8Array(await res.arrayBuffer());
		expect(brotliDecompressSync(raw).toString()).toContain(
			'<title>404</title>',
		);
	});

	test('respeta q=0 en Accept-Encoding', async () => {
		const res = await get('/', { 'accept-encoding': 'br;q=0, gzip;q=0' });
		expect(res.headers.get('Content-Encoding')).toBeNull();
		expect(await res.text()).toBe('<title>home</title>');
	});

	test('los assets hasheados son inmutables', async () => {
		const res = await get('/_app/immutable/assets/app.abc123.js');
		expect(res.status).toBe(200);
		expect(res.headers.get('Cache-Control')).toContain('immutable');
	});

	test('el HTML no se cachea a futuro', async () => {
		const res = await get('/');
		expect(res.headers.get('Cache-Control')).toBe('no-cache');
	});

	test('toda respuesta lleva ETag, Vary y headers de seguridad', async () => {
		for (const p of ['/', '/_app/immutable/assets/app.abc123.js']) {
			const res = await get(p);
			expect(res.headers.get('ETag')).toBeTruthy();
			expect(res.headers.get('Vary')).toBe('Accept-Encoding');
			expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
			expect(res.headers.get('X-Frame-Options')).toBe('DENY');
		}
	});

	test('un If-None-Match que coincide devuelve 304 sin cuerpo', async () => {
		const first = await get('/');
		const etag = first.headers.get('ETag');
		expect(etag).toBeTruthy();
		const second = await get('/', { 'if-none-match': etag as string });
		expect(second.status).toBe(304);
		expect(await second.text()).toBe('');
	});

	test('un If-None-Match que NO coincide devuelve 200 con cuerpo', async () => {
		const res = await get('/', { 'if-none-match': '"viejo"' });
		expect(res.status).toBe(200);
		expect(await res.text()).toContain('home');
	});

	test('el ETag distingue la variante comprimida de la cruda', async () => {
		const br = await get('/', { 'accept-encoding': 'br' });
		const gz = await get('/', { 'accept-encoding': 'gzip' });
		expect(br.headers.get('Content-Encoding')).toBe('br');
		expect(gz.headers.get('Content-Encoding')).toBe('gzip');
		expect(br.headers.get('ETag')).not.toBe(gz.headers.get('ETag'));
	});

	test('los assets sin hash se cachean una semana con revalidacion', async () => {
		put('fonts/geist-mono-400.woff2', 'x');
		const res = await get('/fonts/geist-mono-400.woff2');
		expect(res.status).toBe(200);
		const cc = res.headers.get('Cache-Control') as string;
		expect(cc).toContain('max-age=604800');
		expect(cc).toContain('stale-while-revalidate');
		expect(cc).not.toContain('immutable');
	});

	test('traversal bloqueado', async () => {
		const res = await strictHandler(new Request('http://x/../../etc/passwd'));
		expect(res.status).toBe(404);
		expect(await res.text()).not.toContain('root:');
	});

	test('traversal codificado tambien', async () => {
		const res = await strictHandler(
			new Request('http://x/%2e%2e%2f%2e%2e%2fetc/passwd'),
		);
		expect(res.status).toBe(404);
		expect(await res.text()).not.toContain('root:');
	});
});
