import { Buffer } from "node:buffer";
import { Core } from "../src/core.ts";
import {
	Interrupted,
	key,
	type Action,
	type List,
	type NativeEvent,
	type Services,
} from "../src/data.ts";

export function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
/** One device with "plugin:p1" listed, applied, and installed. */
export function fixture() {
	const state = {
		list: new Map([["plugin:p1", 1]]) as List,
		applied: new Map([["plugin:p1", 1]]) as List,
		sharedWriteError: false,
		deviceWriteError: false,
		scans: 0,
	};
	const installed = new Map([["plugin:p1", "Plugin One"]]);
	const directory = new Set(["plugin:p1", "plugin:p2", "theme:Minimal", "theme:Things"]);
	const operations: string[] = [];
	const notifications: string[] = [];
	const hooks = {
		read: null as (() => void) | null,
		update: null as (() => void) | null,
		scan: null as (() => void) | null,
		prepare: null as ((action: Action) => Promise<void> | void) | null,
		run: null as ((action: Action) => void) | null,
	};
	let listener: ((event: NativeEvent) => void) | null = null;
	const services: Services = {
		notify: (message) => {
			notifications.push(message);
		},
		observe: (callback) => {
			listener = callback;
			return () => {
				listener = null;
			};
		},
		device: {
			read: () => new Map(state.applied),
			write: (next) => {
				if (state.deviceWriteError) throw new Error("Local storage unavailable");
				state.applied = new Map(next);
			},
		},
		shared: {
			read: async () => {
				hooks.read?.();
				return new Map(state.list);
			},
			update: async (transform, guard) => {
				hooks.update?.();
				if (!guard()) throw new Interrupted();
				if (state.sharedWriteError) throw new Error("Disk full");
				state.list = transform(new Map(state.list));
				return new Map(state.list);
			},
		},
		extensions: {
			scan: async () => {
				state.scans++;
				hooks.scan?.();
				return { names: new Map(installed), directory: new Set(directory) };
			},
			prepare: async (action) => {
				await hooks.prepare?.(action);
				return {
					run: async () => {
						operations.push(`${action.present ? "install" : "remove"} ${key(action)}`);
						hooks.run?.(action);
						if (action.present) installed.set(key(action), action.id);
						else installed.delete(key(action));
					},
				};
			},
			has: (action) => Promise.resolve(installed.has(key(action))),
		},
	};
	const emit = (event: NativeEvent) => listener?.(event);
	return Object.assign(state, {
		services,
		hooks,
		installed,
		directory,
		operations,
		notifications,
		core: () => new Core(services),
		emit,
		uninstall: (item: string) => {
			emit({ type: "started" });
			installed.delete(item);
			emit({ type: "removed", key: item });
			emit({ type: "finished" });
		},
	});
}

export class Files {
	readonly content = new Map<string, string>();
	readonly folders = new Set<string>();
	writes: string[] = [];
	beforeProcess: (() => void) | null = null;
	beforeRead: ((path: string) => void) | null = null;
	beforeWrite: ((path: string) => void) | null = null;
	exists(path: string): Promise<boolean> {
		return Promise.resolve(
			this.content.has(path) ||
				this.folders.has(path) ||
				[...this.content.keys()].some((p) => p.startsWith(`${path}/`)),
		);
	}
	stat(path: string): Promise<{ type: "file" | "folder"; size: number } | null> {
		const content = this.content.get(path);
		if (content !== undefined)
			return Promise.resolve({ type: "file", size: Buffer.byteLength(content) });
		const folder =
			this.folders.has(path) || [...this.content.keys()].some((p) => p.startsWith(`${path}/`));
		return Promise.resolve(folder ? { type: "folder", size: 0 } : null);
	}
	read(path: string): Promise<string> {
		this.beforeRead?.(path);
		const value = this.content.get(path);
		return value === undefined
			? Promise.reject(Object.assign(new Error("Missing file"), { code: "ENOENT" }))
			: Promise.resolve(value);
	}
	write(path: string, text: string): Promise<void> {
		this.beforeWrite?.(path);
		this.writes.push(path);
		this.content.set(path, text);
		return Promise.resolve();
	}
	process(path: string, transform: (text: string) => string): Promise<string> {
		this.beforeProcess?.();
		const current = this.content.get(path);
		if (current === undefined) {
			return Promise.reject(new Error("File disappeared"));
		}
		const next = transform(current);
		this.content.set(path, next);
		this.writes.push(path);
		return Promise.resolve(next);
	}
	mkdir(path: string): Promise<void> {
		this.folders.add(path);
		return Promise.resolve();
	}
	list(path: string): Promise<{
		folders: string[];
	}> {
		return Promise.resolve({
			folders: [
				...new Set(
					[...this.content.keys()]
						.filter((p) => p.startsWith(`${path}/`))
						.map((p) => `${path}/${p.slice(path.length + 1).split("/")[0]}`),
				),
			],
		});
	}
	put(kind: "plugin" | "theme", id: string, configDir = ".config"): void {
		const dir = `${configDir}/${kind === "plugin" ? "plugins" : "themes"}/${id}`;
		this.content.set(
			`${dir}/manifest.json`,
			JSON.stringify({
				[kind === "plugin" ? "id" : "name"]: id,
				version: "1.0.0",
				name: id,
			}),
		);
		this.content.set(`${dir}/${kind === "plugin" ? "main.js" : "theme.css"}`, "/* extension */");
	}
}
