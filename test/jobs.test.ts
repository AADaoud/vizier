// @vitest-environment happy-dom
// happy-dom parses <link> as an HTML void element, so the fixture uses <guid>.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { requestUrl } from 'obsidian';
import type { App } from 'obsidian';

vi.mock('../src/llm_core', async (orig) => ({
	...(await orig<typeof import('../src/llm_core')>()),
	callStructured: vi.fn(),
}));
vi.mock('../src/traces', () => ({ recordRun: vi.fn() }));

import { callStructured } from '../src/llm_core';
import { runIntake } from '../src/intake/feeds';
import { today } from '../src/utils/noteBuilder';
import { runExclusive, BusyError } from '../src/utils/singleFlight';
import { schedulerTick } from '../src/scheduler';
import { DEFAULT_SETTINGS, type AIAgentSettings } from '../src/settings';
import { createFakeApp } from './mocks/fakeVault';

const mockRequest = requestUrl as unknown as ReturnType<typeof vi.fn>;
const mockTriage = callStructured as unknown as ReturnType<typeof vi.fn>;

const rss = (titles: string[]) => `<rss><channel>${titles.map(t =>
	`<item><title>${t}</title><guid>https://x.test/${t}</guid><description>about ${t}</description></item>`).join('')}</channel></rss>`;
const settings = (): AIAgentSettings => ({
	...DEFAULT_SETTINGS, feedUrls: 'https://x.test/feed', inboxFolder: 'Inbox',
	features: { ...DEFAULT_SETTINGS.features, intake: true },
});
const good = { relevant: true, score: 0.9, reason: 'r', tags: [], connection_to_interests: '' };

describe('OQ-9: dates use the vault owner\'s local day', () => {
	const tz = process.env.TZ;
	afterEach(() => { process.env.TZ = tz; vi.useRealTimers(); });

	it('is still the 11th in Los Angeles at 03:00 UTC on the 12th', () => {
		process.env.TZ = 'America/Los_Angeles';
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-12-12T03:00:00Z'));
		expect(today()).toBe('2026-12-11');
	});
});

describe('Intake', () => {
	let dir: string;
	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vz-intake-'));
		mockRequest.mockReset();
		mockTriage.mockReset();
	});

	it('OQ-10: an item whose triage call failed is tried again next run', async () => {
		mockRequest.mockResolvedValue({ status: 200, text: rss(['A', 'B']), json: {}, headers: {}, arrayBuffer: new ArrayBuffer(0) });
		mockTriage.mockResolvedValueOnce(good).mockRejectedValueOnce(new Error('model down'));
		const app = createFakeApp([]);
		await runIntake(app as unknown as App, settings(), dir, null);

		mockTriage.mockReset().mockResolvedValue(good);
		const r = await runIntake(app as unknown as App, settings(), dir, null);
		expect(r.fresh).toBe(1);
		expect(mockTriage).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(mockTriage.mock.calls[0])).toContain('Title: B');
	});

	it('OQ-11: a second run the same day keeps the item count right', async () => {
		const app = createFakeApp([]);
		mockRequest.mockResolvedValue({ status: 200, text: rss(['A', 'B']), json: {}, headers: {}, arrayBuffer: new ArrayBuffer(0) });
		mockTriage.mockResolvedValue(good);
		const r1 = await runIntake(app as unknown as App, settings(), dir, null);
		mockRequest.mockResolvedValue({ status: 200, text: rss(['A', 'B', 'C']), json: {}, headers: {}, arrayBuffer: new ArrayBuffer(0) });
		await runIntake(app as unknown as App, settings(), dir, null);
		const note = app.__contents.get(r1.notePath ?? '') ?? '';
		expect(note).toMatch(/^items: 3$/m);
		expect(note.match(/^## /gm)).toHaveLength(3);
	});
});

describe('AQ-7: one run per job at a time', () => {
	it('refuses a second run of the same job while the first is running', async () => {
		let release!: () => void;
		const first = runExclusive('job', () => new Promise<void>(r => { release = r; }));
		await expect(runExclusive('job', async () => 1)).rejects.toBeInstanceOf(BusyError);
		await expect(runExclusive('other', async () => 2)).resolves.toBe(2);
		release();
		await first;
		await expect(runExclusive('job', async () => 3)).resolves.toBe(3);
	});

	it('the scheduler says it is busy instead of "no jobs"', async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vz-sched-'));
		let release!: () => void;
		mockRequest.mockReset().mockImplementation(() => new Promise(r => {
			release = () => r({ status: 200, text: rss([]), json: {}, headers: {}, arrayBuffer: new ArrayBuffer(0) });
		}));
		const app = createFakeApp([]);
		const s = settings();
		const tick = schedulerTick(app as unknown as App, s, dir, null, true);
		await vi.waitFor(() => expect(release).toBeTypeOf('function'));
		await expect(schedulerTick(app as unknown as App, s, dir, null, true)).rejects.toBeInstanceOf(BusyError);
		release();
		await tick;
	});
});
