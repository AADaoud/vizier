import { App, TFile } from 'obsidian';

type EntityType = 'person' | 'event' | 'idea';

function matchesFolder(filePath: string, folderSet: Set<string>): boolean {
	const folder = filePath.substring(0, filePath.lastIndexOf('/'));
	for (const f of folderSet) {
		if (folder === f || folder.startsWith(f + '/')) return true;
	}
	return false;
}
export type NoteType = 'clip' | 'write' | 'handwriting' | EntityType;

export function getNotesByType(app: App, type: NoteType): TFile[] {
	return app.vault.getMarkdownFiles().filter(f => {
		const fm = app.metadataCache.getFileCache(f)?.frontmatter;
		return fm?.['type'] === type;
	});
}

export function getEntityNotes(app: App, folders: string[]): TFile[] {
	const folderSet = new Set(folders.filter(Boolean).map(f => f.replace(/\/$/, '')));
	return app.vault.getMarkdownFiles().filter(f => {
		const fm = app.metadataCache.getFileCache(f)?.frontmatter;
		if (fm && ['person', 'event', 'idea'].includes(fm['type'] as string)) return true;
		if (folderSet.size === 0) return false;
		return matchesFolder(f.path, folderSet);
	});
}

export function findEntityByName(app: App, name: string, folders?: string[]): TFile | null {
	return findEntitiesByName(app, name, folders)[0] ?? null;
}

/** Every note whose file name, `name`/`title` or alias equals `name` (case ignored). */
export function findEntitiesByName(app: App, name: string, folders?: string[]): TFile[] {
	const lower = name.toLowerCase();
	const folderSet = folders ? new Set(folders.filter(Boolean).map(f => f.replace(/\/$/, ''))) : null;
	const out: TFile[] = [];
	for (const file of app.vault.getMarkdownFiles()) {
		if (folderSet && folderSet.size > 0) {
			if (!matchesFolder(file.path, folderSet)) continue;
		}
		if (file.basename.toLowerCase() === lower) { out.push(file); continue; }
		const fm = app.metadataCache.getFileCache(file)?.frontmatter;
		if (!fm) continue;
		const title = ((fm['name'] ?? fm['title'] ?? '') as string).toLowerCase();
		if (title === lower) { out.push(file); continue; }
		const aliases = fm['aliases'] as unknown;
		if (Array.isArray(aliases) && aliases.some((a: unknown) => typeof a === 'string' && a.toLowerCase() === lower)) out.push(file);
	}
	return out;
}

/**
 * Builds an adjacency list over the entity folders using Obsidian's resolved
 * link cache — no file reads required.
 */
export function getLinkGraph(app: App, folders: string[]): Map<string, string[]> {
	const folderSet = new Set(folders.filter(Boolean).map(f => f.replace(/\/$/, '')));
	const entityPaths = new Set(
		app.vault.getMarkdownFiles()
			.filter(f => {
				if (folderSet.size === 0) return false;
				return matchesFolder(f.path, folderSet);
			})
			.map(f => f.path)
	);
	const graph = new Map<string, string[]>();
	for (const filePath of entityPaths) {
		const resolved = app.metadataCache.resolvedLinks[filePath] ?? {};
		graph.set(filePath, Object.keys(resolved).filter(p => entityPaths.has(p)));
	}
	return graph;
}

export function getNotesModifiedSince(app: App, since: Date): TFile[] {
	const ts = since.getTime();
	return app.vault.getMarkdownFiles().filter(f => f.stat.mtime >= ts);
}

export function getNotesByFrontmatterTag(app: App, tag: string): TFile[] {
	const lower = tag.replace(/^#/, '').toLowerCase();
	return app.vault.getMarkdownFiles().filter(f => {
		const fmTags = app.metadataCache.getFileCache(f)?.frontmatter?.['tags'] as unknown;
		if (Array.isArray(fmTags)) return fmTags.some((t: unknown) => typeof t === 'string' && t.toLowerCase() === lower);
		if (typeof fmTags === 'string') return fmTags.toLowerCase() === lower;
		return false;
	});
}
