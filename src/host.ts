import {
	Notice,
	Platform,
	normalizePath,
	requestUrl,
	requireApiVersion,
	type App,
	type Plugin,
	type PluginManifest,
} from "obsidian";
import {
	PLUGIN_ID,
	SEED_ID,
	SharedFile,
	SyncError,
	key,
	parseApplied,
	parseKey,
	problem,
	type Kind,
	type Action,
	type Extensions,
	type Installed,
	type List,
	type Guard,
	type NativeEvent,
} from "./data.ts";
import { Registry, compareSemver, parseSemver } from "./registry.ts";

export interface RawPluginManager {
	installPlugin: (repo: string, version: string, manifest: PluginManifest) => Promise<void>;
	uninstallPlugin: (id: string) => Promise<void>;
	enablePlugin: (id: string) => Promise<unknown>;
	enablePluginAndSave: (id: string) => Promise<unknown>;
	plugins?: Record<string, unknown>;
	manifests?: Record<string, unknown>;
	loadManifests?: () => Promise<void>;
}

interface ThemeInstallOpts {
	name: string;
	repo?: string;
	author?: string;
	branch?: string;
	[key: string]: unknown;
}

interface RawThemeManager {
	installTheme: (opts: ThemeInstallOpts, version?: string) => Promise<void>;
	removeTheme: (name: string) => Promise<void>;
	setTheme?: (name: string) => void | Promise<void>;
	requestReadThemes?: () => void;
}

/** Return one of Obsidian’s internal managers if it has the methods Plugback needs. */
function internals<T>(app: App, name: "plugins" | "customCss", methods: (keyof T)[]): T {
	const manager = (app as unknown as Record<string, T | undefined>)[name];
	if (!manager || methods.some((method) => typeof manager[method] !== "function"))
		throw new Error(
			`Plugback couldn’t access Obsidian’s ${name === "plugins" ? "plugins" : "themes"}.`,
		);
	return manager;
}

function stringProperty(value: unknown, property: "id" | "name" | "cssTheme"): string | null {
	if (!value || typeof value !== "object") {
		return null;
	}
	const result = (value as Record<string, unknown>)[property];
	return typeof result === "string" ? result : null;
}

/** Report changes the user makes in Obsidian, excluding those Plugback performs itself. */
export function createLifecycleHook(kind: Kind, manager: RawPluginManager | RawThemeManager) {
	const target = manager as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
	const managed = new Set<string>();
	return {
		async runManaged<T>(id: string, operation: () => Promise<T>): Promise<T> {
			managed.add(id);
			try {
				return await operation();
			} finally {
				managed.delete(id);
			}
		},
		observe(
			emit: (event: NativeEvent) => void,
			isInstalled: (id: string) => Promise<boolean>,
		): () => void {
			let active = true;
			const wrap = (
				method: string,
				idFromArgs: (args: unknown[]) => unknown,
				afterwards?: (item: string, id: string) => Promise<void>,
			) => {
				const original = target[method]!;
				const hadOwn = Object.hasOwn(target, method);
				const wrapper = async (...args: unknown[]): Promise<unknown> => {
					const id = idFromArgs(args);
					if (!active || typeof id !== "string" || managed.has(id))
						return original.apply(manager, args);
					emit({ type: "started" });
					try {
						const result = await original.apply(manager, args);
						await afterwards?.(key({ kind, id }), id);
						return result;
					} finally {
						if (active) emit({ type: "finished" });
					}
				};
				target[method] = wrapper;
				return () => {
					if (target[method] !== wrapper) return;
					if (hadOwn) target[method] = original;
					else delete target[method];
				};
			};
			const recordRemoval = async (item: string, id: string) => {
				try {
					if (parseKey(item) && !(await isInstalled(id)) && active)
						emit({ type: "removed", key: item });
				} catch (error) {
					console.error("[Plugback] Couldn’t confirm a removal", error);
				}
			};
			const restores =
				kind === "plugin"
					? [
							wrap("installPlugin", (args) => stringProperty(args[2], "id")),
							wrap("uninstallPlugin", (args) => args[0], recordRemoval),
						]
					: [
							wrap("installTheme", (args) => stringProperty(args[0], "name")),
							wrap("removeTheme", (args) => args[0], recordRemoval),
						];
			return () => {
				active = false;
				for (const restore of restores) restore();
			};
		},
	};
}

type LifecycleHook = ReturnType<typeof createLifecycleHook>;

interface InstallationFiles {
	exists(path: string): Promise<boolean>;
	stat(path: string): Promise<{ type: "file" | "folder"; size: number } | null>;
	read(path: string): Promise<string>;
	list(path: string): Promise<{
		folders: string[];
	}>;
}
function missing(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}
export class Inspector {
	private readonly files: InstallationFiles;
	private readonly configDir: string;
	constructor(files: InstallationFiles, configDir: string) {
		this.files = files;
		this.configDir = configDir;
	}
	private directory(kind: Kind): string {
		return `${this.configDir}/${kind === "plugin" ? "plugins" : "themes"}`;
	}
	async manifest(
		kind: Kind,
		id: string,
	): Promise<(Record<string, unknown> & { version: string }) | null> {
		if (!parseKey(key({ kind, id }))) {
			return null;
		}
		const folder = `${this.directory(kind)}/${id}`;
		try {
			if (!(await this.files.exists(`${folder}/manifest.json`))) {
				return null;
			}
			const text = await this.files.read(`${folder}/manifest.json`);
			let value: unknown;
			try {
				value = JSON.parse(text);
			} catch {
				return null;
			}
			if (!value || typeof value !== "object") {
				return null;
			}
			const manifest = value as Record<string, unknown>;
			if (
				manifest[kind === "plugin" ? "id" : "name"] !== id ||
				typeof manifest.version !== "string" ||
				!manifest.version.trim()
			) {
				return null;
			}
			return manifest as Record<string, unknown> & { version: string };
		} catch (error) {
			if (missing(error)) {
				return null;
			}
			throw error;
		}
	}
	private async hasEntryFile(kind: Kind, id: string): Promise<boolean> {
		try {
			const file = await this.files.stat(
				`${this.directory(kind)}/${id}/${kind === "plugin" ? "main.js" : "theme.css"}`,
			);
			return file?.type === "file" && file.size > 0;
		} catch (error) {
			if (missing(error)) return false;
			throw error;
		}
	}
	async has(kind: Kind, id: string): Promise<boolean> {
		return (await this.manifest(kind, id)) !== null && (await this.hasEntryFile(kind, id));
	}
	async hasFiles(kind: Kind, id: string): Promise<boolean> {
		const folder = `${this.directory(kind)}/${id}`;
		return (
			(await this.files.exists(`${folder}/manifest.json`)) ||
			(await this.files.exists(`${folder}/${kind === "plugin" ? "main.js" : "theme.css"}`))
		);
	}
	/** Return display names by item key. */
	async list(kind: Kind): Promise<[string, string][]> {
		const dir = this.directory(kind);
		if (!(await this.files.exists(dir))) return [];
		const installed: [string, string][] = [];
		for (const folder of (await this.files.list(dir)).folders) {
			const id = folder.slice(dir.length + 1);
			const manifest = await this.manifest(kind, id);
			if (manifest && (await this.hasEntryFile(kind, id)))
				installed.push([key({ kind, id }), typeof manifest.name === "string" ? manifest.name : id]);
		}
		return installed;
	}
}

export class ObsidianExtensions implements Extensions {
	private readonly app: App;
	private readonly plugins: RawPluginManager;
	private readonly themes: RawThemeManager;
	private readonly inspector: Inspector;
	private readonly registry: Registry;
	private readonly hooks: Record<Kind, LifecycleHook>;
	constructor(
		app: App,
		plugins: RawPluginManager,
		themes: RawThemeManager,
		inspector: Inspector,
		registry: Registry,
		hooks: Record<Kind, LifecycleHook>,
	) {
		this.app = app;
		this.plugins = plugins;
		this.themes = themes;
		this.inspector = inspector;
		this.registry = registry;
		this.hooks = hooks;
	}
	async scan(): Promise<Installed> {
		const [plugins, themes, pluginDirectory, themeDirectory] = await Promise.all([
			this.inspector.list("plugin"),
			this.inspector.list("theme"),
			this.registry.directory("plugin"),
			this.registry.directory("theme"),
		]);
		return {
			names: new Map([...plugins, ...themes]),
			directory: new Set([
				...[...pluginDirectory.keys()].map((id) => `plugin:${id}`),
				...[...themeDirectory.keys()].map((id) => `theme:${id}`),
			]),
		};
	}
	has(action: Action): Promise<boolean> {
		return this.inspector.has(action.kind, action.id);
	}
	async prepare(
		{ kind, id, present }: Action,
		options?: { upgrade?: boolean },
	): ReturnType<Extensions["prepare"]> {
		if (!parseKey(key({ kind, id }))) return { skip: "Plugback can’t manage this item." };
		const { plugins, themes } = this;
		const run = (operation: () => Promise<void>) => async () => {
			try {
				await this.hooks[kind].runManaged(id, operation);
			} finally {
				if (kind === "theme") themes.requestReadThemes?.();
			}
		};
		if (!present) {
			if (kind === "theme") return { run: run(() => themes.removeTheme(id)) };
			if (!plugins.manifests?.[id]) await plugins.loadManifests?.();
			return { run: run(() => plugins.uninstallPlugin(id)) };
		}
		const recorded = options?.upgrade ? null : await this.inspector.manifest(kind, id);
		const release = await this.registry.resolve(kind, id, recorded?.version);
		if (!release.ok) return { skip: release.reason, unavailable: release.unavailable };
		const { repo, author, branch, tag, manifest } = release;
		return {
			repair: await this.inspector.hasFiles(kind, id),
			run: run(() =>
				kind === "plugin"
					? plugins.installPlugin(repo, tag, manifest as PluginManifest)
					: themes.installTheme({ name: id, repo, author, branch }, tag),
			),
		};
	}
	private async readSetting(file: string): Promise<unknown> {
		const { adapter, configDir } = this.app.vault;
		const path = `${configDir}/${file}.json`;
		return (await adapter.exists(path)) ? (JSON.parse(await adapter.read(path)) as unknown) : null;
	}
	/** Turn on newly installed items that are selected in this vault’s settings. */
	async restoreActivation(alive: Guard, restored: readonly Action[]): Promise<void> {
		for (const { kind, id } of restored) {
			try {
				if (kind === "plugin" && this.plugins.plugins?.[id]) continue;
				if (!(await this.inspector.has(kind, id))) continue;
				const setting = await this.readSetting(
					kind === "plugin" ? "community-plugins" : "appearance",
				);
				if (!alive()) return;
				if (kind === "plugin") {
					if (Array.isArray(setting) && setting.includes(id)) await this.plugins.enablePlugin(id);
				} else if (stringProperty(setting, "cssTheme") === id) await this.themes.setTheme?.(id);
			} catch (error) {
				throw new SyncError(
					"failed",
					`couldn’t ${kind === "plugin" ? "enable your restored plugins" : "apply your restored theme"}: ${problem(error).message}`,
					error,
				);
			}
		}
	}
}

interface SeedAssets {
	manifest: string;
	mainJs: string;
}
interface SeedFiles {
	exists(path: string): Promise<boolean>;
	read(path: string): Promise<string>;
	write(path: string, data: string): Promise<void>;
	mkdir(path: string): Promise<void>;
}
interface SeedManager {
	reload(): Promise<void>;
	enabled(): Promise<boolean>;
	enable(): Promise<void>;
}
export class SeedMaintenance {
	private complete = false;
	private job: Promise<void> | null = null;
	private readonly files: SeedFiles;
	private readonly pluginsDir: string;
	private readonly assets: SeedAssets;
	private readonly manager: SeedManager;
	constructor(files: SeedFiles, pluginsDir: string, assets: SeedAssets, manager: SeedManager) {
		this.files = files;
		this.pluginsDir = pluginsDir;
		this.assets = assets;
		this.manager = manager;
	}
	check(guard: Guard): Promise<void> {
		if (this.complete || !guard()) {
			return Promise.resolve();
		}
		if (!this.job) {
			this.job = this.maintain(guard).finally(() => {
				this.job = null;
			});
		}
		return this.job;
	}
	private version(text: string) {
		const manifest = JSON.parse(text) as { id?: unknown; version?: unknown } | null;
		const version =
			manifest?.id === SEED_ID && typeof manifest.version === "string"
				? parseSemver(manifest.version)
				: null;
		if (!version) throw new Error("Invalid Plugback Seed manifest; existing files were preserved.");
		return version;
	}
	private async outdated(manifestPath: string, mainPath: string): Promise<boolean> {
		const { files, assets } = this;
		if (!(await files.exists(manifestPath))) return true;
		const comparison = compareSemver(
			this.version(assets.manifest),
			this.version(await files.read(manifestPath)),
		);
		if (comparison) return comparison > 0;
		return !(await files.exists(mainPath)) || (await files.read(mainPath)) !== assets.mainJs;
	}
	private async maintain(guard: Guard): Promise<void> {
		const { files, assets, manager } = this;
		const dir = `${this.pluginsDir}/${SEED_ID}`;
		const manifestPath = `${dir}/manifest.json`;
		const mainPath = `${dir}/main.js`;
		const steps: (() => Promise<void>)[] = [];
		if (await this.outdated(manifestPath, mainPath)) {
			for (const folder of [this.pluginsDir, dir])
				if (!(await files.exists(folder))) steps.push(() => files.mkdir(folder));
			steps.push(
				() => files.write(mainPath, assets.mainJs),
				() => files.write(manifestPath, assets.manifest),
			);
		}
		if (!(await manager.enabled()))
			steps.push(
				() => manager.reload(),
				() => manager.enable(),
			);
		for (const step of steps) {
			if (!guard()) return;
			await step();
		}
		this.complete = guard();
	}
}

declare const __SEED_MANIFEST_TEXT__: string;
declare const __SEED_MAIN_JS_TEXT__: string;
export function connect(plugin: Plugin) {
	const app = plugin.app;
	const plugins = internals<RawPluginManager>(app, "plugins", [
		"installPlugin",
		"uninstallPlugin",
		"enablePlugin",
		"enablePluginAndSave",
	]);
	const themes = internals<RawThemeManager>(app, "customCss", ["installTheme", "removeTheme"]);
	const dir = normalizePath(app.vault.configDir);
	const registry = new Registry({
		fetchJson: async (url) => {
			const response = await requestUrl({ url, throw: false });
			if (response.status === 404) return null;
			if (response.status < 200 || response.status >= 300) {
				throw new SyncError("failed", `Network request failed (HTTP ${response.status}).`);
			}
			return response.json as unknown;
		},
		isMobile: Platform.isMobile,
		supportsVersion: requireApiVersion,
		now: Date.now,
	});
	const inspector = new Inspector(app.vault.adapter, dir);
	const hooks = {
		plugin: createLifecycleHook("plugin", plugins),
		theme: createLifecycleHook("theme", themes),
	};
	const extensions = new ObsidianExtensions(app, plugins, themes, inspector, registry, hooks);
	const seed = new SeedMaintenance(
		app.vault.adapter,
		`${dir}/plugins`,
		{ manifest: __SEED_MANIFEST_TEXT__, mainJs: __SEED_MAIN_JS_TEXT__ },
		{
			reload: async () => {
				await plugins.loadManifests?.();
			},
			enabled: async () => {
				const path = `${dir}/community-plugins.json`;
				if (!(await app.vault.adapter.exists(path))) {
					return false;
				}
				const value: unknown = JSON.parse(await app.vault.adapter.read(path));
				return Array.isArray(value) && value.includes(SEED_ID) && !!plugins.plugins?.[SEED_ID];
			},
			enable: async () => {
				await plugins.enablePluginAndSave(SEED_ID);
			},
		},
	);
	return {
		shared: new SharedFile(
			app.vault.adapter,
			normalizePath(`${plugin.manifest.dir ?? `${dir}/plugins/${plugin.manifest.id}`}/data.json`),
		),
		device: {
			read: () => parseApplied(app.loadLocalStorage(PLUGIN_ID)),
			write: (applied: List) => {
				app.saveLocalStorage(PLUGIN_ID, Object.fromEntries(applied));
			},
		},
		extensions,
		seed,
		activate: (guard: Guard, restored: readonly Action[]) =>
			extensions.restoreActivation(guard, restored),
		notify: (message: string) => {
			new Notice(message, 8000);
		},
		observe(emit: (event: NativeEvent) => void): () => void {
			const detachPlugins = hooks.plugin.observe(emit, (id) => inspector.has("plugin", id));
			const detachThemes = hooks.theme.observe(emit, (id) => inspector.has("theme", id));
			return () => {
				detachPlugins();
				detachThemes();
			};
		},
	};
}
