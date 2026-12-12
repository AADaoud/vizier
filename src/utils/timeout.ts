/**
 * utils/timeout.ts
 *
 * Obsidian's `requestUrl` has no timeout, so a server that accepts a
 * connection and never answers would hang the caller forever. `withTimeout`
 * stops waiting after `ms`; the request itself cannot be cancelled and is
 * simply ignored when it finishes late.
 */

export class TimeoutError extends Error {
	constructor(what: string, ms: number) {
		super(`${what} did not answer within ${Math.round(ms / 1000)} s`);
		this.name = 'TimeoutError';
	}
}

export function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new TimeoutError(what, ms)), ms);
	});
	return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** How long to wait for each kind of request. */
export const TIMEOUTS = {
	/** Local Vizier server: health checks and lookups. */
	server: 30_000,
	/** Local Vizier server: OCR of one image. */
	serverOcr: 180_000,
	/** Ollama: model list, model info, capability probe. */
	ollamaQuick: 15_000,
	/** Ollama: one embedding. */
	embedding: 60_000,
	/** Ollama: one non-streaming chat completion (local models can be slow). */
	chat: 300_000,
	/** Any other web page or feed. */
	web: 30_000,
} as const;
