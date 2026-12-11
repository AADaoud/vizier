/**
 * Entity commands: when Wikipedia cannot be reached, say so — never report
 * "no results" for a lookup that did not happen.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { requestUrl } from 'obsidian';
import type { App } from 'obsidian';
import { executeCreatePerson } from '../src/commands/humanNetworkCommands';
import { DEFAULT_SETTINGS } from '../src/settings';
import { createFakeApp } from './mocks/fakeVault';

const mockRequest = requestUrl as unknown as ReturnType<typeof import('vitest').vi.fn>;
const resp = (status: number, json: unknown = {}) => ({ status, json, text: '', arrayBuffer: new ArrayBuffer(0), headers: {} });
const UNREACHABLE = 'Could not reach Wikipedia. Check the internet connection and try again.';

function route(search: ReturnType<typeof resp>) {
	mockRequest.mockImplementation(async (o?: { url?: string }) => {
		const url = o?.url ?? '';
		if (url.endsWith('/health')) return resp(200, { status: 'ok' });
		if (url.includes('/wiki/search?q=test')) return resp(200, { results: [] }); // readiness probe
		if (url.includes('/wiki/search')) return search;
		return resp(404);
	});
}

async function person(interactive: boolean) {
	const msgs: string[] = [];
	let error = '';
	const created: string[] = [];
	const app = createFakeApp([]) as unknown as { vault: Record<string, unknown> };
	app.vault.create = async (p: string) => { created.push(p); };
	try {
		await executeCreatePerson('Ada Lovelace', app as unknown as App, (_r, c) => msgs.push(c), (_r, c) => { msgs[msgs.length - 1] = c; },
			'm', { ollamaUrl: 'http://o', serverUrl: 'http://s' }, DEFAULT_SETTINGS, { interactive });
	} catch (e) { error = e instanceof Error ? e.message : String(e); }
	return { last: msgs[msgs.length - 1] ?? '', error, created };
}

beforeEach(() => mockRequest.mockReset());

describe('Wikipedia unreachable', () => {
	it('agent path: the error names the real cause', async () => {
		route(resp(502, { error: UNREACHABLE }));
		const r = await person(false);
		expect(r.error).toBe(UNREACHABLE);
		expect(r.created).toEqual([]);
	});

	it('command path: the chat shows the real cause and opens no picker', async () => {
		route(resp(502, { error: UNREACHABLE }));
		const r = await person(true);
		expect(r.error).toBe('');
		expect(r.last).toBe(UNREACHABLE);
		expect(r.created).toEqual([]);
	});

	it('a server error without a message still is not "no results"', async () => {
		route(resp(500, {}));
		const r = await person(false);
		expect(r.error).toMatch(/Wikipedia search failed \(HTTP 500\)/);
	});

	it('a real empty result is still "no results"', async () => {
		route(resp(200, { results: [] }));
		expect((await person(false)).error).toMatch(/No Wikipedia results/);
	});
});
