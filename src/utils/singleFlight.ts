/**
 * utils/singleFlight.ts — one run per job at a time (AQ-7).
 *
 * Intake, the briefing, the contradiction scan and the scheduler tick can be
 * started from a command, the agent or the timer. Running the same job twice
 * at once would process the same items and pairs twice.
 */

export class BusyError extends Error {
	constructor(job: string) {
		super(`${job} is already running. Try again when it finishes.`);
		this.name = 'BusyError';
	}
}

const running = new Set<string>();

export async function runExclusive<T>(job: string, work: () => Promise<T>): Promise<T> {
	if (running.has(job)) throw new BusyError(job);
	running.add(job);
	try {
		return await work();
	} finally {
		running.delete(job);
	}
}
