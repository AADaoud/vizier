import { describe, it, expect, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildLLMConfig, withPreferredModel } from '../src/llm_core';
import { DEFAULT_SETTINGS } from '../src/settings';
import { MemoryManager } from '../src/memory/memory_manager';
import { routeSlash } from '../src/commands/route';
import { register } from '../src/commands/registry';
import { DEFAULT_COMMAND_MODULES } from '../src/commands/categories';

describe('OQ-2: the chat model picker sets the agent model', () => {
	const cfg = buildLLMConfig({ ...DEFAULT_SETTINGS, roles: { ...DEFAULT_SETTINGS.roles, default: { models: ['a', 'b'] } } });

	it('puts the picked model first in the default chain, keeping the rest as fallbacks', () => {
		expect(withPreferredModel(cfg, 'b').roles.default.models).toEqual(['b', 'a']);
		expect(withPreferredModel(cfg, 'c').roles.default.models).toEqual(['c', 'a', 'b']);
	});

	it('leaves the chain alone when nothing was picked', () => {
		expect(withPreferredModel(cfg, undefined).roles.default.models).toEqual(['a', 'b']);
		expect(withPreferredModel(cfg, '').roles.default.models).toEqual(['a', 'b']);
	});

	it('does not change the other roles or the original config', () => {
		const out = withPreferredModel(cfg, 'c');
		expect(out.roles.utility).toEqual(cfg.roles.utility);
		expect(cfg.roles.default.models).toEqual(['a', 'b']);
	});
});

describe('OQ-3: remember: applies only when it starts the message', () => {
	let dir: string;
	beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vz-mem-')); });

	it('stores the rest of the message when it starts with remember:', () => {
		const m = new MemoryManager(dir);
		expect(m.processInlineCommand('Remember: I prefer short answers')?.text).toBe('I prefer short answers');
	});

	it('ignores remember: on a later line, so the message goes to the agent', () => {
		const m = new MemoryManager(dir);
		expect(m.processInlineCommand('Please draft a note.\nremember: this is for work')).toBeNull();
		expect(m.getAll()).toHaveLength(0);
	});

	it('keeps every line of a multi-line memory', () => {
		const m = new MemoryManager(dir);
		expect(m.processInlineCommand('remember: line one\nline two')?.text).toBe('line one\nline two');
	});
});

describe('OQ-4: an unknown or switched-off command goes to the agent once', () => {
	register('zz-known', async () => {});

	it('dispatches a known, enabled command', () => {
		expect(routeSlash('zz-known', DEFAULT_COMMAND_MODULES)).toBe('dispatch');
	});

	it('sends an unknown command to the agent', () => {
		expect(routeSlash('zz-nope', DEFAULT_COMMAND_MODULES)).toBe('agent');
	});
});
