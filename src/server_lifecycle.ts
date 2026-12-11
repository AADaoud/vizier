/**
 * server_lifecycle.ts
 *
 * Decouples "I need the Vizier server" from "I own the server process".
 *
 * The plugin (main.ts) owns a TranscriptServerManager and registers an
 * ensurer here on load. Any command or agent tool that needs the local
 * Python server calls `ensureVizierServer(serverUrl)`:
 *
 *   - if the server is reachable → 'ok'
 *   - if not, and setup was done (venv exists) → auto-start it, wait for
 *     /health, return 'started' (or 'offline' if it never came up)
 *   - if setup was never run → 'no-setup' (interactive setup modal needed)
 *
 * When no ensurer is registered (tests, or very early in load) this falls
 * back to a plain reachability probe.
 */

import * as fs from 'fs';
import { requestUrl, type RequestUrlResponse } from 'obsidian';
import { withTimeout, TIMEOUTS } from './utils/timeout';

export type EnsureServerResult = 'ok' | 'started' | 'offline' | 'no-setup';

type Ensurer = (serverUrl: string) => Promise<EnsureServerResult>;

export const DEFAULT_SERVER_PORT = 11435;

/**
 * Port the Vizier server should listen on, taken from the "Vizier server URL"
 * setting. Falls back to the default when the URL has no usable port.
 */
export function serverPort(serverUrl: string): number {
	try {
		const port = Number(new URL(serverUrl).port);
		if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
	} catch { /* not a URL */ }
	return DEFAULT_SERVER_PORT;
}

// ── Access token ──────────────────────────────────────────────────────────
// The server refuses every route except /health without the token it keeps
// in `.vizier_token` next to vizier_server.py (the plugin folder).

let _tokenFile: string | null = null;
let _token: string | null = null;

/** Where the server keeps its access token. Set once by the plugin on load. */
export function setServerTokenFile(file: string | null): void {
	_tokenFile = file;
	_token = null;
}

function readToken(): string | null {
	if (!_tokenFile) return null;
	try {
		const t = fs.readFileSync(_tokenFile, 'utf-8').trim();
		return t || null;
	} catch {
		return null; // not created yet: the server creates it on first start
	}
}

export interface ServerRequestOptions {
	method?: 'GET' | 'POST';
	/** Sent as a JSON body. */
	json?: unknown;
	timeoutMs?: number;
}

const NO_ANSWER = { status: 0, json: {}, text: '', arrayBuffer: new ArrayBuffer(0), headers: {} } as unknown as RequestUrlResponse;

/**
 * Call the local Vizier server with its access token. Never throws: a server
 * that is down, or does not answer within the timeout, gives status 0.
 * A 401 re-reads the token file once (the server may have just created it).
 */
export async function serverRequest(serverUrl: string, route: string, opts: ServerRequestOptions = {}): Promise<RequestUrlResponse> {
	const send = (token: string | null) => {
		const headers: Record<string, string> = {};
		if (opts.json !== undefined) headers['Content-Type'] = 'application/json';
		if (token) headers['X-Vizier-Token'] = token;
		return withTimeout(requestUrl({
			url: `${serverUrl}${route}`,
			method: opts.method ?? 'GET',
			headers,
			body: opts.json === undefined ? undefined : JSON.stringify(opts.json),
			throw: false,
		}), opts.timeoutMs ?? TIMEOUTS.server, 'The Vizier server');
	};
	try {
		_token ??= readToken();
		let res = await send(_token);
		if (res.status === 401) {
			_token = readToken();
			res = await send(_token);
		}
		return res;
	} catch {
		return NO_ANSWER;
	}
}

let _ensurer: Ensurer | null = null;

export function registerServerEnsurer(fn: Ensurer | null): void {
	_ensurer = fn;
}

/** Plain reachability probe — used when no ensurer is registered. */
export async function probeServer(serverUrl: string): Promise<boolean> {
	try {
		const res = await serverRequest(serverUrl, '/health', { timeoutMs: 5_000 });
		return res.status > 0;
	} catch {
		return false;
	}
}

/**
 * Make sure the Vizier server is up, auto-starting it when possible.
 * Never throws — callers branch on the returned status.
 */
export async function ensureVizierServer(serverUrl: string): Promise<EnsureServerResult> {
	if (_ensurer) return _ensurer(serverUrl);
	return (await probeServer(serverUrl)) ? 'ok' : 'offline';
}
