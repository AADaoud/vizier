import { describe, it, expect, beforeEach } from 'vitest';
import { callOllama, callOllamaStructured } from '../src/utils/ollama';
import { requestUrl } from 'obsidian';

const mockRequest = requestUrl as unknown as ReturnType<typeof import('vitest').vi.fn>;

function resp(status: number, json: unknown) {
	return { status, json, text: JSON.stringify(json), arrayBuffer: new ArrayBuffer(0), headers: {} };
}

beforeEach(() => mockRequest.mockReset());

// Commands look up the installed tag (/api/tags) and context size (/api/show)
// before chatting (AQ-3). Those lookups fail here, so the model is used as-is.
function chatReturns(r: ReturnType<typeof resp>) {
	mockRequest.mockImplementation(async (o?: { url: string }) => o?.url?.endsWith('/api/chat') ? r : resp(0, {}));
}
const chatCall = () => mockRequest.mock.calls.map(c => c[0] as { url: string; method: string; body: string }).find(c => c?.url?.endsWith('/api/chat'));

describe('callOllama()', () => {
	it('posts to /api/chat with stream disabled and returns message content', async () => {
		chatReturns(resp(200, { message: { content: 'hello world' } }));

		const out = await callOllama({
			ollamaUrl: 'http://localhost:11434',
			model: 'gemma3:4b',
			messages: [{ role: 'user', content: 'hi' }],
		});

		expect(out).toBe('hello world');
		const arg = chatCall()!;
		expect(arg.url).toBe('http://localhost:11434/api/chat');
		expect(arg.method).toBe('POST');
		const body = JSON.parse(arg.body) as { stream: boolean; model: string; ollamaUrl?: string };
		expect(body.stream).toBe(false);
		expect(body.model).toBe('gemma3:4b');
		// ollamaUrl must NOT leak into the request body
		expect(body.ollamaUrl).toBeUndefined();
	});

	it('returns empty string when the response has no content', async () => {
		chatReturns(resp(200, {}));
		expect(await callOllama({ ollamaUrl: 'u', model: 'm', messages: [] })).toBe('');
	});

	it('throws a "cannot reach Ollama" error on status 0', async () => {
		chatReturns(resp(0, {}));
		await expect(callOllama({ ollamaUrl: 'u', model: 'm', messages: [] }))
			.rejects.toThrow(/Cannot reach Ollama/);
	});

	it('throws on HTTP >= 400', async () => {
		chatReturns(resp(500, {}));
		await expect(callOllama({ ollamaUrl: 'u', model: 'm', messages: [] }))
			.rejects.toThrow(/HTTP 500/);
	});
});

describe('callOllamaStructured()', () => {
	it('parses JSON content into a typed object', async () => {
		chatReturns(resp(200, { message: { content: '{"title":"T","score":3}' } }));
		const out = await callOllamaStructured<{ title: string; score: number }>({
			ollamaUrl: 'u', model: 'm', messages: [],
		});
		expect(out).toEqual({ title: 'T', score: 3 });
	});

	it('throws a descriptive error on invalid JSON', async () => {
		chatReturns(resp(200, { message: { content: 'not json' } }));
		await expect(callOllamaStructured({ ollamaUrl: 'u', model: 'm', messages: [] }))
			.rejects.toThrow(/invalid JSON/);
	});

	// v0.7 hardening: cloud/thinking models wrap structured output in ```json
	// fences or <think> blocks — a bare JSON.parse used to fail here and made
	// entity creation error out after the user had already answered the modal.
	it('parses JSON wrapped in a ```json fence (cloud model behavior)', async () => {
		chatReturns(resp(200, { message: { content: '```json\n{"title":"T"}\n```' } }));
		const out = await callOllamaStructured<{ title: string }>({ ollamaUrl: 'u', model: 'm', messages: [] });
		expect(out).toEqual({ title: 'T' });
	});

	it('parses JSON preceded by a <think> block (thinking model behavior)', async () => {
		chatReturns(resp(200, { message: { content: '<think>hmm</think>{"score":2}' } }));
		const out = await callOllamaStructured<{ score: number }>({ ollamaUrl: 'u', model: 'm', messages: [] });
		expect(out).toEqual({ score: 2 });
	});

	it('disables the thinking phase (think:false) on structured calls', async () => {
		chatReturns(resp(200, { message: { content: '{}' } }));
		await callOllamaStructured({ ollamaUrl: 'u', model: 'm', messages: [] });
		const body = JSON.parse(chatCall()!.body) as { think?: boolean };
		expect(body.think).toBe(false);
	});
});

describe('callOllama() thinking models', () => {
	it('strips a leading <think> block from prose responses', async () => {
		chatReturns(resp(200, { message: { content: '<think>reasoning…</think>\nThe answer.' } }));
		expect(await callOllama({ ollamaUrl: 'u', model: 'm', messages: [] })).toBe('The answer.');
	});
});
