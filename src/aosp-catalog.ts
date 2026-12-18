/**
 * Catálogo AOSP del daemon.
 *
 * Un YAML opcional (configurado con `ADB_AOSP_URL`) se baja una vez cada
 * TTL, se normaliza a JSON y se cachea en memoria/disco. Si no hay URL
 * configurada o el upstream falla, se sirve el snapshot local
 * `data/aosp-fallback.json` sin que el frontend tenga que hablar con el
 * origen.
 */

import { load } from 'js-yaml';

export type AospStatus = 'active' | 'beta' | 'paused' | 'abandoned' | 'eol';

export type AospSpecs = {
	display: string | null;
	processor: string | null;
	ram: string | null;
	storage: string | null;
	rearCamera: string | null;
	frontCamera: string | null;
	battery: string | null;
	os: string | null;
	dimensions: string | null;
	weight: string | null;
	connectivity: string | null;
	waterResistance: string | null;
	screenProtection: string | null;
	extras: string | null;
};

export type AospCatalogDevice = {
	slug: string;
	name: string;
	codename: string | null;
	status: AospStatus;
	image: string | null;
	romRepo: string | null;
	kernelRepo: string | null;
	specs: AospSpecs;
	builds: unknown[];
	kernels: unknown[];
};

export type AospCatalogBundle = {
	_about: {
		source: string;
		override: string | null;
		includeStatuses: AospStatus[];
		reposUnavailable: string[];
		generatedAt: string;
		note: string;
	};
	devices: AospCatalogDevice[];
	discontinued: AospCatalogDevice[];
};

const STATUS_MAP: Record<string, AospStatus> = {
	Activo: 'active',
	Activa: 'active',
	Beta: 'beta',
	Pausado: 'paused',
	Pausada: 'paused',
	Abandonado: 'abandoned',
	Abandonada: 'abandoned',
	EOL: 'eol',
	'Fin de soporte': 'eol',
};

const ALL_STATUSES: AospStatus[] = [
	'active',
	'beta',
	'paused',
	'abandoned',
	'eol',
];

function asRecord(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function str(value: unknown): string | null {
	return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function slugify(name: string): string {
	return name
		.toLowerCase()
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '');
}

function normalizeStatus(raw: unknown): AospStatus {
	if (typeof raw !== 'string') return 'abandoned';
	return STATUS_MAP[raw] ?? 'abandoned';
}

/**
 * Parsea el YAML de devices y devuelve el mismo shape que el snapshot
 * bundled del sitio principal (`devices.json`), para que el front del
 * ADB pueda usar el JSON local como fallback sin adaptadores.
 */
export function parseAospCatalogYaml(
	text: string,
	source: string,
): AospCatalogBundle {
	let parsed: Record<string, unknown> | null = null;
	if (text.trim() !== '') {
		parsed = asRecord(load(text) as unknown);
	}
	const rawDevices = asRecord(parsed?.devices);
	const all: AospCatalogDevice[] = [];

	if (rawDevices) {
		for (const [name, raw] of Object.entries(rawDevices)) {
			const d = asRecord(raw) ?? {};
			const codename = str(d.codename);
			all.push({
				slug: codename ? slugify(codename) : slugify(name),
				name,
				codename,
				status: normalizeStatus(d.status),
				image: str(d.imagen),
				romRepo: str(d.romRepo),
				kernelRepo: str(d.kernelRepo),
				specs: {
					display: str(d.pantalla),
					processor: str(d.procesador),
					ram: str(d.memoria_ram),
					storage: str(d.almacenamiento),
					rearCamera: str(d.camara_trasera),
					frontCamera: str(d.camara_frontal),
					battery: str(d.bateria),
					os: str(d.sistema_operativo),
					dimensions: str(d.dimensiones),
					weight: str(d.peso),
					connectivity: str(d.conectividad),
					waterResistance: str(d.resistencia_agua),
					screenProtection: str(d.proteccion_pantalla),
					extras: str(d.otros),
				},
				builds: [],
				kernels: [],
			});
		}
	}

	all.sort((a, b) => a.name.localeCompare(b.name));

	return {
		_about: {
			source,
			override: null,
			includeStatuses: [...ALL_STATUSES],
			reposUnavailable: all
				.filter((d) => d.builds.length === 0 && d.kernels.length === 0)
				.map((d) => d.slug),
			generatedAt: new Date().toISOString(),
			note: 'Server-side AOSP catalog; refreshed via the upstream cache.',
		},
		devices: all,
		discontinued: [],
	};
}
