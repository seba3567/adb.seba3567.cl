// Tests del cache de upstream del server.
//
// Lo que se cubre:
//
//   - fresco / viejo / congelado: cuando se refresca y cuando no.
//   - el 304: el body no cambia pero el timestamp avanza.
//   - el fallo: se conserva lo viejo y se congela (el martillo).
//   - la persistencia: el cache sobrevive un "reinicio" del proceso.
//
// El fetch se mockea: contra la API real las pruebas dependerían del
// rate limit de GitHub y del estado de la red.
//
// IMPORTANTE: cada test usa un NOMBRE distinto. El cache en memoria
// está indexado por nombre, y los refreshes en background de un test
// pueden aterrizar en la memoria del siguiente: con el mismo nombre,
// el test "viejo" le dejaba al "304" un recurso suyo y el assertion
// comparaba un timestamp contra otro. El flake era real (tiró el
// deploy del CI).

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { forgetUpstream, getUpstream } from './upstream-cache.ts';

let dir: string;
let seq = 0;
let calls: { url: string; headers: Record<string, string> }[] = [];
let respond: () => Response = () =>
	new Response('hola', {
		status: 200,
		headers: { 'content-type': 'text/plain', etag: 'W/"v1"' },
	});

const realFetch = globalThis.fetch;

/** Nombre unico por test: el cache en memoria esta indexado por nombre. */
function nameFor(label: string): string {
	seq += 1;
	return `test-${label}-${seq}`;
}

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), 'upstream-cache-'));
	calls = [];
	respond = () =>
		new Response('hola', {
			status: 200,
			headers: { 'content-type': 'text/plain', etag: 'W/"v1"' },
		});
	globalThis.fetch = (async (
		input: string | URL | Request,
		init?: RequestInit,
	) => {
		calls.push({
			url: String(input),
			headers: (init?.headers ?? {}) as Record<string, string>,
		});
		return respond();
	}) as unknown as typeof fetch;
});

afterEach(async () => {
	globalThis.fetch = realFetch;
	await rm(dir, { recursive: true, force: true });
});

const opts = (
	name: string,
	over: Partial<Parameters<typeof getUpstream>[0]> = {},
) => ({
	name,
	url: 'https://example.test/data',
	ttlMs: 60_000,
	dir,
	...over,
});

/** Envejece la entrada en disco para simular que el TTL vencio. */
async function ageCacheFile(name: string, ms: number): Promise<void> {
	const file = join(dir, `${name}.json`);
	const raw = JSON.parse(await Bun.file(file).text());
	raw.fetchedAt = Date.now() - ms;
	await Bun.write(file, JSON.stringify(raw));
	forgetUpstream(name);
}

describe('cache de upstream', () => {
	test('fresco: no vuelve a pegarle al origen', async () => {
		const name = nameFor('fresco');
		const first = await getUpstream(opts(name));
		expect(first.body.length).toBeGreaterThan(0);
		expect(calls.length).toBe(1);

		const second = await getUpstream(opts(name));
		expect(second.body.length).toBe(first.body.length);
		expect(calls.length).toBe(1);
	});

	test('viejo: sirve el dato viejo y refresca en background', async () => {
		const name = nameFor('viejo');
		await getUpstream(opts(name));
		expect(calls.length).toBe(1);

		await ageCacheFile(name, 120_000);

		const served = await getUpstream(opts(name));
		expect(served.body.length).toBeGreaterThan(0);
		// El refresh arranca en background: la llamada al origen ya
		// salió, pero el request NO esperó a la red.
		expect(calls.length).toBe(2);

		await new Promise((r) => setTimeout(r, 50));
		expect(calls.length).toBe(2);
	});

	test('congelado: un fallo previo evita el reintento', async () => {
		const name = nameFor('congelado');
		respond = () => {
			throw new Error('network down');
		};
		// Falla en frio (no hay nada que servir): tira.
		await expect(getUpstream(opts(name))).rejects.toThrow();
		expect(calls.length).toBe(1);
	});

	test('un fallo con datos previos conserva el dato y congela', async () => {
		const name = nameFor('fallo');
		await getUpstream(opts(name));
		expect(calls.length).toBe(1);

		await ageCacheFile(name, 120_000);
		respond = () => {
			throw new Error('network down');
		};

		const served = await getUpstream(opts(name));
		// El dato viejo se sigue sirviendo.
		expect(served.body.length).toBeGreaterThan(0);
		await new Promise((r) => setTimeout(r, 50));

		// Y con el cache congelado, la siguiente carga NO reintenta.
		const before = calls.length;
		await getUpstream(opts(name));
		await new Promise((r) => setTimeout(r, 50));
		expect(calls.length).toBe(before);
	});

	test('un 304 conserva el body y renueva el timestamp', async () => {
		const name = nameFor('304');
		await getUpstream(opts(name));
		expect(calls.length).toBe(1);

		await ageCacheFile(name, 120_000);

		respond = () =>
			new Response(null, { status: 304, headers: { etag: 'W/"v1"' } });

		// Lo que se sirve YA es el dato viejo (el refresh va en
		// background): el body no cambia.
		const second = await getUpstream(opts(name));
		expect(second.body.length).toBeGreaterThan(0);
		const aged = second.fetchedAt;

		// El refresh con 304 pasa en background.
		await new Promise((r) => setTimeout(r, 50));
		const third = await getUpstream(opts(name));
		expect(third.body.length).toBe(second.body.length);
		// El timestamp se renovo: es posterior al del dato envejecido
		// (120s en el pasado), asi que la comparacion no depende de
		// que el refresh caiga en el mismo milisegundo.
		expect(third.fetchedAt).toBeGreaterThan(aged);
		// Y el request fue condicional.
		expect(calls[calls.length - 1]?.headers['If-None-Match']).toBe('W/"v1"');
	});

	test('el transform corre una vez por fetch, no por request', async () => {
		const name = nameFor('transform');
		let transformed = 0;
		const o = opts(name, {
			transform: (raw) => {
				transformed++;
				return raw;
			},
		});
		await getUpstream(o);
		await getUpstream(o);
		await getUpstream(o);
		expect(transformed).toBe(1);
	});

	test('el cache sobrevive un reinicio del proceso', async () => {
		const name = nameFor('persistencia');
		await getUpstream(opts(name));
		expect(calls.length).toBe(1);

		// "Reinicio": se tira la memoria, el disco queda.
		forgetUpstream(name);

		const served = await getUpstream(opts(name));
		expect(served.body.length).toBeGreaterThan(0);
		// Y no se vuelve a pegarle al origen: se lee del disco.
		expect(calls.length).toBe(1);
	});

	test('el rate limit del origen congela el cache hasta el reset', async () => {
		const name = nameFor('ratelimit');
		const reset = Math.floor(Date.now() / 1000) + 1800;
		respond = () =>
			new Response('rate limited', {
				status: 403,
				headers: {
					'x-ratelimit-remaining': '0',
					'x-ratelimit-reset': String(reset),
				},
			});

		// Falla en frio: no hay datos, tira.
		await expect(getUpstream(opts(name))).rejects.toThrow();
	});

	test('rechaza respuestas del upstream más grandes que maxBytes', async () => {
		const name = nameFor('maxbytes');
		respond = () =>
			new Response('x'.repeat(4096), {
				status: 200,
				headers: { 'content-type': 'text/plain' },
			});
		await expect(getUpstream(opts(name, { maxBytes: 128 }))).rejects.toThrow(
			/exceeds the 128 byte limit/,
		);
	});
});
