import { describe, expect, test } from 'bun:test';
import { parseAospCatalogYaml } from './aosp-catalog.ts';

const SAMPLE = `devices:
  "Motorola Moto G100":
    status: "Abandonado"
    pantalla: "6.7 pulgadas, 1080 x 2520"
    procesador: "Snapdragon 870 5G"
    memoria_ram: "8GB"
    sistema_operativo: "Android 11"
    imagen: "https://example.test/moto.png"
  "Xiaomi Redmi Note 13 Pro+ 5G":
    codename: "ruby"
    status: "Pausado"
    memoria_ram: "12GB"
    romRepo: "aosp-ruby"
`;

describe('parseAospCatalogYaml', () => {
	test('normaliza devices, specs y status en español', () => {
		const bundle = parseAospCatalogYaml(
			SAMPLE,
			'https://example.test/devices.yaml',
		);
		expect(bundle.devices).toHaveLength(2);
		const moto = bundle.devices.find((d) => d.slug === 'motorola-moto-g100');
		expect(moto).toBeDefined();
		expect(moto?.status).toBe('abandoned');
		expect(moto?.specs.processor).toBe('Snapdragon 870 5G');
		expect(moto?.specs.display).toBe('6.7 pulgadas, 1080 x 2520');
		expect(moto?.specs.battery).toBeNull();

		const xiaomi = bundle.devices.find((d) => d.slug === 'ruby');
		expect(xiaomi?.codename).toBe('ruby');
		expect(xiaomi?.status).toBe('paused');
		expect(xiaomi?.romRepo).toBe('aosp-ruby');
		expect(xiaomi?.kernelRepo).toBeNull();
		expect(bundle._about.source).toBe('https://example.test/devices.yaml');
		expect(bundle._about.includeStatuses).toEqual([
			'active',
			'beta',
			'paused',
			'abandoned',
			'eol',
		]);
	});

	test('un YAML vacío o sin devices devuelve catálogo vacío sin tirar', () => {
		const empty = parseAospCatalogYaml('', 'x');
		expect(empty.devices).toEqual([]);
		const noDevices = parseAospCatalogYaml('meta:\n  version: 1\n', 'x');
		expect(noDevices.devices).toEqual([]);
	});
});
