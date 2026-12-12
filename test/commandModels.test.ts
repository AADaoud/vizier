import { describe, it, expect, beforeEach, vi } from 'vitest';
import { requestUrl } from 'obsidian';
import { callOllama } from '../src/utils/ollama';
import { setCommandContextWindow } from '../src/llm_core';

const mockRequest = requestUrl as unknown as ReturnType<typeof vi.fn>;
const resp = (json: unknown) => ({ status: 200, json, text: '', arrayBuffer: new ArrayBuffer(0), headers: {} });

describe('AQ-3: slash commands resolve models and context like the agent', () => {
	let chatBody: Record<string, unknown> | null;
	beforeEach(() => {
		chatBody = null;
		mockRequest.mockReset().mockImplementation(async (o: { url: string; body?: string }) => {
			if (o.url.endsWith('/api/tags')) return resp({ models: [{ name: 'gemma3:4b' }, { name: 'gpt-oss:120b-cloud' }] });
			if (o.url.endsWith('/api/show')) return resp({ model_info: { 'gemma3.context_length': 131072 } });
			if (o.url.endsWith('/api/chat')) { chatBody = JSON.parse(o.body ?? '{}') as Record<string, unknown>; return resp({ message: { content: 'ok' } }); }
			return resp({});
		});
	});

	it('sends the installed tag and the configured local context size', async () => {
		setCommandContextWindow(4096);
		await callOllama({ ollamaUrl: 'http://cmd-a', model: 'gemma3', messages: [{ role: 'user', content: 'hi' }] });
		expect(chatBody?.model).toBe('gemma3:4b');
		expect(chatBody?.options).toEqual({ num_ctx: 4096 });
	});

	it('sends no context size for a cloud model', async () => {
		setCommandContextWindow(4096);
		await callOllama({ ollamaUrl: 'http://cmd-b', model: 'gpt-oss:120b-cloud', messages: [{ role: 'user', content: 'hi' }] });
		expect(chatBody?.model).toBe('gpt-oss:120b-cloud');
		expect(chatBody?.options).toBeUndefined();
	});
});
