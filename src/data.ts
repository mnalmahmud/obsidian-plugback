export const PLUGIN_ID = "plugback";
export const SEED_ID = "plugback-seed";
const SCHEMA_VERSION = 2;

export type Kind = "plugin" | "theme";
export interface Action {
	kind: Kind;
	id: string;
	present: boolean;
}
/**
 * The latest decision for each item key. Odd numbers mean installed, even numbers mean removed,
 * and a higher number is always the newer decision.
 */
export type List = ReadonlyMap<string, number>;
export interface Installed {
	/** Display names of installed items by key. */
	names: ReadonlyMap<string, string>;
	/** Keys of every item in the community directory. */
	directory: ReadonlySet<string>;
}
export type ProblemCode = "invalid-data" | "unavailable" | "failed";
export interface Problem {
	code: ProblemCode;
	message: string;
}
export interface Issue extends Problem {
	action: Action;
}
export interface Snapshot {
	phase: "idle" | "checking" | "waiting" | "error" | "stopped";
	list: List | null;
	installed: Installed | null;
	issues: readonly Issue[];
	error: Problem | null;
	lastChecked: number | null;
}
export type Guard = () => boolean;
export interface Extensions {
	scan(): Promise<Installed>;
	prepare(
		action: Action,
		options?: { upgrade?: boolean },
	): Promise<
		{ repair?: boolean; run: () => Promise<void> } | { skip: string; unavailable?: boolean }
	>;
	has(action: Action): Promise<boolean>;
}
export type NativeEvent =
	{ type: "started" } | { type: "removed"; key: string } | { type: "finished" };
export interface Services {
	shared: {
		read(): Promise<List>;
		/** Transform the latest contents within the adapter's read-modify-write transaction. */
		update(transform: (current: List) => List, guard: Guard): Promise<List>;
	};
	device: {
		read(): List;
		write(applied: List): void;
	};
	extensions: Extensions;
	observe(listener: (event: NativeEvent) => void): () => void;
	activate?(guard: Guard, restored: readonly Action[]): Promise<void>;
	notify(message: string): void;
}
export class SyncError extends Error {
	readonly code: ProblemCode;
	constructor(code: ProblemCode, message: string, cause?: unknown) {
		super(message, { cause });
		this.code = code;
		this.name = "SyncError";
	}
}
export class Interrupted extends Error {}
export function problem(error: unknown): Problem {
	return {
		code: error instanceof SyncError ? error.code : "failed",
		message: error instanceof Error ? error.message : String(error),
	};
}
export function noticeMessage(error: unknown): string {
	const { message } = problem(error);
	return error instanceof SyncError && !/^(Plugback|Obsidian)\b/.test(message)
		? message.charAt(0).toLowerCase() + message.slice(1)
		: message;
}

const PLUGIN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/;
// eslint-disable-next-line no-control-regex -- Theme names must reject ASCII control characters and DEL.
const INVALID_THEME_CHAR_RE = /[/\\:*?"<>|\x00-\x1f\x7f]/;
export function isValidPluginId(value: unknown): value is string {
	return typeof value === "string" && !value.includes("..") && PLUGIN_ID_RE.test(value);
}
export function isValidThemeName(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.trim() === value &&
		value.length > 0 &&
		value.length <= 160 &&
		value !== "." &&
		!value.includes("..") &&
		!INVALID_THEME_CHAR_RE.test(value)
	);
}
export function key({ kind, id }: { kind: Kind; id: string }): string {
	return `${kind}:${id}`;
}
/** Return null for items Plugback must never manage, including itself. */
export function parseKey(value: string): { kind: Kind; id: string } | null {
	const separator = value.indexOf(":");
	const kind = value.slice(0, separator);
	const id = value.slice(separator + 1);
	if (kind === "plugin")
		return isValidPluginId(id) && id !== PLUGIN_ID && id !== SEED_ID ? { kind, id } : null;
	return kind === "theme" && isValidThemeName(id) ? { kind, id } : null;
}
function isDecision(item: string, number: unknown): number is number {
	return parseKey(item) !== null && Number.isSafeInteger(number) && (number as number) > 0;
}

function damaged(cause?: unknown): SyncError {
	return new SyncError("invalid-data", "Your sync list is damaged.", cause);
}
export function parseList(text: string): List {
	const list = new Map<string, number>();
	const add = (item: string, number: unknown) => {
		if (!isDecision(item, number))
			throw new SyncError(
				"invalid-data",
				`Invalid entry in your sync list: ${JSON.stringify(item)}.`,
			);
		list.set(item, Math.max(number, list.get(item) ?? 0));
	};
	if (/^(<{7}|={7}|>{7})(?:\s|$)/m.test(text)) {
		const versions = [...text.matchAll(/"schemaVersion"\s*:\s*(\d+)/g)].map((m) => Number(m[1]));
		if (Math.max(...versions) !== SCHEMA_VERSION)
			throw new SyncError("invalid-data", "Your sync list has an unresolved conflict.");
	} else {
		let raw: Record<string, unknown> | null;
		try {
			raw = JSON.parse(text) as Record<string, unknown> | null;
		} catch (error) {
			throw damaged(error);
		}
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw damaged();
		const { schemaVersion, ...entries } = raw;
		if (schemaVersion === 1) {
			for (const kind of ["plugin", "theme"] as const) {
				const ids = entries[`${kind}s`];
				if (!Array.isArray(ids)) throw damaged();
				for (const id of ids) add(`${kind}:${String(id)}`, 1);
			}
			return list;
		}
		if (schemaVersion !== SCHEMA_VERSION)
			throw new SyncError("invalid-data", "Your sync list uses an unsupported format.");
		for (const [item, number] of Object.entries(entries)) add(item, number);
	}
	// Read entries from the text too: both sides of a conflict and duplicate keys count.
	for (const [, item, number] of text.matchAll(/"((?:plugin|theme):[^"\\]*)"\s*:\s*(\d+)/g))
		add(item!, Number(number));
	return list;
}
export function formatList(list: List): string {
	const entries = Object.fromEntries([...list].sort(([a], [b]) => (a < b ? -1 : 1)));
	return `${JSON.stringify({ schemaVersion: SCHEMA_VERSION, ...entries }, null, 2)}\n`;
}

export function isInstalled(number: number): boolean {
	return number % 2 === 1;
}
/** Record that the user uninstalled an item on this device. */
export function uninstalled(item: string, applied: List, list: List | null): List {
	const number = Math.max(applied.get(item) ?? 0, list?.get(item) ?? 0);
	return new Map(applied).set(item, isInstalled(number) ? number + 1 : number || 2);
}
/** Combine the shared list with what this device last applied and what is installed on it. */
export function reconcile(shared: List, applied: List, { names, directory }: Installed) {
	const list = new Map(shared);
	for (const [item, number] of applied)
		if (list.has(item) || directory.has(item))
			list.set(item, Math.max(number, list.get(item) ?? 0));
	const added: string[] = [];
	for (const item of names.keys()) {
		const number = list.get(item) ?? 0;
		if (!number && !directory.has(item)) continue;
		// A removal this device already applied means the user has since reinstalled the item.
		if (!isInstalled(number) && number === (applied.get(item) ?? 0)) {
			list.set(item, number + 1);
			added.push(item);
		}
	}
	const settled = new Map<string, number>();
	const actions: (Action & { number: number })[] = [];
	for (const [item, number] of [...list].sort(([a], [b]) => (a < b ? -1 : 1))) {
		const present = isInstalled(number);
		const previous = applied.get(item);
		if (present === names.has(item)) settled.set(item, number);
		else {
			if (previous !== undefined) settled.set(item, previous);
			actions.push({ ...parseKey(item)!, present, number });
		}
	}
	return { list: list as List, applied: settled as List, actions, added };
}

interface FileStorage {
	exists(path: string): Promise<boolean>;
	read(path: string): Promise<string>;
	write(path: string, text: string): Promise<void>;
	process(path: string, transform: (text: string) => string): Promise<string>;
}
export class SharedFile {
	private readonly files: FileStorage;
	private readonly path: string;
	constructor(files: FileStorage, path: string) {
		this.files = files;
		this.path = path;
	}
	async read(): Promise<List> {
		return (await this.files.exists(this.path))
			? parseList(await this.files.read(this.path))
			: new Map();
	}
	async update(transform: (current: List) => List, guard: Guard): Promise<List> {
		const modify = (text: string | null): string => {
			if (!guard()) throw new Interrupted();
			return formatList(transform(text === null ? new Map() : parseList(text)));
		};
		if (await this.files.exists(this.path))
			return parseList(await this.files.process(this.path, modify));
		const text = modify(null);
		await this.files.write(this.path, text);
		return parseList(text);
	}
}
/** Read the decisions this device last applied, ignoring anything invalid. */
export function parseApplied(raw: unknown): List {
	return new Map(
		Object.entries(raw ?? {}).filter((entry): entry is [string, number] => isDecision(...entry)),
	);
}
