/**
 * serverRequest: every call to the local server carries the access token,
 * picks up a token created after the first call, and never hangs.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { requestUrl } from 'obsidian';
import { serverRequest, setServerTokenFile } from '../src/server_lifecycle';

const mockRequest = requestUrl as unknown as ReturnType<typeof vi.fn>;
const resp = (status: number, json: unknown = {}) => ({ status, json, text: '', arrayBuffer: new ArrayBuffer(0), headers: {} });
type Sent = { url: string; method?: string; headers?: Record<string, string>; body?: string };
const sent = () => mockRequest.mock.calls.map(c => c[0] as Sent);

let tokenFile = '';
beforeEach(() => {
	mockRequest.mockReset();
	tokenFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vz-token-')), '.vizier_token');
	setServerTokenFile(tokenFile);
});

describe('serverRequest', () => {
	it('sends the token from the token file', async () => {
		fs.writeFileSync(tokenFile, 'secret-1\n');
		mockRequest.mockResolvedValue(resp(200, { ok: true }));
		const r = await serverRequest('http://127.0.0.1:11435', '/wiki/search?q=a');
		expect(r.status).toBe(200);
		expect(sent()[0]).toMatchObject({ url: 'http://127.0.0.1:11435/wiki/search?q=a', throw: false, headers: { 'X-Vizier-Token': 'secret-1' } });
	});

	it('keeps JSON bodies and their content type', async () => {
		fs.writeFileSync(tokenFile, 't');
		mockRequest.mockResolvedValue(resp(200));
		await serverRequest('http://s', '/ocr', { method: 'POST', json: { image: 'abc' } });
		expect(sent()[0]).toMatchObject({ method: 'POST', body: '{"image":"abc"}', headers: { 'Content-Type': 'application/json', 'X-Vizier-Token': 't' } });
	});

	it('re-reads the token once after a 401 and retries', async () => {
		fs.writeFileSync(tokenFile, 'old');
		mockRequest.mockResolvedValueOnce(resp(200));
		await serverRequest('http://s', '/models/status'); // caches "old"
		fs.writeFileSync(tokenFile, 'new');
		mockRequest.mockResolvedValueOnce(resp(401)).mockResolvedValueOnce(resp(200));
		const r = await serverRequest('http://s', '/models/status');
		expect(r.status).toBe(200);
		expect(sent().slice(1).map(s => s.headers?.['X-Vizier-Token'])).toEqual(['old', 'new']);
	});

	it('does not retry a 401 forever', async () => {
		fs.writeFileSync(tokenFile, 'x');
		mockRequest.mockResolvedValue(resp(401));
		expect((await serverRequest('http://s', '/models/status')).status).toBe(401);
		expect(mockRequest).toHaveBeenCalledTimes(2);
	});

	it('sends no token header when there is no token file yet', async () => {
		mockRequest.mockResolvedValue(resp(200));
		await serverRequest('http://s', '/health');
		expect(sent()[0]?.headers?.['X-Vizier-Token']).toBeUndefined();
	});

	it('returns status 0 when the server does not answer in time', async () => {
		mockRequest.mockImplementation(() => new Promise(() => {}));
		const r = await serverRequest('http://s', '/wiki/page?title=x', { timeoutMs: 20 });
		expect(r.status).toBe(0);
	});

	it('returns status 0 when the request fails', async () => {
		mockRequest.mockRejectedValue(new Error('ECONNREFUSED'));
		expect((await serverRequest('http://s', '/health')).status).toBe(0);
	});
});
