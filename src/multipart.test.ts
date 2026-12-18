import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type MultipartError, streamMultipartFile } from './multipart.ts';
import { BodyTooLargeError } from './security.ts';

const encoder = new TextEncoder();

function buildMultipart(
	boundary: string,
	parts: Array<{ headers: string; body: Uint8Array }>,
): Uint8Array {
	const chunks: Uint8Array[] = [];
	for (const part of parts) {
		chunks.push(encoder.encode(`--${boundary}\r\n${part.headers}\r\n\r\n`));
		chunks.push(part.body);
		chunks.push(encoder.encode('\r\n'));
	}
	chunks.push(encoder.encode(`--${boundary}--\r\n`));
	const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

function chunkedRequest(
	body: Uint8Array,
	boundary: string,
	step: number,
): Request {
	const headers = {
		'content-type': `multipart/form-data; boundary=${boundary}`,
	} as const;
	let offset = 0;
	const stream = new ReadableStream<Uint8Array>({
		pull(controller) {
			if (offset >= body.byteLength) {
				controller.close();
				return;
			}
			const end = Math.min(body.byteLength, offset + step);
			controller.enqueue(body.slice(offset, end));
			offset = end;
		},
	});
	return new Request('http://localhost/upload', {
		method: 'POST',
		headers,
		body: stream,
		// @ts-expect-error Bun/undici acepta duplex half para streams
		duplex: 'half',
	});
}

describe('streamMultipartFile', () => {
	test('extrae el archivo con chunks pequeños y binario que contiene CRLF', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'adb-multipart-'));
		try {
			const boundary = '----WebKitFormBoundaryPrueba123';
			const payload = new Uint8Array([
				0x50, 0x4b, 0x03, 0x04, 13, 10, 45, 45, 0x00, 0xff, 13, 10, 1, 2, 3,
			]);
			const body = buildMultipart(boundary, [
				{
					headers:
						'Content-Disposition: form-data; name="nota"\r\nContent-Type: text/plain',
					body: encoder.encode('hola'),
				},
				{
					headers:
						'Content-Disposition: form-data; name="apk"; filename="mi app.apk"\r\nContent-Type: application/vnd.android.package-archive',
					body: payload,
				},
				{
					headers:
						'Content-Disposition: form-data; name="extra"\r\nContent-Type: text/plain',
					body: encoder.encode('despues'),
				},
			]);
			const dest = join(dir, 'upload.apk');
			const file = await streamMultipartFile(
				chunkedRequest(body, boundary, 3),
				{ fields: ['apk', 'file'], destPath: dest, maxBytes: 1024 },
			);
			expect(file).toEqual({
				field: 'apk',
				filename: 'mi app.apk',
				size: payload.byteLength,
			});
			expect(new Uint8Array(readFileSync(dest))).toEqual(payload);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('rechaza archivo sobre el límite con BodyTooLargeError', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'adb-multipart-'));
		try {
			const boundary = 'limite';
			const body = buildMultipart(boundary, [
				{
					headers:
						'Content-Disposition: form-data; name="apk"; filename="big.apk"',
					body: new Uint8Array(2048),
				},
			]);
			await expect(
				streamMultipartFile(chunkedRequest(body, boundary, 64), {
					fields: ['apk'],
					destPath: join(dir, 'big.apk'),
					maxBytes: 100,
				}),
			).rejects.toBeInstanceOf(BodyTooLargeError);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('sin campo de archivo devuelve missing_file', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'adb-multipart-'));
		try {
			const boundary = 'sinarchivo';
			const body = buildMultipart(boundary, [
				{
					headers: 'Content-Disposition: form-data; name="nota"',
					body: encoder.encode('solo texto'),
				},
			]);
			await expect(
				streamMultipartFile(chunkedRequest(body, boundary, 16), {
					fields: ['apk', 'file'],
					destPath: join(dir, 'none.apk'),
					maxBytes: 1024,
				}),
			).rejects.toMatchObject({
				code: 'missing_file',
			} satisfies Partial<MultipartError>);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
