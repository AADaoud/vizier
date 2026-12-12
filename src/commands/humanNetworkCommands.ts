import { App, TFile, requestUrl } from 'obsidian';
import { withTimeout, TIMEOUTS } from '../utils/timeout';
import { callOllama, callOllamaStructured } from '../utils/ollama';
import { Prompts } from '../prompts';
import { AIAgentSettings } from '../settings';
import { CommandConfig, AddMessage } from './slashCommands';
import { findEntityByName, findEntitiesByName, getEntityNotes, getLinkGraph, getNotesByType } from '../utils/vaultQuery';
import {
	sanitizeFilename, buildYamlArray, buildYamlTagArray, buildDateField,
	ensureFolder, today,
} from '../utils/noteBuilder';
import {
	PersonNote, EventNote, IdeaNote, EntityNote,
	WikiSearchResult, WikiPageData,
	PersonStructured, EventStructured, IdeaStructured,
} from '../types/humanNetwork';
import { showWikiSearchModal } from '../ui/WikiSearchModal';
import { promptManualPerson, promptManualEvent } from '../ui/ManualEntryModal';
import { promptModal } from '../ui/PromptModal';
import { showImagePickerModal } from '../ui/ImagePickerModal';
import { ensureVizierServer, serverRequest } from '../server_lifecycle';

// ── Creation options ──────────────────────────────────────────────────────

/**
 * How entity creation behaves. Slash commands run interactive (modals for
 * Wikipedia disambiguation, image picking, manual entry). The agent tool path
 * runs non-interactive: never open a modal mid-agent-run — auto-pick the top
 * Wikipedia result, take the first image, and fail fast with a clear message
 * when there is nothing to pick.
 */
export interface EntityCreateOptions {
	interactive?: boolean;
	/** Optional description/context (used for ideas in non-interactive mode). */
	description?: string;
}

type WikiSelection = WikiSearchResult | { custom: true } | null;

// ── One creation path for every entity (OQ-6) ─────────────────────────────
// Commands and the agent's create_entity share it: an entity that already has
// a note anywhere in the Human Network folders is never created again.

export function entityFolders(settings: AIAgentSettings): string[] {
	return [settings.peopleFolder, settings.eventsFolder, settings.ideasFolder, settings.entitiesFolder].filter(Boolean);
}

/** If `name` already has an entity note, say so and return true. */
function refuseExisting(app: App, settings: AIAgentSettings, name: string, say: AddMessage): boolean {
	const existing = findEntityByName(app, name, entityFolders(settings));
	if (!existing) return false;
	say('assistant', `**[[${existing.basename}]]** already exists at \`${existing.path}\`. No new note created.`);
	return true;
}

/** Write a new entity note; refuses (and says so) if the entity already exists. */
async function createEntityNote(
	app: App, settings: AIAgentSettings, folder: string, name: string, content: string, say: AddMessage,
): Promise<string | null> {
	if (refuseExisting(app, settings, name, say)) return null;
	await ensureFolder(app, folder);
	const filePath = `${folder}/${sanitizeFilename(name)}.md`;
	if (app.vault.getAbstractFileByPath(filePath)) {
		say('assistant', `A note already exists at \`${filePath}\`. No new note created.`);
		return null;
	}
	await app.vault.create(filePath, content);
	return filePath;
}

async function selectWikiResult(
	app: App,
	results: WikiSearchResult[],
	name: string,
	interactive: boolean
): Promise<WikiSelection> {
	if (interactive) return showWikiSearchModal(app, results);
	const top = results[0];
	if (!top) {
		throw new Error(`No Wikipedia results for "${name}". Create a regular note with write_note instead, or ask the user for details.`);
	}
	return top;
}

/**
 * Shared server pre-flight. Interactive callers get a chat message and a
 * `false` return; non-interactive (agent) callers get a thrown error so the
 * tool layer reports a real failure instead of a success-looking message.
 */
async function wikiServerReady(
	serverUrl: string,
	interactive: boolean,
	replaceMessage: AddMessage
): Promise<boolean> {
	const serverStatus = await checkWikiServer(serverUrl);
	if (serverStatus === 'ok') return true;
	const msg = serverStatus === 'offline' ? SERVER_OFFLINE_MSG : WIKI_API_MISSING_MSG;
	if (!interactive) throw new Error(msg);
	replaceMessage('assistant', msg);
	return false;
}

// ── Ollama JSON schemas ────────────────────────────────────────────────────

const PERSON_SCHEMA = {
	type: 'object',
	properties: {
		born: { type: 'string' },
		died: { type: 'string' },
		nationality: { type: 'array', items: { type: 'string' } },
		roles: { type: 'array', items: { type: 'string' } },
		bio: { type: 'string' },
		related_people: { type: 'array', items: { type: 'string' } },
		related_events: { type: 'array', items: { type: 'string' } },
		related_ideas: { type: 'array', items: { type: 'string' } },
		tags: { type: 'array', items: { type: 'string' } },
	},
	required: ['born', 'died', 'nationality', 'roles', 'bio', 'related_people', 'related_events', 'related_ideas', 'tags'],
};

const EVENT_SCHEMA = {
	type: 'object',
	properties: {
		date: { type: 'string' },
		date_end: { type: 'string' },
		location: { type: 'string' },
		participants: { type: 'array', items: { type: 'string' } },
		timeline_tags: { type: 'array', items: { type: 'string' } },
		significance: { type: 'string', enum: ['low', 'medium', 'high', ''] },
		related_events: { type: 'array', items: { type: 'string' } },
		related_people: { type: 'array', items: { type: 'string' } },
		tags: { type: 'array', items: { type: 'string' } },
	},
	required: ['date', 'date_end', 'location', 'participants', 'timeline_tags', 'significance', 'related_events', 'related_people', 'tags'],
};

const IDEA_SCHEMA = {
	type: 'object',
	properties: {
		title: { type: 'string' },
		domain: { type: 'array', items: { type: 'string' } },
		proponents: { type: 'array', items: { type: 'string' } },
		period: { type: 'string' },
		related_ideas: { type: 'array', items: { type: 'string' } },
		bio: { type: 'string' },
		tags: { type: 'array', items: { type: 'string' } },
	},
	required: ['title', 'domain', 'proponents', 'period', 'related_ideas', 'bio', 'tags'],
};

const ENTITY_SCHEMA = {
	type: 'object',
	properties: {
		description: { type: 'string' },
		related: { type: 'array', items: { type: 'string' } },
		tags: { type: 'array', items: { type: 'string' } },
	},
	required: ['description', 'related', 'tags'],
};

// ── Helpers ───────────────────────────────────────────────────────────────

async function downloadImage(app: App, imageUrl: string, attachFolder: string): Promise<string> {
	await ensureFolder(app, attachFolder);

	// Derive a clean filename from the URL
	const urlPath = new URL(imageUrl).pathname;
	const raw = decodeURIComponent(urlPath.split('/').pop() ?? 'image.jpg');
	// Strip leading "NNNpx-" thumbnail prefix that Wikimedia adds
	const basename = raw.replace(/^\d+px-/, '');
	const filename = sanitizeFilename(basename);
	const destPath = `${attachFolder}/${filename}`;

	// Skip download if file already exists
	if (app.vault.getAbstractFileByPath(destPath)) return filename;

	const response = await withTimeout(requestUrl({ url: imageUrl, throw: false }), TIMEOUTS.web, 'The image host');
	if (response.status >= 400) return '';

	await app.vault.createBinary(destPath, response.arrayBuffer);
	return filename;
}

export const SERVER_OFFLINE_MSG =
	'Vizier server is not running and could not be auto-started. Use **Vizier: Setup / start Vizier server** from the command palette to start it.';
const WIKI_API_MISSING_MSG =
	'`wikipedia-api` is not installed in the Vizier venv. Restart the server — setup will install it automatically.';

type WikiServerStatus = 'ok' | 'offline' | 'no-wiki-api';

async function checkWikiServer(serverUrl: string): Promise<WikiServerStatus> {
	// Auto-starts the server when possible (registered by the plugin on load).
	const ensured = await ensureVizierServer(serverUrl);
	if (ensured === 'offline' || ensured === 'no-setup') return 'offline';
	// Server is up — probe the search endpoint to detect missing library
	try {
		const probe = await serverRequest(serverUrl, '/wiki/search?q=test&limit=1');
		if (probe.status === 0) return 'offline';
		if (probe.status === 503) return 'no-wiki-api';
	} catch {
		return 'offline';
	}
	return 'ok';
}

/** Why a Wikipedia request failed, from the server's answer. */
function wikiFailure(what: string, res: { status: number; json: unknown }): string {
	if (res.status === 0) return SERVER_OFFLINE_MSG;
	const err = (res.json as { error?: string } | null)?.error;
	return err ?? `Wikipedia ${what} failed (HTTP ${res.status}).`;
}

async function wikiSearch(serverUrl: string, query: string): Promise<WikiSearchResult[]> {
	const response = await serverRequest(serverUrl, `/wiki/search?q=${encodeURIComponent(query)}&limit=8`);
	// A failed lookup is an error, never "no results".
	if (response.status !== 200) throw new Error(wikiFailure('search', response));
	const data = response.json as { results?: WikiSearchResult[] };
	return data.results ?? [];
}

async function wikiPage(serverUrl: string, title: string): Promise<WikiPageData> {
	const response = await serverRequest(serverUrl, `/wiki/page?title=${encodeURIComponent(title)}`);
	if (response.status !== 200) throw new Error(wikiFailure('page lookup', response));
	return response.json as WikiPageData;
}

/**
 * Run a Wikipedia step. Interactive callers get the failure as a chat
 * message and `null`; agent callers get it thrown, so the tool reports it.
 */
async function wikiStep<T>(step: Promise<T>, interactive: boolean, replaceMessage: AddMessage): Promise<T | null> {
	try {
		return await step;
	} catch (err) {
		if (!interactive) throw err;
		replaceMessage('assistant', err instanceof Error ? err.message : String(err));
		return null;
	}
}

function splitComma(val: string): string[] {
	return val.split(',').map(s => s.trim()).filter(s => s.length > 0);
}

// ── Note content builders ─────────────────────────────────────────────────

function buildPersonContent(note: PersonNote): string {
	const imageEmbed = note.image ? `![[${note.image}]]\n\n` : '';
	return [
		'---',
		`type: person`,
		`name: "${note.name.replace(/"/g, '\\"')}"`,
		`born: ${buildDateField(note.born)}`,
		`died: ${buildDateField(note.died)}`,
		`nationality: ${buildYamlArray(note.nationality)}`,
		`roles: ${buildYamlArray(note.roles)}`,
		`wikipedia: "${note.wikipedia}"`,
		`image: "${note.image}"`,
		`related_people: ${buildYamlArray(note.related_people)}`,
		`related_events: ${buildYamlArray(note.related_events)}`,
		`related_ideas: ${buildYamlArray(note.related_ideas)}`,
		`relationships: []`,
		`created: ${today()}`,
		`tags: ${buildYamlTagArray(note.tags)}`,
		'---',
		'',
		`${imageEmbed}${note.bio}`,
	].join('\n');
}

function buildEventContent(note: EventNote): string {
	const abstractLines = note.description
		? note.description.split('\n').map(l => `> ${l}`).join('\n')
		: '';
	const abstract = abstractLines ? `> [!abstract] Summary\n${abstractLines}\n` : '';

	return [
		'---',
		`type: event`,
		`title: "${note.title.replace(/"/g, '\\"')}"`,
		`date: ${buildDateField(note.date)}`,
		`date_end: ${buildDateField(note.date_end)}`,
		`location: "${note.location.replace(/"/g, '\\"')}"`,
		`participants: ${buildYamlArray(note.participants)}`,
		`timeline_tags: ${buildYamlArray(note.timeline_tags)}`,
		`significance: ${note.significance || 'medium'}`,
		`related_events: ${buildYamlArray(note.related_events)}`,
		`related_people: ${buildYamlArray(note.related_people)}`,
		`wikipedia: "${note.wikipedia}"`,
		`relationships: []`,
		`created: ${today()}`,
		`tags: ${buildYamlTagArray(note.tags)}`,
		'---',
		'',
		abstract,
		'## Commentary',
		'',
		'',
	].join('\n');
}

function buildIdeaContent(note: IdeaNote, bio: string): string {
	return [
		'---',
		`type: idea`,
		`title: "${note.title.replace(/"/g, '\\"')}"`,
		`domain: ${buildYamlArray(note.domain)}`,
		`proponents: ${buildYamlArray(note.proponents)}`,
		`period: "${note.period.replace(/"/g, '\\"')}"`,
		`related_ideas: ${buildYamlArray(note.related_ideas)}`,
		`relationships: []`,
		`created: ${today()}`,
		`tags: ${buildYamlTagArray(note.tags)}`,
		'---',
		'',
		bio,
	].join('\n');
}

function buildEntityContent(note: EntityNote): string {
	const abstractLines = note.description
		? note.description.split('\n').map(l => `> ${l}`).join('\n')
		: '';
	const abstract = abstractLines ? `> [!abstract] Summary\n${abstractLines}\n` : '';

	return [
		'---',
		`type: ${note.type}`,
		`name: "${note.name.replace(/"/g, '\\"')}"`,
		`wikipedia: "${note.wikipedia}"`,
		`related: ${buildYamlArray(note.related)}`,
		`relationships: []`,
		`created: ${today()}`,
		`tags: ${buildYamlTagArray(note.tags)}`,
		'---',
		'',
		abstract,
		'## Commentary',
		'',
		'',
	].join('\n');
}

// ── Commands ──────────────────────────────────────────────────────────────

export async function executeCreatePerson(
	name: string,
	app: App,
	addMessage: AddMessage,
	replaceMessage: AddMessage,
	model: string,
	config: CommandConfig,
	settings: AIAgentSettings,
	opts: EntityCreateOptions = {},
): Promise<void> {
	const interactive = opts.interactive !== false;
	if (!name.trim()) {
		addMessage('assistant', 'Usage: `/person <name>` — e.g. `/person Henry Kissinger`');
		return;
	}
	if (refuseExisting(app, settings, name, addMessage)) return;

	addMessage('assistant', `Searching Wikipedia for **${name}**…`);

	if (!await wikiServerReady(config.serverUrl, interactive, replaceMessage)) return;

	const results = await wikiStep(wikiSearch(config.serverUrl, name), interactive, replaceMessage);
	if (!results) return;

	const selection = await selectWikiResult(app, results, name, interactive);
	if (!selection) {
		replaceMessage('assistant', 'Cancelled.');
		return;
	}

	let note: PersonNote;

	if ('custom' in selection) {
		const data = await promptManualPerson(app);
		if (!data) {
			replaceMessage('assistant', 'Cancelled.');
			return;
		}
		note = {
			type: 'person',
			name: data.name,
			born: data.born,
			died: data.died,
			nationality: splitComma(data.nationality),
			roles: splitComma(data.roles),
			wikipedia: '',
			image: '',
			bio: data.bio,
			related_people: [],
			related_events: [],
			related_ideas: [],
			tags: ['person'],
		};
	} else {
		if (refuseExisting(app, settings, selection.title, replaceMessage)) return;
		replaceMessage('assistant', `Fetching page data for **${selection.title}**…`);
		const pageData = await wikiStep(wikiPage(config.serverUrl, selection.title), interactive, replaceMessage);
		if (!pageData) return;

		replaceMessage('assistant', 'Structuring data with AI…');
		const structured = await callOllamaStructured<PersonStructured>({
			messages: [{ role: 'user', content: Prompts.structurePerson(selection.title, pageData.extract) }],
			model,
			ollamaUrl: config.ollamaUrl,
			format: PERSON_SCHEMA,
		});

		let image = '';
		if (pageData.image_urls.length > 0) {
			// Non-interactive (agent) path: take the first image, no modal.
			const chosenUrl = interactive
				? await showImagePickerModal(app, pageData.image_urls)
				: pageData.image_urls[0] ?? null;
			if (chosenUrl) {
				replaceMessage('assistant', 'Downloading image…');
				try {
					image = await downloadImage(app, chosenUrl, 'Attachments');
				} catch {
					// image download is best-effort
				}
			}
		}

		note = {
			type: 'person',
			name: selection.title,
			born: structured.born ?? '',
			died: structured.died ?? '',
			nationality: structured.nationality ?? [],
			roles: structured.roles ?? [],
			wikipedia: pageData.url,
			image,
			bio: structured.bio ?? '',
			related_people: structured.related_people ?? [],
			related_events: structured.related_events ?? [],
			related_ideas: structured.related_ideas ?? [],
			tags: ['person', ...(structured.tags ?? [])],
		};
	}

	if (!await createEntityNote(app, settings, settings.peopleFolder, note.name, buildPersonContent(note), replaceMessage)) return;

	replaceMessage('assistant', `Created **[[${note.name}]]** in \`${settings.peopleFolder}\``);
}

export async function executeCreateEvent(
	title: string,
	app: App,
	addMessage: AddMessage,
	replaceMessage: AddMessage,
	model: string,
	config: CommandConfig,
	settings: AIAgentSettings,
	opts: EntityCreateOptions = {},
): Promise<void> {
	const interactive = opts.interactive !== false;
	if (!title.trim()) {
		addMessage('assistant', 'Usage: `/event <title>` — e.g. `/event Cuban Missile Crisis`');
		return;
	}
	if (refuseExisting(app, settings, title, addMessage)) return;

	addMessage('assistant', `Searching Wikipedia for **${title}**…`);

	if (!await wikiServerReady(config.serverUrl, interactive, replaceMessage)) return;

	const results = await wikiStep(wikiSearch(config.serverUrl, title), interactive, replaceMessage);
	if (!results) return;

	const selection = await selectWikiResult(app, results, title, interactive);
	if (!selection) {
		replaceMessage('assistant', 'Cancelled.');
		return;
	}

	let note: EventNote;

	if ('custom' in selection) {
		const data = await promptManualEvent(app);
		if (!data) {
			replaceMessage('assistant', 'Cancelled.');
			return;
		}
		note = {
			type: 'event',
			title: data.title,
			date: data.date,
			date_end: data.date_end,
			location: data.location,
			participants: splitComma(data.participants),
			timeline_tags: splitComma(data.timeline_tags),
			significance: (['low', 'medium', 'high'].includes(data.significance) ? data.significance : 'medium') as 'low' | 'medium' | 'high',
			related_events: [],
			related_people: [],
			wikipedia: '',
			tags: ['event'],
			description: '',
		};
	} else {
		if (refuseExisting(app, settings, selection.title, replaceMessage)) return;
		replaceMessage('assistant', `Fetching page data for **${selection.title}**…`);
		const pageData = await wikiStep(wikiPage(config.serverUrl, selection.title), interactive, replaceMessage);
		if (!pageData) return;

		replaceMessage('assistant', 'Structuring data with AI…');
		const structured = await callOllamaStructured<EventStructured>({
			messages: [{ role: 'user', content: Prompts.structureEvent(selection.title, pageData.extract) }],
			model,
			ollamaUrl: config.ollamaUrl,
			format: EVENT_SCHEMA,
		});

		const validSig = (s: string): 'low' | 'medium' | 'high' | '' =>
			(['low', 'medium', 'high', ''] as const).includes(s as 'low' | 'medium' | 'high' | '') ? s as 'low' | 'medium' | 'high' | '' : '';

		note = {
			type: 'event',
			title: selection.title,
			date: structured.date ?? '',
			date_end: structured.date_end ?? '',
			location: structured.location ?? '',
			participants: structured.participants ?? [],
			timeline_tags: structured.timeline_tags ?? [],
			significance: validSig(structured.significance ?? ''),
			related_events: structured.related_events ?? [],
			related_people: structured.related_people ?? [],
			wikipedia: pageData.url,
			tags: ['event', ...(structured.tags ?? [])],
			description: pageData.summary || '',
		};
	}

	if (!await createEntityNote(app, settings, settings.eventsFolder, note.title, buildEventContent(note), replaceMessage)) return;

	replaceMessage('assistant', `Created **[[${note.title}]]** in \`${settings.eventsFolder}\``);
}

export async function executeCreateIdea(
	concept: string,
	app: App,
	addMessage: AddMessage,
	replaceMessage: AddMessage,
	model: string,
	config: CommandConfig,
	settings: AIAgentSettings,
	opts: EntityCreateOptions = {},
): Promise<void> {
	const interactive = opts.interactive !== false;
	if (!concept.trim()) {
		addMessage('assistant', 'Usage: `/idea <concept>` — e.g. `/idea Realpolitik`');
		return;
	}
	if (refuseExisting(app, settings, concept, addMessage)) return;

	const description = interactive
		? await promptModal(app, `Idea: ${concept}`, 'Optional: describe this concept in your own words…')
		: opts.description ?? '';

	addMessage('assistant', `Generating idea note for **${concept}**…`);

	const structured = await callOllamaStructured<IdeaStructured>({
		messages: [{ role: 'user', content: Prompts.structureIdea(concept, description ?? '') }],
		model,
		ollamaUrl: config.ollamaUrl,
		format: IDEA_SCHEMA,
	});

	const note: IdeaNote = {
		type: 'idea',
		title: structured.title || concept,
		domain: structured.domain ?? [],
		proponents: structured.proponents ?? [],
		period: structured.period ?? '',
		related_ideas: structured.related_ideas ?? [],
		tags: ['idea', ...(structured.tags ?? [])],
	};

	if (!await createEntityNote(app, settings, settings.ideasFolder, note.title, buildIdeaContent(note, structured.bio ?? ''), replaceMessage)) return;

	replaceMessage('assistant', `Created **[[${note.title}]]** in \`${settings.ideasFolder}\``);
}

type EntityLookup = { file: TFile } | { missing: string } | { ambiguous: TFile[]; name: string };

/** Find one Human Network note by name, or by its path when names clash (OQ-16). */
function lookupEntity(app: App, settings: AIAgentSettings, arg: string): EntityLookup {
	if (arg.includes('/')) {
		const f = app.vault.getAbstractFileByPath(arg.endsWith('.md') ? arg : `${arg}.md`);
		return f instanceof TFile ? { file: f } : { missing: arg };
	}
	const matches = findEntitiesByName(app, arg, entityFolders(settings));
	const [first] = matches;
	if (!first) return { missing: arg };
	if (matches.length > 1) return { ambiguous: matches, name: arg };
	return { file: first };
}

/** Resolve both sides of `/link A | B`; reports the problem and returns null if either fails. */
function lookupPair(app: App, settings: AIAgentSettings, nameA: string, nameB: string, say: AddMessage): [TFile, TFile] | null {
	const a = lookupEntity(app, settings, nameA);
	const b = lookupEntity(app, settings, nameB);
	const missing = [a, b].filter((x): x is { missing: string } => 'missing' in x).map(x => x.missing);
	if (missing.length) {
		say('assistant', `Could not find notes: ${missing.map(n => `**${n}**`).join(', ')} in the Human Network folders. Create them first with /person, /event, or /idea.`);
		return null;
	}
	const amb = [a, b].find((x): x is { ambiguous: TFile[]; name: string } => 'ambiguous' in x);
	if (amb) {
		say('assistant', `More than one note is named **${amb.name}**:\n${amb.ambiguous.map(f => `- \`${f.path}\``).join('\n')}\n\nRun the command again with the path of the one you mean.`);
		return null;
	}
	if ('file' in a && 'file' in b) return [a.file, b.file];
	return null;
}

/** Split a note into its frontmatter (without the closing ---) and the rest. */
function splitFrontmatter(content: string): { fm: string; rest: string } | null {
	if (!content.startsWith('---')) return null;
	const close = content.indexOf('\n---', 3);
	if (close === -1) return null;
	return { fm: content.slice(0, close), rest: content.slice(close) };
}

/** Add `[[target]]` to a frontmatter list field; the body is never consulted (OQ-15). */
export function addFrontmatterLink(content: string, field: string, target: string): string {
	const parts = splitFrontmatter(content);
	if (!parts) return content;
	let { fm } = parts;
	const link = `[[${target}]]`;
	const fieldRegex = new RegExp(`^${field}:[^\\n]*(?:\\n {2}-[^\\n]*)*`, 'm');
	const match = fieldRegex.exec(fm);
	if (match) {
		if (match[0].split('\n').slice(1).some(l => l.includes(link))) return content;
		const head = match[0].replace(new RegExp(`^${field}:\\s*\\[\\]\\s*$`, 'm'), `${field}:`);
		fm = fm.slice(0, match.index) + head + `\n  - "${link}"` + fm.slice(match.index + match[0].length);
	} else {
		fm = `${fm}\n${field}:\n  - "${link}"`;
	}
	return fm + parts.rest;
}

/** Add a typed relationship unless the same one is already there (NQ-1). */
export function addRelationship(content: string, target: string, relationship: string): string {
	const entry = `{target: "[[${target}]]", type: "${relationship.replace(/"/g, '\\"')}"}`;
	const parts = splitFrontmatter(content);
	if (!parts || parts.fm.includes(entry)) return content;
	return appendTypedRelationship(content, entry);
}

/** Remove every frontmatter list entry that links to `target`: both plain links and relationships. */
export function removeFrontmatterLink(content: string, target: string): string {
	const parts = splitFrontmatter(content);
	if (!parts) return content;
	const link = `[[${target}]]`;
	const fm = parts.fm.split('\n').filter(l => !(/^\s+-\s/.test(l) && l.includes(link))).join('\n');
	return fm + parts.rest;
}

export async function executeLink(
	args: string,
	app: App,
	addMessage: AddMessage,
	replaceMessage: AddMessage,
	settings: AIAgentSettings,
): Promise<void> {
	const parts = args.split('|').map(s => s.trim());
	if (parts.length < 2 || !parts[0] || !parts[1]) {
		addMessage('assistant', 'Usage: `/link Entity A | Entity B` or `/link Entity A | Entity B | relationship` — e.g. `/link Kissinger | Nixon | served under`');
		return;
	}

	const [nameA, nameB] = parts as [string, string];
	const relationship = parts[2] || null;
	const pair = lookupPair(app, settings, nameA, nameB, addMessage);
	if (!pair) return;
	const [fileA, fileB] = pair;

	const contentA = await app.vault.read(fileA);
	const contentB = await app.vault.read(fileB);

	const getType = (content: string): string => {
		const m = content.match(/^type:\s*(\w+)/m);
		return m?.[1] ?? 'unknown';
	};

	const typeA = getType(contentA);
	const typeB = getType(contentB);

	// Determine which relation field to use on each file
	const getRelationField = (ownType: string, otherType: string): string => {
		if (ownType === 'person') {
			if (otherType === 'person') return 'related_people';
			if (otherType === 'event') return 'related_events';
			if (otherType === 'idea') return 'related_ideas';
		}
		if (ownType === 'event') {
			if (otherType === 'person') return 'related_people';
			if (otherType === 'event') return 'related_events';
		}
		if (ownType === 'idea') {
			if (otherType === 'person') return 'proponents';
			if (otherType === 'idea') return 'related_ideas';
		}
		return 'related'; // fallback for generic entity types
	};

	let newContentA = addFrontmatterLink(contentA, getRelationField(typeA, typeB), fileB.basename);
	let newContentB = addFrontmatterLink(contentB, getRelationField(typeB, typeA), fileA.basename);

	if (relationship) {
		newContentA = addRelationship(newContentA, fileB.basename, relationship);
		newContentB = addRelationship(newContentB, fileA.basename, relationship);
	}

	if (newContentA !== contentA) await app.vault.modify(fileA, newContentA);
	if (newContentB !== contentB) await app.vault.modify(fileB, newContentB);

	const relLabel = relationship ? ` (${relationship})` : '';
	replaceMessage('assistant', newContentA === contentA && newContentB === contentB
		? `**[[${fileA.basename}]]** and **[[${fileB.basename}]]** are already linked${relLabel}.`
		: `Linked **[[${fileA.basename}]]** ↔ **[[${fileB.basename}]]**${relLabel}`);
}

/** `/unlink A | B`: remove the link, and any typed relationship, from both notes (NQ-1). */
export async function executeUnlink(
	args: string,
	app: App,
	addMessage: AddMessage,
	replaceMessage: AddMessage,
	settings: AIAgentSettings,
): Promise<void> {
	const parts = args.split('|').map(s => s.trim());
	if (parts.length < 2 || !parts[0] || !parts[1]) {
		addMessage('assistant', 'Usage: `/unlink Entity A | Entity B`');
		return;
	}
	const pair = lookupPair(app, settings, parts[0], parts[1], addMessage);
	if (!pair) return;
	const [fileA, fileB] = pair;
	const contentA = await app.vault.read(fileA);
	const contentB = await app.vault.read(fileB);
	const newA = removeFrontmatterLink(contentA, fileB.basename);
	const newB = removeFrontmatterLink(contentB, fileA.basename);
	if (newA === contentA && newB === contentB) {
		replaceMessage('assistant', `**[[${fileA.basename}]]** and **[[${fileB.basename}]]** are not linked.`);
		return;
	}
	if (newA !== contentA) await app.vault.modify(fileA, newA);
	if (newB !== contentB) await app.vault.modify(fileB, newB);
	replaceMessage('assistant', `Unlinked **[[${fileA.basename}]]** and **[[${fileB.basename}]]**.`);
}

function appendTypedRelationship(content: string, entry: string): string {
	// Append to existing relationships array or insert field before closing ---
	const fieldRegex = /(^relationships:[^\n]*(?:\n {2}-[^\n]*)*)/m;
	const match = fieldRegex.exec(content);
	if (match) {
		const head = match[0].replace(/^relationships:\s*\[\]\s*$/m, 'relationships:');
		return content.slice(0, match.index) + head + `\n  - ${entry}` + content.slice(match.index + match[0].length);
	}
	const closingFm = content.indexOf('\n---', 3);
	if (closingFm !== -1) {
		return content.slice(0, closingFm) + `\nrelationships:\n  - ${entry}` + content.slice(closingFm);
	}
	return content;
}

// ── /bridge ───────────────────────────────────────────────────────────────

export async function executeBridge(
	args: string,
	app: App,
	addMessage: AddMessage,
	replaceMessage: AddMessage,
	model: string,
	config: CommandConfig,
	settings: AIAgentSettings,
): Promise<void> {
	const parts = args.split('|').map(s => s.trim());
	if (parts.length !== 2 || !parts[0] || !parts[1]) {
		addMessage('assistant', 'Usage: `/bridge Entity A | Entity B` — e.g. `/bridge Kissinger | Mao Zedong`');
		return;
	}

	const [nameA, nameB] = parts as [string, string];
	const entityFolders = [settings.peopleFolder, settings.eventsFolder, settings.ideasFolder, settings.entitiesFolder];

	const fileA = findEntityByName(app, nameA, entityFolders);
	const fileB = findEntityByName(app, nameB, entityFolders);

	if (!fileA || !fileB) {
		const missing = [!fileA && nameA, !fileB && nameB].filter(Boolean);
		addMessage('assistant', `Could not find entity notes for: ${(missing as string[]).map(n => `**${n}**`).join(', ')}.`);
		return;
	}

	if (fileA.path === fileB.path) {
		addMessage('assistant', 'Both names resolve to the same note.');
		return;
	}

	addMessage('assistant', `Finding path from **[[${fileA.basename}]]** to **[[${fileB.basename}]]**…`);

	const graph = getLinkGraph(app, entityFolders);

	// BFS
	const visited = new Set<string>([fileA.path]);
	const queue: string[][] = [[fileA.path]];
	let foundPath: string[] | null = null;
	const MAX_HOPS = 6;

	while (queue.length > 0 && !foundPath) {
		const path = queue.shift()!;
		if (path.length > MAX_HOPS + 1) break;
		const current = path[path.length - 1]!;
		for (const neighbor of graph.get(current) ?? []) {
			if (visited.has(neighbor)) continue;
			const newPath = [...path, neighbor];
			if (neighbor === fileB.path) { foundPath = newPath; break; }
			visited.add(neighbor);
			queue.push(newPath);
		}
	}

	if (!foundPath) {
		replaceMessage('assistant',
			`No path found between **[[${fileA.basename}]]** and **[[${fileB.basename}]]** within ${MAX_HOPS} hops. The two entities may not be connected yet — try /link-ing them through intermediaries first.`
		);
		return;
	}

	// Build rationale for each hop
	const files = app.vault.getMarkdownFiles();
	const pathFiles = foundPath.map(p => files.find(f => f.path === p)).filter(Boolean) as typeof files;

	const hops: string[] = [];
	for (let i = 0; i < pathFiles.length - 1; i++) {
		const a = pathFiles[i]!;
		const b = pathFiles[i + 1]!;
		let rationale = '';
		try {
			const [ca, cb] = await Promise.all([app.vault.cachedRead(a), app.vault.cachedRead(b)]);
			rationale = await callOllama({
				model,
				ollamaUrl: config.ollamaUrl,
				messages: [{ role: 'user', content: Prompts.bridgeHopRationale(ca, cb) }],
			});
		} catch { /* skip rationale */ }
		hops.push(`**[[${a.basename}]]** → **[[${b.basename}]]**${rationale ? `\n> ${rationale.trim()}` : ''}`);
	}

	replaceMessage('assistant', `## Bridge: ${fileA.basename} → ${fileB.basename}\n\n${hops.join('\n\n')}`);
}

// ── /timeline ─────────────────────────────────────────────────────────────

export async function executeTimeline(
	args: string,
	app: App,
	addMessage: AddMessage,
	replaceMessage: AddMessage,
	model: string,
	config: CommandConfig,
	settings: AIAgentSettings,
): Promise<void> {
	const query = args.trim();
	if (!query) {
		addMessage('assistant', 'Usage: `/timeline <topic>` or `/timeline <name>` or `/timeline 1990..2000`');
		return;
	}

	addMessage('assistant', `Building timeline for **${query}**…`);

	// Include notes with type:event frontmatter OR located in any configured timeline folder
	const timelineFolders = settings.timelineFolders
		.split(',').map(s => s.trim().replace(/\/$/, '')).filter(Boolean);
	const byType = getNotesByType(app, 'event');
	const byFolder = getEntityNotes(app, timelineFolders);
	const seen = new Set<string>();
	const eventFiles = [...byType, ...byFolder].filter(f => {
		if (seen.has(f.path)) return false;
		seen.add(f.path);
		return true;
	});
	if (eventFiles.length === 0) {
		replaceMessage('assistant', 'No event notes found. Create some with `/event` first.');
		return;
	}

	// Parse date range
	const dateRangeMatch = query.match(/^(\d{4})\.\.(\d{4})$/);

	const filtered = eventFiles.filter(f => {
		const fm = app.metadataCache.getFileCache(f)?.frontmatter;
		if (!fm) return false;
		if (dateRangeMatch) {
			const year = parseInt((fm['date'] as string | undefined ?? '').slice(0, 4));
			const from = parseInt(dateRangeMatch[1]!);
			const to = parseInt(dateRangeMatch[2]!);
			return !isNaN(year) && year >= from && year <= to;
		}
		// Person name lookup — search people folder specifically, then check participants field
		const person = findEntityByName(app, query, [settings.peopleFolder]);
		if (person) {
			const participants = fm['participants'] as unknown;
			if (Array.isArray(participants)) {
				return participants.some((p: unknown) =>
					typeof p === 'string' && p.toLowerCase().includes(person.basename.toLowerCase())
				);
			}
			return false;
		}
		// Keyword match on title, timeline_tags
		const lower = query.toLowerCase();
		const titleMatch = f.basename.toLowerCase().includes(lower);
		const tagMatch = (fm['timeline_tags'] as string[] | undefined ?? [])
			.some(t => t.toLowerCase().includes(lower));
		return titleMatch || tagMatch;
	});

	if (filtered.length === 0) {
		replaceMessage('assistant', `No event notes found matching **"${query}"**.`);
		return;
	}

	// Sort chronologically — validate date is a string before comparing
	const sorted = filtered.slice().sort((a, b) => {
		const rawA = app.metadataCache.getFileCache(a)?.frontmatter?.['date'] as unknown;
		const rawB = app.metadataCache.getFileCache(b)?.frontmatter?.['date'] as unknown;
		const da = typeof rawA === 'string' ? rawA : '';
		const db = typeof rawB === 'string' ? rawB : '';
		return da.localeCompare(db);
	});

	// Build timeline rows
	const rows: string[] = [];
	for (const file of sorted) {
		const fm = app.metadataCache.getFileCache(file)?.frontmatter ?? {};
		const date = (fm['date'] as string | undefined) ?? '(unknown date)';
		let summary = '';
		try {
			const body = await app.vault.cachedRead(file);
			const bodyText = body.replace(/^---[\s\S]*?---\n/, '').trim();
			const firstPara = bodyText.split('\n\n')[0]?.trim() ?? '';
			if (firstPara && firstPara.length < 200) {
				// Short enough to use directly
				summary = firstPara;
			} else if (bodyText.length > 50) {
				// Only call AI when there is enough content to summarize
				summary = await callOllama({
					model, ollamaUrl: config.ollamaUrl,
					messages: [{ role: 'user', content: Prompts.timelineSummary(bodyText) }],
				});
			}
		} catch { /* skip summary */ }
		rows.push(`**${date}** — [[${file.basename}]]${summary ? `: ${summary.trim()}` : ''}`);
	}

	replaceMessage('assistant', `## Timeline: ${query}\n\n${rows.join('\n')}`);
}

// ── /entity ───────────────────────────────────────────────────────────────

interface EntityStructured { description: string; related: string[]; tags: string[] }

export async function executeCreateEntity(
	args: string,
	app: App,
	addMessage: AddMessage,
	replaceMessage: AddMessage,
	model: string,
	config: CommandConfig,
	settings: AIAgentSettings,
	opts: EntityCreateOptions = {},
): Promise<void> {
	const interactive = opts.interactive !== false;
	const pipeIdx = args.indexOf('|');
	const entityType = (pipeIdx !== -1 ? args.slice(0, pipeIdx).trim() : 'entity').toLowerCase() || 'entity';
	const name = (pipeIdx !== -1 ? args.slice(pipeIdx + 1).trim() : args.trim());

	if (!name) {
		addMessage('assistant', 'Usage: `/entity <type> | <name>` — e.g. `/entity organization | NATO`');
		return;
	}
	if (refuseExisting(app, settings, name, addMessage)) return;

	addMessage('assistant', `Searching Wikipedia for **${name}**…`);

	if (!await wikiServerReady(config.serverUrl, interactive, replaceMessage)) return;

	const results = await wikiStep(wikiSearch(config.serverUrl, name), interactive, replaceMessage);
	if (!results) return;
	const selection = await selectWikiResult(app, results, name, interactive);
	if (!selection) { replaceMessage('assistant', 'Cancelled.'); return; }

	let note: EntityNote;

	if ('custom' in selection) {
		const description = interactive
			? await promptModal(app, `Create ${entityType} note`, 'Brief description (optional)…') ?? ''
			: opts.description ?? '';
		note = { type: entityType, name, description, wikipedia: '', related: [], tags: [entityType] };
	} else {
		if (refuseExisting(app, settings, selection.title, replaceMessage)) return;
		replaceMessage('assistant', `Fetching page data for **${selection.title}**…`);
		const pageData = await wikiStep(wikiPage(config.serverUrl, selection.title), interactive, replaceMessage);
		if (!pageData) return;

		replaceMessage('assistant', 'Structuring data with AI…');
		const structured = await callOllamaStructured<EntityStructured>({
			messages: [{ role: 'user', content: Prompts.structureEntity(selection.title, entityType, pageData.extract) }],
			model,
			ollamaUrl: config.ollamaUrl,
			format: ENTITY_SCHEMA,
		});

		note = {
			type: entityType,
			name: selection.title,
			description: structured.description ?? '',
			wikipedia: pageData.url,
			related: structured.related ?? [],
			tags: [entityType, ...(structured.tags ?? [])],
		};
	}

	const typeFolder = `${settings.entitiesFolder}/${entityType}`;
	const filePath = await createEntityNote(app, settings, typeFolder, note.name, buildEntityContent(note), replaceMessage);
	if (!filePath) return;

	replaceMessage('assistant', `Created **${entityType}** note [[${note.name}]] → \`${filePath}\``);
}
