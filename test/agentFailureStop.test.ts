/**
 * The agent stops calling a tool after it fails twice in a row, tells the
 * model to report the error, and still answers the user.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { App } from 'obsidian';

const llm = vi.hoisted(() => ({ script: [] as unknown[], prompts: [] as string[] }));

vi.mock('../src/llm_core', async (orig) => {
	const real = await orig<typeof import('../src/llm_core')>();
	return {
		...real,
		effectiveContextWindow: vi.fn(async () => 8192),
		callStructured: vi.fn(async (_c: unknown, _r: string, _s: unknown, messages: Array<{ content: string }>) => {
			llm.prompts.push(messages.map(m => m.content).join('\n'));
			return llm.script.shift() ?? { calls: [], done: true };
		}),
		callStreaming: vi.fn(async (_c: unknown, _r: unknown, _m: unknown, _o: unknown, onToken: (t: string) => void) => { onToken('final answer'); }),
	};
});
vi.mock('../src/agent/prompt_builder', () => ({ buildSystemPrompt: async () => [{ role: 'system', content: 'sys' }], invalidateVaultCache: () => {} }));
vi.mock('../src/skills/skills', () => ({ loadSkills: async () => [], selectSkills: () => [], formatSkillsBlock: () => '', distillSkill: async () => null }));
vi.mock('../src/ui/activity', () => ({ beginActivity: () => {}, endActivity: () => {}, updateActivity: () => {} }));

import { runAgentLoop, type AgentEvent } from '../src/agent/loop';
import { createFakeApp } from './mocks/fakeVault';
import { DEFAULT_SETTINGS } from '../src/settings';

const BAD_EDIT = (n: number) => ({ name: 'edit_note', params: { name: 'Alpha', find: `missing ${n}`, replace: 'x' } });
const BAD_READ = { name: 'read_note', params: { name: 'Nope' } };
const GOOD_READ = { name: 'read_note', params: { name: 'Alpha' } };
const SEARCH = { name: 'vault_search', params: { query: 'alpha' } };

async function run(steps: unknown[]) {
	llm.script.length = 0;
	llm.script.push(...steps);
	const app = createFakeApp([{ path: 'Alpha.md', content: 'alpha body text' }]) as unknown as App;
	const events: AgentEvent[] = [];
	await runAgentLoop('fix the alpha note', [], app, DEFAULT_SETTINGS, e => { events.push(e); });
	const results = events.filter((e): e is Extract<AgentEvent, { type: 'tool_result' }> => e.type === 'tool_result');
	const answered = events.some(e => e.type === 'token' && e.content === 'final answer');
	return { ran: results.map(r => `${r.name}:${r.ok ? 'ok' : 'fail'}`), answered };
}

beforeEach(() => { llm.prompts.length = 0; });

describe('failure stop', () => {
	it('stops after the same tool fails in two rounds in a row', async () => {
		const r = await run([
			{ calls: [BAD_EDIT(1)], done: false },
			{ calls: [BAD_EDIT(2)], done: false },
			{ calls: [BAD_EDIT(3)], done: false }, // never asked for
		]);
		expect(r.ran).toEqual(['edit_note:fail', 'edit_note:fail']);
		expect(r.answered).toBe(true);
		// No third tool decision was requested: the next structured call was the verifier's.
		expect(llm.prompts).toHaveLength(3);
		expect(llm.prompts[2]).toMatch(/strict verifier/);
	});

	it("the verifier's correction cannot call a stopped tool again", async () => {
		llm.script.length = 0;
		const r = await (async () => {
			llm.script.push(
				{ calls: [BAD_EDIT(1)], done: false },
				{ calls: [BAD_EDIT(2)], done: false },
				{ result: 'RETRY', issues: ['the edit failed'] },
				{ calls: [BAD_EDIT(3), SEARCH], done: true },
			);
			const app = createFakeApp([{ path: 'Alpha.md', content: 'alpha body text' }]) as unknown as App;
			const events: AgentEvent[] = [];
			await runAgentLoop('fix the alpha note', [], app, DEFAULT_SETTINGS, e => { events.push(e); });
			return events.filter((e): e is Extract<AgentEvent, { type: 'tool_result' }> => e.type === 'tool_result').map(e => `${e.name}:${e.ok ? 'ok' : 'fail'}`);
		})();
		expect(r).toEqual(['edit_note:fail', 'edit_note:fail', 'vault_search:ok']);
	});

	it('tells the model to stop and report the error', async () => {
		await run([{ calls: [BAD_EDIT(1)], done: false }, { calls: [BAD_EDIT(2)], done: false }]);
		// The stop notice is in the messages the final answer is written from.
		const { callStreaming } = await import('../src/llm_core');
		const lastCall = vi.mocked(callStreaming).mock.calls.at(-1);
		const finalPrompt = JSON.stringify(lastCall?.[2]);
		expect(finalPrompt).toMatch(/edit_note\\" has now failed 2 times in a row\. STOP calling it/);
	});

	it('a success in between resets the count', async () => {
		const r = await run([
			{ calls: [BAD_READ], done: false },
			{ calls: [GOOD_READ], done: false },
			{ calls: [BAD_READ], done: false },
			{ calls: [SEARCH], done: true },
		]);
		expect(r.ran).toEqual(['read_note:fail', 'read_note:ok', 'read_note:fail', 'vault_search:ok']);
	});

	it('failures of different tools do not add up', async () => {
		const r = await run([
			{ calls: [BAD_EDIT(1)], done: false },
			{ calls: [BAD_READ], done: false },
			{ calls: [SEARCH], done: true },
		]);
		expect(r.ran).toEqual(['edit_note:fail', 'read_note:fail', 'vault_search:ok']);
	});

	it('another tool succeeding in between does not reset the count', async () => {
		const r = await run([
			{ calls: [BAD_EDIT(1)], done: false },
			{ calls: [SEARCH], done: false },
			{ calls: [BAD_EDIT(2)], done: false },
			{ calls: [SEARCH], done: false }, // never asked for
		]);
		expect(r.ran).toEqual(['edit_note:fail', 'vault_search:ok', 'edit_note:fail']);
	});
});
