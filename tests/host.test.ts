import assert from "node:assert/strict";
import test from "node:test";
import type { App } from "obsidian";
import type { RawPluginManager } from "../src/host.ts";
import { registerHooks } from "node:module";
import { Registry, PLUGINS_REGISTRY_URL, THEMES_REGISTRY_URL } from "../src/registry.ts";
import { Files, deferred, fixture } from "./helpers.ts";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";

const runtimeStub = `
export class Notice {}
export const Platform = { isMobile: false };
export const normalizePath = path => path;
export function requestUrl() { throw new Error("Unexpected network request in manager tests"); }
export const requireApiVersion = () => true;
`;
const moduleHooks = registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === "obsidian") {
			return { url: `data:text/javascript,${encodeURIComponent(runtimeStub)}`, shortCircuit: true };
		}
		return nextResolve(specifier, context);
	},
});
const { ObsidianExtensions, Inspector, createLifecycleHook, SeedMaintenance } =
	await import("../src/host.ts").finally(() => moduleHooks.deregister());

const seedCode = transformSync(readFileSync("seed/main.js", "utf8"), {
	format: "cjs",
	minify: true,
	target: ["safari15", "chrome120"],
	legalComments: "none",
}).code;

const pluginManifest = {
	id: "one",
	name: "One",
	version: "1.0.0",
	minAppVersion: "1.0.0",
	author: "",
	description: "",
};

function hostFixture() {
	const files = new Files();
	const calls: string[] = [];
	const manager: RawPluginManager = {
		installPlugin: async (_repo, _version, manifest) => {
			calls.push(`install:${manifest.id}`);
			files.put("plugin", manifest.id);
			files.content.set(`.config/plugins/${manifest.id}/manifest.json`, JSON.stringify(manifest));
		},
		uninstallPlugin: async (id) => {
			calls.push(`remove:${id}`);
			files.content.delete(`.config/plugins/${id}/main.js`);
		},
		enablePlugin: async (id) => {
			calls.push(`enable:${id}`);
		},
		enablePluginAndSave: async () => {},
		manifests: {},
		plugins: {},
		loadManifests: async () => {
			calls.push("reload");
		},
	};
	const themeManager = {
		requestReadThemes: () => {
			calls.push("refresh-themes");
		},
		installTheme: async (opts: { name: string }, version = "1.0.0") => {
			calls.push(`install-theme:${opts.name}`);
			files.put("theme", opts.name);
			files.content.set(
				`.config/themes/${opts.name}/manifest.json`,
				JSON.stringify({ name: opts.name, version }),
			);
		},
		removeTheme: async (name: string) => {
			calls.push(`remove-theme:${name}`);
			files.content.delete(`.config/themes/${name}/theme.css`);
		},
		setTheme: (name: string): void | Promise<void> => {
			calls.push(`theme:${name}`);
		},
	};
	const app = {
		plugins: manager,
		customCss: themeManager,
		vault: { adapter: files, configDir: ".config" },
	} as unknown as App;
	const pluginHook = createLifecycleHook("plugin", manager);
	const themeHook = createLifecycleHook("theme", themeManager);
	const replies = new Map<string, unknown>([
		[PLUGINS_REGISTRY_URL, [{ id: "one", repo: "owner/one" }]],
		[THEMES_REGISTRY_URL, [{ name: "Minimal", repo: "owner/theme" }]],
		["https://raw.githubusercontent.com/owner/one/HEAD/manifest.json", pluginManifest],
		["https://github.com/owner/one/releases/download/1.0.0/manifest.json", pluginManifest],
		[
			"https://raw.githubusercontent.com/owner/theme/HEAD/manifest.json",
			{
				name: "Minimal",
				author: "A",
				version: "1.0.0",
				minAppVersion: "1.0.0",
			},
		],
	]);
	const registry = new Registry({
		now: () => 0,
		isMobile: false,
		supportsVersion: () => true,
		fetchJson: (url) =>
			replies.has(url) ? Promise.resolve(replies.get(url)) : Promise.reject(new Error("404")),
	});
	const inspector = new Inspector(files, ".config");
	const extensions = new ObsidianExtensions(app, manager, themeManager, inspector, registry, {
		plugin: pluginHook,
		theme: themeHook,
	});
	return {
		files,
		calls,
		manager,
		themeManager,
		pluginHook,
		themeHook,
		extensions,
		inspector,
		replies,
	};
}

const assets = {
	manifest: JSON.stringify({ id: "plugback-seed", version: "1.0.0" }),
	mainJs: "/* bundled seed */",
};
function seedMaintenanceFixture() {
	const files = new Files();
	let enabled = false;
	const events: string[] = [];
	const seed = new SeedMaintenance(files, ".config/plugins", assets, {
		enabled: () => Promise.resolve(enabled),
		reload: async () => {
			events.push("reload");
		},
		enable: async () => {
			enabled = true;
			events.push("enable");
		},
	});
	return {
		files,
		events,
		seed,
	};
}
interface SeedRuntime {
	onload(): void;
	onunload(): void;
	check(): Promise<void>;
}
function seedFixture() {
	const files = new Files();
	const calls: string[] = [];
	const notices: string[] = [];
	const versions: string[] = [];
	const events = new Map<string, () => void>();
	const release = {
		id: "plugback",
		name: "Plugback",
		version: "1.0.0",
		minAppVersion: "1.8.7",
	};
	let fetch: (url: string) => Promise<{
		json: unknown;
	}> = () => Promise.resolve({ json: release });
	const app = {
		vault: { adapter: files, configDir: ".config" },
		workspace: {
			onLayoutReady: () => {},
		},
		plugins: {
			installPlugin: async (_repo: string, version: string, manifest: typeof release) => {
				calls.push("install");
				versions.push(version);
				files.put("plugin", "plugback");
				files.content.set(".config/plugins/plugback/styles.css", "/* styles */");
				files.content.set(".config/plugins/plugback/manifest.json", JSON.stringify(manifest));
			},
			enablePluginAndSave: async () => {
				calls.push("enable");
			},
		},
	};
	class Plugin {
		app: unknown;
		constructor(value: unknown) {
			this.app = value;
		}
		registerDomEvent(_target: unknown, name: string, callback: () => void): void {
			events.set(name, callback);
		}
	}
	const mod: {
		exports: unknown;
	} = { exports: {} };
	runInNewContext(seedCode, {
		module: mod,
		window: {},
		console: {
			error: () => {},
		},
		require: () => ({
			Plugin,
			Notice: class {
				constructor(message: string) {
					notices.push(message);
				}
			},
			normalizePath: (p: string) => p,
			requestUrl: ({ url }: { url: string }) => fetch(url),
			requireApiVersion: (version: string) => version === "1.8.7",
		}),
	});
	const Seed = mod.exports as new (app: unknown) => SeedRuntime;
	const seed = new Seed(app);
	seed.onload();
	return {
		seed,
		files,
		calls,
		versions,
		notices,
		release,
		manager: app.plugins,
		fire: (name: string) => events.get(name)?.(),
		setFetch: (next: typeof fetch) => {
			fetch = next;
		},
	};
}

void test("native adapter prepares without mutation and delegates runnable install/remove actions", async () => {
	for (const [kind, id, expected] of [
		["plugin", "one", ["install:one", "reload", "remove:one"]],
		[
			"theme",
			"Minimal",
			["install-theme:Minimal", "refresh-themes", "remove-theme:Minimal", "refresh-themes"],
		],
	] as const) {
		const f = hostFixture();
		const action = { kind, id, present: true };
		const prepared = await f.extensions.prepare(action);
		assert.deepEqual(f.calls, []);
		assert.ok("run" in prepared);
		await prepared.run();
		assert.equal(await f.extensions.has(action), true);
		const remove = await f.extensions.prepare({ ...action, present: false });
		assert.ok("run" in remove);
		await remove.run();
		assert.equal(await f.extensions.has(action), false);
		assert.deepEqual(f.calls, [...expected]);
	}
});

void test("repairs prefer recorded versions and upgrade only when those versions are unavailable", async (t) => {
	for (const kind of ["plugin", "theme"] as const) {
		for (const state of ["recorded", "unavailable", "missing manifest"] as const) {
			const f = hostFixture();
			const id = kind === "plugin" ? "one" : "Minimal";
			const folder = `.config/${kind === "plugin" ? "plugins" : "themes"}/${id}`;
			const manifest =
				kind === "plugin"
					? { ...pluginManifest, version: "0.9.0" }
					: { name: id, author: "A", version: "0.9.0", minAppVersion: "1.0.0" };
			f.files.content.set(`${folder}/data.json`, '{"keep":true}');
			if (state !== "missing manifest")
				f.files.content.set(`${folder}/manifest.json`, JSON.stringify(manifest));
			if (state === "recorded")
				f.replies.set(
					`https://github.com/owner/${kind === "plugin" ? "one" : "theme"}/releases/download/0.9.0/manifest.json`,
					manifest,
				);
			const install =
				kind === "plugin"
					? t.mock.method(f.manager, "installPlugin")
					: t.mock.method(f.themeManager, "installTheme");
			const prepared = await f.extensions.prepare({ kind, id, present: true });
			assert.ok("run" in prepared);
			await prepared.run();
			assert.equal(install.mock.calls[0]?.arguments[1], state === "recorded" ? "0.9.0" : "1.0.0");
			assert.equal(f.files.content.get(`${folder}/data.json`), '{"keep":true}');
		}
	}
});

void test("failed recorded-version downloads upgrade without overriding unloads or newer list changes", async (t) => {
	for (const kind of ["plugin", "theme"] as const) {
		for (const interruption of ["none", "unload", "remove from list"] as const) {
			const f = hostFixture();
			const runtime = fixture();
			const id = kind === "plugin" ? "one" : "Minimal";
			const folder = `.config/${kind === "plugin" ? "plugins" : "themes"}/${id}`;
			const manifest =
				kind === "plugin"
					? { ...pluginManifest, version: "0.9.0" }
					: { name: id, author: "A", version: "0.9.0", minAppVersion: "1.0.0" };
			f.files.content.set(`${folder}/manifest.json`, JSON.stringify(manifest));
			f.files.content.set(`${folder}/data.json`, '{"keep":true}');
			f.replies.set(
				`https://github.com/owner/${kind === "plugin" ? "one" : "theme"}/releases/download/0.9.0/manifest.json`,
				manifest,
			);
			runtime.list = new Map([[`${kind}:${id}`, 1]]);
			runtime.applied = new Map();
			runtime.services.extensions = f.extensions;
			const core = runtime.core();
			const attempts: string[] = [];
			const failOldVersion = (version: string) => {
				attempts.push(version);
				if (version === "0.9.0") {
					if (interruption === "unload") core.stop();
					if (interruption === "remove from list") runtime.list = new Map([[`${kind}:${id}`, 2]]);
					throw new Error("Release files unavailable");
				}
			};
			if (kind === "plugin") {
				const original = f.manager.installPlugin;
				t.mock.method(f.manager, "installPlugin", async (...args: Parameters<typeof original>) => {
					failOldVersion(args[1]);
					await original(...args);
				});
			} else {
				const original = f.themeManager.installTheme;
				t.mock.method(
					f.themeManager,
					"installTheme",
					async (...args: Parameters<typeof original>) => {
						failOldVersion(args[1]!);
						await original(...args);
					},
				);
			}
			await core.check();
			assert.deepEqual(attempts, interruption === "none" ? ["0.9.0", "1.0.0"] : ["0.9.0"]);
			assert.equal(core.snapshot.phase, interruption === "unload" ? "stopped" : "idle");
			assert.deepEqual(core.snapshot.issues, []);
			assert.equal(f.files.content.get(`${folder}/data.json`), '{"keep":true}');
		}
	}
});

void test("repair classification includes leftover installation files but excludes settings-only folders", async () => {
	for (const [kind, id] of [
		["plugin", "one"],
		["theme", "Minimal"],
	] as const) {
		const f = hostFixture();
		const folder = `.config/${kind === "plugin" ? "plugins" : "themes"}/${id}`;
		f.files.content.set(`${folder}/data.json`, "{}");
		const fresh = await f.extensions.prepare({ kind, id, present: true });
		assert.ok("run" in fresh);
		assert.equal(fresh.repair, false);
		f.files.put(kind, id);
		f.files.content.set(`${folder}/${kind === "plugin" ? "main.js" : "theme.css"}`, "");
		const repair = await f.extensions.prepare({ kind, id, present: true });
		assert.ok("run" in repair);
		assert.equal(repair.repair, true);
	}
});

void test("native adapter refuses protected and unsafe removals", async () => {
	const f = hostFixture();
	for (const id of ["plugback", "plugback-seed", "../bad"]) {
		assert.ok(
			"skip" in
				(await f.extensions.prepare({
					kind: "plugin",
					id,
					present: false,
				})),
		);
	}
	assert.equal(f.calls.length, 0);
});

const restored = [
	{ kind: "plugin", id: "one", present: true },
	{ kind: "theme", id: "Minimal", present: true },
] as const;
function activationFixture() {
	const f = hostFixture();
	f.files.put("plugin", "one");
	f.files.put("theme", "Minimal");
	f.files.content.set(".config/community-plugins.json", '["one"]');
	f.files.content.set(".config/appearance.json", '{"cssTheme":"Minimal"}');
	return f;
}
void test("activation preserves disabled plugins and honors lifetime after inspection", async () => {
	const f = activationFixture();
	f.files.put("plugin", "disabled");
	f.files.put("plugin", "custom");
	f.files.content.set(".config/community-plugins.json", '["one","custom"]');
	await f.extensions.restoreActivation(() => true, restored);
	assert.deepEqual(f.calls, ["enable:one", "theme:Minimal"]);
	f.calls.length = 0;
	await f.extensions.restoreActivation(() => false, restored);
	assert.equal(f.calls.length, 0);
});

void test("activation respects enabled-plugin and theme settings changed during inspection", async () => {
	const f = activationFixture();
	f.files.beforeRead = (path) => {
		if (path.endsWith("/one/manifest.json"))
			f.files.content.set(".config/community-plugins.json", "[]");
		if (path.endsWith("/Minimal/manifest.json"))
			f.files.content.set(".config/appearance.json", '{"cssTheme":"Things"}');
	};
	await f.extensions.restoreActivation(() => true, restored);
	assert.deepEqual(f.calls, []);
});

void test("activation errors identify whether enabling plugins or applying the theme failed", async () => {
	const f = activationFixture();
	f.manager.enablePlugin = async () => {
		throw new Error("Plugin failed");
	};
	await assert.rejects(
		f.extensions.restoreActivation(() => true, restored),
		{
			message: "couldn’t enable your restored plugins: Plugin failed",
		},
	);
	f.files.content.set(".config/community-plugins.json", "[]");
	f.themeManager.setTheme = async () => {
		throw new Error("Theme failed");
	};
	await assert.rejects(
		f.extensions.restoreActivation(() => true, restored),
		{
			message: "couldn’t apply your restored theme: Theme failed",
		},
	);
});

void test("inspection distinguishes runnable extensions from settings-only folders", async () => {
	const files = new Files();
	files.put("plugin", "good");
	files.put("theme", "Minimal");
	files.content.set(".config/plugins/settings-only/data.json", "{}");
	const inspector = new Inspector(files, ".config");
	assert.deepEqual([...(await inspector.list("plugin"))], [["plugin:good", "good"]]);
	assert.equal(await inspector.has("theme", "Minimal"), true);
	assert.equal(await inspector.has("plugin", "settings-only"), false);
});

void test("inspection rejects traversal, protected IDs, wrong identity, null, and malformed manifests", async () => {
	const files = new Files();
	const inspector = new Inspector(files, ".config");
	for (const id of ["plugback", "plugback-seed", "../escape", "/absolute"]) {
		files.put("plugin", id);
		assert.equal(await inspector.has("plugin", id), false);
	}
	for (const text of [
		"null",
		"{bad",
		'{"id":"different","version":"1"}',
		'{"id":"broken","version":""}',
	]) {
		files.put("plugin", "broken");
		files.content.set(".config/plugins/broken/manifest.json", text);
		assert.equal(await inspector.has("plugin", "broken"), false);
	}
});

void test("storage access errors are propagated and never mistaken for confirmed absence", async () => {
	const files = new Files();
	files.put("plugin", "one");
	files.beforeRead = () => {
		throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
	};
	await assert.rejects(new Inspector(files, ".config").list("plugin"), /Permission denied/);
});

void test("zero-byte plugin and theme files are incomplete installations", async () => {
	const files = new Files();
	const inspector = new Inspector(files, ".config");
	for (const kind of ["plugin", "theme"] as const) {
		const id = kind === "plugin" ? "one" : "Minimal";
		files.put(kind, id);
		files.content.set(
			`.config/${kind === "plugin" ? "plugins" : "themes"}/${id}/${kind === "plugin" ? "main.js" : "theme.css"}`,
			"",
		);
		assert.equal(await inspector.has(kind, id), false);
		assert.equal((await inspector.list(kind)).length, 0);
	}
});

void test("themes are refreshed after a failed change, which may leave partial files", async () => {
	const f = hostFixture();
	f.themeManager.installTheme = () => Promise.reject(new Error("Disk full"));
	const prepared = await f.extensions.prepare({ kind: "theme", id: "Minimal", present: true });
	assert.ok("run" in prepared);
	await assert.rejects(prepared.run(), /Disk full/);
	assert.deepEqual(f.calls, ["refresh-themes"]);
});

void test("user removals are reported once confirmed; Plugback’s own changes are not", async () => {
	for (const [kind, id] of [
		["plugin", "one"],
		["theme", "Minimal"],
	] as const) {
		const f = hostFixture();
		const events: string[] = [];
		const hook = kind === "plugin" ? f.pluginHook : f.themeHook;
		const originals = [f.manager.installPlugin, f.themeManager.removeTheme];
		const detach = hook.observe(
			(event) => events.push("key" in event ? event.key : event.type),
			(name) => f.inspector.has(kind, name),
		);
		const install = () =>
			kind === "plugin"
				? f.manager.installPlugin("owner/one", "1.0.0", pluginManifest)
				: f.themeManager.installTheme({ name: id });
		const remove = (name: string = id) =>
			kind === "plugin" ? f.manager.uninstallPlugin(name) : f.themeManager.removeTheme(name);
		await hook.runManaged(id, async () => {
			await install();
			await remove();
		});
		assert.deepEqual(events, []);
		await install();
		assert.deepEqual(events.splice(0), ["started", "finished"]);
		await remove("../unsafe");
		assert.deepEqual(events.splice(0), ["started", "finished"]);
		await remove();
		assert.deepEqual(events, ["started", `${kind}:${id}`, "finished"]);
		detach();
		assert.deepEqual([f.manager.installPlugin, f.themeManager.removeTheme], originals);
	}
});

void test("failed or unconfirmed removals are not reported", async (t) => {
	t.mock.method(console, "error", () => {});
	for (const failure of ["native", "still installed", "inspection"] as const) {
		const f = hostFixture();
		const events: string[] = [];
		if (failure === "native")
			f.manager.uninstallPlugin = () => Promise.reject(new Error("Native removal failed"));
		f.pluginHook.observe(
			(event) => events.push(event.type),
			() =>
				failure === "inspection" ? Promise.reject(new Error("Disk failed")) : Promise.resolve(true),
		);
		const job = f.manager.uninstallPlugin("one");
		if (failure === "native") await assert.rejects(job, /Native removal failed/);
		else await job;
		assert.deepEqual(events, ["started", "finished"]);
	}
});

void test("detaching while a removal is being confirmed suppresses its report", async () => {
	const f = hostFixture();
	const entered = deferred<void>();
	const inspection = deferred<boolean>();
	const events: string[] = [];
	const detach = f.pluginHook.observe(
		(event) => events.push(event.type),
		() => {
			entered.resolve();
			return inspection.promise;
		},
	);
	const job = f.manager.uninstallPlugin("one");
	await entered.promise;
	detach();
	inspection.resolve(false);
	await job;
	assert.deepEqual(events, ["started"]);
});

void test("detaching restores inherited methods without leaving own properties", () => {
	const f = hostFixture();
	const manager = Object.create(f.manager) as RawPluginManager;
	const detach = createLifecycleHook("plugin", manager).observe(
		() => {},
		async () => true,
	);
	assert.equal(Object.hasOwn(manager, "installPlugin"), true);
	detach();
	assert.equal(Object.hasOwn(manager, "installPlugin"), false);
});

void test("seed maintenance writes code before manifest and enables once", async () => {
	const f = seedMaintenanceFixture();
	await f.seed.check(() => true);
	await f.seed.check(() => true);
	assert.deepEqual(f.files.writes, [
		".config/plugins/plugback-seed/main.js",
		".config/plugins/plugback-seed/manifest.json",
	]);
	assert.deepEqual(f.events, ["reload", "enable"]);
});

void test("seed maintenance repairs interrupted upgrades and never overwrites invalid or newer manifests", async () => {
	const f = seedMaintenanceFixture();
	const path = ".config/plugins/plugback-seed/manifest.json";
	f.files.content.set(path, '{"id":"plugback-seed","version":"0.9.0"}');
	let fail = true;
	f.files.beforeWrite = (p) => {
		if (p === path && fail) {
			throw new Error("Disk full");
		}
	};
	await assert.rejects(f.seed.check(() => true));
	fail = false;
	await f.seed.check(() => true);
	assert.equal(
		(
			JSON.parse(f.files.content.get(path)!) as {
				version: string;
			}
		).version,
		"1.0.0",
	);
	for (const text of [
		'{"id":"other","version":"1.0.0"}',
		'{"id":"plugback-seed","version":"2.0.0"}',
	]) {
		const g = seedMaintenanceFixture();
		g.files.content.set(path, text);
		g.files.content.set(".config/plugins/plugback-seed/main.js", "/* newer */");
		if (text.includes("other")) {
			await assert.rejects(g.seed.check(() => true));
		} else {
			await g.seed.check(() => true);
		}
		assert.equal(g.files.writes.length, 0);
	}
});

void test("seed maintenance repairs changed code at the same version and keeps matching files", async () => {
	for (const mainJs of ["/* damaged seed */", assets.mainJs]) {
		const f = seedMaintenanceFixture();
		const dir = ".config/plugins/plugback-seed";
		f.files.content.set(`${dir}/manifest.json`, assets.manifest);
		f.files.content.set(`${dir}/main.js`, mainJs);
		await f.seed.check(() => true);
		assert.equal(f.files.content.get(`${dir}/main.js`), assets.mainJs);
		assert.equal(f.files.writes.length, mainJs === assets.mainJs ? 0 : 2);
	}
});

void test("stopping seed maintenance between writes prevents the next write and enable", async () => {
	const f = seedMaintenanceFixture();
	let alive = true;
	f.files.beforeWrite = () => {
		alive = false;
	};
	await f.seed.check(() => alive);
	assert.equal(f.files.writes.length, 1);
	assert.equal(f.events.length, 0);
});

void test("standalone seed bootstraps missing code, verifies assets, and avoids network when complete", async () => {
	const f = seedFixture();
	await f.seed.check();
	assert.deepEqual(f.calls, ["install", "enable"]);
	f.setFetch(() => {
		throw new Error("Must not request network");
	});
	await f.seed.check();
	assert.deepEqual(f.calls, ["install", "enable"]);
});

void test("standalone seed honors unload during network resolution and rejects incompatible releases", async () => {
	const f = seedFixture();
	const waiting = deferred<{
		json: unknown;
	}>();
	f.setFetch(() => waiting.promise);
	const job = f.seed.check();
	await new Promise<void>((resolve) => setImmediate(resolve));
	f.seed.onunload();
	waiting.resolve({ json: f.release });
	await job;
	assert.equal(f.calls.length, 0);
	const g = seedFixture();
	g.setFetch(() => Promise.resolve({ json: { ...g.release, minAppVersion: "99.0.0" } }));
	await g.seed.check();
	assert.equal(g.calls.length, 0);
});

void test("standalone seed selects the newest compatible published release when latest is unsupported", async () => {
	for (const mismatch of [false, true]) {
		const f = seedFixture();
		f.setFetch((url) => {
			if (url.includes("/latest/"))
				return Promise.resolve({
					json: { ...f.release, version: "2.0.0", minAppVersion: "99.0.0" },
				});
			if (url.endsWith("/versions.json"))
				return Promise.resolve({
					json: { "1.9.0": "1.8.7", "1.10.0": "1.8.7", "2.0.0": "99.0.0" },
				});
			const version = url.includes("/1.10.0/") ? "1.10.0" : "1.9.0";
			return Promise.resolve({
				json: { ...f.release, version: mismatch && version === "1.10.0" ? "1.0.0" : version },
			});
		});
		await f.seed.check();
		assert.deepEqual(f.versions, [mismatch ? "1.9.0" : "1.10.0"]);
		assert.deepEqual(f.calls, ["install", "enable"]);
	}
});

void test("standalone seed stops compatibility lookup after unloading", async () => {
	const f = seedFixture();
	let requests = 0;
	f.setFetch(() => {
		requests++;
		f.seed.onunload();
		return Promise.resolve({ json: { ...f.release, minAppVersion: "99.0.0" } });
	});
	await f.seed.check();
	assert.equal(requests, 1);
	assert.deepEqual(f.calls, []);
});

void test("standalone seed retries enabling its own installation without reinstalling", async (t) => {
	const f = seedFixture();
	const enable = t.mock.method(f.manager, "enablePluginAndSave", () =>
		Promise.reject(new Error("Enable failed")),
	);
	await f.seed.check();
	assert.deepEqual(f.calls, ["install"]);
	enable.mock.restore();
	await f.seed.check();
	assert.deepEqual(f.calls, ["install", "enable"]);
});

void test("standalone seed can recover online after repeated offline attempts", async () => {
	const f = seedFixture();
	let requests = 0;
	f.setFetch(() => {
		requests++;
		return Promise.reject(new Error("Offline"));
	});
	for (let i = 0; i < 4; i++) {
		f.fire("focus");
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	assert.equal(f.calls.length, 0);
	f.setFetch(() => {
		requests++;
		return Promise.resolve({ json: f.release });
	});
	f.fire("online");
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.deepEqual(f.calls, ["install", "enable"]);
	const completedRequests = requests;
	f.fire("focus");
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(requests, completedRequests);
});

void test("standalone seed repairs the recorded version without fetching the latest release", async () => {
	const f = seedFixture();
	f.files.content.set(
		".config/plugins/plugback/manifest.json",
		JSON.stringify({ ...f.release, version: "2.0.0" }),
	);
	let requests = 0;
	f.setFetch(() => {
		requests++;
		return Promise.resolve({ json: f.release });
	});
	await f.seed.check();
	assert.deepEqual(f.calls, ["install", "enable"]);
	assert.deepEqual(f.versions, ["2.0.0"]);
	assert.equal(requests, 0);
});

void test("standalone seed repairs missing or empty files at the recorded version", async () => {
	for (const file of ["main.js", "styles.css"]) {
		for (const contents of [null, ""]) {
			const f = seedFixture();
			f.files.put("plugin", "plugback");
			f.files.content.set(".config/plugins/plugback/styles.css", "/* styles */");
			f.files.content.set(
				".config/plugins/plugback/manifest.json",
				JSON.stringify({ ...f.release, version: "0.9.0" }),
			);
			const path = `.config/plugins/plugback/${file}`;
			if (contents === null) f.files.content.delete(path);
			else f.files.content.set(path, contents);
			f.setFetch(() => {
				throw new Error("Should repair the recorded release");
			});
			await f.seed.check();
			assert.deepEqual(f.versions, ["0.9.0"]);
			assert.deepEqual(f.calls, ["install", "enable"]);
		}
	}
});

void test("standalone seed upgrades when its recorded release cannot be repaired", async (t) => {
	const f = seedFixture();
	f.files.content.set(
		".config/plugins/plugback/manifest.json",
		JSON.stringify({ ...f.release, version: "0.9.0" }),
	);
	const original = f.manager.installPlugin;
	const attempts: string[] = [];
	t.mock.method(
		f.manager,
		"installPlugin",
		async (repo: string, version: string, manifest: typeof f.release) => {
			attempts.push(version);
			if (version === "0.9.0") throw new Error("Release unavailable");
			await original(repo, version, manifest);
		},
	);
	await f.seed.check();
	assert.deepEqual(attempts, ["0.9.0", "1.0.0"]);
	assert.deepEqual(f.calls, ["install", "enable"]);
});

void test("standalone seed does not install an upgrade after unloading during fallback lookup", async (t) => {
	const f = seedFixture();
	f.files.content.set(
		".config/plugins/plugback/manifest.json",
		JSON.stringify({ ...f.release, version: "0.9.0" }),
	);
	t.mock.method(f.manager, "installPlugin", () => Promise.reject(new Error("Release unavailable")));
	const entered = deferred<void>();
	const response = deferred<{ json: unknown }>();
	f.setFetch(() => {
		entered.resolve();
		return response.promise;
	});
	const job = f.seed.check();
	await entered.promise;
	f.seed.onunload();
	response.resolve({ json: f.release });
	await job;
	assert.deepEqual(f.calls, []);
});

void test("standalone seed reports an app-version requirement separately from a release-version mismatch", async (t) => {
	const f = seedFixture();
	const original = f.manager.installPlugin;
	t.mock.method(
		f.manager,
		"installPlugin",
		async (repo: string, version: string, manifest: typeof f.release) => {
			await original(repo, version, manifest);
			f.files.content.set(
				".config/plugins/plugback/manifest.json",
				JSON.stringify({ ...manifest, minAppVersion: "99.0.0" }),
			);
		},
	);
	await f.seed.check();
	assert.deepEqual(f.notices, ["Plugback: setup failed: Obsidian 99.0.0 or newer is required."]);
	assert.deepEqual(f.calls, ["install"]);
});

void test("standalone seed retries the selected release after incompatible installation metadata", async (t) => {
	for (const invalid of [{ version: "9.0.0" }, { minAppVersion: "99.0.0" }]) {
		const f = seedFixture();
		const install = t.mock.method(f.manager, "installPlugin", async () => {
			f.files.put("plugin", "plugback");
			f.files.content.set(
				".config/plugins/plugback/manifest.json",
				JSON.stringify({ ...f.release, ...invalid }),
			);
		});
		await f.seed.check();
		assert.equal(f.calls.length, 0);
		install.mock.restore();
		await f.seed.check();
		assert.deepEqual(f.versions, ["1.0.0"]);
		assert.deepEqual(f.calls, ["install", "enable"]);
	}
});

void test("standalone seed repairs malformed metadata from its own failed install attempt", async (t) => {
	for (const contents of ["{", '{"id":"wrong"}', '{"id":"plugback","version":null}']) {
		const f = seedFixture();
		const install = t.mock.method(f.manager, "installPlugin", async () => {
			f.files.put("plugin", "plugback");
			f.files.content.set(".config/plugins/plugback/manifest.json", contents);
		});
		await f.seed.check();
		assert.deepEqual(f.calls, []);
		install.mock.restore();
		if (contents === "{") {
			f.files.beforeRead = () => {
				throw new Error("Disk unavailable");
			};
			await f.seed.check();
			assert.deepEqual(f.versions, []);
			f.files.beforeRead = null;
		}
		await f.seed.check();
		assert.deepEqual(f.versions, ["1.0.0"]);
		assert.deepEqual(f.calls, ["install", "enable"]);
	}
});

void test("standalone seed preserves invalid installation metadata it did not write", async () => {
	for (const contents of ["{", '{"id":"wrong"}']) {
		const f = seedFixture();
		const path = ".config/plugins/plugback/manifest.json";
		f.files.content.set(path, contents);
		await f.seed.check();
		assert.deepEqual(f.calls, []);
		assert.equal(f.files.content.get(path), contents);
	}
});

void test("standalone seed leaves an existing complete installation disabled", async () => {
	const f = seedFixture();
	f.files.put("plugin", "plugback");
	f.files.content.set(".config/plugins/plugback/styles.css", "/* styles */");
	f.files.content.set(".config/plugins/plugback/manifest.json", JSON.stringify(f.release));
	await f.seed.check();
	assert.equal(f.calls.length, 0);
});
