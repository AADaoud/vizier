import { describe, it, expect, beforeEach, vi } from 'vitest';
import { requestUrl } from 'obsidian';
import type { App } from 'obsidian';
import { DEFAULT_SETTINGS, type AIAgentSettings } from '../src/settings';
import { createFakeApp } from './mocks/fakeVault';
import { executeCreatePerson, executeLink, executeUnlink } from '../src/commands/humanNetworkCommands';
import { executeWrite, executeEdit, lineDiff } from '../src/commands/slashCommands';
import { saveNewNote } from '../src/utils/noteBuilder';

const mockRequest = requestUrl as unknown as ReturnType<typeof vi.fn>;
function resp(status: number, json: unknown = {}) {
	return { status, json, text: '', arrayBuffer: new ArrayBuffer(0), headers: {} };
}
const settings = (): AIAgentSettings => ({ ...DEFAULT_SETTINGS, features: { ...DEFAULT_SETTINGS.features } });
const cfg = { ollamaUrl: 'http://ollama', serverUrl: 'http://127.0.0.1:11435' };
function chat() {
	const log: string[] = [];
	const add = (_r: string, c: string) => { log.push(c); };
	return { log, add, last: () => log[log.length - 1] ?? '' };
}

beforeEach(() => mockRequest.mockReset());

describe('OQ-6: entity commands never create a second note for the same entity', () => {
	const people = DEFAULT_SETTINGS.peopleFolder;

	it('refuses before any lookup when the typed name already has a note', async () => {
		const app = createFakeApp([{ path: `${people}/Ada Lovelace.md`, content: 'x' }]);
		const c = chat();
		await executeCreatePerson('ada lovelace', app as unknown as App, c.add, c.add, 'm', cfg, settings());
		expect(c.last()).toContain('already exists');
		expect(c.last()).toContain(`${people}/Ada Lovelace.md`);
		expect(mockRequest).not.toHaveBeenCalled();
		expect([...app.__contents.keys()]).toEqual([`${people}/Ada Lovelace.md`]);
	});

	it('refuses when the Wikipedia title it resolves to already has a note', async () => {
		mockRequest.mockImplementation((o: { url: string }) => {
			if (o?.url?.includes('/wiki/search')) return Promise.resolve(resp(200, { results: [{ title: 'Ada Lovelace', snippet: '' }] }));
			return Promise.resolve(resp(200));
		});
		const app = createFakeApp([{ path: `${people}/Ada Lovelace.md`, content: 'x' }]);
		const c = chat();
		await executeCreatePerson('Lovelace', app as unknown as App, c.add, c.add, 'm', cfg, settings(), { interactive: false });
		expect(c.last()).toContain('already exists');
		expect(mockRequest.mock.calls.some(([o]) => (o as { url?: string } | undefined)?.url?.includes('/wiki/page'))).toBe(false);
		expect(app.__contents.size).toBe(1);
	});
});

describe('OQ-20: /write never duplicates a note', () => {
	it('refuses and points to the existing note', async () => {
		mockRequest.mockResolvedValue(resp(200, { message: { content: JSON.stringify({ filename: 'Quantum', tags: [], body: 'new' }) } }));
		const app = createFakeApp([{ path: 'AI/Quantum.md', content: 'old' }]);
		const c = chat();
		await executeWrite('quantum', app as unknown as App, c.add, c.add, 'm', cfg, 'AI');
		expect(c.last()).toContain('already exists');
		expect(app.__contents.get('AI/Quantum.md')).toBe('old');
		expect(app.__contents.has('AI/Quantum-2.md')).toBe(false);
	});
});

describe('OQ-8: a clip with the same name is saved beside the old one', () => {
	it('adds a suffix instead of overwriting', async () => {
		const app = createFakeApp([{ path: 'Clips/2026-12-11 - Page.md', content: 'old' }]);
		const p = await saveNewNote(app as unknown as App, 'Clips', '2026-12-11 - Page', 'new');
		expect(p).toBe('Clips/2026-12-11 - Page-2.md');
		expect(app.__contents.get('Clips/2026-12-11 - Page.md')).toBe('old');
		expect(app.__contents.get(p)).toBe('new');
	});
});

describe('OQ-5: /edit shows the change and asks first', () => {
	const setup = () => {
		mockRequest.mockResolvedValue(resp(200, { message: { content: 'line one\nline 2 changed' } }));
		return createFakeApp([{ path: 'N.md', content: 'line one\nline two' }], 'N.md');
	};

	it('writes nothing when the user declines', async () => {
		const app = setup();
		const c = chat();
		const confirm = vi.fn(async () => false);
		await executeEdit('tweak', app as unknown as App, c.add, c.add, 'm', cfg, confirm);
		expect(confirm).toHaveBeenCalledWith('N', 'line one\nline two', 'line one\nline 2 changed');
		expect(app.__contents.get('N.md')).toBe('line one\nline two');
		expect(c.last()).toMatch(/not changed|cancel/i);
	});

	it('writes when the user accepts', async () => {
		const app = setup();
		const c = chat();
		await executeEdit('tweak', app as unknown as App, c.add, c.add, 'm', cfg, async () => true);
		expect(app.__contents.get('N.md')).toBe('line one\nline 2 changed');
	});

	it('lineDiff marks kept, removed and added lines', () => {
		expect(lineDiff('a\nb\nc', 'a\nx\nc')).toEqual([
			{ op: ' ', text: 'a' }, { op: '-', text: 'b' }, { op: '+', text: 'x' }, { op: ' ', text: 'c' },
		]);
	});
});

describe('OQ-15, OQ-16, NQ-1: /link and /unlink', () => {
	const P = DEFAULT_SETTINGS.peopleFolder;
	const note = (name: string, extra = '', body = '') => ({
		path: `${P}/${name}.md`,
		content: `---\ntype: person\nname: ${name}\nrelated_people:\n${extra}---\n\n${body}`,
	});

	it('links when the other note is only mentioned in the body', async () => {
		const app = createFakeApp([note('Nixon', '', 'Met [[Kissinger]] often.'), note('Kissinger')]);
		const c = chat();
		await executeLink('Nixon | Kissinger', app as unknown as App, c.add, c.add, settings());
		expect(app.__contents.get(`${P}/Nixon.md`)).toMatch(/related_people:\n {2}- "\[\[Kissinger\]\]"/);
		expect(app.__contents.get(`${P}/Kissinger.md`)).toContain('[[Nixon]]');
	});

	it('does not repeat a link or a typed relationship', async () => {
		const app = createFakeApp([note('Nixon'), note('Kissinger')]);
		const c = chat();
		await executeLink('Nixon | Kissinger | worked with', app as unknown as App, c.add, c.add, settings());
		await executeLink('Nixon | Kissinger | worked with', app as unknown as App, c.add, c.add, settings());
		const a = app.__contents.get(`${P}/Nixon.md`) ?? '';
		expect(a.match(/"\[\[Kissinger\]\]"/g)).toHaveLength(2); // one list entry + one relationship
		expect(a.match(/worked with/g)).toHaveLength(1);
	});

	it('only looks in the Human Network folders', async () => {
		const app = createFakeApp([{ path: 'Journal/Nixon.md', content: '---\n---\n' }, note('Kissinger')]);
		const c = chat();
		await executeLink('Nixon | Kissinger', app as unknown as App, c.add, c.add, settings());
		expect(c.last()).toContain('Could not find');
		expect(app.__contents.get('Journal/Nixon.md')).toBe('---\n---\n');
	});

	it('asks which note when several match', async () => {
		const app = createFakeApp([
			note('Kissinger'),
			{ path: `${DEFAULT_SETTINGS.ideasFolder}/Nixon.md`, content: '---\ntype: idea\n---\n' },
			note('Nixon'),
		]);
		const c = chat();
		await executeLink('Nixon | Kissinger', app as unknown as App, c.add, c.add, settings());
		expect(c.last()).toMatch(/more than one note/i);
		expect(c.last()).toContain(`${DEFAULT_SETTINGS.ideasFolder}/Nixon.md`);
		expect(app.__contents.get(`${P}/Kissinger.md`)).not.toContain('[[Nixon]]');
		// The full path picks one.
		await executeLink(`${P}/Nixon.md | Kissinger`, app as unknown as App, c.add, c.add, settings());
		expect(app.__contents.get(`${P}/Kissinger.md`)).toContain('[[Nixon]]');
	});

	it('unlink removes both ends, including typed relationships, and keeps other links', async () => {
		const app = createFakeApp([note('Nixon'), note('Kissinger'), note('Mao')]);
		const c = chat();
		await executeLink('Nixon | Kissinger | worked with', app as unknown as App, c.add, c.add, settings());
		await executeLink('Nixon | Mao', app as unknown as App, c.add, c.add, settings());
		await executeUnlink('Nixon | Kissinger', app as unknown as App, c.add, c.add, settings());
		const a = app.__contents.get(`${P}/Nixon.md`) ?? '';
		const b = app.__contents.get(`${P}/Kissinger.md`) ?? '';
		expect(a).not.toContain('Kissinger');
		expect(b).not.toContain('[[Nixon]]');
		expect(a).toContain('[[Mao]]');
		expect(c.last()).toMatch(/Unlinked/);
	});
});
