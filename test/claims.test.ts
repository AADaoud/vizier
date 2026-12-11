import { describe, it, expect } from 'vitest';
import type { App, TFile } from 'obsidian';
import { getClaims, citeClaim, normalizeClaim } from '../src/epistemic/claims';

function appWith(fm: Record<string, unknown>) {
	const file = { path: 'N.md', basename: 'N' } as TFile;
	const app = {
		vault: { getMarkdownFiles: () => [file] },
		metadataCache: { getFileCache: () => ({ frontmatter: fm }) },
		fileManager: { processFrontMatter: async (_f: TFile, fn: (x: Record<string, unknown>) => void) => fn(fm) },
	} as unknown as App;
	return { app, file, fm };
}

describe('AQ-9: claims are validated in full', () => {
	it('a hand-edited claim without sources can be cited', async () => {
		const { app, file, fm } = appWith({ claims: [{ id: 'c1', text: 'Water boils at 100 C' }] });
		const out = await citeClaim(app, file, 'c1', 'https://example.org');
		expect(out?.sources).toEqual(['https://example.org']);
		expect((fm['claims'] as Array<{ sources: string[] }>)[0]?.sources).toEqual(['https://example.org']);
	});

	it('one broken entry does not hide the others', () => {
		const { app, file } = appWith({ claims: [{ id: 'c1', text: 'ok', status: 'active', sources: [] }, { text: 'no id' }, 'junk'] });
		expect(getClaims(app, file).map(c => c.id)).toEqual(['c1']);
	});

	it('fills defaults and rejects bad field types', () => {
		const c = normalizeClaim({ id: 'c', text: 't', confidence: 'high', sources: ['a', 3], status: 'retracted', provenance: 'nope' });
		expect(c).toEqual({ id: 'c', text: 't', status: 'active', confidence: 0.5, sources: ['a'], created: '', provenance: 'user' });
		expect(normalizeClaim({ id: 'c', text: '  ' })).toBeNull();
	});
});
