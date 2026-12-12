/**
 * Builds a fake Obsidian `App` backed by in-memory note descriptors, exposing
 * just the slice of the vault / metadataCache API that vaultQuery.ts and the
 * command layer read. Lets us assert query behaviour without a real vault.
 */

import { TFile } from './obsidian';

export interface FakeNote {
	path: string;
	frontmatter?: Record<string, unknown>;
	mtime?: number;
	/** Resolved outgoing links (target path -> count), as Obsidian exposes them. */
	links?: string[];
	/** Body content returned by vault.cachedRead. */
	content?: string;
}

export interface FakeApp {
	vault: {
		getMarkdownFiles: () => TFile[];
		getAbstractFileByPath: (p: string) => TFile | null;
		createFolder: (p: string) => Promise<void>;
		cachedRead: (f: TFile) => Promise<string>;
		read: (f: TFile) => Promise<string>;
		create: (p: string, content: string) => Promise<TFile>;
		modify: (f: TFile, content: string) => Promise<void>;
	};
	metadataCache: {
		getFileCache: (f: TFile) => { frontmatter?: Record<string, unknown> } | null;
		resolvedLinks: Record<string, Record<string, number>>;
	};
	workspace: {
		getActiveFile: () => TFile | null;
	};
	__createdFolders: string[];
	/** Current text of every note, including ones created or modified by the code under test. */
	__contents: Map<string, string>;
}

function makeFile(note: FakeNote): TFile {
	const f = new TFile();
	f.path = note.path;
	const name = note.path.split('/').pop() ?? note.path;
	f.name = name;
	const dot = name.lastIndexOf('.');
	f.basename = dot > 0 ? name.slice(0, dot) : name;
	f.extension = dot > 0 ? name.slice(dot + 1) : 'md';
	f.stat = { ctime: 0, mtime: note.mtime ?? 0, size: 0 };
	return f;
}

export function createFakeApp(notes: FakeNote[], activePath?: string): FakeApp {
	const files = notes.map(makeFile);
	const fmByPath = new Map<string, Record<string, unknown> | undefined>();
	notes.forEach(n => fmByPath.set(n.path, n.frontmatter));
	const contentByPath = new Map<string, string>();
	notes.forEach(n => contentByPath.set(n.path, n.content ?? ''));
	const activeFile = activePath ? (files.find(f => f.path === activePath) ?? null) : null;

	const resolvedLinks: Record<string, Record<string, number>> = {};
	for (const n of notes) {
		if (n.links?.length) {
			resolvedLinks[n.path] = Object.fromEntries(n.links.map(l => [l, 1]));
		}
	}

	const existingPaths = new Set(notes.map(n => n.path));
	const createdFolders: string[] = [];

	return {
		__createdFolders: createdFolders,
		__contents: contentByPath,
		vault: {
			getMarkdownFiles: () => files,
			getAbstractFileByPath: (p: string) =>
				existingPaths.has(p) ? (files.find(f => f.path === p) ?? null) : null,
			createFolder: async (p: string) => {
				createdFolders.push(p);
				existingPaths.add(p);
			},
			cachedRead: async (f: TFile) => contentByPath.get(f.path) ?? '',
			read: async (f: TFile) => contentByPath.get(f.path) ?? '',
			create: async (p: string, content: string) => {
				if (existingPaths.has(p)) throw new Error(`File already exists: ${p}`);
				const f = makeFile({ path: p });
				files.push(f);
				existingPaths.add(p);
				contentByPath.set(p, content);
				return f;
			},
			modify: async (f: TFile, content: string) => { contentByPath.set(f.path, content); },
		},
		metadataCache: {
			getFileCache: (f: TFile) => {
				const fm = fmByPath.get(f.path);
				return fm ? { frontmatter: fm } : null;
			},
			resolvedLinks,
		},
		workspace: {
			getActiveFile: () => activeFile,
		},
	};
}
