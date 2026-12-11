/**
 * Vault index storage: chunk metadata in vault_index.json, vectors in a
 * binary vault_index.vec, written together and at most every few seconds.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';

const embed = vi.hoisted(() => ({ model: 'embed-a', dim: 3, calls: 0 }));

vi.mock('../src/llm_core', async (orig) => {
	const real = await orig<typeof import('../src/llm_core')>();
	return {
		...real,
		getEmbedding: vi.fn(async (_c: unknown, t: string) => {
			embed.calls++;
			const v = Array.from({ length: embed.dim }, (_, i) => ((t.length * (i + 1)) % 97) / 97 - 0.25);
			return { vector: v, model: embed.model };
		}),
	};
});

import { VaultIndex } from '../src/memory/vault_index';
import type { App, TFile } from 'obsidian';
import { createFakeApp } from './mocks/fakeVault';
import { DEFAULT_SETTINGS } from '../src/settings';

const section = (i: number) => `## Section ${i}\n` + `word${i} `.repeat(30 + i);
const NOTE = [0, 1, 2].map(section).join('\n');
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vz-store-'));
type Fake = ReturnType<typeof createFakeApp>;
const index1 = (index: VaultIndex, app: Fake) =>
	index.indexFile(app.vault.getMarkdownFiles()[0] as unknown as TFile, app as unknown as App, DEFAULT_SETTINGS);

/** Vectors of every chunk, by id. */
async function vectorsOf(index: VaultIndex): Promise<Map<string, number[]>> {
	return new Map((await index.getChunks()).map(c => [c.chunk_id, [...c.vector]]));
}

beforeEach(() => { embed.model = 'embed-a'; embed.dim = 3; embed.calls = 0; });

describe('format', () => {
	it('keeps vectors out of the JSON file', async () => {
		const dir = tmpDir();
		const index = new VaultIndex(dir, { saveDelayMs: 0 });
		await index1(index, createFakeApp([{ path: 'a.md', content: NOTE }]));
		await index.flush();
		expect(fs.readdirSync(dir).sort()).toEqual(['vault_index.json', 'vault_index.vec']);
		const meta = JSON.parse(fs.readFileSync(path.join(dir, 'vault_index.json'), 'utf-8')) as { version: number; chunks: object[] };
		expect(meta.version).toBe(2);
		expect(meta.chunks).toHaveLength(3);
		for (const c of meta.chunks) expect(c).not.toHaveProperty('vector');
	});

	it('reloads every vector exactly enough for search, with no new embeddings', async () => {
		const dir = tmpDir();
		const app = createFakeApp([{ path: 'a.md', content: NOTE }]);
		const first = new VaultIndex(dir);
		await index1(first, app);
		await first.flush();
		const before = await vectorsOf(first);

		const again = new VaultIndex(dir);
		embed.calls = 0;
		expect((await index1(again, app)).added).toBe(0);
		expect(embed.calls).toBe(0);
		const after = await vectorsOf(again);
		expect([...after.keys()]).toEqual([...before.keys()]);
		for (const [id, v] of before) {
			const w = after.get(id) ?? [];
			expect(w).toHaveLength(v.length);
			v.forEach((x, i) => expect(Math.abs(x - (w[i] ?? NaN))).toBeLessThan(1e-6));
		}
	});

	it('keeps vectors of different sizes apart', async () => {
		const dir = tmpDir();
		const app = createFakeApp([{ path: 'a.md', content: NOTE }, { path: 'b.md', content: section(7) }]);
		const index = new VaultIndex(dir);
		await index.indexFile(app.vault.getMarkdownFiles()[0] as unknown as TFile, app as unknown as App, DEFAULT_SETTINGS);
		embed.dim = 5; embed.model = 'embed-b';
		await index.indexFile(app.vault.getMarkdownFiles()[1] as unknown as TFile, app as unknown as App, DEFAULT_SETTINGS);
		await index.flush();
		const dims = new VaultIndex(dir).getChunks();
		expect((await dims).map(c => c.vector.length).sort()).toEqual([3, 3, 3, 5]);
	});
});

describe('upgrade and damage', () => {
	it('reads an index saved by 0.7.7 and rewrites it in the new format', async () => {
		const dir = tmpDir();
		const legacy = [{ path: 'a.md', basename: 'a', chunk_id: 'a.md#0', text_hash: 'x', text: 'old text', vector: [0.5, 0.25, 0.125], indexed_at: 1 }];
		fs.writeFileSync(path.join(dir, 'vault_index.json'), JSON.stringify(legacy));
		const index = new VaultIndex(dir);
		expect((await index.getChunks()).map(c => [...c.vector])).toEqual([[0.5, 0.25, 0.125]]);
		await index.flush();
		expect(JSON.parse(fs.readFileSync(path.join(dir, 'vault_index.json'), 'utf-8'))).toMatchObject({ version: 2 });
		expect(fs.existsSync(path.join(dir, 'vault_index.vec'))).toBe(true);
	});

	it('starts empty when the vector file does not match the JSON', async () => {
		const dir = tmpDir();
		const index = new VaultIndex(dir);
		await index1(index, createFakeApp([{ path: 'a.md', content: NOTE }]));
		await index.flush();
		const vec = path.join(dir, 'vault_index.vec');
		fs.truncateSync(vec, fs.statSync(vec).size - 4);
		expect(await new VaultIndex(dir).getChunks()).toEqual([]);
	});

	it('starts empty when the vector file is missing', async () => {
		const dir = tmpDir();
		const index = new VaultIndex(dir);
		await index1(index, createFakeApp([{ path: 'a.md', content: NOTE }]));
		await index.flush();
		fs.unlinkSync(path.join(dir, 'vault_index.vec'));
		expect(await new VaultIndex(dir).getChunks()).toEqual([]);
	});
});

describe('save timing', () => {
	it('does not write after each edit, only once the save delay has passed', async () => {
		const dir = tmpDir();
		const index = new VaultIndex(dir, { saveDelayMs: 50 });
		await index1(index, createFakeApp([{ path: 'a.md', content: NOTE }]));
		expect(fs.existsSync(path.join(dir, 'vault_index.json'))).toBe(false);
		await new Promise(r => setTimeout(r, 120));
		await index.flush(); // waits for the save already running, writes nothing new
		expect(fs.existsSync(path.join(dir, 'vault_index.json'))).toBe(true);
	});

	it('flush writes pending changes at once', async () => {
		const dir = tmpDir();
		const index = new VaultIndex(dir, { saveDelayMs: 60_000 });
		await index1(index, createFakeApp([{ path: 'a.md', content: NOTE }]));
		await index.flush();
		expect(fs.existsSync(path.join(dir, 'vault_index.json'))).toBe(true);
	});

	it('a removed note is saved too', async () => {
		const dir = tmpDir();
		const index = new VaultIndex(dir, { saveDelayMs: 60_000 });
		await index1(index, createFakeApp([{ path: 'a.md', content: NOTE }]));
		await index.flush();
		await index.removeFile('a.md');
		await index.flush();
		expect(await new VaultIndex(dir).getChunks()).toEqual([]);
	});
});
