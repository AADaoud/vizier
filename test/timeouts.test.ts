/**
 * No outbound request waits forever: each gives up after its timeout with a
 * message that names what did not answer.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { requestUrl } from 'obsidian';
import { withTimeout, TimeoutError, TIMEOUTS } from '../src/utils/timeout';
import { callOllama } from '../src/utils/ollama';
import { callStructured, callStreaming, getEmbedding, type LLMCoreConfig } from '../src/llm_core';

const mockRequest = requestUrl as unknown as ReturnType<typeof vi.fn>;
const OK = (json: unknown) => ({ status: 200, json, text: '', arrayBuffer: new ArrayBuffer(0), headers: {} });
const never = () => new Promise(() => {});

let seq = 0;
function cfg(): LLMCoreConfig {
	const m = { models: ['m'] };
	return { ollamaUrl: `http://to-${seq++}`, roles: { default: m, utility: m, research: m, embedding: { models: ['e'] }, vision: m }, localContextWindow: 8192 };
}

/** Answer /api/tags at once; hang on everything else. */
function hangExceptTags(models: string[]) {
	mockRequest.mockImplementation(async (o?: { url?: string }) => {
		if ((o?.url ?? '').endsWith('/api/tags')) return OK({ models: models.map(name => ({ name })) });
		return never();
	});
}

beforeEach(() => { mockRequest.mockReset(); vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('withTimeout', () => {
	it('passes a result through', async () => {
		await expect(withTimeout(Promise.resolve(7), 1000, 'x')).resolves.toBe(7);
	});

	it('rejects with a TimeoutError naming the caller', async () => {
		const p = withTimeout(never(), 2000, 'Ollama');
		const check = expect(p).rejects.toThrow(new TimeoutError('Ollama', 2000));
		await vi.advanceTimersByTimeAsync(2000);
		await check;
	});

	it('does not fire just before the limit', async () => {
		let settled = false;
		void withTimeout(never(), 2000, 'x').catch(() => { settled = true; });
		await vi.advanceTimersByTimeAsync(1999);
		expect(settled).toBe(false);
	});
});

describe('LLM calls give up', () => {
	it('callOllama (command path) after the chat timeout', async () => {
		mockRequest.mockImplementation(never);
		const p = callOllama({ ollamaUrl: 'http://o', model: 'm', messages: [] });
		const check = expect(p).rejects.toThrow(/did not answer/);
		// tag and context lookups time out first, then the chat itself
		await vi.advanceTimersByTimeAsync(TIMEOUTS.chat + 2 * TIMEOUTS.ollamaQuick);
		await check;
	});

	it('callStructured (agent path) after the chat timeout', async () => {
		hangExceptTags(['m']);
		const p = callStructured(cfg(), 'default', {}, [{ role: 'user', content: 'x' }]);
		const check = expect(p).rejects.toThrow(/did not answer/);
		await vi.advanceTimersByTimeAsync(TIMEOUTS.chat * 3);
		await check;
	});

	it('getEmbedding after the embedding timeout', async () => {
		hangExceptTags(['e']);
		const p = getEmbedding(cfg(), 'text');
		const check = expect(p).rejects.toThrow();
		await vi.advanceTimersByTimeAsync(TIMEOUTS.embedding * 5);
		await check;
	});

	it('streaming chat when Ollama goes quiet mid-answer', async () => {
		hangExceptTags(['m']);
		let pull: ReadableStreamDefaultController<Uint8Array> | null = null;
		vi.stubGlobal('fetch', vi.fn(async (_u: string, init: { signal: AbortSignal }) => {
			const body = new ReadableStream<Uint8Array>({ start(c) { pull = c; } });
			init.signal.addEventListener('abort', () => pull?.error(init.signal.reason));
			return { ok: true, status: 200, body };
		}));
		const tokens: string[] = [];
		const p = callStreaming(cfg(), 'default', [], {}, t => tokens.push(t));
		const check = expect(p).rejects.toThrow(/did not answer/);
		await vi.advanceTimersByTimeAsync(10);
		// One token arrives, then silence.
		(pull as unknown as ReadableStreamDefaultController<Uint8Array>).enqueue(new TextEncoder().encode('{"message":{"content":"Hi"}}\n'));
		await vi.advanceTimersByTimeAsync(TIMEOUTS.chat - 1000);
		expect(tokens).toEqual(['Hi']);
		await vi.advanceTimersByTimeAsync(2000);
		await check;
		vi.unstubAllGlobals();
	});
});
