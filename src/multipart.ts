/**
 * Parser multipart/form-data en streaming.
 *
 * `req.formData()` junta el APK completo en memoria antes de escribirlo.
 * Este parser escribe únicamente la parte del archivo directo a disco con
 * un tope duro de bytes, y descarta el resto de las partes sin alocarlas.
 */

import { BodyTooLargeError } from './security.ts';

export class MultipartError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = 'MultipartError';
		this.code = code;
	}
}

export type StreamMultipartOptions = {
	fields: string[];
	destPath: string;
	maxBytes: number;
};

export type StreamedFile = {
	filename: string;
	size: number;
	field: string;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function concat(
	a: Uint8Array<ArrayBufferLike>,
	b: Uint8Array<ArrayBufferLike>,
): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(a.byteLength + b.byteLength);
	out.set(a, 0);
	out.set(b, a.byteLength);
	return out;
}

function indexOf(haystack: Uint8Array, needle: Uint8Array): number {
	const first = needle[0];
	const limit = haystack.length - needle.length;
	for (let i = 0; i <= limit; i++) {
		if (haystack[i] !== first) continue;
		let match = true;
		for (let j = 1; j < needle.length; j++) {
			if (haystack[i + j] !== needle[j]) {
				match = false;
				break;
			}
		}
		if (match) return i;
	}
	return -1;
}

function parseBoundary(contentType: string): string {
	const lower = contentType.toLowerCase();
	if (!lower.includes('multipart/form-data')) {
		throw new MultipartError(
			'invalid_content_type',
			'Content-Type must be multipart/form-data.',
		);
	}
	const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
	const boundary = match?.[1] ?? match?.[2] ?? '';
	if (!boundary || boundary.length > 200) {
		throw new MultipartError(
			'invalid_boundary',
			'Multipart body has no valid boundary.',
		);
	}
	return boundary;
}

type PartHeaders = { name: string | null; filename: string | null };

function parsePartHeaders(raw: string): PartHeaders {
	const disposition = /content-disposition:\s*([^\r\n]+)/i.exec(raw)?.[1] ?? '';
	const name = /\bname="([^"]*)"/i.exec(disposition)?.[1] ?? null;
	let filename = /\bfilename="([^"]*)"/i.exec(disposition)?.[1] ?? null;
	if (filename === null) {
		const extended = /\bfilename\*=UTF-8''([^;\r\n]+)/i.exec(disposition)?.[1];
		if (extended) {
			try {
				filename = decodeURIComponent(extended.trim());
			} catch {
				filename = extended.trim();
			}
		}
	}
	return { name, filename };
}

export async function streamMultipartFile(
	req: Request,
	options: StreamMultipartOptions,
): Promise<StreamedFile> {
	const boundary = parseBoundary(req.headers.get('content-type') ?? '');
	if (!req.body) {
		throw new MultipartError('invalid_body', 'Missing multipart body.');
	}
	// Prepend CRLF para que el primer boundary también tenga el prefijo
	// `\r\n--boundary` y el parser de archivo use un único delimitador.
	const delimiter = encoder.encode(`\r\n--${boundary}`);
	const headerEnd = new Uint8Array([13, 10, 13, 10]);
	const fields = new Set(options.fields);
	const reader = req.body.getReader();

	let pending: Uint8Array<ArrayBuffer> = new Uint8Array([13, 10]);
	let writer: ReturnType<ReturnType<typeof Bun.file>['writer']> | null = null;
	let filename = '';
	let field = '';
	let size = 0;
	let sawClosingBoundary = false;

	const fill = async (): Promise<boolean> => {
		const { done, value } = await reader.read();
		if (done) return false;
		if (value && value.byteLength > 0) pending = concat(pending, value);
		return true;
	};

	try {
		// Estado 1: encontrar el primer boundary; luego leer headers.
		let state: 'preamble' | 'headers' | 'file' | 'skip' = 'preamble';
		while (true) {
			if (state === 'preamble' || state === 'skip') {
				let idx = indexOf(pending, delimiter);
				while (idx < 0) {
					const keep = delimiter.length - 1;
					if (pending.length > keep) {
						pending = pending.slice(pending.length - keep);
					}
					if (!(await fill())) {
						throw new MultipartError(
							'missing_file',
							'Multipart body ended without a file part.',
						);
					}
					idx = indexOf(pending, delimiter);
				}
				pending = pending.slice(idx + delimiter.length);
				while (pending.length < 2) {
					if (!(await fill())) {
						throw new MultipartError(
							'invalid_body',
							'Truncated multipart body.',
						);
					}
				}
				if (pending[0] === 45 && pending[1] === 45) {
					sawClosingBoundary = true;
					throw new MultipartError(
						'missing_file',
						`Missing multipart file field "${[...fields].join('" or "')}".`,
					);
				}
				if (pending[0] !== 13 || pending[1] !== 10) {
					throw new MultipartError(
						'invalid_body',
						'Malformed multipart boundary.',
					);
				}
				pending = pending.slice(2);
				state = 'headers';
				continue;
			}

			if (state === 'headers') {
				let idx = indexOf(pending, headerEnd);
				while (idx < 0) {
					if (pending.length > 64 * 1024) {
						throw new MultipartError('invalid_body', 'Part headers too large.');
					}
					if (!(await fill())) {
						throw new MultipartError('invalid_body', 'Truncated part headers.');
					}
					idx = indexOf(pending, headerEnd);
				}
				const rawHeaders = decoder.decode(pending.subarray(0, idx));
				pending = pending.slice(idx + headerEnd.length);
				const part = parsePartHeaders(rawHeaders);
				if (part.name && fields.has(part.name)) {
					field = part.name;
					filename = (part.filename ?? '').split(/[\\/]/).pop() ?? '';
					writer = Bun.file(options.destPath).writer();
					state = 'file';
				} else {
					state = 'skip';
				}
				continue;
			}

			// state === 'file'
			const currentWriter = writer;
			if (!currentWriter) {
				throw new MultipartError('invalid_body', 'File sink missing.');
			}
			const idx = indexOf(pending, delimiter);
			if (idx >= 0) {
				const data = pending.subarray(0, idx);
				if (size + data.byteLength > options.maxBytes) {
					throw new BodyTooLargeError(options.maxBytes);
				}
				if (data.byteLength > 0) {
					await currentWriter.write(data);
					size += data.byteLength;
				}
				await currentWriter.end();
				writer = null;
				sawClosingBoundary = true;
				pending = pending.slice(idx + delimiter.length);
				// Si hay una parte siguiente no nos interesa: el archivo ya
				// terminó en su boundary. El request puede seguir llegando,
				// pero el handler cerrará el body.
				break;
			}
			const keep = delimiter.length - 1;
			if (pending.length > keep) {
				const cut = pending.length - keep;
				const data = pending.subarray(0, cut);
				if (size + data.byteLength > options.maxBytes) {
					throw new BodyTooLargeError(options.maxBytes);
				}
				await currentWriter.write(data);
				size += data.byteLength;
				pending = pending.slice(cut);
			}
			if (!(await fill())) {
				throw new MultipartError('invalid_body', 'Truncated file part.');
			}
		}
	} finally {
		if (writer) {
			await Promise.resolve(writer.end()).catch(() => undefined);
		}
		await reader.cancel().catch(() => undefined);
		try {
			reader.releaseLock();
		} catch {
			// noop
		}
	}

	if (!sawClosingBoundary || !filename) {
		throw new MultipartError(
			'missing_file',
			`Missing multipart file field "${[...fields].join('" or "')}".`,
		);
	}
	return { filename, size, field };
}
