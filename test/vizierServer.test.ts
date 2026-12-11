/**
 * The local Python server, run for real: only /health is open; every other
 * route needs the access token, and foreign browser origins and oversized
 * bodies are refused. Skipped only where no python3 is installed.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as net from 'net';

const hasPython = spawnSync('python3', ['--version']).status === 0;
const SCRIPT = path.resolve(__dirname, '..', 'vizier_server.py');

let proc: ChildProcess | null = null;
let base = '';
let token = '';
let tokenFile = '';

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const srv = net.createServer();
		srv.listen(0, '127.0.0.1', () => {
			const { port } = srv.address() as net.AddressInfo;
			srv.close(() => resolve(port));
		});
		srv.on('error', reject);
	});
}

async function call(p: string, init: RequestInit & { headers?: Record<string, string> } = {}): Promise<number> {
	return (await fetch(`${base}${p}`, init)).status;
}

describe.skipIf(!hasPython)('vizier_server.py', () => {
	beforeAll(async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vz-server-'));
		tokenFile = path.join(dir, '.vizier_token');
		const port = await freePort();
		base = `http://127.0.0.1:${port}`;
		proc = spawn('python3', [SCRIPT, '--port', String(port), '--token-file', tokenFile]);
		await new Promise<void>((resolve, reject) => {
			const t = setTimeout(() => reject(new Error('server did not start')), 10_000);
			proc?.stdout?.on('data', (d: Buffer) => { if (d.toString().includes('running on')) { clearTimeout(t); resolve(); } });
			proc?.on('exit', code => reject(new Error(`server exited with ${code}`)));
		});
		token = fs.readFileSync(tokenFile, 'utf-8').trim();
	});

	afterAll(() => { proc?.kill(); });

	it('creates an owner-only token file on first start', () => {
		expect(token.length).toBeGreaterThanOrEqual(32);
		if (process.platform !== 'win32') expect(fs.statSync(tokenFile).mode & 0o077).toBe(0);
	});

	it('answers /health without a token', async () => {
		expect(await call('/health')).toBe(200);
	});

	it.each([
		['GET', '/models/status'],
		['GET', '/wiki/search?q=x'],
		['GET', '/transcript?video_id=x'],
		['POST', '/models/download'],
		['POST', '/ocr'],
	])('refuses %s %s without the token', async (method, p) => {
		expect(await call(p, { method })).toBe(401);
		expect(await call(p, { method, headers: { 'X-Vizier-Token': 'wrong' } })).toBe(401);
	});

	it('accepts a request with the token', async () => {
		expect(await call('/wiki/search', { headers: { 'X-Vizier-Token': token } })).toBe(400); // missing q, but authorised
	});

	it('refuses a foreign browser origin even with the token', async () => {
		const headers = { 'X-Vizier-Token': token, Origin: 'https://evil.example' };
		expect(await call('/health', { headers })).toBe(403);
		expect(await call('/models/download', { method: 'POST', headers })).toBe(403);
	});

	it('accepts the Obsidian origin', async () => {
		expect(await call('/health', { headers: { Origin: 'app://obsidian.md' } })).toBe(200);
	});

	it('refuses an oversized body', async () => {
		const res = await new Promise<number>((resolve, reject) => {
			const sock = net.connect(Number(new URL(base).port), '127.0.0.1', () => {
				sock.write(`POST /ocr HTTP/1.1\r\nHost: x\r\nX-Vizier-Token: ${token}\r\nContent-Length: 99999999999\r\n\r\n`);
			});
			sock.on('data', d => { resolve(Number(d.toString().split(' ')[1])); sock.destroy(); });
			sock.on('error', reject);
		});
		expect(res).toBe(413);
	});

	it('keeps an existing token across restarts', async () => {
		const port = await freePort();
		const again = spawn('python3', [SCRIPT, '--port', String(port), '--token-file', tokenFile]);
		await new Promise<void>(r => again.stdout?.on('data', (d: Buffer) => { if (d.toString().includes('running on')) r(); }));
		again.kill();
		expect(fs.readFileSync(tokenFile, 'utf-8').trim()).toBe(token);
	});

	describe('when the internet cannot be reached', () => {
		let offline: ChildProcess | null = null;
		let offBase = '';
		const get = async (p: string) => {
			const r = await fetch(`${offBase}${p}`, { headers: { 'X-Vizier-Token': token } });
			return { status: r.status, error: ((await r.json()) as { error?: string }).error ?? '' };
		};

		beforeAll(async () => {
			const port = await freePort();
			offBase = `http://127.0.0.1:${port}`;
			offline = spawn('python3', [SCRIPT, '--port', String(port), '--token-file', tokenFile], {
				env: { ...process.env, PYTHONPATH: path.resolve(__dirname, 'fixtures', 'offline_libs') },
			});
			await new Promise<void>(r => offline?.stdout?.on('data', (d: Buffer) => { if (d.toString().includes('running on')) r(); }));
		});
		afterAll(() => { offline?.kill(); });

		it.each([
			['/wiki/search?q=Ada', 'Wikipedia'],
			['/wiki/page?title=Ada', 'Wikipedia'],
			['/transcript?video_id=abc', 'YouTube'],
		])('%s answers 502 naming %s, without the raw exception', async (p, service) => {
			const r = await get(p);
			expect(r.status).toBe(502);
			expect(r.error).toBe(`Could not reach ${service}. Check the internet connection and try again.`);
		});

		it('other upstream errors keep their message', async () => {
			expect(await get('/transcript?video_id=nosubs')).toEqual({ status: 500, error: 'Subtitles are disabled for this video' });
		});
	});
});
