import { describe, it, expect, beforeEach, vi } from 'vitest';
import { requestUrl } from 'obsidian';
import type { App } from 'obsidian';
import { executeFind } from '../src/commands/slashCommands';
import { createFakeApp } from './mocks/fakeVault';

const mockRequest = requestUrl as unknown as ReturnType<typeof vi.fn>;
const cfg = { ollamaUrl: 'http://o', serverUrl: '' };

// 400 notes; the one about the topic is past the 300-file text cap.
const notes = Array.from({ length: 400 }, (_, i) => ({ path: `N/n${i}.md`, content: i === 350 ? 'all about quasars' : 'nothing' }));

describe('OQ-21: /find searches content through the index when it is on', () => {
	beforeEach(() => mockRequest.mockReset().mockResolvedValue({ status: 500, json: {}, text: '', headers: {}, arrayBuffer: new ArrayBuffer(0) }));

	it('finds a note beyond the 300-file cap, without reading files', async () => {
		const app = createFakeApp(notes);
		const read = vi.spyOn(app.vault, 'cachedRead');
		const results = vi.fn();
		await executeFind('quasars', app as unknown as App, vi.fn(), vi.fn(), results, 'm', cfg, async () => ['N/n350.md']);
		expect(results.mock.calls[0]?.[1]).toEqual([{ title: 'n350', relevance: '', terms: ['by meaning'] }]);
		expect(read).not.toHaveBeenCalled();
	});

	it('without the index, still reads at most 300 files (unchanged)', async () => {
		const app = createFakeApp(notes);
		const read = vi.spyOn(app.vault, 'cachedRead');
		const say = vi.fn();
		await executeFind('quasars', app as unknown as App, say, say, vi.fn(), 'm', cfg);
		expect(read).toHaveBeenCalledTimes(300);
		expect(say.mock.calls.at(-1)?.[1]).toContain('No notes found');
	});

	it('falls back to reading files when the index is not built', async () => {
		const app = createFakeApp(notes);
		const read = vi.spyOn(app.vault, 'cachedRead');
		await executeFind('quasars', app as unknown as App, vi.fn(), vi.fn(), vi.fn(), 'm', cfg, async () => null);
		expect(read).toHaveBeenCalledTimes(300);
	});
});
