import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('../src/llm_core', async (orig) => ({
	...(await orig<typeof import('../src/llm_core')>()),
	getEmbedding: vi.fn(),
}));
vi.mock('../src/traces', () => ({ recordRun: vi.fn() }));

import { getEmbedding } from '../src/llm_core';
import { MemoryManager, pickKeeper, type StoredMemory } from '../src/memory/memory_manager';
import { readJsonFile, writeJsonFileAtomic } from '../src/utils/jsonFile';
import { DEFAULT_SETTINGS } from '../src/settings';

const mockEmbed = getEmbedding as unknown as ReturnType<typeof vi.fn>;
let dir: string;
beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vz-memory-'));
	mockEmbed.mockReset();
});

const mem = (over: Partial<StoredMemory>): StoredMemory => ({
	id: 'x', text: 't', category: 'interest', confidence: 0.8,
	created: 0, updated: 0, uses: 0, pinned: false, source: 'auto', ...over,
});

describe('AQ-2: merging duplicates keeps the higher confidence, then the more recent', () => {
	it('higher confidence wins', () => {
		expect(pickKeeper(mem({ id: 'a', confidence: 0.6, created: 9 }), mem({ id: 'b', confidence: 0.9, created: 1 })).id).toBe('b');
	});
	it('on a tie, the more recent wins, whichever side it is on', () => {
		expect(pickKeeper(mem({ id: 'a', created: 1 }), mem({ id: 'b', created: 5 })).id).toBe('b');
		expect(pickKeeper(mem({ id: 'a', created: 5 }), mem({ id: 'b', created: 1 })).id).toBe('a');
	});
});

describe('AQ-1: recall uses embeddings when available, word overlap otherwise', () => {
	const vec: Record<string, number[]> = {
		'I study Byzantine history': [1, 0, 0],
		'I like jazz piano': [0, 1, 0],
		'Tell me about Constantinople': [0.95, 0.05, 0],
	};

	it('finds a memory that shares no words with the question', async () => {
		mockEmbed.mockImplementation(async (_c: unknown, t: string) => ({ vector: vec[t] ?? [0, 0, 1], model: 'e' }));
		const m = new MemoryManager(dir);
		m.addDirect('I study Byzantine history');
		m.addDirect('I like jazz piano');
		const got = await m.recall('Tell me about Constantinople', 5, DEFAULT_SETTINGS);
		expect(got.map(x => x.text)).toEqual(['I study Byzantine history']);
	});

	it('falls back to word overlap when the embedding model fails', async () => {
		mockEmbed.mockRejectedValue(new Error('not installed'));
		const m = new MemoryManager(dir);
		m.addDirect('I study Byzantine history');
		m.addDirect('I like jazz piano');
		const got = await m.recall('jazz piano recordings', 5, DEFAULT_SETTINGS);
		expect(got.map(x => x.text)).toEqual(['I like jazz piano']);
	});

	it('embeds each memory once', async () => {
		mockEmbed.mockImplementation(async (_c: unknown, t: string) => ({ vector: vec[t] ?? [0, 0, 1], model: 'e' }));
		const m = new MemoryManager(dir);
		m.addDirect('I study Byzantine history');
		await m.recall('Tell me about Constantinople', 5, DEFAULT_SETTINGS);
		await m.recall('Tell me about Constantinople', 5, DEFAULT_SETTINGS);
		expect(mockEmbed).toHaveBeenCalledTimes(3); // memory once, query twice
	});
});

describe('AQ-8: memory and state files are saved safely', () => {
	it('keeps a corrupt file aside instead of overwriting it', () => {
		const file = path.join(dir, 'memories.json');
		fs.writeFileSync(file, '[{"id": broken');
		const m = new MemoryManager(dir);
		expect(m.getAll()).toEqual([]);
		m.addDirect('new fact');
		const aside = fs.readdirSync(dir).filter(f => f.startsWith('memories.json.corrupt-'));
		expect(aside).toHaveLength(1);
		expect(fs.readFileSync(path.join(dir, aside[0] as string), 'utf-8')).toBe('[{"id": broken');
	});

	it('writes through a temp file and leaves no temp behind', () => {
		const file = path.join(dir, 's.json');
		writeJsonFileAtomic(file, { a: 1 });
		expect(readJsonFile(file, {})).toEqual({ a: 1 });
		expect(fs.readdirSync(dir)).toEqual(['s.json']);
	});

	it('a missing file gives the fallback and sets nothing aside', () => {
		expect(readJsonFile(path.join(dir, 'none.json'), { seen: [] })).toEqual({ seen: [] });
		expect(fs.readdirSync(dir)).toEqual([]);
	});
});
