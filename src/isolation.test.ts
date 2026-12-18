import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

/**
 * El daemon está pensado para publicarse como repositorio aparte.
 * Este test falla si algún archivo de `src/` importa algo fuera del
 * paquete o una dependencia que no esté declarada en package.json.
 */

const SRC = resolve(import.meta.dir);
const PKG_ROOT = resolve(SRC, '..');

function walk(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) walk(path, out);
		else if (name.endsWith('.ts')) out.push(path);
	}
	return out;
}

const ALLOWED_BARE = new Set([
	'bun',
	'bun:test',
	'js-yaml',
	'node:crypto',
	'node:fs',
	'node:fs/promises',
	'node:os',
	'node:path',
	'node:zlib',
]);

describe('aislamiento del daemon', () => {
	test('no importa archivos fuera de packages/adb-daemon', () => {
		const offenders: string[] = [];
		for (const file of walk(SRC)) {
			const text = readFileSync(file, 'utf8');
			for (const match of text.matchAll(
				/(?:from\s+|import\s*\(\s*)['"]([^'"]+)['"]/g,
			)) {
				const spec = match[1];
				if (spec.startsWith('.')) {
					const target = resolve(dirname(file), spec);
					const rel = relative(PKG_ROOT, target);
					if (rel.startsWith('..') || rel === '') {
						offenders.push(`${relative(PKG_ROOT, file)} -> ${spec}`);
					}
				} else if (!ALLOWED_BARE.has(spec) && !spec.startsWith('node:')) {
					offenders.push(`${relative(PKG_ROOT, file)} -> ${spec}`);
				}
			}
		}
		expect(offenders).toEqual([]);
	});

	test('package.json declara licencia y dependencias usadas', () => {
		const pkg = JSON.parse(
			readFileSync(join(PKG_ROOT, 'package.json'), 'utf8'),
		) as {
			license?: string;
			files?: string[];
			dependencies?: Record<string, string>;
		};
		expect(pkg.license).toBe('MIT');
		expect(pkg.files).toContain('src');
		expect(pkg.dependencies?.['js-yaml']).toBeTruthy();
	});
});
