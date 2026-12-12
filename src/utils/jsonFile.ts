/**
 * utils/jsonFile.ts — safe JSON state files in the plugin folder (AQ-8).
 *
 * Writes go to a temp file that is then renamed over the old one, so a crash
 * mid-write never leaves half a file. A file that cannot be parsed is moved
 * aside as `<name>.corrupt-<time>` instead of being overwritten by the next save.
 */

import * as fs from 'fs';

export function readJsonFile<T>(file: string, fallback: T): T {
	let raw: string;
	try {
		raw = fs.readFileSync(file, 'utf-8');
	} catch {
		return fallback; // missing or unreadable: start fresh
	}
	try {
		return JSON.parse(raw) as T;
	} catch {
		try { fs.renameSync(file, `${file}.corrupt-${Date.now()}`); } catch { /* best-effort */ }
		console.warn(`[Vizier] ${file} could not be read; kept aside and starting fresh.`);
		return fallback;
	}
}

export function writeJsonFileAtomic(file: string, data: unknown, pretty = false): void {
	const tmp = `${file}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(data, null, pretty ? 2 : undefined), 'utf-8');
	fs.renameSync(tmp, file);
}
